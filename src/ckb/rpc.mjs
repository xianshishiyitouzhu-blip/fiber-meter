import dns from 'node:dns';
import { parseCkbAddress } from './bech32.mjs';

dns.setDefaultResultOrder('ipv4first');

const SHANNONS_PER_CKB = 100_000_000n;

export function decodeCkbEpoch(epochHex) {
  const raw = BigInt(epochHex || '0x0');
  const number = Number(raw & 0xffffffn);
  const index = Number((raw >> 24n) & 0xffffn);
  const length = Number((raw >> 40n) & 0xffffn);
  const progressPct = length > 0 ? Number(((index / length) * 100).toFixed(2)) : 0;
  return { number, index, length, progressPct };
}

export function shannonsToCkb(shannons) {
  const bi = typeof shannons === 'bigint' ? shannons : BigInt(shannons);
  const whole = bi / SHANNONS_PER_CKB;
  const frac = (bi < 0n ? -bi : bi) % SHANNONS_PER_CKB;
  return Number(`${whole}.${frac.toString().padStart(8, '0')}`);
}

export function ckbToShannons(ckb) {
  return BigInt(Math.round(Number(ckb) * 1e8));
}

export class CkbLiveClient {
  constructor({ testnetRpcUrl, mainnetRpcUrl, coingeckoUrl, fetchImpl = fetch } = {}) {
    this.testnetRpcUrl = testnetRpcUrl || 'https://testnet.ckb.dev/';
    this.mainnetRpcUrl = mainnetRpcUrl || 'https://mainnet.ckb.dev/';
    this.coingeckoUrl =
      coingeckoUrl ||
      'https://api.coingecko.com/api/v3/simple/price?ids=nervos-network&vs_currencies=usd&include_24hr_change=true';
    this.fetchImpl = fetchImpl;
    this.priceCache = { data: null, fetchedAt: 0 };
    this.telemetryCache = { data: null, fetchedAt: 0 };
  }

