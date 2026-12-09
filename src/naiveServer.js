// BASELINE: the naive stall checkout. This is the design we are going to fix.
//
// Every tap on "Pay" creates a brand-new payment with a brand-new payment_id.
// If the processor does not answer in time, the app says "pending" and lets the customer
// pay again. If the first attempt actually succeeded, the customer is now charged twice.
import express from 'express';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { pool, query } from './db.js';

const app = express();
app.use(express.json());

app.post('/orders', async (req, res) => {
  const amount = req.body?.amount_paise;
  if (!Number.isInteger(amount) || amount <= 0) {
    return res.status(400).json({ error: 'amount_paise must be a positive integer' });
  }
  const { rows } = await query('INSERT INTO orders (amount_paise) VALUES ($1) RETURNING order_id, amount_paise, status', [amount]);
  res.status(201).json(rows[0]);
});

app.post('/orders/:orderId/pay-naive', async (req, res) => {
  const { orderId } = req.params;
  const order = (await query('SELECT order_id, amount_paise FROM orders WHERE order_id = $1', [orderId])).rows[0];
  if (!order) return res.status(404).json({ error: 'order not found' });

  const paymentId = randomUUID(); // NEW id on every attempt: this is the bug
  await query('INSERT INTO payments (payment_id, order_id, status) VALUES ($1, $2, $3)', [paymentId, orderId, 'INITIATED']);

  try {
    const r = await fetch(`${config.pspUrl}/pay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payment_id: paymentId, order_id: orderId, amount_paise: order.amount_paise }),
      signal: AbortSignal.timeout(config.clientTimeoutMs),
    });
    const body = await r.json();

    if (body.status === 'SUCCESS') {
      await query("UPDATE payments SET status = 'SUCCESS' WHERE payment_id = $1", [paymentId]);
      await query("UPDATE orders SET status = 'PAID' WHERE order_id = $1", [orderId]);
      return res.json({ status: 'SUCCESS', payment_id: paymentId });
    }
    await query("UPDATE payments SET status = 'FAILED' WHERE payment_id = $1", [paymentId]);
    return res.json({ status: 'FAILED', payment_id: paymentId });
  } catch {
    // Timeout or network error: we do NOT know what happened. The naive app just says "pending".
    await query("UPDATE payments SET status = 'UNKNOWN' WHERE payment_id = $1", [paymentId]);
    return res.status(202).json({ status: 'PENDING', payment_id: paymentId, message: 'Not sure if it went through. You can try again.' });
  }
});

app.get('/orders/:orderId', async (req, res) => {
  const order = (await query('SELECT * FROM orders WHERE order_id = $1', [req.params.orderId])).rows[0];
  if (!order) return res.status(404).json({ error: 'order not found' });
  const payments = (await query('SELECT payment_id, status, created_at FROM payments WHERE order_id = $1 ORDER BY created_at', [req.params.orderId])).rows;
  res.json({ ...order, payments });
});

app.listen(config.appPort, () => console.log(`Naive checkout listening on :${config.appPort}`));

process.on('SIGINT', async () => {
  await pool.end();
  process.exit(0);
});
