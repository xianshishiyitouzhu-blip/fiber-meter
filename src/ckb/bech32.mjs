// Pure-JS Nervos CKB RFC-0021 Address Codec (Bech32 + Bech32m)
// Supports both Full Address format (0x00, Bech32m) and Short format (0x01, Bech32)

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;

const SHORT_CODE_HASHES = {
  0x00: {
    name: 'SECP256K1_BLAKE160',
    code_hash: '0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8',
    hash_type: 'type',
  },
  0x01: {
    name: 'SECP256K1_MULTISIG',
    code_hash: '0x5c5069eb0857efc65e1bca0c07df34c31663b3622fd3876c876320fc9634e2a8',
    hash_type: 'type',
  },
  0x02: {
    name: 'ANYONE_CAN_PAY',
    code_hash: '0x3419a1c09eb2567f6552ee7a8ecffd64155cffe0f1796e6e61ec088d740c1356',
    hash_type: 'type',
  },
};

const HASH_TYPE_MAP = {
  0x00: 'data',
  0x01: 'type',
  0x02: 'data1',
  0x04: 'data2',
};

const HASH_TYPE_REVERSE = {
  data: 0x00,
  type: 0x01,
  data1: 0x02,
  data2: 0x04,
};

function polymod(values) {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const b = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((b >>> i) & 1) chk ^= GEN[i];
    }
  }
  return chk >>> 0;
}

function hrpExpand(hrp) {
  const out = [];
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
  return out;
}

function createChecksum(hrp, data, specConst) {
  const values = hrpExpand(hrp).concat(data).concat([0, 0, 0, 0, 0, 0]);
  const mod = polymod(values) ^ specConst;
  const ret = [];
  for (let p = 0; p < 6; p++) ret.push((mod >>> (5 * (5 - p))) & 31);
  return ret;
}

function convertBits(data, fromBits, toBits, pad) {
  let acc = 0;
  let bits = 0;
  const ret = [];
  const maxv = (1 << toBits) - 1;
  for (const value of data) {
    if (value < 0 || value >> fromBits !== 0) {
      throw new Error('Invalid bit conversion value');
    }
    acc = (acc << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      ret.push((acc >> bits) & maxv);
    }
  }
  if (pad) {
    if (bits > 0) ret.push((acc << (toBits - bits)) & maxv);
  } else if (bits >= fromBits || ((acc << (toBits - bits)) & maxv) !== 0) {
    throw new Error('Invalid Bech32 padding');
  }
  return ret;
}

export function decodeBech32(str, maxLength = 2048) {
  if (typeof str !== 'string' || str.length < 8 || str.length > maxLength) {
    throw new Error('Bech32 string length out of bounds');
  }
  const hasLower = str !== str.toUpperCase();
  const hasUpper = str !== str.toLowerCase();
  if (hasLower && hasUpper) throw new Error('Mixed case Bech32 string');
  const lower = str.toLowerCase();
  const pos = lower.lastIndexOf('1');
  if (pos < 1 || pos + 7 > lower.length) throw new Error('Invalid Bech32 separator');

  const hrp = lower.slice(0, pos);
  const data = [];
  for (let i = pos + 1; i < lower.length; i++) {
    const idx = CHARSET.indexOf(lower[i]);
    if (idx === -1) throw new Error(`Invalid Bech32 character: ${lower[i]}`);
    data.push(idx);
  }
  const chk = polymod(hrpExpand(hrp).concat(data));
  let encoding = null;
  if (chk === BECH32_CONST) encoding = 'bech32';
  else if (chk === BECH32M_CONST) encoding = 'bech32m';
  else throw new Error('Invalid Bech32/Bech32m checksum');

  return { hrp, words: data.slice(0, -6), encoding };
}

export function encodeBech32(hrp, words, encoding = 'bech32m') {
  const specConst = encoding === 'bech32m' ? BECH32M_CONST : BECH32_CONST;
  const combined = words.concat(createChecksum(hrp, words, specConst));
  return `${hrp}1${combined.map((d) => CHARSET[d]).join('')}`;
}

