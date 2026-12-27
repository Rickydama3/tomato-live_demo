ALTER TABLE orders ADD COLUMN refunded boolean NOT NULL DEFAULT false;
ALTER TABLE payment_sessions ADD COLUMN stripe_payment_intent_id text;

CREATE INDEX payment_sessions_payment_intent_idx
  ON payment_sessions(stripe_payment_intent_id)
  WHERE stripe_payment_intent_id IS NOT NULL;

CREATE TABLE refunds (
  id text PRIMARY KEY,
  order_id text NOT NULL REFERENCES orders(id),
  stripe_refund_id text UNIQUE,
  stripe_payment_intent_id text NOT NULL,
  idempotency_key text NOT NULL,
  amount_total bigint NOT NULL CHECK (amount_total >= 0),
  currency text NOT NULL CHECK (currency ~ '^[a-z]{3}$'),
  status text NOT NULL CHECK (status IN ('CREATING', 'PENDING', 'SUCCEEDED', 'FAILED')),
  failure_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, idempotency_key)
);

CREATE UNIQUE INDEX refunds_one_active_per_order
  ON refunds(order_id)
  WHERE status IN ('CREATING', 'PENDING', 'SUCCEEDED');

CREATE TABLE payment_disputes (
  stripe_dispute_id text PRIMARY KEY,
  order_id text NOT NULL REFERENCES orders(id),
  stripe_payment_intent_id text NOT NULL,
  amount_total bigint NOT NULL CHECK (amount_total >= 0),
  currency text NOT NULL CHECK (currency ~ '^[a-z]{3}$'),
  status text NOT NULL,
  reason text,
  evidence_due_by timestamptz,
  reviewed_at timestamptz,
  reviewed_by text REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX payment_disputes_review_queue_idx
  ON payment_disputes(reviewed_at, updated_at DESC);
