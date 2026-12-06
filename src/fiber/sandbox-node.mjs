import crypto from 'node:crypto';
import {
  toHexQty,
  fromHexQty,
  randomHash256,
  sha256Hash,
  verifyPreimage,
  encodeFiberInvoice,
  decodeFiberInvoice,
  SHANNONS_PER_CKB,
} from './codec.mjs';

const BOOTNODE_PUBKEYS = {
  buyer: '0x02a14f6c89d2b73e1c90852a4f7d3e6b1a8c90f2e4d6a8b0c2e4f6a8b0c2d4e601',
  sgLsp: '0x03b82c4d91e5a63f2d80741b5e9c2f7a3d6b80e1f3a5c7d9e1f3a5c7d9e1f3a502',
  jktEdge: '0x02c94d5e02f6b74a3e91852c6f0d3a8b4e7c91f2a4b6d8e0f2a4b6d8e0f2a4b603',
  ckbHub: '0x03d05e6f13a7c85b4f02963d7a1e4b9c5f8d02a3b5c7e9f1a3b5c7e9f1a3b5c704',
  merchant: '0x02e16f7a24b8d96c5a13074e8b2f5c0d6a9e13b4c6d8f0a2b4c6d8f0a2b4c6d805',
};

/**
 * Protocol-accurate Nervos Fiber Network v0.10.1 JSON-RPC 2.0 Sandbox Node.
 * Implements real SHA-256 HTLC preimage settlement, Hold-Invoice atomic escrow
 * (`Open` -> `Received` -> `Paid` / `Cancelled`), Dijkstra multi-hop fee routing,
 * `dry_run` quotes, channel liquidity accounting, and CCH BTC-Lightning quotes.
 */
export class FiberSandboxNode {
  constructor({ currency = 'Fibt', chainHash = '0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606' } = {}) {
    this.currency = currency;
    this.chainHash = chainHash; // Official Nervos CKB Pudge Testnet genesis hash
    this.version = '0.10.1-fibermeter-sandbox';
    this.merchantPubkey = BOOTNODE_PUBKEYS.merchant;
    this.buyerPubkey = BOOTNODE_PUBKEYS.buyer;

    this.invoices = new Map(); // payment_hash -> record
    this.payments = new Map(); // payment_hash -> record
    this.cchOrders = new Map(); // payment_hash -> btc swap record
    this.events = [];

    this._initTopology();
  }

