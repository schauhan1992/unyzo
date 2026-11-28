-- Offboarding (ADR-029, plan section 13, decisions D47 to D50): a leaver's request, its approval,
-- cutting off access in Microsoft, a checklist a person confirms, then a license change.

-- D49: who asks and who approves. A new HR requester role can only ask.
INSERT INTO permissions (code) VALUES ('offboarding.request'), ('offboarding.approve');
INSERT INTO roles (code, scope) VALUES ('hr_requester', 'ORGANIZATION');
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM (VALUES
  ('business_owner', 'offboarding.request'),
  ('business_owner', 'offboarding.approve'),
  ('business_it_admin', 'offboarding.request'),
  ('hr_requester', 'org.read'),
  ('hr_requester', 'offboarding.request')
) AS v (role_code, permission_code)
JOIN roles r ON r.code = v.role_code
JOIN permissions p ON p.code = v.permission_code;

-- A customer may let partner staff ask, never approve.
ALTER TABLE access_grants
  DROP CONSTRAINT access_grants_grantable_check,
  ADD CONSTRAINT access_grants_grantable_check CHECK (actions <@ ARRAY[
    'org.read', 'connection.read', 'license.read', 'optimization.read', 'optimization.run',
    'contract.read', 'license.action.propose', 'offboarding.request']::text[]);

CREATE TABLE offboarding_requests (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  -- The leaver, as the last sync named them. Microsoft's ID is the key.
  user_object_id uuid NOT NULL,
  user_principal_name text NOT NULL CHECK (length(user_principal_name) BETWEEN 1 AND 1024),
  display_name text CHECK (length(display_name) <= 256),
  last_day date NOT NULL,
  -- Who receives the mailbox and files. Optional: some leavers hand over to nobody.
  manager_object_id uuid,
  manager_principal_name text CHECK (length(manager_principal_name) <= 1024),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 1000),
  status text NOT NULL CHECK (status IN (
    'REQUESTED', 'APPROVED', 'CUTTING_OFF', 'CHECKLIST', 'COMPLETED', 'REJECTED', 'CANCELLED')),
  requested_by_user_id uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  via_grant_id uuid,
  via_organization_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  approved_by_user_id uuid REFERENCES users (id) ON DELETE RESTRICT,
  approved_at timestamptz,
  cut_off_by_user_id uuid REFERENCES users (id) ON DELETE RESTRICT,
  cut_off_at timestamptz,
  closed_by_user_id uuid REFERENCES users (id) ON DELETE RESTRICT,
  closed_at timestamptz,
  close_note text CHECK (length(close_note) <= 1000),
  -- D50: the license change that takes the leaver's licenses back.
  license_request_id uuid REFERENCES license_change_requests (id) ON DELETE SET NULL,
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, connection_id)
    REFERENCES provider_connections (organization_id, id) ON DELETE CASCADE,
  CHECK ((via_grant_id IS NULL) = (via_organization_id IS NULL)),
  CHECK (manager_object_id IS DISTINCT FROM user_object_id),
  CHECK ((manager_object_id IS NULL) = (manager_principal_name IS NULL)),
  -- D49: never approved by the person who asked.
  CHECK (approved_by_user_id <> requested_by_user_id),
  CHECK ((approved_by_user_id IS NULL) = (approved_at IS NULL)),
  CHECK (status IN ('REQUESTED', 'REJECTED', 'CANCELLED') OR approved_at IS NOT NULL),
  CHECK ((cut_off_by_user_id IS NULL) = (cut_off_at IS NULL)),
  CHECK (status NOT IN ('CUTTING_OFF', 'CHECKLIST', 'COMPLETED') OR cut_off_at IS NOT NULL),
  CHECK ((status IN ('REJECTED', 'CANCELLED')) = (closed_at IS NOT NULL)),
  CHECK ((closed_at IS NULL) = (closed_by_user_id IS NULL)),
  CHECK (status <> 'REJECTED' OR (closed_by_user_id <> requested_by_user_id AND close_note IS NOT NULL)),
  CHECK ((status = 'COMPLETED') = (completed_at IS NOT NULL)),
  CHECK (cut_off_at IS NULL OR cut_off_at::date >= last_day)
);
-- One offboarding at a time per leaver.
CREATE UNIQUE INDEX offboarding_requests_one_open_per_user
  ON offboarding_requests (organization_id, user_object_id)
  WHERE status NOT IN ('COMPLETED', 'REJECTED', 'CANCELLED');
