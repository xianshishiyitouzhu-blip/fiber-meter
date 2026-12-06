import crypto from 'node:crypto';
import {
  mintMacaroon,
  verifyL402Credentials,
  formatWwwAuthenticate,
} from '../l402/macaroon.mjs';
import { randomHash256, sha256Hash, toHexQty } from '../fiber/codec.mjs';
import { shannonsToCkb } from '../ckb/rpc.mjs';
import { computeRailComparison } from './catalog.mjs';

/**
 * L402 + Hold-Invoice Atomic Escrow Gateway.
 *
 * Flow A (Hold-Invoice Escrow — default, zero buyer loss on upstream error):
 *  1. Client calls GET /v1/metered/:id without Authorization.
 *  2. Gateway generates secret preimage S, computes H = SHA-256(S), keeps S in-memory ONLY,
 *     and calls Fiber `new_invoice({ amount, payment_hash: H })` (official Hold Invoice!).
 *  3. Gateway returns HTTP 402 + `WWW-Authenticate: L402 macaroon="...", invoice="fibt..."`.
 *  4. Client locks HTLC via Fiber `send_payment({ invoice })` -> invoice enters `Received`.
 *  5. Client retries GET /v1/metered/:id with `Authorization: L402 <macaroon>:`.
 *     (or supplies revealed preimage if already settled on a standard invoice).
 *  6. Gateway checks Fiber `get_invoice(H).status === 'Received'`, runs the real upstream API:
 *     - On HTTP 200 success -> calls `settle_invoice(H, S)` -> returns HTTP 200 + payload + `X-Fiber-Preimage: S` receipt!
 *     - On upstream error   -> calls `cancel_invoice(H)` -> HTLC is atomically released & refunded (0 Shannons charged!) -> returns HTTP 503 + refund receipt!
 *
 * Flow B (Standard Preimage L402 — replayable until consumed):
 *  - Client pays invoice immediately, obtains preimage S, retries with `Authorization: L402 <macaroon>:<S>`.
 *  - Gateway cryptographically verifies HMAC macaroon + `SHA-256(S) === H` + single-use replay protection.
 */
export class MeteredGateway {
  constructor({ config, fiber, ckb, catalog }) {
    this.config = config;
    this.fiber = fiber;
    this.ckb = ckb;
    this.catalog = catalog;
    this.holdSecrets = new Map(); // payment_hash -> { preimage, endpointId, amountShannons, createdAt }
    this.inFlightTokens = new Set(); // Concurrency lock preventing parallel double-execution race
    this.consumedTokens = new Set(); // Replay protection for single-use API calls
    this.consumedHashes = new Set(); // Payment hash single-use guard
    this.receipts = [];
  }

  _addReceipt(receipt) {
    this.receipts.unshift({
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      ...receipt,
    });
    if (this.receipts.length > 80) this.receipts.length = 80;
  }