  async rpcCall(url, method, params = [], timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const start = Date.now();
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
      });
      if (!res.ok) throw new Error(`CKB RPC HTTP ${res.status}`);
      const json = await res.json();
      if (json.error) throw new Error(`CKB RPC Error ${json.error.code}: ${json.error.message}`);
      return { result: json.result, latencyMs: Date.now() - start };
    } finally {
      clearTimeout(timer);
    }
  }

  async getCkbPriceUsd() {
    const now = Date.now();
    if (this.priceCache.data && now - this.priceCache.fetchedAt < 60_000) {
      return this.priceCache.data;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    try {
      const res = await this.fetchImpl(this.coingeckoUrl, {
        signal: controller.signal,
        headers: { Accept: 'application/json', 'User-Agent': 'FiberMeter/1.0' },
      });
      if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`);
      const json = await res.json();
      const entry = json['nervos-network'];
      if (!entry || typeof entry.usd !== 'number') throw new Error('Malformed price payload');
      const data = {
        usd: entry.usd,
        change24hPct: Number((entry.usd_24h_change ?? 0).toFixed(2)),
        source: 'coingecko_live',
        updatedAt: new Date().toISOString(),
      };
      this.priceCache = { data, fetchedAt: now };
      return data;
    } catch (err) {
      if (this.priceCache.data) return { ...this.priceCache.data, stale: true };
      return {
        usd: 0.00153,
        change24hPct: 0,
        source: 'fallback_reference',
        warning: err.message,
        updatedAt: new Date().toISOString(),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async getLiveNetworkTelemetry({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && this.telemetryCache.data && now - this.telemetryCache.fetchedAt < 12_000) {
      return this.telemetryCache.data;
    }
    const [testnetTip, testnetInfo, testnetFees, mainnetTip, price] = await Promise.allSettled([
      this.rpcCall(this.testnetRpcUrl, 'get_tip_header'),
      this.rpcCall(this.testnetRpcUrl, 'get_blockchain_info'),
      this.rpcCall(this.testnetRpcUrl, 'get_fee_rate_statistics'),
      this.rpcCall(this.mainnetRpcUrl, 'get_tip_header'),
      this.getCkbPriceUsd(),
    ]);

    const tTip = testnetTip.status === 'fulfilled' ? testnetTip.value : null;
    const tInfo = testnetInfo.status === 'fulfilled' ? testnetInfo.value : null;
    const tFee = testnetFees.status === 'fulfilled' ? testnetFees.value : null;
    const mTip = mainnetTip.status === 'fulfilled' ? mainnetTip.value : null;
    const pVal = price.status === 'fulfilled' ? price.value : { usd: 0.00153, change24hPct: 0, source: 'fallback' };

    const feeMeanShannonsPerKb = tFee?.result?.mean ? Number(BigInt(tFee.result.mean)) : 20_000;
    const feeMedianShannonsPerKb = tFee?.result?.median ? Number(BigInt(tFee.result.median)) : 20_000;

    // A standard Fiber channel funding tx is ~650 bytes on L1
    const estChannelOpenL1FeeShannons = Math.ceil((feeMedianShannonsPerKb * 650) / 1000);
    const estChannelOpenL1FeeCkb = shannonsToCkb(BigInt(estChannelOpenL1FeeShannons));

    const telemetry = {
      live: Boolean(tTip),
      fetchedAt: new Date().toISOString(),
      ckbPrice: pVal,
      testnet: tTip
        ? {
            rpcUrl: this.testnetRpcUrl,
            chain: tInfo?.result?.chain || 'ckb_testnet',
            blockNumber: Number(BigInt(tTip.result.number)),
            blockHash: tTip.result.hash,
            timestamp: new Date(Number(BigInt(tTip.result.timestamp))).toISOString(),
            epoch: decodeCkbEpoch(tTip.result.epoch),
            latencyMs: tTip.latencyMs,
            feeRateShannonsPerKb: {
              mean: feeMeanShannonsPerKb,
              median: feeMedianShannonsPerKb,
            },
            estChannelOpenFeeCkb: estChannelOpenL1FeeCkb,
            estChannelOpenFeeUsd: Number((estChannelOpenL1FeeCkb * pVal.usd).toFixed(8)),
          }
        : {
            rpcUrl: this.testnetRpcUrl,
            live: false,
            error: testnetTip.reason?.message || 'Testnet RPC unreachable',
          },
      mainnet: mTip
        ? {
            rpcUrl: this.mainnetRpcUrl,
            blockNumber: Number(BigInt(mTip.result.number)),
            blockHash: mTip.result.hash,
            timestamp: new Date(Number(BigInt(mTip.result.timestamp))).toISOString(),
            epoch: decodeCkbEpoch(mTip.result.epoch),
            latencyMs: mTip.latencyMs,
          }
        : {
            rpcUrl: this.mainnetRpcUrl,
            live: false,
            error: mainnetTip.reason?.message || 'Mainnet RPC unreachable',
          },
    };

    this.telemetryCache = { data: telemetry, fetchedAt: now };
    return telemetry;
  }

  async inspectAddressReadiness(address) {
    const parsed = parseCkbAddress(address);
    const rpcUrl = parsed.network === 'mainnet' ? this.mainnetRpcUrl : this.testnetRpcUrl;
    const [capRes, price] = await Promise.all([
      this.rpcCall(rpcUrl, 'get_cells_capacity', [
        { script: parsed.script, script_type: 'lock' },
      ]),
      this.getCkbPriceUsd(),
    ]);

    const totalShannons = BigInt(capRes.result?.capacity || '0x0');
    const totalCkb = shannonsToCkb(totalShannons);
    const minChangeReserveCkb = 61;
    const minFiberFundingCellCkb = 99;
    const minRequiredForChannelCkb = minChangeReserveCkb + minFiberFundingCellCkb;
    const maxChannelCapacityCkb = Math.max(0, Number((totalCkb - minChangeReserveCkb - 0.01).toFixed(4)));
    const readyForFiberChannel = totalCkb >= minRequiredForChannelCkb;

    return {
      address: address.trim(),
      network: parsed.network,
      format: parsed.format,
      lockName: parsed.lockName || 'CUSTOM_LOCK',
      lockScript: parsed.script,
      rpcUrl,
      latencyMs: capRes.latencyMs,
      blockNumber: capRes.result?.block_number ? Number(BigInt(capRes.result.block_number)) : null,
      blockHash: capRes.result?.block_hash || null,
      balanceShannons: totalShannons.toString(),
      balanceCkb: totalCkb,
      balanceUsd: Number((totalCkb * price.usd).toFixed(4)),
      fiberReadiness: {
        readyForChannel: readyForFiberChannel,
        minRequiredCkb: minRequiredForChannelCkb,
        changeCellReserveCkb: minChangeReserveCkb,
        fiberFundingMinCkb: minFiberFundingCellCkb,
        maxChannelCapacityCkb,
        estimatedMicroCallsAt025Ckb: Math.floor(maxChannelCapacityCkb / 0.25),
        faucetUrl: parsed.network === 'testnet' ? 'https://faucet.nervos.org/' : null,
      },
    };
  }
}
