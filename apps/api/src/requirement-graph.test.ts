import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, DEFAULT_MIGRATIONS_DIR, migrate } from "@jev/db";
import { hashPassword } from "@jev/auth";
import { buildApi } from "./app.js";

// PLT-044 routes end to end under the RESTRICTED runtime role; fixtures are created as the migrator.
const admin = createDatabasePool();
const role = `jev_rt_graph_${randomBytes(5).toString("hex")}`;
let runtime: Pool;
let app: ReturnType<typeof buildApi>;
const password = "requirement-graph-password-1";
const [orgA, orgB, projectA, projectA2, projectB, repo] = Array.from({ length: 6 }, () => randomUUID()) as string[];
const users = [
  ["admin", orgA, "ADMIN"], ["developer", orgA, "DEVELOPER"], ["auditor", orgA, "AUDITOR"],
  ["client", orgA, "CLIENT"], ["outsider", orgA, "DEVELOPER"], ["other", orgB, "ADMIN"]
] as const;
const ids = new Map<string, string>();
const headers: Record<string, { authorization: string }> = {};

beforeAll(async () => {
  await migrate(admin);
  await admin.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  const script = await readFile(path.join(DEFAULT_MIGRATIONS_DIR, "..", "security", "provision-runtime-role.sql"), "utf8");
  await admin.query(script.replaceAll("jev_runtime", role));
  const dbPassword = randomBytes(24).toString("hex");
  await admin.query(`ALTER ROLE "${role}" PASSWORD '${dbPassword}'`);
  const url = new URL(process.env.DATABASE_URL!);
  url.username = role;
  url.password = dbPassword;
  runtime = createDatabasePool({ connectionString: url.toString() });
  app = buildApi({ pool: runtime });

  await admin.query("INSERT INTO organizations (id, name) VALUES ($1,'RG A'), ($2,'RG B')", [orgA, orgB]);
  for (const [project, org] of [[projectA, orgA], [projectA2, orgA], [projectB, orgB]]) {
    await admin.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$2,'P')", [project, org]);
  }
  await admin.query("INSERT INTO repositories (id, project_id, full_name, role) VALUES ($1,$2,$3,'backend')",
    [repo, projectA, `novo34/rg-${repo}`]);
  const hash = hashPassword(password);
  for (const [name, org, userRole] of users) {
    const id = randomUUID();
    ids.set(name, id);
    await admin.query(
      "INSERT INTO users (id, organization_id, email, display_name, role, password_hash) VALUES ($1,$2,$3,'U',$4,$5)",
      [id, org, `rg-${name}-${org}@test.local`, userRole, hash]);
    if (["developer", "auditor", "client"].includes(name)) {
      for (const project of [projectA, projectA2]) {
        await admin.query("INSERT INTO project_memberships (project_id, user_id, role) VALUES ($1,$2,$3)", [project, id, userRole]);
      }
    }
    const login = await app.inject({
      method: "POST", url: "/auth/login", payload: { organizationId: org, email: `rg-${name}-${org}@test.local`, password }
    });
    headers[name] = { authorization: `Bearer ${login.json().token}` };
  }
});
afterAll(async () => {
  await app?.close();
  await runtime?.end();
  await admin.query(`DROP OWNED BY "${role}"`);
  await admin.query(`DROP ROLE "${role}"`);
  await admin.end();
});

const get = (url: string, who = "admin") => app.inject({ method: "GET", url, headers: headers[who] });
const post = (url: string, payload: object, who = "admin") => app.inject({ method: "POST", url, payload, headers: headers[who] });
const graphUrl = (project = projectA) => `/projects/${project}/requirement-graph`;
const node = async (type: string, key: string, project = projectA) => {
  const response = await post(`${graphUrl(project)}/nodes`, { type, key, label: `${type} ${key}` });
  expect(response.statusCode, response.body).toBe(201);
  return response.json().node.id as string;
};
const edge = (from: string, relation: string, to: string, project = projectA, who = "admin") =>
  post(`${graphUrl(project)}/edges`, { from, to, relation }, who);

