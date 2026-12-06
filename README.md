# ⚡ FiberMeter

**Pay-Per-Call & Pay-Per-Second L402 + Hold-Invoice API Marketplace on Nervos CKB Fiber Network**

> Built for **Show Me the Use Case: Fiber Network Product Hackathon** (December 2026).  
> Zero npm dependencies · Node.js 20+ · Live Nervos CKB Testnet & Mainnet RPC · Protocol-accurate `nervosnetwork/fiber v0.10.1` JSON-RPC 2.0.

---

## The Problem

1. **Card Rails Break Micropayments**: Credit card processors charge `2.9% + $0.30` per transaction. Monetizing a `$0.005` AI inference, FX quote, or on-chain lookup call on Stripe costs **`$30,014.50` in fees on `$500` of revenue** (unviable).
2. **Subscription Fatigue & Emerging-Market Exclusion**: Indie developers, researchers, and autonomous AI agents across Southeast Asia and global markets face `$20–$200/mo` SaaS walls and require international corporate cards just to run 50 API calls.
3. **Naive L402 Paywalls Put Buyers at Risk**: Standard HTTP 402 paywalls require paying an invoice *before* the API runs. If the upstream API times out (`503`) or fails mid-flight, the buyer loses their funds.

## The Solution: FiberMeter

**FiberMeter** is a user-facing metered API marketplace and self-service merchant gateway powered by **Nervos Fiber Network (`fnn v0.10.1`)**:

- **Atomic Hold-Invoice Escrow (Zero-Loss Delivery)**: Uses Fiber's native Hold Invoice flow (`new_invoice` with `payment_hash` only → `Received` HTLC hold → `settle_invoice` on HTTP `200 OK`, or `cancel_invoice` with **100% Shannon refund** on HTTP `5xx`).
- **Standard L402 Interoperability**: Supports `WWW-Authenticate: L402 macaroon="...", invoice="fibt..."` and `Authorization: L402 <macaroon>:<preimage>` with chained HMAC-SHA256 caveats (`resource`, `price_shannons`, `hold_escrow`, `exp`) and single-use replay protection.
- **Pay-Per-Second Streaming Telemetry (SSE)**: Metered live data streams that settle per-tick Fiber micro-invoices under a hard user-defined budget cap with an instant kill-switch.
- **Live On-Chain CKB Readiness Inspector**: Pure-JS RFC-0021 Bech32/Bech32m address decoder (`ckt1...` / `ckb1...`, both short and full formats) backed by live `get_cells_capacity` queries against `https://testnet.ckb.dev/` and `https://mainnet.ckb.dev/`.
- **60-Second Merchant Studio & ROI Calculator**: Publish a new pay-per-call L402 endpoint from the browser and compare exact monthly net margins across Fiber Network, CKB Layer 1, and Stripe using live CoinGecko CKB/USD pricing.
- **Cross-Chain Hub (CCH) Quote Support**: Demonstrates `receive_btc` invoice bridging from Bitcoin Lightning into CKB Fiber settlements.

---

## Architecture & Hold-Invoice Escrow Sequence

```mermaid
sequenceDiagram
    autonumber
    participant Client as Buyer / AI Agent
    participant GW as FiberMeter L402 Gateway
    participant Fiber as Fiber Node (v0.10.1 RPC)
    participant API as Live Upstream / CKB RPC

    Client->>GW: GET /v1/metered/ckb-chain-oracle
    GW->>GW: Generate secret preimage S, compute H = SHA-256(S)
    GW->>Fiber: new_invoice({ amount, payment_hash: H, currency: "Fibt" })
    Fiber-->>GW: invoice_address (fibt...) [status: Open]
    GW-->>Client: HTTP 402 + WWW-Authenticate: L402 macaroon="...", invoice="fibt..."

    Client->>Fiber: send_payment({ invoice, dry_run: true })
    Fiber-->>Client: Lowest-fee multi-hop route quote (Dijkstra)

    Client->>Fiber: send_payment({ invoice })
    Fiber-->>Client: status: Inflight (HTLC locked; invoice -> Received)

    Client->>GW: GET /v1/metered/ckb-chain-oracle (Authorization: L402 <mac>:)
    GW->>Fiber: get_invoice({ payment_hash: H }) -> verify status == "Received"
    GW->>API: Execute live request (e.g. testnet.ckb.dev)

    alt Upstream returns 200 OK
        GW->>Fiber: settle_invoice({ payment_hash: H, payment_preimage: S })
        Fiber-->>GW: HTLC released to merchant (invoice -> Paid)
        GW-->>Client: HTTP 200 OK + payload + X-Fiber-Preimage: S
    else Upstream returns 5xx / times out
        GW->>Fiber: cancel_invoice({ payment_hash: H })
        Fiber-->>GW: 100% of Shannons & routing fee refunded (invoice -> Cancelled)
        GW-->>Client: HTTP 503 + refund receipt (0 Shannons charged)
    end
```

