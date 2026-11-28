-- Subscription reconciliation (ADR-028, Phase 3 slice 5b, decisions D43 to D46). The differences are
-- worked out live (D45); only people's marks on them are stored here.

-- D44: an item marked Resolved or Expected, with a note. `fingerprint` is the figures it was marked
-- against: when they change, the mark no longer applies and the item shows again.
CREATE TABLE reconciliation_marks (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  item_key text NOT NULL CHECK (item_key ~ '^[A-Z_]{1,40}:[0-9a-f-]{36}$'),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  mark text NOT NULL CHECK (mark IN ('RESOLVED', 'EXPECTED')),
  note text NOT NULL CHECK (length(note) BETWEEN 1 AND 1000),
  marked_by_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  marked_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, connection_id, item_key),
  FOREIGN KEY (organization_id, connection_id)
    REFERENCES provider_connections (organization_id, id) ON DELETE CASCADE
);

ALTER TABLE reconciliation_marks ENABLE ROW LEVEL SECURITY;
ALTER TABLE reconciliation_marks FORCE ROW LEVEL SECURITY;
CREATE POLICY reconciliation_marks_tenant ON reconciliation_marks
  USING (organization_id = app.current_organization_id())
  WITH CHECK (organization_id = app.current_organization_id());
GRANT SELECT, INSERT, DELETE ON reconciliation_marks TO unyzo_app;
GRANT UPDATE (fingerprint, mark, note, marked_by_user_id, marked_at) ON reconciliation_marks
  TO unyzo_app;
