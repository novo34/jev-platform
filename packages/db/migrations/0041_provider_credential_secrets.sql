-- PLT-032: encrypted material lives apart from credential metadata. Existing rows are moved,
-- not re-encrypted, so stored credentials keep working without being typed again.
-- A credential saved by the running API between the copy and the UPDATE below would be lost.
LOCK TABLE provider_credentials IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE provider_credential_secrets (
  organization_id UUID NOT NULL,
  provider TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  auth_tag TEXT NOT NULL,
  -- Fingerprint of the encryption key used; NULL = saved before this migration.
  key_id TEXT,
  PRIMARY KEY (organization_id, provider),
  FOREIGN KEY (organization_id, provider)
    REFERENCES provider_credentials (organization_id, provider) ON DELETE CASCADE
);

INSERT INTO provider_credential_secrets (organization_id, provider, ciphertext, iv, auth_tag)
  SELECT organization_id, provider, ciphertext, iv, auth_tag FROM provider_credentials;

-- The old columns stay (nothing is dropped) but can never hold material again,
-- so code older than this migration fails closed instead of writing it here.
ALTER TABLE provider_credentials
  ALTER COLUMN ciphertext DROP NOT NULL,
  ALTER COLUMN iv DROP NOT NULL,
  ALTER COLUMN auth_tag DROP NOT NULL;
UPDATE provider_credentials SET ciphertext = NULL, iv = NULL, auth_tag = NULL;
ALTER TABLE provider_credentials ADD CONSTRAINT provider_credentials_no_material_check
  CHECK (ciphertext IS NULL AND iv IS NULL AND auth_tag IS NULL);
