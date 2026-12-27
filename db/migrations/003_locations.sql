CREATE TABLE rider_locations (
  rider_id uuid PRIMARY KEY REFERENCES actors ON DELETE CASCADE,
  point geography(Point,4326) NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  revision bigint NOT NULL DEFAULT 1
);

CREATE INDEX rider_locations_geo ON rider_locations USING gist(point);
CREATE INDEX active_rider_orders ON orders(rider_id)
  WHERE rider_id IS NOT NULL AND status IN ('READY','PICKED_UP');

CREATE VIEW online_rider_locations AS
  SELECT rider_id, point, seen_at, revision
  FROM rider_locations
  WHERE seen_at > statement_timestamp() - interval '60 seconds';