  async issueChallenge(endpoint, { overrideHold } = {}) {
    const useHold = overrideHold === undefined ? endpoint.holdEscrow : Boolean(overrideHold);
    const amountShannons = BigInt(endpoint.priceShannons);
    const expirySec = this.config.l402ExpirySeconds;
    const expiryUnix = Math.floor(Date.now() / 1000) + expirySec;

    let invResult;
    let paymentHash;
    if (useHold) {
      const secretPreimage = randomHash256();
      paymentHash = sha256Hash(secretPreimage);
      invResult = await this.fiber.newInvoice({
        amount: toHexQty(amountShannons),
        description: `FiberMeter Hold Escrow: ${endpoint.name}`,
        payment_hash: paymentHash,
        expiry: toHexQty(expirySec),
        hash_algorithm: 'sha256',
      });
      this.holdSecrets.set(paymentHash, {
        preimage: secretPreimage,
        endpointId: endpoint.id,
        amountShannons: amountShannons.toString(),
        createdAt: Date.now(),
      });
    } else {
      invResult = await this.fiber.newInvoice({
        amount: toHexQty(amountShannons),
        description: `FiberMeter L402: ${endpoint.name}`,
        expiry: toHexQty(expirySec),
        hash_algorithm: 'sha256',
      });
      paymentHash = invResult.invoice.data.payment_hash;
    }

    const macaroon = mintMacaroon(this.config.l402RootKey, {
      paymentHash,
      resource: endpoint.id,
      priceShannons: amountShannons.toString(),
      expiryUnixSec: expiryUnix,
      holdEscrow: useHold,
    });

    this.catalog.recordChallenge(endpoint.id);
    const price = await this.ckb.getCkbPriceUsd();

    return {
      statusCode: 402,
      wwwAuthenticate: formatWwwAuthenticate({ macaroon, invoice: invResult.invoice_address }),
      body: {
        error: 'payment_required',
        protocol: 'L402-Fiber-v0.10.1',
        escrowMode: useHold ? 'HOLD_INVOICE_ATOMIC' : 'STANDARD_PREIMAGE',
        endpoint: {
          id: endpoint.id,
          name: endpoint.name,
          path: endpoint.path,
        },
        pricing: {
          amountShannons: amountShannons.toString(),
          amountHex: toHexQty(amountShannons),
          amountCkb: shannonsToCkb(amountShannons),
          estimatedUsd: Number((shannonsToCkb(amountShannons) * price.usd).toFixed(6)),
          currency: this.config.fiberCurrency,
        },
        challenge: {
          macaroon,
          invoice: invResult.invoice_address,
          paymentHash,
          expiresAt: new Date(expiryUnix * 1000).toISOString(),
          wwwAuthenticate: formatWwwAuthenticate({ macaroon, invoice: invResult.invoice_address }),
        },
        instructions: useHold
          ? 'Lock HTLC via Fiber send_payment(invoice) [status -> Received], then retry with header Authorization: L402 <macaroon>:. Gateway settles ONLY if upstream returns 200 OK; otherwise cancel_invoice refunds 100%.'
          : 'Pay invoice via Fiber send_payment(invoice) to learn preimage, then retry with header Authorization: L402 <macaroon>:<preimage>.',
      },
    };
  }

  async _executeEndpointPayload(endpoint, queryParams) {
    if (endpoint.id === 'ckb-chain-oracle') {
      const telemetry = await this.ckb.getLiveNetworkTelemetry({ forceRefresh: true });
      return {
        service: endpoint.id,
        dataSource: 'LIVE Nervos CKB JSON-RPC + CoinGecko',
        generatedAt: new Date().toISOString(),
        telemetry,
        recommendation: {
          suggestedFeeRateShannonsPerKb: telemetry.testnet?.feeRateShannonsPerKb?.median ?? 20_000,
          estimatedFiberChannelOpenCkb: telemetry.testnet?.estChannelOpenFeeCkb ?? 0.00013,
          minFiberChannelFundingCkb: 99,
          notes: 'Off-chain Fiber hops bypass ~10s L1 confirmation latency and settle sub-second.',
        },
      };
    }

    if (endpoint.id === 'ckb-address-inspector') {
      const defaultAddr = 'ckt1qyqrdsefa43s6m882pcj53m4gdnj4k440axqswmu83';
      const address = (queryParams.get('address') || defaultAddr).trim();
      const report = await this.ckb.inspectAddressReadiness(address);
      return {
        service: endpoint.id,
        dataSource: 'LIVE Nervos CKB Indexer RPC (get_cells_capacity)',
        generatedAt: new Date().toISOString(),
        report,
      };
    }

    if (endpoint.id === 'market-brief') {
      const telemetry = await this.ckb.getLiveNetworkTelemetry();
      const ckbUsd = telemetry.ckbPrice.usd;
      const comparison = computeRailComparison({
        callPriceUsd: Number((0.5 * ckbUsd).toFixed(6)) || 0.0008,
        monthlyCalls: 100_000,
        ckbPriceUsd: ckbUsd,
        l1FeeCkb: telemetry.testnet?.estChannelOpenFeeCkb ?? 0.00013,
      });
      return {
        service: endpoint.id,
        dataSource: 'LIVE CoinGecko + CKB Testnet Fee Oracle',
        generatedAt: new Date().toISOString(),
        spot: telemetry.ckbPrice,
        momentumSignal:
          telemetry.ckbPrice.change24hPct > 5
            ? 'BULLISH_MOMENTUM'
            : telemetry.ckbPrice.change24hPct < -5
            ? 'DRAWDOWN_WATCH'
            : 'RANGE_BOUND',
        unitEconomics100kCalls: comparison,
      };
    }

    if (endpoint.id === 'fault-injection-503') {
      const err = new Error('Simulated upstream inference provider timeout (HTTP 503 Service Unavailable)');
      err.statusCode = 503;
      throw err;
    }

    // Custom merchant-registered API
    return {
      service: endpoint.id,
      provider: endpoint.provider,
      dataSource: 'Merchant L402 Endpoint',
      generatedAt: new Date().toISOString(),
      payload: endpoint.responseTemplate,
      queryEcho: Object.fromEntries(queryParams.entries()),
    };
  }

