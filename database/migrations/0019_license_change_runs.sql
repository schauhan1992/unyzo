-- Running approved license changes (ADR-027, Phase 3 slice 5, decisions D39 to D41). A person starts a
-- run; the worker changes one user at a time in Microsoft and reads each change back.

-- Statuses after approval: RUNNING, then COMPLETED, PARTLY_DONE or FAILED. A finished request that
-- isn't completed can be closed, which frees its users without pretending it was cancelled.
ALTER TABLE license_change_requests
  DROP CONSTRAINT license_change_requests_status_check,
  ADD CONSTRAINT license_change_requests_status_check CHECK (status IN (
    'AWAITING_APPROVAL', 'REFUSED', 'APPROVED', 'EXPIRED', 'REJECTED', 'CANCELLED',
    'RUNNING', 'COMPLETED', 'PARTLY_DONE', 'FAILED')),
  DROP CONSTRAINT license_change_requests_check5,
  ADD CONSTRAINT license_change_requests_approved_check CHECK (
    status NOT IN ('APPROVED', 'EXPIRED', 'RUNNING', 'COMPLETED', 'PARTLY_DONE', 'FAILED')
    OR approved_at IS NOT NULL),
  DROP CONSTRAINT license_change_requests_check6,
  ADD CONSTRAINT license_change_requests_closed_check CHECK (
    (status NOT IN ('REJECTED', 'CANCELLED') OR closed_at IS NOT NULL)
    AND (closed_at IS NULL OR status IN ('REJECTED', 'CANCELLED', 'PARTLY_DONE', 'FAILED'))),
  ADD COLUMN run_by_user_id uuid REFERENCES users (id) ON DELETE RESTRICT,
  ADD COLUMN run_started_at timestamptz,
  ADD COLUMN finished_at timestamptz,
  ADD CONSTRAINT license_change_requests_run_check CHECK (
    (run_by_user_id IS NULL) = (run_started_at IS NULL)
    AND (status NOT IN ('RUNNING', 'COMPLETED', 'PARTLY_DONE', 'FAILED') OR run_started_at IS NOT NULL)
    AND ((status IN ('COMPLETED', 'PARTLY_DONE', 'FAILED')) = (finished_at IS NOT NULL)));
GRANT UPDATE (run_by_user_id, run_started_at, finished_at) ON license_change_requests TO unyzo_app;

-- Each line's progress. NOT_RUN until a run starts; SKIPPED when the dry run refused it. QUEUED and
-- RUNNING carry a lease like sync runs (ADR-011). run_step says how far a line got, so a line found
-- mid-write after a crash is read back, never written blindly (AT-015).
ALTER TABLE license_change_lines
  ADD COLUMN run_status text NOT NULL DEFAULT 'NOT_RUN'
    CHECK (run_status IN ('NOT_RUN', 'SKIPPED', 'QUEUED', 'RUNNING', 'DONE', 'FAILED')),
  ADD COLUMN run_step text NOT NULL DEFAULT 'CHECK'
    CHECK (run_step IN ('CHECK', 'WRITING')),
  ADD COLUMN run_error text CHECK (run_error ~ '^[A-Za-z_]{1,80}$'),
  ADD COLUMN run_attempts integer NOT NULL DEFAULT 0 CHECK (run_attempts >= 0),
  ADD COLUMN available_at timestamptz,
  ADD COLUMN locked_until timestamptz,
  ADD COLUMN claim_token uuid,
  ADD COLUMN finished_at timestamptz,
  ADD CONSTRAINT license_change_lines_failure_check
    CHECK ((run_status = 'FAILED') = (run_error IS NOT NULL)),
  ADD CONSTRAINT license_change_lines_finished_state_check
    CHECK ((run_status IN ('DONE', 'FAILED')) = (finished_at IS NOT NULL));
CREATE INDEX license_change_lines_due_idx ON license_change_lines (available_at)
  WHERE run_status IN ('QUEUED', 'RUNNING');
GRANT UPDATE (run_status, run_step, run_error, run_attempts, available_at, locked_until,
  claim_token, finished_at) ON license_change_lines TO unyzo_app;

-- The worker claims due lines across organizations, and nothing else: it reads and writes customer
-- data only in each request's tenant context, through unyzo_app.
CREATE POLICY license_change_lines_worker ON license_change_lines TO unyzo_worker
  USING (true) WITH CHECK (true);
GRANT SELECT ON license_change_lines TO unyzo_worker;
GRANT UPDATE (run_status, run_attempts, locked_until, claim_token) ON license_change_lines
  TO unyzo_worker;
CREATE POLICY license_change_requests_worker_read ON license_change_requests FOR SELECT
  TO unyzo_worker USING (true);
GRANT SELECT (id, organization_id, connection_id, status, run_by_user_id)
  ON license_change_requests TO unyzo_worker;
