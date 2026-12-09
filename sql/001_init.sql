-- Phase 1 schema: deliberately simple. Phase 2 adds the idempotency key and constraints.

CREATE TABLE IF NOT EXISTS orders (
  order_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  amount_paise integer NOT NULL CHECK (amount_paise > 0),
  status       text NOT NULL DEFAULT 'CREATED',
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS payments (
  payment_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   uuid NOT NULL REFERENCES orders(order_id),
  status     text NOT NULL DEFAULT 'INITIATED',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS payments_order_idx ON payments(order_id);
