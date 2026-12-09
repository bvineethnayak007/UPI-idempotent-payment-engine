// Baseline experiment: how many customers get charged twice with the naive checkout?
//
// Usage:  node scripts/baseline.js [numOrders]      (default 100)
// Needs the mock PSP and the naive server running, and the database initialised.
import { mkdir, writeFile } from 'node:fs/promises';
import { config } from '../src/config.js';

const N = Number(process.argv[2] ?? 100);
const APP = `http://localhost:${config.appPort}`;
const PSP = config.pspUrl;
const MAX_TAPS = 3; // the customer gives up after three taps on "Pay"

const post = async (url, body) => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await post(`${PSP}/admin/reset?seed=${config.pspSeed}`);

let taps = 0;
let sawPending = 0;
for (let i = 0; i < N; i++) {
  const { body: order } = await post(`${APP}/orders`, { amount_paise: 15000 + (i % 10) * 500 });

  // The naive customer behaviour: if it says pending or failed, tap "Pay" again.
  for (let attempt = 0; attempt < MAX_TAPS; attempt++) {
    taps += 1;
    const { body } = await post(`${APP}/orders/${order.order_id}/pay-naive`);
    if (body.status === 'SUCCESS') break;
    if (body.status === 'PENDING') sawPending += 1;
  }
}

// Let any slow processor replies finish before reading the ground truth.
await sleep(config.pspSlowMs + 500);

const ledger = await (await fetch(`${PSP}/ledger/summary`)).json();
const summary = {
  config: {
    orders: N,
    seed: config.pspSeed,
    drop_response_rate: config.pspDropResponseRate,
    fail_rate: config.pspFailRate,
    client_timeout_ms: config.clientTimeoutMs,
  },
  customer_taps: taps,
  pending_screens_shown: sawPending,
  orders_charged: ledger.orders_charged,
  orders_charged_more_than_once: ledger.orders_charged_more_than_once,
  extra_charges: ledger.extra_charges,
  double_charge_rate_percent: Number(((ledger.orders_charged_more_than_once / N) * 100).toFixed(1)),
};

console.log(JSON.stringify(summary, null, 2));
await mkdir(new URL('../results/', import.meta.url), { recursive: true });
await writeFile(new URL('../results/baseline.json', import.meta.url), JSON.stringify(summary, null, 2));
console.log('\nSaved results/baseline.json  <- this is the number your design must drive to zero.');
