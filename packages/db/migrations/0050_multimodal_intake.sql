-- PLT-025: attachments of a Multimodal Intake order. Append-only: what was sent, and with which role,
-- never changes. Forward-only; grants in provision-runtime-role.sql. Kinds and roles are those of
-- Foundation schemas/intake-message.schema.json.
-- shortcut: bytes live in PostgreSQL (staging backs up the database and has no object store); move them
-- to an object store when the quotas of apps/api/src/intake.ts must grow or the backups get too slow.
CREATE TABLE intake_attachments (
  id UUID PRIMARY KEY,
  organization_id UUID NOT NULL,
  project_id UUID NOT NULL,
  order_id UUID NOT NULL REFERENCES orders(id),
  position SMALLINT NOT NULL,
  kind TEXT NOT NULL,
  role TEXT NOT NULL,
  -- upload://<id> for stored bytes, the https URL for a link (never fetched by the server).
  source TEXT NOT NULL,
  filename TEXT,
  mime_type TEXT,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT,
  content BYTEA,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT intake_attachments_kind_check CHECK (kind IN ('IMAGE', 'SCREENSHOT', 'FILE', 'LINK')),
  CONSTRAINT intake_attachments_role_check CHECK (role IN
    ('CURRENT_BASE', 'EDIT_TARGET', 'STYLE_REFERENCE', 'DESIRED_RESULT', 'REQUIREMENT_DOCUMENT')),
  CONSTRAINT intake_attachments_content_check CHECK (COALESCE(
    CASE WHEN kind = 'LINK' THEN content IS NULL AND sha256 IS NULL AND size_bytes = 0 AND source LIKE 'https://%'
    ELSE size_bytes BETWEEN 1 AND 5242880 AND octet_length(content) = size_bytes
      AND sha256 = encode(sha256(content), 'hex') AND source = 'upload://' || id::text
      AND filename IS NOT NULL AND mime_type IS NOT NULL END, FALSE)),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id),
  UNIQUE (order_id, position)
);
CREATE INDEX idx_intake_attachments_quota ON intake_attachments(organization_id, project_id) INCLUDE (size_bytes);

CREATE FUNCTION jev_immutable_intake_attachment()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $jev$
BEGIN
  RAISE EXCEPTION 'intake attachments are append-only' USING ERRCODE='23514';
END;
$jev$;
CREATE TRIGGER trg_immutable_intake_attachments
BEFORE UPDATE OR DELETE ON intake_attachments
FOR EACH ROW EXECUTE FUNCTION jev_immutable_intake_attachment();
CREATE TRIGGER trg_immutable_intake_attachments_truncate
BEFORE TRUNCATE ON intake_attachments
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_intake_attachment();
