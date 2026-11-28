-- License change requests (ADR-026, Phase 3 slice 4, decisions D22 to D24 and D35 to D38). A request
-- is dry-run against Microsoft and approved by someone else; nothing here writes to Microsoft 365.

-- D22: write access is a separate consent, through the separate actions app. NONE until the customer
-- allows it; REMOVED when a check finds the permission gone.
ALTER TABLE provider_connections
  ADD COLUMN write_access text NOT NULL DEFAULT 'NONE'
    CHECK (write_access IN ('NONE', 'ALLOWED', 'REMOVED')),
  ADD COLUMN write_allowed_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN write_allowed_at timestamptz,
  ADD COLUMN write_checked_at timestamptz,
  ADD CONSTRAINT provider_connections_write_allowed_check
    CHECK (write_access = 'NONE' OR write_allowed_at IS NOT NULL);
GRANT UPDATE (write_access, write_allowed_by_user_id, write_allowed_at, write_checked_at)
  ON provider_connections TO unyzo_app;

-- The grant a partner's staff member is acting through, if any (ADR-024).
CREATE FUNCTION app.current_via_grant_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.via_grant_id', true), '')::uuid $$;

CREATE TABLE license_change_requests (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('RECOMMENDATIONS', 'MANUAL')),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 1000),
  -- Open: AWAITING_APPROVAL, REFUSED, APPROVED and EXPIRED. Closed: REJECTED and CANCELLED.
  status text NOT NULL
    CHECK (status IN ('AWAITING_APPROVAL', 'REFUSED', 'APPROVED', 'EXPIRED', 'REJECTED', 'CANCELLED')),
  requested_by_user_id uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  -- Set when a partner's staff member asked, through a grant (D35).
  via_grant_id uuid,
  via_organization_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  dry_run_at timestamptz NOT NULL,
  approved_by_user_id uuid REFERENCES users (id) ON DELETE RESTRICT,
  approved_at timestamptz,
  approval_expires_at timestamptz,
  closed_by_user_id uuid REFERENCES users (id) ON DELETE RESTRICT,
  closed_at timestamptz,
  close_note text CHECK (length(close_note) <= 1000),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, connection_id)
    REFERENCES provider_connections (organization_id, id) ON DELETE CASCADE,
  CHECK ((via_grant_id IS NULL) = (via_organization_id IS NULL)),
  -- D23: never approved by the person who asked.
  CHECK (approved_by_user_id <> requested_by_user_id),
  -- An approval names who and when, and lasts at most 14 days (D37).
  CHECK ((approved_by_user_id IS NULL) = (approved_at IS NULL)),
  CHECK ((approved_at IS NULL) = (approval_expires_at IS NULL)),
  CHECK (approval_expires_at <= approved_at + interval '14 days'),
  CHECK (status NOT IN ('APPROVED', 'EXPIRED') OR approved_at IS NOT NULL),
  CHECK ((status IN ('REJECTED', 'CANCELLED')) = (closed_at IS NOT NULL)),
  CHECK ((closed_at IS NULL) = (closed_by_user_id IS NULL)),
  -- Rejecting is an approver's decision, so never the requester's; a rejection says why.
  CHECK (status <> 'REJECTED' OR (closed_by_user_id <> requested_by_user_id AND close_note IS NOT NULL))
);
CREATE INDEX license_change_requests_listing_idx
  ON license_change_requests (organization_id, created_at DESC, id);

-- D38: up to 50 users per request, one change each, and a user is in one open request at a time.
CREATE TABLE license_change_lines (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  request_id uuid NOT NULL,
  position integer NOT NULL CHECK (position BETWEEN 1 AND 50),
  user_object_id uuid NOT NULL,
  -- From the last sync when the request was made, for people to read: Microsoft's ID is the key.
  user_principal_name text NOT NULL CHECK (length(user_principal_name) BETWEEN 1 AND 1024),
  display_name text CHECK (length(display_name) <= 256),
  change text NOT NULL CHECK (change IN ('REMOVE', 'ASSIGN', 'SWAP')),
  remove_sku_ids uuid[] NOT NULL DEFAULT '{}',
  add_sku_id uuid,
  recommendation_id uuid REFERENCES recommendations (id) ON DELETE SET NULL,
  check_result text NOT NULL CHECK (check_result IN ('OK', 'WARNING', 'REFUSED')),
  check_reasons text[] NOT NULL DEFAULT '{}',
  -- What the dry run saw in Microsoft for this user. Slice 5 compares it before writing (AT-013).
  observed jsonb,
  -- Kept in step with the request's status, so the index below can see it.
  request_open boolean NOT NULL DEFAULT true,
  UNIQUE (request_id, user_object_id),
  UNIQUE (request_id, position),
  FOREIGN KEY (organization_id, request_id)
    REFERENCES license_change_requests (organization_id, id) ON DELETE CASCADE,
  CHECK (cardinality(remove_sku_ids) <= 20),
  CHECK (change <> 'REMOVE' OR (cardinality(remove_sku_ids) >= 1 AND add_sku_id IS NULL)),
  CHECK (change <> 'ASSIGN' OR (cardinality(remove_sku_ids) = 0 AND add_sku_id IS NOT NULL)),
  CHECK (change <> 'SWAP' OR (cardinality(remove_sku_ids) = 1 AND add_sku_id IS NOT NULL
                              AND NOT add_sku_id = ANY (remove_sku_ids)))
);
CREATE UNIQUE INDEX license_change_lines_one_open_per_user
  ON license_change_lines (organization_id, user_object_id) WHERE request_open;
CREATE INDEX license_change_lines_recommendation_idx ON license_change_lines (recommendation_id);

-- Tenant isolation, and AT-016: someone acting through a partner's grant sees only the requests made
-- through that partner, never the customer's own or another partner's.
ALTER TABLE license_change_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE license_change_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY license_change_requests_tenant ON license_change_requests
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
GRANT SELECT, INSERT ON license_change_requests TO unyzo_app;
GRANT UPDATE (status, dry_run_at, approved_by_user_id, approved_at, approval_expires_at,
  closed_by_user_id, closed_at, close_note, updated_at)
  ON license_change_requests TO unyzo_app;

ALTER TABLE license_change_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE license_change_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY license_change_lines_tenant ON license_change_lines
  USING (organization_id = app.current_organization_id()
         AND EXISTS (SELECT 1 FROM license_change_requests r WHERE r.id = request_id))
  WITH CHECK (organization_id = app.current_organization_id()
              AND EXISTS (SELECT 1 FROM license_change_requests r WHERE r.id = request_id));
GRANT SELECT, INSERT ON license_change_lines TO unyzo_app;
GRANT UPDATE (check_result, check_reasons, observed, request_open) ON license_change_lines TO unyzo_app;
