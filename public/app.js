const state = {
  catalog: [],
  selectedId: 'ckb-chain-oracle',
  ckbPriceUsd: 0.00153,
  challenge: null,
  payment: null,
  streamSource: null,
  streamTicks: 0,
};

const $ = (id) => document.getElementById(id);

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function shortHex(hex, n = 8) {
  if (!hex) return '—';
  const s = String(hex);
  if (s.length <= n * 2 + 4) return s;
  return `${s.slice(0, n + 2)}…${s.slice(-n)}`;
}

function fmtCkb(num) {
  return `${Number(num || 0).toFixed(4)} CKB`;
}

function setTrace(status, obj) {
  $('trace-status').textContent = status;
  $('trace-output').textContent = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2);
}

// Tabs navigation
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    $(`tab-${btn.dataset.tab}`).classList.add('active');
  });
});

async function fetchTelemetry(refresh = false) {
  const res = await fetch(`/api/telemetry${refresh ? '?refresh=1' : ''}`);
  const t = await res.json();
  state.ckbPriceUsd = t.ckbPrice?.usd || 0.00153;
  $('ckb-price').textContent = `$${state.ckbPriceUsd.toFixed(5)} (${t.ckbPrice?.change24hPct >= 0 ? '+' : ''}${t.ckbPrice?.change24hPct ?? 0}%)`;

  if (t.testnet?.blockNumber) {
    $('t-block').textContent = `#${t.testnet.blockNumber.toLocaleString()} (${t.testnet.latencyMs}ms)`;
    $('l1-open-fee').textContent = `${t.testnet.estChannelOpenFeeCkb.toFixed(5)} CKB`;
    $('fee-rate-label').textContent = `Median: ${t.testnet.feeRateShannonsPerKb.median.toLocaleString()} Shannons/kB`;
  } else {
    $('t-block').textContent = 'offline';
  }
  if (t.mainnet?.blockNumber) {
    $('m-block').textContent = `#${t.mainnet.blockNumber.toLocaleString()}`;
  } else {
    $('m-block').textContent = 'offline';
  }
}

async function fetchHealth() {
  const res = await fetch('/api/health');
  const h = await res.json();
  $('fiber-mode-label').textContent = h.fiberMode === 'live' ? 'LIVE FNN' : 'SANDBOX';
  const grid = $('audit-grid');
  grid.innerHTML = Object.entries(h.transparency || {})
    .map(([k, v]) => {
      const isLive = String(v.status).startsWith('LIVE');
      return `
        <div class="audit-card">
          <div class="catalog-top">
            <strong>${esc(k)}</strong>
            <span class="chip ${isLive ? '' : 'chip-warn'}">${esc(v.status)}</span>
          </div>
          <p class="catalog-desc">${esc(v.endpoint || v.provider || v.algorithm || v.note || '')}</p>
        </div>
      `;
    })
    .join('');
}

async function fetchCatalog() {
  const res = await fetch('/api/catalog');
  const data = await res.json();
  state.catalog = data.items || [];
  renderCatalog();
  syncSelectedUI();
}

function renderCatalog() {
  const wrap = $('catalog-list');
  wrap.innerHTML = state.catalog
    .map((it) => {
      const sel = it.id === state.selectedId ? 'selected' : '';
      const isFault = it.id === 'fault-injection-503';
      return `
        <div class="catalog-item ${sel}" data-id="${esc(it.id)}">
          <div class="catalog-top">
            <span class="catalog-title">${esc(it.name)}</span>
            <span class="catalog-price">${Number(it.priceCkb)} CKB <span class="hint">(~$${Number(it.estimatedUsd).toFixed(5)})</span></span>
          </div>
          <p class="catalog-desc">${esc(it.description)}</p>
          <div class="catalog-meta">
            <span class="chip ${isFault ? 'chip-rose' : ''}">${esc(it.category)}</span>
            <span>${it.holdEscrow ? '🛡 Hold Escrow' : '⚡ Standard L402'}</span>
            <span>Settled: ${Number(it.stats.callsSettled)}</span>
            <span>Refunded: ${Number(it.stats.callsRefunded)}</span>
          </div>
        </div>
      `;
    })
    .join('');

  wrap.querySelectorAll('.catalog-item').forEach((el) => {
    el.addEventListener('click', () => {
      state.selectedId = el.dataset.id;
      resetStepper();
      renderCatalog();
      syncSelectedUI();
    });
  });
}

