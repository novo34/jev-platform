-- PLT-030: audit_events is append-only and queryable (FND-017). Additive. No
-- GRANT is issued here (privileges live in the two provisioning scripts).
--
-- Triggers reject UPDATE, DELETE and TRUNCATE for every role, the owner
-- included. Limit: the owner or a superuser can still disable or drop them; no
-- tamper detection (hash chain) exists, FND-017 does not require one. The
-- foreign keys to organizations, projects and tasks have no ON DELETE action, so
-- removing an audited row fails instead of erasing or rewriting its history.

CREATE FUNCTION jev_immutable_audit_event()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $jev$
BEGIN
  RAISE EXCEPTION 'audit events are append-only'
    USING ERRCODE='23514';
END;
$jev$;

CREATE TRIGGER trg_immutable_audit_events
BEFORE UPDATE OR DELETE ON audit_events
FOR EACH ROW EXECUTE FUNCTION jev_immutable_audit_event();
CREATE TRIGGER trg_immutable_audit_events_truncate
BEFORE TRUNCATE ON audit_events
FOR EACH STATEMENT EXECUTE FUNCTION jev_immutable_audit_event();

-- Keyset pages of GET /audit; task_id is already indexed (0001).
CREATE INDEX idx_audit_events_organization_created
  ON audit_events(organization_id, created_at DESC, id DESC);
CREATE INDEX idx_audit_events_organization_action
  ON audit_events(organization_id, action, created_at DESC, id DESC);
CREATE INDEX idx_audit_events_project_created
  ON audit_events(project_id, created_at DESC, id DESC);
