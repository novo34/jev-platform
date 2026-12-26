/**
 * Read-only deployment gate for JEV's canonical PostgreSQL security boundary.
 * This script NEVER provisions, migrates, writes domain data, or logs secrets.
 * It must pass against the real runtime and migrator credentials before rollout.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { assertRestrictedRuntimeRole } from "../packages/db/dist/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const guarded = ["approvals", "deployments", "environments", "tasks"];
const controlled = [
  "jev_create_task(uuid,uuid,uuid,text,text,jsonb)",
  "jev_transition_task(uuid,text,text,text,text,jsonb)",
  "jev_create_environment(uuid,uuid,text,text,text,jsonb)",
  "jev_create_deployment(uuid,uuid,uuid,uuid,text,text,text,text,jsonb)",
  "jev_create_approval(uuid,uuid,uuid,text,text,text,text,text,jsonb)",
  "jev_set_deployment_status(uuid,uuid[],text)",
  "jev_lock_project_scope(uuid)",
  "jev_lock_actor_authorization(uuid,uuid)",
  "jev_issue_password_reset(uuid,text,text)",
  "jev_consume_password_reset(text,text)"
];
/** PLT-033: a definer of the optional runner role; jev_runtime must NOT be able to execute it. */
const runnerWriter = "jev_runner_transition(uuid,text,text,jsonb)";
/** The only definers jev_runner may execute. */
const runnerExecutable = [runnerWriter, "jev_lock_project_scope(uuid)"];

/**
 * Audited source of truth for the final PL/pgSQL body of each approved writer.
 * Old numbered migrations are immutable. Later CREATE OR REPLACE definitions
 * supersede earlier ones; compare the live pg_proc.prosrc, not just its ACLs.
 */
const auditedWriterFiles = new Map([
  ["jev_create_task(uuid,uuid,uuid,text,text,jsonb)", "0013_controlled_task_environment_writers.sql"],
  ["jev_transition_task(uuid,text,text,text,text,jsonb)", "0013_controlled_task_environment_writers.sql"],
  ["jev_create_environment(uuid,uuid,text,text,text,jsonb)", "0013_controlled_task_environment_writers.sql"],
  ["jev_create_deployment(uuid,uuid,uuid,uuid,text,text,text,text,jsonb)", "0015_controlled_approval_deployment_creation.sql"],
  ["jev_create_approval(uuid,uuid,uuid,text,text,text,text,text,jsonb)", "0017_atomic_approved_task_rework.sql"],
  ["jev_set_deployment_status(uuid,uuid[],text)", "0011_scope_controlled_writer_to_schema.sql"],
  ["jev_lock_project_scope(uuid)", "0014_controlled_project_scope_lock.sql"],
  ["jev_lock_actor_authorization(uuid,uuid)", "0024_github_authorization_serialization.sql"],
  ["jev_issue_password_reset(uuid,text,text)", "0027_password_recovery.sql"],
  ["jev_consume_password_reset(text,text)", "0027_password_recovery.sql"],
  [runnerWriter, "0046_runner_boundary.sql"]
]);

function extractAuditedWriterBody(sql, signature) {
  const name = signature.slice(0, signature.indexOf("("));
  const start = sql.search(new RegExp(
    "CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+" + name + "\\s*\\(", "i"
  ));
  assert(start >= 0, "audited function definition not found for " + name);
  const tail = sql.slice(start);
  const opening = /\bAS\s+(\$[a-zA-Z_0-9]*\$)/.exec(tail);
  assert(opening, "audited PL/pgSQL function delimiter not found for " + name);
  const bodyStart = start + opening.index + opening[0].length;
  const bodyEnd = sql.indexOf(opening[1], bodyStart);
  assert(bodyEnd >= 0, "audited PL/pgSQL function body is unterminated for " + name);
  return sql.slice(bodyStart, bodyEnd);
}


function assert(value, message) {
  if (!value) throw new Error("Production database gate failed: " + message);
}

function parseConnection(value, label) {
  assert(value, label + " is required");
  const url = new URL(value);
  assert(url.protocol === "postgresql:" || url.protocol === "postgres:", label + " must be PostgreSQL");
  assert(url.hostname && url.username && url.pathname.length > 1, label + " needs host, username and database");
  // libpq-compatible parsers can treat these query parameters as connection
  // endpoint overrides even when the URL authority looks identical.
  // Connection options such as options=-c role=jev_runtime can make a
  // superuser login appear restricted via current_user while session_user
  // stays privileged and RESET ROLE remains available. Admit only the
  // explicitly supported, non-role-changing query parameters.
  const allowed = new Set(["sslmode", "application_name", "connect_timeout"]);
  const forbidden = new Set(["host", "hostaddr", "port", "dbname", "database", "user", "password", "service"]);
  for (const [key] of url.searchParams) {
    assert(!forbidden.has(key), label + " has forbidden connection endpoint override: " + key);
    assert(allowed.has(key), label + " has forbidden connection option: " + key);
  }
  return url;
}

