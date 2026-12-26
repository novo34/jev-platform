-- PLT-028: generated or edited images and the one human decision about each. Both append-only: an image
-- never changes and a decision is never rewritten. Forward-only; 0051 belongs to another branch; grants
-- in provision-runtime-role.sql.
-- shortcut: bytes live in PostgreSQL, like intake_attachments (0050); move both together.
CREATE TABLE visual_assets (
  id UUID PRIMARY KEY,
  organization_id UUID NOT NULL,
  project_id UUID NOT NULL,
  task_id UUID NOT NULL REFERENCES tasks(id),
  order_id UUID NOT NULL REFERENCES orders(id),
  source_attachment_id UUID REFERENCES intake_attachments(id),
  -- The gateway request: joins model_provider_calls and budget_reservations.
  request_id UUID NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  instructions TEXT NOT NULL,
  -- NULL: the provider answered with usage that could not be priced.
  cost_chf NUMERIC(14, 6),
  mime_type TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  content BYTEA NOT NULL,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT visual_assets_mime_check CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp')),
  CONSTRAINT visual_assets_size_check CHECK (width BETWEEN 1 AND 4096 AND height BETWEEN 1 AND 4096),
  CONSTRAINT visual_assets_content_check CHECK (size_bytes BETWEEN 1 AND 5242880
    AND octet_length(content) = size_bytes AND sha256 = encode(sha256(content), 'hex')),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);
CREATE INDEX idx_visual_assets_task ON visual_assets(task_id, created_at);

CREATE TABLE visual_asset_reviews (
  asset_id UUID PRIMARY KEY REFERENCES visual_assets(id),
  decision TEXT NOT NULL,
  actor_user_id UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT visual_asset_reviews_decision_check CHECK (decision IN ('ACCEPTED', 'REJECTED'))
);

-- The step an image was applied for, recorded when the commit is reserved: the resources of that handoff are
-- held like those of a developer run (0047), before anything is published.
ALTER TABLE github_operations ADD COLUMN handoff_id UUID REFERENCES execution_step_handoffs(id);
CREATE OR REPLACE FUNCTION jev_task_resources(p_task uuid) RETURNS SETOF text
LANGUAGE sql STABLE AS $jev$
  SELECT DISTINCT jev_resource_key(e.value)
    FROM (SELECT r.handoff_id FROM task_runs r WHERE r.task_id = p_task
          UNION
          SELECT g.handoff_id FROM github_operations g WHERE g.task_id = p_task AND g.status <> 'FAILED') used
    JOIN execution_step_handoffs h ON h.id = used.handoff_id
   CROSS JOIN LATERAL jsonb_array_elements_text(h.authorized_resources) e(value)
$jev$;
DO $jev$
BEGIN
  EXECUTE format('ALTER FUNCTION %I.jev_task_resources(uuid) SET search_path = pg_catalog, %I, pg_temp', current_schema(), current_schema());
END;
$jev$;

CREATE FUNCTION jev_immutable_visual_record()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $jev$
BEGIN
  RAISE EXCEPTION 'visual records are append-only' USING ERRCODE='23514';
END;
$jev$;
CREATE TRIGGER trg_immutable_visual_assets
BEFORE UPDATE OR DELETE ON visual_assets
FOR EACH ROW EXECUTE FUNCTION jev_immutable_visual_record();
CREATE TRIGGER trg_immutable_visual_assets_truncate
BEFORE TRUNCATE ON visual_assets
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_visual_record();
CREATE TRIGGER trg_immutable_visual_asset_reviews
BEFORE UPDATE OR DELETE ON visual_asset_reviews
FOR EACH ROW EXECUTE FUNCTION jev_immutable_visual_record();
CREATE TRIGGER trg_immutable_visual_asset_reviews_truncate
BEFORE TRUNCATE ON visual_asset_reviews
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_visual_record();
