-- PLT-024: proposals of the Command Center. What a person was shown is what may run, once, before it
-- expires, by the same user, session and organization. Forward-only; grants in provision-runtime-role.sql.
CREATE TABLE command_proposals (
  id UUID PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id),
  user_id UUID NOT NULL REFERENCES users(id),
  -- No foreign key: signing out deletes the session row.
  session_id UUID NOT NULL,
  project_id UUID REFERENCES projects(id),
  action TEXT NOT NULL,
  params JSONB NOT NULL,
  fingerprint TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ
);
