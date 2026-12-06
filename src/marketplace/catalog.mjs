import { ckbToShannons, shannonsToCkb } from '../ckb/rpc.mjs';

export function buildDefaultCatalog() {
  return [
    {
      id: 'ckb-chain-oracle',
      name: 'CKB Chain Intelligence & Fee Oracle',
      category: 'On-Chain Data',
      provider: 'FiberMeter Core',
      method: 'GET',
      path: '/v1/metered/ckb-chain-oracle',
      priceCkb: 0.25,
      priceShannons: ckbToShannons(0.25).toString(),
      asset: 'CKB',
      holdEscrow: true,
      liveDataSource: 'LIVE: testnet.ckb.dev + mainnet.ckb.dev + CoinGecko API',
      description:
        'Real-time Nervos CKB Pudge Testnet & Mainnet tip headers, epoch progress math, mempool fee rate statistics, and optimal Fiber channel-open L1 fee estimates.',
      sampleQuery: '',
      builtin: true,
    },
    {
      id: 'ckb-address-inspector',
      name: 'CKB Cell Balance & Fiber Channel Readiness',
      category: 'Wallet & Indexer',
      provider: 'FiberMeter Core',
      method: 'GET',
      path: '/v1/metered/ckb-address-inspector',
      priceCkb: 0.35,
      priceShannons: ckbToShannons(0.35).toString(),
      asset: 'CKB',
      holdEscrow: true,
      liveDataSource: 'LIVE: RFC-0021 Bech32/Bech32m decode + testnet.ckb.dev get_cells_capacity',
      description:
        'Decodes any CKB testnet/mainnet address (ckt1/ckb1), queries live on-chain cell capacity, deducts the 61 CKB change cell reserve, and computes max Fiber channel liquidity.',
      sampleQuery: '?address=ckt1qyqrdsefa43s6m882pcj53m4gdnj4k440axqswmu83',
      builtin: true,
    },
    {
      id: 'market-brief',
      name: 'Live CKB & Micro-Payment Economics Brief',
      category: 'AI & Market Feed',
      provider: 'Nusantara Quant API',
      method: 'GET',
      path: '/v1/metered/market-brief',
      priceCkb: 0.5,
      priceShannons: ckbToShannons(0.5).toString(),
      asset: 'CKB',
      holdEscrow: true,
      liveDataSource: 'LIVE: CoinGecko CKB/USD + live L1 fee benchmark',
      description:
        'Structured machine-readable agent brief combining live CKB/USD spot & 24h momentum with real-time Fiber vs Stripe vs CKB L1 settlement cost ratios.',
      sampleQuery: '',
      builtin: true,
    },
    {
      id: 'fault-injection-503',
      name: 'Hold-Invoice Fault Test (Simulated 503 Refund)',
      category: 'Escrow Verification',
      provider: 'FiberMeter QA Lab',
      method: 'GET',
      path: '/v1/metered/fault-injection-503',
      priceCkb: 0.4,
      priceShannons: ckbToShannons(0.4).toString(),
      asset: 'CKB',
      holdEscrow: true,
      liveDataSource: 'DETERMINISTIC: Forces upstream HTTP 503 to prove atomic cancel_invoice refund',
      description:
        'Intentionally fails mid-flight after your Fiber HTLC is held in `Received` state. FiberMeter automatically calls `cancel_invoice` and refunds 100% of your Shannons.',
      sampleQuery: '',
      builtin: true,
    },
  ];
}

export class CatalogStore {
  constructor() {
    this.items = new Map();
    for (const entry of buildDefaultCatalog()) {
      this.items.set(entry.id, {
        ...entry,
        stats: {
          challengesIssued: 0,
          callsSettled: 0,
          callsRefunded: 0,
          revenueShannons: '0',
          refundedShannons: '0',
        },
      });
    }
  }

  list() {
    return [...this.items.values()];
  }

  get(id) {
    return this.items.get(id) || null;
  }

