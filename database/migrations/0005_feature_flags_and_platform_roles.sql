-- Platform roles, feature flags and the platform audit log (ADR-005). packages/feature-flags is the
-- canonical list of flags and a test fails if the rows below drift from it.

-- role_scope is pinned to PLATFORM and is part of the FK, so an organization role cannot be used here.
-- The application role has no write access: only the operator command can grant these.
CREATE TABLE platform_role_assignments (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role_id uuid NOT NULL,
  role_scope text NOT NULL DEFAULT 'PLATFORM' CHECK (role_scope = 'PLATFORM'),
  granted_by text NOT NULL CHECK (length(btrim(granted_by)) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, role_id),
  FOREIGN KEY (role_id, role_scope) REFERENCES roles (id, scope) ON DELETE RESTRICT
);
CREATE INDEX platform_role_assignments_role_idx ON platform_role_assignments (role_id);

ALTER TABLE platform_role_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_role_assignments FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_role_assignments_select ON platform_role_assignments FOR SELECT
  USING (user_id = app.current_user_id());
GRANT SELECT ON platform_role_assignments TO unyzo_app;

CREATE FUNCTION app.has_platform_permission(required text) RETURNS boolean
  LANGUAGE sql STABLE
  AS $$
    SELECT EXISTS (
      SELECT 1
      FROM platform_role_assignments a
      JOIN role_permissions rp ON rp.role_id = a.role_id
      JOIN permissions p ON p.id = rp.permission_id
      WHERE a.user_id = app.current_user_id() AND p.code = required
    )
  $$;

CREATE TABLE feature_flags (
  key text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_]*$'),
  enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Inserted before RLS is enabled, because FORCE applies to this migration's role as well. A later
-- migration adding a flag must briefly use NO FORCE ROW LEVEL SECURITY within its transaction.
INSERT INTO feature_flags (key) VALUES
  ('public_enrollment'),
  ('microsoft_connect'),
  ('partner_portal'),
  ('migration_studio'),
  ('google_workspace');

-- Flags are configuration every request may read. Only a platform admin can change one, and rows
-- are added by migrations alone, so there is no INSERT or DELETE grant.
ALTER TABLE feature_flags ENABLE ROW LEVEL SECURITY;
ALTER TABLE feature_flags FORCE ROW LEVEL SECURITY;
CREATE POLICY feature_flags_select ON feature_flags FOR SELECT USING (true);
CREATE POLICY feature_flags_update ON feature_flags FOR UPDATE
  USING (app.has_platform_permission('platform.feature.manage'))
  WITH CHECK (app.has_platform_permission('platform.feature.manage'));
GRANT SELECT ON feature_flags TO unyzo_app;
GRANT UPDATE (enabled, updated_at) ON feature_flags TO unyzo_app;

CREATE TABLE feature_flag_overrides (
  id uuid PRIMARY KEY,
  flag_key text NOT NULL REFERENCES feature_flags (key) ON DELETE CASCADE,
  target_type text NOT NULL,
  target_value text NOT NULL,
  enabled boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (flag_key, target_type, target_value),
  CHECK (
    (target_type = 'COUNTRY' AND target_value ~ '^[A-Z]{2}$')
    OR (target_type = 'ORGANIZATION_TYPE'
        AND target_value IN ('BUSINESS', 'MSP', 'RESELLER', 'DISTRIBUTOR'))
    OR (target_type = 'ORGANIZATION'
        AND target_value ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  )
);

-- An organization-specific override is visible only to that organization and to platform admins, so
-- one customer cannot discover which others are in a rollout.
ALTER TABLE feature_flag_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE feature_flag_overrides FORCE ROW LEVEL SECURITY;
CREATE POLICY feature_flag_overrides_select ON feature_flag_overrides FOR SELECT USING (
  target_type <> 'ORGANIZATION'
  OR target_value = app.current_organization_id()::text
  OR app.has_platform_permission('platform.feature.manage')
);
CREATE POLICY feature_flag_overrides_insert ON feature_flag_overrides FOR INSERT
  WITH CHECK (app.has_platform_permission('platform.feature.manage'));
CREATE POLICY feature_flag_overrides_update ON feature_flag_overrides FOR UPDATE
  USING (app.has_platform_permission('platform.feature.manage'))
  WITH CHECK (app.has_platform_permission('platform.feature.manage'));
CREATE POLICY feature_flag_overrides_delete ON feature_flag_overrides FOR DELETE
  USING (app.has_platform_permission('platform.feature.manage'));
GRANT SELECT, INSERT, DELETE ON feature_flag_overrides TO unyzo_app;
GRANT UPDATE (enabled, updated_at) ON feature_flag_overrides TO unyzo_app;

-- Append-only, with the same protection as audit_events. A user can record their own denied attempt,
-- but an ALLOWED event needs the permission itself.
CREATE TABLE platform_audit_events (
  id uuid PRIMARY KEY,
  actor_user_id uuid,
  action text NOT NULL CHECK (length(action) > 0),
  outcome text NOT NULL CHECK (outcome IN ('ALLOWED', 'DENIED')),
  target_type text,
  target_id text,
  correlation_id text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX platform_audit_events_time_idx ON platform_audit_events (occurred_at DESC, id DESC);

CREATE TRIGGER platform_audit_events_no_row_mutation
  BEFORE UPDATE OR DELETE ON platform_audit_events
  FOR EACH ROW EXECUTE FUNCTION app.reject_audit_mutation();

CREATE TRIGGER platform_audit_events_no_truncate
  BEFORE TRUNCATE ON platform_audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION app.reject_audit_mutation();

ALTER TABLE platform_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_audit_events_select ON platform_audit_events FOR SELECT
  USING (app.has_platform_permission('platform.feature.manage'));
CREATE POLICY platform_audit_events_insert ON platform_audit_events FOR INSERT WITH CHECK (
  actor_user_id = app.current_user_id()
  AND (outcome = 'DENIED' OR app.has_platform_permission('platform.feature.manage'))
);
GRANT SELECT, INSERT ON platform_audit_events TO unyzo_app;
