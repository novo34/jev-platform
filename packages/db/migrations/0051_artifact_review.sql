-- PLT-043: artifact reviews and living documentation. Forward-only and additive. No GRANT is issued
-- here (privileges live in provision-runtime-role.sql). Only what is not versioned elsewhere is stored:
-- document content, comments, decisions and documentation impacts. Plans (execution_blueprints) and
-- evidence (finished verification runs) are read from their own tables.

CREATE TABLE artifact_revisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  project_id UUID NOT NULL,
  document_id UUID NOT NULL,
  revision INTEGER NOT NULL,
  -- Only used by the foreign key below: revision N needs N-1 of the same document and kind.
  previous_revision INTEGER GENERATED ALWAYS AS (CASE WHEN revision > 1 THEN revision - 1 END) STORED,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT artifact_revisions_kind_check CHECK (kind IN ('PRD', 'SPEC', 'ROADMAP', 'ADR')),
  CONSTRAINT artifact_revisions_text_check CHECK (
    revision >= 1 AND length(title) BETWEEN 1 AND 200 AND length(content) BETWEEN 1 AND 200000),
  CONSTRAINT artifact_revisions_sha_check CHECK (content_sha256 = encode(sha256(convert_to(content, 'UTF8')), 'hex')),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id),
  UNIQUE (document_id, revision),
  UNIQUE (project_id, document_id, kind, revision),
  FOREIGN KEY (project_id, document_id, kind, previous_revision)
    REFERENCES artifact_revisions(project_id, document_id, kind, revision)
);

-- artifact_id is "document:<id>", "plan:<blueprint_id>" or "evidence:<task_id>". A resolution is another
-- row that names the comment it resolves: nothing is updated.
CREATE TABLE artifact_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  project_id UUID NOT NULL,
  artifact_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  content_sha256 TEXT NOT NULL,
  selector TEXT NOT NULL,
  body TEXT NOT NULL,
  resolves_id UUID UNIQUE,
  author_id UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT artifact_comments_ref_check CHECK (artifact_id ~ '^(document|plan|evidence):[0-9a-f-]{36}$'
    AND revision >= 1 AND content_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT artifact_comments_text_check CHECK (
    length(selector) BETWEEN 1 AND 500 AND length(body) BETWEEN 1 AND 5000),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id),
  UNIQUE (project_id, artifact_id, id),
  FOREIGN KEY (project_id, artifact_id, resolves_id) REFERENCES artifact_comments(project_id, artifact_id, id)
);
CREATE INDEX idx_artifact_comments_artifact ON artifact_comments(project_id, artifact_id, created_at, id);

-- One decision per revision: changing it needs a new revision, and concurrent reviewers cannot both win.
CREATE TABLE artifact_decisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  project_id UUID NOT NULL,
  artifact_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  content_sha256 TEXT NOT NULL,
  decision TEXT NOT NULL,
  reason TEXT NOT NULL,
  decided_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT artifact_decisions_ref_check CHECK (artifact_id ~ '^(document|plan|evidence):[0-9a-f-]{36}$'
    AND revision >= 1 AND content_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT artifact_decisions_decision_check CHECK (decision IN ('APPROVE', 'REQUEST_CHANGES', 'REJECT')),
  CONSTRAINT artifact_decisions_reason_check CHECK (
    length(reason) <= 5000 AND (decision = 'APPROVE' OR reason ~ '[^[:space:]]')),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id),
  UNIQUE (project_id, artifact_id, revision)
);

-- document is exactly Foundation's DocumentationImpact; its change_id is the task.
CREATE TABLE documentation_impacts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  project_id UUID NOT NULL,
  task_id UUID NOT NULL REFERENCES tasks(id),
  severity TEXT NOT NULL,
  document JSONB NOT NULL,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT documentation_impacts_severity_check CHECK (severity IN ('CRITICAL', 'NON_CRITICAL')),
  CONSTRAINT documentation_impacts_document_check CHECK (COALESCE(
    document ->> 'change_id' = task_id::text
    AND jsonb_typeof(document -> 'affected_artifacts') = 'array'
    AND jsonb_typeof(document -> 'required_updates') = 'array'
    AND jsonb_typeof(document -> 'optional_updates') = 'array'
    AND jsonb_typeof(document -> 'no_change_rationale') = 'array'
    AND jsonb_typeof(document -> 'trace_links') = 'array'
    AND jsonb_typeof(document -> 'drift_findings') = 'array',
    false
  )),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);
