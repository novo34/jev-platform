import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabasePool, createDeployment, createEnvironment, DEFAULT_MIGRATIONS_DIR, migrate } from "@jev/db";
import { hashPassword } from "@jev/auth";
import { GitHubAppClient, GitHubOperations } from "@jev/control";
import { buildApi } from "./app.js";

// PLT-021. Requests run with the RESTRICTED runtime role; fixtures use the owner.
const pool = createDatabasePool();
const role = `jev_rt_review_${randomBytes(5).toString("hex")}`;
let runtime: Pool;
let app: ReturnType<typeof buildApi>;
const password = "review-routes-password-1";
const [orgA, orgB, project, repository] = Array.from({ length: 4 }, () => randomUUID()) as [string, string, string, string];
const users = {
  admin: [randomUUID(), orgA, "ADMIN"], manager: [randomUUID(), orgA, "PROJECT_MANAGER"],
  dev: [randomUUID(), orgA, "DEVELOPER"], outsider: [randomUUID(), orgA, "PROJECT_MANAGER"],
  client: [randomUUID(), orgA, "CLIENT"], other: [randomUUID(), orgB, "ADMIN"]
} as const;
const headers: Record<string, { authorization: string }> = {};
const head = "b".repeat(40), deployed = "c".repeat(40);
const verifier = generateKeyPairSync("ed25519");
const appKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const installationId = Number.parseInt(randomBytes(5).toString("hex"), 16) + 1;
let environmentId: string, orderId: string;
let githubCalls: string[] = [];
let prMerged = false, mergeTimeout = false, prTask = "";
const promoted = "9".repeat(40);

interface Fixture { task: string; deployment: string }

const transition = (task: string, status: string, evidence: object = {}) =>
  pool.query("SELECT jev_transition_task($1,$2,'SYSTEM',NULL,'test',$3::jsonb)", [task, status, JSON.stringify(evidence)]);

// The ledger only accepts PENDING rows that are later resolved.
async function ledger(task: string, action: string, result: object, createdAt = new Date()) {
  const commandId = randomUUID();
  await pool.query(
    `INSERT INTO github_operations(organization_id,project_id,repository_id,task_id,actor_id,command_id,action,request_hash,status,created_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,'PENDING',$9)`,
    [orgA, project, repository, task, users.admin[0], commandId, action, "0".repeat(64), createdAt]);
  await pool.query("UPDATE github_operations SET status='SUCCESS',result=$2::jsonb WHERE command_id=$1", [commandId, JSON.stringify(result)]);
}

const deploy = (task: string, revision = deployed, status: "READY" | "FAILED" = "READY") => createDeployment(pool, {
  projectId: project, repositoryId: repository, environmentId, taskId: task, revision, status,
  url: "https://demo.staging.test", provider: "dokploy", metadata: {}
});

function signedReport(task: string, cycle: string) {
  const bytes = Buffer.from(JSON.stringify({ version: 1, keyId: "qa", issuer: "qa-process", organizationId: orgA,
    projectId: project, repositoryId: repository, taskId: task, verificationCycleId: cycle, repositoryFullName: "owner/review",
    pullRequestNumber: 9, commitSha: head, result: "PASS", reportSha256: "e".repeat(64),
    issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString() }));
  return { payload: bytes.toString("base64url"), signature: sign(null,
    Buffer.concat([Buffer.from("JEV/PLT-010/technical-verification/v1\n"), bytes]), verifier.privateKey).toString("base64url") };
}

