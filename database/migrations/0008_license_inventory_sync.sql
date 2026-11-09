-- License inventory sync (ADR-010): sync runs (also the job queue), license snapshots, and each
-- connection's pointer to its current complete snapshot.

ALTER TABLE provider_connections
  ADD COLUMN last_synced_at timestamptz,
  ADD COLUMN current_sync_run_id uuid,
  ADD COLUMN last_sync_error text CHECK (length(last_sync_error) <= 80);

CREATE TABLE sync_runs (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  trigger text NOT NULL CHECK (trigger IN ('CONNECTED', 'MANUAL', 'SCHEDULED')),
  status text NOT NULL DEFAULT 'QUEUED'
    CHECK (status IN ('QUEUED', 'RUNNING', 'COMPLETE', 'FAILED', 'CANCELLED')),
  requested_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz,
  claim_token uuid,
  error_code text CHECK (length(error_code) <= 80),
  sku_count integer CHECK (sku_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, connection_id)
    REFERENCES provider_connections (organization_id, id) ON DELETE CASCADE
);
-- At most one queued or running sync per connection: a repeated request finds the existing one.
CREATE UNIQUE INDEX sync_runs_one_active_per_connection ON sync_runs (connection_id)
  WHERE status IN ('QUEUED', 'RUNNING');
CREATE INDEX sync_runs_due_idx ON sync_runs (available_at) WHERE status = 'QUEUED';
CREATE INDEX sync_runs_lease_idx ON sync_runs (locked_until) WHERE status = 'RUNNING';
CREATE INDEX sync_runs_connection_idx ON sync_runs (connection_id, created_at DESC);

ALTER TABLE provider_connections
  ADD CONSTRAINT provider_connections_current_run_fk
  FOREIGN KEY (organization_id, current_sync_run_id)
  REFERENCES sync_runs (organization_id, id) ON DELETE SET NULL (current_sync_run_id);

CREATE TABLE tenant_skus (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  sync_run_id uuid NOT NULL,
  sku_id uuid NOT NULL,
  sku_part_number text NOT NULL CHECK (length(sku_part_number) BETWEEN 1 AND 200),
  applies_to text NOT NULL CHECK (length(applies_to) <= 40),
  capability_status text NOT NULL CHECK (length(capability_status) <= 40),
  enabled_units integer NOT NULL CHECK (enabled_units >= 0),
  warning_units integer NOT NULL CHECK (warning_units >= 0),
  suspended_units integer NOT NULL CHECK (suspended_units >= 0),
  locked_out_units integer NOT NULL CHECK (locked_out_units >= 0),
  consumed_units integer NOT NULL CHECK (consumed_units >= 0),
  UNIQUE (sync_run_id, sku_id),
  FOREIGN KEY (organization_id, sync_run_id)
    REFERENCES sync_runs (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, connection_id)
    REFERENCES provider_connections (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX tenant_skus_connection_idx ON tenant_skus (organization_id, connection_id);

ALTER TABLE sync_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY sync_runs_tenant ON sync_runs
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
-- The worker claims, retries, schedules and purges runs for every organization.
CREATE POLICY sync_runs_worker ON sync_runs TO unyzo_worker USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON sync_runs TO unyzo_app;
GRANT UPDATE (status, available_at, locked_until, claim_token, error_code, sku_count, finished_at)
  ON sync_runs TO unyzo_app;
GRANT SELECT, INSERT, DELETE ON sync_runs TO unyzo_worker;
GRANT UPDATE (status, attempts, available_at, locked_until, claim_token, error_code, started_at,
  finished_at) ON sync_runs TO unyzo_worker;

-- Read-only, to find connections due for a sync. No credentials are stored in this table.
CREATE POLICY provider_connections_worker_read ON provider_connections FOR SELECT
  TO unyzo_worker USING (true);
GRANT SELECT ON provider_connections TO unyzo_worker;
GRANT UPDATE (last_synced_at, current_sync_run_id, last_sync_error) ON provider_connections
  TO unyzo_app;

ALTER TABLE tenant_skus ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_skus FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_skus_tenant ON tenant_skus
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT ON tenant_skus TO unyzo_app;
