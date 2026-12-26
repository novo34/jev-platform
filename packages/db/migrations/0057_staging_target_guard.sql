-- PLT-035: the staging host of a repository names its Compose project, database password and volume. The
-- application may set it only while its project is in SETUP, and only on the primary repository; the owner
-- of the table (migrations, operator scripts) is not restricted.
CREATE FUNCTION jev_guard_staging_target() RETURNS trigger LANGUAGE plpgsql AS $jev$
BEGIN
  IF (NEW.staging_url IS DISTINCT FROM OLD.staging_url OR NEW.staging_database_enabled IS DISTINCT FROM OLD.staging_database_enabled)
     AND NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = TG_RELID AND pg_has_role(current_user, c.relowner, 'USAGE'))
     AND NOT (NEW.primary_repository AND EXISTS (SELECT 1 FROM projects p WHERE p.id = NEW.project_id AND p.status = 'SETUP')) THEN
    RAISE EXCEPTION 'staging target is set only while the project is in SETUP' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$jev$;
CREATE TRIGGER trg_guard_staging_target BEFORE UPDATE OF staging_url, staging_database_enabled ON repositories
FOR EACH ROW EXECUTE FUNCTION jev_guard_staging_target();
DO $jev$
BEGIN
  EXECUTE format('ALTER FUNCTION %I.jev_guard_staging_target() SET search_path = pg_catalog, %I, pg_temp', current_schema(), current_schema());
END;
$jev$;
