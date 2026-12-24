import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, DEFAULT_MIGRATIONS_DIR } from "./index.js";

const pool = createDatabasePool();
const MIGRATION = "0033_execution_blueprint_storage.sql";
const TABLES = [
  "adaptive_workflows", "context_packs", "context_retrieval_runs",
  "execution_blueprints", "execution_step_handoffs", "plan_revisions"
];
const SCRIPTS = [
  path.join(DEFAULT_MIGRATIONS_DIR, "..", "security", "provision-runtime-role.sql"),
  path.join(DEFAULT_MIGRATIONS_DIR, "..", "..", "..", "deploy", "staging", "provision-runtime-grants.sql")
];
const schema = "jev_mig33_" + randomUUID().replaceAll("-", "");
const role = "jev_bp_role_" + randomUUID().replaceAll("-", "");

const orgA = randomUUID(); const orgB = randomUUID();
let owner: PoolClient; let other: PoolClient;

function block(script: string, tag: string) {
  const start = script.indexOf(`DO $${tag}$`);
  expect(start).toBeGreaterThanOrEqual(0);
  return script.slice(start, script.indexOf(`$${tag}$;`, start + 10) + tag.length + 3);
}

beforeAll(async () => {
  owner = await pool.connect();
  other = await pool.connect();
  await owner.query(`CREATE SCHEMA "${schema}"`);
  for (const client of [owner, other]) await client.query(`SET search_path TO "${schema}", public`);
  const files = (await readdir(DEFAULT_MIGRATIONS_DIR)).filter(f => /^\d+_.+\.sql$/.test(f)).sort();
  expect(files).toContain(MIGRATION);
  for (const file of files) {
    let sql = await readFile(path.join(DEFAULT_MIGRATIONS_DIR, file), "utf8");
    if (file.startsWith("0001_")) sql = sql.replace("CREATE EXTENSION IF NOT EXISTS pgcrypto;", "");
    await owner.query(sql);
  }
  await owner.query("INSERT INTO organizations (id, name) VALUES ($1, 'A'), ($2, 'B')", [orgA, orgB]);
  await owner.query(`CREATE ROLE "${role}" NOLOGIN`);
  await owner.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"`);
  // The real provisioning statements of both scripts, then the schema-wide SELECT they also grant.
  for (const file of SCRIPTS) {
    const script = await readFile(file, "utf8");
    for (const tag of ["jev_blueprint_revoke", "jev_blueprint_grant"]) {
      await owner.query(block(script, tag).replaceAll("jev_runtime", `"${role}"`).replaceAll("public.", `"${schema}".`));
    }
  }
  await owner.query(`GRANT SELECT ON ALL TABLES IN SCHEMA "${schema}" TO "${role}"`);
});

afterAll(async () => {
  for (const client of [owner, other]) {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.query("RESET ROLE").catch(() => undefined);
    await client.query("RESET search_path");
  }
  await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await owner.query(`DROP OWNED BY "${role}"`).catch(() => undefined);
  await owner.query(`DROP ROLE IF EXISTS "${role}"`);
  owner.release();
  other.release();
  await pool.end();
});

type Row = Record<string, unknown>;

async function insert(table: string, row: Row, client: PoolClient = owner) {
  const keys = Object.keys(row);
  await client.query(
    `INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map((_, i) => "$" + (i + 1)).join(", ")})`,
    keys.map(k => (row[k] !== null && typeof row[k] === "object" ? JSON.stringify(row[k]) : row[k])));
}

async function expectCode(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({ code });
}

async function makeTask(org = orgA) {
  const project = randomUUID(); const repository = randomUUID(); const task = randomUUID();
  await insert("projects", { id: project, organization_id: org, name: "P" });
  await insert("repositories", { id: repository, project_id: project, full_name: "o/" + repository, role: "other" });
  await insert("tasks", { id: task, project_id: project, repository_id: repository, title: "T" });
  return task;
}

const blueprint = (task: string, id: string, revision = 1, extra: Row = {}): Row => ({
  organization_id: orgA, task_id: task, blueprint_id: id, revision, created_by: "u",
  document: { blueprint_id: id, task_id: task, revision }, ...extra
});

function planRevision(id: string, from: number, extra: Row = {}): Row {
  const row: Row = {
    id: randomUUID(), organization_id: orgA, blueprint_id: id, from_revision: from,
    to_revision: from + 1, actor: "u", reason: "r", ...extra
  };
  row.document ??= {
    revision_id: row.id, blueprint_id: id, from_revision: row.from_revision,
    to_revision: row.to_revision, actor: row.actor, reason: row.reason
  };
  return row;
}