  registerCustomEndpoint({ id, name, category = 'Merchant API', provider = 'Community Builder', priceCkb, holdEscrow = true, description, responseTemplate }) {
    const slug = String(id || name || '')
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);
    if (!slug || slug.length < 3) {
      throw new Error('Endpoint name/slug must contain at least 3 alphanumeric characters');
    }
    if (this.items.has(slug)) {
      throw new Error(`Endpoint "${slug}" already exists`);
    }
    const priceNum = Number(priceCkb);
    if (!Number.isFinite(priceNum) || priceNum <= 0 || priceNum > 1000) {
      throw new Error('priceCkb must be between 0.0001 and 1000 CKB');
    }
    const priceShannons = ckbToShannons(priceNum);
    const entry = {
      id: slug,
      name: String(name || slug).trim().slice(0, 80),
      category: String(category).trim().slice(0, 32),
      provider: String(provider).trim().slice(0, 48),
      method: 'GET',
      path: `/v1/metered/${slug}`,
      priceCkb: shannonsToCkb(priceShannons),
      priceShannons: priceShannons.toString(),
      asset: 'CKB',
      holdEscrow: Boolean(holdEscrow),
      liveDataSource: 'MERCHANT: Custom L402 metered route (hosted on FiberMeter gateway)',
      description: String(description || 'Custom pay-per-call API monetized via Nervos Fiber L402.').trim().slice(0, 280),
      responseTemplate: responseTemplate || {
        message: `Verified L402 payload from ${name || slug}`,
        tier: 'pay-per-call',
      },
      sampleQuery: '',
      builtin: false,
      createdAt: new Date().toISOString(),
      stats: {
        challengesIssued: 0,
        callsSettled: 0,
        callsRefunded: 0,
        revenueShannons: '0',
        refundedShannons: '0',
      },
    };
    this.items.set(slug, entry);
    return entry;
  }

  recordChallenge(id) {
    const it = this.items.get(id);
    if (it) it.stats.challengesIssued += 1;
  }

  recordSettlement(id, amountShannons) {
    const it = this.items.get(id);
    if (!it) return;
    it.stats.callsSettled += 1;
    it.stats.revenueShannons = (BigInt(it.stats.revenueShannons) + BigInt(amountShannons)).toString();
  }

  recordRefund(id, amountShannons) {
    const it = this.items.get(id);
    if (!it) return;
    it.stats.callsRefunded += 1;
    it.stats.refundedShannons = (BigInt(it.stats.refundedShannons) + BigInt(amountShannons)).toString();
  }
}

export function computeRailComparison({ callPriceUsd = 0.005, monthlyCalls = 100_000, ckbPriceUsd = 0.00153, l1FeeCkb = 0.00013 }) {
  const grossUsd = callPriceUsd * monthlyCalls;

  // Stripe standard card fee: 2.9% + $0.30 per transaction
  const stripeFeePerCall = callPriceUsd * 0.029 + 0.3;
  const stripeTotalFee = stripeFeePerCall * monthlyCalls;
  const stripeNet = grossUsd - stripeTotalFee;

  // On-chain L1 settlement per call
  const l1FeePerCall = l1FeeCkb * ckbPriceUsd;
  const l1TotalFee = l1FeePerCall * monthlyCalls;

  // Fiber Network off-chain routing fee: ~0.1% proportional (1,000 ppm) + 1 amortized L1 channel open/close
  const fiberRoutingFeePerCall = callPriceUsd * 0.001;
  const fiberChannelAmortized = l1FeePerCall * 2;
  const fiberTotalFee = fiberRoutingFeePerCall * monthlyCalls + fiberChannelAmortized;
  const fiberNet = grossUsd - fiberTotalFee;

  return {
    inputs: { callPriceUsd, monthlyCalls, grossRevenueUsd: Number(grossUsd.toFixed(2)), ckbPriceUsd },
    rails: {
      fiber: {
        name: 'Nervos Fiber Network (L402)',
        feePerCallUsd: Number(fiberRoutingFeePerCall.toFixed(8)),
        totalFeesUsd: Number(fiberTotalFee.toFixed(4)),
        netMerchantUsd: Number(fiberNet.toFixed(2)),
        feePct: grossUsd > 0 ? Number(((fiberTotalFee / grossUsd) * 100).toFixed(3)) : 0,
        finalityMs: '~60 ms',
        viable: fiberNet > 0,
      },
      ckbL1: {
        name: 'CKB Layer 1 (Per-Call Tx)',
        feePerCallUsd: Number(l1FeePerCall.toFixed(8)),
        totalFeesUsd: Number(l1TotalFee.toFixed(4)),
        netMerchantUsd: Number((grossUsd - l1TotalFee).toFixed(2)),
        feePct: grossUsd > 0 ? Number(((l1TotalFee / grossUsd) * 100).toFixed(3)) : 0,
        finalityMs: '~8,000–12,000 ms',
        viable: grossUsd > l1TotalFee,
      },
      stripe: {
        name: 'Stripe Card (2.9% + $0.30)',
        feePerCallUsd: Number(stripeFeePerCall.toFixed(4)),
        totalFeesUsd: Number(stripeTotalFee.toFixed(2)),
        netMerchantUsd: Number(stripeNet.toFixed(2)),
        feePct: grossUsd > 0 ? Number(((stripeTotalFee / grossUsd) * 100).toFixed(1)) : 0,
        finalityMs: 'T+2 days payout',
        viable: stripeNet > 0,
      },
    },
    fiberSavingsVsStripeUsd: Number((stripeTotalFee - fiberTotalFee).toFixed(2)),
    feeReductionMultiple: fiberTotalFee > 0 ? Math.round(stripeTotalFee / fiberTotalFee) : 0,
  };
}
