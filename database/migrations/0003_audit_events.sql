-- Append-only audit log. The application role can only insert and read within its tenant context,
-- and a trigger rejects UPDATE, DELETE and TRUNCATE for every role, including the table owner.
-- organization_id has no FK so that evidence outlives the organization it describes and so that a
-- denied attempt against an arbitrary organization ID can still be recorded.

CREATE TABLE audit_events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  actor_user_id uuid,
  action text NOT NULL CHECK (length(action) > 0),
  outcome text NOT NULL CHECK (outcome IN ('ALLOWED', 'DENIED')),
  target_type text,
  target_id text,
  correlation_id text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_events_org_time_idx ON audit_events (organization_id, occurred_at DESC, id DESC);

CREATE FUNCTION app.reject_audit_mutation() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only' USING ERRCODE = 'integrity_constraint_violation';
END;
$$;

CREATE TRIGGER audit_events_no_row_mutation
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION app.reject_audit_mutation();

CREATE TRIGGER audit_events_no_truncate
  BEFORE TRUNCATE ON audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION app.reject_audit_mutation();

ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_events_select ON audit_events FOR SELECT
  USING (organization_id = app.current_organization_id());
CREATE POLICY audit_events_insert ON audit_events FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT ON audit_events TO unyzo_app;
