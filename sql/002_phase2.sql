-- Prevent more than one non-failed payment per order
CREATE UNIQUE INDEX IF NOT EXISTS uniq_active_payment_per_order
ON payments (order_id)
WHERE status IN ('INITIATED', 'UNKNOWN', 'SUCCESS');