  _initTopology() {
    const now = Date.now();
    this.nodes = new Map([
      [
        BOOTNODE_PUBKEYS.buyer,
        {
          node_name: 'Buyer-Agent-Wallet (Local)',
          pubkey: BOOTNODE_PUBKEYS.buyer,
          addresses: ['/ip4/127.0.0.1/tcp/8228'],
          role: 'buyer',
          region: 'Local',
          timestamp: toHexQty(now),
        },
      ],
      [
        BOOTNODE_PUBKEYS.sgLsp,
        {
          node_name: 'FiberMeter-SG-LSP-01',
          pubkey: BOOTNODE_PUBKEYS.sgLsp,
          addresses: ['/ip4/54.179.226.154/tcp/8228'],
          role: 'lsp',
          region: 'Singapore',
          timestamp: toHexQty(now),
        },
      ],
      [
        BOOTNODE_PUBKEYS.jktEdge,
        {
          node_name: 'Nusantara-JKT-Router',
          pubkey: BOOTNODE_PUBKEYS.jktEdge,
          addresses: ['/ip4/16.163.7.105/tcp/8228'],
          role: 'router',
          region: 'Jakarta',
          timestamp: toHexQty(now),
        },
      ],
      [
        BOOTNODE_PUBKEYS.ckbHub,
        {
          node_name: 'CKB-Liquidity-Hub-APAC',
          pubkey: BOOTNODE_PUBKEYS.ckbHub,
          addresses: ['/ip4/18.136.44.92/tcp/8228'],
          role: 'hub',
          region: 'Tokyo',
          timestamp: toHexQty(now),
        },
      ],
      [
        BOOTNODE_PUBKEYS.merchant,
        {
          node_name: 'FiberMeter-Gateway-Merchant',
          pubkey: BOOTNODE_PUBKEYS.merchant,
          addresses: ['/ip4/127.0.0.1/tcp/8229'],
          role: 'merchant',
          region: 'Gateway',
          timestamp: toHexQty(now),
        },
      ],
    ]);

    this.channels = [
      {
        channel_id: '0x1111111111111111111111111111111111111111111111111111111111110001',
        channel_outpoint: '0xaaaa11111111111111111111111111111111111111111111111111111111000100000000',
        node1: BOOTNODE_PUBKEYS.buyer,
        node2: BOOTNODE_PUBKEYS.sgLsp,
        capacity: 500n * SHANNONS_PER_CKB,
        node1_balance: 350n * SHANNONS_PER_CKB,
        node2_balance: 150n * SHANNONS_PER_CKB,
        in_flight_tlc: 0n,
        fee_rate_ppm: 1000n, // 0.1%
        tlc_expiry_delta: 86_400_000,
        state: 'CHANNEL_READY',
        created_at: now - 3_600_000,
        asset: 'CKB',
      },
      {
        channel_id: '0x1111111111111111111111111111111111111111111111111111111111110002',
        channel_outpoint: '0xaaaa11111111111111111111111111111111111111111111111111111111000200000000',
        node1: BOOTNODE_PUBKEYS.sgLsp,
        node2: BOOTNODE_PUBKEYS.merchant,
        capacity: 1200n * SHANNONS_PER_CKB,
        node1_balance: 800n * SHANNONS_PER_CKB,
        node2_balance: 400n * SHANNONS_PER_CKB,
        in_flight_tlc: 0n,
        fee_rate_ppm: 1000n, // 0.1%
        tlc_expiry_delta: 86_400_000,
        state: 'CHANNEL_READY',
        created_at: now - 7_200_000,
        asset: 'CKB',
      },
      {
        channel_id: '0x1111111111111111111111111111111111111111111111111111111111110003',
        channel_outpoint: '0xaaaa11111111111111111111111111111111111111111111111111111111000300000000',
        node1: BOOTNODE_PUBKEYS.buyer,
        node2: BOOTNODE_PUBKEYS.jktEdge,
        capacity: 400n * SHANNONS_PER_CKB,
        node1_balance: 280n * SHANNONS_PER_CKB,
        node2_balance: 120n * SHANNONS_PER_CKB,
        in_flight_tlc: 0n,
        fee_rate_ppm: 800n, // 0.08%
        tlc_expiry_delta: 86_400_000,
        state: 'CHANNEL_READY',
        created_at: now - 5_400_000,
        asset: 'CKB',
      },
      {
        channel_id: '0x1111111111111111111111111111111111111111111111111111111111110004',
        channel_outpoint: '0xaaaa11111111111111111111111111111111111111111111111111111111000400000000',
        node1: BOOTNODE_PUBKEYS.jktEdge,
        node2: BOOTNODE_PUBKEYS.ckbHub,
        capacity: 2000n * SHANNONS_PER_CKB,
        node1_balance: 1100n * SHANNONS_PER_CKB,
        node2_balance: 900n * SHANNONS_PER_CKB,
        in_flight_tlc: 0n,
        fee_rate_ppm: 500n, // 0.05%
        tlc_expiry_delta: 86_400_000,
        state: 'CHANNEL_READY',
        created_at: now - 8_600_000,
        asset: 'CKB',
      },
      {
        channel_id: '0x1111111111111111111111111111111111111111111111111111111111110005',
        channel_outpoint: '0xaaaa11111111111111111111111111111111111111111111111111111111000500000000',
        node1: BOOTNODE_PUBKEYS.ckbHub,
        node2: BOOTNODE_PUBKEYS.merchant,
        capacity: 2500n * SHANNONS_PER_CKB,
        node1_balance: 1600n * SHANNONS_PER_CKB,
        node2_balance: 900n * SHANNONS_PER_CKB,
        in_flight_tlc: 0n,
        fee_rate_ppm: 600n, // 0.06%
        tlc_expiry_delta: 86_400_000,
        state: 'CHANNEL_READY',
        created_at: now - 9_000_000,
        asset: 'CKB',
      },
    ];
  }

  _recordEvent(type, details) {
    this.events.unshift({
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      type,
      ...details,
    });
    if (this.events.length > 100) this.events.length = 100;
  }

  _availableDirectionalBalance(ch, fromPubkey) {
    if (ch.node1 === fromPubkey) return ch.node1_balance;
    if (ch.node2 === fromPubkey) return ch.node2_balance;
    return 0n;
  }

