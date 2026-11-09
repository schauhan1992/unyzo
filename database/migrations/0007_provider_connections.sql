-- Microsoft 365 connections (ADR-009). No credentials are stored: Unyzo gets short-lived tokens for
-- each tenant with its own app credential.

CREATE TABLE provider_connections (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations (id) ON DELETE RESTRICT,
  provider text NOT NULL CHECK (provider IN ('MICROSOFT_365')),
  external_tenant_id text NOT NULL
    CHECK (external_tenant_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  status text NOT NULL CHECK (status IN ('ACTIVE', 'DEGRADED', 'REVOKED', 'DISCONNECTED')),
  connected_by_user_id uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  connected_at timestamptz NOT NULL DEFAULT now(),
  last_verified_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, provider, external_tenant_id)
);

-- Plan decision D1: one live connection per tenant across every organization. The database enforces
-- this even though row-level security hides other organizations' rows from the application.
CREATE UNIQUE INDEX provider_connections_one_live_per_tenant
  ON provider_connections (provider, external_tenant_id)
  WHERE status IN ('ACTIVE', 'DEGRADED');

ALTER TABLE provider_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE provider_connections FORCE ROW LEVEL SECURITY;
CREATE POLICY provider_connections_tenant ON provider_connections
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT ON provider_connections TO unyzo_app;
GRANT UPDATE (status, connected_by_user_id, connected_at, last_verified_at, updated_at)
  ON provider_connections TO unyzo_app;
