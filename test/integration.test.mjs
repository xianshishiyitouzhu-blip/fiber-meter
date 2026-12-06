import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createFiberMeterApp } from '../src/server.mjs';
import { verifyPreimage } from '../src/fiber/codec.mjs';

const SKIP_LIVE = process.env.SKIP_LIVE_RPC === '1';

function createDeterministicCkbStub() {
  return {
    async getCkbPriceUsd() {
      return { usd: 0.00153, change24hPct: 12.5, source: 'test_stub', updatedAt: new Date().toISOString() };
    },
    async getLiveNetworkTelemetry() {
      return {
        live: true,
        fetchedAt: new Date().toISOString(),
        ckbPrice: { usd: 0.00153, change24hPct: 12.5, source: 'test_stub', updatedAt: new Date().toISOString() },
        testnet: {
          rpcUrl: 'https://testnet.ckb.dev/',
          chain: 'ckb_testnet',
          blockNumber: 23298001,
          blockHash: '0x' + '11'.repeat(32),
          timestamp: new Date().toISOString(),
          epoch: { number: 14321, index: 550, length: 1800, progressPct: 30.56 },
          latencyMs: 5,
          feeRateShannonsPerKb: { mean: 20166, median: 20000 },
          estChannelOpenFeeCkb: 0.00013,
          estChannelOpenFeeUsd: 0.0000002,
        },
        mainnet: {
          rpcUrl: 'https://mainnet.ckb.dev/',
          blockNumber: 21194871,
          blockHash: '0x' + '22'.repeat(32),
          timestamp: new Date().toISOString(),
          epoch: { number: 15426, index: 81, length: 811, progressPct: 9.99 },
          latencyMs: 6,
        },
      };
    },
    async inspectAddressReadiness(address) {
      return {
        address,
        network: 'testnet',
        format: 'short_bech32',
        lockName: 'SECP256K1_BLAKE160',
        lockScript: {
          code_hash: '0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8',
          hash_type: 'type',
          args: '0x36c329ed630d6ce750712a477543672adab57f4c',
        },
        rpcUrl: 'https://testnet.ckb.dev/',
        latencyMs: 10,
        blockNumber: 23298001,
        balanceShannons: '19587600000000',
        balanceCkb: 195876,
        balanceUsd: 299.69,
        fiberReadiness: {
          readyForChannel: true,
          minRequiredCkb: 160,
          changeCellReserveCkb: 61,
          fiberFundingMinCkb: 99,
          maxChannelCapacityCkb: 195814.99,
          estimatedMicroCallsAt025Ckb: 783259,
          faucetUrl: 'https://faucet.nervos.org/',
        },
      };
    },
  };
}

