-- The optimization engine (ADR-016): deterministic rules over one sync snapshot, run on request.
-- Every run records exactly what it used, so each recommendation can be explained later (PRD 7.1).

-- Per organization: how many days without activity counts as inactive (PRD OPT-002).
CREATE TABLE optimization_policies (
  organization_id uuid PRIMARY KEY REFERENCES organizations (id) ON DELETE CASCADE,
  inactive_days integer NOT NULL DEFAULT 90 CHECK (inactive_days IN (30, 60, 90)),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE optimization_runs (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  -- The snapshot the rules read. Purging that snapshot (ADR-010, D7) removes its runs too.
  sync_run_id uuid NOT NULL,
  requested_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  -- What the run used, fixed at the time: the policy, and how current the activity was.
  inactive_days integer NOT NULL CHECK (inactive_days IN (30, 60, 90)),
  activity_status text,
  activity_report_date date,
  -- Each rule's code and version, such as {"OPT-001": 1}.
  rule_versions jsonb NOT NULL,
  recommendation_count integer NOT NULL CHECK (recommendation_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, sync_run_id)
    REFERENCES sync_runs (organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, connection_id)
    REFERENCES provider_connections (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX optimization_runs_connection_idx
  ON optimization_runs (organization_id, connection_id, created_at DESC);

CREATE TABLE recommendations (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  optimization_run_id uuid NOT NULL,
  rule_code text NOT NULL CHECK (rule_code ~ '^OPT-[0-9]{3}$'),
  rule_version integer NOT NULL CHECK (rule_version >= 1),
  -- USER: one user. SKU: one product. CONNECTION: the whole tenant, such as missing evidence.
  target_type text NOT NULL CHECK (target_type IN ('USER', 'SKU', 'CONNECTION')),
  provider_user_object_id uuid,
  sku_id uuid,
  -- Licenses the recommendation concerns. For OPT-004 this is 0: Microsoft counts one per user.
  seats integer NOT NULL CHECK (seats >= 0),
  confidence text NOT NULL CHECK (confidence IN ('LOW', 'MEDIUM', 'HIGH')),
  risk text NOT NULL CHECK (risk IN ('LOW', 'MEDIUM', 'HIGH')),
  -- Slice 4 adds the review workflow. Every recommendation starts NEW.
  status text NOT NULL DEFAULT 'NEW'
    CHECK (status IN ('NEW', 'REVIEW', 'APPROVED', 'REJECTED', 'APPLIED')),
  -- Facts the rule relied on, as [{"label": "...", "value": "..."}], and why acting needs care.
  evidence jsonb NOT NULL,
  blocking_reasons text[] NOT NULL DEFAULT '{}',
  -- For ordering a long list: the user's or product's name.
  sort_key text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((target_type = 'USER') = (provider_user_object_id IS NOT NULL)),
  CHECK (target_type <> 'SKU' OR sku_id IS NOT NULL),
  FOREIGN KEY (organization_id, optimization_run_id)
    REFERENCES optimization_runs (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX recommendations_listing_idx
  ON recommendations (optimization_run_id, rule_code, sort_key, id);

ALTER TABLE optimization_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE optimization_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY optimization_policies_tenant ON optimization_policies
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT ON optimization_policies TO unyzo_app;
GRANT UPDATE (inactive_days, version, updated_by_user_id, updated_at)
  ON optimization_policies TO unyzo_app;

ALTER TABLE optimization_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE optimization_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY optimization_runs_tenant ON optimization_runs
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT ON optimization_runs TO unyzo_app;

ALTER TABLE recommendations ENABLE ROW LEVEL SECURITY;
ALTER TABLE recommendations FORCE ROW LEVEL SECURITY;
CREATE POLICY recommendations_tenant ON recommendations
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT ON recommendations TO unyzo_app;