  _findLowestFeeRoute(sourcePubkey, targetPubkey, amountShannons) {
    if (sourcePubkey === targetPubkey) {
      throw new Error('Self-payment route requires explicit allow_self_payment circular path');
    }
    const dist = new Map([[sourcePubkey, 0n]]);
    const prev = new Map();
    const visited = new Set();
    const queue = [sourcePubkey];

    while (queue.length > 0) {
      queue.sort((a, b) => {
        const da = dist.get(a) ?? (1n << 120n);
        const db = dist.get(b) ?? (1n << 120n);
        return da < db ? -1 : da > db ? 1 : 0;
      });
      const u = queue.shift();
      if (visited.has(u)) continue;
      visited.add(u);
      if (u === targetPubkey) break;

      const uFee = dist.get(u);
      for (const ch of this.channels) {
        if (ch.state !== 'CHANNEL_READY') continue;
        let v = null;
        if (ch.node1 === u) v = ch.node2;
        else if (ch.node2 === u) v = ch.node1;
        else continue;
        if (visited.has(v)) continue;

        // Intermediate hops charge forwarding fee; final hop delivers exact invoice amount
        const hopFee = v === targetPubkey ? 0n : (amountShannons * ch.fee_rate_ppm + 999_999n) / 1_000_000n;
        const needed = amountShannons + hopFee;
        if (this._availableDirectionalBalance(ch, u) < needed) continue;

        const candidateFee = uFee + hopFee;
        if (candidateFee < (dist.get(v) ?? (1n << 120n))) {
          dist.set(v, candidateFee);
          prev.set(v, { from: u, channel: ch, hopFee });
          queue.push(v);
        }
      }
    }

    if (!prev.has(targetPubkey)) {
      throw new Error(`No routable Fiber channel path with sufficient liquidity for ${amountShannons} Shannons`);
    }

    const hops = [];
    let cur = targetPubkey;
    while (cur !== sourcePubkey) {
      const edge = prev.get(cur);
      hops.unshift({
        from: edge.from,
        to: cur,
        channel: edge.channel,
        hopFee: edge.hopFee,
      });
      cur = edge.from;
    }

    const totalFee = dist.get(targetPubkey);
    return { hops, totalFee };
  }

  async handleRpc(method, params = []) {
    const p = Array.isArray(params) ? params[0] || {} : params || {};
    switch (method) {
      case 'node_info':
        return this.nodeInfo();
      case 'list_peers':
        return this.listPeers();
      case 'list_channels':
        return this.listChannels(p);
      case 'open_channel':
        return this.openChannel(p);
      case 'graph_nodes':
        return this.graphNodes();
      case 'graph_channels':
        return this.graphChannels();
      case 'new_invoice':
        return this.newInvoice(p);
      case 'parse_invoice':
        return this.parseInvoice(p);
      case 'get_invoice':
        return this.getInvoice(p);
      case 'cancel_invoice':
        return this.cancelInvoice(p);
      case 'settle_invoice':
        return this.settleInvoice(p);
      case 'send_payment':
        return this.sendPayment(p);
      case 'get_payment':
        return this.getPayment(p);
      case 'list_payments':
        return this.listPayments();
      case 'receive_btc':
        return this.receiveBtc(p);
      case 'get_cch_order':
        return this.getCchOrder(p);
      default:
        throw Object.assign(new Error(`Method not found: ${method}`), { rpcCode: -32601 });
    }
  }

  nodeInfo() {
    const merchantChannels = this.channels.filter(
      (c) => c.node1 === this.merchantPubkey || c.node2 === this.merchantPubkey
    );
    return {
      version: this.version,
      commit_hash: 'fibermeter-v0.10.1-compat',
      node_id: this.merchantPubkey,
      node_name: 'FiberMeter-Gateway-Merchant',
      addresses: ['/ip4/127.0.0.1/tcp/8229'],
      chain_hash: this.chainHash,
      open_channel_auto_accept_min_ckb_funding_amount: toHexQty(99n * SHANNONS_PER_CKB),
      auto_accept_channel_ckb_funding_amount: toHexQty(99n * SHANNONS_PER_CKB),
      default_funding_lock_script: {
        code_hash: '0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8',
        hash_type: 'type',
        args: '0x36c329ed630d6ce750712a477543672adab57f4c',
      },
      tlc_expiry_delta: toHexQty(86_400_000),
      tlc_min_value: toHexQty(0),
      tlc_fee_proportional_millionths: toHexQty(1000),
      channel_count: toHexQty(merchantChannels.length),
      pending_channel_count: '0x0',
      peers_count: toHexQty(this.nodes.size - 1),
      udt_cfg_infos: [],
    };
  }

