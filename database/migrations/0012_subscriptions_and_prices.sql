-- Subscriptions, contract terms and prices (ADR-015, plan D10 and D11).
--
-- Subscriptions come from Microsoft and are a stage of each sync, stored per run like the rest of the
-- snapshot. Terms and prices are entered in Unyzo, because Microsoft doesn't provide them through
-- Graph. They outlive any one sync, so they are keyed by Microsoft's stable IDs, not by run.

ALTER TABLE sync_runs DROP CONSTRAINT sync_runs_stage_check;
ALTER TABLE sync_runs ADD CONSTRAINT sync_runs_stage_check
  CHECK (stage IN ('LICENSES', 'SUBSCRIPTIONS', 'USERS', 'ACTIVITY', 'FINALIZING'));

ALTER TABLE sync_runs
  -- AVAILABLE, PERMISSION_MISSING (no Organization.Read.All) or UNAVAILABLE: as for activity.
  ADD COLUMN subscriptions_status text
    CHECK (subscriptions_status IN ('AVAILABLE', 'PERMISSION_MISSING', 'UNAVAILABLE')),
  ADD COLUMN subscription_count integer CHECK (subscription_count >= 0);

GRANT UPDATE (subscriptions_status, subscription_count) ON sync_runs TO unyzo_app;

CREATE TABLE commercial_subscriptions (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  sync_run_id uuid NOT NULL,
  -- Microsoft's subscription ID: stable across syncs, so terms entered in Unyzo attach to it.
  subscription_id uuid NOT NULL,
  commerce_subscription_id text CHECK (length(commerce_subscription_id) <= 100),
  sku_id uuid NOT NULL,
  sku_part_number text NOT NULL CHECK (length(sku_part_number) BETWEEN 1 AND 200),
  status text NOT NULL CHECK (length(status) <= 40),
  is_trial boolean NOT NULL,
  total_licenses integer NOT NULL CHECK (total_licenses >= 0),
  created_at_microsoft timestamptz,
  -- When it moves to its next status if not renewed: the renewal or expiry date.
  next_lifecycle_at timestamptz,
  UNIQUE (sync_run_id, subscription_id),
  FOREIGN KEY (organization_id, sync_run_id)
    REFERENCES sync_runs (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, connection_id)
    REFERENCES provider_connections (organization_id, id) ON DELETE CASCADE
);

-- Entered in Unyzo, per subscription. A version number guards against two people saving at once.
CREATE TABLE subscription_terms (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  subscription_id uuid NOT NULL,
  commitment text NOT NULL CHECK (commitment IN ('MONTHLY', 'ANNUAL', 'TRIENNIAL')),
  billing_frequency text NOT NULL CHECK (billing_frequency IN ('MONTHLY', 'ANNUAL', 'TRIENNIAL')),
  -- Overrides Microsoft's next lifecycle date when the contract says otherwise.
  term_end date,
  -- How many days before the term ends a change has to be made.
  notice_days integer NOT NULL DEFAULT 0 CHECK (notice_days BETWEEN 0 AND 365),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, connection_id, subscription_id),
  FOREIGN KEY (organization_id, connection_id)
    REFERENCES provider_connections (organization_id, id) ON DELETE CASCADE
);

-- Entered in Unyzo: what the organization pays per license per month, from a date until the next
-- entry for the same product. Exact decimals, never floating point (PRD DO 17, DON'T 16).
CREATE TABLE price_book_entries (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  sku_id uuid NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  unit_price_monthly numeric(14, 4) NOT NULL CHECK (unit_price_monthly >= 0),
  effective_from date NOT NULL,
  created_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- One price per product, currency and start date: periods can't overlap by construction.
  UNIQUE (organization_id, sku_id, currency, effective_from)
);
CREATE INDEX price_book_entries_lookup_idx
  ON price_book_entries (organization_id, sku_id, currency, effective_from DESC);

ALTER TABLE commercial_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE commercial_subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY commercial_subscriptions_tenant ON commercial_subscriptions
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT ON commercial_subscriptions TO unyzo_app;

ALTER TABLE subscription_terms ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscription_terms FORCE ROW LEVEL SECURITY;
CREATE POLICY subscription_terms_tenant ON subscription_terms
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT ON subscription_terms TO unyzo_app;
GRANT UPDATE (commitment, billing_frequency, term_end, notice_days, version, updated_by_user_id,
  updated_at) ON subscription_terms TO unyzo_app;

ALTER TABLE price_book_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE price_book_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY price_book_entries_tenant ON price_book_entries
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT, DELETE ON price_book_entries TO unyzo_app;
