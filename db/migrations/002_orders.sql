CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES actors,
  restaurant_id uuid NOT NULL REFERENCES restaurants,
  creation_key text NOT NULL,
  request_hash text NOT NULL,
  UNIQUE (customer_id, creation_key),
  items jsonb NOT NULL,
  pickup geography(Point,4326) NOT NULL,
  dropoff geography(Point,4326) NOT NULL,
  total integer NOT NULL CHECK (total > 0),
  status text NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  paid_at timestamptz,
  CHECK (paid_at IS NOT NULL OR status IN ('PLACED','CANCELLED')),
  rider_id uuid REFERENCES actors,
  CHECK (status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL),
  created_at timestamptz NOT NULL DEFAULT now(),
  promised_at timestamptz,
  ready_at timestamptz,
  refund_review boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1
);

CREATE TABLE payment_events (
  provider_event_id text PRIMARY KEY,
  order_id uuid NOT NULL UNIQUE REFERENCES orders ON DELETE CASCADE,
  amount integer NOT NULL CHECK (amount > 0),
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE order_events (
  order_id uuid REFERENCES orders ON DELETE CASCADE,
  version integer,
  event_type text NOT NULL,
  actor_id uuid REFERENCES actors,
  reason text,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (order_id, version)
);

CREATE TABLE dispatch_jobs (
  order_id uuid PRIMARY KEY REFERENCES orders ON DELETE CASCADE,
  due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts integer NOT NULL DEFAULT 0,
  round_started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_reason text
);
CREATE INDEX dispatch_due ON dispatch_jobs(due_at, order_id);