/** A task waiting for a human, with ledger and staging evidence; `signed` adds the independent report. */
async function inReview({ integrated = true, signed = false } = {}): Promise<Fixture> {
  const task = (await pool.query("SELECT jev_create_task($1,$2,$3,'Alta de clientes','R2',$4::jsonb) AS id",
    [project, orderId, repository, JSON.stringify(["El formulario guarda el cliente"])])).rows[0].id as string;
  for (const status of ["READY", "RUNNING", "VERIFYING"]) await transition(task, status);
  let evidence = {};
  if (signed) {
    const cycle = (await pool.query("SELECT id, created_at FROM task_state_history WHERE task_id=$1 AND to_status='VERIFYING'", [task])).rows[0];
    while (Date.now() <= cycle.created_at.getTime()) await new Promise((resolve) => setTimeout(resolve, 1));
    evidence = { technicalVerification: signedReport(task, cycle.id) };
  }
  await transition(task, "VERIFIED", evidence);
  await transition(task, "STAGING");
  await ledger(task, "GITHUB_COMMIT_FILES", { commit: { sha: head }, files: [{ path: "src/a.ts", bytes: 3 }, { path: "old.ts", deleted: true }] });
  await ledger(task, "GITHUB_CREATE_PR", { number: 9 });
  if (integrated) await ledger(task, "GITHUB_INTEGRATE_STAGING", { merged: true, sha: deployed, headSha: head });
  const deployment = await deploy(task);
  await transition(task, "AWAITING_HUMAN", { stagingDeploymentId: deployment, revision: deployed, url: "https://demo.staging.test" });
  return { task, deployment };
}

const review = (task: string, who = "admin") =>
  app.inject({ method: "GET", url: `/tasks/${task}/review`, headers: headers[who] ?? {} });
const command = (who: string, body: object) =>
  app.inject({ method: "POST", url: "/control/commands", headers: headers[who]!, payload: body });
const decide = (f: Fixture, decision: string, who = "admin", extra: object = {}) => command(who, {
  action: "REVIEW_TASK", projectId: project, targetId: f.task,
  payload: { decision, deploymentId: f.deployment, commitSha: head,
    ...(decision === "APPROVED" ? { migrationIds: [] } : {}), ...extra }
});
const merge = (task: string, who = "admin", extra: object = {}, commandId?: string) => (prTask = task, command(who, {
  action: "GITHUB_MERGE_PR", projectId: project, targetId: repository, ...(commandId ? { commandId } : {}),
  payload: { taskId: task, number: 9, approvedSha: head, migrationIds: [], ...extra }
}));
const approvals = async (task: string) => (await pool.query("SELECT * FROM approvals WHERE task_id=$1 ORDER BY created_at", [task])).rows;
const status = async (task: string) => (await pool.query("SELECT status FROM tasks WHERE id=$1", [task])).rows[0].status;

