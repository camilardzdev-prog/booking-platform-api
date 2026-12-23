-- 004_password_resets: emailed reset codes and session revocation
ALTER TABLE users ADD COLUMN session_version integer NOT NULL DEFAULT 0;
CREATE TABLE password_resets (
  user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  sent_at    timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