  listPeers() {
    const peers = [];
    for (const [pubkey, n] of this.nodes.entries()) {
      if (pubkey === this.merchantPubkey) continue;
      peers.push({ pubkey, address: n.addresses[0], node_name: n.node_name });
    }
    return { peers };
  }

  listChannels({ peer_id } = {}) {
    const channels = this.channels
      .filter((c) => !peer_id || c.node1 === peer_id || c.node2 === peer_id)
      .map((c) => ({
        channel_id: c.channel_id,
        channel_outpoint: c.channel_outpoint,
        peer_id: c.node1 === this.buyerPubkey ? c.node2 : c.node1,
        node1: c.node1,
        node2: c.node2,
        node1_name: this.nodes.get(c.node1)?.node_name || c.node1.slice(0, 12),
        node2_name: this.nodes.get(c.node2)?.node_name || c.node2.slice(0, 12),
        state: { state_name: c.state },
        local_balance: toHexQty(c.node1_balance),
        remote_balance: toHexQty(c.node2_balance),
        offered_tlc_balance: toHexQty(c.in_flight_tlc),
        received_tlc_balance: '0x0',
        capacity: toHexQty(c.capacity),
        fee_rate_ppm: Number(c.fee_rate_ppm),
        created_at: toHexQty(c.created_at),
        asset: c.asset,
      }));
    return { channels };
  }

  openChannel({ peer_id, funding_amount, public: isPublic = true }) {
    const target = peer_id || BOOTNODE_PUBKEYS.sgLsp;
    const amount = fromHexQty(funding_amount || toHexQty(200n * SHANNONS_PER_CKB));
    if (amount < 99n * SHANNONS_PER_CKB) {
      throw new Error('Minimum Fiber channel funding amount is 99 CKB (9,900,000,000 Shannons)');
    }
    if (!this.nodes.has(target)) {
      throw new Error(`Unknown peer_id: ${target}`);
    }
    const ch = {
      channel_id: randomHash256(),
      channel_outpoint: randomHash256() + '00000000',
      node1: this.buyerPubkey,
      node2: target,
      capacity: amount,
      node1_balance: amount,
      node2_balance: 0n,
      in_flight_tlc: 0n,
      fee_rate_ppm: 750n,
      tlc_expiry_delta: 86_400_000,
      state: 'CHANNEL_READY',
      created_at: Date.now(),
      asset: 'CKB',
      is_public: isPublic,
    };
    this.channels.push(ch);
    this._recordEvent('CHANNEL_OPENED', {
      channel_id: ch.channel_id,
      peer_id: target,
      capacity_shannons: amount.toString(),
    });
    return { temporary_channel_id: ch.channel_id, channel_id: ch.channel_id };
  }

  graphNodes() {
    return {
      nodes: [...this.nodes.values()].map((n) => ({
        node_name: n.node_name,
        addresses: n.addresses,
        node_id: n.pubkey,
        timestamp: n.timestamp,
        chain_hash: this.chainHash,
        role: n.role,
        region: n.region,
      })),
      last_cursor: '0x',
    };
  }

  graphChannels() {
    return {
      channels: this.channels.map((c) => ({
        channel_outpoint: c.channel_outpoint,
        channel_id: c.channel_id,
        node1: c.node1,
        node2: c.node2,
        capacity: toHexQty(c.capacity),
        node1_balance: toHexQty(c.node1_balance),
        node2_balance: toHexQty(c.node2_balance),
        in_flight_tlc: toHexQty(c.in_flight_tlc),
        fee_rate_ppm: Number(c.fee_rate_ppm),
        created_timestamp: toHexQty(c.created_at),
      })),
      last_cursor: '0x',
    };
  }