async function validateRunnerBoundary(pool) {
  // PLT-033: the runner role is optional (agents off), but once it exists it must stay restricted.
  const role = (await pool.query(`SELECT r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls
      OR r.rolinherit OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid OR m.roleid = r.oid) AS unsafe
    FROM pg_catalog.pg_roles r WHERE r.rolname = 'jev_runner'`)).rows[0];
  const open = (await pool.query(`SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
      CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
     WHERE p.proname IN ('jev_runner_transition','jev_runner_marker') AND p.pronamespace = 'public'::pg_catalog.regnamespace
       AND a.privilege_type = 'EXECUTE' AND (a.grantee = 0 OR a.grantee = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'jev_runtime'))) AS open`)).rows[0].open;
  assert(!open, "runner functions must not be executable by PUBLIC or jev_runtime");
  if (!role) return "absent";
  const excess = (await pool.query(`SELECT
      has_table_privilege('jev_runner','public.auth_sessions','SELECT,INSERT,UPDATE,DELETE')
      OR has_column_privilege('jev_runner','public.users','password_hash','SELECT')
      OR has_any_column_privilege('jev_runner','public.users','INSERT,UPDATE')
      OR has_table_privilege('jev_runner','public.provider_credentials','SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('jev_runner','public.provider_credential_secrets','SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('jev_runner','public.command_proposals','SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('jev_runner','public.intake_attachments','SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('jev_runner','public.skill_observations','SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('jev_runner','public.learning_candidates','SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('jev_runner','public.improvement_candidates','SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('jev_runner','public.visual_assets','SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('jev_runner','public.visual_asset_reviews','SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('jev_runner','public.channel_link_codes','SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('jev_runner','public.channel_links','SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('jev_runner','public.channel_messages','SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('jev_runner','public.replay_corpora','SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('jev_runner','public.evaluation_runs','SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('jev_runner','public.evaluation_spend_approvals','SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('jev_runner','public.evaluation_results','SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('jev_runner','public.counterfactual_reports','SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('jev_runner','public.release_events','SELECT,INSERT,UPDATE,DELETE')
      OR has_any_column_privilege('jev_runner','public.jobs','INSERT')
      OR has_any_column_privilege('jev_runner','public.github_operations','INSERT,UPDATE')
      OR has_any_column_privilege('jev_runner','public.tasks','INSERT,UPDATE')
      OR has_any_column_privilege('jev_runner','public.approvals','INSERT,UPDATE')
      OR has_any_column_privilege('jev_runner','public.deployments','INSERT,UPDATE')
      OR has_function_privilege('jev_runner','public.jev_transition_task(uuid,text,text,text,text,jsonb)','EXECUTE') AS excess`)).rows[0].excess;
  assert(!role.unsafe && !excess, "jev_runner is not restricted");
  return "PASS";
}

async function validateMigrationHistory(pool) {
  const directory = path.join(root, "packages", "db", "migrations");
  const files = (await readdir(directory)).filter(x => /^\d+_.+\.sql$/.test(x)).sort();
  const query = await pool.query("SELECT version, checksum FROM public.schema_migrations");
  const applied = new Map(query.rows.map(row => [row.version, row.checksum]));
  assert(applied.size === files.length, "migration count differs from source-controlled schema");
  for (const file of files) {
    const sql = await readFile(path.join(directory, file), "utf8");
    const actual = createHash("sha256").update(sql).digest("hex");
    assert(applied.get(file) === actual, "missing or modified migration " + file);
  }
  return files.length;
}

/**
 * A CREATE-on-schema grant is not equivalent to ownership of existing schema
 * objects. Every forward-only migration must be able to ALTER managed tables,
 * sequences, function definitions and any enum/domain types.
 */
async function validateMigratorOwnership(pool) {
  const result = await pool.query(`
    WITH managed AS (
      SELECT c.relowner AS owner_oid
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r','p','S','v','m')
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend dependency
          WHERE dependency.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
            AND dependency.objid = c.oid
            AND dependency.deptype = 'e'
        )
      UNION ALL
      SELECT p.proowner
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend dependency
          WHERE dependency.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass
            AND dependency.objid = p.oid
            AND dependency.deptype = 'e'
        )
      UNION ALL
      SELECT t.typowner
      FROM pg_catalog.pg_type t
      JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public' AND t.typtype IN ('e','d')
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_depend dependency
          WHERE dependency.classid = 'pg_catalog.pg_type'::pg_catalog.regclass
            AND dependency.objid = t.oid
            AND dependency.deptype = 'e'
        )
    )
    SELECT COUNT(*)::integer AS objects_checked,
      COUNT(*) FILTER (WHERE NOT (
        r.rolsuper OR pg_catalog.pg_has_role(current_user, managed.owner_oid, 'USAGE')
      ))::integer AS objects_unmanageable
    FROM managed
    CROSS JOIN pg_catalog.pg_roles r
    WHERE r.rolname = current_user
  `);
  const row = result.rows[0];
  assert(row && row.objects_checked > 0 && row.objects_unmanageable === 0,
    "migration identity cannot manage all existing application schema objects");
  return row.objects_checked;
}

/**
 * A callable SECURITY INVOKER function or a definer with a changed search_path
 * is not a working secure writer, even if EXECUTE is still granted. All writers
 * must have the same trusted owner as the migration ledger.
 */
async function validateControlledWriters(pool) {
  const result = await pool.query(`
    SELECT signatures.signature,
      p.oid IS NOT NULL AS exists,
      p.prosecdef AS security_definer,
      p.proconfig AS config,
      p.prosrc AS function_body,
      language.lanname AS function_language,
      p.proowner = ledger.relowner AS trusted_owner,
      (p.proowner = runtime.oid) AS runtime_owned,
      pg_catalog.has_function_privilege(current_user, p.oid, 'EXECUTE') AS can_execute,
      NOT EXISTS (
        SELECT 1
        FROM pg_catalog.aclexplode(
          COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
        ) AS acl
        WHERE acl.privilege_type = 'EXECUTE'
          AND (
            acl.grantee NOT IN (p.proowner, runtime.oid)
            OR (acl.grantee = runtime.oid AND acl.is_grantable)
          )
          AND NOT (signatures.signature = ANY($2::text[]) AND NOT acl.is_grantable
            AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = 'jev_runner' AND r.oid = acl.grantee))
      ) AS safe_execute_acl
    FROM pg_catalog.unnest($1::text[]) AS signatures(signature)
    LEFT JOIN pg_catalog.pg_proc p
      ON p.oid = pg_catalog.to_regprocedure('public.' || signatures.signature)
    LEFT JOIN pg_catalog.pg_language language ON language.oid = p.prolang
    CROSS JOIN pg_catalog.pg_class ledger
    JOIN pg_catalog.pg_namespace schema
      ON schema.oid = ledger.relnamespace AND schema.nspname = 'public'
    JOIN pg_catalog.pg_roles runtime ON runtime.rolname = 'jev_runtime'
    WHERE ledger.relname = 'schema_migrations' AND ledger.relkind = 'r'
  `, [[...controlled, runnerWriter], runnerExecutable]);
  assert(result.rows.length === controlled.length + 1,
    "missing migration ledger or controlled PostgreSQL writers");
  for (const writer of result.rows) {
    const config = writer.config;
    const pinned = Array.isArray(config) && config.length === 1 &&
      config[0].replace(/\s+/g, "") === "search_path=pg_catalog,public,pg_temp";
    assert(writer.exists && writer.security_definer && writer.trusted_owner &&
      !writer.runtime_owned && writer.can_execute === (writer.signature !== runnerWriter) && writer.safe_execute_acl && pinned,
      "controlled writer has unsafe owner, EXECUTE ACL, SECURITY DEFINER or search_path: " +
      writer.signature);
    const auditedFile = auditedWriterFiles.get(writer.signature);
    assert(auditedFile && writer.function_language === "plpgsql",
      "controlled writer has unsupported SQL language or missing audited source");
    const auditedSql = await readFile(path.join(
      root, "packages", "db", "migrations", auditedFile
    ), "utf8");
    assert(writer.function_body === extractAuditedWriterBody(auditedSql, writer.signature),
      "controlled writer implementation drifted from immutable audited migrations: " +
      writer.signature);
  }
  return controlled.length;
}

