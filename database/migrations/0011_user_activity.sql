-- User activity from Microsoft 365 usage reports (ADR-014, plan D9). Read as a stage of each sync,
-- after users, and stored per run like the rest of the snapshot. Activity is secondary: when it can't
-- be read, the run still completes and says why, so a rule can report insufficient evidence instead
-- of guessing (PRD OPT-008, DON'T 09).

ALTER TABLE sync_runs DROP CONSTRAINT sync_runs_stage_check;
ALTER TABLE sync_runs ADD CONSTRAINT sync_runs_stage_check
  CHECK (stage IN ('LICENSES', 'USERS', 'ACTIVITY', 'FINALIZING'));

ALTER TABLE sync_runs
  -- AVAILABLE: rows matched to users. CONCEALED: the tenant hides names in reports, so no row can be
  -- matched. PERMISSION_MISSING: Reports.Read.All isn't granted. UNAVAILABLE: Microsoft failed.
  ADD COLUMN activity_status text
    CHECK (activity_status IN ('AVAILABLE', 'CONCEALED', 'PERMISSION_MISSING', 'UNAVAILABLE')),
  -- The report's own "Report Refresh Date": how current the activity is, usually a day or two old.
  ADD COLUMN activity_report_date date,
  ADD COLUMN activity_rows integer CHECK (activity_rows >= 0),
  ADD COLUMN activity_matched integer CHECK (activity_matched >= 0),
  ADD COLUMN activity_concealed integer CHECK (activity_concealed >= 0);

GRANT UPDATE (activity_status, activity_report_date, activity_rows, activity_matched,
  activity_concealed) ON sync_runs TO unyzo_app;

CREATE TABLE user_activity_snapshots (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  sync_run_id uuid NOT NULL,
  user_object_id uuid NOT NULL,
  report_refresh_date date NOT NULL,
  -- Null: the report lists the user, with no activity in that workload during its period.
  exchange_last_activity date,
  onedrive_last_activity date,
  sharepoint_last_activity date,
  teams_last_activity date,
  yammer_last_activity date,
  skype_last_activity date,
  last_activity date GENERATED ALWAYS AS (GREATEST(exchange_last_activity, onedrive_last_activity,
    sharepoint_last_activity, teams_last_activity, yammer_last_activity, skype_last_activity)) STORED,
  UNIQUE (sync_run_id, user_object_id),
  FOREIGN KEY (organization_id, sync_run_id, user_object_id)
    REFERENCES provider_users (organization_id, sync_run_id, object_id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, connection_id)
    REFERENCES provider_connections (organization_id, id) ON DELETE CASCADE
);

ALTER TABLE user_activity_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_activity_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY user_activity_snapshots_tenant ON user_activity_snapshots
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT ON user_activity_snapshots TO unyzo_app;