CREATE INDEX offboarding_requests_listing_idx
  ON offboarding_requests (organization_id, created_at DESC, id);

-- Each step. AUTOMATIC steps run in the worker, checked in Microsoft (ADR-027's pattern); one that
-- can't, such as for an administrator, becomes MANUAL: a checklist item. CHECKLIST steps are a
-- person's to confirm (D48).
CREATE TABLE offboarding_steps (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  request_id uuid NOT NULL,
  step text NOT NULL CHECK (step IN ('BLOCK_SIGN_IN', 'REVOKE_SESSIONS', 'HOLDS_CHECKED',
    'MAILBOX_SHARED', 'MAILBOX_ACCESS', 'ONEDRIVE_HANDOVER')),
  position integer NOT NULL CHECK (position BETWEEN 1 AND 6),
  automatic boolean NOT NULL,
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'QUEUED', 'RUNNING', 'DONE', 'NOT_NEEDED', 'MANUAL')),
  -- Why an automatic step became manual: Unyzo's reason or Microsoft's code.
  error text CHECK (error ~ '^[A-Za-z_]{1,80}$'),
  note text CHECK (length(note) <= 1000),
  done_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  done_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz,
  locked_until timestamptz,
  claim_token uuid,
  UNIQUE (request_id, step),
  UNIQUE (request_id, position),
  FOREIGN KEY (organization_id, request_id)
    REFERENCES offboarding_requests (organization_id, id) ON DELETE CASCADE,
  CHECK (automatic OR status IN ('PENDING', 'DONE', 'NOT_NEEDED')),
  -- A person's confirmation always says what they found; the worker's is shown in Microsoft.
  CHECK (done_by_user_id IS NULL OR note IS NOT NULL),
  CHECK (status IN ('DONE', 'NOT_NEEDED') = (done_at IS NOT NULL)),
  -- A step became manual for a reason, which stays on it once a person confirms it.
  CHECK (status <> 'MANUAL' OR error IS NOT NULL)
);
CREATE INDEX offboarding_steps_due_idx ON offboarding_steps (available_at)
  WHERE status IN ('QUEUED', 'RUNNING');

-- Tenant isolation, and as for license changes (AT-016): partner staff see only requests made
-- through their own partner.
ALTER TABLE offboarding_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE offboarding_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY offboarding_requests_tenant ON offboarding_requests
  USING (
    organization_id = app.current_organization_id()
    AND (NOT app.acting_through_grant() OR via_organization_id = (
      SELECT g.provider_org_id FROM access_grants g WHERE g.id = app.current_via_grant_id()))
  )
  WITH CHECK (
    organization_id = app.current_organization_id()
    AND (NOT app.acting_through_grant() OR via_organization_id = (
      SELECT g.provider_org_id FROM access_grants g WHERE g.id = app.current_via_grant_id()))
  );
GRANT SELECT, INSERT ON offboarding_requests TO unyzo_app;
GRANT UPDATE (status, approved_by_user_id, approved_at, cut_off_by_user_id, cut_off_at,
  closed_by_user_id, closed_at, close_note, license_request_id, completed_at, updated_at)
  ON offboarding_requests TO unyzo_app;

ALTER TABLE offboarding_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE offboarding_steps FORCE ROW LEVEL SECURITY;
CREATE POLICY offboarding_steps_tenant ON offboarding_steps
  USING (organization_id = app.current_organization_id()
         AND EXISTS (SELECT 1 FROM offboarding_requests r WHERE r.id = request_id))
  WITH CHECK (organization_id = app.current_organization_id()
              AND EXISTS (SELECT 1 FROM offboarding_requests r WHERE r.id = request_id));
GRANT SELECT, INSERT ON offboarding_steps TO unyzo_app;
GRANT UPDATE (status, error, note, done_by_user_id, done_at, attempts, available_at,
  locked_until, claim_token) ON offboarding_steps TO unyzo_app;

-- The worker claims due automatic steps, and nothing else.
CREATE POLICY offboarding_steps_worker ON offboarding_steps TO unyzo_worker
  USING (true) WITH CHECK (true);
GRANT SELECT ON offboarding_steps TO unyzo_worker;
GRANT UPDATE (status, attempts, locked_until, claim_token) ON offboarding_steps TO unyzo_worker;
CREATE POLICY offboarding_requests_worker_read ON offboarding_requests FOR SELECT
  TO unyzo_worker USING (true);
GRANT SELECT (id, organization_id, connection_id, status, cut_off_by_user_id)
  ON offboarding_requests TO unyzo_worker;