async function revise(task: string, id: string, from: number, client: PoolClient = owner) {
  await client.query("BEGIN");
  try {
    await insert("execution_blueprints", blueprint(task, id, from + 1), client);
    await insert("plan_revisions", planRevision(id, from), client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

function pack(task: string, extra: Row = {}, missing: unknown[] = []): Row {
  const row: Row = {
    id: randomUUID(), organization_id: orgA, task_id: task, version: 1, token_budget: 100,
    measured_tokens: 100, measurement_method: "estimate", status: "READY", ...extra
  };
  row.document ??= { task_id: task, token_or_size_budget: row.token_budget, missing_required: missing };
  return row;
}

function handoff(task: string, id: string, contextPack: unknown, revision = 1, extra: Row = {}): Row {
  const row: Row = {
    id: randomUUID(), organization_id: orgA, task_id: task, blueprint_id: id,
    blueprint_revision: revision, step_id: "s1", context_pack_id: contextPack,
    authorized_resources: ["repo:x"], ...extra
  };
  row.document ??= {
    handoff_id: row.id, task_id: task, blueprint_id: id, blueprint_revision: revision,
    step_id: row.step_id, context_pack_ref: contextPack, authorized_resources: row.authorized_resources
  };
  return row;
}

/** A task with a revision 1 blueprint and a READY context pack. */
async function setup() {
  const task = await makeTask();
  const id = randomUUID();
  await insert("execution_blueprints", blueprint(task, id));
  const contextPack = pack(task);
  await insert("context_packs", contextPack);
  return { task, id, packId: contextPack.id as string };
}

/** Resolves once the backend is waiting on an advisory lock. */
async function waitUntilBlocked(client: PoolClient) {
  const pid = (client as unknown as { processID: number }).processID;
  for (let i = 0; i < 200; i++) {
    const r = await pool.query("SELECT 1 FROM pg_locks WHERE pid = $1 AND locktype = 'advisory' AND NOT granted", [pid]);
    if (r.rowCount) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error("the second connection never waited for the blueprint lock");
}

describe("PLT-041 migration 0033 (execution blueprint storage)", () => {
  it("keeps one blueprint per task, contiguous revisions and a mandatory plan revision", async () => {
    const task = await makeTask();
    const id = randomUUID();
    await insert("execution_blueprints", blueprint(task, id));
    await expectCode(insert("execution_blueprints", blueprint(task, randomUUID())), "23505");
    // A second blueprint cannot sneak in by starting at a later revision.
    await expectCode(insert("execution_blueprints", blueprint(task, randomUUID(), 2)), "23514");
    // Neither can a revision move to another task, or skip a number.
    await expectCode(insert("execution_blueprints", blueprint(await makeTask(), id, 2)), "23514");
    await expectCode(insert("execution_blueprints", blueprint(task, id, 3)), "23514");
    // Without its plan_revision the new revision fails at COMMIT.
    await expectCode(insert("execution_blueprints", blueprint(task, id, 2)), "23503");
    await revise(task, id, 1);
    await expectCode(revise(task, id, 1), "23505");
    await expectCode(insert("plan_revisions", planRevision(id, 1)), "23505");
    await expectCode(insert("plan_revisions", planRevision(id, 2)), "23503");
    await expectCode(insert("plan_revisions", planRevision(id, 1, { to_revision: 3 })), "23514");
    await expectCode(insert("plan_revisions", planRevision(id, 1, { reason: "  " })), "23514");
    await expectCode(insert("plan_revisions", planRevision(id, 1, { document: {} })), "23514");
  });

  it("checks columns against documents and the other invariants", async () => {
    const { task, id, packId } = await setup();
    const otherTask = await makeTask();
    await expectCode(insert("execution_blueprints", blueprint(otherTask, randomUUID(), 0)), "23514");
    for (const document of [{}, [], { blueprint_id: id, task_id: otherTask, revision: "1" }]) {
      await expectCode(insert("execution_blueprints", blueprint(otherTask, id, 1, { document })), "23514");
    }

    const workflow = (extra: Row = {}, doc: Row = {}): Row => {
      const row: Row = {
        id: randomUUID(), organization_id: orgA, task_id: task, version: 1, risk: "R1",
        change_radius: "LOCAL", intent_depth: "L1", budget_class: "LIGHT", ...extra
      };
      row.document = {
        workflow_id: row.id, task_id: task, risk: row.risk, change_radius: row.change_radius,
        intent_depth: row.intent_depth, budget_class: row.budget_class, ...doc
      };
      return row;
    };
    await insert("adaptive_workflows", workflow());
    await expectCode(insert("adaptive_workflows", workflow()), "23505");
    for (const column of ["risk", "change_radius", "intent_depth", "budget_class"]) {
      await expectCode(insert("adaptive_workflows", workflow({ version: 2, [column]: "NOPE" })), "23514");
      await expectCode(insert("adaptive_workflows", workflow({ version: 2 }, { [column]: null })), "23514");
    }
    await expectCode(insert("adaptive_workflows", workflow({ version: 2, intent_id: randomUUID() })), "23503");

    const run = (extra: Row = {}): Row => ({
      organization_id: orgA, task_id: task, plan: { task_id: task }, iterations_used: 1,
      budget_used: 1, status: "READY", rounds: "[]", ...extra
    });
    await insert("context_retrieval_runs", run());
    await insert("context_retrieval_runs", run({ status: "BLOCKED", block_reason: "missing" }));
    for (const bad of [
      { status: "BLOCKED" }, { status: "BLOCKED", block_reason: " " }, { block_reason: "x" },
      { status: "DONE" }, { iterations_used: -1 }, { rounds: {} }, { plan: {} }
    ]) {
      await expectCode(insert("context_retrieval_runs", run(bad)), "23514");
    }

    await expectCode(insert("context_packs", pack(task, { version: 2, measured_tokens: 101 })), "23514");
    await expectCode(insert("context_packs", pack(task, { version: 2 }, ["spec"])), "23514");
    await expectCode(insert("context_packs", pack(task, { version: 2, token_budget: 0, measured_tokens: 0 })), "23514");
    await expectCode(insert("context_packs", pack(task, { version: 2, measurement_method: " " })), "23514");
    await expectCode(insert("context_packs", pack(task, { version: 2, status: "BLOCKED" })), "23514");
    await expectCode(insert("context_packs", pack(task, { version: 2, document: {} })), "23514");
    await expectCode(insert("context_packs", pack(task)), "23505");
    await insert("context_packs", pack(task,
      { version: 2, measured_tokens: 101, status: "BLOCKED", block_reason: "over budget" }, ["spec"]));

    await insert("execution_step_handoffs", handoff(task, id, packId));
    const noResources = handoff(task, id, packId);
    delete noResources.authorized_resources;
    await expectCode(insert("execution_step_handoffs", noResources), "23502");
    const missingInDocument = handoff(task, id, packId);
    delete (missingInDocument.document as Row).authorized_resources;
    await expectCode(insert("execution_step_handoffs", missingInDocument), "23514");
    await expectCode(insert("execution_step_handoffs", handoff(task, id, packId, 1, { step_id: "" })), "23514");
    await expectCode(insert("execution_step_handoffs", handoff(task, id, randomUUID())), "23503");
    await expectCode(insert("execution_step_handoffs", handoff(task, id, packId, 9)), "23503");
  });

  it("rejects rows that cross organizations or tasks", async () => {
    const { task, id, packId } = await setup();
    const foreignTask = await makeTask(orgB);
    await expectCode(insert("execution_blueprints", blueprint(foreignTask, randomUUID())), "23503");
    await expectCode(insert("context_packs", pack(foreignTask)), "23503");
    await expectCode(insert("context_retrieval_runs", {
      organization_id: orgA, task_id: foreignTask, plan: { task_id: foreignTask },
      iterations_used: 0, budget_used: 0, status: "READY", rounds: "[]"
    }), "23503");
    const workflowId = randomUUID();
    await expectCode(insert("adaptive_workflows", {
      id: workflowId, organization_id: orgA, task_id: foreignTask, risk: "R1", change_radius: "LOCAL",
      intent_depth: "L1", budget_class: "LIGHT",
      document: {
        workflow_id: workflowId, task_id: foreignTask, risk: "R1", change_radius: "LOCAL",
        intent_depth: "L1", budget_class: "LIGHT"
      }
    }), "23503");
    await expectCode(insert("plan_revisions", planRevision(id, 1, { organization_id: orgB })), "23503");
    await expectCode(insert("execution_step_handoffs", handoff(task, id, packId, 1, { organization_id: orgB })), "23503");
    // Same organization, but the pack belongs to another task.
    const second = await setup();
    await expectCode(insert("execution_step_handoffs", handoff(task, id, second.packId)), "23503");
    await expectCode(insert("execution_step_handoffs", handoff(second.task, id, second.packId)), "23503");
    await expectCode(insert("context_packs", pack(task, { version: 2, retrieval_run_id: randomUUID() })), "23503");
  });

  it("rejects a handoff that uses a BLOCKED context pack", async () => {
    const { task, id } = await setup();
    const blocked = pack(task, { version: 2, status: "BLOCKED", block_reason: "missing" }, ["spec"]);
    await insert("context_packs", blocked);
    await expectCode(insert("execution_step_handoffs", handoff(task, id, blocked.id)), "23514");
  });

  it("rejects a handoff for a stale revision", async () => {
    const { task, id, packId } = await setup();
    await revise(task, id, 1);
    await expectCode(insert("execution_step_handoffs", handoff(task, id, packId, 1)), "40001");
    await insert("execution_step_handoffs", handoff(task, id, packId, 2));
    await owner.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await expectCode(insert("execution_step_handoffs", handoff(task, id, packId, 2)), "25001");
    await owner.query("ROLLBACK");
  });

  it("serializes a new revision and a handoff across two connections", async () => {
    // Revision first: the handoff waits and, once it commits, is stale.
    const first = await setup();
    await owner.query("BEGIN");
    await insert("execution_blueprints", blueprint(first.task, first.id, 2));
    await insert("plan_revisions", planRevision(first.id, 1));
    const late = expectCode(
      insert("execution_step_handoffs", handoff(first.task, first.id, first.packId), other), "40001");
    await waitUntilBlocked(other);
    await owner.query("COMMIT");
    await late;

    // Handoff first: the revision waits until the handoff commits.
    const second = await setup();
    await owner.query("BEGIN");
    await insert("execution_step_handoffs", handoff(second.task, second.id, second.packId));
    const revision = revise(second.task, second.id, 1, other);
    await waitUntilBlocked(other);
    await owner.query("COMMIT");
    await revision;
  });

  it("rejects a BLOCKED pack that commits while the handoff waits for the lock", async () => {
    const { task, id } = await setup();
    const blocked = pack(task, { version: 2, status: "BLOCKED", block_reason: "missing" }, ["spec"]);
    await owner.query("BEGIN");
    await insert("execution_blueprints", blueprint(task, id, 2));
    await insert("plan_revisions", planRevision(id, 1));
    await insert("context_packs", blocked);
    const waiting = expectCode(
      insert("execution_step_handoffs", handoff(task, id, blocked.id, 2), other), "23514");
    await waitUntilBlocked(other);
    await owner.query("COMMIT");
    await waiting;
  });

  it("is append-only even for the owner, and the runtime role only gets SELECT and INSERT", async () => {
    const { task, id, packId } = await setup();
    await revise(task, id, 1);
    await insert("execution_step_handoffs", handoff(task, id, packId, 2));
    await insert("context_retrieval_runs", {
      organization_id: orgA, task_id: task, plan: { task_id: task }, iterations_used: 0,
      budget_used: 0, status: "READY", rounds: "[]"
    });
    const workflowId = randomUUID();
    await insert("adaptive_workflows", {
      id: workflowId, organization_id: orgA, task_id: task, risk: "R1", change_radius: "LOCAL",
      intent_depth: "L1", budget_class: "LIGHT",
      document: {
        workflow_id: workflowId, task_id: task, risk: "R1", change_radius: "LOCAL",
        intent_depth: "L1", budget_class: "LIGHT"
      }
    });
    for (const table of TABLES) {
      await expectCode(owner.query(`UPDATE ${table} SET created_at = NOW()`), "23514");
      await expectCode(owner.query(`DELETE FROM ${table}`), "23514");
    }

    const privileges = (await owner.query(
      `SELECT table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS p
         FROM information_schema.role_table_grants
        WHERE grantee = $1 AND table_schema = $2 AND table_name = ANY($3)
        GROUP BY table_name ORDER BY table_name`, [role, schema, TABLES])).rows;
    expect(privileges).toEqual(TABLES.map(table_name => ({ table_name, p: "INSERT,SELECT" })));

    await owner.query(`SET ROLE "${role}"`);
    for (const table of TABLES) {
      await expectCode(owner.query(`UPDATE ${table} SET created_at = NOW()`), "42501");
      await expectCode(owner.query(`DELETE FROM ${table}`), "42501");
      await expectCode(owner.query(`TRUNCATE ${table}`), "42501");
    }
    // The triggers (SECURITY INVOKER) work with the restricted role.
    await insert("execution_step_handoffs", handoff(task, id, packId, 2));
    await expectCode(insert("execution_step_handoffs", handoff(task, id, packId, 1)), "40001");
    await owner.query("RESET ROLE");
  });

  it("states no GRANT/REVOKE and both provisioning scripts carry identical statements", async () => {
    const migration = await readFile(path.join(DEFAULT_MIGRATIONS_DIR, MIGRATION), "utf8");
    const code = migration.split("\n").filter(line => !line.trim().startsWith("--")).join("\n");
    expect(code).not.toMatch(/\b(GRANT|REVOKE)\b|SECURITY DEFINER/);
    const [local, staging] = await Promise.all(SCRIPTS.map(async file =>
      (await readFile(file, "utf8")).replaceAll("\r\n", "\n")));
    for (const tag of ["jev_blueprint_revoke", "jev_blueprint_grant"]) {
      expect(block(local!, tag)).toBe(block(staging!, tag));
    }
  });
});