function syncSelectedUI() {
  const ep = state.catalog.find((x) => x.id === state.selectedId) || state.catalog[0];
  if (!ep) return;
  state.selectedId = ep.id;
  $('sel-name').textContent = ep.name;
  $('sel-path').textContent = `${ep.method} ${ep.path}`;
  $('sel-query').value = ep.sampleQuery || '';
  $('chk-hold-mode').checked = Boolean(ep.holdEscrow);
  $('chk-force-fail').checked = ep.id === 'fault-injection-503';
  updateModeChip();
}

function updateModeChip() {
  const isHold = $('chk-hold-mode').checked;
  const chip = $('selected-mode-chip');
  chip.textContent = isHold ? 'HOLD_INVOICE_ATOMIC' : 'STANDARD_PREIMAGE';
  chip.className = `chip ${isHold ? '' : 'chip-warn'}`;
}

$('chk-hold-mode').addEventListener('change', updateModeChip);

function resetStepper() {
  state.challenge = null;
  state.payment = null;
  $('step-2-btn').disabled = true;
  $('step-3-btn').disabled = true;
  $('step-4-btn').disabled = true;
  $('btn-btc-cch').disabled = true;
}

function buildTargetUrl() {
  const ep = state.catalog.find((x) => x.id === state.selectedId);
  const rawQuery = $('sel-query').value.trim().replace(/^\?/, '');
  const params = new URLSearchParams(rawQuery);
  params.set('hold', $('chk-hold-mode').checked ? '1' : '0');
  if ($('chk-force-fail').checked && ep.id !== 'fault-injection-503') {
    params.set('simulateFail', '1');
  }
  const qs = params.toString();
  return `${ep.path}${qs ? `?${qs}` : ''}`;
}

async function doStep1Challenge() {
  resetStepper();
  const url = buildTargetUrl();
  const res = await fetch(url);
  const body = await res.json();
  const wwwAuth = res.headers.get('WWW-Authenticate');
  state.challenge = body.challenge;
  $('step-2-btn').disabled = false;
  $('step-3-btn').disabled = false;
  $('btn-btc-cch').disabled = false;
  setTrace(`HTTP ${res.status} Payment Required`, {
    request: `GET ${url}`,
    status: res.status,
    'WWW-Authenticate': wwwAuth,
    escrowMode: body.escrowMode,
    pricing: body.pricing,
    paymentHash: body.challenge?.paymentHash,
    invoicePrefix: body.challenge?.invoice?.slice(0, 28) + '…',
    instructions: body.instructions,
  });
  await fetchFiberState();
  return body;
}

async function doStep2Quote() {
  if (!state.challenge) return;
  const res = await fetch('/api/fiber/quote', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ invoice: state.challenge.invoice }),
  });
  const body = await res.json();
  setTrace(`dry_run Route Quote (${body.feeShannons} Shannons fee)`, body);
  return body;
}

async function doStep3Pay() {
  if (!state.challenge) return;
  const res = await fetch('/api/fiber/pay', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ invoice: state.challenge.invoice }),
  });
  const body = await res.json();
  if (!res.ok) {
    setTrace(`Payment Error (${res.status})`, body);
    return null;
  }
  state.payment = body.payment;
  $('step-4-btn').disabled = false;
  const label =
    body.invoiceStatus === 'Received'
      ? 'HTLC LOCKED (Invoice: Received — Hold Escrow Active!)'
      : 'INVOICE PAID (Preimage Revealed)';
  setTrace(label, body);
  await fetchFiberState();
  return body;
}

async function doStep4Retry() {
  if (!state.challenge || !state.payment) return;
  const url = buildTargetUrl();
  const preimage = state.payment.payment_preimage || '';
  const auth = `L402 ${state.challenge.macaroon}:${preimage}`;
  const res = await fetch(url, { headers: { Authorization: auth } });
  const body = await res.json();
  const statusTag =
    res.status === 200
      ? 'HTTP 200 OK — SETTLED & PREIMAGE VERIFIED'
      : `HTTP ${res.status} — ATOMIC HOLD REFUND EXECUTED (0 CKB CHARGED)`;
  setTrace(statusTag, {
    request: `GET ${url}`,
    authorizationHeader: `L402 ${state.challenge.macaroon.slice(0, 24)}…:${preimage ? shortHex(preimage, 6) : '<held-until-200>'}`,
    responseHeaders: {
      'X-Fiber-Payment-Status': res.headers.get('X-Fiber-Payment-Status'),
      'X-Fiber-Escrow': res.headers.get('X-Fiber-Escrow'),
      'X-Fiber-Preimage': res.headers.get('X-Fiber-Preimage'),
    },
    body,
  });
  resetStepper();
  await Promise.all([fetchFiberState(), fetchCatalog()]);
}

