CREATE TABLE users (
  id text PRIMARY KEY,
  role text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  online boolean NOT NULL DEFAULT false,
  capacity integer NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  active_orders integer NOT NULL DEFAULT 0 CHECK (active_orders >= 0),
  location jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (location IS NULL OR (
    jsonb_typeof(location->'lat') = 'number'
    AND jsonb_typeof(location->'lng') = 'number'
    AND (location->>'lat')::numeric BETWEEN -90 AND 90
    AND (location->>'lng')::numeric BETWEEN -180 AND 180
  ))
);

CREATE TABLE orders (
  id text PRIMARY KEY,
  customer_id text NOT NULL REFERENCES users(id),
  restaurant_id text NOT NULL REFERENCES users(id),
  rider_id text REFERENCES users(id),
  total numeric(14, 2) NOT NULL CHECK (total >= 0),
  pickup jsonb NOT NULL,
  dropoff jsonb,
  status text NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  paid boolean NOT NULL DEFAULT false,
  eta_minutes integer CHECK (eta_minutes IS NULL OR eta_minutes >= 0),
  active_offer_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE offers (
  id text PRIMARY KEY,
  order_id text NOT NULL REFERENCES orders(id),
  rider_id text NOT NULL REFERENCES users(id),
  state text NOT NULL CHECK (state IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX offers_one_pending_per_order ON offers(order_id) WHERE state = 'PENDING';
CREATE UNIQUE INDEX offers_one_pending_per_rider ON offers(rider_id) WHERE state = 'PENDING';
ALTER TABLE orders ADD CONSTRAINT orders_active_offer_fk FOREIGN KEY (active_offer_id) REFERENCES offers(id) DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX offers_pending_expiry_idx ON offers(expires_at) WHERE state = 'PENDING';
CREATE INDEX orders_customer_created_idx ON orders(customer_id, created_at DESC);
CREATE INDEX orders_rider_status_idx ON orders(rider_id, status);
CREATE INDEX riders_location_idx ON users(role, online) WHERE role = 'rider';

CREATE TABLE idempotency_keys (
  user_id text NOT NULL REFERENCES users(id),
  idempotency_key text NOT NULL,
  order_id text NOT NULL REFERENCES orders(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, idempotency_key)
);

CREATE TABLE payment_events (
  event_id text PRIMARY KEY,
  event_type text NOT NULL,
  order_id text REFERENCES orders(id),
  received_at timestamptz NOT NULL DEFAULT now()
);
