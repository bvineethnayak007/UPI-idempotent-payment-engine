import express from 'express';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { pool, query } from './db.js';

const app = express();
app.use(express.json());
app.use(express.static(new URL('../public', import.meta.url).pathname));

app.get('/api/ledger', async (_req, res) => {
  try {
    const r = await fetch(`${config.pspUrl}/ledger/summary`);
    res.json(await r.json());
  } catch {
    res.status(502).json({ error: 'PSP unreachable' });
  }
});

app.post('/orders', async (req, res) => {
  const amount = Number(req.body?.amount_paise);
  if (!Number.isInteger(amount) || amount <= 0) {
    return res.status(400).json({ error: 'amount_paise must be a positive integer' });
  }
  const { rows } = await query(
    'INSERT INTO orders (amount_paise) VALUES ($1) RETURNING order_id, amount_paise, status, created_at',
    [amount]
  );
  res.status(201).json(rows[0]);
});

async function handleSafePay(req, res) {
  const { orderId } = req.params;
  const client = await pool.connect();
  let order;
  let paymentId;
  let existingStatus = null;

  try {
    await client.query('BEGIN');
    const orderRes = await client.query(
      'SELECT * FROM orders WHERE order_id = $1 FOR UPDATE',
      [orderId]
    );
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
      await client.query(
        "INSERT INTO payments (payment_id, order_id, status) VALUES ($1, $2, 'INITIATED')",
        [paymentId, orderId]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('TX error:', err.message);
    return res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }

  try {
    if (existingStatus === 'UNKNOWN') {
      try {
        const check = await fetch(`${config.pspUrl}/pay/${paymentId}`, {
          signal: AbortSignal.timeout(config.clientTimeoutMs),
        });
        if (check.ok) {
          const checkBody = await check.json();
          if (checkBody.status === 'SUCCESS') {
            await query("UPDATE payments SET status = 'SUCCESS' WHERE payment_id = $1", [paymentId]);
            await query("UPDATE orders SET status = 'PAID' WHERE order_id = $1", [orderId]);
            return res.json({ status: 'SUCCESS', payment_id: paymentId, amount_paise: order.amount_paise });
          }
          if (checkBody.status === 'FAILED') {
            await query("UPDATE payments SET status = 'FAILED' WHERE payment_id = $1", [paymentId]);
            return res.status(402).json({ status: 'FAILED', payment_id: paymentId });
          }
        }
      } catch {
        // Fall through to idempotent POST /pay
      }
    }

    try {
      const r = await fetch(`${config.pspUrl}/pay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          payment_id: paymentId,
          order_id: orderId,
          amount_paise: order.amount_paise,
        }),
        signal: AbortSignal.timeout(config.clientTimeoutMs),
      });
      const body = await r.json();

      if (body.status === 'SUCCESS') {
        await query("UPDATE payments SET status = 'SUCCESS' WHERE payment_id = $1", [paymentId]);
        await query("UPDATE orders SET status = 'PAID' WHERE order_id = $1", [orderId]);
        return res.json({ status: 'SUCCESS', payment_id: paymentId, amount_paise: order.amount_paise });
      }

      await query("UPDATE payments SET status = 'FAILED' WHERE payment_id = $1", [paymentId]);
      return res.status(402).json({ status: 'FAILED', payment_id: paymentId, reason: body.reason });
    } catch {
      await query("UPDATE payments SET status = 'UNKNOWN' WHERE payment_id = $1", [paymentId]);
      return res.status(202).json({
        status: 'PENDING',
        payment_id: paymentId,
        message: 'Payment processing. Safe to retry without double-charging.',
      });
    }
  } catch (err) {
    console.error('Pay handler error:', err.message);
    return res.status(500).json({ error: err.message });
  }
}

app.post('/orders/:orderId/pay', handleSafePay);
app.post('/orders/:orderId/pay-naive', handleSafePay);

app.post('/payments/:paymentId/refund', async (req, res) => {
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

    const existingRefund = await client.query(
      'SELECT * FROM refunds WHERE payment_id = $1',
      [paymentId]
    );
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
    console.error('Refund error:', err.message);
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

app.get('/orders/:orderId', async (req, res) => {
  const order = (await query('SELECT * FROM orders WHERE order_id = $1', [req.params.orderId])).rows[0];
  if (!order) return res.status(404).json({ error: 'order not found' });
  const payments = (
    await query('SELECT payment_id, status, created_at FROM payments WHERE order_id = $1 ORDER BY created_at', [
      req.params.orderId,
    ])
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
});

app.listen(config.appPort, () => console.log(`Safe idempotent checkout listening on :${config.appPort}`));

process.on('SIGINT', async () => {
  await pool.end();
  process.exit(0);
});