  newInvoice(params) {
    const amountHex = toHexQty(fromHexQty(params.amount));
    const currency = params.currency || this.currency;
    const expiry = Number(fromHexQty(params.expiry ?? 3600));
    const hashAlgorithm = params.hash_algorithm || 'sha256';
    const description = params.description || 'FiberMeter API Charge';

    if (params.payment_preimage && params.payment_hash) {
      throw new Error('Specify either payment_preimage or payment_hash (for hold invoice), never both');
    }

    let isHold = false;
    let paymentPreimage = null;
    let paymentHash = null;

    if (params.payment_hash) {
      // Official Fiber v0.10.1 Hold Invoice semantics:
      // payment_hash set & payment_preimage absent -> TLC accepted and held in `Received` until `settle_invoice` or `cancel_invoice`.
      isHold = true;
      paymentHash = ('0x' + params.payment_hash.replace(/^0x/i, '')).toLowerCase();
    } else {
      paymentPreimage = params.payment_preimage
        ? ('0x' + params.payment_preimage.replace(/^0x/i, '')).toLowerCase()
        : randomHash256();
      paymentHash = sha256Hash(paymentPreimage);
    }

    if (this.invoices.has(paymentHash)) {
      throw new Error(`Invoice already exists for payment_hash ${paymentHash}`);
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const invoice = {
      currency,
      amount: amountHex,
      data: {
        timestamp: toHexQty(nowSec),
        payment_hash: paymentHash,
        attrs: [
          { description },
          { expiry_time: toHexQty(expiry) },
          { payee_public_key: this.merchantPubkey },
          { hash_algorithm: hashAlgorithm },
        ],
      },
    };
    const invoiceAddress = encodeFiberInvoice(invoice);

    const record = {
      invoice_address: invoiceAddress,
      invoice,
      status: 'Open',
      is_hold: isHold,
      payment_hash: paymentHash,
      payment_preimage: paymentPreimage,
      created_at_ms: Date.now(),
      expires_at_ms: Date.now() + expiry * 1000,
      locked_payment: null,
    };
    this.invoices.set(paymentHash, record);
    this._recordEvent(isHold ? 'HOLD_INVOICE_CREATED' : 'INVOICE_CREATED', {
      payment_hash: paymentHash,
      amount_shannons: fromHexQty(amountHex).toString(),
      description,
    });

    return {
      invoice_address: invoiceAddress,
      invoice,
    };
  }

  parseInvoice({ invoice }) {
    const parsed = decodeFiberInvoice(invoice);
    return { invoice: parsed };
  }

  getInvoice({ payment_hash }) {
    const hash = ('0x' + String(payment_hash || '').replace(/^0x/i, '')).toLowerCase();
    const rec = this.invoices.get(hash);
    if (!rec) throw new Error(`Invoice not found: ${hash}`);
    if (rec.status === 'Open' && Date.now() > rec.expires_at_ms) {
      rec.status = 'Expired';
    }
    return {
      invoice_address: rec.invoice_address,
      invoice: rec.invoice,
      status: rec.status,
    };
  }

  sendPayment(params) {
    let invoiceRec = null;
    let targetPubkey = params.target_pubkey || this.merchantPubkey;
    let amountShannons = params.amount ? fromHexQty(params.amount) : 0n;
    let paymentHash = params.payment_hash
      ? ('0x' + params.payment_hash.replace(/^0x/i, '')).toLowerCase()
      : null;

    if (params.invoice) {
      const parsed = decodeFiberInvoice(params.invoice);
      paymentHash = parsed.data.payment_hash.toLowerCase();
      invoiceRec = this.invoices.get(paymentHash);
      if (!invoiceRec) throw new Error(`Unknown invoice payment_hash: ${paymentHash}`);
      if (invoiceRec.status !== 'Open') {
        throw new Error(`Invoice is not payable (current status: ${invoiceRec.status})`);
      }
      if (Date.now() > invoiceRec.expires_at_ms) {
        invoiceRec.status = 'Expired';
        throw new Error('Invoice expired');
      }
      amountShannons = parsed.amount ? fromHexQty(parsed.amount) : amountShannons;
      const payeeAttr = parsed.data.attrs.find((a) => a.payee_public_key);
      if (payeeAttr) targetPubkey = payeeAttr.payee_public_key;
    } else if (params.keysend) {
      paymentHash = paymentHash || randomHash256();
    } else {
      throw new Error('send_payment requires either invoice or keysend=true');
    }

    if (amountShannons <= 0n) throw new Error('Payment amount must be > 0 Shannons');

    const { hops, totalFee } = this._findLowestFeeRoute(this.buyerPubkey, targetPubkey, amountShannons);
    const nowMs = Date.now();
    const routers = [
      {
        nodes: hops.map((h) => ({
          pubkey: h.to,
          amount: toHexQty(amountShannons + h.hopFee),
          channel_outpoint: h.channel.channel_outpoint,
          fee: toHexQty(h.hopFee),
        })),
      },
    ];

    if (params.dry_run) {
      return {
        payment_hash: paymentHash,
        payment_preimage: null,
        status: 'Success',
        dry_run: true,
        created_at: toHexQty(nowMs),
        last_updated_at: toHexQty(nowMs),
        failed_error: null,
        fee: toHexQty(totalFee),
        routers,
      };
    }

    // Lock HTLC funds along each hop in the selected route
    for (const h of hops) {
      const hopAmt = amountShannons + h.hopFee;
      if (h.channel.node1 === h.from) {
        h.channel.node1_balance -= hopAmt;
      } else {
        h.channel.node2_balance -= hopAmt;
      }
      h.channel.in_flight_tlc += hopAmt;
    }

    if (invoiceRec && invoiceRec.is_hold) {
      // HOLD INVOICE: funds are locked in HTLC (`Received` / `Inflight`), NOT settled until `settle_invoice`!
      invoiceRec.status = 'Received';
      invoiceRec.locked_payment = { hops, amountShannons, totalFee };
      const payRecord = {
        payment_hash: paymentHash,
        payment_preimage: null,
        status: 'Inflight',
        created_at: toHexQty(nowMs),
        last_updated_at: toHexQty(nowMs),
        failed_error: null,
        fee: toHexQty(totalFee),
        amount: toHexQty(amountShannons),
        is_hold: true,
        routers,
      };
      this.payments.set(paymentHash, payRecord);
      this._recordEvent('HTLC_HELD', {
        payment_hash: paymentHash,
        amount_shannons: amountShannons.toString(),
        fee_shannons: totalFee.toString(),
        hops: hops.length,
      });
      return payRecord;
    }

    // STANDARD INVOICE or KEYSEND: settle immediately across hops & reveal preimage
    for (const h of hops) {
      const hopAmt = amountShannons + h.hopFee;
      h.channel.in_flight_tlc -= hopAmt;
      if (h.channel.node1 === h.from) {
        h.channel.node2_balance += hopAmt;
      } else {
        h.channel.node1_balance += hopAmt;
      }
    }

    const revealedPreimage = invoiceRec ? invoiceRec.payment_preimage : randomHash256();
    if (invoiceRec) invoiceRec.status = 'Paid';

    const payRecord = {
      payment_hash: paymentHash,
      payment_preimage: revealedPreimage,
      status: 'Success',
      created_at: toHexQty(nowMs),
      last_updated_at: toHexQty(nowMs),
      failed_error: null,
      fee: toHexQty(totalFee),
      amount: toHexQty(amountShannons),
      is_hold: false,
      routers,
    };
    this.payments.set(paymentHash, payRecord);
    this._recordEvent('PAYMENT_SETTLED', {
      payment_hash: paymentHash,
      amount_shannons: amountShannons.toString(),
      fee_shannons: totalFee.toString(),
      hops: hops.length,
    });
    return payRecord;
  }

  settleInvoice({ payment_hash, payment_preimage }) {
    const hash = ('0x' + String(payment_hash || '').replace(/^0x/i, '')).toLowerCase();
    const preimage = ('0x' + String(payment_preimage || '').replace(/^0x/i, '')).toLowerCase();
    const rec = this.invoices.get(hash);
    if (!rec) throw new Error(`Invoice not found: ${hash}`);
    if (rec.status !== 'Received') {
      throw new Error(`Cannot settle invoice in status "${rec.status}" (expected "Received")`);
    }
    if (!verifyPreimage(preimage, hash)) {
      throw new Error('Cryptographic preimage mismatch: SHA-256(payment_preimage) != payment_hash');
    }

    const { hops, amountShannons } = rec.locked_payment;
    for (const h of hops) {
      const hopAmt = amountShannons + h.hopFee;
      h.channel.in_flight_tlc -= hopAmt;
      if (h.channel.node1 === h.from) {
        h.channel.node2_balance += hopAmt;
      } else {
        h.channel.node1_balance += hopAmt;
      }
    }

    rec.status = 'Paid';
    rec.payment_preimage = preimage;
    rec.locked_payment = null;

    const pay = this.payments.get(hash);
    if (pay) {
      pay.status = 'Success';
      pay.payment_preimage = preimage;
      pay.last_updated_at = toHexQty(Date.now());
    }

    this._recordEvent('HOLD_INVOICE_SETTLED', {
      payment_hash: hash,
      amount_shannons: amountShannons.toString(),
    });
    return null;
  }

  cancelInvoice({ payment_hash }) {
    const hash = ('0x' + String(payment_hash || '').replace(/^0x/i, '')).toLowerCase();
    const rec = this.invoices.get(hash);
    if (!rec) throw new Error(`Invoice not found: ${hash}`);
    if (rec.status !== 'Open' && rec.status !== 'Received') {
      throw new Error(`Cannot cancel invoice in status "${rec.status}"`);
    }

    // If a Hold Invoice has an active HTLC locked (`Received`), atomically release & refund 100%!
    if (rec.status === 'Received' && rec.locked_payment) {
      const { hops, amountShannons } = rec.locked_payment;
      for (const h of hops) {
        const hopAmt = amountShannons + h.hopFee;
        h.channel.in_flight_tlc -= hopAmt;
        if (h.channel.node1 === h.from) {
          h.channel.node1_balance += hopAmt;
        } else {
          h.channel.node2_balance += hopAmt;
        }
      }
      rec.locked_payment = null;
      const pay = this.payments.get(hash);
      if (pay) {
        pay.status = 'Failed';
        pay.failed_error = 'Hold invoice cancelled by merchant gateway — 100% HTLC refunded';
        pay.last_updated_at = toHexQty(Date.now());
      }
      this._recordEvent('HOLD_INVOICE_REFUNDED', {
        payment_hash: hash,
        refunded_shannons: amountShannons.toString(),
      });
    } else {
      this._recordEvent('INVOICE_CANCELLED', { payment_hash: hash });
    }

    rec.status = 'Cancelled';
    return {
      invoice_address: rec.invoice_address,
      invoice: rec.invoice,
      status: rec.status,
    };
  }

  getPayment({ payment_hash }) {
    const hash = ('0x' + String(payment_hash || '').replace(/^0x/i, '')).toLowerCase();
    const pay = this.payments.get(hash);
    if (!pay) throw new Error(`Payment not found: ${hash}`);
    return pay;
  }

  listPayments() {
    return { payments: [...this.payments.values()].reverse() };
  }

  /**
   * Cross-Chain Hub (`Module Cch` — `receive_btc`) order quote for BTC Lightning -> CKB Fiber settlement.
   */
  receiveBtc({ fiber_pay_req }) {
    const parsed = decodeFiberInvoice(fiber_pay_req);
    const amountShannons = fromHexQty(parsed.amount || '0x0');
    const paymentHash = parsed.data.payment_hash;
    // Indicative conversion quote for UX demonstration (exact swap rate determined by live CCH hub)
    const satsEquivalent = Math.max(1, Math.ceil(Number(amountShannons) / 1e8 * 2));
    const order = {
      timestamp: toHexQty(Math.floor(Date.now() / 1000)),
      expiry_delta_seconds: toHexQty(1800),
      payment_hash: paymentHash,
      incoming_invoice: `lntb${satsEquivalent}0n1fibercch${paymentHash.slice(2, 26)}`,
      outgoing_pay_req: fiber_pay_req,
      amount_sats: toHexQty(satsEquivalent),
      fee_sats: toHexQty(Math.max(1, Math.floor(satsEquivalent * 0.002))),
      status: 'Pending',
    };
    this.cchOrders.set(paymentHash, order);
    return order;
  }

  getCchOrder({ payment_hash }) {
    const hash = ('0x' + String(payment_hash || '').replace(/^0x/i, '')).toLowerCase();
    const order = this.cchOrders.get(hash);
    if (!order) throw new Error(`CCH order not found: ${hash}`);
    return order;
  }

  getBuyerTotalBalanceShannons() {
    let total = 0n;
    for (const c of this.channels) {
      if (c.node1 === this.buyerPubkey) total += c.node1_balance;
      else if (c.node2 === this.buyerPubkey) total += c.node2_balance;
    }
    return total;
  }

  getMerchantTotalBalanceShannons() {
    let total = 0n;
    for (const c of this.channels) {
      if (c.node1 === this.merchantPubkey) total += c.node1_balance;
      else if (c.node2 === this.merchantPubkey) total += c.node2_balance;
    }
    return total;
  }

  getInFlightTotalShannons() {
    let total = 0n;
    for (const c of this.channels) total += c.in_flight_tlc;
    return total;
  }
}
