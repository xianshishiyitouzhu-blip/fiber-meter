import crypto from 'node:crypto';
import { verifyPreimage } from '../fiber/codec.mjs';

const ALLOWED_CAVEAT_KEYS = new Set(['resource', 'price_shannons', 'hold_escrow', 'exp']);

function b64urlEncode(bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function b64urlDecode(str) {
  const normalized = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, 'base64');
}

function hmacChain(rootKeyHex, identifier, caveats) {
  const rootKey = Buffer.from(rootKeyHex, 'hex');
  let sig = crypto.createHmac('sha256', rootKey).update(identifier).digest();
  for (const caveat of caveats) {
    sig = crypto.createHmac('sha256', sig).update(String(caveat)).digest();
  }
  return sig;
}

/**
 * Mints a chained-HMAC L402 Macaroon bound to a Fiber Network `payment_hash` and resource caveats.
 */
export function mintMacaroon(
  rootKeyHex,
  {
    location = 'fibermeter.ckb.fiber',
    paymentHash,
    resource,
    priceShannons,
    expiryUnixSec,
    holdEscrow = true,
    nonce,
  }
) {
  const cleanHash = ('0x' + paymentHash.replace(/^0x/i, '')).toLowerCase();
  const idObj = {
    v: 1,
    payment_hash: cleanHash,
    token_id: nonce || crypto.randomBytes(12).toString('hex'),
  };
  const identifier = JSON.stringify(idObj);
  const caveats = [
    `resource=${resource}`,
    `price_shannons=${String(priceShannons)}`,
    `hold_escrow=${holdEscrow ? '1' : '0'}`,
    `exp=${Math.floor(expiryUnixSec)}`,
  ];
  const signature = hmacChain(rootKeyHex, identifier, caveats).toString('hex');
  const envelope = {
    loc: location,
    id: idObj,
    cav: caveats,
    sig: signature,
  };
  return b64urlEncode(JSON.stringify(envelope));
}

export function decodeMacaroon(token) {
  if (!token || typeof token !== 'string') throw new Error('Missing macaroon token');
  let parsed;
  try {
    parsed = JSON.parse(b64urlDecode(token.trim()).toString('utf8'));
  } catch {
    throw new Error('Malformed base64url macaroon');
  }
  if (!parsed?.id?.payment_hash || !Array.isArray(parsed.cav) || typeof parsed.sig !== 'string') {
    throw new Error('Incomplete macaroon structure');
  }
  // Preserve every caveat in order (never last-write-wins overwrite) so verification is strictly conjunctive (AND).
  const caveatEntries = [];
  for (const c of parsed.cav) {
    if (typeof c !== 'string') {
      throw new Error('Malformed caveat: must be string');
    }
    const eq = c.indexOf('=');
    if (eq <= 0 || eq === c.length - 1) {
      throw new Error(`Malformed caveat syntax: "${c}"`);
    }
    caveatEntries.push({ key: c.slice(0, eq), value: c.slice(eq + 1) });
  }
  return { ...parsed, caveatEntries };
}

/**
 * Verifies a chained-HMAC L402 Macaroon.
 * Because holders may validly append extra caveats via HMAC chaining without the root key,
 * EVERY caveat is evaluated conjunctively (AND) — appended caveats can only tighten, never widen, privileges.
 */
