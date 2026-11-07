-- Application sessions (ADR-004). Only a hash of the session token is stored, and a row is visible
-- only to a caller presenting that exact hash, so sessions cannot be listed or enumerated.

CREATE FUNCTION app.current_session_token_hash() RETURNS text
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.session_token_hash', true), '') $$;

-- Lets a session's identity be tied to its user by a composite foreign key.
ALTER TABLE external_identities
  ADD CONSTRAINT external_identities_identity_user_uq UNIQUE (issuer, subject, user_id);

CREATE TABLE sessions (
  id uuid PRIMARY KEY,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  user_id uuid NOT NULL,
  issuer text NOT NULL,
  subject text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK (expires_at > created_at),
  FOREIGN KEY (issuer, subject, user_id)
    REFERENCES external_identities (issuer, subject, user_id) ON DELETE CASCADE
);
CREATE INDEX sessions_user_id_idx ON sessions (user_id);
CREATE INDEX sessions_expires_at_idx ON sessions (expires_at);

ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY sessions_select ON sessions FOR SELECT
  USING (token_hash = app.current_session_token_hash());
CREATE POLICY sessions_insert ON sessions FOR INSERT
  WITH CHECK (user_id = app.current_user_id());
CREATE POLICY sessions_revoke ON sessions FOR UPDATE
  USING (token_hash = app.current_session_token_hash())
  WITH CHECK (token_hash = app.current_session_token_hash());
GRANT SELECT, INSERT ON sessions TO unyzo_app;
GRANT UPDATE (revoked_at) ON sessions TO unyzo_app;