CREATE INDEX idx_documentation_impacts_task ON documentation_impacts(task_id);
CREATE INDEX idx_documentation_impacts_project ON documentation_impacts(project_id, created_at DESC, id DESC);

CREATE TABLE documentation_impact_resolutions (
  impact_id UUID PRIMARY KEY REFERENCES documentation_impacts(id),
  outcome TEXT NOT NULL,
  reason TEXT NOT NULL,
  resolved_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT documentation_impact_resolutions_check CHECK (
    outcome IN ('RESOLVED', 'ACCEPTED') AND length(reason) <= 5000 AND reason ~ '[^[:space:]]')
);

CREATE FUNCTION jev_immutable_artifact_record()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $jev$
BEGIN
  RAISE EXCEPTION 'artifact review records are append-only' USING ERRCODE='23514';
END;
$jev$;
CREATE TRIGGER trg_immutable_artifact_revisions
BEFORE UPDATE OR DELETE ON artifact_revisions
FOR EACH ROW EXECUTE FUNCTION jev_immutable_artifact_record();
CREATE TRIGGER trg_immutable_artifact_revisions_truncate
BEFORE TRUNCATE ON artifact_revisions
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_artifact_record();
CREATE TRIGGER trg_immutable_artifact_comments
BEFORE UPDATE OR DELETE ON artifact_comments
FOR EACH ROW EXECUTE FUNCTION jev_immutable_artifact_record();
CREATE TRIGGER trg_immutable_artifact_comments_truncate
BEFORE TRUNCATE ON artifact_comments
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_artifact_record();
CREATE TRIGGER trg_immutable_artifact_decisions
BEFORE UPDATE OR DELETE ON artifact_decisions
FOR EACH ROW EXECUTE FUNCTION jev_immutable_artifact_record();
CREATE TRIGGER trg_immutable_artifact_decisions_truncate
BEFORE TRUNCATE ON artifact_decisions
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_artifact_record();
CREATE TRIGGER trg_immutable_documentation_impacts
BEFORE UPDATE OR DELETE ON documentation_impacts
FOR EACH ROW EXECUTE FUNCTION jev_immutable_artifact_record();
CREATE TRIGGER trg_immutable_documentation_impacts_truncate
BEFORE TRUNCATE ON documentation_impacts
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_artifact_record();
CREATE TRIGGER trg_immutable_documentation_impact_resolutions
BEFORE UPDATE OR DELETE ON documentation_impact_resolutions
FOR EACH ROW EXECUTE FUNCTION jev_immutable_artifact_record();
CREATE TRIGGER trg_immutable_documentation_impact_resolutions_truncate
BEFORE TRUNCATE ON documentation_impact_resolutions
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_artifact_record();

-- A task with an unresolved critical impact is neither approved nor sent to merge. Marking an already
-- merged task DONE is not blocked: that would only hide what is in main.
CREATE FUNCTION jev_guard_documentation_impact()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $jev$
DECLARE
  v_task uuid;
BEGIN
  IF TG_TABLE_NAME = 'tasks' THEN
    IF NEW.status <> 'APPROVED' OR OLD.status = 'APPROVED' THEN
      RETURN NEW;
    END IF;
    v_task := NEW.id;
  ELSE
    IF NEW.action <> 'GITHUB_MERGE_PR' OR NEW.status <> 'PENDING' THEN
      RETURN NEW;
    END IF;
    v_task := NEW.task_id;
  END IF;
  IF EXISTS (SELECT 1 FROM public.documentation_impacts i
              WHERE i.task_id = v_task AND i.severity = 'CRITICAL'
                AND NOT EXISTS (SELECT 1 FROM public.documentation_impact_resolutions r WHERE r.impact_id = i.id)) THEN
    RAISE EXCEPTION 'unresolved critical documentation impact' USING ERRCODE='JV002';
  END IF;
  RETURN NEW;
END;
$jev$;
CREATE TRIGGER trg_guard_documentation_impact_task
BEFORE UPDATE OF status ON tasks
FOR EACH ROW EXECUTE FUNCTION jev_guard_documentation_impact();
-- AFTER: a BEFORE INSERT trigger also fires for the ON CONFLICT DO NOTHING that replays an already sent command.
CREATE TRIGGER trg_guard_documentation_impact_merge
AFTER INSERT OR UPDATE OF status ON github_operations
FOR EACH ROW EXECUTE FUNCTION jev_guard_documentation_impact();
