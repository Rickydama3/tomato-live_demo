CREATE TABLE payment_sessions (
  id text PRIMARY KEY,
  order_id text NOT NULL REFERENCES orders(id),
  stripe_session_id text UNIQUE,
  idempotency_key text NOT NULL UNIQUE,
  checkout_url text,
  currency text NOT NULL CHECK (currency ~ '^[a-z]{3}$'),
  amount_total bigint NOT NULL CHECK (amount_total >= 0),
  status text NOT NULL CHECK (status IN ('CREATING', 'OPEN', 'COMPLETE', 'EXPIRED', 'FAILED')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX payment_sessions_one_active_per_order
  ON payment_sessions(order_id)
  WHERE status IN ('CREATING', 'OPEN');
CREATE INDEX payment_sessions_order_history_idx ON payment_sessions(order_id, created_at DESC);