  async handleMeteredRequest(endpointId, { authHeader, queryParams = new URLSearchParams() }) {
    const endpoint = this.catalog.get(endpointId);
    if (!endpoint) {
      return { statusCode: 404, headers: {}, body: { error: 'endpoint_not_found', endpointId } };
    }

    const overrideHoldParam = queryParams.get('hold');
    const overrideHold =
      overrideHoldParam === '0' || overrideHoldParam === 'false'
        ? false
        : overrideHoldParam === '1' || overrideHoldParam === 'true'
        ? true
        : undefined;

    if (!authHeader) {
      const ch = await this.issueChallenge(endpoint, { overrideHold });
      return {
        statusCode: 402,
        headers: { 'WWW-Authenticate': ch.wwwAuthenticate },
        body: ch.body,
      };
    }

    // First verify macaroon signature, expiry, and resource scope (preimage checked below based on escrow mode)
    const cred = verifyL402Credentials(this.config.l402RootKey, authHeader, {
      expectedResource: endpoint.id,
      requirePreimage: false,
    });
    if (!cred.valid) {
      return {
        statusCode: 401,
        headers: {},
        body: { error: 'invalid_l402_token', reason: cred.reason },
      };
    }

    if (cred.priceShannons < BigInt(endpoint.priceShannons)) {
      return {
        statusCode: 402,
        headers: {},
        body: {
          error: 'underpaid_l402_token',
          reason: `Macaroon price ${cred.priceShannons} Shannons is below endpoint price ${endpoint.priceShannons} Shannons.`,
        },
      };
    }

    if (this.consumedTokens.has(cred.tokenId) || this.consumedHashes.has(cred.paymentHash)) {
      return {
        statusCode: 409,
        headers: {},
        body: {
          error: 'l402_token_already_consumed',
          reason: 'Single-use L402 credential has already been settled. Request a fresh 402 challenge.',
        },
      };
    }

    if (this.inFlightTokens.has(cred.tokenId)) {
      return {
        statusCode: 409,
        headers: {},
        body: {
          error: 'l402_token_in_flight',
          reason: 'A request using this L402 credential is already executing.',
        },
      };
    }

    this.inFlightTokens.add(cred.tokenId);
    const t0 = Date.now();
    try {
      // FLOW A: Hold-Invoice Atomic Escrow
      if (cred.holdEscrow) {
        const secret = this.holdSecrets.get(cred.paymentHash);
        if (!secret) {
          return {
            statusCode: 400,
            headers: {},
            body: { error: 'hold_secret_missing', reason: 'Unknown or already finalized hold invoice.' },
          };
        }
        if (secret.endpointId !== endpoint.id) {
          return {
            statusCode: 401,
            headers: {},
            body: {
              error: 'hold_endpoint_mismatch',
              reason: `Hold invoice was issued for "${secret.endpointId}", not "${endpoint.id}".`,
            },
          };
        }
        if (BigInt(secret.amountShannons) !== cred.priceShannons) {
          return {
            statusCode: 401,
            headers: {},
            body: {
              error: 'hold_amount_mismatch',
              reason: 'Hold invoice amount does not match macaroon price_shannons caveat.',
            },
          };
        }

        let invState;
        try {
          invState = await this.fiber.getInvoice(cred.paymentHash);
        } catch (e) {
          return {
            statusCode: 402,
            headers: {},
            body: { error: 'invoice_lookup_failed', reason: e.message },
          };
        }

        if (invState.status !== 'Received') {
          return {
            statusCode: 402,
            headers: {},
            body: {
              error: 'htlc_not_locked',
              invoiceStatus: invState.status,
              paymentHash: cred.paymentHash,
              reason: `Hold invoice must be in "Received" (HTLC locked) state before execution; current status is "${invState.status}".`,
            },
          };
        }

        try {
          const forceFail = queryParams.get('simulateFail') === '1';
          if (forceFail) {
            const e = new Error('Forced upstream failure via ?simulateFail=1');
            e.statusCode = 503;
            throw e;
          }

          const data = await this._executeEndpointPayload(endpoint, queryParams);
          // Upstream succeeded -> reveal secret preimage and settle HTLC atomically!
          await this.fiber.settleInvoice(cred.paymentHash, secret.preimage);
          this.holdSecrets.delete(cred.paymentHash);
          this.consumedTokens.add(cred.tokenId);
          this.consumedHashes.add(cred.paymentHash);
          this.catalog.recordSettlement(endpoint.id, cred.priceShannons);

          const latencyMs = Date.now() - t0;
          const receipt = {
            outcome: 'SETTLED',
            escrowMode: 'HOLD_INVOICE_ATOMIC',
            endpointId: endpoint.id,
            endpointName: endpoint.name,
            paymentHash: cred.paymentHash,
            paymentPreimage: secret.preimage,
            amountShannons: cred.priceShannons.toString(),
            amountCkb: shannonsToCkb(cred.priceShannons),
            latencyMs,
          };
          this._addReceipt(receipt);

          return {
            statusCode: 200,
            headers: {
              'X-Fiber-Payment-Status': 'Paid',
              'X-Fiber-Payment-Hash': cred.paymentHash,
              'X-Fiber-Preimage': secret.preimage,
              'X-Fiber-Escrow': 'HOLD_INVOICE_SETTLED',
            },
            body: {
              ok: true,
              receipt,
              data,
            },
          };
        } catch (upstreamErr) {
          // Upstream FAILED -> cancel hold invoice so buyer gets 100% atomic refund!
          await this.fiber.cancelInvoice(cred.paymentHash);
          this.holdSecrets.delete(cred.paymentHash);
          this.consumedTokens.add(cred.tokenId);
          this.consumedHashes.add(cred.paymentHash);
          this.catalog.recordRefund(endpoint.id, cred.priceShannons);

          const latencyMs = Date.now() - t0;
          const receipt = {
            outcome: 'REFUNDED',
            escrowMode: 'HOLD_INVOICE_ATOMIC',
            endpointId: endpoint.id,
            endpointName: endpoint.name,
            paymentHash: cred.paymentHash,
            paymentPreimage: null,
            amountShannons: '0',
            refundedShannons: cred.priceShannons.toString(),
            refundedCkb: shannonsToCkb(cred.priceShannons),
            reason: upstreamErr.message,
            latencyMs,
          };
          this._addReceipt(receipt);

          return {
            statusCode: upstreamErr.statusCode || 503,
            headers: {
              'X-Fiber-Payment-Status': 'Cancelled',
              'X-Fiber-Payment-Hash': cred.paymentHash,
              'X-Fiber-Escrow': 'HOLD_INVOICE_REFUNDED',
            },
            body: {
              ok: false,
              error: 'upstream_failed_htlc_refunded',
              message:
                'Upstream API failed — FiberMeter automatically called cancel_invoice and refunded 100% of your locked Shannons.',
              receipt,
            },
          };
        }
      }

      // FLOW B: Standard Preimage L402
      const fullCheck = verifyL402Credentials(this.config.l402RootKey, authHeader, {
        expectedResource: endpoint.id,
        requirePreimage: true,
      });
      if (!fullCheck.valid) {
        return {
          statusCode: 401,
          headers: {},
          body: { error: 'invalid_preimage', reason: fullCheck.reason },
        };
      }

      const data = await this._executeEndpointPayload(endpoint, queryParams);
      this.consumedTokens.add(cred.tokenId);
      this.consumedHashes.add(cred.paymentHash);
      this.catalog.recordSettlement(endpoint.id, cred.priceShannons);
      const latencyMs = Date.now() - t0;
      const receipt = {
        outcome: 'SETTLED',
        escrowMode: 'STANDARD_PREIMAGE',
        endpointId: endpoint.id,
        endpointName: endpoint.name,
        paymentHash: cred.paymentHash,
        paymentPreimage: fullCheck.preimage,
        amountShannons: cred.priceShannons.toString(),
        amountCkb: shannonsToCkb(cred.priceShannons),
        latencyMs,
      };
      this._addReceipt(receipt);

      return {
        statusCode: 200,
        headers: {
          'X-Fiber-Payment-Status': 'Paid',
          'X-Fiber-Payment-Hash': cred.paymentHash,
          'X-Fiber-Preimage': fullCheck.preimage,
          'X-Fiber-Escrow': 'STANDARD_L402',
        },
        body: { ok: true, receipt, data },
      };
    } finally {
      this.inFlightTokens.delete(cred.tokenId);
    }
  }
}
