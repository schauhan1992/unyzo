-- Connection lifecycle (ADR-012): when a connection stopped being live, so its inventory can be deleted
-- 30 days later (plan D7). A trigger keeps the timestamp in step with the status, whichever code path
-- changes it: a disconnect in Unyzo, a revocation found by a sync, or a reconnect.

ALTER TABLE provider_connections ADD COLUMN inactive_since timestamptz;

UPDATE provider_connections SET inactive_since = updated_at
WHERE status IN ('DISCONNECTED', 'REVOKED');

ALTER TABLE provider_connections ADD CONSTRAINT provider_connections_inactive_since_matches_status
  CHECK ((status IN ('DISCONNECTED', 'REVOKED')) = (inactive_since IS NOT NULL));

CREATE FUNCTION app.track_connection_inactive_since() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IN ('DISCONNECTED', 'REVOKED') THEN
    -- Moving between the two inactive states keeps the original time, so the 30 days don't restart.
    NEW.inactive_since := COALESCE(
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.inactive_since END,
      now()
    );
  ELSE
    NEW.inactive_since := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER provider_connections_inactive_since
  BEFORE INSERT OR UPDATE OF status ON provider_connections
  FOR EACH ROW EXECUTE FUNCTION app.track_connection_inactive_since();

CREATE INDEX provider_connections_inactive_idx ON provider_connections (inactive_since)
  WHERE inactive_since IS NOT NULL;
