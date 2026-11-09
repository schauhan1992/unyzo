-- Users and license assignments (ADR-011). A sync now has stages: licenses, then users page by page,
-- then finalizing. Each page commits with the next page's link, so a crashed or retried run resumes
-- where it stopped. Rows belong to their run, like tenant_skus, so a run that never completes never
-- replaces the last complete snapshot.

ALTER TABLE sync_runs
  ADD COLUMN stage text NOT NULL DEFAULT 'LICENSES'
    CHECK (stage IN ('LICENSES', 'USERS', 'FINALIZING')),
  ADD COLUMN next_link text CHECK (length(next_link) <= 4096),
  ADD COLUMN pages_fetched integer NOT NULL DEFAULT 0 CHECK (pages_fetched >= 0),
  ADD COLUMN user_count integer CHECK (user_count >= 0),
  ADD COLUMN assignment_count integer CHECK (assignment_count >= 0);

GRANT UPDATE (stage, next_link, pages_fetched, sku_count, user_count, assignment_count)
  ON sync_runs TO unyzo_app;

CREATE TABLE provider_users (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  sync_run_id uuid NOT NULL,
  -- The user's Entra object ID: the stable key. The UPN can change and is for display only.
  object_id uuid NOT NULL,
  user_principal_name text NOT NULL CHECK (length(user_principal_name) BETWEEN 1 AND 1024),
  display_name text CHECK (length(display_name) <= 256),
  account_enabled boolean,
  sort_name text GENERATED ALWAYS AS (lower(COALESCE(display_name, user_principal_name))) STORED,
  UNIQUE (organization_id, sync_run_id, object_id),
  FOREIGN KEY (organization_id, sync_run_id)
    REFERENCES sync_runs (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, connection_id)
    REFERENCES provider_connections (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX provider_users_listing_idx ON provider_users (sync_run_id, sort_name, object_id);

CREATE TABLE license_assignments (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  sync_run_id uuid NOT NULL,
  user_object_id uuid NOT NULL,
  sku_id uuid NOT NULL,
  -- Null for a direct assignment. Otherwise the group the license is inherited from (AT-009).
  assigned_by_group uuid,
  state text CHECK (length(state) <= 40),
  error_code text CHECK (length(error_code) <= 80),
  disabled_plans uuid[] NOT NULL DEFAULT '{}',
  -- One row per user, license and source. A user can hold the same license directly and from groups.
  UNIQUE NULLS NOT DISTINCT (sync_run_id, user_object_id, sku_id, assigned_by_group),
  FOREIGN KEY (organization_id, sync_run_id, user_object_id)
    REFERENCES provider_users (organization_id, sync_run_id, object_id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, connection_id)
    REFERENCES provider_connections (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX license_assignments_sku_idx ON license_assignments (sync_run_id, sku_id);

ALTER TABLE provider_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE provider_users FORCE ROW LEVEL SECURITY;
CREATE POLICY provider_users_tenant ON provider_users
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT ON provider_users TO unyzo_app;

ALTER TABLE license_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE license_assignments FORCE ROW LEVEL SECURITY;
CREATE POLICY license_assignments_tenant ON license_assignments
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT ON license_assignments TO unyzo_app;
