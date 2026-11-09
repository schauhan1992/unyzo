-- Tenancy core: organizations, users, memberships, partner relationships and grants.
-- See docs/adr/ADR-002-tenancy-and-rls.md. Every tenant-owned table is ENABLE + FORCE RLS.

REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO unyzo_app;

CREATE SCHEMA app;
GRANT USAGE ON SCHEMA app TO unyzo_app;

-- current_setting(..., true) returns NULL or '' when unset, so NULLIF makes "no context" NULL.
-- A NULL context never satisfies a policy comparison: unset context means no rows.
CREATE FUNCTION app.current_organization_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.organization_id', true), '')::uuid $$;

CREATE FUNCTION app.current_user_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.user_id', true), '')::uuid $$;

CREATE FUNCTION app.current_auth_issuer() RETURNS text
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.auth_issuer', true), '') $$;

CREATE FUNCTION app.current_auth_subject() RETURNS text
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.auth_subject', true), '') $$;

CREATE TABLE organizations (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  type text NOT NULL CHECK (type IN ('BUSINESS', 'MSP', 'RESELLER', 'DISTRIBUTOR')),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  country_code text NOT NULL CHECK (country_code ~ '^[A-Z]{2}$'),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Email is contact data, not identity: it is deliberately not unique and is never used to link
-- accounts. Identity is (issuer, subject) in external_identities.
CREATE TABLE users (
  id uuid PRIMARY KEY,
  email text NOT NULL CHECK (position('@' IN email) > 1),
  display_name text NOT NULL CHECK (length(btrim(display_name)) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE external_identities (
  issuer text NOT NULL CHECK (length(issuer) > 0),
  subject text NOT NULL CHECK (length(subject) > 0),
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (issuer, subject)
);
CREATE INDEX external_identities_user_id_idx ON external_identities (user_id);

CREATE TABLE organization_members (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations (id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'REMOVED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);
CREATE UNIQUE INDEX organization_members_current_uq
  ON organization_members (organization_id, user_id)
  WHERE status <> 'REMOVED';
CREATE INDEX organization_members_user_id_idx ON organization_members (user_id);

-- Partner relationships: a relationship never transfers ownership and grants nothing by itself.
CREATE TABLE organization_relationships (
  id uuid PRIMARY KEY,
  provider_org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE RESTRICT,
  customer_org_id uuid NOT NULL REFERENCES organizations (id) ON DELETE RESTRICT,
  type text NOT NULL CHECK (type IN ('MSP', 'RESELLER', 'DISTRIBUTOR')),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACTIVE', 'REVOKED')),
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (provider_org_id <> customer_org_id),
  UNIQUE (id, provider_org_id, customer_org_id)
);
CREATE UNIQUE INDEX organization_relationships_current_uq
  ON organization_relationships (provider_org_id, customer_org_id, type)
  WHERE status <> 'REVOKED';
CREATE INDEX organization_relationships_customer_idx
  ON organization_relationships (customer_org_id);

-- Principal, customer, resources, actions, validity, provenance and revocation (PRD 3.1).
-- The composite FKs make it impossible to grant to a member outside the provider org, or to attach
-- a grant to a relationship between different organizations.
CREATE TABLE access_grants (
  id uuid PRIMARY KEY,
  relationship_id uuid NOT NULL,
  provider_org_id uuid NOT NULL,
  customer_org_id uuid NOT NULL,
  principal_membership_id uuid NOT NULL,
  actions text[] NOT NULL CHECK (cardinality(actions) > 0),
  resources jsonb NOT NULL DEFAULT '[]'::jsonb,
  valid_until timestamptz NOT NULL,
  granted_by_user_id uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (relationship_id, provider_org_id, customer_org_id)
    REFERENCES organization_relationships (id, provider_org_id, customer_org_id) ON DELETE RESTRICT,
  FOREIGN KEY (provider_org_id, principal_membership_id)
    REFERENCES organization_members (organization_id, id) ON DELETE RESTRICT
);
CREATE INDEX access_grants_customer_idx ON access_grants (customer_org_id);
CREATE INDEX access_grants_provider_idx ON access_grants (provider_org_id);
CREATE INDEX access_grants_relationship_idx ON access_grants (relationship_id);

ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
CREATE POLICY organizations_select ON organizations FOR SELECT USING (
  id = app.current_organization_id()
  OR EXISTS (
    SELECT 1 FROM organization_members m
    WHERE m.organization_id = organizations.id
      AND m.user_id = app.current_user_id()
      AND m.status = 'ACTIVE'
  )
);
CREATE POLICY organizations_insert ON organizations FOR INSERT
  WITH CHECK (id = app.current_organization_id());
GRANT SELECT, INSERT ON organizations TO unyzo_app;

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
CREATE POLICY users_select ON users FOR SELECT USING (
  id = app.current_user_id()
  OR EXISTS (
    SELECT 1 FROM organization_members m
    WHERE m.user_id = users.id AND m.organization_id = app.current_organization_id()
  )
);
GRANT SELECT ON users TO unyzo_app;

ALTER TABLE external_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_identities FORCE ROW LEVEL SECURITY;
CREATE POLICY external_identities_select ON external_identities FOR SELECT USING (
  issuer = app.current_auth_issuer() AND subject = app.current_auth_subject()
);
GRANT SELECT ON external_identities TO unyzo_app;

ALTER TABLE organization_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_members FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_members_select ON organization_members FOR SELECT USING (
  organization_id = app.current_organization_id() OR user_id = app.current_user_id()
);
CREATE POLICY organization_members_insert ON organization_members FOR INSERT
  WITH CHECK (organization_id = app.current_organization_id());
CREATE POLICY organization_members_update ON organization_members FOR UPDATE
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT ON organization_members TO unyzo_app;
GRANT UPDATE (status, updated_at) ON organization_members TO unyzo_app;

-- Read-only to the application in this slice: writes arrive with the Phase 3 approval flow.
ALTER TABLE organization_relationships ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_relationships FORCE ROW LEVEL SECURITY;
CREATE POLICY organization_relationships_select ON organization_relationships FOR SELECT USING (
  provider_org_id = app.current_organization_id()
  OR customer_org_id = app.current_organization_id()
);
GRANT SELECT ON organization_relationships TO unyzo_app;

ALTER TABLE access_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE access_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY access_grants_select ON access_grants FOR SELECT USING (
  provider_org_id = app.current_organization_id()
  OR customer_org_id = app.current_organization_id()
);
GRANT SELECT ON access_grants TO unyzo_app;