beforeAll(async () => {
  await migrate(pool);
  await pool.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  const script = await readFile(path.join(DEFAULT_MIGRATIONS_DIR, "..", "security", "provision-runtime-role.sql"), "utf8");
  await pool.query(script.replaceAll("jev_runtime", role));
  const dbPassword = randomBytes(24).toString("hex");
  await pool.query(`ALTER ROLE "${role}" PASSWORD '${dbPassword}'`);
  const url = new URL(process.env.DATABASE_URL!);
  url.username = role;
  url.password = dbPassword;
  runtime = createDatabasePool({ connectionString: url.toString() });

  // Fake GitHub: records every call; it would happily merge if asked.
  const github = new GitHubAppClient({ appId: "1", privateKey: appKey }, { fetch: async (input, init) => {
    const target = String(input);
    githubCalls.push(`${init?.method ?? "GET"} ${target}`);
    if (target.endsWith("/access_tokens")) {
      const body = JSON.parse(String(init!.body));
      return Response.json({ token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        repositories: [{ id: 42 }], permissions: body.permissions });
    }
    if (target.endsWith("/protection")) {
      return Response.json({ enforce_admins: { enabled: true }, allow_force_pushes: { enabled: false }, allow_deletions: { enabled: false },
        required_status_checks: { strict: true, checks: [{ context: "validate", app_id: 1 }] },
        required_pull_request_reviews: { required_approving_review_count: 0, require_code_owner_reviews: false,
          require_last_push_approval: false, bypass_pull_request_allowances: { users: [], teams: [], apps: [] } } });
    }
    if (target.includes("/pulls/9/commits?")) return Response.json([{ sha: head }]);
    if (target.includes("/reviews?")) return Response.json([]);
    if (target.includes("/check-runs")) return Response.json({ total_count: 1, check_runs: [
      { id: 1, name: "validate", app: { id: 1 }, head_sha: head, status: "completed", conclusion: "success" }] });
    if (target.includes("/status?")) return Response.json({ state: "success", total_count: 0, statuses: [] });
    if (target.includes("/actions/runs")) return Response.json({ total_count: 1, workflow_runs: [{ status: "completed", conclusion: "success" }] });
    if (target.endsWith("/merge")) {
      if (mergeTimeout) throw new Error("ambiguous");
      return Response.json({ merged: true, sha: promoted });
    }
    if (target.endsWith("/pulls/9")) {
      return Response.json({ merged: prMerged, merge_commit_sha: prMerged ? promoted : null,
        number: 9, state: prMerged ? "closed" : "open", draft: false, html_url: "https://github.com/owner/review/pull/9",
        user: { id: 500, login: "app" }, head: { sha: head, ref: `feat/jev-${prTask}`, repo: { id: 42 } }, base: { ref: "main", repo: { id: 42 } } });
    }
    return Response.json({ merged: true, sha: deployed });
  } });
  const operations = new GitHubOperations(pool, github,
    { approvalMode: "single_operator", requiredChecks: [{ name: "validate", appId: 1 }] },
    [{ keyId: "qa", issuer: "qa-process", purpose: "independent_verifier",
      publicKey: verifier.publicKey.export({ type: "spki", format: "pem" }).toString() }]);
  app = buildApi({ pool: runtime, githubOperations: operations });

  await pool.query("INSERT INTO organizations (id,name) VALUES ($1,'R-A'),($2,'R-B')", [orgA, orgB]);
  await pool.query("INSERT INTO projects (id,organization_id,name) VALUES ($1,$2,'Clientes')", [project, orgA]);
  await pool.query("INSERT INTO repositories (id,project_id,full_name,role,external_repository_id) VALUES ($1,$2,'owner/review','backend','42')",
    [repository, project]);
  orderId = (await pool.query("INSERT INTO orders (project_id,objective) VALUES ($1,'Dar de alta clientes') RETURNING id", [project])).rows[0].id;
  for (const [name, [id, org, userRole]] of Object.entries(users)) {
    const email = `review-${name}-${id}@test.local`;
    await pool.query("INSERT INTO users (id,organization_id,email,display_name,role,password_hash) VALUES ($1,$2,$3,$4,$5,$6)",
      [id, org, email, name, userRole, hashPassword(password)]);
    if (["manager", "dev", "client"].includes(name)) {
      await pool.query("INSERT INTO project_memberships (project_id,user_id,role) VALUES ($1,$2,$3)", [project, id, userRole]);
    }
    const login = await app.inject({ method: "POST", url: "/auth/login", payload: { organizationId: org, email, password } });
    headers[name] = { authorization: `Bearer ${login.json().token}` };
  }
  await pool.query("INSERT INTO github_installations(installation_id,organization_id,account_id,verified_by) VALUES($1,$2,77,$3)",
    [installationId, orgA, users.admin[0]]);
  await pool.query("INSERT INTO github_repository_installations(repository_id,installation_id) VALUES($1,$2)", [repository, installationId]);
  await pool.query("INSERT INTO github_user_identities(organization_id,user_id,github_user_id,github_login) VALUES($1,$2,800,'admin')",
    [orgA, users.admin[0]]);
  environmentId = await createEnvironment(pool, {
    projectId: project, repositoryId: repository, kind: "staging", name: "staging", url: "https://demo.staging.test", metadata: {}
  });
});
beforeEach(() => { githubCalls = []; prMerged = false; mergeTimeout = false; });

