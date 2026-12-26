import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, DEFAULT_MIGRATIONS_DIR, migrate } from "@jev/db";
import { hashPassword } from "@jev/auth";
import { decisionBlockers, readReviewState } from "@jev/control";
import { buildApi } from "./app.js";

// PLT-043 routes and the delivery gate under the RESTRICTED runtime role; fixtures are created as the migrator.
const admin = createDatabasePool();
const role = `jev_rt_art_${randomBytes(5).toString("hex")}`;
let runtime: Pool;
let app: ReturnType<typeof buildApi>;
const password = "artifact-review-password-1";
const [org, project, otherProject, repo] = Array.from({ length: 4 }, () => randomUUID()) as string[];
const users = [["admin", "ADMIN"], ["developer", "DEVELOPER"], ["auditor", "AUDITOR"], ["client", "CLIENT"],
  ["outsider", "DEVELOPER"]] as const;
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

  await admin.query("INSERT INTO organizations (id, name) VALUES ($1,'AR')", [org]);
  for (const id of [project, otherProject]) {
    await admin.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$2,'P')", [id, org]);
  }
  await admin.query("INSERT INTO repositories (id, project_id, full_name, role) VALUES ($1,$2,$3,'backend')",
    [repo, project, `novo34/ar-${repo}`]);
  const hash = hashPassword(password);
  for (const [name, userRole] of users) {
    const id = randomUUID();
    ids.set(name, id);
    await admin.query(
      "INSERT INTO users (id, organization_id, email, display_name, role, password_hash) VALUES ($1,$2,$3,$4,$5,$6)",
      [id, org, `ar-${name}-${org}@test.local`, name, userRole, hash]);
    if (["developer", "auditor", "client"].includes(name)) {
      await admin.query("INSERT INTO project_memberships (project_id, user_id, role) VALUES ($1,$2,$3)", [project, id, userRole]);
    }
    const login = await app.inject({
      method: "POST", url: "/auth/login", payload: { organizationId: org, email: `ar-${name}-${org}@test.local`, password }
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

const base = `/projects/${project}`;
const get = (url: string, who = "admin") => app.inject({ method: "GET", url: base + url, headers: headers[who] });
const post = (url: string, payload: object, who = "admin") =>
  app.inject({ method: "POST", url: base + url, payload, headers: headers[who] });
const sha = (content: string) => createHash("sha256").update(content).digest("hex");
const audits = async (action: string) => (await admin.query(
  "SELECT actor_id, evidence FROM audit_events WHERE project_id = $1 AND action = $2", [project, action])).rows;
async function document(content: string, kind = "PRD") {
  const response = await post("/documents", { kind, title: `${kind} de prueba`, content }, "developer");
  expect(response.statusCode, response.body).toBe(201);
  return response.json().artifact_id as string;
}
async function task(status = "PLANNED") {
  const id = (await admin.query("INSERT INTO tasks (project_id, repository_id, title) VALUES ($1,$2,'T') RETURNING id",
    [project, repo])).rows[0].id as string;
  if (status !== "PLANNED") {
    // How a task got there is not under test.
    await admin.query("BEGIN; ALTER TABLE tasks DISABLE TRIGGER USER; " +
      `UPDATE tasks SET status = '${status}' WHERE id = '${id}'; ALTER TABLE tasks ENABLE TRIGGER USER; COMMIT`);
  }
  return id;
}
const impact = (taskId: string, over: object = {}) => ({ taskId, severity: "CRITICAL", affected_artifacts: ["SPEC"],
  required_updates: ["SPEC"], optional_updates: [], no_change_rationale: [], trace_links: [], drift_findings: [], ...over });

describe("document revisions, comments and decisions", () => {
  it("binds comments and decisions to the exact revision and leaves decisions stale", async () => {
    const first = "# PRD\nEl usuario paga con tarjeta.\n";
    const id = await document(first);
    const url = `/artifacts/${id}`;
    const comment = { revision: 1, sha256: sha(first), selector: "paga con tarjeta", text: "¿Y en efectivo?" };

    expect((await post(`${url}/comments`, { ...comment, selector: "paga en efectivo" })).json().error).toBe("SELECTOR_NOT_FOUND");
    expect((await post(`${url}/comments`, { ...comment, sha256: sha("x") })).json().error).toBe("REVISION_STALE");
    expect((await post(`${url}/comments`, { ...comment, revision: 2 })).json().error).toBe("REVISION_NOT_FOUND");
    const commentId = (await post(`${url}/comments`, comment, "developer")).json().comment_id as string;

    const decision = { revision: 1, sha256: sha(first), decision: "REQUEST_CHANGES", reason: "Falta el efectivo" };
    for (const who of ["developer", "auditor", "client"]) {
      expect((await post(`${url}/decisions`, decision, who)).statusCode, who).toBe(403);
    }
    expect((await post(`${url}/decisions`, decision, "outsider")).statusCode).toBe(404);
    expect((await post(`${url}/decisions`, { ...decision, reason: " " })).json().error).toBe("REASON_REQUIRED");
    // Two people decide at once: one wins.
    const race = await Promise.all([post(`${url}/decisions`, decision), post(`${url}/decisions`, { ...decision, decision: "APPROVE" })]);
    expect(race.map((response) => response.statusCode).sort()).toEqual([201, 409]);
    expect((await audits("artifact.decided")).length).toBe(1);
    const won = (await get(url)).json();
    expect(won.review).toMatchObject({ artifact_id: id, revision: 1, decided_by: ids.get("admin"),
      resulting_revision: won.review.decision === "REQUEST_CHANGES" ? 2 : null });
    expect(Object.keys(won.review).sort()).toEqual(
      ["artifact_id", "comments", "decided_by", "decision", "resulting_revision", "revision"]);
    expect(won.review.comments).toEqual([{ comment_id: commentId, selector: comment.selector, text: comment.text, status: "OPEN" }]);

    const second = "# PRD\nEl usuario paga como quiera.\n";
    expect((await post(`${url}/revisions`, { baseRevision: 1, content: first }, "developer")).json().error).toBe("NO_CHANGES");
    expect((await post(`${url}/revisions`, { baseRevision: 1, content: second }, "developer")).statusCode).toBe(201);
    expect((await post(`${url}/revisions`, { baseRevision: 1, content: "otra" }, "developer")).json().error).toBe("REVISION_STALE");
    expect((await post(`${url}/decisions`, { ...decision, decision: "APPROVE" })).json().error).toBe("REVISION_STALE");

    const after = (await get(url, "auditor")).json();
    expect(after).toMatchObject({ revision: 2, content: second, content_sha256: sha(second), canWrite: false, canDecide: false });
    expect(after.review).toMatchObject({ decision: "PENDING", comments: [] });
    expect(after.decisions).toMatchObject([{ revision: 1, stale: true }]);
    expect(after.comments).toMatchObject([{ comment_id: commentId, revision: 1, status: "SUPERSEDED" }]);
    expect((await get(`${url}?revision=1`)).json().content).toBe(first);

    expect((await post(`${url}/comments/${commentId}/resolution`, { text: "Hecho en la 2" }, "developer")).statusCode).toBe(201);
    expect((await post(`${url}/comments/${commentId}/resolution`, { text: "otra vez" }, "developer")).statusCode).toBe(409);
    expect((await get(url)).json().comments).toMatchObject([{ status: "RESOLVED", resolution: "Hecho en la 2" }]);
    const listed = (await get("/artifacts")).json().artifacts.find((entry: { artifact_id: string }) => entry.artifact_id === id);
    expect(listed).toMatchObject({ revision: 2, stale: true, unresolvedComments: 0, decisionRevision: 1 });
  });

  it("refuses credentials and oversize content, keeps hostile markup as text and only appends", async () => {
    const hostile = "<script>alert(1)</script> [x](javascript:alert(1))";
    const id = await document(hostile, "ADR");
    expect((await get(`/artifacts/${id}`)).json().content).toBe(hostile);
    const leak = await post("/documents", { kind: "SPEC", title: "t", content: "token ghp_" + "a".repeat(36) });
    expect(leak.json().error).toBe("CREDENTIAL_REJECTED");
    expect((await post("/documents", { kind: "SPEC", title: "t", content: "a".repeat(200_001) })).statusCode).toBe(400);
    expect((await post("/documents", { kind: "SPEC", title: "t", content: "c" }, "auditor")).statusCode).toBe(403);
    expect((await get("/artifacts", "outsider")).statusCode).toBe(404);
    expect((await get("/artifacts", "client")).statusCode).toBe(403);
    expect((await get(`/artifacts/document:${randomUUID()}`)).statusCode).toBe(404);
    const elsewhere = await app.inject({ method: "GET", url: `/projects/${otherProject}/artifacts/${id}`, headers: headers.admin });
    expect(elsewhere.statusCode).toBe(404);
    for (const table of ["artifact_revisions", "artifact_comments", "artifact_decisions", "documentation_impacts",
      "documentation_impact_resolutions"]) {
      await expect(runtime.query(`DELETE FROM ${table}`), table).rejects.toMatchObject({ code: "42501" });
      await expect(admin.query(`TRUNCATE ${table} CASCADE`), table).rejects.toMatchObject({ code: "23514" });
    }
    // Revision 3 without revision 2 is refused by the database itself.
    await expect(admin.query(
      `INSERT INTO artifact_revisions (organization_id, project_id, document_id, revision, kind, title, content, content_sha256, created_by)
       VALUES ($1,$2,$3,3,'ADR','t','c',$4,$5)`, [org, project, id.split(":")[1], sha("c"), ids.get("admin")]))
      .rejects.toMatchObject({ code: "23503" });
  });
});

describe("plans and evidence come from their own tables", () => {
  it("reviews a finished verification as an immutable revision", async () => {
    const taskId = await task();
    const run = async (head: string, verdict: string) => admin.query(
      `INSERT INTO task_runs (task_id, correlation_id, status, head_sha, metadata, started_at, finished_at)
       VALUES ($1,gen_random_uuid(),'SUCCEEDED',$2,$3::jsonb,NOW(),clock_timestamp())`, [taskId, head, JSON.stringify({ verdict })]);
    await run("a".repeat(40), "REJECTED");
    const url = `/artifacts/evidence:${taskId}`;
    const first = (await get(url, "auditor")).json();
    expect(first.artifact).toMatchObject({ kind: "EVIDENCE", latestRevision: 1 });
    expect(first.content).toContain('"verdict": "REJECTED"');
    expect((await post(`${url}/decisions`, { revision: 1, sha256: first.content_sha256, decision: "APPROVE" })).statusCode).toBe(201);
    expect((await post(`${url}/revisions`, { baseRevision: 1, content: "x" })).json().error).toBe("READ_ONLY_ARTIFACT");
    await run("b".repeat(40), "PASSED");
    expect((await get(url)).json().decisions).toMatchObject([{ revision: 1, stale: true }]);
    const list = (await get("/artifacts")).json().artifacts;
    expect(list.find((entry: { artifact_id: string }) => entry.artifact_id === `evidence:${taskId}`))
      .toMatchObject({ revision: 2, stale: true, decision: "APPROVE" });
  });

  it("shows a plan only to who may write, as blueprint routes do", async () => {
    const taskId = await task();
    const blueprintId = randomUUID();
    await admin.query(
      `INSERT INTO execution_blueprints (organization_id, task_id, blueprint_id, revision, document, created_by)
       VALUES ($1,$2,$3,1,$4::jsonb,'planner')`,
      [org, taskId, blueprintId, JSON.stringify({ blueprint_id: blueprintId, task_id: taskId, revision: 1, goal: "PLAN-MARK" })]);
    const url = `/artifacts/plan:${blueprintId}`;
    const plan = (await get(url, "developer")).json();
    expect(plan.content).toContain("PLAN-MARK");
    expect((await get(url, "auditor")).statusCode).toBe(403);
    expect((await get("/artifacts", "auditor")).body).not.toContain(`plan:${blueprintId}`);
    expect((await post(`${url}/comments`, { revision: 1, sha256: plan.content_sha256, selector: "PLAN-MARK", text: "ok" }, "developer"))
      .body).toContain("comment_id");
  });
});

describe("documentation impact blocks delivery", () => {
  const documentation = async (taskId: string) => (await get("/artifacts")).json().tasks
    .find((entry: { id: string }) => entry.id === taskId).documentation as string;
  const blockers = async (taskId: string) => decisionBlockers((await readReviewState(runtime, project, taskId))!, "APPROVED");
  const approve = async (taskId: string) => {
    // The other approval gates are not what is under test: only the impact trigger is.
    const db = await admin.connect();
    try {
      await db.query("BEGIN");
      await db.query("ALTER TABLE tasks DISABLE TRIGGER USER");
      await db.query("ALTER TABLE tasks ENABLE TRIGGER trg_guard_documentation_impact_task");
      await db.query("UPDATE tasks SET status = 'APPROVED' WHERE id = $1", [taskId]);
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }
  };

  it("is not evaluated until recorded, blocks only when critical and unresolved, and only an admin lifts it", async () => {
    const taskId = await task("AWAITING_HUMAN");
    expect(await documentation(taskId)).toBe("NOT_EVALUATED");
    expect(await blockers(taskId)).not.toContain("DOCUMENTATION_IMPACT_UNRESOLVED");

    expect((await post("/documentation-impacts", impact(taskId, { required_updates: [], affected_artifacts: ["SPEC"] }))).json().error)
      .toBe("RATIONALE_REQUIRED");
    expect((await post("/documentation-impacts", impact(taskId, { required_updates: [], no_change_rationale: ["x"] }))).json().error)
      .toBe("CRITICAL_WITHOUT_FINDINGS");
    expect((await post("/documentation-impacts", impact(taskId, { severity: "NON_CRITICAL" }), "developer")).statusCode).toBe(201);
    expect(await documentation(taskId)).toBe("PENDING");
    expect(await blockers(taskId)).not.toContain("DOCUMENTATION_IMPACT_UNRESOLVED");
    await approve(taskId);

    const impactId = (await post("/documentation-impacts", impact(taskId), "developer")).json().impact_id as string;
    expect(await documentation(taskId)).toBe("BLOCKING");
    expect(await blockers(taskId)).toContain("DOCUMENTATION_IMPACT_UNRESOLVED");
    await expect(approve(taskId)).rejects.toMatchObject({ code: "JV002" });
    // The merge cannot even be reserved.
    await expect(runtime.query(
      `INSERT INTO github_operations (organization_id, project_id, repository_id, task_id, actor_id, command_id, action, request_hash, status)
       VALUES ($1,$2,$3,$4,$5,$6,'GITHUB_MERGE_PR',$7,'PENDING')`,
      [org, project, repo, taskId, ids.get("admin"), randomUUID(), "0".repeat(64)])).rejects.toMatchObject({ code: "JV002" });
    const review = (await app.inject({ method: "GET", url: `/tasks/${taskId}/review`, headers: headers.admin })).json();
    expect(review.documentation).toBe("BLOCKING");
    expect(review.actions.approve.reasons).toContain("DOCUMENTATION_IMPACT_UNRESOLVED");
    expect(review.actions.merge.reasons).toContain("DOCUMENTATION_IMPACT_UNRESOLVED");

    const url = `/documentation-impacts/${impactId}/resolution`;
    const resolution = { outcome: "ACCEPTED", reason: "Se actualiza en la siguiente entrega" };
    expect((await post(url, resolution, "developer")).statusCode).toBe(403);
    expect((await post(url, resolution)).statusCode).toBe(201);
    expect((await post(url, resolution)).json().error).toBe("ALREADY_RESOLVED");
    expect(await audits("documentation.impact_resolved")).toMatchObject([{ actor_id: ids.get("admin") }]);
    expect(await blockers(taskId)).not.toContain("DOCUMENTATION_IMPACT_UNRESOLVED");
    await approve(taskId);
  });
});
