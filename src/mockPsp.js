// A fake UPI processor (PSP) that misbehaves on purpose.
//
// The failure that matters for this project: the payment SUCCEEDS inside the processor,
// but the reply reaches the stall app too late (or never). The app cannot tell whether
// the customer was charged. That is the "timeout" case.
//
// Like real processors, it treats payment_id as the merchant's reference: sending the same
// payment_id again returns the existing payment instead of charging again.
import express from 'express';
import { config } from './config.js';
import { makeRng } from './rng.js';

const app = express();
app.use(express.json());

let rng = makeRng(config.pspSeed);
const payments = new Map(); // payment_id -> { payment_id, order_id, amount_paise, status, created_at }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.post('/pay', async (req, res) => {
  const { payment_id, order_id, amount_paise } = req.body ?? {};
  if (!payment_id || !order_id || !Number.isInteger(amount_paise)) {
    return res.status(400).json({ error: 'payment_id, order_id and integer amount_paise are required' });
  }

  // Same payment_id again: return what we already have. No second charge.
  if (payments.has(payment_id)) {
    return res.json({ ...payments.get(payment_id), duplicate_request: true });
  }

  const roll = rng();
  const record = { payment_id, order_id, amount_paise, status: 'PENDING', created_at: Date.now() };
  payments.set(payment_id, record);

  if (roll < config.pspFailRate) {
    record.status = 'FAILED'; // clean decline, customer not charged
    await sleep(50 + rng() * 150);
    return res.json(record);
  }

  record.status = 'SUCCESS'; // customer IS charged from this moment

  if (roll < config.pspFailRate + config.pspDropResponseRate) {
    await sleep(config.pspSlowMs); // reply arrives after the stall app gave up
    return res.json(record);
  }

  await sleep(50 + rng() * 150);
  return res.json(record);
});

// "Where is my payment?" The building block for polling the SAME payment instead of paying again.
app.get('/pay/:payment_id', (req, res) => {
  const p = payments.get(req.params.payment_id);
  if (!p) return res.status(404).json({ error: 'unknown payment_id' });
  return res.json(p);
});

// Ground truth for tests: how many successful charges did each order really get?
app.get('/ledger/summary', (_req, res) => {
  const perOrder = new Map();
  let totalSuccess = 0;
  for (const p of payments.values()) {
    if (p.status === 'SUCCESS') {
      totalSuccess += 1;
      perOrder.set(p.order_id, (perOrder.get(p.order_id) ?? 0) + 1);
    }
  }
  const multiples = [...perOrder.entries()].filter(([, n]) => n > 1).map(([order_id, n]) => ({ order_id, successes: n }));
  res.json({
    total_payments: payments.size,
    total_success: totalSuccess,
    orders_charged: perOrder.size,
    orders_charged_more_than_once: multiples.length,
    extra_charges: multiples.reduce((s, m) => s + (m.successes - 1), 0),
    multiples,
  });
});

app.post('/admin/reset', (req, res) => {
  const seed = Number(req.query.seed ?? config.pspSeed);
  rng = makeRng(seed);
  payments.clear();
  res.json({ ok: true, seed });
});

app.listen(config.pspPort, () => {
  console.log(`Mock PSP listening on :${config.pspPort} (drop-response ${config.pspDropResponseRate}, fail ${config.pspFailRate})`);
});