describe('FiberMeter End-to-End HTTP, L402 Gateway, SSE Stream & Fiber JSON-RPC', () => {
  let app;
  let baseUrl;

  before(async () => {
    app = createFiberMeterApp({
      port: 0,
      ...(SKIP_LIVE ? { ckbClient: createDeterministicCkbStub() } : {}),
    });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const addr = app.server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    app.server.closeAllConnections?.();
    await new Promise((resolve) => app.server.close(resolve));
  });

  it('serves static HTML UI and health transparency metadata', async () => {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('FiberMeter'));

    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.fiberSpecVersion, 'v0.10.1');
    assert.equal(health.transparency.ckbTestnetRpc.status, 'LIVE');
  });

  it('completes full Hold-Invoice L402 flow: 402 -> quote -> HTLC lock -> 200 OK + preimage + replay guard', async () => {
    // 1. Challenge
    const r402 = await fetch(`${baseUrl}/v1/metered/ckb-chain-oracle`);
    assert.equal(r402.status, 402);
    const wwwAuth = r402.headers.get('WWW-Authenticate');
    assert.ok(wwwAuth.startsWith('L402 macaroon="'));
    const ch = await r402.json();
    assert.equal(ch.escrowMode, 'HOLD_INVOICE_ATOMIC');

    // Premature retry before HTLC locked must return 402 htlc_not_locked
    const premature = await fetch(`${baseUrl}/v1/metered/ckb-chain-oracle`, {
      headers: { Authorization: `L402 ${ch.challenge.macaroon}:` },
    });
    assert.equal(premature.status, 402);

    // 2. Dry-run quote
    const quoteRes = await fetch(`${baseUrl}/api/fiber/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invoice: ch.challenge.invoice }),
    });
    assert.equal(quoteRes.status, 200);
    const quote = await quoteRes.json();
    assert.ok(BigInt(quote.feeShannons) > 0n);

    // 3. Pay (locks HTLC in Received)
    const payRes = await fetch(`${baseUrl}/api/fiber/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invoice: ch.challenge.invoice }),
    });
    const pay = await payRes.json();
    assert.equal(pay.invoiceStatus, 'Received');
    assert.equal(pay.payment.status, 'Inflight');

    // 4. Retry with macaroon -> 200 OK + settled preimage
    const r200 = await fetch(`${baseUrl}/v1/metered/ckb-chain-oracle`, {
      headers: { Authorization: `L402 ${ch.challenge.macaroon}:` },
    });
    assert.equal(r200.status, 200);
    assert.equal(r200.headers.get('X-Fiber-Escrow'), 'HOLD_INVOICE_SETTLED');
    const preimage = r200.headers.get('X-Fiber-Preimage');
    assert.equal(verifyPreimage(preimage, ch.challenge.paymentHash), true);
    const body = await r200.json();
    assert.equal(body.ok, true);
    assert.ok(body.data.telemetry.testnet.blockNumber > 1_000_000);

    // 5. Replay attack with same token must return 409 Conflict
    const replay = await fetch(`${baseUrl}/v1/metered/ckb-chain-oracle`, {
      headers: { Authorization: `L402 ${ch.challenge.macaroon}:${preimage}` },
    });
    assert.equal(replay.status, 409);
  });

  it('completes Standard Preimage L402 flow (?hold=0) and rejects invalid preimage', async () => {
    const ch = await (await fetch(`${baseUrl}/v1/metered/market-brief?hold=0`)).json();
    assert.equal(ch.escrowMode, 'STANDARD_PREIMAGE');

    const pay = await (
      await fetch(`${baseUrl}/api/fiber/pay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invoice: ch.challenge.invoice }),
      })
    ).json();
    assert.equal(pay.invoiceStatus, 'Paid');
    assert.ok(pay.payment.payment_preimage);

    const bad = await fetch(`${baseUrl}/v1/metered/market-brief?hold=0`, {
      headers: { Authorization: `L402 ${ch.challenge.macaroon}:0x${'00'.repeat(32)}` },
    });
    assert.equal(bad.status, 401);

    const ok = await fetch(`${baseUrl}/v1/metered/market-brief?hold=0`, {
      headers: { Authorization: `L402 ${ch.challenge.macaroon}:${pay.payment.payment_preimage}` },
    });
    assert.equal(ok.status, 200);
  });

  it('atomically cancels Hold-Invoice & refunds 100% of Shannons on upstream HTTP 503', async () => {
    const before = await (await fetch(`${baseUrl}/api/fiber/state`)).json();
    const ch = await (await fetch(`${baseUrl}/v1/metered/fault-injection-503`)).json();
    await fetch(`${baseUrl}/api/fiber/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invoice: ch.challenge.invoice }),
    });

    const r503 = await fetch(`${baseUrl}/v1/metered/fault-injection-503`, {
      headers: { Authorization: `L402 ${ch.challenge.macaroon}:` },
    });
    assert.equal(r503.status, 503);
    assert.equal(r503.headers.get('X-Fiber-Escrow'), 'HOLD_INVOICE_REFUNDED');

    const after = await (await fetch(`${baseUrl}/api/fiber/state`)).json();
    assert.equal(after.balances.buyerShannons, before.balances.buyerShannons);
    assert.equal(after.balances.merchantShannons, before.balances.merchantShannons);
    assert.equal(after.balances.inFlightShannons, '0');
  });

  it('registers a custom merchant API and meters it via L402', async () => {
    const createRes = await fetch(`${baseUrl}/api/catalog`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Jakarta FX Quote API',
        provider: 'Test Merchant',
        priceCkb: 0.15,
        holdEscrow: true,
        responseTemplate: { pair: 'IDR/USD', rate: 15840 },
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const epPath = created.endpoint.path;

    const ch = await (await fetch(`${baseUrl}${epPath}`)).json();
    await fetch(`${baseUrl}/api/fiber/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invoice: ch.challenge.invoice }),
    });
    const ok = await fetch(`${baseUrl}${epPath}?pair=IDR/USD`, {
      headers: { Authorization: `L402 ${ch.challenge.macaroon}:` },
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.data.payload.rate, 15840);
  });

  it('streams SSE pay-per-second ticks and enforces exact hard budget cap', async () => {
    const res = await fetch(`${baseUrl}/api/stream/meter?tickCkb=0.05&budgetCkb=0.15&intervalMs=50`);
    assert.equal(res.status, 200);
    const text = await res.text();
    const tickMatches = text.match(/event: tick/g) || [];
    assert.equal(tickMatches.length, 3);
    assert.ok(text.includes('event: budget_reached'));
    assert.ok(text.includes('"totalSpentCkb":0.15'));
  });

  it('exposes spec-compliant Fiber v0.10.1 JSON-RPC 2.0 on POST /fiber-rpc and BTC CCH quote', async () => {
    const rpcRes = await fetch(`${baseUrl}/fiber-rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 42, jsonrpc: '2.0', method: 'node_info', params: [] }),
    });
    const rpc = await rpcRes.json();
    assert.equal(rpc.id, 42);
    assert.ok(rpc.result.node_id.startsWith('0x'));
    assert.equal(rpc.result.chain_hash, '0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606');

    const invRpc = await (
      await fetch(`${baseUrl}/fiber-rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 43,
          jsonrpc: '2.0',
          method: 'new_invoice',
          params: [{ amount: '0x5f5e100', currency: 'Fibt', description: 'Direct RPC test' }],
        }),
      })
    ).json();
    assert.ok(invRpc.result.invoice_address.startsWith('fibt'));

    const cch = await (
      await fetch(`${baseUrl}/api/fiber/cch-quote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invoice: invRpc.result.invoice_address }),
      })
    ).json();
    assert.equal(cch.ok, true);
    assert.ok(cch.order.incoming_invoice.startsWith('lntb'));
  });

  it('opens a new Fiber channel and inspects real CKB testnet address capacity', async () => {
    const openRes = await fetch(`${baseUrl}/api/fiber/open-channel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fundingCkb: 150 }),
    });
    assert.equal(openRes.status, 201);

    const inspectRes = await fetch(
      `${baseUrl}/api/ckb/inspect?address=ckt1qyqrdsefa43s6m882pcj53m4gdnj4k440axqswmu83`
    );
    assert.equal(inspectRes.status, 200);
    const report = await inspectRes.json();
    assert.equal(report.network, 'testnet');
    assert.ok(report.balanceCkb > 100);
    assert.equal(report.fiberReadiness.readyForChannel, true);
  });

  it('prevents concurrent parallel double-execution race with same L402 credential', async () => {
    const ch = await (await fetch(`${baseUrl}/v1/metered/ckb-chain-oracle`)).json();
    await fetch(`${baseUrl}/api/fiber/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invoice: ch.challenge.invoice }),
    });
    const headers = { Authorization: `L402 ${ch.challenge.macaroon}:` };
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/v1/metered/ckb-chain-oracle`, { headers }),
      fetch(`${baseUrl}/v1/metered/ckb-chain-oracle`, { headers }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
  });
});
