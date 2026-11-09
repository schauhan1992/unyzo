-- Role and permission catalog. Global reference data with no tenant ownership, so no RLS; the
-- application role can only read it. packages/authorization is the canonical definition and a test
-- fails if this catalog drifts from it.

CREATE TABLE permissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE
);

CREATE TABLE roles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  scope text NOT NULL CHECK (scope IN ('ORGANIZATION', 'PLATFORM')),
  UNIQUE (id, scope)
);

CREATE TABLE role_permissions (
  role_id uuid NOT NULL REFERENCES roles (id) ON DELETE CASCADE,
  permission_id uuid NOT NULL REFERENCES permissions (id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);
CREATE INDEX role_permissions_permission_idx ON role_permissions (permission_id);

GRANT SELECT ON permissions, roles, role_permissions TO unyzo_app;

-- Platform roles cannot be assigned through a tenant membership: role_scope is pinned to
-- ORGANIZATION and is part of the FK. Platform operators are not implicit customer admins.
CREATE TABLE role_assignments (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  role_id uuid NOT NULL,
  role_scope text NOT NULL DEFAULT 'ORGANIZATION' CHECK (role_scope = 'ORGANIZATION'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (membership_id, role_id),
  FOREIGN KEY (organization_id, membership_id)
    REFERENCES organization_members (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (role_id, role_scope) REFERENCES roles (id, scope) ON DELETE RESTRICT
);
CREATE INDEX role_assignments_org_idx ON role_assignments (organization_id, membership_id);
CREATE INDEX role_assignments_role_idx ON role_assignments (role_id);

ALTER TABLE role_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE role_assignments FORCE ROW LEVEL SECURITY;
CREATE POLICY role_assignments_select ON role_assignments FOR SELECT
  USING (organization_id = app.current_organization_id());
CREATE POLICY role_assignments_insert ON role_assignments FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT ON role_assignments TO unyzo_app;

INSERT INTO permissions (code) VALUES
  ('org.read'), ('org.members.manage'),
  ('connection.read'), ('connection.authorize'),
  ('license.read'), ('license.action.propose'), ('license.action.approve'), ('license.action.execute'),
  ('optimization.read'), ('optimization.run'),
  ('contract.read'), ('renewal.manage'),
  ('partner.relationship.manage'),
  ('migration.plan'), ('migration.execute'), ('migration.validate'),
  ('audit.read'), ('billing.manage'),
  ('platform.feature.manage');

INSERT INTO roles (code, scope) VALUES
  ('business_owner', 'ORGANIZATION'),
  ('business_it_admin', 'ORGANIZATION'),
  ('license_manager', 'ORGANIZATION'),
  ('business_auditor', 'ORGANIZATION'),
  ('partner_admin', 'ORGANIZATION'),
  ('partner_technician', 'ORGANIZATION'),
  ('partner_commercial', 'ORGANIZATION'),
  ('migration_operator', 'ORGANIZATION'),
  ('platform_admin', 'PLATFORM'),
  ('platform_support', 'PLATFORM');

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM (VALUES
  ('business_owner', 'org.read'),
  ('business_owner', 'org.members.manage'),
  ('business_owner', 'connection.read'),
  ('business_owner', 'connection.authorize'),
  ('business_owner', 'license.read'),
  ('business_owner', 'license.action.propose'),
  ('business_owner', 'license.action.approve'),
  ('business_owner', 'optimization.read'),
  ('business_owner', 'optimization.run'),
  ('business_owner', 'contract.read'),
  ('business_owner', 'renewal.manage'),
  ('business_owner', 'partner.relationship.manage'),
  ('business_owner', 'audit.read'),
  ('business_owner', 'billing.manage'),
  ('business_it_admin', 'org.read'),
  ('business_it_admin', 'connection.read'),
  ('business_it_admin', 'connection.authorize'),
  ('business_it_admin', 'license.read'),
  ('business_it_admin', 'license.action.propose'),
  ('business_it_admin', 'license.action.execute'),
  ('business_it_admin', 'optimization.read'),
  ('business_it_admin', 'optimization.run'),
  ('business_it_admin', 'audit.read'),
  ('license_manager', 'org.read'),
  ('license_manager', 'license.read'),
  ('license_manager', 'license.action.propose'),
  ('license_manager', 'optimization.read'),
  ('license_manager', 'contract.read'),
  ('business_auditor', 'org.read'),
  ('business_auditor', 'connection.read'),
  ('business_auditor', 'license.read'),
  ('business_auditor', 'optimization.read'),
  ('business_auditor', 'contract.read'),
  ('business_auditor', 'audit.read'),
  ('partner_admin', 'org.read'),
  ('partner_admin', 'org.members.manage'),
  ('partner_admin', 'partner.relationship.manage'),
  ('partner_admin', 'audit.read'),
  ('partner_admin', 'billing.manage'),
  ('partner_technician', 'org.read'),
  ('partner_commercial', 'org.read'),
  ('migration_operator', 'org.read'),
  ('platform_admin', 'platform.feature.manage')
) AS v (role_code, permission_code)
JOIN roles r ON r.code = v.role_code
JOIN permissions p ON p.code = v.permission_code;
