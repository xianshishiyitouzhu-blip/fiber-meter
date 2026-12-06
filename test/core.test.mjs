import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { parseCkbAddress, encodeCkbFullAddress, WELL_KNOWN_LOCKS } from '../src/ckb/bech32.mjs';
import { decodeCkbEpoch, shannonsToCkb, ckbToShannons } from '../src/ckb/rpc.mjs';
import {
  toHexQty,
  fromHexQty,
  randomHash256,
  sha256Hash,
  verifyPreimage,
  encodeFiberInvoice,
  decodeFiberInvoice,
} from '../src/fiber/codec.mjs';
import { FiberSandboxNode } from '../src/fiber/sandbox-node.mjs';
import {
  mintMacaroon,
  verifyMacaroon,
  verifyL402Credentials,
  formatWwwAuthenticate,
  parseAuthorizationHeader,
} from '../src/l402/macaroon.mjs';
import { computeRailComparison } from '../src/marketplace/catalog.mjs';

describe('CKB RFC-0021 Bech32 / Bech32m Address Codec', () => {
  it('decodes legacy short testnet ckt1 Secp256k1-blake160 address accurately', () => {
    const addr = 'ckt1qyqrdsefa43s6m882pcj53m4gdnj4k440axqswmu83';
    const parsed = parseCkbAddress(addr);
    assert.equal(parsed.network, 'testnet');
    assert.equal(parsed.format, 'short_bech32');
    assert.equal(parsed.lockName, 'SECP256K1_BLAKE160');
    assert.equal(parsed.script.code_hash, WELL_KNOWN_LOCKS.SECP256K1_BLAKE160.code_hash);
    assert.equal(parsed.script.hash_type, 'type');
    assert.equal(parsed.script.args, '0x36c329ed630d6ce750712a477543672adab57f4c');
  });

  it('round-trips full Bech32m ckt1 and ckb1 addresses', () => {
    const script = {
      code_hash: WELL_KNOWN_LOCKS.SECP256K1_BLAKE160.code_hash,
      hash_type: 'type',
      args: '0x36c329ed630d6ce750712a477543672adab57f4c',
    };
    const encodedTest = encodeCkbFullAddress({ network: 'testnet', script });
    assert.ok(encodedTest.startsWith('ckt1'));
    const decodedTest = parseCkbAddress(encodedTest);
    assert.equal(decodedTest.format, 'full_bech32m');
    assert.deepEqual(decodedTest.script, script);

    const encodedMain = encodeCkbFullAddress({ network: 'mainnet', script });
    assert.ok(encodedMain.startsWith('ckb1'));
    const decodedMain = parseCkbAddress(encodedMain);
    assert.equal(decodedMain.network, 'mainnet');
    assert.deepEqual(decodedMain.script, script);
  });

  it('rejects corrupted checksum or invalid HRP', () => {
    assert.throws(() => parseCkbAddress('ckt1qyqrdsefa43s6m882pcj53m4gdnj4k440axqswmu84'), /checksum/i);
    assert.throws(() => parseCkbAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'), /prefix/i);
  });

  it('decodes CKB packed epoch bitfield accurately', () => {
    const ep = decodeCkbEpoch('0x70802210037f1');
    assert.equal(ep.length, 0x708); // 1800 blocks
    assert.equal(ep.index, 0x221); // 545
    assert.equal(ep.number, 0x37f1); // 14321
    assert.ok(ep.progressPct > 30 && ep.progressPct < 31);
  });
});

describe('Fiber v0.10.1 Codec & Invoice Encoding', () => {
  it('converts quantities and verifies SHA-256 preimage strictly', () => {
    assert.equal(toHexQty(ckbToShannons(0.25)), '0x17d7840');
    assert.equal(shannonsToCkb(fromHexQty('0x17d7840')), 0.25);

    const preimage = randomHash256();
    const hash = sha256Hash(preimage);
    assert.equal(verifyPreimage(preimage, hash), true);
    assert.equal(verifyPreimage(randomHash256(), hash), false);
    assert.equal(verifyPreimage('0x1234', hash), false);
  });

  it('round-trips Bech32m fibt Fiber invoices', () => {
    const inv = {
      currency: 'Fibt',
      amount: toHexQty(25_000_000n),
      data: {
        timestamp: toHexQty(1796560000),
        payment_hash: sha256Hash(randomHash256()),
        attrs: [{ description: 'Unit test call' }],
      },
    };
    const encoded = encodeFiberInvoice(inv);
    assert.ok(encoded.startsWith('fibt250000001'));
    const decoded = decodeFiberInvoice(encoded);
    assert.deepEqual(decoded, inv);
  });
});

describe('L402 HMAC-SHA256 Macaroon Verification', () => {
  const rootKey = crypto.randomBytes(32).toString('hex');

  it('mints, formats, parses, and verifies valid L402 token + preimage', () => {
    const preimage = randomHash256();
    const paymentHash = sha256Hash(preimage);
    const mac = mintMacaroon(rootKey, {
      paymentHash,
      resource: 'ckb-chain-oracle',
      priceShannons: '25000000',
      expiryUnixSec: Math.floor(Date.now() / 1000) + 600,
      holdEscrow: false,
    });

    const hdr = formatWwwAuthenticate({ macaroon: mac, invoice: 'fibt250000001test' });
    assert.ok(hdr.includes(`macaroon="${mac}"`));

    const auth = `L402 ${mac}:${preimage}`;
    assert.deepEqual(parseAuthorizationHeader(auth), { macaroon: mac, preimage });

    const res = verifyL402Credentials(rootKey, auth, { expectedResource: 'ckb-chain-oracle' });
    assert.equal(res.valid, true);
    assert.equal(res.paymentHash, paymentHash);
    assert.equal(res.priceShannons, 25_000_000n);
  });

  it('rejects tampered macaroon, wrong scope, expired token, and wrong preimage', () => {
    const preimage = randomHash256();
    const paymentHash = sha256Hash(preimage);
    const now = 1_800_000_000;
    const mac = mintMacaroon(rootKey, {
      paymentHash,
      resource: 'ckb-chain-oracle',
      priceShannons: '25000000',
      expiryUnixSec: now + 60,
      holdEscrow: true,
    });

    // Tamper 1 char inside signature
    const decoded = JSON.parse(Buffer.from(mac, 'base64url').toString('utf8'));
    decoded.cav[1] = 'price_shannons=1';
    const tampered = Buffer.from(JSON.stringify(decoded)).toString('base64url');
    assert.equal(verifyMacaroon(rootKey, tampered, { nowSec: now }).valid, false);

    // Wrong resource
    assert.equal(
      verifyMacaroon(rootKey, mac, { expectedResource: 'market-brief', nowSec: now }).valid,
      false
    );

    // Expired
    assert.equal(verifyMacaroon(rootKey, mac, { nowSec: now + 61 }).valid, false);

    // Wrong preimage
    const badPre = verifyL402Credentials(rootKey, `L402 ${mac}:${randomHash256()}`, {
      expectedResource: 'ckb-chain-oracle',
      requirePreimage: true,
      nowSec: now,
    });
    assert.equal(badPre.valid, false);
  });

  it('rejects offline HMAC-chained caveat-append privilege escalation while permitting stricter attenuation', () => {
    const appendCaveatsOffline = (token, extraCaveats) => {
      const env = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
      let sig = Buffer.from(env.sig, 'hex');
      for (const c of extraCaveats) {
        env.cav.push(c);
        sig = crypto.createHmac('sha256', sig).update(c).digest();
      }
      env.sig = sig.toString('hex');
      return Buffer.from(JSON.stringify(env)).toString('base64url');
    };

    const paymentHash = sha256Hash(randomHash256());
    const expiredCheap = mintMacaroon(rootKey, {
      paymentHash,
      resource: 'cheap-api',
      priceShannons: '1000',
      expiryUnixSec: 100,
      holdEscrow: true,
    });

    // Attacker appends resource=expensive-api and exp=9999999999 with a cryptographically valid chained HMAC
    const escalated = appendCaveatsOffline(expiredCheap, ['resource=expensive-api', 'exp=9999999999']);
    const escRes = verifyMacaroon(rootKey, escalated, {
      expectedResource: 'expensive-api',
      nowSec: 999_999,
    });
    assert.equal(escRes.valid, false);

    // Even before expiry, conflicting resource= append must be rejected
    const activeCheap = mintMacaroon(rootKey, {
      paymentHash,
      resource: 'cheap-api',
      priceShannons: '1000',
      expiryUnixSec: 2000,
      holdEscrow: true,
    });
    assert.equal(
      verifyMacaroon(rootKey, appendCaveatsOffline(activeCheap, ['resource=expensive-api']), {
        expectedResource: 'expensive-api',
        nowSec: 500,
      }).valid,
      false
    );

    // Duplicate hold_escrow / price_shannons / unknown caveats must be rejected
    assert.equal(
      verifyMacaroon(rootKey, appendCaveatsOffline(activeCheap, ['hold_escrow=0']), {
        expectedResource: 'cheap-api',
        nowSec: 500,
      }).valid,
      false
    );
    assert.equal(
      verifyMacaroon(rootKey, appendCaveatsOffline(activeCheap, ['price_shannons=1']), {
        expectedResource: 'cheap-api',
        nowSec: 500,
      }).valid,
      false
    );
    assert.equal(
      verifyMacaroon(rootKey, appendCaveatsOffline(activeCheap, ['unknown=1']), {
        expectedResource: 'cheap-api',
        nowSec: 500,
      }).valid,
      false
    );

    // Legitimate strict attenuation (shorter expiry) succeeds before tighter deadline and fails after it
    const attenuated = appendCaveatsOffline(activeCheap, ['exp=800']);
    const okBefore = verifyMacaroon(rootKey, attenuated, { expectedResource: 'cheap-api', nowSec: 700 });
    assert.equal(okBefore.valid, true);
    assert.equal(okBefore.caveats.exp, '800');
    assert.equal(
      verifyMacaroon(rootKey, attenuated, { expectedResource: 'cheap-api', nowSec: 801 }).valid,
      false
    );
  });
});

describe('FiberSandboxNode v0.10.1 Routing & Hold-Invoice State Machine', () => {
  it('picks lowest-fee multi-hop route via dry_run without altering balances', () => {
    const node = new FiberSandboxNode();
    const before = node.getBuyerTotalBalanceShannons();
    const inv = node.newInvoice({ amount: toHexQty(100_000_000n), description: '1 CKB quote' });
    const quote = node.sendPayment({ invoice: inv.invoice_address, dry_run: true });
    assert.equal(quote.status, 'Success');
    assert.equal(quote.dry_run, true);
    assert.ok(fromHexQty(quote.fee) > 0n);
    // SG-LSP direct 2-hop path has 0.1% intermediate hop fee vs 3-hop JKT->Hub 0.08%+0.05%=0.13%
    assert.equal(quote.routers[0].nodes.length, 2);
    assert.equal(node.getBuyerTotalBalanceShannons(), before);
  });

  it('executes Hold-Invoice atomic escrow: Open -> Received -> Paid with exact balance conservation', () => {
    const node = new FiberSandboxNode();
    const secret = randomHash256();
    const hash = sha256Hash(secret);
    const amount = 50_000_000n; // 0.5 CKB

    const buyerBefore = node.getBuyerTotalBalanceShannons();
    const merchantBefore = node.getMerchantTotalBalanceShannons();

    const inv = node.newInvoice({ amount: toHexQty(amount), payment_hash: hash, description: 'Hold settle test' });
    assert.equal(node.getInvoice({ payment_hash: hash }).status, 'Open');

    const pay = node.sendPayment({ invoice: inv.invoice_address });
    assert.equal(pay.status, 'Inflight');
    assert.equal(pay.payment_preimage, null);
    assert.equal(node.getInvoice({ payment_hash: hash }).status, 'Received');
    assert.ok(node.getInFlightTotalShannons() > 0n);

    // Reject wrong preimage
    assert.throws(() => node.settleInvoice({ payment_hash: hash, payment_preimage: randomHash256() }), /mismatch/i);

    // Settle with real preimage
    node.settleInvoice({ payment_hash: hash, payment_preimage: secret });
    assert.equal(node.getInvoice({ payment_hash: hash }).status, 'Paid');
    assert.equal(node.getPayment({ payment_hash: hash }).status, 'Success');
    assert.equal(node.getPayment({ payment_hash: hash }).payment_preimage, secret);
    assert.equal(node.getInFlightTotalShannons(), 0n);

    const fee = fromHexQty(pay.fee);
    assert.equal(node.getBuyerTotalBalanceShannons(), buyerBefore - amount - fee);
    assert.equal(node.getMerchantTotalBalanceShannons(), merchantBefore + amount);
  });

  it('refunds 100% of buyer balance and fee when Hold-Invoice is cancelled', () => {
    const node = new FiberSandboxNode();
    const hash = sha256Hash(randomHash256());
    const amount = 40_000_000n;

    const buyerBefore = node.getBuyerTotalBalanceShannons();
    const merchantBefore = node.getMerchantTotalBalanceShannons();

    const inv = node.newInvoice({ amount: toHexQty(amount), payment_hash: hash, description: 'Hold cancel test' });
    node.sendPayment({ invoice: inv.invoice_address });
    assert.equal(node.getInvoice({ payment_hash: hash }).status, 'Received');
    assert.ok(node.getBuyerTotalBalanceShannons() < buyerBefore);

    node.cancelInvoice({ payment_hash: hash });
    assert.equal(node.getInvoice({ payment_hash: hash }).status, 'Cancelled');
    assert.equal(node.getPayment({ payment_hash: hash }).status, 'Failed');
    assert.equal(node.getInFlightTotalShannons(), 0n);
    assert.equal(node.getBuyerTotalBalanceShannons(), buyerBefore);
    assert.equal(node.getMerchantTotalBalanceShannons(), merchantBefore);
  });

  it('computes Fiber vs Stripe unit economics showing Stripe unviable at $0.005/call', () => {
    const eco = computeRailComparison({ callPriceUsd: 0.005, monthlyCalls: 100_000, ckbPriceUsd: 0.00153 });
    assert.equal(eco.rails.fiber.viable, true);
    assert.equal(eco.rails.stripe.viable, false);
    assert.ok(eco.fiberSavingsVsStripeUsd > 30_000);
    assert.ok(eco.feeReductionMultiple > 10_000);
  });
});