async function requirement(key: string, project = projectA) {
  return (await admin.query(
    "INSERT INTO requirements (project_id, requirement_key, title, description) VALUES ($1,$2,'T','D') RETURNING id",
    [project, key])).rows[0].id as string;
}
async function task(requirementId: string) {
  const id = (await admin.query("INSERT INTO tasks (project_id, repository_id, title) VALUES ($1,$2,'T') RETURNING id",
    [projectA, repo])).rows[0].id as string;
  await admin.query("INSERT INTO task_requirements (task_id, requirement_id) VALUES ($1,$2)", [id, requirementId]);
  return id;
}
async function commit(taskId: string, sha: string, status = "SUCCESS", action = "GITHUB_COMMIT_FILES") {
  const command = randomUUID();
  await admin.query(
    `INSERT INTO github_operations (organization_id, project_id, repository_id, task_id, actor_id, command_id, action, request_hash, status)
     VALUES ($1,$2,$3,$4,$5,$6,$8,$7,'PENDING')`,
    [orgA, projectA, repo, taskId, ids.get("admin"), command, "a".repeat(64), action]);
  await admin.query("UPDATE github_operations SET status = $2, result = $3::jsonb WHERE command_id = $1",
    [command, status, status === "SUCCESS" ? JSON.stringify({ commit: { sha } }) : null]);
}
async function verification(taskId: string, sha: string, verdict: string | null, test: string | null, absent = false) {
  await admin.query(
    `INSERT INTO task_runs (task_id, status, correlation_id, head_sha, metadata, finished_at)
     VALUES ($1,$2,$3,$4,$5::jsonb,NOW())`,
    [taskId, verdict ? "SUCCEEDED" : "FAILED", randomUUID(), sha,
      JSON.stringify({ verdict, evidence: [
        ...(test ? [{ id: "cmd:test", type: "TEST", result: test }] : []),
        ...(absent ? [{ id: "absent:E2E", type: "E2E", result: "ABSENT" }] : [])] })]);
}
async function release(taskId: string, sha: string, status: string, kind = "production", createdAt = new Date()) {
  const environment = (await admin.query(
    "INSERT INTO environments (project_id, repository_id, kind, name) VALUES ($1,$2,$3,$4) RETURNING id",
    [projectA, repo, kind, randomUUID()])).rows[0].id;
  await admin.query(
    "INSERT INTO deployments (project_id, repository_id, environment_id, task_id, revision, status, url, created_at) VALUES ($1,$2,$3,$4,$5,$6,'https://rg.test',$7)",
    [projectA, repo, environment, taskId, sha, status, createdAt]);
}
const traceOf = async (key: string) => {
  const response = await get(`/projects/${projectA}/requirement-trace?limit=100`);
  expect(response.statusCode, response.body).toBe(200);
  return response.json().requirements.find((entry: { key: string }) => entry.key === key);
};
const statuses = (entry: { links: Record<string, { status: string }> }) =>
  Object.fromEntries(Object.entries(entry.links).map(([name, link]) => [name, link.status]));
const sha = () => randomBytes(20).toString("hex");