afterAll(async () => {
  await app.close();
  await runtime.end();
  await pool.query(`DROP OWNED BY "${role}"`);
  await pool.query(`DROP ROLE "${role}"`);
  await pool.end();
});

describe("PLT-021 human review", () => {
  it("shows the exact staging URL, SHA, report, files and allowed actions; absent data stays absent", async () => {
    const f = await inReview();
    const response = await review(f.task);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toMatchObject({
      task: { title: "Alta de clientes", status: "AWAITING_HUMAN", criteria: ["El formulario guarda el cliente"] },
      staging: { id: f.deployment, status: "READY", url: "https://demo.staging.test", revision: deployed, stages: null, newerRevision: null },
      commitSha: head, pullRequest: { number: 9, url: "https://github.com/owner/review/pull/9" },
      changes: { complete: true, files: [{ path: "old.ts", deleted: true }, { path: "src/a.ts", deleted: false }] },
      report: null, decisions: [],
      actions: { approve: { allowed: true }, requestChanges: { allowed: true }, reject: { allowed: true },
        merge: { allowed: false, reasons: ["TASK_NOT_APPROVED", "APPROVAL_MISSING", "SIGNED_EVIDENCE_MISSING"] } }
    });
  });

  it("shows the last state of a file changed by several commits", async () => {
    const { task } = await inReview();
    // Stored newest first: only the ordering of the query can get this right.
    const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);
    await ledger(task, "GITHUB_COMMIT_FILES", { files: [{ path: "old.ts", bytes: 1 }, { path: "src/a.ts", deleted: true }] }, at(2));
    await ledger(task, "GITHUB_COMMIT_FILES", { files: [{ path: "old.ts", deleted: true }, { path: "src/a.ts", bytes: 1 }] }, at(1));
    expect((await review(task)).json().changes.files)
      .toEqual([{ path: "old.ts", deleted: false }, { path: "src/a.ts", deleted: true }]);
  });

  it("isolates organizations and projects and applies roles", async () => {
    const f = await inReview();
    expect((await review(f.task, "nobody")).statusCode).toBe(401);
    expect((await review(f.task, "other")).statusCode).toBe(404);
    expect((await review(f.task, "outsider")).statusCode).toBe(404);
    expect((await review(randomUUID())).statusCode).toBe(404);
    expect((await review(f.task, "client")).statusCode).toBe(403);
    const dev = (await review(f.task, "dev")).json();
    expect(dev.actions.approve).toEqual({ allowed: false, reasons: ["ROLE_NOT_ALLOWED"] });
    expect(dev.actions.merge.reasons).toContain("ADMIN_REQUIRED");
    for (const who of ["dev", "client", "outsider", "other"]) {
      expect((await decide(f, "APPROVED", who)).statusCode, who).toBe(403);
    }
    expect(await approvals(f.task)).toEqual([]);
    expect((await decide(f, "APPROVED", "manager")).statusCode).toBe(200);
  });

  it("rejects a decision on a snapshot that changed", async () => {
    const f = await inReview();
    const wrongSha = await decide(f, "APPROVED", "admin", { commitSha: "d".repeat(40) });
    expect(wrongSha.statusCode).toBe(409);
    expect(wrongSha.json().error.message).toBe("REVIEW_STALE");
    await deploy(f.task);
    for (const decision of ["APPROVED", "REJECTED"]) {
      expect((await decide(f, decision, "admin", { comment: "x" })).json().error.message).toBe("REVIEW_STALE");
    }
    expect(await approvals(f.task)).toEqual([]);
    expect(await status(f.task)).toBe("AWAITING_HUMAN");
  });

  it("does not approve without current staging evidence", async () => {
    const unknown = await inReview({ integrated: false });
    const refused = await decide(unknown, "APPROVED", "admin", { commitSha: null });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toBe("REVISION_NOT_INTEGRATED");

    const failed = await inReview();
    failed.deployment = await deploy(failed.task, deployed, "FAILED");
    expect((await decide(failed, "APPROVED")).json().error.message).toBe("STAGING_NOT_READY");
    // A redeploy of a revision the ledger does not know is not the reviewed commit.
    failed.deployment = await deploy(failed.task, "f".repeat(40));
    expect((await decide(failed, "APPROVED", "admin", { commitSha: null })).json().error.message).toBe("REVISION_NOT_INTEGRATED");
    expect(await approvals(unknown.task)).toEqual([]);
    expect(await approvals(failed.task)).toEqual([]);
  });

  it("records one decision bound to the reviewed evidence, and only one", async () => {
    const f = await inReview();
    const [a, b] = await Promise.all([decide(f, "APPROVED"), decide(f, "APPROVED", "manager")]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    const rows = await approvals(f.task);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: "APPROVED", stale: false, revision: deployed, commit_sha: head,
      staging_url: "https://demo.staging.test", pull_request_url: "https://github.com/owner/review/pull/9",
      evidence: { stagingDeploymentId: f.deployment } });
    expect(await status(f.task)).toBe("APPROVED");
    expect((await decide(f, "REJECTED", "admin", { comment: "no" })).json().error.message).toBe("TASK_NOT_IN_REVIEW");
    // Rework of an approval is still possible, and stales it.
    expect((await decide(f, "CHANGES_REQUESTED", "admin", { comment: "Falta validar el correo" })).statusCode).toBe(200);
    expect(await status(f.task)).toBe("CHANGES_REQUESTED");
    expect((await approvals(f.task)).filter((row) => !row.stale)).toHaveLength(0);
  });

  it("requires a comment to request changes or reject", async () => {
    const f = await inReview();
    for (const decision of ["CHANGES_REQUESTED", "REJECTED"]) {
      const response = await decide(f, decision, "admin", { comment: "   " });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toBe("COMMENT_REQUIRED");
    }
    expect((await decide(f, "REJECTED", "admin", { comment: "No es lo pedido" })).statusCode).toBe(200);
    expect(await status(f.task)).toBe("REJECTED");
    expect((await review(f.task)).json().decisions[0]).toMatchObject({ decision: "REJECTED", comment: "No es lo pedido", actorName: "admin" });
  });

  it("refuses a direct production merge without the signed evidence", async () => {
    const f = await inReview();
    expect((await merge(f.task)).statusCode).toBe(403); // not approved
    expect((await decide(f, "APPROVED")).statusCode).toBe(200);
    const view = (await review(f.task)).json();
    expect(view.actions.merge).toEqual({ allowed: false, reasons: ["SIGNED_EVIDENCE_MISSING"], unconfirmedCommandId: null });
    githubCalls = [];
    expect((await merge(f.task)).statusCode).toBe(403);
    expect((await merge(f.task, "manager")).statusCode).toBe(403);
    expect(githubCalls.filter((call) => call.startsWith("PUT"))).toEqual([]);
  });

  it("shows the verifier run of the reviewed commit, which does not enable the merge", async () => {
    const { task } = await inReview();
    const verdict = { verdict: "PASSED", reasons: [], evidence: [{ id: "ci", result: "PASS", reference: "GitHub checks: PASS" }],
      criteria: [{ id: "AC1", criterion: "c", verdict: "SATISFIED", reason: "r" }] };
    for (const [sha, metadata] of [["f".repeat(40), { verdict: "REJECTED" }], [head, verdict]] as const) {
      await pool.query(`INSERT INTO task_runs (task_id, status, correlation_id, head_sha, model, finished_at, metadata)
        VALUES ($1,'SUCCEEDED','t',$2,'m',NOW(),$3)`, [task, sha, JSON.stringify(metadata)]);
    }
    const view = (await review(task)).json();
    expect(view.report).toMatchObject({ source: "VERIFIER_RUN", commitSha: head, ...verdict });
    expect(view.actions.merge.reasons).toContain("SIGNED_EVIDENCE_MISSING");
  });

  it("reports no local blocker once a trusted signed report exists, and shows the report", async () => {
    const f = await inReview({ signed: true });
    const criteria = [{ id: "AC1", criterion: "c", verdict: "SATISFIED", reason: "r" }];
    for (const [sha, metadata] of [["f".repeat(40), { criteria: [] }], [head, { verdict: "PASSED", criteria }]] as const) {
      await pool.query(`INSERT INTO task_runs (task_id, status, correlation_id, head_sha, model, finished_at, metadata)
        VALUES ($1,'SUCCEEDED','t',$2,'m',NOW(),$3)`, [f.task, sha, JSON.stringify(metadata)]);
    }
    expect((await decide(f, "APPROVED")).statusCode).toBe(200);
    const view = (await review(f.task)).json();
    expect(view.report).toMatchObject({ source: "SIGNED_REPORT", verdict: "PASS", commitSha: head, issuer: "qa-process", criteria });
    expect(view.actions.merge).toEqual({ allowed: true, reasons: [], unconfirmedCommandId: null });
  });
});