async function doBtcCchQuote() {
  if (!state.challenge) return;
  const res = await fetch('/api/fiber/cch-quote', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ invoice: state.challenge.invoice }),
  });
  const body = await res.json();
  setTrace('Cross-Chain Hub (BTC Lightning → CKB Fiber) Quote', body);
}

$('step-1-btn').addEventListener('click', doStep1Challenge);
$('step-2-btn').addEventListener('click', doStep2Quote);
$('step-3-btn').addEventListener('click', doStep3Pay);
$('step-4-btn').addEventListener('click', doStep4Retry);
$('btn-btc-cch').addEventListener('click', doBtcCchQuote);

// 1-Click Hero Demos
async function runAutomatedDemo(endpointId) {
  document.querySelector('.tab[data-tab="playground"]').click();
  state.selectedId = endpointId;
  renderCatalog();
  syncSelectedUI();
  await doStep1Challenge();
  await new Promise((r) => setTimeout(r, 350));
  await doStep2Quote();
  await new Promise((r) => setTimeout(r, 350));
  await doStep3Pay();
  await new Promise((r) => setTimeout(r, 500));
  await doStep4Retry();
}

$('btn-hero-demo').addEventListener('click', () => runAutomatedDemo('ckb-chain-oracle'));
$('btn-hero-refund').addEventListener('click', () => runAutomatedDemo('fault-injection-503'));
$('btn-refresh-all').addEventListener('click', () => Promise.all([fetchTelemetry(true), fetchFiberState(), fetchCatalog()]));

// Fiber State, Receipts & SVG Topology
async function fetchFiberState() {
  const res = await fetch('/api/fiber/state');
  const s = await res.json();
  if (s.balances) {
    $('bal-buyer').textContent = fmtCkb(s.balances.buyerCkb);
    $('bal-buyer-usd').textContent = `≈ $${(s.balances.buyerCkb * state.ckbPriceUsd).toFixed(4)} USD`;
    $('bal-inflight').textContent = fmtCkb(s.balances.inFlightCkb);
    $('bal-merchant').textContent = fmtCkb(s.balances.merchantCkb);
    $('bal-merchant-usd').textContent = `≈ $${(s.balances.merchantCkb * state.ckbPriceUsd).toFixed(4)} USD`;
  }
  renderReceipts(s.receipts || []);
  renderChannels(s.channels || []);
  renderTopologySvg(s.nodes || [], s.channels || []);
}

function renderReceipts(receipts) {
  const tbody = $('receipts-tbody');
  if (!receipts.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty">No metered calls executed yet. Run the 1-Click Demo above!</td></tr>';
    return;
  }
  tbody.innerHTML = receipts
    .map((r) => {
      const isSettled = r.outcome === 'SETTLED';
      const amt = isSettled ? `-${r.amountCkb.toFixed(4)} CKB` : `+${(r.refundedCkb || 0).toFixed(4)} CKB refunded`;
      return `
        <tr>
          <td class="mono">${new Date(r.timestamp).toLocaleTimeString()}</td>
          <td><span class="chip ${isSettled ? '' : 'chip-rose'}">${esc(r.outcome)}</span></td>
          <td>${esc(r.endpointId)}</td>
          <td class="mono">${esc(r.escrowMode)}</td>
          <td class="mono ${isSettled ? 'accent-emerald' : 'accent-amber'}">${amt}</td>
          <td class="mono">${shortHex(r.paymentHash, 7)}</td>
          <td class="mono">${r.paymentPreimage ? shortHex(r.paymentPreimage, 7) : 'cancelled (none)'}</td>
        </tr>
      `;
    })
    .join('');
}