export function verifyMacaroon(
  rootKeyHex,
  token,
  { expectedResource, nowSec = Math.floor(Date.now() / 1000) } = {}
) {
  let mac;
  try {
    mac = decodeMacaroon(token);
  } catch (err) {
    return { valid: false, reason: err.message };
  }

  const identifier = JSON.stringify(mac.id);
  const expectedSig = hmacChain(rootKeyHex, identifier, mac.cav);
  if (!/^[0-9a-fA-F]{64}$/.test(mac.sig)) {
    return { valid: false, reason: 'Invalid signature hex encoding' };
  }
  const providedSig = Buffer.from(mac.sig, 'hex');
  if (providedSig.length !== expectedSig.length || !crypto.timingSafeEqual(providedSig, expectedSig)) {
    return { valid: false, reason: 'Macaroon HMAC signature mismatch (tampered token)' };
  }

  const resources = [];
  const expiries = [];
  let priceShannons = null;
  let holdEscrow = null;

  for (const { key, value } of mac.caveatEntries) {
    if (!ALLOWED_CAVEAT_KEYS.has(key)) {
      return { valid: false, reason: `Unsupported macaroon caveat: "${key}"` };
    }

    if (key === 'exp') {
      if (!/^\d+$/.test(value)) {
        return { valid: false, reason: `Malformed exp caveat: "${value}"` };
      }
      const expNum = Number(value);
      if (!Number.isSafeInteger(expNum) || expNum <= 0) {
        return { valid: false, reason: `Invalid exp caveat integer: "${value}"` };
      }
      if (nowSec > expNum) {
        return { valid: false, reason: `Macaroon expired at ${new Date(expNum * 1000).toISOString()}` };
      }
      expiries.push(expNum);
    } else if (key === 'resource') {
      resources.push(value);
    } else if (key === 'price_shannons') {
      if (priceShannons !== null) {
        return { valid: false, reason: 'Duplicate price_shannons caveat rejected' };
      }
      if (!/^\d+$/.test(value)) {
        return { valid: false, reason: `Invalid price_shannons caveat: "${value}"` };
      }
      priceShannons = BigInt(value);
    } else if (key === 'hold_escrow') {
      if (holdEscrow !== null) {
        return { valid: false, reason: 'Duplicate hold_escrow caveat rejected' };
      }
      if (value !== '0' && value !== '1') {
        return { valid: false, reason: `Invalid hold_escrow caveat: "${value}"` };
      }
      holdEscrow = value === '1';
    }
  }

  if (expiries.length === 0) {
    return { valid: false, reason: 'Missing required exp caveat' };
  }
  if (resources.length === 0) {
    return { valid: false, reason: 'Missing required resource caveat' };
  }
  if (priceShannons === null) {
    return { valid: false, reason: 'Missing required price_shannons caveat' };
  }
  if (holdEscrow === null) {
    return { valid: false, reason: 'Missing required hold_escrow caveat' };
  }

  // Conjunctive check: ALL resource caveats must agree (and match expectedResource when provided).
  const firstResource = resources[0];
  for (const r of resources) {
    if (r !== firstResource) {
      return {
        valid: false,
        reason: `Conflicting resource caveats: "${firstResource}" vs "${r}"`,
      };
    }
    if (expectedResource && r !== expectedResource) {
      return {
        valid: false,
        reason: `Macaroon scope mismatch: granted "${r}", requested "${expectedResource}"`,
      };
    }
  }

  return {
    valid: true,
    paymentHash: mac.id.payment_hash,
    tokenId: mac.id.token_id,
    caveats: {
      resource: firstResource,
      price_shannons: priceShannons.toString(),
      hold_escrow: holdEscrow ? '1' : '0',
      exp: String(Math.min(...expiries)),
    },
    holdEscrow,
    priceShannons,
  };
}

export function formatWwwAuthenticate({ macaroon, invoice }) {
  return `L402 macaroon="${macaroon}", invoice="${invoice}"`;
}

export function parseAuthorizationHeader(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') return null;
  const trimmed = headerValue.trim();
  const match = trimmed.match(/^(?:L402|LSAT)\s+([A-Za-z0-9_-]+):([0-9a-fA-Fx]*)$/i);
  if (!match) return null;
  return {
    macaroon: match[1],
    preimage: match[2] || null,
  };
}

export function verifyL402Credentials(
  rootKeyHex,
  authHeader,
  { expectedResource, requirePreimage = true, nowSec } = {}
) {
  const parsed = parseAuthorizationHeader(authHeader);
  if (!parsed) {
    return { valid: false, reason: 'Missing or invalid Authorization: L402 <macaroon>:<preimage> header' };
  }
  const macCheck = verifyMacaroon(rootKeyHex, parsed.macaroon, { expectedResource, nowSec });
  if (!macCheck.valid) return macCheck;

  if (requirePreimage) {
    if (!parsed.preimage) {
      return { valid: false, reason: 'Missing payment preimage in L402 Authorization header' };
    }
    if (!verifyPreimage(parsed.preimage, macCheck.paymentHash)) {
      return { valid: false, reason: 'Invalid payment preimage: SHA-256(preimage) != payment_hash' };
    }
  }

  return {
    ...macCheck,
    preimage: parsed.preimage,
  };
}