describe("requirement graph", () => {
  it("persists documents and derives the whole chain to the release", async () => {
    const full = await requirement("R-FULL");
    const goal = await node("BUSINESS_GOAL", "G1");
    const prd = await node("PRD_CAPABILITY", "P1");
    const adr = await node("ADR", "A1");
    const phase = await node("ROADMAP_PHASE", "F1");
    for (const [from, relation, to] of [[prd, "REFINES", goal], [full, "REFINES", prd], [adr, "DECIDES", full], [phase, "PLANS", adr]]) {
      expect((await edge(from!, relation!, to!)).statusCode).toBe(201);
    }
    const taskId = await task(full);
    const head = sha();
    await commit(taskId, head);
    await verification(taskId, head, "PASSED", "PASS");
    await release(taskId, head, "VERIFIED");

    const entry = await traceOf("R-FULL");
    expect(statuses(entry)).toEqual({
      goal: "PRESENT", prd: "PRESENT", spec: "PRESENT", adr: "PRESENT", roadmap: "PRESENT", task: "PRESENT",
      code: "PRESENT", test: "VERIFIED", evidence: "VERIFIED", release: "VERIFIED"
    });
    expect(entry).toMatchObject({ state: "VERIFIED", missing: [], verification: "VERIFIED", criterionCoverage: "MISSING" });

    const graph = (await get(graphUrl())).json();
    expect(Object.keys(graph)).toEqual(["nodes", "edges"]);
    expect(new Set(graph.nodes.map((n: { type: string }) => n.type)).size).toBe(10);
    for (const n of graph.nodes) expect(Object.keys(n)).toEqual(["id", "type", "label"]);

    // Impact of the goal reaches the release, each node once, despite a cycle.
    const other = await requirement("R-CYCLE");
    expect((await edge(full, "DEPENDS_ON", other)).statusCode).toBe(201);
    expect((await edge(other, "DEPENDS_ON", full)).statusCode).toBe(201);
    const impact = (await get(`${graphUrl()}/nodes/${goal}/impact`)).json();
    const types = impact.impacted.map((n: { type: string }) => n.type);
    expect(types).toContain("RELEASE");
    expect(impact.impacted.map((n: { id: string }) => n.id)).toContain(other);
    expect(new Set(impact.impacted.map((n: { id: string }) => n.id)).size).toBe(impact.impacted.length);
    expect(impact.truncated).toBe(false);
    expect((await get(`${graphUrl()}/nodes/${goal}/impact?depth=1`)).json()).toMatchObject({ impacted: [{ id: prd }], truncated: true });
    expect((await get(`${graphUrl()}/nodes/${randomUUID()}/impact`)).statusCode).toBe(404);

    // A phase and an ADR reach the tasks of what they plan or decide; a requirement does not reach its phase's others.
    const sibling = await requirement("R-SIBLING");
    expect((await edge(phase, "PLANS", sibling)).statusCode).toBe(201);
    const reach = async (id: string) =>
      (await get(`${graphUrl()}/nodes/${id}/impact`)).json().impacted.map((n: { id: string }) => n.id);
    expect(await reach(phase)).toEqual(expect.arrayContaining([adr, full, sibling, taskId]));
    expect(await reach(adr)).toEqual(expect.arrayContaining([full, taskId]));
    expect(await reach(adr)).not.toContain(sibling);
    expect(await reach(full)).toContain(phase);
    expect(await reach(full)).not.toContain(sibling);
  });

  it("reports each missing, failed and unverified link without inventing it", async () => {
    await requirement("R-BARE");
    expect((await traceOf("R-BARE")).missing)
      .toEqual(["goal", "prd", "adr", "roadmap", "task", "code", "test", "evidence", "release"]);

    const failed = await task(await requirement("R-FAILED"));
    const head = sha();
    await commit(failed, head);
    await verification(failed, head, "REJECTED", "FAIL");
    await release(failed, head, "VERIFIED");
    // Inserted last by a transaction that began first: insertion order decides, not created_at.
    await release(failed, head, "FAILED", "production", new Date(Date.now() - 3_600_000));
    expect(statuses(await traceOf("R-FAILED"))).toMatchObject({ test: "FAILED", evidence: "FAILED", release: "FAILED" });

    // A newer commit than the verified one; a staging deployment is not a release.
    const stale = await task(await requirement("R-STALE"));
    const old = sha();
    await commit(stale, old);
    await verification(stale, old, "PASSED", "PASS");
    await commit(stale, sha());
    await release(stale, old, "READY", "staging");
    expect(statuses(await traceOf("R-STALE"))).toMatchObject({ code: "PRESENT", test: "UNVERIFIED", evidence: "UNVERIFIED", release: "MISSING" });

    // The answer to a later publication was lost: the branch may hold code nobody verified.
    const lost = await task(await requirement("R-LOST"));
    const known = sha();
    await commit(lost, known);
    await verification(lost, known, "PASSED", "PASS");
    await commit(lost, "", "UNKNOWN");
    expect(statuses(await traceOf("R-LOST"))).toMatchObject({ code: "PRESENT", test: "UNVERIFIED", evidence: "UNVERIFIED" });

    // A required E2E that never ran is not covered by the unit tests that passed.
    const partial = await task(await requirement("R-PARTIAL"));
    const partialSha = sha();
    await commit(partial, partialSha);
    await verification(partial, partialSha, "REJECTED", "PASS", true);
    expect(statuses(await traceOf("R-PARTIAL"))).toMatchObject({ test: "MISSING", evidence: "FAILED" });

    // A single WRITE_FILE is the head; next to another publication its order is unknown.
    const written = await task(await requirement("R-WRITTEN"));
    const file = sha();
    await commit(written, file, "SUCCESS", "GITHUB_WRITE_FILE");
    await verification(written, file, "PASSED", "PASS");
    expect(statuses(await traceOf("R-WRITTEN"))).toMatchObject({ test: "VERIFIED", evidence: "VERIFIED" });
    const later = sha();
    await commit(written, later);
    await verification(written, later, "PASSED", "PASS");
    expect(statuses(await traceOf("R-WRITTEN"))).toMatchObject({ test: "UNVERIFIED", evidence: "UNVERIFIED" });

    // Unconfirmed publication, verification without verdict or test.
    const pending = await task(await requirement("R-PENDING"));
    await commit(pending, "", "UNKNOWN");
    await verification(pending, sha(), null, null);
    expect(statuses(await traceOf("R-PENDING"))).toMatchObject({ code: "UNVERIFIED", test: "MISSING", evidence: "UNVERIFIED" });

    // One task of two without code leaves the requirement without it.
    const half = await requirement("R-HALF");
    await commit(await task(half), sha());
    await task(half);
    expect(statuses(await traceOf("R-HALF")).code).toBe("MISSING");

    const page = (await get(`/projects/${projectA}/requirement-trace?limit=2`)).json();
    expect(page.requirements).toHaveLength(2);
    const next = (await get(`/projects/${projectA}/requirement-trace?limit=2&after=${page.nextCursor}`)).json();
    expect(next.requirements[0].key > page.nextCursor).toBe(true);
  });

  it("keeps projects and organizations apart, and rejects bad edges and credentials", async () => {
    const goal = await node("BUSINESS_GOAL", "ISO");
    const foreignGoal = await node("BUSINESS_GOAL", "ISO", projectA2);
    const prd = await node("PRD_CAPABILITY", "ISO");
    const foreignReq = await requirement("R-FOREIGN", projectA2);
    expect((await edge(prd, "REFINES", foreignGoal)).statusCode).toBe(404);
    expect((await edge(foreignReq, "REFINES", prd)).statusCode).toBe(404);
    expect((await edge(goal, "REFINES", prd)).json().error).toBe("INVALID_RELATION");
    expect((await edge(prd, "DEPENDS_ON", prd)).json().error).toBe("INVALID_RELATION");
    expect((await edge(prd, "REFINES", goal)).statusCode).toBe(201);
    expect((await edge(prd, "REFINES", goal)).json().error).toBe("EDGE_EXISTS");
    expect((await post(`${graphUrl()}/nodes`, { type: "BUSINESS_GOAL", key: "ISO", label: "x" })).json().error).toBe("NODE_EXISTS");
    expect((await post(`${graphUrl()}/nodes`, { type: "TASK", key: "T", label: "x" })).statusCode).toBe(400);
    // The database itself refuses the crossed edge, whatever the service does.
    await expect(admin.query(
      `INSERT INTO requirement_graph_edges (organization_id, project_id, relation, from_type, from_node_id, to_type, to_node_id, created_by)
       VALUES ($1,$2,'REFINES','PRD_CAPABILITY',$3,'BUSINESS_GOAL',$4,$5)`,
      [orgA, projectA, prd, foreignGoal, ids.get("admin")])).rejects.toMatchObject({ code: "23503" });
    await expect(admin.query(
      `INSERT INTO requirement_graph_nodes (organization_id, project_id, node_type, node_key, label, created_by)
       VALUES ($1,$2,'ADR','x','x',$3)`, [orgB, projectA, ids.get("other")])).rejects.toMatchObject({ code: "23503" });

    for (const url of [graphUrl(), `/projects/${projectA}/requirement-trace`, `/projects/${projectA}/decisions`]) {
      expect((await get(url, "other")).statusCode, url).toBe(403);
      expect((await get(url, "outsider")).statusCode, url).toBe(403);
      expect((await get(url, "client")).statusCode, url).toBe(403);
      expect((await app.inject({ method: "GET", url })).statusCode, url).toBe(401);
    }
    expect((await get(graphUrl(projectA2))).json().nodes.map((n: { id: string }) => n.id).sort()).toEqual([foreignGoal, foreignReq].sort());
    for (const who of ["auditor", "client", "other"]) {
      expect((await post(`${graphUrl()}/nodes`, { type: "ADR", key: who, label: "x" }, who)).statusCode, who).toBe(403);
    }

    const secret = `ghp_${"a".repeat(36)}`;
    expect((await post(`${graphUrl()}/nodes`, { type: "ADR", key: "s", label: secret })).json().error).toBe("CREDENTIAL_REJECTED");
    expect((await post(`/projects/${projectA}/decisions`, decision({ evidence: [secret] }))).json().error).toBe("CREDENTIAL_REJECTED");
    const audit = await admin.query(
      "SELECT DISTINCT action FROM audit_events WHERE project_id = $1 AND action LIKE 'requirement_graph.%' ORDER BY action", [projectA]);
    expect(audit.rows.map((row) => row.action)).toEqual(["requirement_graph.edge_created", "requirement_graph.node_created"]);
  });
});

