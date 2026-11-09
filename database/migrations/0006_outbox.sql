-- Transactional outbox (ADR-006). Events are written by the application in its tenant transaction
-- and delivered by unyzo_worker, a role that can touch nothing else and cannot bypass RLS.

GRANT USAGE ON SCHEMA public TO unyzo_worker;

CREATE TABLE outbox_events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations (id) ON DELETE RESTRICT,
  event_type text NOT NULL CHECK (event_type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  deduplication_key text CHECK (length(deduplication_key) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DELIVERED', 'DEAD')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz,
  claim_token uuid,
  last_error text CHECK (length(last_error) <= 120),
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  UNIQUE (organization_id, event_type, deduplication_key)
);
CREATE INDEX outbox_events_due_idx ON outbox_events (available_at, created_at)
  WHERE status = 'PENDING';
CREATE INDEX outbox_events_delivered_idx ON outbox_events (delivered_at)
  WHERE status = 'DELIVERED';
CREATE INDEX outbox_events_org_idx ON outbox_events (organization_id);

ALTER TABLE outbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_events FORCE ROW LEVEL SECURITY;
CREATE POLICY outbox_events_tenant_select ON outbox_events FOR SELECT
  USING (organization_id = app.current_organization_id());
CREATE POLICY outbox_events_tenant_insert ON outbox_events FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
-- The dispatcher must see every organization's events. This applies to unyzo_worker only, and that
-- role has no grants on any other table.
CREATE POLICY outbox_events_worker ON outbox_events TO unyzo_worker
  USING (true) WITH CHECK (true);

GRANT SELECT, INSERT ON outbox_events TO unyzo_app;
GRANT SELECT, DELETE ON outbox_events TO unyzo_worker;
GRANT UPDATE (status, attempts, available_at, locked_until, claim_token, last_error, delivered_at)
  ON outbox_events TO unyzo_worker;

-- Written in the same transaction as a handler's effects, so a replayed event is recognised and
-- its effects are not applied twice.
CREATE TABLE outbox_deliveries (
  event_id uuid PRIMARY KEY REFERENCES outbox_events (id) ON DELETE CASCADE,
  organization_id uuid NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE outbox_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY outbox_deliveries_tenant ON outbox_deliveries
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT ON outbox_deliveries TO unyzo_app;