function renderChannels(channels) {
  const grid = $('channels-grid');
  grid.innerHTML = channels
    .map((c) => {
      const cap = Number(BigInt(c.capacity)) / 1e8;
      const loc = Number(BigInt(c.local_balance)) / 1e8;
      const rem = Number(BigInt(c.remote_balance)) / 1e8;
      const flt = Number(BigInt(c.offered_tlc_balance || '0x0')) / 1e8;
      const locPct = cap > 0 ? (loc / cap) * 100 : 0;
      const fltPct = cap > 0 ? (flt / cap) * 100 : 0;
      return `
        <div class="ch-card">
          <div class="catalog-top">
            <strong>${esc(c.node1_name)} → ${esc(c.node2_name)}</strong>
            <span class="chip">${c.fee_rate_ppm / 10000}% fee</span>
          </div>
          <div class="hint mono">${shortHex(c.channel_id, 8)} · Cap: ${cap.toFixed(1)} CKB</div>
          <div class="ch-bar">
            <div class="ch-bar-local" style="width:${locPct.toFixed(2)}%"></div>
            <div class="ch-bar-flight" style="width:${fltPct.toFixed(2)}%"></div>
          </div>
          <div class="catalog-top hint mono">
            <span class="accent-emerald">Local: ${loc.toFixed(3)}</span>
            ${flt > 0 ? `<span class="accent-amber">HTLC: ${flt.toFixed(3)}</span>` : ''}
            <span>Remote: ${rem.toFixed(3)}</span>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderTopologySvg(nodes, channels) {
  const svg = $('topology-svg');
  const coords = {
    buyer: { x: 110, y: 150, color: '#22d3ee' },
    lsp: { x: 460, y: 75, color: '#10e5a0' },
    router: { x: 340, y: 225, color: '#38bdf8' },
    hub: { x: 600, y: 225, color: '#a78bfa' },
    merchant: { x: 810, y: 150, color: '#10e5a0' },
  };
  const posById = new Map();
  for (const n of nodes) {
    posById.set(n.node_id, coords[n.role] || { x: 460, y: 150, color: '#94a3b8' });
  }

  const edgesSvg = channels
    .map((c, idx) => {
      const p1 = posById.get(c.node1);
      const p2 = posById.get(c.node2);
      if (!p1 || !p2) return '';
      const hasFlight = BigInt(c.offered_tlc_balance || '0x0') > 0n;
      const offset = idx >= 5 ? (idx - 4) * 18 : 0;
      const mx = (p1.x + p2.x) / 2;
      const my = (p1.y + p2.y) / 2 - offset;
      const cap = (Number(BigInt(c.capacity)) / 1e8).toFixed(0);
      return `
        <path d="M ${p1.x} ${p1.y} Q ${mx} ${my} ${p2.x} ${p2.y}"
          fill="none"
          stroke="${hasFlight ? '#f59e0b' : '#28526e'}"
          stroke-width="${hasFlight ? 4 : 2.5}"
          ${hasFlight ? 'stroke-dasharray="7 5"' : ''} />
        <rect x="${mx - 42}" y="${my - 11}" width="84" height="20" rx="6" fill="#08121a" stroke="#1e3142" />
        <text x="${mx}" y="${my + 3}" text-anchor="middle" fill="${hasFlight ? '#fbbf24' : '#9cc0d6'}" font-size="10" font-family="monospace">${cap} CKB · ${(c.fee_rate_ppm / 10000).toFixed(2)}%</text>
      `;
    })
    .join('');

  const nodesSvg = nodes
    .map((n) => {
      const p = posById.get(n.node_id);
      return `
        <g>
          <circle cx="${p.x}" cy="${p.y}" r="28" fill="#0d1c28" stroke="${p.color}" stroke-width="2.5" />
          <text x="${p.x}" y="${p.y + 4}" text-anchor="middle" fill="#e6f1f8" font-size="11" font-weight="700">${esc((n.role || 'node').toUpperCase())}</text>
          <text x="${p.x}" y="${p.y + 44}" text-anchor="middle" fill="#b7d0e1" font-size="11" font-weight="600">${esc(n.node_name)}</text>
          <text x="${p.x}" y="${p.y + 58}" text-anchor="middle" fill="#6f8da3" font-size="10" font-family="monospace">${esc(n.region || '')}</text>
        </g>
      `;
    })
    .join('');

  svg.innerHTML = edgesSvg + nodesSvg;
}

$('btn-open-channel').addEventListener('click', async () => {
  const peerId = $('open-ch-peer').value;
  const fundingCkb = Number($('open-ch-amount').value);
  const res = await fetch('/api/fiber/open-channel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ peerId, fundingCkb }),
  });
  const data = await res.json();
  if (!res.ok) {
    alert(data.reason || 'Failed to open channel');
    return;
  }
  await fetchFiberState();
});

// Pay-Per-Second SSE Stream
function stopStream(reason = 'Stopped by kill-switch.') {
  if (state.streamSource) {
    state.streamSource.close();
    state.streamSource = null;
  }
  $('btn-stream-start').disabled = false;
  $('btn-stream-stop').disabled = true;
  $('stream-status-text').textContent = reason;
}

$('btn-stream-start').addEventListener('click', () => {
  stopStream();
  const tickCkb = $('stream-tick-ckb').value;
  const budgetCkb = $('stream-budget-ckb').value;
  const intervalMs = $('stream-interval-ms').value;
  $('stream-log').innerHTML = '';
  $('stream-spent').textContent = '0.0000 CKB';
  $('stream-cap').textContent = `${Number(budgetCkb).toFixed(4)} CKB`;
  $('stream-bar').style.width = '0%';
  state.streamTicks = 0;
  $('stream-tick-count').textContent = '0 ticks';

  const es = new EventSource(
    `/api/stream/meter?tickCkb=${encodeURIComponent(tickCkb)}&budgetCkb=${encodeURIComponent(budgetCkb)}&intervalMs=${encodeURIComponent(intervalMs)}`
  );
  state.streamSource = es;
  $('btn-stream-start').disabled = true;
  $('btn-stream-stop').disabled = false;
  $('stream-status-text').textContent = 'Streaming & settling Fiber micro-invoices…';

  es.addEventListener('tick', (ev) => {
    const d = JSON.parse(ev.data);
    state.streamTicks = d.tick;
    $('stream-tick-count').textContent = `${d.tick} / ${d.maxTicks} ticks`;
    $('stream-spent').textContent = `${d.totalSpentCkb.toFixed(4)} CKB`;
    const pct = Math.min(100, (d.totalSpentCkb / d.budgetCkb) * 100);
    $('stream-bar').style.width = `${pct.toFixed(1)}%`;

    const div = document.createElement('div');
    div.className = 'stream-entry';
    div.innerHTML = `<strong>Tick #${d.tick}</strong> · -${d.chargedCkb} CKB (fee ${d.feeShannons} sh) · CKB Tip #${d.liveCkbTip ?? '—'} · preimage ${shortHex(d.paymentPreimage, 6)}`;
    $('stream-log').prepend(div);
    fetchFiberState();
  });

  es.addEventListener('budget_reached', (ev) => {
    const d = JSON.parse(ev.data);
    stopStream(`Completed ${d.ticksCompleted} ticks · Spent ${d.totalSpentCkb.toFixed(4)} CKB (Budget cap enforced).`);
    fetchFiberState();
  });

  es.addEventListener('stream_error', (ev) => {
    const d = JSON.parse(ev.data);
    stopStream(`Stream error: ${d.reason}`);
  });

  es.onerror = () => {
    if (state.streamSource) stopStream('Stream closed.');
  };
});