/**
 * Database-wide allowlist: a SECURITY DEFINER in ANY non-system schema
 * usable by jev_runtime can perform owner-privileged DML, not only those in
 * public. A trigger function may be invoked through an attacker-owned TEMP
 * table, so trigger routines are included; extension members are excluded.
 *
 * Fail closed even if the extra function currently has EXECUTE revoked:
 * making an unknown owner-privileged entry point callable must require a new
 * explicit review/allowlist update, not a silent ACL change.
 */
async function validateDefinerSurface(pool) {
  const results = await pool.query(`
    SELECT p.oid::pg_catalog.regprocedure::text AS signature
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace ns ON ns.oid = p.pronamespace
    WHERE ns.nspname <> 'pg_toast'
      AND ns.nspname NOT LIKE 'pg_temp_%'
      AND ns.nspname NOT LIKE 'pg_toast_temp_%'
      AND pg_catalog.has_schema_privilege(current_user, ns.oid, 'USAGE')
      -- pg_catalog is trusted only for routines inaccessible to the restricted
      -- runtime. New callable privileged routines must not be exempted.
      AND (ns.nspname NOT IN ('pg_catalog', 'information_schema')
        OR pg_catalog.has_function_privilege(current_user, p.oid, 'EXECUTE'))
      AND p.prosecdef
      -- Do not limit to prokind='f': SECURITY DEFINER procedures (prokind='p')
      -- are CALL-able with PUBLIC EXECUTE and are equally privileged.
      -- Trigger functions are also dangerous: PUBLIC TEMP allows runtime to
      -- attach PUBLIC-executable SECURITY DEFINER triggers to temp tables.
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend dependency
        WHERE dependency.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass
          AND dependency.objid = p.oid
          AND dependency.deptype = 'e'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM pg_catalog.unnest($1::text[]) AS allowed(signature)
        WHERE p.oid = pg_catalog.to_regprocedure('public.' || allowed.signature)
      )
    ORDER BY p.oid::pg_catalog.regprocedure::text
  `, [[...controlled, runnerWriter]]);
  assert(results.rows.length === 0,
    "unapproved SECURITY DEFINER routine exists outside the controlled writer allowlist");
}


/**
 * Verify all application trigger bindings and their final audited bodies.
 * A writer that calls an approval trigger is not safe if that trigger is
 * disabled, replaced, detached or rebound. Only schema-migration definitions
 * are trusted; an unchanged schema_migrations ledger is not sufficient.
 */
/** Verify protected trigger bindings, execution mode, and function search paths against the catalog. */
async function validateTriggerInvariants(pool) {
  const directory = path.join(root, "packages", "db", "migrations");
  const files = (await readdir(directory)).filter(x => /^\d+_.+\.sql$/.test(x)).sort();
  const sources = await Promise.all(files.map(async file => ({
    file, sql: await readFile(path.join(directory, file), "utf8")
  })));
  const expected = new Map();
  const triggerPattern = /CREATE\s+TRIGGER\s+([a-z_][\w]*)\s+([\s\S]*?)\s+ON\s+([a-z_][\w]*)\s+([\s\S]*?)\s+EXECUTE\s+FUNCTION\s+([a-z_][\w]*)\s*\(\s*\)\s*;/gi;
  for (const source of sources) {
    for (const found of source.sql.matchAll(triggerPattern)) {
      const [, name, eventClause, table, rowClause, functionName] = found;
      const cols = /\bUPDATE\s+OF\s+([\s\S]*)$/i.exec(eventClause);
      const updateColumns = cols
        ? cols[1].split(",").map(x => x.trim()).filter(Boolean).sort() : [];
      const type = (/\bROW\b/i.test(rowClause) ? 1 : 0)
        | (/\bBEFORE\b/i.test(eventClause) ? 2 : 0)
        | (/\bINSERT\b/i.test(eventClause) ? 4 : 0)
        | (/\bDELETE\b/i.test(eventClause) ? 8 : 0)
        | (/\bUPDATE\b/i.test(eventClause) ? 16 : 0)
        | (/\bTRUNCATE\b/i.test(eventClause) ? 32 : 0);
      expected.set(name, { table, functionName, type, updateColumns });
    }
  }
  assert(expected.size === 111,
    "expected trigger inventory changed; review every migration binding");

  const query = [
    "SELECT t.tgname AS trigger_name, c.relname AS table_name,",
    "  p.proname AS function_name, p.pronargs AS nargs,",
    "  t.tgtype::integer AS type, t.tgenabled AS enabled,",
    "  t.tgqual IS NULL AS no_when_clause,",
    "  t.tgconstraint = 0 AS ordinary_trigger,",
    "  NOT t.tgdeferrable AS not_deferrable,",
    "  NOT t.tginitdeferred AS not_initially_deferred,",
    "  l.lanname AS language, p.prosecdef AS security_definer,",
    "  p.prosrc AS function_body, p.proconfig AS function_config,",
    "  p.proowner = ledger.relowner AS trusted_owner,",
    "  ARRAY(SELECT a.attname::text FROM pg_catalog.pg_attribute a",
    "    WHERE a.attrelid = t.tgrelid AND a.attnum = ANY(t.tgattr::smallint[])",
    "    ORDER BY a.attname) AS update_columns",
    "FROM pg_catalog.pg_trigger t",
    "JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid",
    "JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace",
    "JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid",
    "JOIN pg_catalog.pg_language l ON l.oid = p.prolang",
    "CROSS JOIN pg_catalog.pg_class ledger",
    "JOIN pg_catalog.pg_namespace ledger_ns ON ledger_ns.oid = ledger.relnamespace",
    "WHERE n.nspname = 'public' AND NOT t.tgisinternal",
    "  AND ledger_ns.nspname = 'public' AND ledger.relname = 'schema_migrations'",
    "ORDER BY t.tgname"
  ].join("\n");
  const result = await pool.query(query);
  assert(result.rows.length === expected.size,
    "application trigger set differs from the audited migration inventory");
  for (const trigger of result.rows) {
    const audited = expected.get(trigger.trigger_name);
    const functionConfig = trigger.function_config;
    const catalogOnly = new Set(["jev_immutable_task_history", "jev_guard_github_identity", "jev_guard_github_operation", "jev_immutable_intent_record", "jev_immutable_blueprint_record", "jev_immutable_budget_record", "jev_immutable_capability_record", "jev_immutable_verification", "jev_immutable_audit_event", "jev_guard_decision_insert", "jev_immutable_decision_record", "jev_immutable_intake_attachment", "jev_immutable_artifact_record", "jev_guard_documentation_impact", "jev_immutable_learning_record", "jev_immutable_visual_record"]);
    const expectedPath = catalogOnly.has(trigger.function_name)
      ? "search_path=pg_catalog,pg_temp" : "search_path=pg_catalog,public,pg_temp";
    const pinnedPath = Array.isArray(functionConfig) && functionConfig.length === 1 &&
      functionConfig[0].replace(/\s+/g, "") === expectedPath;
    assert(audited && pinnedPath && trigger.table_name === audited.table &&
      trigger.function_name === audited.functionName &&
      trigger.nargs === 0 && trigger.type === audited.type &&
      trigger.enabled === "O" && trigger.no_when_clause &&
      trigger.ordinary_trigger && trigger.not_deferrable &&
      trigger.not_initially_deferred &&
      trigger.language === "plpgsql" &&
      trigger.security_definer === false && trigger.trusted_owner &&
      JSON.stringify(trigger.update_columns) === JSON.stringify(audited.updateColumns),
      "application trigger binding, events or enabled state drifted: " +
      trigger.trigger_name);
    let auditedBody;
    for (let i = sources.length - 1; i >= 0; i--) {
      const namePattern = new RegExp(
        "CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+" +
        audited.functionName + "\\s*\\(", "i"
      );
      if (namePattern.test(sources[i].sql)) {
        auditedBody = extractAuditedWriterBody(sources[i].sql, audited.functionName + "()");
        break;
      }
    }
    assert(auditedBody !== undefined && trigger.function_body === auditedBody,
      "application trigger function body drifted from audited migration: " +
      trigger.trigger_name);
  }
}

