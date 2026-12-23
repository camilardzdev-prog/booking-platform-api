-- 003_registrations: accounts are created only after the email owner confirms a token
CREATE TABLE registrations (
  email      text PRIMARY KEY CHECK (email = lower(email)),
  token_hash text NOT NULL UNIQUE,
  sent_at    timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