const MIGRATION = "packages/db/migrations/0099_demo.sql";
const reason = (response: { json(): any }) => response.json().error.message as string;
const addMigration = (task: string, path = MIGRATION) =>
  ledger(task, "GITHUB_COMMIT_FILES", { commit: { sha: head }, files: [{ path, bytes: 1 }] });
async function approved(extraLedger?: (task: string) => Promise<unknown>, confirmation: object = {}) {
  const f = await inReview({ signed: true });
  await extraLedger?.(f.task);
  expect((await decide(f, "APPROVED", "admin", confirmation)).statusCode).toBe(200);
  return f;
}
const productionState = async () => (await pool.query(
  `SELECT (SELECT count(*) FROM jobs)::int AS jobs, (SELECT count(*) FROM deployments)::int AS deployments,
          (SELECT count(*) FROM environments WHERE kind='production')::int AS production`)).rows[0];
const forge = (task: string, promotion: object) => ledger(task, "GITHUB_MERGE_PR", { merged: true, sha: promoted, promotion });
const done = (task: string) => runtime.query("SELECT jev_transition_task($1,'DONE','SYSTEM',NULL,'test','{}'::jsonb)", [task]);
const promotionOf = (extra: object = {}) => ({ status: "PROMOTED_TO_MAIN", source_commit: head,
  production_pr: "https://github.com/owner/review/pull/9", promoted_commit: promoted, promoted_migration_ids: [], ...extra });