/**
 * Event triggers are database-wide DDL hooks and are not included in
 * pg_trigger. An enabled, unreviewed event trigger can execute privileged
 * code when the restricted runtime issues permitted DDL such as CREATE TEMP.
 * There are no approved event triggers in the canonical JEV migrations.
 */
/**
 * Rewrite rules execute with the target relation owner's privileges.
 * The runtime must not be able to trigger an unreviewed owner-privileged
 * INSERT/UPDATE/DELETE rule, even through a column-level grant.
 */
async function validateRewriteRules(pool) {
  const result = await pool.query(`
    SELECT n.nspname AS schema_name, c.relname AS relation_name,
           r.rulename AS rule_name
      FROM pg_catalog.pg_rewrite r
      JOIN pg_catalog.pg_class c ON c.oid = r.ev_class
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE r.rulename <> '_RETURN'
       AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
       AND n.nspname NOT LIKE 'pg_temp_%'
       AND n.nspname NOT LIKE 'pg_toast_temp_%'
       AND pg_catalog.has_schema_privilege(current_user, n.oid, 'USAGE')
       -- All public application relations are reachable from audited
       -- owner-privileged controlled writers, even when no direct runtime
       -- DML is granted. Other schemas require effective runtime DML rights.
       AND (
         n.nspname = 'public'
         OR pg_catalog.has_table_privilege(current_user, c.oid, 'INSERT')
         OR pg_catalog.has_table_privilege(current_user, c.oid, 'UPDATE')
         OR pg_catalog.has_table_privilege(current_user, c.oid, 'DELETE')
         OR pg_catalog.has_any_column_privilege(current_user, c.oid, 'INSERT')
         OR pg_catalog.has_any_column_privilege(current_user, c.oid, 'UPDATE')
       )
     ORDER BY n.nspname, c.relname, r.rulename
  `);
  assert(result.rows.length === 0,
    "unapproved rewrite rule exists on runtime-writable relation");
}

async function validateEventTriggers(pool) {
  const result = await pool.query(
    "SELECT evtname FROM pg_catalog.pg_event_trigger WHERE evtenabled <> 'D' ORDER BY evtname"
  );
  assert(result.rows.length === 0,
    "unapproved enabled database event trigger exists");
}

/**
 * The APPROVED lifecycle relies on this database CHECK in addition to its
 * audited trigger functions. Catalog validation must detect removal,
 * NOT VALID and predicate drift even if the migration ledger is unchanged.
 */
async function validateApprovalReferenceConstraint(pool) {
  const result = await pool.query(`
    SELECT relation.relname AS table_name,
           constraint_row.conname AS constraint_name,
           constraint_row.convalidated AS validated,
           pg_catalog.pg_get_constraintdef(constraint_row.oid) AS definition
      FROM pg_catalog.pg_constraint constraint_row
      JOIN pg_catalog.pg_class relation ON relation.oid = constraint_row.conrelid
      JOIN pg_catalog.pg_namespace schema ON schema.oid = relation.relnamespace
     WHERE schema.nspname = 'public' AND constraint_row.contype = 'c'
       AND (
         (relation.relname = 'approvals'
           AND constraint_row.conname = 'approvals_approved_refs_nonblank')
         OR (relation.relname = 'deployments'
           AND constraint_row.conname = 'deployments_ready_url_nonblank')
       )
  `);
  // Immutable migration 0019 supersedes the earlier approval CHECK and
  // adds a READY deployment URL guard. Verify the exact PostgreSQL 16
  // deparsed expressions: neither may be removed, relaxed or NOT VALID.
  const expected = new Map([
    ["approvals:approvals_approved_refs_nonblank",
      "CHECK (((decision <> 'APPROVED'::text) OR (stale = true) OR ((COALESCE(revision, ''::text) ~ '[^[:space:]]'::text) AND (COALESCE(commit_sha, ''::text) ~ '[^[:space:]]'::text) AND (COALESCE(pull_request_url, ''::text) ~ '[^[:space:]]'::text))))"],
    ["deployments:deployments_ready_url_nonblank",
      "CHECK (((status <> 'READY'::text) OR (url IS NULL) OR (url ~ '[^[:space:]]'::text)))"]
  ]);
  assert(result.rows.length === expected.size &&
    result.rows.every(row =>
      row.validated === true &&
      expected.get(row.table_name + ":" + row.constraint_name) === row.definition
    ), "approval nonblank reference CHECK constraint drifted from audited migration");
}

