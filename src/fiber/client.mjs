import dns from 'node:dns';
import { FiberSandboxNode } from './sandbox-node.mjs';

dns.setDefaultResultOrder('ipv4first');

/**
 * Unified Fiber Network v0.10.1 RPC Client.
 * - `mode === 'live'`: sends JSON-RPC 2.0 HTTP POST requests to `fiberRpcUrl` (real `fnn` node).
 * - `mode === 'sandbox'`: routes identical JSON-RPC 2.0 payloads to in-process FiberSandboxNode.
 */
export class FiberClient {
  constructor({ mode = 'sandbox', rpcUrl = 'http://127.0.0.1:8227', currency = 'Fibt', fetchImpl = fetch } = {}) {
    this.mode = mode === 'live' ? 'live' : 'sandbox';
    this.rpcUrl = rpcUrl;
    this.currency = currency;
    this.fetchImpl = fetchImpl;
    this.sandbox = new FiberSandboxNode({ currency });
    this._rpcSeq = 1;
  }

  async call(method, params = {}) {
    if (this.mode === 'sandbox') {
      return this.sandbox.handleRpc(method, [params]);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const res = await this.fetchImpl(this.rpcUrl, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          id: this._rpcSeq++,
          jsonrpc: '2.0',
          method,
          params: Object.keys(params).length > 0 ? [params] : [],
        }),
      });
      if (!res.ok) throw new Error(`Fiber RPC HTTP ${res.status}`);
      const json = await res.json();
      if (json.error) {
        throw new Error(`Fiber RPC Error ${json.error.code}: ${json.error.message}`);
      }
      return json.result;
    } finally {
      clearTimeout(timer);
    }
  }

  nodeInfo() {
    return this.call('node_info');
  }
  listPeers() {
    return this.call('list_peers');
  }
  listChannels(params = {}) {
    return this.call('list_channels', params);
  }
  openChannel(params) {
    return this.call('open_channel', params);
  }
  graphNodes() {
    return this.call('graph_nodes');
  }
  graphChannels() {
    return this.call('graph_channels');
  }
  newInvoice(params) {
    return this.call('new_invoice', { currency: this.currency, ...params });
  }
  parseInvoice(invoice) {
    return this.call('parse_invoice', { invoice });
  }
  getInvoice(paymentHash) {
    return this.call('get_invoice', { payment_hash: paymentHash });
  }
  settleInvoice(paymentHash, paymentPreimage) {
    return this.call('settle_invoice', { payment_hash: paymentHash, payment_preimage: paymentPreimage });
  }
  cancelInvoice(paymentHash) {
    return this.call('cancel_invoice', { payment_hash: paymentHash });
  }
  sendPayment(params) {
    return this.call('send_payment', params);
  }
  getPayment(paymentHash) {
    return this.call('get_payment', { payment_hash: paymentHash });
  }
  listPayments() {
    return this.call('list_payments');
  }
  receiveBtc(fiberPayReq) {
    return this.call('receive_btc', { fiber_pay_req: fiberPayReq });
  }
}