describe("PLT-038 review of work on JEV itself", () => {
  it("names the maximum risk and what is missing, and says nothing for other repositories", async () => {
    const f = await inReview();
    expect((await review(f.task)).json().selfDevelopment).toBeNull();
    await pool.query("UPDATE repositories SET full_name='novo34/jev-platform' WHERE id=$1", [repository]);
    try {
      const body = (await review(f.task)).json();
      expect(body.selfDevelopment).toEqual({ enabled: false, rollbackProven: false });
      for (const action of [body.actions.merge, body.actions.sendToStaging, body.actions.nextStep]) {
        expect(action.allowed).toBe(false);
        expect(action.reasons).toContain("SELF_DEVELOPMENT_DISABLED");
      }
      expect(body.actions.merge.reasons).toContain("ROLLBACK_NOT_PROVEN");
    } finally {
      await pool.query("UPDATE repositories SET full_name='owner/review' WHERE id=$1", [repository]);
    }
  });
});

describe("PLT-028/029 visual tasks need their commit on staging", () => {
  /** The same fixture, born from a UI redesign order. */
  async function visual(options: Parameters<typeof inReview>[0] = {}) {
    const general = orderId;
    orderId = (await pool.query(
      "INSERT INTO orders (project_id, objective, work_type) VALUES ($1,'hero','UI_REFERENCE_REDESIGN') RETURNING id", [project]
    )).rows[0].id;
    try { return await inReview(options); } finally { orderId = general; }
  }
  const later = (task: string) => ledger(task, "GITHUB_COMMIT_FILES",
    { commit: { sha: "d".repeat(40) }, files: [{ path: "public/hero.png", bytes: 1 }] }, new Date(Date.now() + 60_000));

  it("refuses approval when staging does not show the last commit or was deployed over", async () => {
    const stale = await visual();
    await later(stale.task);
    const view = (await review(stale.task)).json();
    expect(view.visual).toMatchObject({ workType: "UI_REFERENCE_REDESIGN", canGenerate: false, assets: [] });
    expect(view.actions.approve.reasons).toEqual(["VISUAL_STAGING_REQUIRED"]);
    expect((await decide(stale, "APPROVED")).json().error.message).toBe("VISUAL_STAGING_REQUIRED");
    // Sending it back or rejecting it does not need a comparison.
    expect((await decide(stale, "REJECTED", "admin", { comment: "no" })).statusCode).toBe(200);

    const replaced = await visual();
    await deploy((await inReview()).task, "f".repeat(40));
    expect((await decide(replaced, "APPROVED")).json().error.message).toBe("VISUAL_STAGING_REQUIRED");
    expect(await approvals(replaced.task)).toEqual([]);
  });

  it("approves what staging shows, and blocks the merge once that stops being true", async () => {
    const f = await visual();
    expect((await decide(f, "APPROVED")).statusCode).toBe(200);
    expect((await review(f.task)).json().actions.merge.reasons).not.toContain("VISUAL_STAGING_REQUIRED");
    await deploy((await inReview()).task, "f".repeat(40));
    expect((await review(f.task)).json().actions.merge.reasons).toContain("VISUAL_STAGING_REQUIRED");
    const refused = await merge(f.task);
    expect(refused.statusCode, refused.body).toBeGreaterThanOrEqual(400);
    expect(await status(f.task)).toBe("APPROVED");
  });
});