$('btn-stream-stop').addEventListener('click', () => stopStream('Terminated instantly via Kill-Switch.'));

// Live CKB Address Inspector
async function inspectAddress() {
  const addr = $('ckb-addr-input').value.trim();
  const box = $('inspect-result');
  box.innerHTML = '<div class="empty">Querying live Nervos CKB JSON-RPC…</div>';
  const res = await fetch(`/api/ckb/inspect?address=${encodeURIComponent(addr)}`);
  const d = await res.json();
  if (!res.ok) {
    box.innerHTML = `<pre class="accent-rose">${esc(JSON.stringify(d, null, 2))}</pre>`;
    return;
  }
  const r = d.fiberReadiness;
  box.innerHTML = `
    <div class="wallet-cards" style="grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));">
      <div class="stat-card">
        <span class="stat-label">Live On-Chain Balance</span>
        <strong class="stat-value accent-emerald">${d.balanceCkb.toLocaleString(undefined, { maximumFractionDigits: 2 })} CKB</strong>
        <span class="stat-sub">≈ $${d.balanceUsd.toFixed(2)} USD (${d.network})</span>
      </div>
      <div class="stat-card">
        <span class="stat-label">Fiber Channel Status</span>
        <strong class="stat-value ${r.readyForChannel ? 'accent-emerald' : 'accent-rose'}">${r.readyForChannel ? 'READY ✓' : 'NEEDS CKB'}</strong>
        <span class="stat-sub">Min required: ${r.minRequiredCkb} CKB</span>
      </div>
      <div class="stat-card">
        <span class="stat-label">Max Channel Capacity</span>
        <strong class="stat-value">${r.maxChannelCapacityCkb.toLocaleString(undefined, { maximumFractionDigits: 2 })} CKB</strong>
        <span class="stat-sub">After 61 CKB change reserve</span>
      </div>
      <div class="stat-card">
        <span class="stat-label">0.25-CKB Micro-Calls</span>
        <strong class="stat-value">${r.estimatedMicroCallsAt025Ckb.toLocaleString()}</strong>
        <span class="stat-sub">Block #${d.blockNumber?.toLocaleString() ?? '—'} (${d.latencyMs}ms)</span>
      </div>
    </div>
    <pre class="mt-12">${esc(JSON.stringify({ address: d.address, format: d.format, lockName: d.lockName, lockScript: d.lockScript, rpcUrl: d.rpcUrl }, null, 2))}</pre>
  `;
}

