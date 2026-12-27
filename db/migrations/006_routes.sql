ALTER TABLE orders ADD COLUMN after_order uuid REFERENCES orders ON DELETE SET NULL;
CREATE UNIQUE INDEX one_next_stop ON orders(after_order) WHERE after_order IS NOT NULL;
ALTER TABLE dispatch_jobs ADD COLUMN surge boolean NOT NULL DEFAULT false,
  ADD COLUMN pressure_since timestamptz;
CREATE INDEX waiting_pickup ON orders USING gist(pickup) WHERE status='READY' AND rider_id IS NULL;
CREATE INDEX customer_orders ON orders(customer_id,created_at DESC);
CREATE INDEX restaurant_orders ON orders(restaurant_id,created_at DESC);
CREATE INDEX recent_orders ON orders(created_at DESC);