describe("quality matrix filter", () => {
  it("filters and counts the whole project across pages, for the same people as the trace", async () => {
    const project = randomUUID();
    await admin.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$2,'Q')", [project, orgA]);
    const repository = randomUUID();
    await admin.query("INSERT INTO repositories (id, project_id, full_name, role) VALUES ($1,$2,$3,'backend')",
      [repository, project, `novo34/q-${repository}`]);
    // Q-0..Q-5: odd ones have a task and a rejected verification (FAILED), even ones have nothing (MISSING).
    for (let index = 0; index < 6; index++) {
      const id = await requirement(`Q-${index}`, project);
      if (index % 2 === 0) continue;
      const taskId = (await admin.query("INSERT INTO tasks (project_id, repository_id, title) VALUES ($1,$2,'Arreglar') RETURNING id",
        [project, repository])).rows[0].id;
      await admin.query("INSERT INTO task_requirements (task_id, requirement_id) VALUES ($1,$2)", [taskId, id]);
      await verification(taskId, sha(), "REJECTED", "FAIL");
    }
    const url = `/projects/${project}/requirement-trace`;
    const keys = (body: { requirements: Array<{ key: string }> }) => body.requirements.map((entry) => entry.key);
    const counts = { total: 6, VERIFIED: 0, UNVERIFIED: 0, MISSING: 3, FAILED: 3 };

    const first = (await get(`${url}?state=FAILED&limit=2`)).json();
    expect(keys(first)).toEqual(["Q-1", "Q-3"]);
    expect(first).toMatchObject({ counts, nextCursor: "Q-3" });
    expect(first.requirements[0]).toMatchObject({ state: "FAILED", criterionCoverage: "MISSING" });
    expect(first.nodes.map((n: { type: string }) => n.type)).toEqual(expect.arrayContaining(["TASK", "TEST", "EVIDENCE"]));
    const second = (await get(`${url}?state=FAILED&limit=2&after=Q-3`)).json();
    expect(second).toMatchObject({ counts, nextCursor: null });
    expect(keys(second)).toEqual(["Q-5"]);
    // A cursor that no longer matches the filter still continues from its key.
    expect(keys((await get(`${url}?state=MISSING&after=Q-1`)).json())).toEqual(["Q-2", "Q-4"]);
    expect((await get(`${url}?state=VERIFIED`)).json()).toMatchObject({ requirements: [], nextCursor: null, counts });
    expect(keys((await get(`${url}?state=ALL&limit=100`, "admin")).json())).toHaveLength(6);
    expect((await get(url)).json().counts).toBeUndefined();

    expect((await get(`${url}?state=PRESENT`)).statusCode).toBe(400);
    for (const who of ["client", "other", "developer"]) {
      expect((await get(`${url}?state=ALL`, who)).statusCode, who).toBe(403);
    }
    expect((await app.inject({ method: "GET", url: `${url}?state=ALL` })).statusCode).toBe(401);
  });

  it("refuses a project too large to evaluate instead of filtering part of it", async () => {
    const project = randomUUID();
    await admin.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$2,'Big')", [project, orgA]);
    await admin.query(`INSERT INTO requirements (project_id, requirement_key, title, description)
      SELECT $1, 'B-' || n, 'T', 'D' FROM generate_series(1, 5001) n`, [project]);
    const response = await get(`/projects/${project}/requirement-trace?state=ALL`);
    expect([response.statusCode, response.json().error]).toEqual([422, "GRAPH_TOO_LARGE"]);
    expect((await get(`/projects/${project}/requirement-trace?limit=1`)).statusCode).toBe(200);
  });
});