---

## Live vs Simulated Components (Transparency Disclosure)

| Component | Status | Implementation Detail |
|---|---|---|
| **Nervos CKB Testnet RPC** | **LIVE** | Direct JSON-RPC 2.0 to `https://testnet.ckb.dev/` (`get_tip_header`, `get_blockchain_info`, `get_fee_rate_statistics`, `get_cells_capacity`) |
| **Nervos CKB Mainnet RPC** | **LIVE** | Direct JSON-RPC 2.0 to `https://mainnet.ckb.dev/` (`get_tip_header`, `get_cells_capacity`) |
| **CKB Address Codec (RFC-0021)** | **LIVE CRYPTO** | Pure-JS Bech32 (`0x01` short) & Bech32m (`0x00` full) encoder/decoder with checksum validation |
| **CKB/USD Market Price Feed** | **LIVE** | CoinGecko public spot & 24h change endpoint (with 60s TTL cache and fallback reference if offline) |
| **L402 Macaroons & SHA-256 HTLC** | **LIVE CRYPTO** | Real Node `crypto` chained HMAC-SHA256 caveats, timing-safe signature verification, SHA-256 preimage verification, replay protection |
| **Fiber Node RPC Layer (`v0.10.1`)** | **DUAL MODE** | **Default (`FIBER_MODE=sandbox`)**: Built-in protocol-spec Fiber `v0.10.1` JSON-RPC 2.0 node with Dijkstra min-fee routing, Hold-Invoice state machine, channel balances, and CCH quote simulation for instant zero-setup judging. **Live (`FIBER_MODE=live`)**: Forwards identical JSON-RPC 2.0 calls directly to a real running `fnn v0.10.1` node (`FIBER_RPC_URL`). |

---

## Quick Start (Zero Dependencies)

Requires **Node.js 20+** (no `npm install` needed).

```bash
git clone https://github.com/xianshishiyitouzhu-blip/fiber-meter.git
cd fiber-meter

# Start the full-stack app + L402 gateway + /fiber-rpc server
npm start
# -> Open http://127.0.0.1:4020
```

### Run Automated Tests & Autonomous CLI Agent Demo

```bash
# Run all 22 unit + live end-to-end integration tests (queries live testnet.ckb.dev)
npm test

# Run offline deterministic CI mode (no network calls)
SKIP_LIVE_RPC=1 npm test

# Run the standalone autonomous AI agent CLI walkthrough
npm run demo:cli
```

### Connect to a Live Nervos Fiber (`fnn v0.10.1`) Testnet Node