describe("PLT-013 promotion to main", () => {
  it("merges an approved task into DONE with its promotion, confirmed migrations and nothing in production", async () => {
    const f = await approved(addMigration, { migrationIds: [MIGRATION] });
    expect((await approvals(f.task))[0].evidence).toMatchObject({ migrationIds: [MIGRATION], migrationsUndetermined: false });
    const before = await productionState();
    const response = await merge(f.task, "admin", { migrationIds: [MIGRATION] });
    expect(response.statusCode, response.body).toBe(200);
    expect(await status(f.task)).toBe("DONE");
    const view = (await review(f.task)).json();
    expect(view.promotion).toEqual(promotionOf({ promoted_migration_ids: [MIGRATION], migrations_undetermined: false }));
    expect(view.actions.merge.reasons).toEqual(expect.arrayContaining(["TASK_NOT_APPROVED", "ALREADY_MERGED"]));
    expect(await productionState()).toEqual(before);
  });

  it("the database refuses DONE to the restricted role without a matching promotion", async () => {
    const f = await approved();
    await expect(done(f.task)).rejects.toMatchObject({ code: "23514" });
    await expect(runtime.query("UPDATE tasks SET status='DONE' WHERE id=$1", [f.task])).rejects.toMatchObject({ code: "42501" });
    for (const forged of [promotionOf({ source_commit: "d".repeat(40) }), promotionOf({ status: "MERGED" }),
      promotionOf({ promoted_commit: "d".repeat(40) }), promotionOf({ promoted_migration_ids: [MIGRATION] })]) {
      const other = await approved();
      await forge(other.task, forged);
      await expect(done(other.task)).rejects.toMatchObject({ code: "23514" });
    }
    // Another task's promotion does not count; its own does.
    const donor = await approved();
    await forge(donor.task, promotionOf());
    await expect(done(f.task)).rejects.toMatchObject({ code: "23514" });
    await done(donor.task);
    expect(await status(donor.task)).toBe("DONE");
  });

  it("rejects an approval that does not confirm exactly the migrations of the task", async () => {
    const f = await inReview();
    await addMigration(f.task);
    await addMigration(f.task, "db/migrate/2_add.rb");
    for (const [migrationIds, code] of [[undefined, "MIGRATIONS_NOT_CONFIRMED"], [[], "MIGRATIONS_MISMATCH"],
      [[MIGRATION], "MIGRATIONS_MISMATCH"]] as const) {
      const response = await decide(f, "APPROVED", "admin", { migrationIds });
      expect([response.statusCode, reason(response)]).toEqual([409, code]);
    }
    expect(await approvals(f.task)).toEqual([]);
    expect((await decide(f, "APPROVED", "admin", { migrationIds: [MIGRATION, "db/migrate/2_add.rb"] })).statusCode).toBe(200);
  });

  it("does not assume there are no migrations when a write recorded no path", async () => {
    const f = await inReview();
    await ledger(f.task, "GITHUB_WRITE_FILE", { commit: { sha: head } });
    expect((await review(f.task)).json().migrations).toEqual({ ids: [], undetermined: true });
    expect(reason(await decide(f, "APPROVED"))).toBe("MIGRATIONS_NOT_CONFIRMED");
    expect((await decide(f, "APPROVED", "admin", { migrationsUndetermined: true })).statusCode).toBe(200);
  });

  it("refuses the merge when the list changed after approving, or the approval recorded none", async () => {
    const changed = await approved();
    await addMigration(changed.task);
    expect((await review(changed.task)).json().actions.merge.reasons).toEqual(["MIGRATIONS_MISMATCH"]);
    for (const migrationIds of [[], [MIGRATION]]) {
      expect(reason(await merge(changed.task, "admin", { migrationIds }))).toBe("MIGRATIONS_MISMATCH");
    }
    const legacy = await inReview({ signed: true });
    await pool.query("SELECT jev_create_approval($1,$2,$3,'APPROVED',$4,$5,$6,$7,$8::jsonb)", [project, legacy.task, users.admin[0],
      deployed, head, "https://github.com/owner/review/pull/9", "https://demo.staging.test",
      JSON.stringify({ stagingDeploymentId: legacy.deployment })]);
    await transition(legacy.task, "APPROVED", { stagingDeploymentId: legacy.deployment });
    expect((await review(legacy.task)).json().actions.merge.reasons).toEqual(["APPROVAL_WITHOUT_MIGRATIONS"]);
    expect(reason(await merge(legacy.task))).toBe("APPROVAL_WITHOUT_MIGRATIONS");
    expect(githubCalls.filter((call) => call.startsWith("PUT"))).toEqual([]);
    expect([await status(changed.task), await status(legacy.task)]).toEqual(["APPROVED", "APPROVED"]);
  });

  it("a double click promotes once", async () => {
    const f = await approved();
    const both = await Promise.all([merge(f.task), merge(f.task)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 403]);
    expect(githubCalls.filter((call) => call.startsWith("PUT"))).toHaveLength(1);
    expect(await status(f.task)).toBe("DONE");
  });

  it("blocks rework while a merge is unknown and finishes it by repeating the same command", async () => {
    const f = await approved();
    mergeTimeout = true;
    const commandId = randomUUID();
    expect((await merge(f.task, "admin", {}, commandId)).statusCode).toBe(503);
    mergeTimeout = false;
    const view = (await review(f.task)).json();
    expect(view.actions.merge).toMatchObject({ allowed: false, unconfirmedCommandId: commandId });
    expect(view.actions.requestChanges.reasons).toEqual(["MERGE_OUTCOME_UNKNOWN"]);
    expect(reason(await decide(f, "CHANGES_REQUESTED", "admin", { comment: "x" }))).toBe("MERGE_OUTCOME_UNKNOWN");
    prMerged = true;
    githubCalls = [];
    expect((await merge(f.task, "admin", {}, commandId)).statusCode).toBe(200);
    expect(githubCalls.filter((call) => call.startsWith("PUT"))).toEqual([]);
    expect(await status(f.task)).toBe("DONE");
  });
});
