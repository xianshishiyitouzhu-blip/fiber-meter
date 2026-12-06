import crypto from 'node:crypto';
import { encodeBech32, decodeBech32 } from '../ckb/bech32.mjs';

export const SHANNONS_PER_CKB = 100_000_000n;

export const CURRENCY_HRP = {
  Fibb: 'fibb',
  Fibt: 'fibt',
  Fibd: 'fibd',
};

export function toHexQty(val) {
  const bi = typeof val === 'bigint' ? val : BigInt(val ?? 0);
  if (bi < 0n) throw new Error('Hex quantity cannot be negative');
  return '0x' + bi.toString(16);
}

export function fromHexQty(val) {
  if (typeof val === 'bigint') return val;
  if (typeof val === 'number') return BigInt(Math.trunc(val));
  if (typeof val === 'string') return BigInt(val);
  throw new Error(`Invalid quantity: ${String(val)}`);
}

export function randomHash256() {
  return '0x' + crypto.randomBytes(32).toString('hex');
}

export function randomPubkey() {
  const prefix = crypto.randomBytes(1)[0] % 2 === 0 ? '02' : '03';
  return '0x' + prefix + crypto.randomBytes(32).toString('hex');
}

export function sha256Hash(hexPreimage) {
  const clean = hexPreimage.replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
    throw new Error('Preimage must be a 32-byte hex string');
  }
  return '0x' + crypto.createHash('sha256').update(Buffer.from(clean, 'hex')).digest('hex');
}

export function verifyPreimage(preimageHex, expectedHashHex) {
  try {
    const computed = sha256Hash(preimageHex).toLowerCase();
    const expected = ('0x' + expectedHashHex.replace(/^0x/i, '')).toLowerCase();
    return crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(expected));
  } catch {
    return false;
  }
}

function bytesToFiveBitWords(buf) {
  let acc = 0;
  let bits = 0;
  const words = [];
  for (const b of buf) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((acc >> bits) & 31);
    }
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31);
  return words;
}

function fiveBitWordsToBytes(words) {
  let acc = 0;
  let bits = 0;
  const bytes = [];
  for (const w of words) {
    acc = (acc << 5) | w;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 255);
    }
  }
  return Buffer.from(bytes);
}

/**
 * Encodes a Fiber Network invoice payload into a Bech32m string with `fibt` / `fibb` / `fibd` prefix.
 * Preserves full structured invoice metadata so `parse_invoice` can deterministically decode it.
 */
export function encodeFiberInvoice(invoice) {
  const hrp = CURRENCY_HRP[invoice.currency] || 'fibt';
  const amountSuffix = invoice.amount ? fromHexQty(invoice.amount).toString(10) : '';
  const payloadObj = {
    c: invoice.currency,
    a: invoice.amount || null,
    h: invoice.data.payment_hash,
    t: invoice.data.timestamp,
    d: invoice.data.attrs,
  };
  const payloadBuf = Buffer.from(JSON.stringify(payloadObj), 'utf8');
  const words = bytesToFiveBitWords(payloadBuf);
  return encodeBech32(`${hrp}${amountSuffix}`, words, 'bech32m');
}

export function decodeFiberInvoice(invoiceStr) {
  const { hrp, words } = decodeBech32(invoiceStr.trim());
  const prefix = hrp.slice(0, 4);
  if (!['fibt', 'fibb', 'fibd'].includes(prefix)) {
    throw new Error(`Invalid Fiber invoice prefix: ${prefix}`);
  }
  const buf = fiveBitWordsToBytes(words);
  const parsed = JSON.parse(buf.toString('utf8'));
  return {
    currency: parsed.c,
    amount: parsed.a,
    data: {
      timestamp: parsed.t,
      payment_hash: parsed.h,
      attrs: parsed.d || [],
    },
  };
}
