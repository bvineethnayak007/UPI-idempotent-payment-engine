// Parallel-tap stress test for the SAFE checkout server.
//
// For each round: create one order, fire N "Pay" requests at the same moment, then check the
// processor's own ledger. The test fails if any order was charged more than once.
//
// Usage:  node scripts/concurrency.js [taps=10] [rounds=20]
// Needs: npm run psp and npm run safe running.
// Assumes: POST /orders {amount_paise} returns { order_id }, and POST /orders/:id/pay
// returns JSON that may contain payment_id. Adjust the two fields below if yours differ.
import { mkdir, writeFile } from 'node:fs/promises';
import { config } from '../src/config.js';

const TAPS = Number(process.argv[2] ?? 10);
const ROUNDS = Number(process.argv[3] ?? 20);
const APP = `http://localhost:${config.appPort}`;
const PSP = config.pspUrl;

const post = async (url, body) => {
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try { json = await r.json(); } catch { /* non-JSON reply */ }
    return { status: r.status, body: json };
  } catch (e) {
    return { status: 0, body: null, error: String(e) };
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await post(`${PSP}/admin/reset?seed=${config.pspSeed}`);

let distinctIdCounts = [];
let failedRequests = 0;

for (let i = 0; i < ROUNDS; i++) {
  const created = await post(`${APP}/orders`, { amount_paise: 25000 });
  const orderId = created.body?.order_id;
  if (!orderId) {
    console.error('Could not create an order. Check the response shape:', created);
    process.exit(2);
  }

  const replies = await Promise.all(
    Array.from({ length: TAPS }, () => post(`${APP}/orders/${orderId}/pay`)),
  );
  failedRequests += replies.filter((r) => r.status === 0 || r.status >= 500).length;
  const ids = new Set(replies.map((r) => r.body?.payment_id).filter(Boolean));
  distinctIdCounts.push(ids.size);
}

// Let late processor replies settle, then read the ground truth.
await sleep(config.pspSlowMs + 500);
const ledger = await (await fetch(`${PSP}/ledger/summary`)).json();

const summary = {
  taps_per_order: TAPS,
  orders: ROUNDS,
  total_requests: TAPS * ROUNDS,
  server_errors_or_connection_failures: failedRequests,
  max_distinct_payment_ids_seen_for_one_order: Math.max(...distinctIdCounts),
  orders_charged_more_than_once: ledger.orders_charged_more_than_once,
  extra_charges: ledger.extra_charges,
};
console.log(JSON.stringify(summary, null, 2));
await mkdir(new URL('../results/', import.meta.url), { recursive: true });
await writeFile(new URL('../results/concurrency.json', import.meta.url), JSON.stringify(summary, null, 2));

if (ledger.orders_charged_more_than_once > 0) {
  console.error('\nFAIL: at least one order was charged more than once.');
  process.exit(1);
}
console.log('\nPASS: no order was charged more than once.');