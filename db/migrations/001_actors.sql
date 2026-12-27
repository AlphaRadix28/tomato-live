CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE actors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurants (
  id uuid PRIMARY KEY REFERENCES actors ON DELETE CASCADE,
  pickup geography(Point,4326) NOT NULL
);

CREATE TABLE menu (
  restaurant_id uuid REFERENCES restaurants ON DELETE CASCADE,
  sku text NOT NULL,
  unit_price integer NOT NULL CHECK (unit_price > 0),
  available boolean NOT NULL DEFAULT true,
  PRIMARY KEY (restaurant_id, sku)
);

CREATE TABLE rider_slots (
  rider_id uuid REFERENCES actors ON DELETE CASCADE,
  slot_no smallint CHECK (slot_no > 0),
  PRIMARY KEY (rider_id, slot_no)
);
