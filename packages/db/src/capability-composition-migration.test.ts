import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, DEFAULT_MIGRATIONS_DIR } from "./index.js";

const pool = createDatabasePool();
const MIGRATION = "0035_capability_composition.sql";
const SCRIPTS = [
  path.join(DEFAULT_MIGRATIONS_DIR, "..", "security", "provision-runtime-role.sql"),
  path.join(DEFAULT_MIGRATIONS_DIR, "..", "..", "..", "deploy", "staging", "provision-runtime-grants.sql")
];
const TABLES = ["agent_roles", "capability_compositions", "harness_contracts"];
const schema = "jev_mig35_" + randomUUID().replaceAll("-", "");
const role = "jev_cc_role_" + randomUUID().replaceAll("-", "");
const [org, otherOrg, project, repository, task, blueprint, pack, handoffId] =
  Array.from({ length: 8 }, () => randomUUID()) as [string, string, string, string, string, string, string, string];
let owner: PoolClient;

type Row = Record<string, unknown>;
async function insert(table: string, row: Row) {
  const keys = Object.keys(row);
  await owner.query(
    `INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map((_, i) => "$" + (i + 1)).join(", ")})`,
    keys.map(k => (row[k] !== null && typeof row[k] === "object" ? JSON.stringify(row[k]) : row[k])));
}
async function apply(file: string) {
  let sql = await readFile(path.join(DEFAULT_MIGRATIONS_DIR, file), "utf8");
  if (file.startsWith("0001_")) sql = sql.replace("CREATE EXTENSION IF NOT EXISTS pgcrypto;", "");
  await owner.query(sql);
}

beforeAll(async () => {
  owner = await pool.connect();
  await owner.query(`CREATE SCHEMA "${schema}"`);
  await owner.query(`SET search_path TO "${schema}", public`);
  const files = (await readdir(DEFAULT_MIGRATIONS_DIR)).filter(f => /^\d+_.+\.sql$/.test(f)).sort();
  for (const file of files.filter(f => f < MIGRATION)) await apply(file);
  // A populated 0034 schema: a handoff that predates compositions.
  await owner.query("INSERT INTO organizations (id, name) VALUES ($1, 'A'), ($2, 'B')", [org, otherOrg]);
  await insert("projects", { id: project, organization_id: org, name: "P" });
  await insert("repositories", { id: repository, project_id: project, full_name: "o/" + repository, role: "other" });
  await insert("tasks", { id: task, project_id: project, repository_id: repository, title: "T" });
  await insert("execution_blueprints", {
    organization_id: org, task_id: task, blueprint_id: blueprint, revision: 1, created_by: "u",
    document: { blueprint_id: blueprint, task_id: task, revision: 1 }
  });
  await insert("context_packs", {
    id: pack, organization_id: org, task_id: task, version: 1, token_budget: 10, measured_tokens: 1,
    measurement_method: "estimate", status: "READY",
    document: { task_id: task, token_or_size_budget: 10, missing_required: [] }
  });
  await insert("execution_step_handoffs", {
    id: handoffId, organization_id: org, task_id: task, blueprint_id: blueprint, blueprint_revision: 1, step_id: "a",
    context_pack_id: pack, authorized_resources: JSON.stringify(["src"]),
    document: {
      handoff_id: handoffId, task_id: task, blueprint_id: blueprint, blueprint_revision: 1, step_id: "a",
      context_pack_ref: pack, authorized_resources: ["src"]
    }
  });
  await apply(MIGRATION);
  await owner.query(`CREATE ROLE "${role}" NOLOGIN`);
  await owner.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"`);
});

afterAll(async () => {
  await owner.query("RESET search_path");
  await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await owner.query(`DROP OWNED BY "${role}"`).catch(() => undefined);
  await owner.query(`DROP ROLE IF EXISTS "${role}"`);
  owner.release();
  await pool.end();
});

