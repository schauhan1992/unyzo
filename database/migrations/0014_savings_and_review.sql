-- Savings and review (ADR-020). Savings are estimated when an assessment runs, from the prices and
-- terms in force that day, and kept with the run: an assessment's figures never change afterwards.
-- Review moves each recommendation through a guarded, audited workflow. Nothing changes Microsoft 365.

CREATE TABLE savings_estimates (
  recommendation_id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- Candidate licenses × today's price. Null: no license involved has a price (PRD 7.1).
  potential_monthly numeric(18, 4) CHECK (potential_monthly >= 0),
  -- What the contract terms allow to be saved, and when. Null: the terms aren't known.
  realizable_monthly numeric(18, 4) CHECK (realizable_monthly >= 0),
  -- NOW: monthly terms, from the next bill. AT_RENEWAL: annual or three-year terms, from realization_date.
  -- NONE: no seat is freed (OPT-004). UNKNOWN: no terms entered. Never verified in Phase 2 (DON'T 06).
  billing_realization text NOT NULL
    CHECK (billing_realization IN ('NOW', 'AT_RENEWAL', 'NONE', 'UNKNOWN')),
  realization_date date,
  unpriced_licenses integer NOT NULL DEFAULT 0 CHECK (unpriced_licenses >= 0),
  -- The prices and terms used, so each figure can be explained later.
  basis jsonb NOT NULL,
  CHECK ((billing_realization = 'AT_RENEWAL') = (realization_date IS NOT NULL)),
  FOREIGN KEY (recommendation_id) REFERENCES recommendations (id) ON DELETE CASCADE
);

ALTER TABLE recommendations
  ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  ADD COLUMN status_note text CHECK (length(status_note) <= 1000),
  ADD COLUMN status_changed_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN status_changed_at timestamptz;

GRANT UPDATE (status, version, status_note, status_changed_by_user_id, status_changed_at)
  ON recommendations TO unyzo_app;

-- Every status change, in order. Append-only: the app may insert and read, never change or delete.
CREATE TABLE recommendation_status_events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  recommendation_id uuid NOT NULL REFERENCES recommendations (id) ON DELETE CASCADE,
  from_status text NOT NULL,
  to_status text NOT NULL,
  note text CHECK (length(note) <= 1000),
  changed_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX recommendation_status_events_idx
  ON recommendation_status_events (recommendation_id, changed_at);

ALTER TABLE savings_estimates ENABLE ROW LEVEL SECURITY;
ALTER TABLE savings_estimates FORCE ROW LEVEL SECURITY;
CREATE POLICY savings_estimates_tenant ON savings_estimates
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT ON savings_estimates TO unyzo_app;

ALTER TABLE recommendation_status_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE recommendation_status_events FORCE ROW LEVEL SECURITY;
CREATE POLICY recommendation_status_events_tenant ON recommendation_status_events
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT ON recommendation_status_events TO unyzo_app;