/**
 * The runtime may write through reviewed owner-privileged procedures. Any
 * new CHECK (even NOT VALID) can execute user functions under that owner.
 * Compare the entire public-schema CHECK inventory with the versioned
 * migrations, not just the two approval/deployment constraints.
 */
async function validateCheckConstraintSurface(pool) {
  // Exact PostgreSQL 16 expressions from immutable PLT-010 migrations 0021–0023.
  // Adding their names alone would admit weakened predicates under those names.
  const githubChecks = new Map([
    ["github_installation_requests:github_installation_requests_state_hash_check", "CHECK ((state_hash ~ '^[a-f0-9]{64}$'::text))"],
    ["github_installation_requests:github_installation_requests_installation_id_check", "CHECK ((installation_id > 0))"],
    ["github_installation_requests:github_installation_requests_purpose_check", "CHECK ((purpose = ANY (ARRAY['INSTALLATION'::text, 'IDENTITY'::text])))"],
    ["github_installations:github_installations_installation_id_check", "CHECK ((installation_id > 0))"],
    ["github_installations:github_installations_account_id_check", "CHECK ((account_id > 0))"],
    ["github_operations:github_operations_request_hash_check", "CHECK ((request_hash ~ '^[a-f0-9]{64}$'::text))"],
    ["github_operations:github_operations_status_check", "CHECK ((status = ANY (ARRAY['PENDING'::text, 'SUCCESS'::text, 'FAILED'::text, 'UNKNOWN'::text])))"],
    ["github_user_identities:github_user_identities_github_user_id_check", "CHECK ((github_user_id > 0))"]
  ]);
  // Exact PostgreSQL 16 expression from immutable PLT-051 migration 0027.
  const passwordRecoveryChecks = new Map([
    ["password_reset_tokens:password_reset_tokens_token_hash_check", "CHECK ((token_hash ~ '^[a-f0-9]{64}$'::text))"]
  ]);
  const expected = new Set([
    ...githubChecks.keys(),
    ...passwordRecoveryChecks.keys(),
    // PLT-025 migration 0050 (intake attachments).
    "intake_attachments:intake_attachments_kind_check",
    "intake_attachments:intake_attachments_role_check",
    "intake_attachments:intake_attachments_content_check",
    // PLT-028 migration 0052 (generated images).
    "visual_assets:visual_assets_content_check",
    "visual_assets:visual_assets_mime_check",
    "visual_assets:visual_assets_size_check",
    "visual_asset_reviews:visual_asset_reviews_decision_check",
    "repositories:repositories_role_check",
    "environments:environments_kind_check",
    "tasks:tasks_risk_check",
    "approvals:approvals_decision_check",
    "cost_events:cost_events_amount_check",
    "users:users_role_check",
    "project_memberships:project_memberships_role_check",
    "jobs:jobs_status_check",
    "jobs:jobs_attempt_count_check",
    "jobs:jobs_max_attempts_check",
    "worker_instances:worker_instances_status_check",
    "orders:orders_status_check",
    "tasks:tasks_status_check",
    "approvals:approvals_approved_refs_nonblank",
    "deployments:deployments_ready_url_nonblank",
    "provider_credentials:provider_credentials_provider_check",
    // PLT-032 migration 0041 (encrypted material kept apart from metadata).
    "provider_credentials:provider_credentials_no_material_check",
    "model_provider_calls:model_provider_calls_provider_check",
    "model_provider_calls:model_provider_calls_outcome_check",
    "model_provider_calls:model_provider_calls_attempt_count_check",
    // PLT-052 migration 0029 (prompt-cache accounting).
    "model_provider_calls:model_provider_calls_cache_read_tokens_check",
    "model_provider_calls:model_provider_calls_cache_write_tokens_check",
    "model_provider_calls:model_provider_calls_cache_write_5m_tokens_check",
    "model_provider_calls:model_provider_calls_cache_write_1h_tokens_check",
    "model_provider_calls:model_provider_calls_cache_status_check",
    "model_provider_calls:model_provider_calls_prefix_project_sha256_check",
    "model_provider_calls:model_provider_calls_prefix_task_sha256_check",
    "model_provider_calls:model_provider_calls_estimated_cost_without_cache_chf_check",
    "model_provider_calls:model_provider_calls_cache_write_ttl_check",
    // PLT-052 migration 0030 (prefix fingerprint for instability detection).
    "model_provider_calls:model_provider_calls_prefix_tools_sha256_check",
    "model_provider_calls:model_provider_calls_prefix_segment_refs_check",
    // PLT-040 migration 0031 (IntentBrief and AcceptanceContract storage).
    "intent_briefs:intent_briefs_version_check",
    "intent_briefs:intent_briefs_document_check",
    "intent_briefs:intent_briefs_ambiguity_score_check",
    "intent_briefs:intent_briefs_change_radius_check",
    "intent_briefs:intent_briefs_documentation_depth_check",
    "intent_briefs:intent_briefs_columns_match_document_check",
    "acceptance_contracts:acceptance_contracts_version_check",
    "acceptance_contracts:acceptance_contracts_document_check",
    "acceptance_contracts:acceptance_contracts_specification_depth_check",
    "acceptance_contracts:acceptance_contracts_columns_match_document_check",
    // PLT-041 migration 0033 (execution blueprint and context storage).
    "execution_blueprints:execution_blueprints_revision_check",
    "execution_blueprints:execution_blueprints_created_by_check",
    "execution_blueprints:execution_blueprints_document_check",
    "execution_blueprints:execution_blueprints_columns_match_document_check",
    "plan_revisions:plan_revisions_sequence_check",
    "plan_revisions:plan_revisions_actor_check",
    "plan_revisions:plan_revisions_reason_check",
    "plan_revisions:plan_revisions_document_check",
    "plan_revisions:plan_revisions_columns_match_document_check",
    "adaptive_workflows:adaptive_workflows_version_check",
    "adaptive_workflows:adaptive_workflows_risk_check",
    "adaptive_workflows:adaptive_workflows_change_radius_check",
    "adaptive_workflows:adaptive_workflows_intent_depth_check",
    "adaptive_workflows:adaptive_workflows_budget_class_check",
    "adaptive_workflows:adaptive_workflows_document_check",
    "adaptive_workflows:adaptive_workflows_columns_match_document_check",
    "context_retrieval_runs:context_retrieval_runs_usage_check",
    "context_retrieval_runs:context_retrieval_runs_status_check",
    "context_retrieval_runs:context_retrieval_runs_block_reason_check",
    "context_retrieval_runs:context_retrieval_runs_rounds_check",
    "context_retrieval_runs:context_retrieval_runs_columns_match_document_check",
    "context_packs:context_packs_version_check",
    "context_packs:context_packs_tokens_check",
    "context_packs:context_packs_measurement_method_check",
    "context_packs:context_packs_status_check",
    "context_packs:context_packs_block_reason_check",
    "context_packs:context_packs_document_check",
    "context_packs:context_packs_columns_match_document_check",
    "context_packs:context_packs_ready_check",
    "execution_step_handoffs:execution_step_handoffs_step_id_check",
    "execution_step_handoffs:execution_step_handoffs_authorized_resources_check",
    "execution_step_handoffs:execution_step_handoffs_document_check",
    "execution_step_handoffs:execution_step_handoffs_columns_match_document_check",
    // PLT-017 migration 0034 (budgets).
    "budget_policies:budget_policies_version_check",
    "budget_policies:budget_policies_monthly_limit_chf_check",
    "budget_policies:budget_policies_daily_limit_chf_check",
    "budget_policies:budget_policies_task_limit_chf_check",
    "budget_policies:budget_policies_warning_threshold_pct_check",
    "budget_policies:budget_policies_limits_check",
    "budget_reservations:budget_reservations_amount_chf_check",
    "budget_releases:budget_releases_reason_check",
    "cost_events:cost_events_budget_currency_check",
    // PLT-042 migration 0035 (roles, harness contracts and compositions).
    "agent_roles:agent_roles_lists_check",
    "agent_roles:agent_roles_source_sha_check",
    "harness_contracts:harness_contracts_revision_check",
    "harness_contracts:harness_contracts_lists_check",
    "harness_contracts:harness_contracts_source_sha_check",
    "capability_compositions:capability_compositions_status_check",
    "capability_compositions:capability_compositions_handoff_check",
    "capability_compositions:capability_compositions_columns_match_document_check",
    // PLT-044 migration 0045 (requirement graph and decision ledger).
    "requirement_graph_nodes:requirement_graph_nodes_type_check",
    "requirement_graph_nodes:requirement_graph_nodes_text_check",
    "requirement_graph_edges:requirement_graph_edges_endpoint_check",
    "requirement_graph_edges:requirement_graph_edges_relation_check",
    "decision_records:decision_records_status_check",
    "decision_records:decision_records_text_check",
    "decision_records:decision_records_lists_check",
    "decision_records:decision_records_supersedes_check",
    // PLT-043 migration 0051 (artifact reviews and documentation impacts).
    "artifact_revisions:artifact_revisions_kind_check",
    "artifact_revisions:artifact_revisions_text_check",
    "artifact_revisions:artifact_revisions_sha_check",
    "artifact_comments:artifact_comments_ref_check",
    "artifact_comments:artifact_comments_text_check",
    "artifact_decisions:artifact_decisions_ref_check",
    "artifact_decisions:artifact_decisions_decision_check",
    "artifact_decisions:artifact_decisions_reason_check",
    "documentation_impacts:documentation_impacts_severity_check",
    "documentation_impacts:documentation_impacts_document_check",
    "documentation_impact_resolutions:documentation_impact_resolutions_check",
    // PLT-045 migration 0053 (skill health and learning).
    "skill_observations:skill_observations_text_check",
    "skill_observations:skill_observations_kind_check",
    "skill_observations:skill_observations_value_check",
    ...["version", "kind", "scope", "status", "approval", "confidence", "text", "lists"]
      .map((name) => `learning_candidates:learning_candidates_${name}_check`),
    ...["type", "risk", "status", "text", "lists"].map((name) => `improvement_candidates:improvement_candidates_${name}_check`),
    // PLT-026/027 migration 0054 (Telegram and WhatsApp channels).
    "channel_link_codes:channel_link_codes_channel_check",
    "channel_link_codes:channel_link_codes_hash_check",
    "channel_links:channel_links_channel_check",
    "channel_messages:channel_messages_channel_check",
    // PLT-046/047 migration 0055 (replay evaluation and self-improvement releases).
    "replay_corpora:replay_corpora_text_check",
    "replay_corpora:replay_corpora_size_check",
    "evaluation_runs:evaluation_runs_phase_check",
    "evaluation_runs:evaluation_runs_text_check",
    "evaluation_spend_approvals:evaluation_spend_approvals_value_check",
    "evaluation_results:evaluation_results_arm_check",
    "evaluation_results:evaluation_results_value_check",
    "counterfactual_reports:counterfactual_reports_verdict_check",
    "release_events:release_events_stage_check",
    "release_events:release_events_risk_check",
    "release_events:release_events_details_check",
    // PLT-038 migration 0056 (what was asked, before the own-repository policy raised it).
    "tasks:tasks_requested_risk_check"
  ]);
  const checks = await pool.query(`
    SELECT c.oid, table_object.relname AS table_name,
           c.conname AS constraint_name, c.convalidated AS validated,
           pg_catalog.pg_get_constraintdef(c.oid) AS definition
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_class table_object
        ON table_object.oid = c.conrelid
      JOIN pg_catalog.pg_namespace ns ON ns.oid = table_object.relnamespace
     WHERE ns.nspname = 'public'
       AND c.contype = 'c'
     ORDER BY table_object.relname, c.conname
  `);
  assert(checks.rows.length === expected.size &&
    checks.rows.every(row =>
      row.validated === true &&
      expected.has(row.table_name + ":" + row.constraint_name)
    ), "unapproved CHECK constraint inventory drifted");
  assert(checks.rows.every(row => {
    const definition = githubChecks.get(row.table_name + ":" + row.constraint_name);
    return definition === undefined || definition === row.definition;
  }), "GitHub CHECK constraint predicate drifted from audited migration");
  assert(checks.rows.every(row => {
    const definition = passwordRecoveryChecks.get(row.table_name + ":" + row.constraint_name);
    return definition === undefined || definition === row.definition;
  }), "password recovery CHECK constraint predicate drifted from audited migration");

  // An altered constraint retaining a known name must not be allowed to
  // smuggle invoker functions or custom operators into privileged writers.
  const dependentCode = await pool.query(`
    SELECT c.conname
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_class rel ON rel.oid = c.conrelid
      JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
      JOIN pg_catalog.pg_depend dep
        ON dep.classid = 'pg_catalog.pg_constraint'::pg_catalog.regclass
       AND dep.objid = c.oid
     WHERE ns.nspname = 'public' AND c.contype = 'c'
       AND (
         (dep.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
          AND dep.refobjid >= 16384)
         OR (dep.refclassid = 'pg_catalog.pg_operator'::pg_catalog.regclass
          AND dep.refobjid >= 16384)
       )
  `);
  assert(dependentCode.rows.length === 0,
    "CHECK constraint depends on unaudited executable code");
}

