// Edge-case tests for a checkout server file. Self-contained: starts its own fake processor
// and starts the server under test as a child process on a test port.
//
// Usage:  DATABASE_URL=... node scripts/edge-cases.js src/safeServer.js
// Needs: the database running with sql/001, 002 and 003 applied.
import http from 'node:http';
import { spawn } from 'node:child_process';

const serverFile = process.argv[2];
if (!serverFile) {
  console.error('Usage: node scripts/edge-cases.js <path to server file>');
  process.exit(2);
}

const APP_PORT = 3300;
const PSP_PORT = 4300;
const APP = `http://localhost:${APP_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- fake processor with switchable behaviour ----------
let mode = 'drop'; // 'drop' = charges, reply arrives after 3 s | 'err503' = always answers 503
const ledger = new Map(); // payment_id -> record
const psp = http.createServer(async (req, res) => {
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (req.method === 'POST' && req.url === '/pay') {
    if (mode === 'err503') return send(503, { error: 'processor unavailable' });
    const b = JSON.parse(raw);
    if (ledger.has(b.payment_id)) return send(200, { ...ledger.get(b.payment_id), duplicate_request: true });
    const rec = { payment_id: b.payment_id, order_id: b.order_id, amount_paise: b.amount_paise, status: 'SUCCESS' };
    ledger.set(b.payment_id, rec);
    await sleep(3000);
    return send(200, rec);
  }
  if (req.method === 'GET' && req.url.startsWith('/pay/')) {
    const rec = ledger.get(req.url.split('/')[2]);
    return rec ? send(200, rec) : send(404, { error: 'unknown payment_id' });
  }
  send(404, { error: 'not found' });
});
await new Promise((r) => psp.listen(PSP_PORT, r));

// ---------- start the server under test ----------
const child = spawn('node', [serverFile], {
  env: { ...process.env, PORT: String(APP_PORT), PSP_URL: `http://localhost:${PSP_PORT}`, CLIENT_TIMEOUT_MS: '1000' },
  stdio: ['ignore', 'ignore', 'ignore'],
});
let childExited = false;
child.on('exit', () => { childExited = true; });

const call = async (method, path, body) => {
  try {
    const r = await fetch(`${APP}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000),
    });
    let json = null;
    try { json = await r.json(); } catch { /* not JSON */ }
    return { status: r.status, body: json };
  } catch (e) {
    return { status: 0, body: null, error: String(e.cause?.code ?? e.message) };
  }
};

for (let i = 0; i < 50; i++) {
  const r = await call('GET', '/api/ledger');
  if (r.status !== 0) break;
  await sleep(100);
}

const results = [];
const record = (name, pass, detail) => {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}\n      ${detail}`);
};

// ---------- T1: a late timeout must not overwrite a newer SUCCESS ----------
{
  mode = 'drop';
  const order = (await call('POST', '/orders', { amount_paise: 20000 })).body;
  const tapA = call('POST', `/orders/${order.order_id}/pay`); // times out after 1 s
  await sleep(500);
  const tapB = await call('POST', `/orders/${order.order_id}/pay`); // sees the same payment, gets SUCCESS fast
  await tapA;
  await sleep(300);
  const o = (await call('GET', `/orders/${order.order_id}`)).body;
  const payStatuses = o.payments.map((p) => p.status);
  const consistent = o.status !== 'PAID' || payStatuses.includes('SUCCESS');
  record('T1 late timeout must not overwrite SUCCESS',
    consistent && payStatuses.length === 1,
    `tapB=${tapB.body?.status}; order=${o.status}; payments=[${payStatuses}]`);

  // T1b: a paid order must be refundable
  const payId = o.payments[0]?.payment_id;
  const refund = await call('POST', `/payments/${payId}/refund`, { reason: 'test' });
  record('T1b a paid order can be refunded', refund.status === 201 || refund.status === 200,
    `refund HTTP ${refund.status} ${refund.body?.error ?? ''}`);
}

// ---------- T2: a 5xx from the processor must not mark the payment FAILED ----------
{
  mode = 'err503';
  const order = (await call('POST', '/orders', { amount_paise: 20000 })).body;
  const t1 = await call('POST', `/orders/${order.order_id}/pay`);
  const t2 = await call('POST', `/orders/${order.order_id}/pay`);
  const o = (await call('GET', `/orders/${order.order_id}`)).body;
  const payStatuses = o.payments.map((p) => p.status);
  record('T2 processor 503 must not create a second payment attempt',
    payStatuses.length === 1 && !payStatuses.includes('FAILED'),
    `taps -> ${t1.status}, ${t2.status}; payments=[${payStatuses}]`);
}

// ---------- T3: timeout, then reconcile, then repeated refunds ----------
{
  mode = 'drop';
  const order = (await call('POST', '/orders', { amount_paise: 30000 })).body;
  const first = await call('POST', `/orders/${order.order_id}/pay`); // times out -> pending
  const second = await call('POST', `/orders/${order.order_id}/pay`); // must reconcile, not charge again
  const payId = second.body?.payment_id;
  const refunds = await Promise.all(Array.from({ length: 5 }, () => call('POST', `/payments/${payId}/refund`, { reason: 'test' })));
  const o = (await call('GET', `/orders/${order.order_id}`)).body;
  const chargesAtPsp = [...ledger.values()].filter((p) => p.order_id === order.order_id).length;
  record('T3 timeout, reconcile, then 5 parallel refunds',
    first.body?.status === 'PENDING' && second.body?.status === 'SUCCESS' && chargesAtPsp === 1 &&
      o.refunds?.length === 1 && refunds.every((r) => r.status === 200 || r.status === 201),
    `tap1=${first.body?.status}; tap2=${second.body?.status}; charges at processor=${chargesAtPsp}; refund rows=${o.refunds?.length}; refund HTTP=[${refunds.map((r) => r.status)}]`);
}

// ---------- T4: bad input must not crash the server ----------
{
  const bad = await call('GET', '/orders/not-a-uuid');
  await sleep(300);
  const alive = await call('GET', '/api/ledger');
  record('T4 invalid order id does not crash the server',
    !childExited && bad.status >= 400 && bad.status < 500 && alive.status !== 0,
    `GET /orders/not-a-uuid -> ${bad.status || bad.error}; server alive=${!childExited}`);
}

child.kill();
psp.close();
const failed = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);