export function parseCkbAddress(address) {
  const { hrp, words, encoding } = decodeBech32(address.trim());
  if (hrp !== 'ckb' && hrp !== 'ckt') {
    throw new Error(`Unsupported CKB address prefix "${hrp}" (expected "ckb" or "ckt")`);
  }
  const payload = Buffer.from(convertBits(words, 5, 8, false));
  if (payload.length < 2) throw new Error('Empty CKB address payload');

  const formatType = payload[0];
  const network = hrp === 'ckb' ? 'mainnet' : 'testnet';

  if (formatType === 0x00) {
    // Full format (RFC-0021 Bech32m): [0x00][32B code_hash][1B hash_type][...args]
    if (encoding !== 'bech32m') {
      throw new Error('Full CKB address (0x00) must use Bech32m encoding');
    }
    if (payload.length < 34) throw new Error('Truncated full CKB address payload');
    const codeHash = '0x' + payload.subarray(1, 33).toString('hex');
    const hashType = HASH_TYPE_MAP[payload[33]];
    if (!hashType) throw new Error(`Unknown CKB hash_type byte: 0x${payload[33].toString(16)}`);
    const args = '0x' + payload.subarray(34).toString('hex');
    return {
      network,
      hrp,
      format: 'full_bech32m',
      script: { code_hash: codeHash, hash_type: hashType, args },
    };
  }

  if (formatType === 0x01) {
    // Short format (legacy Bech32): [0x01][1B code_hash_index][...args]
    if (encoding !== 'bech32') {
      throw new Error('Short CKB address (0x01) must use Bech32 encoding');
    }
    const preset = SHORT_CODE_HASHES[payload[1]];
    if (!preset) throw new Error(`Unsupported short code hash index: 0x${payload[1].toString(16)}`);
    const args = '0x' + payload.subarray(2).toString('hex');
    return {
      network,
      hrp,
      format: 'short_bech32',
      lockName: preset.name,
      script: { code_hash: preset.code_hash, hash_type: preset.hash_type, args },
    };
  }

  if (formatType === 0x02 || formatType === 0x04) {
    // Deprecated full format (Bech32): [0x02 data | 0x04 type][32B code_hash][...args]
    if (payload.length < 33) throw new Error('Truncated legacy full CKB address');
    const codeHash = '0x' + payload.subarray(1, 33).toString('hex');
    const args = '0x' + payload.subarray(33).toString('hex');
    return {
      network,
      hrp,
      format: 'legacy_full_bech32',
      script: { code_hash: codeHash, hash_type: formatType === 0x02 ? 'data' : 'type', args },
    };
  }

  throw new Error(`Unsupported CKB address format byte: 0x${formatType.toString(16)}`);
}

export function encodeCkbFullAddress({ network = 'testnet', script }) {
  const hrp = network === 'mainnet' ? 'ckb' : 'ckt';
  const codeHashBuf = Buffer.from(script.code_hash.replace(/^0x/, ''), 'hex');
  if (codeHashBuf.length !== 32) throw new Error('code_hash must be 32 bytes');
  const hashTypeByte = HASH_TYPE_REVERSE[script.hash_type];
  if (hashTypeByte === undefined) throw new Error(`Invalid hash_type: ${script.hash_type}`);
  const argsBuf = Buffer.from((script.args || '0x').replace(/^0x/, ''), 'hex');
  const payload = Buffer.concat([Buffer.from([0x00]), codeHashBuf, Buffer.from([hashTypeByte]), argsBuf]);
  const words = convertBits([...payload], 8, 5, true);
  return encodeBech32(hrp, words, 'bech32m');
}

export const WELL_KNOWN_LOCKS = {
  SECP256K1_BLAKE160: SHORT_CODE_HASHES[0x00],
};
