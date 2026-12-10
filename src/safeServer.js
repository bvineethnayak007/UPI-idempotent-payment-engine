import express from 'express';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { pool, query } from './db.js';

const app = express();
app.use(express.json());
app.use(express.static(new URL('../public', import.meta.url).pathname));

// ---------- helpers ----------

// Express 4 does not catch errors thrown inside async handlers. Without this wrapper a database
// error (or a malformed id) becomes an unhandled promise rejection and Node exits.
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
app.param('orderId', (_req, res, next, id) => (UUID_RE.test(id) ? next() : res.status(400).json({ error: 'invalid order id' })));
app.param('paymentId', (_req, res, next, id) => (UUID_RE.test(id) ? next() : res.status(400).json({ error: 'invalid payment id' })));

// Payment status changes are GUARDED: each one only applies if the row is still in an expected
// state. A slow request finishing late can no longer overwrite a newer result.
//   INITIATED -> UNKNOWN | SUCCESS | FAILED      UNKNOWN -> SUCCESS | FAILED
async function markSuccess(paymentId, orderId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("UPDATE payments SET status = 'SUCCESS' WHERE payment_id = $1 AND status IN ('INITIATED', 'UNKNOWN')", [paymentId]);
    await client.query("UPDATE orders SET status = 'PAID' WHERE order_id = $1 AND status = 'CREATED'", [orderId]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
const markFailed = (paymentId) =>
  query("UPDATE payments SET status = 'FAILED' WHERE payment_id = $1 AND status IN ('INITIATED', 'UNKNOWN')", [paymentId]);
const markUnknown = (paymentId) =>
  query("UPDATE payments SET status = 'UNKNOWN' WHERE payment_id = $1 AND status = 'INITIATED'", [paymentId]);

// Only an explicit, well-formed answer from the processor counts as SUCCESS or FAILED.
// Anything else (5xx, bad JSON, wrong shape, timeout) means "we do not know".
function classify(response, body) {
  if (response?.ok && body?.status === 'SUCCESS') return 'SUCCESS';
  if (response?.ok && body?.status === 'FAILED') return 'FAILED';
  return 'UNKNOWN';
}

// ---------- routes ----------

app.get('/api/ledger', async (_req, res) => {
  try {
    const r = await fetch(`${config.pspUrl}/ledger/summary`);
    res.json(await r.json());
  } catch {
    res.status(502).json({ error: 'PSP unreachable' });
  }
});

app.post('/orders', wrap(async (req, res) => {
  const amount = Number(req.body?.amount_paise);
  if (!Number.isInteger(amount) || amount <= 0) {
    return res.status(400).json({ error: 'amount_paise must be a positive integer' });
  }
  const { rows } = await query(
    'INSERT INTO orders (amount_paise) VALUES ($1) RETURNING order_id, amount_paise, status, created_at',
    [amount]
  );
  res.status(201).json(rows[0]);
}));

async function handleSafePay(req, res) {
  const { orderId } = req.params;
  const client = await pool.connect();
  let order;
  let paymentId;
  let existingStatus = null;

  // Step 1 (short transaction): lock the order row and decide WHICH payment_id this tap uses.
  // The lock is released at COMMIT, before the slow call to the processor, so no database
  // connection is held while we wait on the network.
  try {
    await client.query('BEGIN');
    const orderRes = await client.query('SELECT * FROM orders WHERE order_id = $1 FOR UPDATE', [orderId]);
    order = orderRes.rows[0];
    if (!order) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'order not found' });
    }
    if (order.status === 'PAID' || order.status === 'REFUNDED') {
      const paidRes = await client.query(
        "SELECT payment_id FROM payments WHERE order_id = $1 AND status = 'SUCCESS' LIMIT 1",
        [orderId]
      );
      await client.query('COMMIT');
      return res.json({
        status: 'SUCCESS',
        order_status: order.status,
        payment_id: paidRes.rows[0]?.payment_id,
        amount_paise: order.amount_paise,
        deduplicated: true,
      });
    }

    const activeRes = await client.query(
      "SELECT payment_id, status FROM payments WHERE order_id = $1 AND status IN ('INITIATED', 'UNKNOWN', 'SUCCESS') LIMIT 1",
      [orderId]
    );

    if (activeRes.rows[0]) {
      paymentId = activeRes.rows[0].payment_id;
      existingStatus = activeRes.rows[0].status;
    } else {
      paymentId = randomUUID();
      await client.query("INSERT INTO payments (payment_id, order_id, status) VALUES ($1, $2, 'INITIATED')", [paymentId, orderId]);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  // Step 2: talk to the processor. Always with the SAME payment_id, so it can never charge twice.
  const okReply = (extra = {}) => ({ status: 'SUCCESS', payment_id: paymentId, amount_paise: order.amount_paise, ...extra });

  // The payment already succeeded but the order was not marked paid (for example after a crash).
  if (existingStatus === 'SUCCESS') {
    await markSuccess(paymentId, orderId);
    return res.json(okReply({ recovered: true }));
  }

  // Timed-out earlier: ask the processor what really happened before sending anything.
  if (existingStatus === 'UNKNOWN') {
    try {
      const check = await fetch(`${config.pspUrl}/pay/${paymentId}`, { signal: AbortSignal.timeout(config.clientTimeoutMs) });
      const checkBody = check.ok ? await check.json().catch(() => null) : null;
      const kind = classify(check, checkBody);
      if (kind === 'SUCCESS') {
        await markSuccess(paymentId, orderId);
        return res.json(okReply());
      }
      if (kind === 'FAILED') {
        await markFailed(paymentId);
        return res.status(402).json({ status: 'FAILED', payment_id: paymentId });
      }
    } catch {
      // processor unreachable: fall through to the idempotent POST below
    }
  }

  let kind = 'UNKNOWN';
  let body = null;
  try {
    const r = await fetch(`${config.pspUrl}/pay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payment_id: paymentId, order_id: orderId, amount_paise: order.amount_paise }),
      signal: AbortSignal.timeout(config.clientTimeoutMs),
    });
    body = await r.json().catch(() => null);
    kind = classify(r, body);
  } catch {
    kind = 'UNKNOWN'; // timeout or network error
  }

  if (kind === 'SUCCESS') {
    await markSuccess(paymentId, orderId);
    return res.json(okReply());
  }
  if (kind === 'FAILED') {
    await markFailed(paymentId);
    return res.status(402).json({ status: 'FAILED', payment_id: paymentId, reason: body?.reason });
  }
  await markUnknown(paymentId);
  return res.status(202).json({
    status: 'PENDING',
    payment_id: paymentId,
    message: 'Payment processing. Safe to retry without double-charging.',
  });
}

app.post('/orders/:orderId/pay', wrap(handleSafePay));
// Kept so scripts and the UI that still call the old path keep working. Same safe handler.
app.post('/orders/:orderId/pay-naive', wrap(handleSafePay));

// Refund is recorded locally. A production version would also call the processor's refund API
// with its own idempotency key (and support partial refunds).
app.post('/payments/:paymentId/refund', wrap(async (req, res) => {
  const { paymentId } = req.params;
  const reason = req.body?.reason || 'Customer requested refund';
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const payRes = await client.query(
      `SELECT p.payment_id, p.order_id, p.status, o.amount_paise
       FROM payments p JOIN orders o ON p.order_id = o.order_id
       WHERE p.payment_id = $1 FOR UPDATE`,
      [paymentId]
    );
    const payment = payRes.rows[0];
    if (!payment) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'payment not found' });
    }
    if (payment.status !== 'SUCCESS') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Only SUCCESS payments can be refunded' });
    }

    const existingRefund = await client.query('SELECT * FROM refunds WHERE payment_id = $1', [paymentId]);
    if (existingRefund.rows[0]) {
      await client.query('COMMIT');
      return res.json({ ...existingRefund.rows[0], deduplicated: true });
    }

    const refundRes = await client.query(
      `INSERT INTO refunds (payment_id, amount_paise, reason, status)
       VALUES ($1, $2, $3, 'SUCCESS') RETURNING *`,
      [paymentId, payment.amount_paise, reason]
    );
    await client.query("UPDATE orders SET status = 'REFUNDED' WHERE order_id = $1", [payment.order_id]);
    await client.query('COMMIT');
    res.status(201).json(refundRes.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}));

app.get('/orders/:orderId', wrap(async (req, res) => {
  const order = (await query('SELECT * FROM orders WHERE order_id = $1', [req.params.orderId])).rows[0];
  if (!order) return res.status(404).json({ error: 'order not found' });
  const payments = (
    await query('SELECT payment_id, status, created_at FROM payments WHERE order_id = $1 ORDER BY created_at', [req.params.orderId])
  ).rows;
  const refunds = (
    await query(
      `SELECT r.refund_id, r.payment_id, r.amount_paise, r.reason, r.status, r.created_at
       FROM refunds r JOIN payments p ON r.payment_id = p.payment_id
       WHERE p.order_id = $1 ORDER BY r.created_at`,
      [req.params.orderId]
    )
  ).rows;
  res.json({ ...order, payments, refunds });
}));

// Last resort: log the real error, send a generic message (never leak database text to clients).
app.use((err, _req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status && err.status < 500 ? err.status : 500;
  if (status === 500) console.error('Unhandled error:', err);
  res.status(status).json({ error: status === 500 ? 'internal error' : err.message });
});

app.listen(config.appPort, () => console.log(`Safe idempotent checkout listening on :${config.appPort}`));

process.on('SIGINT', async () => {
  await pool.end();
  process.exit(0);
});