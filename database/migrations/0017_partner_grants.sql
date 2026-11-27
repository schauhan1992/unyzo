-- Partners and grants (ADR-024, Phase 3 slice 2, decisions D27 to D30). A partner works inside a
-- customer's organization only through a live grant the customer gave a named person. Nothing is
-- inherited, and a relationship alone grants nothing (ADR-002).

-- D27: a customer creates a single-use code and gives it to the partner. Only its hash is stored. A
-- partner finds the invitation only by presenting the code, through app.invitation_code_hash, so it
-- can never list or guess other customers' invitations.
CREATE TABLE partner_invitations (
  id uuid PRIMARY KEY,
  customer_org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  code_hash text NOT NULL UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  created_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  relationship_id uuid REFERENCES organization_relationships (id) ON DELETE SET NULL,
  CHECK (expires_at <= created_at + interval '7 days'),
  CHECK ((used_at IS NULL) = (relationship_id IS NULL))
);
CREATE INDEX partner_invitations_customer_idx ON partner_invitations (customer_org_id);

CREATE FUNCTION app.current_invitation_hash() RETURNS text
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.invitation_code_hash', true), '') $$;

ALTER TABLE partner_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE partner_invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY partner_invitations_customer ON partner_invitations
  USING (customer_org_id = app.current_organization_id())
  WITH CHECK (customer_org_id = app.current_organization_id());
CREATE POLICY partner_invitations_by_code ON partner_invitations
  USING (code_hash = app.current_invitation_hash())
  WITH CHECK (code_hash = app.current_invitation_hash());
GRANT SELECT, INSERT ON partner_invitations TO unyzo_app;
GRANT UPDATE (used_at, relationship_id) ON partner_invitations TO unyzo_app;

-- Relationships: the partner creates one, pending, with a code; the customer approves or declines;
-- either side can end it. Ending is REVOKED, and revokes every grant on it in the same transaction.
ALTER TABLE organization_relationships
  ADD COLUMN decided_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN ended_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL;
CREATE POLICY organization_relationships_insert ON organization_relationships FOR INSERT
  WITH CHECK (provider_org_id = app.current_organization_id() AND status = 'PENDING');
CREATE POLICY organization_relationships_update ON organization_relationships FOR UPDATE
  USING (provider_org_id = app.current_organization_id()
         OR customer_org_id = app.current_organization_id())
  WITH CHECK (provider_org_id = app.current_organization_id()
              OR customer_org_id = app.current_organization_id());
GRANT INSERT ON organization_relationships TO unyzo_app;
GRANT UPDATE (status, updated_at, decided_by_user_id, ended_by_user_id)
  ON organization_relationships TO unyzo_app;

-- Grants. D28: only read and propose permissions, enforced here as well as in the API. D29: at most a
-- year. The partner's own roles never carry over: a grant's actions are all it allows.
ALTER TABLE access_grants
  ADD COLUMN revoked_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT access_grants_grantable_check CHECK (actions <@ ARRAY[
    'org.read', 'connection.read', 'license.read', 'optimization.read', 'optimization.run',
    'contract.read', 'license.action.propose']::text[]),
  ADD CONSTRAINT access_grants_length_check
    CHECK (valid_until <= created_at + interval '366 days');
CREATE INDEX access_grants_principal_idx ON access_grants (principal_membership_id);

-- The customer creates, changes and revokes grants. The partner may revoke them (when it ends the
-- relationship), never create or widen one: the API sets only revoked_at on that path.
CREATE POLICY access_grants_insert ON access_grants FOR INSERT
  WITH CHECK (customer_org_id = app.current_organization_id());
CREATE POLICY access_grants_update ON access_grants FOR UPDATE
  USING (customer_org_id = app.current_organization_id()
         OR provider_org_id = app.current_organization_id())
  WITH CHECK (customer_org_id = app.current_organization_id()
              OR provider_org_id = app.current_organization_id());
-- The person a grant names can see it, to be let in: this is what the access guard reads.
CREATE POLICY access_grants_principal ON access_grants FOR SELECT USING (
  EXISTS (
    SELECT 1 FROM organization_members m
    WHERE m.id = access_grants.principal_membership_id
      AND m.organization_id = access_grants.provider_org_id
      AND m.user_id = app.current_user_id()
      AND m.status = 'ACTIVE'
  )
);
GRANT INSERT ON access_grants TO unyzo_app;
GRANT UPDATE (actions, valid_until, revoked_at, revoked_by_user_id, updated_at)
  ON access_grants TO unyzo_app;

-- A customer that a person holds a live grant for is visible to them, for its name and status.
CREATE POLICY organizations_granted ON organizations FOR SELECT USING (
  EXISTS (
    SELECT 1 FROM access_grants g
    JOIN organization_members m ON m.id = g.principal_membership_id
    WHERE g.customer_org_id = organizations.id
      AND m.user_id = app.current_user_id()
      AND m.status = 'ACTIVE'
      AND g.revoked_at IS NULL
      AND g.valid_until > now()
  )
);

-- Set while a partner's staff act through a grant. The policies below are for the customer's own
-- people only: someone acting for a customer never sees other partners' staff or names.
CREATE FUNCTION app.acting_through_grant() RETURNS boolean
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.via_grant_id', true), '') IS NOT NULL $$;

-- A customer sees the staff of its active partners, to choose whom to grant.
CREATE POLICY organization_members_partner_staff ON organization_members FOR SELECT USING (
  NOT app.acting_through_grant() AND EXISTS (
    SELECT 1 FROM organization_relationships r
    WHERE r.provider_org_id = organization_members.organization_id
      AND r.customer_org_id = app.current_organization_id()
      AND r.status = 'ACTIVE'
  )
);
CREATE POLICY users_partner_staff ON users FOR SELECT USING (
  NOT app.acting_through_grant() AND EXISTS (
    SELECT 1 FROM organization_members m
    JOIN organization_relationships r ON r.provider_org_id = m.organization_id
    WHERE m.user_id = users.id
      AND r.customer_org_id = app.current_organization_id()
      AND r.status = 'ACTIVE'
  )
);
-- Each side of a relationship sees the other's name.
CREATE POLICY organizations_related ON organizations FOR SELECT USING (
  NOT app.acting_through_grant() AND EXISTS (
    SELECT 1 FROM organization_relationships r
    WHERE (r.provider_org_id = organizations.id AND r.customer_org_id = app.current_organization_id())
       OR (r.customer_org_id = organizations.id AND r.provider_org_id = app.current_organization_id())
  )
);

-- Audit: who acted through which grant, for which partner, kept with the customer's own log.
ALTER TABLE audit_events
  ADD COLUMN via_grant_id uuid,
  ADD COLUMN via_organization_id uuid;