/** PLT-014: run records can be added and closed, never deleted or re-attributed. */
async function validateDeveloperRunPrivileges(pool) {
  const row = (await pool.query(`
    SELECT pg_catalog.has_table_privilege('public.task_runs', 'DELETE') OR
           pg_catalog.has_table_privilege('public.task_runs', 'TRUNCATE') OR
           pg_catalog.has_table_privilege('public.task_runs', 'UPDATE') AS can_rewrite,
           ARRAY(SELECT a.attname::text FROM pg_catalog.pg_attribute a
             WHERE a.attrelid = 'public.task_runs'::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped
               AND pg_catalog.has_column_privilege(a.attrelid, a.attnum, 'UPDATE')
             ORDER BY a.attname) AS columns
  `)).rows[0];
  assert(!row.can_rewrite && row.columns.join(",") === "finished_at,metadata,model,provider,started_at,status",
    "task_runs privileges drifted from the audited developer-run grants");
}

/** PLT-030: the runtime appends audit events; it can never rewrite or remove them. */
async function validateAuditPrivileges(pool) {
  const row = (await pool.query(`
    SELECT pg_catalog.has_table_privilege('public.audit_events', 'INSERT') AS can_append,
           pg_catalog.has_table_privilege('public.audit_events', 'UPDATE') OR
           pg_catalog.has_table_privilege('public.audit_events', 'DELETE') OR
           pg_catalog.has_table_privilege('public.audit_events', 'TRUNCATE') OR
           pg_catalog.has_table_privilege('public.audit_events', 'TRIGGER') OR
           pg_catalog.has_any_column_privilege('public.audit_events', 'UPDATE') AS can_rewrite
  `)).rows[0];
  assert(row.can_append && !row.can_rewrite, "audit_events privileges drifted from append-only");
  // PLT-024: a proposal is inserted and marked used; what it says can never be rewritten.
  const proposals = (await pool.query(`
    SELECT pg_catalog.has_table_privilege('public.command_proposals', 'INSERT')
             AND pg_catalog.has_column_privilege('public.command_proposals', 'consumed_at', 'UPDATE') AS can_use,
           pg_catalog.has_table_privilege('public.command_proposals', 'UPDATE,DELETE,TRUNCATE,TRIGGER')
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                  WHERE a.attrelid = 'public.command_proposals'::pg_catalog.regclass AND a.attnum > 0
                    AND NOT a.attisdropped AND a.attname <> 'consumed_at'
                    AND pg_catalog.has_column_privilege(a.attrelid, a.attnum, 'UPDATE')) AS can_rewrite`)).rows[0];
  assert(proposals.can_use && !proposals.can_rewrite, "command_proposals privileges drifted");
  // PLT-025: attachments are added and read, never rewritten.
  const attachments = (await pool.query(`
    SELECT pg_catalog.has_table_privilege('public.intake_attachments', 'INSERT') AS can_append,
           pg_catalog.has_table_privilege('public.intake_attachments', 'UPDATE,DELETE,TRUNCATE,TRIGGER')
             OR pg_catalog.has_any_column_privilege('public.intake_attachments', 'UPDATE') AS can_rewrite`)).rows[0];
  assert(attachments.can_append && !attachments.can_rewrite, "intake_attachments privileges drifted from append-only");
  // PLT-043: reviews and impacts are appended, never rewritten; the runner gets nothing.
  const artifacts = (await pool.query(`
    SELECT bool_and(pg_catalog.has_table_privilege(t, 'INSERT')) AS can_append,
           bool_or(pg_catalog.has_table_privilege(t, 'UPDATE,DELETE,TRUNCATE,TRIGGER')
             OR pg_catalog.has_any_column_privilege(t, 'UPDATE')) AS can_rewrite,
           bool_or(EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'jev_runner')
             AND pg_catalog.has_table_privilege('jev_runner', t, 'SELECT,INSERT,UPDATE,DELETE')) AS runner
      FROM unnest(ARRAY['public.artifact_revisions', 'public.artifact_comments', 'public.artifact_decisions',
        'public.documentation_impacts', 'public.documentation_impact_resolutions']) AS t`)).rows[0];
  assert(artifacts.can_append && !artifacts.can_rewrite && !artifacts.runner, "artifact review privileges drifted");
  // PLT-026/027: a link is never re-pointed to another user or account; nothing of the channels is deleted.
  const channels = (await pool.query(`
    SELECT bool_and(pg_catalog.has_table_privilege(t, 'INSERT')) AS can_append,
           bool_or(pg_catalog.has_table_privilege(t, 'UPDATE,DELETE,TRUNCATE,TRIGGER')) AS can_rewrite,
           pg_catalog.has_column_privilege('public.channel_links', 'user_id', 'UPDATE')
             OR pg_catalog.has_column_privilege('public.channel_links', 'external_id', 'UPDATE') AS can_retarget
      FROM unnest(ARRAY['public.channel_link_codes', 'public.channel_links', 'public.channel_messages']) AS t`)).rows[0];
  assert(channels.can_append && !channels.can_rewrite && !channels.can_retarget, "channel privileges drifted");
  // PLT-046/047: evaluation and release records are appended, never rewritten.
  const evaluation = (await pool.query(`
    SELECT bool_and(pg_catalog.has_table_privilege(t, 'INSERT')) AS can_append,
           bool_or(pg_catalog.has_table_privilege(t, 'UPDATE,DELETE,TRUNCATE,TRIGGER')
             OR pg_catalog.has_any_column_privilege(t, 'UPDATE')) AS can_rewrite
      FROM unnest(ARRAY['public.replay_corpora', 'public.evaluation_runs', 'public.evaluation_spend_approvals', 'public.evaluation_results', 'public.counterfactual_reports', 'public.release_events']) AS t`)).rows[0];
  assert(evaluation.can_append && !evaluation.can_rewrite, "evaluation and release privileges drifted");
}

