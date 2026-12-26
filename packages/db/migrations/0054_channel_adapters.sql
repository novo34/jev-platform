-- PLT-026/027: Telegram and WhatsApp channels. A link ties one provider account to one user; a code to create
-- it is stored only as a hash; the inbox deduplicates provider messages and survives a crash. Proposals reuse
-- command_proposals (session_id = link id). Forward-only; grants in provision-runtime-role.sql.
CREATE TABLE channel_link_codes (
  code_hash TEXT PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id),
  user_id UUID NOT NULL REFERENCES users(id),
  channel TEXT NOT NULL,
  -- Default project of the link, if the person chose one.
  project_id UUID REFERENCES projects(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  CONSTRAINT channel_link_codes_channel_check CHECK (channel IN ('TELEGRAM', 'WHATSAPP')),
  CONSTRAINT channel_link_codes_hash_check CHECK (code_hash ~ '^[a-f0-9]{64}$')
);
CREATE TABLE channel_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id),
  user_id UUID NOT NULL REFERENCES users(id),
  channel TEXT NOT NULL,
  external_id TEXT NOT NULL,
  project_id UUID REFERENCES projects(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  CONSTRAINT channel_links_channel_check CHECK (channel IN ('TELEGRAM', 'WHATSAPP'))
);
CREATE UNIQUE INDEX channel_links_account ON channel_links (channel, external_id) WHERE revoked_at IS NULL;
CREATE UNIQUE INDEX channel_links_user ON channel_links (channel, user_id) WHERE revoked_at IS NULL;
CREATE TABLE channel_messages (
  channel TEXT NOT NULL,
  -- Telegram update_id or WhatsApp message id: the primary key is what makes a redelivery harmless.
  message_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  -- Erased once processed. A link code is kept only as its hash and a pasted credential is not kept.
  payload JSONB,
  received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  locked_until TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0,
  processed_at TIMESTAMPTZ,
  PRIMARY KEY (channel, message_id),
  CONSTRAINT channel_messages_channel_check CHECK (channel IN ('TELEGRAM', 'WHATSAPP'))
);
CREATE INDEX channel_messages_pending ON channel_messages (received_at) WHERE processed_at IS NULL;
