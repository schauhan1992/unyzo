-- The usage-profile rule, OPT-009 (ADR-022): premium-plan users whose recorded activity is only mail,
-- or mail plus Teams. Review only. Nothing here changes Microsoft 365.

-- The platform default for OPT-009's window (decision D18), set by Unyzo's operators. One row, which
-- every request may read. Inserted before row-level security is forced, as for feature_flags.
CREATE TABLE platform_optimization_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  mail_only_days integer NOT NULL DEFAULT 90 CHECK (mail_only_days BETWEEN 14 AND 180),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO platform_optimization_settings (id) VALUES (true);

ALTER TABLE platform_optimization_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_optimization_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_optimization_settings_select ON platform_optimization_settings FOR SELECT
  USING (true);
CREATE POLICY platform_optimization_settings_update ON platform_optimization_settings FOR UPDATE
  USING (app.has_platform_permission('platform.feature.manage'))
  WITH CHECK (app.has_platform_permission('platform.feature.manage'));
GRANT SELECT ON platform_optimization_settings TO unyzo_app;
GRANT UPDATE (mail_only_days, version, updated_by_user_id, updated_at)
  ON platform_optimization_settings TO unyzo_app;

-- An organization's own window, overriding the platform default. Null: use the platform default.
ALTER TABLE optimization_policies
  ADD COLUMN mail_only_days integer CHECK (mail_only_days BETWEEN 14 AND 180);
GRANT UPDATE (mail_only_days) ON optimization_policies TO unyzo_app;

-- The window an assessment used, fixed at the time. Null for assessments from before OPT-009.
ALTER TABLE optimization_runs
  ADD COLUMN mail_only_days integer CHECK (mail_only_days BETWEEN 14 AND 180);

-- OPT-009's possible saving (D20): shown, but never potential or realizable until someone confirms it.
ALTER TABLE savings_estimates DROP CONSTRAINT savings_estimates_billing_realization_check;
ALTER TABLE savings_estimates ADD CONSTRAINT savings_estimates_billing_realization_check
  CHECK (billing_realization IN ('NOW', 'AT_RENEWAL', 'NONE', 'UNKNOWN', 'UNCONFIRMED'));
