CREATE TABLE IF NOT EXISTS refunds (
  refund_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL UNIQUE REFERENCES payments(payment_id),
  amount_paise integer NOT NULL CHECK (amount_paise > 0),
  reason text NOT NULL DEFAULT 'Customer requested refund',
  status text NOT NULL DEFAULT 'SUCCESS',
  created_at timestamptz NOT NULL DEFAULT now()
);
