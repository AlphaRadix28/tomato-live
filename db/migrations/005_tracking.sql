-- PostgreSQL delivers notifications only after commit. Keep coordinates out of the channel.
CREATE FUNCTION notify_tracking() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'orders' THEN
    PERFORM pg_notify('tomato_tracking', 'order:' || NEW.id);
  ELSE
    PERFORM pg_notify('tomato_tracking', 'rider:' || NEW.rider_id);
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER tracking_order AFTER UPDATE OF status,rider_id,paid_at ON orders
  FOR EACH ROW EXECUTE FUNCTION notify_tracking();

CREATE TRIGGER tracking_location AFTER INSERT OR UPDATE ON rider_locations
  FOR EACH ROW EXECUTE FUNCTION notify_tracking();