/** Validate the actual DB endpoints supplied by the deployment secret manager. */
export async function verifyDatabaseTopology({ runtimeUrl, migrationUrl }) {
  const runtime = parseConnection(runtimeUrl, "DATABASE_URL");
  const migrator = parseConnection(migrationUrl, "MIGRATION_DATABASE_URL");
  assert(runtime.toString() !== migrator.toString(), "runtime and migrator URLs must differ");
  assert(decodeURIComponent(runtime.username) !== decodeURIComponent(migrator.username),
    "runtime and migrator PostgreSQL usernames must differ");
  assert(runtime.hostname === migrator.hostname && (runtime.port || "5432") === (migrator.port || "5432")
    && runtime.pathname === migrator.pathname,
    "runtime and migration URLs must target the same database endpoint");

  const runtimePool = new Pool({ connectionString: runtime.toString(), max: 2, connectionTimeoutMillis: 5000 });
  const migrationPool = new Pool({ connectionString: migrator.toString(), max: 1, connectionTimeoutMillis: 5000 });
  try {
    // The read-only SQL diagnostic independently verifies all runtime ACLs.
    const [runtimeIdentity, migrationIdentity] = await Promise.all([
      runtimePool.query(`SELECT current_user AS role, session_user AS authenticated_role, pg_catalog.current_database() AS db,
        pg_catalog.inet_server_addr()::text AS server_addr,
        pg_catalog.inet_server_port() AS server_port,
        pg_catalog.pg_postmaster_start_time() AS server_started`),
      migrationPool.query(`SELECT current_user AS role, session_user AS authenticated_role, pg_catalog.current_database() AS db,
        pg_catalog.has_schema_privilege(current_user,'public','CREATE') AS schema_create,
        pg_catalog.current_schema() AS active_schema,
        pg_catalog.inet_server_addr()::text AS server_addr,
        pg_catalog.inet_server_port() AS server_port,
        pg_catalog.pg_postmaster_start_time() AS server_started`)
    ]);
    const app = runtimeIdentity.rows[0];
    const admin = migrationIdentity.rows[0];
    assert(app.role === "jev_runtime", "application must connect using jev_runtime");
    assert(app.authenticated_role === "jev_runtime" &&
      app.authenticated_role === app.role,
      "application session must authenticate directly as jev_runtime; role switching is forbidden");
    assert(admin.authenticated_role === admin.role,
      "migration connection must not impersonate a different role");
    assert(admin.active_schema === "public",
      "migration session must target public as its active schema");
    assert(app.role !== admin.role && app.db === admin.db && admin.schema_create,
      "migration connection must be a separate privileged identity on the same database");
    assert(app.server_addr === admin.server_addr &&
      app.server_port === admin.server_port &&
      new Date(app.server_started).getTime() === new Date(admin.server_started).getTime(),
      "runtime and migrator connections must reach the same live PostgreSQL server");

    // Runtime's own membership check only sees roles it can inherit/SET.
    // Reverse memberships are equally dangerous: an attacker can inherit
    // the runtime's SECURITY DEFINER EXECUTE grants.
    const inboundMemberships = await runtimePool.query(`
      SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_auth_members members
        JOIN pg_catalog.pg_roles parent ON parent.oid = members.roleid
        WHERE parent.rolname = 'jev_runtime'
      ) AS any_inbound
    `);
    assert(inboundMemberships.rows.length === 1 &&
      inboundMemberships.rows[0].any_inbound === false,
      "jev_runtime cannot be granted to any other database role");

    const sql = await readFile(path.join(root, "packages", "db", "security", "verify-runtime-privileges.sql"), "utf8");
    const rows = (await runtimePool.query(sql)).rows;
    assert(rows.length === 4, "expected exactly four guarded privilege rows");
    assert(rows.map(x => x.table_name).sort().join(",") === guarded.join(","),
      "unexpected guarded privilege tables");
    assert(rows.every(x => x.runtime_role === "jev_runtime" && x.direct_dml_boundary === "PASS"),
      "guarded-table privilege diagnostic did not return four PASS results");

    const writers = await validateControlledWriters(runtimePool);
    await assertRestrictedRuntimeRole(runtimePool);
    await validateDefinerSurface(runtimePool);
    await validateDeveloperRunPrivileges(runtimePool);
    await validateAuditPrivileges(runtimePool);
    await validateTriggerInvariants(runtimePool);
    await validateEventTriggers(runtimePool);
    await validateRewriteRules(runtimePool);
    await validateApprovalReferenceConstraint(runtimePool);
    await validateCheckConstraintSurface(runtimePool);
    const runnerRole = await validateRunnerBoundary(migrationPool);
    const managed = await validateMigratorOwnership(migrationPool);
    const counts = await validateMigrationHistory(runtimePool);
    return {
      runtime_role: app.role,
      migrator_is_separate: true,
      protected_tables: guarded.length,
      privilege_checks: "4/4 PASS",
      controlled_writers: writers,
      runner_role: runnerRole,
      migrator_objects_checked: managed,
      verified_migrations: counts
    };
  } finally {
    await runtimePool.end();
    await migrationPool.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await verifyDatabaseTopology({
      runtimeUrl: process.env.DATABASE_URL,
      migrationUrl: process.env.MIGRATION_DATABASE_URL
    });
    console.log("JEV production database gate PASS:", JSON.stringify(result));
  } catch (error) {
    // Deliberately avoid printing connection URLs, passwords or full driver errors.
    const message = error instanceof Error && error.message.startsWith("Production database gate failed:")
      ? error.message : "Production database gate failed: check DB connectivity and credentials";
    console.error(message);
    process.exitCode = 1;
  }
}