$('btn-inspect-addr').addEventListener('click', inspectAddress);

// Merchant Studio
$('merchant-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  let responseTemplate;
  try {
    responseTemplate = JSON.parse($('m-payload').value);
  } catch {
    alert('Sample JSON payload must be valid JSON.');
    return;
  }
  const res = await fetch('/api/catalog', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: $('m-name').value,
      provider: $('m-provider').value,
      priceCkb: Number($('m-price').value),
      description: $('m-desc').value,
      holdEscrow: $('m-hold').checked,
      responseTemplate,
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    alert(data.reason || 'Registration failed');
    return;
  }
  const ep = data.endpoint;
  const snippet = $('merchant-snippet');
  snippet.style.display = 'block';
  snippet.textContent = `# Published! Test your new Fiber L402 endpoint right now:\ncurl -i ${window.location.origin}${ep.path}\n# -> HTTP/1.1 402 Payment Required\n# -> WWW-Authenticate: L402 macaroon="...", invoice="fibt..."`;
  state.selectedId = ep.id;
  await fetchCatalog();
});

// Unit Economics Calculator
async function calcEconomics() {
  const callPriceUsd = $('eco-price').value;
  const monthlyCalls = $('eco-calls').value;
  const res = await fetch(`/api/economics?callPriceUsd=${encodeURIComponent(callPriceUsd)}&monthlyCalls=${encodeURIComponent(monthlyCalls)}`);
  const d = await res.json();
  const { fiber, ckbL1, stripe } = d.rails;
  $('eco-results').innerHTML = `
    <div class="stat-card" style="margin-bottom:12px;border-color:rgba(16,229,160,0.4);">
      <span class="stat-label">Monthly Merchant Savings (Fiber vs Stripe)</span>
      <strong class="stat-value accent-emerald">$${d.fiberSavingsVsStripeUsd.toLocaleString()} saved / mo (${d.feeReductionMultiple.toLocaleString()}× cheaper)</strong>
      <span class="stat-sub">Gross revenue: $${d.inputs.grossRevenueUsd.toLocaleString()} (${d.inputs.monthlyCalls.toLocaleString()} calls × $${d.inputs.callPriceUsd})</span>
    </div>
    <div class="eco-grid">
      <div class="eco-card winner">
        <strong>⚡ ${fiber.name}</strong>
        <p class="mono accent-emerald">Fees: $${fiber.totalFeesUsd} (${fiber.feePct}%)</p>
        <p class="mono">Net: $${fiber.netMerchantUsd.toLocaleString()}</p>
        <p class="hint">Finality: ${fiber.finalityMs}</p>
      </div>
      <div class="eco-card">
        <strong>⛓ ${ckbL1.name}</strong>
        <p class="mono">Fees: $${ckbL1.totalFeesUsd} (${ckbL1.feePct}%)</p>
        <p class="mono">Net: $${ckbL1.netMerchantUsd.toLocaleString()}</p>
        <p class="hint">Finality: ${ckbL1.finalityMs}</p>
      </div>
      <div class="eco-card ${stripe.viable ? '' : 'loss'}">
        <strong>💳 ${stripe.name}</strong>
        <p class="mono accent-rose">Fees: $${stripe.totalFeesUsd.toLocaleString()} (${stripe.feePct}%)</p>
        <p class="mono ${stripe.viable ? '' : 'accent-rose'}">Net: $${stripe.netMerchantUsd.toLocaleString()}</p>
        <p class="hint">${stripe.viable ? stripe.finalityMs : 'Economically unviable!'}</p>
      </div>
    </div>
  `;
}

$('btn-calc-eco').addEventListener('click', calcEconomics);

// Initial boot
Promise.all([fetchHealth(), fetchTelemetry(), fetchCatalog(), fetchFiberState(), calcEconomics()]).catch((err) => {
  console.error('Boot error:', err);
});
