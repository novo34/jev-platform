-- PLT-044: Requirement Graph and decision ledger. Additive. No GRANT is issued here (privileges
-- live in the two provisioning scripts). Only what is not canonical elsewhere is stored: document
-- nodes, their edges and decisions. Requirements, tasks, commits, verifications and deployments
-- are derived when the graph is read.

ALTER TABLE projects ADD CONSTRAINT projects_organization_id_id_key UNIQUE (organization_id, id);
ALTER TABLE requirements ADD CONSTRAINT requirements_project_id_id_key UNIQUE (project_id, id);

CREATE TABLE requirement_graph_nodes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  project_id UUID NOT NULL,
  node_type TEXT NOT NULL,
  node_key TEXT NOT NULL,
  label TEXT NOT NULL,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT requirement_graph_nodes_type_check
    CHECK (node_type IN ('BUSINESS_GOAL', 'PRD_CAPABILITY', 'ADR', 'ROADMAP_PHASE')),
  CONSTRAINT requirement_graph_nodes_text_check
    CHECK (length(node_key) BETWEEN 1 AND 100 AND length(label) BETWEEN 1 AND 500),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id),
  UNIQUE (project_id, node_type, node_key),
  UNIQUE (project_id, id, node_type)
);

-- "from relation to": from depends on to. A SPEC_REQUIREMENT endpoint is a requirements row.
CREATE TABLE requirement_graph_edges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  project_id UUID NOT NULL,
  relation TEXT NOT NULL,
  from_type TEXT NOT NULL,
  from_node_id UUID,
  from_requirement_id UUID,
  to_type TEXT NOT NULL,
  to_node_id UUID,
  to_requirement_id UUID,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT requirement_graph_edges_endpoint_check CHECK (
    num_nonnulls(from_node_id, from_requirement_id) = 1
    AND num_nonnulls(to_node_id, to_requirement_id) = 1
    AND (from_type = 'SPEC_REQUIREMENT') = (from_requirement_id IS NOT NULL)
    AND (to_type = 'SPEC_REQUIREMENT') = (to_requirement_id IS NOT NULL)
    AND COALESCE(from_node_id, from_requirement_id) <> COALESCE(to_node_id, to_requirement_id)
  ),
  CONSTRAINT requirement_graph_edges_relation_check CHECK (
    (relation = 'REFINES' AND (from_type, to_type) IN
      (('PRD_CAPABILITY', 'BUSINESS_GOAL'), ('SPEC_REQUIREMENT', 'PRD_CAPABILITY')))
    OR (relation = 'DECIDES' AND from_type = 'ADR' AND to_type = 'SPEC_REQUIREMENT')
    OR (relation = 'PLANS' AND from_type = 'ROADMAP_PHASE' AND to_type IN ('SPEC_REQUIREMENT', 'ADR'))
    OR (relation = 'DEPENDS_ON' AND from_type = to_type)
  ),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id),
  FOREIGN KEY (project_id, from_node_id, from_type) REFERENCES requirement_graph_nodes(project_id, id, node_type),
  FOREIGN KEY (project_id, to_node_id, to_type) REFERENCES requirement_graph_nodes(project_id, id, node_type),
  FOREIGN KEY (project_id, from_requirement_id) REFERENCES requirements(project_id, id),
  FOREIGN KEY (project_id, to_requirement_id) REFERENCES requirements(project_id, id),
  UNIQUE NULLS NOT DISTINCT (from_node_id, from_requirement_id, relation, to_node_id, to_requirement_id)
);
CREATE INDEX idx_requirement_graph_edges_project ON requirement_graph_edges(project_id);

-- SUPERSEDED is not stored: a record is superseded when another one points at it.
CREATE TABLE decision_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL,
  project_id UUID NOT NULL,
  scope TEXT NOT NULL,
  topic TEXT NOT NULL,
  actor_user_id UUID NOT NULL REFERENCES users(id),
  alternatives JSONB NOT NULL,
  selected TEXT NOT NULL,
  rationale TEXT NOT NULL,
  evidence JSONB NOT NULL,
  affected_artifacts JSONB NOT NULL,
  status TEXT NOT NULL,
  supersedes_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT decision_records_status_check CHECK (status IN ('PROPOSED', 'APPROVED', 'REJECTED', 'LOCKED')),
  CONSTRAINT decision_records_text_check CHECK (
    length(scope) BETWEEN 1 AND 200 AND length(topic) BETWEEN 1 AND 200
    AND length(selected) BETWEEN 1 AND 2000 AND length(rationale) BETWEEN 1 AND 10000),
  CONSTRAINT decision_records_lists_check CHECK (
    jsonb_typeof(alternatives) = 'array' AND jsonb_typeof(evidence) = 'array'
    AND jsonb_typeof(affected_artifacts) = 'array'),
  CONSTRAINT decision_records_supersedes_check CHECK (supersedes_id <> id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id),
  UNIQUE (project_id, scope, id),
  -- Same project and scope; a decision is superseded at most once, concurrent requests included.
  FOREIGN KEY (project_id, scope, supersedes_id) REFERENCES decision_records(project_id, scope, id),
  UNIQUE (supersedes_id)
);
CREATE INDEX idx_decision_records_project ON decision_records(project_id, created_at DESC, id DESC);

-- The target must already exist when the row is inserted, so no statement can build a cycle.
CREATE FUNCTION jev_guard_decision_insert()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $jev$
DECLARE
  target_status text;
BEGIN
  IF NEW.supersedes_id IS NOT NULL THEN
    SELECT status INTO target_status FROM public.decision_records WHERE id = NEW.supersedes_id;
    IF target_status IS NULL THEN
      RAISE EXCEPTION 'superseded decision does not exist' USING ERRCODE='23503';
    END IF;
    IF target_status IN ('APPROVED', 'LOCKED') AND NEW.status NOT IN ('APPROVED', 'LOCKED') THEN
      RAISE EXCEPTION 'a decision in force is only superseded by another one' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$jev$;
CREATE TRIGGER trg_guard_decision_insert
BEFORE INSERT ON decision_records
FOR EACH ROW EXECUTE FUNCTION jev_guard_decision_insert();

CREATE FUNCTION jev_immutable_decision_record()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $jev$
BEGIN
  RAISE EXCEPTION 'decision records are append-only' USING ERRCODE='23514';
END;
$jev$;
CREATE TRIGGER trg_immutable_decision_records
BEFORE UPDATE OR DELETE ON decision_records
FOR EACH ROW EXECUTE FUNCTION jev_immutable_decision_record();
CREATE TRIGGER trg_immutable_decision_records_truncate
BEFORE TRUNCATE ON decision_records
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_decision_record();