1. Claim free CKB Pudge testnet tokens from [https://faucet.nervos.org/](https://faucet.nervos.org/).
2. Place a testnet `config.yml` in the Docker volume and launch `fnn`:

```bash
cp .env.example .env
# Set FIBER_SECRET_KEY_PASSWORD in .env
docker compose -f docker-compose.fnn.yml up -d

# Start FiberMeter connected directly to your live fnn RPC
FIBER_MODE=live FIBER_RPC_URL=http://127.0.0.1:8227 npm start
```

---

## Fiber v0.10.1 JSON-RPC 2.0 Surface (`POST /fiber-rpc`)

FiberMeter implements and consumes official `nervosnetwork/fiber v0.10.1` RPC signatures:

- **Info & Peers**: `node_info`, `list_peers`
- **Channels & Graph**: `list_channels`, `open_channel`, `graph_nodes`, `graph_channels`
- **Invoices (Standard + Hold)**: `new_invoice`, `parse_invoice`, `get_invoice`, `settle_invoice`, `cancel_invoice`
- **Payments & Routing**: `send_payment` (including `dry_run: true` fee estimation), `get_payment`, `list_payments`
- **Cross-Chain Hub (CCH)**: `receive_btc`, `get_cch_order`

---

## Key HTTP Endpoints

| Method | Path | Description |
|---|---|---|
| `GET` | `/` | Interactive FiberMeter Web Studio (6 tabs) |
| `GET` | `/api/health` | Service status, active Fiber mode, and transparency manifest |
| `GET` | `/api/telemetry` | Live CKB Pudge Testnet & Mainnet headers, epoch progress, fee rates, CKB/USD |
| `GET` | `/api/ckb/inspect?address=ckt1...` | Live RFC-0021 decode + `get_cells_capacity` Fiber channel readiness check |
| `GET` / `POST` | `/api/catalog` | List metered APIs or register a new merchant L402 endpoint |
| `GET` | `/api/economics` | Fiber vs CKB L1 vs Stripe monthly fee comparison |
| `GET` | `/api/fiber/state` | Channel balances, SVG graph topology data, payments, and receipts |
| `POST` | `/api/fiber/quote` | `dry_run` Dijkstra route quote for any `fibt...` invoice |
| `POST` | `/api/fiber/pay` | Execute `send_payment` (locks HTLC on Hold Invoices) |
| `POST` | `/api/fiber/open-channel` | Open a new Fiber payment channel (min `99 CKB`) |
| `POST` | `/api/fiber/cch-quote` | Generate an indicative BTC Lightning → Fiber CCH order |
| `GET` | `/api/stream/meter` | Server-Sent Events pay-per-second stream with hard budget cap |
| `GET` | `/v1/metered/:id` | L402-protected metered API route (`402` challenge → `200` settle / `503` refund) |
| `POST` | `/fiber-rpc` | Spec-compliant Fiber `v0.10.1` JSON-RPC 2.0 proxy/node |

---

## Target Audience, Market Viability & Roadmap

- **Beachhead Audience**:
  1. **Southeast Asia & Global Indie API Builders** priced out of Stripe's `$0.30` minimum fee and lacking US/EU merchant accounts (FX feeds, weather, regional scraping, compliance checks, domain-specific AI tools).
  2. **Autonomous AI Agent Frameworks** (MCP servers, LangGraph/AutoGen tool-calling agents) needing zero-KYC, instant pay-per-call tool execution with strict session budget caps and zero-loss refunds on tool failure.
- **Unit Economics (100,000 calls/mo @ `$0.005`/call = `$500` gross revenue)**:
  - **Stripe (`2.9% + $0.30`)**: `$30,014.50` fees → **`-$29,514.50` net** (impossible)
  - **FiberMeter (`0.1%` routing + amortized L1 open/close)**: `~$0.50` fees → **`$499.50` net** (**>60,000× lower fees**)
  - **Revenue Model**: Optional `0.25%` hosted gateway fee on settled `200 OK` calls only (never on refunded failures), plus Managed Fiber LSP liquidity routing for non-technical API merchants.
- **Roadmap**:
  - **Phase 1 (Current MVP)**: Dual-mode Fiber `v0.10.1` Hold-Invoice L402 gateway, live CKB Testnet/Mainnet telemetry, RFC-0021 readiness inspector, SSE streaming meter, Merchant Studio, CLI agent demo.
  - **Phase 2 (Q1 2027)**: Stablecoin UDT pricing (`USDI` / `RUSD` via `udt_type_script`), Fiber `v0.11` Hosted LSP tenant onboarding (`fiber-lsp-sdk`) so merchants accept payments without running their own node, and reverse-proxy forwarding to external merchant origins with signed webhook receipts.
  - **Phase 3 (Q2 2027)**: Native `@fibermeter/mcp` plugin for Claude/Cursor/OpenAI agent toolchains, live BTC Lightning CCH settlement, and automated circular channel rebalancing via `build_router` + `send_payment_with_router`.

---

## License

MIT — see [LICENSE](./LICENSE).
