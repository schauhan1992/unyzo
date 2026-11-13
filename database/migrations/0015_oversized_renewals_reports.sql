-- Oversized plans, renewals and reports (ADR-021). Nothing here changes Microsoft 365.

-- Each product's service plans (its features), from the same subscribedSkus call, so OPT-005 can tell
-- which premium features a user has turned on: [{"id", "name", "appliesTo", "provisioningStatus"}].
-- Empty for snapshots synced before this slice: OPT-005 then finds nothing, rather than guessing.
ALTER TABLE tenant_skus ADD COLUMN service_plans jsonb NOT NULL DEFAULT '[]'
  CHECK (jsonb_typeof(service_plans) = 'array');

-- OPT-006 is about one subscription, so a recommendation can now target one.
ALTER TABLE recommendations ADD COLUMN subscription_id uuid;
ALTER TABLE recommendations DROP CONSTRAINT recommendations_target_type_check;
ALTER TABLE recommendations ADD CONSTRAINT recommendations_target_type_check
  CHECK (target_type IN ('USER', 'SKU', 'SUBSCRIPTION', 'CONNECTION'));
ALTER TABLE recommendations ADD CONSTRAINT recommendations_subscription_target_check
  CHECK ((target_type = 'SUBSCRIPTION') = (subscription_id IS NOT NULL));

-- Sign-off (decision D16): who signed an assessment, when, and the totals they signed. Once set, the
-- assessment's decisions are locked; approved items can still be marked done.
ALTER TABLE optimization_runs
  ADD COLUMN signed_off_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN signed_off_at timestamptz,
  ADD COLUMN sign_off_totals jsonb,
  ADD CONSTRAINT optimization_runs_sign_off_check
    CHECK ((signed_off_at IS NULL) = (sign_off_totals IS NULL));
GRANT UPDATE (signed_off_by_user_id, signed_off_at, sign_off_totals)
  ON optimization_runs TO unyzo_app;

-- What the organization plans to do when a subscription renews (decision D14). A record for people:
-- Unyzo doesn't act on it. One per subscription, version-guarded like the terms.
CREATE TABLE renewal_decisions (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  -- Microsoft's subscription ID: stable across syncs, like subscription_terms.
  subscription_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('RENEW', 'REDUCE', 'CANCEL')),
  -- REDUCE only: how many licenses to keep.
  target_licenses integer CHECK (target_licenses >= 0),
  note text CHECK (length(note) <= 1000),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((decision = 'REDUCE') = (target_licenses IS NOT NULL)),
  UNIQUE (organization_id, connection_id, subscription_id),
  FOREIGN KEY (organization_id, connection_id)
    REFERENCES provider_connections (organization_id, id) ON DELETE CASCADE
);

ALTER TABLE renewal_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE renewal_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY renewal_decisions_tenant ON renewal_decisions
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT ON renewal_decisions TO unyzo_app;
GRANT UPDATE (decision, target_licenses, note, version, updated_by_user_id, updated_at)
  ON renewal_decisions TO unyzo_app;
