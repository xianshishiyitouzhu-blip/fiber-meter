#!/usr/bin/env node
/**
 * Autonomous AI Agent CLI Demo for FiberMeter.
 * Boots an ephemeral FiberMeter server (if BASE_URL is not supplied),
 * then demonstrates:
 *   1. HTTP 402 Payment Required L402 Challenge
 *   2. Dijkstra multi-hop dry_run route fee quote
 *   3. Hold-Invoice HTLC lock (`Received` state)
 *   4. Retry with `Authorization: L402 <macaroon>:` -> HTTP 200 + SHA-256 preimage settlement
 *   5. Hold-Invoice upstream 503 fault -> automatic `cancel_invoice` & 100% Shannon refund
 */

import { createFiberMeterApp } from '../src/server.mjs';
import { verifyPreimage } from '../src/fiber/codec.mjs';

function createStubCkbClient() {
  return {
    async getCkbPriceUsd() {
      return { usd: 0.00153, change24hPct: 2.4, source: 'offline_ci_stub', updatedAt: new Date().toISOString() };
    },
    async getLiveNetworkTelemetry() {
      return {
        live: false,
        fetchedAt: new Date().toISOString(),
        ckbPrice: { usd: 0.00153, change24hPct: 2.4, source: 'offline_ci_stub', updatedAt: new Date().toISOString() },
        testnet: {
          rpcUrl: 'https://testnet.ckb.dev/',
          chain: 'ckb_testnet',
          blockNumber: 23298000,
          blockHash: '0x' + 'ab'.repeat(32),
          timestamp: new Date().toISOString(),
          epoch: { number: 14321, index: 545, length: 1800, progressPct: 30.28 },
          latencyMs: 12,
          feeRateShannonsPerKb: { mean: 20100, median: 20000 },
          estChannelOpenFeeCkb: 0.00013,
          estChannelOpenFeeUsd: 0.0000002,
        },
        mainnet: {
          rpcUrl: 'https://mainnet.ckb.dev/',
          blockNumber: 21194871,
          blockHash: '0x' + 'cd'.repeat(32),
          timestamp: new Date().toISOString(),
          epoch: { number: 15426, index: 81, length: 811, progressPct: 9.99 },
          latencyMs: 15,
        },
      };
    },
    async inspectAddressReadiness(address) {
      return {
        address,
        network: 'testnet',
        format: 'short_bech32',
        lockName: 'SECP256K1_BLAKE160',
        balanceCkb: 195876.5,
        balanceUsd: 299.69,
        fiberReadiness: { readyForChannel: true, minRequiredCkb: 160, maxChannelCapacityCkb: 195815.49 },
      };
    },
  };
}

async function main() {
  const skipLive = process.env.SKIP_LIVE_RPC === '1';
  let baseUrl = process.env.BASE_URL;
  let ownedServer = null;

  if (!baseUrl) {
    const app = createFiberMeterApp({
      port: 0,
      ...(skipLive ? { ckbClient: createStubCkbClient() } : {}),
    });
    ownedServer = app.server;
    await new Promise((resolve) => ownedServer.listen(0, '127.0.0.1', resolve));
    const addr = ownedServer.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  try {
    console.log(`\n⚡ FiberMeter Autonomous L402 Agent Demo (${baseUrl})`);
    console.log('─'.repeat(64));

    // Fetch initial buyer balance
    const state0 = await (await fetch(`${baseUrl}/api/fiber/state`)).json();
    console.log(`Initial Buyer Channel Balance : ${state0.balances.buyerCkb.toFixed(6)} CKB`);

    // 1. Call metered endpoint without auth -> expect HTTP 402
    const r402 = await fetch(`${baseUrl}/v1/metered/ckb-chain-oracle`);
    const ch = await r402.json();
    console.log(`\n[1] GET /v1/metered/ckb-chain-oracle -> HTTP ${r402.status}`);
    console.log(`    Escrow Mode   : ${ch.escrowMode}`);
    console.log(`    Price         : ${ch.pricing.amountCkb} CKB (${ch.pricing.amountShannons} Shannons)`);
    console.log(`    Payment Hash  : ${ch.challenge.paymentHash}`);
    console.log(`    Invoice       : ${ch.challenge.invoice.slice(0, 48)}...`);

    // 2. Dry-run Dijkstra route fee quote
    const quote = await (
      await fetch(`${baseUrl}/api/fiber/quote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invoice: ch.challenge.invoice }),
      })
    ).json();
    console.log(`\n[2] Fiber dry_run Route Quote -> fee = ${quote.feeShannons} Shannons (${quote.routers[0].nodes.length} hops)`);

    // 3. Lock Hold-Invoice HTLC (`Received` state)
    const pay = await (
      await fetch(`${baseUrl}/api/fiber/pay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invoice: ch.challenge.invoice }),
      })
    ).json();
    console.log(`[3] Fiber send_payment -> payment.status=${pay.payment.status}, invoiceStatus=${pay.invoiceStatus}`);

    // 4. Retry with L402 macaroon -> server fetches live CKB RPC & reveals SHA-256 preimage
    const r200 = await fetch(`${baseUrl}/v1/metered/ckb-chain-oracle`, {
      headers: { Authorization: `L402 ${ch.challenge.macaroon}:` },
    });
    const okBody = await r200.json();
    const preimage = r200.headers.get('X-Fiber-Preimage');
    const verified = verifyPreimage(preimage, ch.challenge.paymentHash);
    console.log(`[4] Retry with L402 -> HTTP ${r200.status} (${r200.headers.get('X-Fiber-Escrow')})`);
    console.log(`    Preimage Verified (SHA-256) : ${verified}`);
    console.log(`    CKB Testnet Tip Block       : #${okBody.data.telemetry.testnet?.blockNumber}`);

    // 5. Prove Hold-Invoice 503 atomic refund (0 Shannons lost!)
    const stateBeforeFault = await (await fetch(`${baseUrl}/api/fiber/state`)).json();
    const f402 = await (await fetch(`${baseUrl}/v1/metered/fault-injection-503`)).json();
    await fetch(`${baseUrl}/api/fiber/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invoice: f402.challenge.invoice }),
    });
    const f503 = await fetch(`${baseUrl}/v1/metered/fault-injection-503`, {
      headers: { Authorization: `L402 ${f402.challenge.macaroon}:` },
    });
    const stateAfterFault = await (await fetch(`${baseUrl}/api/fiber/state`)).json();
    console.log(`\n[5] Fault-Injection Test -> HTTP ${f503.status} (${f503.headers.get('X-Fiber-Escrow')})`);
    console.log(`    Balance Before Fault : ${stateBeforeFault.balances.buyerShannons} Shannons`);
    console.log(`    Balance After Refund : ${stateAfterFault.balances.buyerShannons} Shannons`);
    if (stateBeforeFault.balances.buyerShannons !== stateAfterFault.balances.buyerShannons) {
      throw new Error('Expected exact 100% Shannon refund after Hold-Invoice cancellation!');
    }
    console.log('    Refund Integrity     : EXACT 100% (0 Shannons lost)\n');
  } finally {
    if (ownedServer) {
      ownedServer.closeAllConnections?.();
      await new Promise((resolve) => ownedServer.close(resolve));
    }
  }
}

main().catch((err) => {
  console.error('Demo failed:', err);
  process.exit(1);
});
