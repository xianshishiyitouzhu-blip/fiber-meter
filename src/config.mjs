import crypto from 'node:crypto';
import dns from 'node:dns';

dns.setDefaultResultOrder('ipv4first');

export function loadConfig(overrides = {}) {
  const env = { ...process.env, ...overrides };
  const mode = (env.FIBER_MODE || 'sandbox').toLowerCase() === 'live' ? 'live' : 'sandbox';
  const rootKeyHex = env.L402_ROOT_KEY && /^[0-9a-fA-F]{64}$/.test(env.L402_ROOT_KEY)
    ? env.L402_ROOT_KEY
    : crypto.randomBytes(32).toString('hex');

  return {
    port: Number(env.PORT ?? 4020),
    host: env.HOST || '127.0.0.1',
    fiberMode: mode,
    fiberRpcUrl: env.FIBER_RPC_URL || 'http://127.0.0.1:8227',
    fiberCurrency: env.FIBER_CURRENCY || 'Fibt',
    ckbTestnetRpcUrl: env.CKB_TESTNET_RPC_URL || 'https://testnet.ckb.dev/',
    ckbMainnetRpcUrl: env.CKB_MAINNET_RPC_URL || 'https://mainnet.ckb.dev/',
    coingeckoUrl:
      env.COINGECKO_API_URL ||
      'https://api.coingecko.com/api/v3/simple/price?ids=nervos-network&vs_currencies=usd&include_24hr_change=true',
    l402RootKey: rootKeyHex,
    l402ExpirySeconds: Math.max(60, Number(env.L402_EXPIRY_SECONDS ?? 3600)),
  };
}
