CREATE TABLE worker_health (
  singleton boolean PRIMARY KEY CHECK (singleton),
  last_poll timestamptz
);
INSERT INTO worker_health(singleton) VALUES (true);

-- A change to one active stop can affect every ETA on this rider's route.
CREATE FUNCTION notify_rider_route() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.rider_id IS NOT NULL THEN
    PERFORM pg_notify('tomato_tracking','rider:' || OLD.rider_id);
  END IF;
  IF NEW.rider_id IS NOT NULL AND NEW.rider_id IS DISTINCT FROM OLD.rider_id THEN
    PERFORM pg_notify('tomato_tracking','rider:' || NEW.rider_id);
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER rider_route_updates AFTER UPDATE OF status,rider_id,after_order ON orders
  FOR EACH ROW EXECUTE FUNCTION notify_rider_route();