const composition = (extra: Row = {}, document: Row = {}): Row => ({
  organization_id: org, task_id: task, blueprint_id: blueprint, blueprint_revision: 1, step_id: "a",
  agent_role: "developer", harness: "claude-code", harness_version: "foundation-v1", status: "BLOCKED",
  created_by: "u", document: { task_id: task, role: "developer", denied_capabilities: ["x"], ...document }, ...extra
});

describe("PLT-042 migration 0035 over a populated 0034 schema", () => {
  it("keeps old handoffs without a composition and seeds roles and contracts", async () => {
    expect((await owner.query("SELECT count(*)::int AS n FROM execution_step_handoffs")).rows[0].n).toBe(1);
    expect((await owner.query("SELECT count(*)::int AS n FROM capability_compositions")).rows[0].n).toBe(0);
    expect((await owner.query("SELECT id FROM agent_roles ORDER BY id")).rows.map(r => r.id))
      .toEqual(["architect", "developer", "integrator", "verifier"]);
    expect((await owner.query("SELECT harness FROM harness_contracts ORDER BY harness")).rows.map(r => r.harness))
      .toEqual(["claude-code", "codex", "cursor"]);
  });

  it("checks compositions against their documents, references and organization", async () => {
    await insert("capability_compositions", composition());
    const cases: Array<[Row, string]> = [
      [composition({ status: "GRANTED" }, { denied_capabilities: [] }), "23514"],
      [composition({ handoff_id: handoffId }), "23514"],
      [composition({ status: "GRANTED", handoff_id: handoffId }), "23514"],
      [composition({ status: "DONE" }), "23514"],
      [composition({}, { role: "verifier" }), "23514"],
      [composition({ organization_id: otherOrg }), "23503"],
      [composition({ agent_role: "root" }, { role: "root" }), "23503"],
      [composition({ harness_version: "v2" }), "23503"],
      [composition({ blueprint_revision: 2 }), "23503"],
      [composition({ status: "GRANTED", handoff_id: randomUUID() }, { denied_capabilities: [] }), "23503"]
    ];
    for (const [bad, code] of cases) {
      await expect(insert("capability_compositions", bad), JSON.stringify(bad)).rejects.toMatchObject({ code });
    }
    const granted = composition({ status: "GRANTED", handoff_id: handoffId }, { denied_capabilities: [] });
    await insert("capability_compositions", granted);
    await expect(insert("capability_compositions", granted)).rejects.toMatchObject({ code: "23505" });
  });

  it.each(SCRIPTS)("grants the runtime read-only reference data and append-only compositions (%s)", async file => {
    const script = await readFile(file, "utf8");
    const block = (tag: string) => {
      const start = script.indexOf(`DO $${tag}$`);
      expect(start).toBeGreaterThanOrEqual(0);
      return script.slice(start, script.indexOf(`$${tag}$;`, start + 10) + tag.length + 3)
        .replaceAll("jev_runtime", `"${role}"`).replaceAll("public.", `"${schema}".`);
    };
    // Stale rights from a previous provisioning are removed.
    await owner.query(`GRANT ALL ON ALL TABLES IN SCHEMA "${schema}" TO "${role}"`);
    await owner.query(block("jev_capability_revoke"));
    await owner.query(`GRANT SELECT ON ALL TABLES IN SCHEMA "${schema}" TO "${role}"`);
    await owner.query(block("jev_capability_grant"));
    const granted = await owner.query(
      `SELECT c.relname || ':' || p AS grant FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace,
         unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
        WHERE n.nspname = $1 AND c.relname = ANY($2) AND has_table_privilege($3, c.oid, p)
        ORDER BY 1`, [schema, TABLES, role]);
    expect(granted.rows.map(r => r.grant)).toEqual([
      "agent_roles:SELECT", "capability_compositions:INSERT", "capability_compositions:SELECT", "harness_contracts:SELECT"
    ]);
  });
});