const decision = (change: object = {}) => ({
  topic: "storage", scope: "data", alternatives: ["A", "B"], selected: "A", rationale: "fit",
  evidence: ["ADR review"], affected_artifacts: ["SPEC"], status: "APPROVED", ...change
});
const record = (change: object = {}, who = "admin", project = projectA) =>
  post(`/projects/${project}/decisions`, decision(change), who);

describe("decision ledger", () => {
  it("supersedes once, within its scope, and lists what is in force", async () => {
    const first = (await record({}, "developer")).json().decision;
    expect(first).toMatchObject({ actor: ids.get("developer"), status: "APPROVED", supersedes: [] });
    const supersedes = [first.decision_id];
    expect((await record({ supersedes, scope: "ui" })).json().error).toBe("SCOPE_MISMATCH");
    expect((await record({ supersedes }, "admin", projectA2)).json().error).toBe("DECISION_NOT_FOUND");
    expect((await record({ supersedes, status: "PROPOSED" })).json().error).toBe("INVALID_SUPERSESSION");
    expect((await record({ supersedes: [randomUUID()] })).statusCode).toBe(404);

    const both = await Promise.all([record({ supersedes, selected: "B" }), record({ supersedes, selected: "C" })]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    const winner = both.find((r) => r.statusCode === 201)!.json().decision;
    const current = (await get(`/projects/${projectA}/decisions?scope=data`)).json().decisions;
    expect(current.map((d: { decision_id: string }) => d.decision_id)).toEqual([winner.decision_id]);
    const all = (await get(`/projects/${projectA}/decisions?current=false&scope=data&limit=1`)).json();
    const rest = (await get(`/projects/${projectA}/decisions?current=false&scope=data&before=${all.nextCursor}`)).json();
    expect(rest.decisions).toMatchObject([{ decision_id: first.decision_id, status: "SUPERSEDED" }]);
    expect((await get(`/projects/${projectA}/decisions`, "auditor")).statusCode).toBe(200);
    expect((await record({}, "auditor")).statusCode).toBe(403);
    expect((await record({}, "client")).statusCode).toBe(403);
  });

  it("needs project:admin to lock or reopen a locked decision", async () => {
    expect((await record({ scope: "lock", status: "LOCKED" }, "developer")).statusCode).toBe(403);
    // With a single connection, a check outside the transaction would wait for itself for ever.
    const single = createDatabasePool({ connectionString: runtime.options.connectionString, max: 1 });
    const narrow = buildApi({ pool: single });
    try {
      expect((await narrow.inject({ method: "POST", url: `/projects/${projectA}/decisions`, headers: headers.admin,
        payload: { topic: "T", scope: "lock-single", alternatives: ["a", "b"], selected: "a", rationale: "r",
          evidence: ["e"], affected_artifacts: [], status: "LOCKED" } })).statusCode).toBe(201);
    } finally {
      await narrow.close();
      await single.end();
    }
    const locked = (await record({ scope: "lock", status: "LOCKED" })).json().decision;
    const supersedes = [locked.decision_id];
    expect((await record({ scope: "lock", supersedes }, "developer")).statusCode).toBe(403);
    expect((await record({ scope: "lock", supersedes })).statusCode).toBe(201);
  });

  it("cannot be rewritten, erased or made cyclic", async () => {
    const id = (await record({ scope: "immutable" })).json().decision.decision_id;
    for (const sql of ["UPDATE decision_records SET selected = 'Z'", "DELETE FROM decision_records", "TRUNCATE decision_records"]) {
      await expect(runtime.query(sql), sql).rejects.toMatchObject({ code: "42501" });
      await expect(admin.query(sql), sql).rejects.toMatchObject({ code: "23514" });
    }
    for (const sql of ["UPDATE requirement_graph_nodes SET label = 'Z'", "DELETE FROM requirement_graph_edges"]) {
      await expect(runtime.query(sql), sql).rejects.toMatchObject({ code: "42501" });
    }
    const [a, b] = [randomUUID(), randomUUID()];
    const insert = `INSERT INTO decision_records (id, organization_id, project_id, scope, topic, actor_user_id, alternatives,
      selected, rationale, evidence, affected_artifacts, status, supersedes_id) VALUES `;
    const row = (self: string, target: string) =>
      `('${self}','${orgA}','${projectA}','immutable','t','${ids.get("admin")}','[]','s','r','[]','[]','APPROVED','${target}')`;
    await expect(runtime.query(insert + row(a, b) + "," + row(b, a))).rejects.toMatchObject({ code: "23503" });
    await expect(runtime.query(insert + row(a, a))).rejects.toMatchObject({ code: "23503" });
    expect((await admin.query("SELECT selected FROM decision_records WHERE id = $1", [id])).rows[0].selected).toBe("A");
  });
});
