-- Changes to either stop can affect the second customer's ETA without a new ping.
CREATE FUNCTION notify_route_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.after_order IS DISTINCT FROM NEW.after_order THEN
    PERFORM pg_notify('tomato_tracking','order:' || NEW.id);
  END IF;
  IF OLD.status IS DISTINCT FROM NEW.status THEN
    PERFORM pg_notify('tomato_tracking','order:' || id)
      FROM orders WHERE after_order=NEW.id;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER route_updates AFTER UPDATE OF after_order,status ON orders
  FOR EACH ROW EXECUTE FUNCTION notify_route_update();
