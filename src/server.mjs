import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { CkbLiveClient, ckbToShannons, shannonsToCkb } from './ckb/rpc.mjs';
import { FiberClient } from './fiber/client.mjs';
import { toHexQty, fromHexQty } from './fiber/codec.mjs';
import { CatalogStore, computeRailComparison } from './marketplace/catalog.mjs';
import { MeteredGateway } from './marketplace/gateway.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Expose-Headers':
      'WWW-Authenticate, X-Fiber-Payment-Status, X-Fiber-Payment-Hash, X-Fiber-Preimage, X-Fiber-Escrow',
    ...extraHeaders,
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 256 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Request payload too large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function serveStatic(reqPath, res) {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(PUBLIC_DIR, '.' + safePath);
  if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
    sendJson(res, 403, { error: 'forbidden' });
    return true;
  }
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    return false;
  }
  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(resolved).pipe(res);
  return true;
}

export function createFiberMeterApp(configOverrides = {}) {
  const config = loadConfig(configOverrides);
  const ckb = configOverrides.ckbClient || new CkbLiveClient({
    testnetRpcUrl: config.ckbTestnetRpcUrl,
    mainnetRpcUrl: config.ckbMainnetRpcUrl,
    coingeckoUrl: config.coingeckoUrl,
  });
  const fiber = configOverrides.fiberClient || new FiberClient({
    mode: config.fiberMode,
    rpcUrl: config.fiberRpcUrl,
    currency: config.fiberCurrency,
  });
  const catalog = new CatalogStore();
  const gateway = new MeteredGateway({ config, fiber, ckb, catalog });

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        });
        res.end();
        return;
      }

      const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = parsedUrl.pathname;

      // Health & transparency audit status
      if (req.method === 'GET' && pathname === '/api/health') {
        const nodeInfo = await fiber.nodeInfo();
        sendJson(res, 200, {
          ok: true,
          service: 'FiberMeter',
          version: '1.0.0',
          fiberMode: fiber.mode,
          fiberSpecVersion: 'v0.10.1',
          fiberNodeId: nodeInfo.node_id,
          transparency: {
            ckbTestnetRpc: { status: 'LIVE', endpoint: config.ckbTestnetRpcUrl },
            ckbMainnetRpc: { status: 'LIVE', endpoint: config.ckbMainnetRpcUrl },
            marketPriceFeed: { status: 'LIVE', provider: 'CoinGecko Public API' },
            l402MacaroonCrypto: { status: 'LIVE_CRYPTO', algorithm: 'HMAC-SHA256 + SHA-256 HTLC' },
            fiberChannelLayer: {
              status: fiber.mode === 'live' ? 'LIVE_FNN_NODE' : 'SPEC_ACCURATE_SANDBOX',
              note:
                fiber.mode === 'live'
                  ? `Connected directly to live fnn node at ${config.fiberRpcUrl}`
                  : 'Running built-in Fiber v0.10.1 JSON-RPC 2.0 simulator for zero-setup demos. Set FIBER_MODE=live and FIBER_RPC_URL to attach a real fnn node.',
            },
          },
        });
        return;
      }

      // Live CKB network telemetry
      if (req.method === 'GET' && pathname === '/api/telemetry') {
        const force = parsedUrl.searchParams.get('refresh') === '1';
        const telemetry = await ckb.getLiveNetworkTelemetry({ forceRefresh: force });
        sendJson(res, 200, telemetry);
        return;
      }

      // Direct CKB Address Fiber-Readiness lookup (free preview utility)
      if (req.method === 'GET' && pathname === '/api/ckb/inspect') {
        const address = parsedUrl.searchParams.get('address');
        if (!address) {
          sendJson(res, 400, { error: 'missing_address', example: 'ckt1qyqrdsefa43s6m882pcj53m4gdnj4k440axqswmu83' });
          return;
        }
        try {
          const report = await ckb.inspectAddressReadiness(address);
          sendJson(res, 200, report);
        } catch (err) {
          sendJson(res, 400, { error: 'address_inspect_failed', reason: err.message });
        }
        return;
      }

      // Marketplace catalog + aggregate stats
      if (req.method === 'GET' && pathname === '/api/catalog') {
        const price = await ckb.getCkbPriceUsd();
        const items = catalog.list().map((it) => ({
          ...it,
          estimatedUsd: Number((it.priceCkb * price.usd).toFixed(6)),
        }));
        sendJson(res, 200, { ckbPriceUsd: price.usd, items });
        return;
      }

      // Register a custom merchant API
      if (req.method === 'POST' && pathname === '/api/catalog') {
        const body = await readJsonBody(req);
        try {
          const created = catalog.registerCustomEndpoint(body);
          sendJson(res, 201, { ok: true, endpoint: created });
        } catch (err) {
          sendJson(res, 400, { error: 'invalid_endpoint', reason: err.message });
        }
        return;
      }

      // Unit-economics comparator (Fiber vs CKB L1 vs Stripe)
      if (req.method === 'GET' && pathname === '/api/economics') {
        const callPriceUsd = Math.max(0.00001, Number(parsedUrl.searchParams.get('callPriceUsd') ?? 0.005));
        const monthlyCalls = Math.max(1, Math.min(100_000_000, Number(parsedUrl.searchParams.get('monthlyCalls') ?? 100_000)));
        const telemetry = await ckb.getLiveNetworkTelemetry();
        const result = computeRailComparison({
          callPriceUsd,
          monthlyCalls,
          ckbPriceUsd: telemetry.ckbPrice.usd,
          l1FeeCkb: telemetry.testnet?.estChannelOpenFeeCkb ?? 0.00013,
        });
        sendJson(res, 200, result);
        return;
      }

      // Fiber graph, balances, channels, payments, receipts
      if (req.method === 'GET' && pathname === '/api/fiber/state') {
        const [nodeInfo, graphNodes, graphChannels, channelsRes, paymentsRes] = await Promise.all([
          fiber.nodeInfo(),
          fiber.graphNodes(),
          fiber.graphChannels(),
          fiber.listChannels(),
          fiber.listPayments(),
        ]);
        const balances =
          fiber.mode === 'sandbox'
            ? {
                buyerCkb: shannonsToCkb(fiber.sandbox.getBuyerTotalBalanceShannons()),
                buyerShannons: fiber.sandbox.getBuyerTotalBalanceShannons().toString(),
                merchantCkb: shannonsToCkb(fiber.sandbox.getMerchantTotalBalanceShannons()),
                merchantShannons: fiber.sandbox.getMerchantTotalBalanceShannons().toString(),
                inFlightCkb: shannonsToCkb(fiber.sandbox.getInFlightTotalShannons()),
                inFlightShannons: fiber.sandbox.getInFlightTotalShannons().toString(),
              }
            : null;
        sendJson(res, 200, {
          mode: fiber.mode,
          nodeInfo,
          balances,
          nodes: graphNodes.nodes || [],
          channels: channelsRes.channels || [],
          graphChannels: graphChannels.channels || [],
          payments: (paymentsRes.payments || []).slice(0, 25),
          receipts: gateway.receipts.slice(0, 25),
          events: fiber.mode === 'sandbox' ? fiber.sandbox.events.slice(0, 30) : [],
        });
        return;
      }

      // Buyer wallet actions (dry_run route quote, pay invoice, open channel, BTC CCH quote)
      if (req.method === 'POST' && pathname === '/api/fiber/quote') {
        const { invoice } = await readJsonBody(req);
        try {
          const parsed = await fiber.parseInvoice(invoice);
          const quote = await fiber.sendPayment({ invoice, dry_run: true });
          const feeShannons = fromHexQty(quote.fee || '0x0');
          const amtShannons = fromHexQty(parsed.invoice.amount || '0x0');
          sendJson(res, 200, {
            ok: true,
            amountShannons: amtShannons.toString(),
            amountCkb: shannonsToCkb(amtShannons),
            feeShannons: feeShannons.toString(),
            feeCkb: shannonsToCkb(feeShannons),
            routers: quote.routers,
            invoice: parsed.invoice,
          });
        } catch (err) {
          sendJson(res, 400, { error: 'quote_failed', reason: err.message });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/fiber/pay') {
        const { invoice } = await readJsonBody(req);
        try {
          const payment = await fiber.sendPayment({ invoice });
          const invState = await fiber.getInvoice(payment.payment_hash);
          sendJson(res, 200, {
            ok: true,
            payment,
            invoiceStatus: invState.status,
          });
        } catch (err) {
          sendJson(res, 400, { error: 'payment_failed', reason: err.message });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/fiber/open-channel') {
        const { peerId, fundingCkb } = await readJsonBody(req);
        try {
          const amountShannons = ckbToShannons(Number(fundingCkb || 200));
          const result = await fiber.openChannel({
            peer_id: peerId,
            funding_amount: toHexQty(amountShannons),
          });
          sendJson(res, 201, { ok: true, ...result, fundingCkb: shannonsToCkb(amountShannons) });
        } catch (err) {
          sendJson(res, 400, { error: 'open_channel_failed', reason: err.message });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/fiber/cch-quote') {
        const { invoice } = await readJsonBody(req);
        try {
          const order = await fiber.receiveBtc(invoice);
          sendJson(res, 200, { ok: true, order });
        } catch (err) {
          sendJson(res, 400, { error: 'cch_quote_failed', reason: err.message });
        }
        return;
      }

      // Spec-compliant Fiber v0.10.1 JSON-RPC 2.0 endpoint (direct RPC access for wallets/SDKs/CLI)
      if (req.method === 'POST' && pathname === '/fiber-rpc') {
        const rpcReq = await readJsonBody(req);
        const id = rpcReq.id ?? 1;
        if (!rpcReq.method || typeof rpcReq.method !== 'string') {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            error: { code: -32600, message: 'Invalid JSON-RPC Request: missing method' },
          });
          return;
        }
        try {
          const firstParam = Array.isArray(rpcReq.params) ? rpcReq.params[0] || {} : rpcReq.params || {};
          const result = await fiber.call(rpcReq.method, firstParam);
          sendJson(res, 200, { jsonrpc: '2.0', id, result });
        } catch (err) {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            error: { code: err.rpcCode || -32000, message: err.message },
          });
        }
        return;
      }

      // Pay-Per-Second Live Streaming Telemetry Meter (SSE with per-tick Fiber micro-invoices + hard budget cap)
      if (req.method === 'GET' && pathname === '/api/stream/meter') {
        const tickCkb = Math.max(0.01, Math.min(5, Number(parsedUrl.searchParams.get('tickCkb') ?? 0.05)));
        const budgetCkb = Math.max(tickCkb, Math.min(50, Number(parsedUrl.searchParams.get('budgetCkb') ?? 0.25)));
        const intervalMs = Math.max(50, Math.min(5000, Number(parsedUrl.searchParams.get('intervalMs') ?? 1200)));
        const maxTicks = Math.min(20, Math.floor(budgetCkb / tickCkb + 1e-9));

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*',
        });

        let tick = 0;
        let spentShannons = 0n;
        const tickShannons = ckbToShannons(tickCkb);
        let closed = false;

        req.on('close', () => {
          closed = true;
        });

        const sendEvent = (event, data) => {
          if (closed) return;
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        sendEvent('session_start', {
          tickCkb,
          budgetCkb,
          maxTicks,
          intervalMs,
          currency: config.fiberCurrency,
        });

        const runTick = async () => {
          if (closed) return;
          if (tick >= maxTicks) {
            sendEvent('budget_reached', {
              ticksCompleted: tick,
              totalSpentCkb: shannonsToCkb(spentShannons),
              totalSpentShannons: spentShannons.toString(),
              message: 'Hard session budget cap reached — stream terminated automatically.',
            });
            res.end();
            return;
          }
          tick += 1;
          try {
            const inv = await fiber.newInvoice({
              amount: toHexQty(tickShannons),
              description: `FiberMeter Stream Tick #${tick}`,
              expiry: toHexQty(300),
            });
            const pay = await fiber.sendPayment({ invoice: inv.invoice_address });
            spentShannons += tickShannons;
            const telemetry = await ckb.getLiveNetworkTelemetry();
            const feeShannons = fromHexQty(pay.fee || '0x0');

            sendEvent('tick', {
              tick,
              maxTicks,
              chargedCkb: tickCkb,
              feeShannons: feeShannons.toString(),
              totalSpentCkb: shannonsToCkb(spentShannons),
              budgetCkb,
              remainingCkb: Number(Math.max(0, budgetCkb - shannonsToCkb(spentShannons)).toFixed(6)),
              paymentHash: pay.payment_hash,
              paymentPreimage: pay.payment_preimage,
              liveCkbTip: telemetry.testnet?.blockNumber ?? null,
              liveCkbUsd: telemetry.ckbPrice.usd,
              timestamp: new Date().toISOString(),
            });

            if (tick >= maxTicks) {
              sendEvent('budget_reached', {
                ticksCompleted: tick,
                totalSpentCkb: shannonsToCkb(spentShannons),
                totalSpentShannons: spentShannons.toString(),
                message: 'Hard session budget cap reached — stream terminated automatically.',
              });
              res.end();
              return;
            }
            setTimeout(runTick, intervalMs);
          } catch (err) {
            sendEvent('stream_error', { tick, reason: err.message });
            res.end();
          }
        };

        runTick();
        return;
      }

      // L402 Metered Gateway Routes: GET /v1/metered/:id
      const meteredMatch = pathname.match(/^\/v1\/metered\/([a-z0-9-]+)$/i);
      if (req.method === 'GET' && meteredMatch) {
        const endpointId = meteredMatch[1].toLowerCase();
        const result = await gateway.handleMeteredRequest(endpointId, {
          authHeader: req.headers.authorization || '',
          queryParams: parsedUrl.searchParams,
        });
        sendJson(res, result.statusCode, result.body, result.headers);
        return;
      }

      // Serve static Web UI
      if (req.method === 'GET' && serveStatic(pathname, res)) {
        return;
      }

      sendJson(res, 404, { error: 'not_found', path: pathname });
    } catch (err) {
      sendJson(res, 500, { error: 'internal_server_error', reason: err.message });
    }
  });

  return { server, config, ckb, fiber, catalog, gateway };
}

// Start server when executed directly
const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectRun) {
  const { server, config } = createFiberMeterApp();
  server.listen(config.port, config.host, () => {
    console.log(`\n⚡ FiberMeter running at http://${config.host}:${config.port}`);
    console.log(`   Fiber Mode : ${config.fiberMode.toUpperCase()} (v0.10.1 JSON-RPC 2.0 at /fiber-rpc)`);
    console.log(`   CKB RPC    : ${config.ckbTestnetRpcUrl} (LIVE Pudge Testnet)`);
    console.log(`   Gateway    : http://${config.host}:${config.port}/v1/metered/ckb-chain-oracle\n`);
  });
}
