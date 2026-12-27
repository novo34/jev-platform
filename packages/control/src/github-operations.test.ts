import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApproval, createDeployment, createDatabasePool, migrate } from "@jev/db";
import { hashPassword, login, type AuthenticatedUser } from "@jev/auth";
import type { Pool } from "pg";
import { ControlService, GitHubAppClient, GitHubOperations, type ControlAction } from "./index.js";
import { GITHUB_VERIFICATION_DOMAIN } from "./github-verification.js";

const applicationName = "jev-gh-ops-" + randomUUID();
const pool = createDatabasePool({ application_name: applicationName });
const organizationId = randomUUID(), foreignOrganizationId = randomUUID();
const projectId = randomUUID(), foreignProjectId = randomUUID();
let repositoryId = randomUUID();
const foreignRepositoryId = randomUUID(), userId = randomUUID();
const installationId = Number.parseInt(randomUUID().replaceAll("-", "").slice(0, 12), 16) + 1;
/** Registered name of the repository under test. */
let repoName = "owner/op-repo";
let selfDevelopment = false;
const baseSha = "a".repeat(40), headSha = "b".repeat(40), mergeSha = "c".repeat(40);
const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
// Test-only key simulates a separate verifier. Runtime receives public material only.
const verifier = generateKeyPairSync("ed25519"), implementer = generateKeyPairSync("ed25519");
const verificationKeys = [{ keyId: "qa-v1", issuer: "independent-qa-process", purpose: "independent_verifier",
  publicKey: verifier.publicKey.export({ type: "spki", format: "pem" }).toString() }];
let actor: AuthenticatedUser, taskId: string;
let calls: Array<{ url: string; method?: string; body?: any }>;
let reviewerId = 900, reviewSha = headSha, checkConclusion = "success", checkApp = 15368, prSha = headSha;
let serverPolicy = "valid", unrecordedCommit = false;
let writeTimeout = false;
let mergesStatus = 201, taskBranchHead = headSha, stagingTip = baseSha;
let writeRateLimited = false;
let reviewsEmpty = false, reviewState = "APPROVED";
let checkStatus = "completed";
let onWriteToken: (() => Promise<void>) | undefined;
/** How the fake GitHub answers a merge, and what the pull request shows afterwards. */
let mergeTimeout = false, prMerged = false;

function service(database = pool, mergeEnabled = true, singleOperator = false, trustedKeys: unknown = verificationKeys): ControlService {
  const app = new GitHubAppClient({ appId: "123", privateKey: key }, { fetch: async (url, init) => {
    const path = String(url); const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: path, method: init?.method, body });
    if (path.endsWith("/access_tokens")) {
      if (body.permissions.contents === "write" && onWriteToken) { const hook = onWriteToken; onWriteToken = undefined; await hook(); }
      return Response.json({ token: "test-install-token", expires_at: new Date(Date.now() + 3_600_000).toISOString(), repositories: [{ id: 42 }], permissions: body.permissions });
    }
    if (path.endsWith("/protection")) { const single = serverPolicy.startsWith("single");
      const scenario = serverPolicy.replace(/^single-?/, "");
      const response = scenario === "missing" ? {} : {
      enforce_admins: { enabled: scenario !== "admins" }, allow_force_pushes: { enabled: scenario === "force" }, allow_deletions: { enabled: scenario === "delete" },
      required_status_checks: { strict: scenario !== "loose", checks: [{ context: "validate", app_id: scenario === "checks" ? 999 : 15368 }] },
      required_pull_request_reviews: { required_approving_review_count: !single || scenario === "review-required" ? 1 : 0, dismiss_stale_reviews: true,
        require_code_owner_reviews: !single || scenario === "codeowners", require_last_push_approval: !single || scenario === "last-push",
        bypass_pull_request_allowances: { users: [], teams: [], apps: scenario === "bypass" ? [{ id: 123 }] : [] } }
    };
      if (serverPolicy.includes("graphql")) delete (response as any).required_pull_request_reviews.bypass_pull_request_allowances;
      if (scenario === "no-pr") delete (response as any).required_pull_request_reviews;
      return Response.json(response);
    }
    if (path.endsWith("/graphql")) return Response.json(serverPolicy.endsWith("graphql-error") ? { errors: [{ message: "permission denied" }], data: null } : {
      data: { repository: { ref: { branchProtectionRule: { bypassPullRequestAllowances: { totalCount: serverPolicy.endsWith("graphql-bypass") ? 1 : 0 } } } } }
    });
    if (path.includes("/codeowners/errors")) return Response.json({ errors: serverPolicy === "owner-errors" ? [{ message: "invalid owner" }] : [] });
    if (path.includes("/collaborators/")) return Response.json({ permission: serverPolicy === "owner-access" ? "read" : "write", user: { id: 900 } });
    if (path.includes("/contents/.github/CODEOWNERS")) { const text = serverPolicy === "owners" ? "* @implementer" : "* @independent-reviewer";
      return Response.json({ type: "file", encoding: "base64", content: Buffer.from(text).toString("base64"), size: text.length }); }
    if (path.includes("/users/")) return Response.json({ id: path.endsWith("/implementer") ? 800 : 900 });
    if (path.includes("/pulls/9/commits?")) return Response.json(unrecordedCommit ? [{ sha: "d".repeat(40), author: { id: 900 } }, { sha: headSha }] : [{ sha: headSha }]);
    if (path.endsWith("/merges")) {
      if (mergesStatus === 201) return Response.json({ sha: mergeSha, token: "leak-me", commit: { author: { email: "x@y" } } }, { status: 201 });
      if (mergesStatus === 204) return new Response(null, { status: 204 });
      return Response.json({ message: "Merge conflict test-install-token" }, { status: mergesStatus });
    }
    if (path.includes("/branches/feat%2Fjev-")) return Response.json({ commit: { sha: taskBranchHead } });
    if (path.endsWith("/branches/staging")) return Response.json({ commit: { sha: stagingTip } });
    if (path.includes("/branches/")) return Response.json({ commit: { sha: baseSha } });
    if (path.endsWith("/git/refs")) return Response.json({ ref: body.ref, object: { sha: body.sha } });
    if (path.includes("/contents/")) {
      if (writeTimeout) throw new Error("ambiguous-secret-marker");
      if (writeRateLimited) return new Response("rate limited", { status: 429, headers: { "retry-after": "12" } });
      return Response.json({ commit: { sha: headSha } });
    }
    if (path.endsWith("/pulls") && init?.method === "POST") return Response.json({ number: 9, html_url: "https://github.com/owner/op-repo/pull/9", head: { sha: headSha } });
    if (path.includes("/check-runs")) {
      return Response.json({ total_count: 1, check_runs: [{ id: 1, name: "validate", app: { id: checkApp }, head_sha: headSha, status: checkStatus, conclusion: checkConclusion }] });
    }
    if (path.includes("/status?")) return Response.json({ state: "success", total_count: 0, statuses: [] });
    if (path.includes("/actions/runs")) return Response.json({ total_count: 1, workflow_runs: [{ status: "completed", conclusion: "success" }] });
    if (path.includes("/reviews?")) return Response.json(reviewsEmpty ? [] : [{ id: 1, commit_id: reviewSha, state: reviewState, user: { id: reviewerId, login: reviewerId === 800 ? "implementer" : "independent-reviewer" } }]);
    if (path.endsWith("/merge")) {
      if (mergeTimeout) throw new Error("ambiguous merge");
      return Response.json({ merged: true, sha: mergeSha });
    }
    if (path.endsWith("/pulls/9")) return Response.json({ number: 9, state: prMerged ? "closed" : "open", draft: false,
      merged: prMerged, merge_commit_sha: prMerged ? mergeSha : null, html_url: "https://github.com/owner/op-repo/pull/9",
      user: serverPolicy === "deleted-author" ? null : { id: 500, login: "jev-app[bot]" },
      head: { sha: prSha, ref: `feat/jev-${taskId}`, repo: serverPolicy === "deleted-fork" ? null : { id: 42 } }, base: { ref: "main", repo: { id: 42 } } });
    return Response.json({ id: 42, full_name: "owner/op-repo", default_branch: "main" });
  } });
  const operations = new GitHubOperations(database, app, mergeEnabled ? singleOperator ? {
    approvalMode: "single_operator", requiredChecks: [{ name: "validate", appId: 15368 }]
  } : {
    trustedReviewerIds: [900, 800, 500], requiredChecks: [{ name: "validate", appId: 15368 }]
  } : undefined, trustedKeys, selfDevelopment);
  return new ControlService(database, undefined, operations);
}

function execute(action: ControlAction, payload: Record<string, unknown> = {}, commandId = randomUUID(), control = service()) {
  // The fixtures publish with GITHUB_WRITE_FILE, which records no path: migrations are undeterminable.
  if (action === "GITHUB_MERGE_PR") payload = { migrationIds: [], migrationsUndetermined: true, ...payload };
  return control.execute({ action, projectId, targetId: repositoryId, payload, commandId }, { actor, correlationId: "github-operations-test" });
}
async function transition(status: string) {
  await pool.query("SELECT jev_transition_task($1,$2,'USER',$3,'github test','{}'::jsonb)", [taskId, status, userId]);
}
/** Create approval history with signed verification evidence or a targeted invalid fixture. */
async function approve(verificationCase = "valid") {
  await verifyTask(verificationCase);
  for (const status of ["STAGING", "AWAITING_HUMAN"]) await transition(status);
  await createApproval(pool, { projectId, taskId, actorUserId: userId, decision: "APPROVED", revision: headSha,
    commitSha: headSha, pullRequestUrl: `https://github.com/${repoName}/pull/9`,
    evidence: { verificationSource: "test-fixture", migrationIds: [], migrationsUndetermined: true } });
  await transition("APPROVED");
}
/** Leaves the task VERIFIED with signed evidence (the state allowed for staging integration). */
async function verifyTask(verificationCase = "valid") {
  if (!selfDevelopment) await execute("GITHUB_WRITE_FILE", { taskId, path: "acceptance.txt", content: "test", message: "feat: acceptance" });
  else {
    // JEV's own repositories refuse that action (USE_COMMIT_FILES): the ledger row GITHUB_COMMIT_FILES leaves.
    const commandId = randomUUID();
    await pool.query(`INSERT INTO github_operations (organization_id,project_id,repository_id,task_id,actor_id,command_id,action,request_hash,status)
      VALUES ($1,$2,$3,$4,$5,$6,'GITHUB_COMMIT_FILES',$7,'PENDING')`, [organizationId, projectId, repositoryId, taskId, userId, commandId, "0".repeat(64)]);
    await pool.query("UPDATE github_operations SET status='SUCCESS', result=jsonb_build_object('files','[]'::jsonb,'commit',jsonb_build_object('sha',$2::text)) WHERE command_id=$1",
      [commandId, headSha]);
  }
  await execute("GITHUB_CREATE_PR", { taskId, title: "feat: controlled task", body: "test evidence" });
  await transition("VERIFYING");
  const cycle = (await pool.query("SELECT id,created_at FROM task_state_history WHERE task_id=$1 AND to_status='VERIFYING' ORDER BY created_at DESC LIMIT 1", [taskId])).rows[0];
  // The cycle is stamped by PostgreSQL and the report by Node, whose clock can lag by ~1 ms: sign only once it is past.
  while (Date.now() < cycle.created_at.getTime()) await new Promise(resolve => setTimeout(resolve, 1));
  const report: Record<string, unknown> = { version: 1, keyId: "qa-v1", issuer: "independent-qa-process",
    organizationId, projectId, repositoryId, taskId, verificationCycleId: cycle.id, repositoryFullName: repoName, pullRequestNumber: 9,
    commitSha: headSha, result: "PASS", reportSha256: "e".repeat(64),
    issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
  if (["organizationId", "projectId", "repositoryId", "taskId"].includes(verificationCase)) report[verificationCase] = randomUUID();
  if (verificationCase === "pullRequestNumber") report.pullRequestNumber = 8;
  if (verificationCase === "commitSha") report.commitSha = baseSha;
  if (verificationCase === "issuer") report.issuer = "implementer";
  if (verificationCase === "result") report.result = "FAIL";
  if (verificationCase === "wrong-cycle") report.verificationCycleId = randomUUID();
  if (verificationCase === "expired") report.expiresAt = new Date(Date.now() - 1000).toISOString();
  if (verificationCase === "previous-cycle") report.issuedAt = new Date(Date.now() - 60_000).toISOString();
  const bytes = Buffer.from(JSON.stringify(report));
  const envelope = { payload: bytes.toString("base64url"), signature: sign(null,
    Buffer.concat([Buffer.from(GITHUB_VERIFICATION_DOMAIN), bytes]),
    verificationCase === "implementer-key" ? implementer.privateKey : verifier.privateKey).toString("base64url") };
  if (verificationCase === "tampered") envelope.payload = Buffer.from(JSON.stringify({ ...report, reportSha256: "f".repeat(64) })).toString("base64url");
  const evidence = verificationCase === "missing" ? {} : { technicalVerification: verificationCase === "forged" ? { passed: true, issuer: "independent-qa-process" } : envelope };
  await pool.query("SELECT jev_transition_task($1,'VERIFIED','AGENT','independent-qa-process','technical verification',$2::jsonb)", [taskId, JSON.stringify(evidence)]);
}

const merges = () => calls.filter(call => call.url.endsWith("/merge"));
const taskStatus = async () => (await pool.query("SELECT status FROM tasks WHERE id=$1", [taskId])).rows[0].status;
const mergeRows = async () => (await pool.query("SELECT status,result FROM github_operations WHERE task_id=$1 AND action='GITHUB_MERGE_PR'", [taskId])).rows;

beforeAll(async () => {
  await migrate(pool);
  await pool.query("INSERT INTO organizations(id,name) VALUES($1,'Operations Org'),($2,'Foreign Operations Org')", [organizationId, foreignOrganizationId]);
  await pool.query("INSERT INTO users(id,organization_id,email,display_name,role,password_hash) VALUES($1,$2,'admin@operations.test','Admin','ADMIN',$3)", [userId, organizationId, hashPassword("operations-test-password")]);
  await pool.query("INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'Operations Project'),($3,$4,'Foreign Operations Project')", [projectId, organizationId, foreignProjectId, foreignOrganizationId]);
  await pool.query("INSERT INTO repositories(id,project_id,full_name,role,external_repository_id) VALUES($1,$2,'owner/op-repo','other','42'),($3,$4,'foreign/repo','other','99')", [repositoryId, projectId, foreignRepositoryId, foreignProjectId]);
  await pool.query("INSERT INTO github_installations(installation_id,organization_id,account_id,verified_by) VALUES($1,$2,77,$3)", [installationId, organizationId, userId]);
  await pool.query("INSERT INTO github_repository_installations(repository_id,installation_id) VALUES($1,$2)", [repositoryId, installationId]);
  await pool.query("INSERT INTO github_user_identities(organization_id,user_id,github_user_id,github_login) VALUES($1,$2,800,'implementer')", [organizationId, userId]);
  await pool.query("INSERT INTO project_memberships(project_id,user_id,role) VALUES($1,$2,'PROJECT_MANAGER')", [projectId, userId]);
});
beforeEach(async () => {
  await pool.query("UPDATE users SET role='ADMIN',status='ACTIVE' WHERE id=$1", [userId]);
  await pool.query("INSERT INTO project_memberships(project_id,user_id,role) VALUES($1,$2,'PROJECT_MANAGER') ON CONFLICT(project_id,user_id) DO UPDATE SET role=EXCLUDED.role", [projectId,userId]);
  actor = (await login(pool, { organizationId, email: "admin@operations.test", password: "operations-test-password" })).user;
  const order = (await pool.query("INSERT INTO orders(project_id,objective) VALUES($1,'controlled task') RETURNING id", [projectId])).rows[0].id;
  taskId = (await pool.query("SELECT jev_create_task($1,$2,$3,'GitHub Task','R1','[]'::jsonb) AS id", [projectId, order, repositoryId])).rows[0].id;
  await transition("READY"); await transition("RUNNING");
  calls = []; reviewerId = 900; reviewSha = headSha; checkConclusion = "success"; checkApp = 15368; prSha = headSha; writeTimeout = false;
  serverPolicy = "valid"; unrecordedCommit = false;
  onWriteToken = undefined;
  mergeTimeout = false; prMerged = false;
  writeRateLimited = false; mergesStatus = 201; taskBranchHead = headSha; stagingTip = baseSha;
  await pool.query("UPDATE repositories SET staging_branch='staging' WHERE id=$1", [repositoryId]);
  reviewsEmpty = false; reviewState = "APPROVED";
  checkStatus = "completed";
});
// Immutable task/approval/audit fixtures remain in the disposable test DB.
afterAll(async () => { await pool.end(); });

describe("GITHUB_INTEGRATE_STAGING", () => {
  const integrate = (payload: Record<string, unknown> = { taskId, headSha }, commandId = randomUUID()) => execute("GITHUB_INTEGRATE_STAGING", payload, commandId);
  const merges = () => calls.filter(call => call.url.endsWith("/merges"));
  it("integrates the exact verified SHA into staging with a single-repository contents:write token", async () => {
    await verifyTask();
    const response = await integrate();
    expect(response).toMatchObject({ ok: true, data: { merged: true, sha: mergeSha, alreadyIntegrated: false } });
    expect(merges()).toHaveLength(1);
    expect(merges()[0]!.method).toBe("POST");
    expect(merges()[0]!.url).toBe("https://api.github.com/repos/owner/op-repo/merges");
    expect(merges()[0]!.body).toMatchObject({ base: "staging", head: headSha });
    const write = calls.filter(call => call.url.endsWith("/access_tokens")).at(-1)!;
    expect(write.body).toEqual({ repository_ids: [42], permissions: { contents: "write" } });
    expect(JSON.stringify(response)).not.toMatch(/test-install-token|leak-me|x@y/);
    const audit = await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE action='GITHUB_INTEGRATE_STAGING'");
    expect(audit.rows[0].n).toBeGreaterThan(0);
  });
  it("reports an already integrated head (204) without a merge commit", async () => {
    await verifyTask(); mergesStatus = 204;
    stagingTip = mergeSha;
    await expect(integrate()).resolves.toMatchObject({ data: { merged: true, sha: mergeSha, headSha, alreadyIntegrated: true } });
  });
  it("records the current staging tip, not the older head, when re-integrating (204)", async () => {
    await verifyTask();
    await expect(integrate()).resolves.toMatchObject({ data: { sha: mergeSha, alreadyIntegrated: false } });
    mergesStatus = 204; stagingTip = mergeSha;
    const again = await integrate({ taskId, headSha }, randomUUID());
    expect(again).toMatchObject({ data: { sha: mergeSha, headSha, alreadyIntegrated: true } });
    const rows = await pool.query("SELECT result->>'sha' AS sha FROM github_operations WHERE task_id=$1 AND action='GITHUB_INTEGRATE_STAGING' AND status='SUCCESS' ORDER BY created_at DESC, command_id DESC", [taskId]);
    expect(rows.rows.map(r => r.sha)).toEqual([mergeSha, mergeSha]);
  });
  it("fails closed when the staging tip cannot be read after a 204", async () => {
    await verifyTask(); mergesStatus = 204; stagingTip = "not-a-sha";
    await expect(integrate()).rejects.toMatchObject({ code: "GITHUB_UNAVAILABLE" });
  });
  it.each(["main", "master", "production", "prod"])("never targets %s", async target => {
    await verifyTask(); await pool.query("UPDATE repositories SET staging_branch=$2 WHERE id=$1", [repositoryId, target]);
    await expect(integrate()).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(merges()).toHaveLength(0);
  });
  it("never targets the default branch or a missing staging branch", async () => {
    await verifyTask(); await pool.query("UPDATE repositories SET default_branch='develop',staging_branch='develop' WHERE id=$1", [repositoryId]);
    await expect(integrate()).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    await pool.query("UPDATE repositories SET default_branch='main',staging_branch=NULL WHERE id=$1", [repositoryId]);
    await expect(integrate()).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(merges()).toHaveLength(0);
  });
  it.each(["release/x", "main", "../x", "refs/heads/main"])("rejects invalid task branch %s", async branch => {
    await verifyTask(); await pool.query("UPDATE tasks SET branch_name=$2 WHERE id=$1", [taskId, branch]).catch(() => undefined);
    await expect(integrate()).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(merges()).toHaveLength(0);
  });
  it("rejects a task branch equal to staging", async () => {
    await verifyTask(); await pool.query("UPDATE tasks SET branch_name='feat/staging' WHERE id=$1", [taskId]);
    await pool.query("UPDATE repositories SET staging_branch='feat/staging' WHERE id=$1", [repositoryId]);
    await expect(integrate()).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(merges()).toHaveLength(0);
  });
  it("is idempotent by command and request hash", async () => {
    await verifyTask(); const commandId = randomUUID();
    const first = await integrate({ taskId, headSha }, commandId);
    expect(await integrate({ taskId, headSha }, commandId)).toEqual(first);
    expect(merges()).toHaveLength(1);
    await expect(integrate({ taskId, headSha: baseSha }, commandId)).rejects.toMatchObject({ code: "GITHUB_CONFLICT" });
    expect(merges()).toHaveLength(1);
  });
  it("maps a merge conflict to a typed error without retrying or leaking the token", async () => {
    await verifyTask(); mergesStatus = 409;
    const error = await integrate().catch(e => e);
    expect(error).toMatchObject({ code: "GITHUB_CONFLICT" });
    expect(JSON.stringify(error) + error.message + String(error.stack)).not.toContain("test-install-token");
    expect(merges()).toHaveLength(1);
  });
  it("does not leak the token on upstream failure", async () => {
    await verifyTask(); mergesStatus = 500;
    const error = await integrate().catch(e => e);
    expect(error).toMatchObject({ code: "GITHUB_UNAVAILABLE" });
    expect(JSON.stringify(error) + error.message + String(error.stack)).not.toContain("test-install-token");
  });
  it.each(["RUNNING", "APPROVED"])("rejects a task in state %s", async state => {
    if (state === "APPROVED") await approve(); else await execute("GITHUB_CREATE_BRANCH", { taskId });
    await expect(integrate()).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(merges()).toHaveLength(0);
  });
  it.each(["missing", "forged", "tampered", "commitSha", "expired", "implementer-key"])("requires valid signed evidence bound to the SHA: %s", async scenario => {
    await verifyTask(scenario);
    await expect(integrate()).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(merges()).toHaveLength(0);
  });
  it("requires the exact head SHA on the task branch and a well-formed SHA", async () => {
    await verifyTask(); taskBranchHead = "d".repeat(40);
    await expect(integrate()).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    await expect(integrate({ taskId, headSha: "HEAD" })).rejects.toMatchObject({ code: "GITHUB_INVALID_REQUEST" });
    await expect(integrate({ taskId, headSha, base: "main" })).rejects.toMatchObject({ code: "GITHUB_INVALID_REQUEST" });
    expect(merges()).toHaveLength(0);
  });
});

describe("GitHub operations (real PostgreSQL, simulated GitHub)", () => {
  it("rejects merge without persisted independent technical verification", async () => {
    await approve("missing"); serverPolicy = "single"; reviewsEmpty = true;
    await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha }, randomUUID(), service(pool, true, true)))
      .rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(calls.some(call => call.url.endsWith("/merge"))).toBe(false);
  });
  it.each(["forged", "implementer-key", "tampered", "issuer", "organizationId", "projectId", "repositoryId", "taskId",
    "pullRequestNumber", "commitSha", "expired", "previous-cycle", "wrong-cycle", "result"])("rejects invalid persisted technical verification: %s", async scenario => {
    await approve(scenario); serverPolicy = "single"; reviewsEmpty = true;
    await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha }, randomUUID(), service(pool, true, true)))
      .rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(calls.some(call => call.url.endsWith("/merge"))).toBe(false);
  });
  it("fails closed when the independent verifier key is absent or revoked", async () => {
    await approve(); serverPolicy = "single"; reviewsEmpty = true;
    await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha }, randomUUID(), service(pool, true, true, [])))
      .rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(calls.some(call => call.url.endsWith("/merge"))).toBe(false);
  });
  it("revalidates verification expiry immediately before sending a merge", async () => {
    await approve(); serverPolicy = "single"; reviewsEmpty = true;
    const now = Date.now();
    onWriteToken = async () => { vi.spyOn(Date, "now").mockReturnValue(now + 120_000); };
    try {
      await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha }, randomUUID(), service(pool, true, true)))
        .rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
      expect(calls.some(call => call.url.endsWith("/merge"))).toBe(false);
    } finally { vi.restoreAllMocks(); }
  });
  it("does not duplicate an in-flight PENDING mutation", async () => {
    const commandId = randomUUID(), payload = { taskId, path: "x", content: "x", message: "feat: x" };
    onWriteToken = async () => {
      await expect(execute("GITHUB_WRITE_FILE", payload, commandId)).rejects.toMatchObject({ code: "GITHUB_CONFLICT" });
    };
    await expect(execute("GITHUB_WRITE_FILE", payload, commandId)).resolves.toMatchObject({ ok: true });
    expect(calls.filter(call => call.method === "PUT" && call.url.includes("/contents/"))).toHaveLength(1);
  });
  it("reads only a linked repository in the authorized tenant/project", async () => {
    await expect(execute("GITHUB_READ_REPOSITORY")).resolves.toMatchObject({ ok: true, data: { id: 42 } });
    const count = calls.length;
    await expect(service().execute({ action: "GITHUB_READ_REPOSITORY", commandId: randomUUID(), projectId, targetId: foreignRepositoryId }, { actor, correlationId: "cross-scope" })).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(calls).toHaveLength(count);
  });

  it("issues a read-only single-repository clone token only for a repository of the project, never leaking it", async () => {
    const secret = "ghs_CLONE_SECRET_TOKEN_123456";
    const sent: Array<{ url: string; body: any }> = [];
    let respondPermissions: Record<string, string> | undefined;
    const app = new GitHubAppClient({ appId: "123", privateKey: key }, { fetch: async (url, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      sent.push({ url: String(url), body });
      return Response.json({ token: secret, expires_at: new Date(Date.now() + 3_600_000).toISOString(), repositories: [{ id: 42 }],
        permissions: respondPermissions ?? body.permissions });
    } });
    const operations = new GitHubOperations(pool, app);
    const issued = await operations.cloneToken(projectId, "OWNER/op-repo");
    expect(issued.token).toBe(secret);
    expect(Date.parse(issued.expiresAt)).toBeGreaterThan(Date.now());
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(`https://api.github.com/app/installations/${installationId}/access_tokens`);
    expect(sent[0]!.body).toEqual({ repository_ids: [42], permissions: { contents: "read" } });
    // Repository of another project/tenant, unknown repository and malformed names are rejected before any GitHub call.
    for (const [project, repo] of [[projectId, "foreign/repo"], [foreignProjectId, "owner/op-repo"], [projectId, "owner/other"], [projectId, "../x"]] as const) {
      const error = await operations.cloneToken(project, repo).catch((e) => e);
      expect(error).toMatchObject({ name: "GitHubError" });
      expect(String(error.message) + JSON.stringify(error)).not.toContain(secret);
    }
    await expect(operations.cloneToken("not-a-uuid", "owner/op-repo")).rejects.toMatchObject({ code: "GITHUB_INVALID_REQUEST" });
    expect(sent).toHaveLength(1);
    // GitHub granting more than requested is refused and the token does not appear in the error.
    respondPermissions = { contents: "write" };
    const widened = await operations.cloneToken(projectId, "owner/op-repo").catch((e) => e);
    expect(widened).toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(JSON.stringify(widened) + widened.message + String(widened.stack)).not.toContain(secret);
  });

  it("derives the task branch and base from canonical state; never accepts caller branch or verifier booleans", async () => {
    await execute("GITHUB_CREATE_BRANCH", { taskId });
    expect(calls.find((call) => call.url.endsWith("/git/refs"))?.body).toEqual({ ref: `refs/heads/feat/jev-${taskId}`, sha: baseSha });
    const before = calls.length;
    await expect(execute("GITHUB_WRITE_FILE", { taskId, path: "x", content: "x", message: "feat: x", branch: "main" })).rejects.toMatchObject({ code: "GITHUB_INVALID_REQUEST" });
    await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha, verifierPassed: true, humanApproved: true })).rejects.toMatchObject({ code: "GITHUB_INVALID_REQUEST" });
    expect(calls).toHaveLength(before);
    await pool.query("UPDATE tasks SET branch_name='main' WHERE id=$1", [taskId]);
    await expect(execute("GITHUB_CREATE_BRANCH", { taskId })).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
  });

  it("commits once, returns the recorded result on replay and rejects command tampering", async () => {
    const commandId = randomUUID(), payload = { taskId, path: "src/test.ts", content: "test", message: "feat: test" };
    const first = await execute("GITHUB_WRITE_FILE", payload, commandId);
    const count = calls.length;
    expect(await execute("GITHUB_WRITE_FILE", payload, commandId)).toEqual(first);
    expect(calls).toHaveLength(count);
    await expect(execute("GITHUB_WRITE_FILE", { ...payload, content: "changed" }, commandId)).rejects.toMatchObject({ code: "GITHUB_CONFLICT" });
    expect(calls).toHaveLength(count);
  });

  it("rejects a legacy branch assignment shared by two tasks", async () => {
    const orderId = (await pool.query("SELECT order_id FROM tasks WHERE id=$1", [taskId])).rows[0].order_id;
    const other = (await pool.query("SELECT jev_create_task($1,$2,$3,'Other Task','R1','[]'::jsonb) AS id", [projectId, orderId, repositoryId])).rows[0].id;
    await pool.query("UPDATE tasks SET branch_name='feat/shared' WHERE id IN ($1,$2)", [taskId, other]);
    await expect(execute("GITHUB_CREATE_BRANCH", { taskId })).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(calls).toEqual([]);
  });

  it.each(["logout", "expiry"])("revalidates %s after waiting for the project lock", async (scenario) => {
    const blocker = await pool.connect();
    const commandId = randomUUID();
    try {
      await blocker.query("BEGIN"); await blocker.query("SELECT jev_lock_project_scope($1)", [projectId]);
      const pending = execute("GITHUB_CREATE_BRANCH", { taskId }, commandId);
      // Attach rejection handling immediately; wait until the durable reservation exists.
      const result = pending.then(() => "unexpected-success", (error: any) => error.code);
      let reserved = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        if ((await pool.query("SELECT 1 FROM github_operations WHERE organization_id=$1 AND command_id=$2", [organizationId, commandId])).rowCount) { reserved = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(reserved).toBe(true);
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const activity = await pool.query("SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock' AND query='SELECT jev_lock_project_scope($1::uuid)'", [applicationName]);
        if (activity.rowCount) { waiting = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
      if (scenario === "logout") await pool.query("DELETE FROM auth_sessions WHERE id=$1", [actor.sessionId]);
      if (scenario === "expiry") await pool.query("UPDATE auth_sessions SET expires_at=clock_timestamp() WHERE id=$1", [actor.sessionId]);
      if (scenario === "role") await pool.query("UPDATE users SET role='CLIENT' WHERE id=$1", [userId]);
      await blocker.query("COMMIT");
      expect(await result).toBe("GITHUB_FORBIDDEN");
      expect(calls).toEqual([]);
    } finally { await blocker.query("ROLLBACK"); blocker.release(); }
    await pool.query("UPDATE users SET role='CLIENT' WHERE id=$1", [userId]);
    await expect(execute("GITHUB_CREATE_BRANCH", { taskId })).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
  });

  it.each(["role", "status", "membership"])("holds %s authority stable until an in-flight mutation commits", async (scenario) => {
    if (scenario === "membership") {
      await pool.query("UPDATE users SET role='PROJECT_MANAGER' WHERE id=$1", [userId]); actor.role = "PROJECT_MANAGER";
    }
    let revocation: Promise<unknown> | undefined;
    onWriteToken = async () => {
      const query = scenario === "role" ? "UPDATE users SET role='CLIENT' WHERE id=$1" :
        scenario === "status" ? "UPDATE users SET status='DISABLED' WHERE id=$1" : "DELETE FROM project_memberships WHERE user_id=$1";
      revocation = pool.query(query, [userId]);
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const result = await pool.query("SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock' AND query=$2", [applicationName, query]);
        if (result.rowCount) { waiting = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(waiting).toBe(true);
    };
    try {
      await expect(execute("GITHUB_WRITE_FILE", { taskId, path: "x", content: "x", message: "feat: x" })).resolves.toMatchObject({ ok: true });
    } finally { await revocation; }
    const count = calls.length;
    await expect(execute("GITHUB_CREATE_BRANCH", { taskId })).rejects.toBeDefined();
    expect(calls).toHaveLength(count);
  });

  it("requires current ADMIN role at merge even if project:admin remains granted", async () => {
    await approve();
    await pool.query("UPDATE users SET role='PROJECT_MANAGER' WHERE id=$1", [userId]);
    await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha })).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(calls.some((call) => call.url.endsWith("/merge"))).toBe(false);
  });

  it("accepts a commit recorded by GITHUB_COMMIT_FILES as controlled in the merge policy", async () => {
    await approve(); serverPolicy = "single"; reviewsEmpty = true; unrecordedCommit = true;
    const commandId = randomUUID();
    await pool.query(`INSERT INTO github_operations(organization_id,project_id,repository_id,task_id,actor_id,command_id,action,request_hash,status)
      VALUES($1,$2,$3,$4,$5,$6,'GITHUB_COMMIT_FILES',repeat('a',64),'PENDING')`, [organizationId, projectId, repositoryId, taskId, userId, commandId]);
    await pool.query("UPDATE github_operations SET status='SUCCESS',result=$2::jsonb WHERE command_id=$1", [commandId, JSON.stringify({ commit: { sha: "d".repeat(40) } })]);
    await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha }, randomUUID(), service(pool, true, true))).resolves.toMatchObject({ ok: true });
  });

  it("rejects a trusted reviewer who directly contributed an unrecorded PR commit", async () => {
    await approve(); unrecordedCommit = true;
    await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha })).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(calls.some(call => call.url.endsWith("/merge"))).toBe(false);
  });

  it.each(["missing", "bypass", "checks", "owners", "owner-errors", "owner-access", "graphql-bypass", "graphql-error", "deleted-fork", "deleted-author"])("denies merge without equivalent atomic server policy: %s", async (scenario) => {
    await approve(); serverPolicy = scenario;
    await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha })).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(calls.some(call => call.url.endsWith("/merge"))).toBe(false);
  });

  it("requires an explicit GraphQL zero when REST omits bypass allowances", async () => {
    await approve(); serverPolicy = "graphql-zero";
    await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha })).resolves.toMatchObject({ ok: true });
    expect(calls.find(call => call.url.endsWith("/graphql"))?.body.query).toMatch(/^query JEVBranchBypass/);
  });

  it("rejects a different review account that reused the trusted reviewer's login", async () => {
    await approve(); reviewerId = 901;
    await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha })).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(calls.some((call) => call.url.endsWith("/merge"))).toBe(false);
  });

  it("does not strand reservations after a pre-send audit failure", async () => {
    let fail = true;
    const failing = { query: pool.query.bind(pool), connect: async () => {
      const client = await pool.connect();
      return { query: (sql: string, values?: unknown[]) => {
        if (fail && sql.includes("INSERT INTO audit_events")) { fail = false; throw new Error("test-audit-failure"); }
        return client.query(sql, values);
      }, release: () => client.release() };
    } } as unknown as Pool;
    const commandId = randomUUID();
    await expect(execute("GITHUB_CREATE_BRANCH", { taskId }, commandId, service(failing))).rejects.toMatchObject({ code: "GITHUB_UNAVAILABLE" });
    expect((await pool.query("SELECT 1 FROM github_operations WHERE organization_id=$1 AND command_id=$2", [organizationId, commandId])).rowCount).toBe(0);
    expect(calls).toEqual([]);
    await expect(execute("GITHUB_CREATE_BRANCH", { taskId }, commandId)).resolves.toMatchObject({ ok: true });
  });

  it("marks ambiguous writes UNKNOWN and refuses automatic replay", async () => {
    writeTimeout = true;
    const commandId = randomUUID(), payload = { taskId, path: "x", content: "x", message: "feat: x" };
    await expect(execute("GITHUB_WRITE_FILE", payload, commandId)).rejects.toMatchObject({ code: "GITHUB_UNAVAILABLE" });
    expect((await pool.query("SELECT status FROM github_operations WHERE organization_id=$1 AND command_id=$2", [organizationId, commandId])).rows[0].status).toBe("UNKNOWN");
    const count = calls.length;
    await expect(execute("GITHUB_WRITE_FILE", payload, commandId)).rejects.toMatchObject({ code: "GITHUB_CONFLICT" });
    expect(calls).toHaveLength(count);
  });

  it("allows an explicit idempotent retry after a definitive GitHub rate-limit rejection", async () => {
    writeRateLimited = true;
    const commandId = randomUUID(), payload = { taskId, path: "x", content: "x", message: "feat: x" };
    await expect(execute("GITHUB_WRITE_FILE", payload, commandId)).rejects.toMatchObject({ code: "GITHUB_RATE_LIMITED", retryAfterSeconds: 12 });
    expect((await pool.query("SELECT status FROM github_operations WHERE organization_id=$1 AND command_id=$2", [organizationId, commandId])).rows[0].status).toBe("FAILED");
    writeRateLimited = false;
    await expect(execute("GITHUB_WRITE_FILE", payload, commandId)).resolves.toMatchObject({ ok: true, data: { commit: { sha: headSha } } });
  });

  it("rejects self-verification by the human implementer even when the PR author is the App bot", async () => {
    await approve(); reviewerId = 800;
    await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha })).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(calls.some((call) => call.url.endsWith("/merge"))).toBe(false);
  });

  it("rejects PR-author self-review by numeric identity even if its login changed", async () => {
    await approve(); reviewerId = 500;
    await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha })).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(calls.some((call) => call.url.endsWith("/merge"))).toBe(false);
  });

  it("rejects stale approval, stale head/review, failing checks, wrong check App and disabled merge policy", async () => {
    await approve();
    const payload = { taskId, number: 9, approvedSha: headSha };
    for (const scenario of ["head", "review", "checks", "app", "disabled"]) {
      prSha = scenario === "head" ? baseSha : headSha;
      reviewSha = scenario === "review" ? baseSha : headSha;
      checkConclusion = scenario === "checks" ? "failure" : "success";
      checkApp = scenario === "app" ? 999 : 15368;
      await expect(execute("GITHUB_MERGE_PR", payload, randomUUID(), service(pool, scenario !== "disabled"))).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    }
    checkApp = 15368;
    await pool.query("UPDATE approvals SET stale=TRUE WHERE task_id=$1", [taskId]);
    await expect(execute("GITHUB_MERGE_PR", payload)).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(calls.some((call) => call.url.endsWith("/merge"))).toBe(false);
  });

  // PLT-013 changes the contract: the merge IS the promotion to main, so it now closes the task.
  // PLT-010 left it APPROVED because nothing recorded a structured promotion yet.
  it("merges only the approved SHA after independent review and trusted checks, and records the promotion as DONE", async () => {
    await approve();
    await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha })).resolves.toMatchObject({ ok: true, data: { merged: true, sha: mergeSha } });
    expect(calls.find((call) => call.url.endsWith("/merge"))?.body).toEqual({ sha: headSha, merge_method: "squash" });
    expect(await taskStatus()).toBe("DONE");
    expect((await mergeRows())[0].result.promotion).toEqual({ status: "PROMOTED_TO_MAIN", source_commit: headSha,
      production_pr: "https://github.com/owner/op-repo/pull/9", promoted_commit: mergeSha,
      promoted_migration_ids: [], migrations_undetermined: true });
  });

  it("returns the recorded result when the same merge command is repeated after DONE", async () => {
    await approve(); const commandId = randomUUID(), payload = { taskId, number: 9, approvedSha: headSha };
    const first = await execute("GITHUB_MERGE_PR", payload, commandId);
    await expect(execute("GITHUB_MERGE_PR", payload, commandId)).resolves.toEqual(first);
    await expect(execute("GITHUB_MERGE_PR", payload)).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(merges()).toHaveLength(1);
  });

  const recordCriticalImpact = () => pool.query(
    `INSERT INTO documentation_impacts (organization_id, project_id, task_id, severity, document, created_by)
     VALUES ($1,$2,$3,'CRITICAL',$4::jsonb,$5)`, [organizationId, projectId, taskId, JSON.stringify({ change_id: taskId,
      affected_artifacts: ["SPEC"], required_updates: ["SPEC"], optional_updates: [], no_change_rationale: [], trace_links: [],
      drift_findings: [] }), userId]);

  it("sends no merge while a critical documentation impact is unresolved", async () => {
    await approve(); await recordCriticalImpact();
    const payload = { taskId, number: 9, approvedSha: headSha };
    const refusal = { code: "CONFLICT", message: "DOCUMENTATION_IMPACT_UNRESOLVED" };
    await expect(execute("GITHUB_MERGE_PR", payload)).rejects.toMatchObject(refusal);
    expect([merges().length, await mergeRows()]).toEqual([0, []]);
    // Recorded after the reservation: the check under the project lock still stops it.
    await pool.query("ALTER TABLE github_operations DISABLE TRIGGER trg_guard_documentation_impact_merge");
    try {
      await expect(execute("GITHUB_MERGE_PR", payload)).rejects.toMatchObject(refusal);
    } finally {
      await pool.query("ALTER TABLE github_operations ENABLE TRIGGER trg_guard_documentation_impact_merge");
    }
    expect([merges().length, (await mergeRows()).map((row) => row.status), await taskStatus()]).toEqual([0, ["FAILED"], "APPROVED"]);
  });

  it("still records a merge that already happened when an impact arrives later", async () => {
    const repeat = await unknownMerge(); prMerged = true;
    await recordCriticalImpact();
    await expect(repeat()).resolves.toMatchObject({ data: { merged: true } });
    expect(await taskStatus()).toBe("DONE");
  });

  async function unknownMerge() {
    await approve(); mergeTimeout = true;
    const commandId = randomUUID(), payload = { taskId, number: 9, approvedSha: headSha };
    await expect(execute("GITHUB_MERGE_PR", payload, commandId)).rejects.toMatchObject({ code: "GITHUB_UNAVAILABLE" });
    expect([(await mergeRows())[0].status, await taskStatus()]).toEqual(["UNKNOWN", "APPROVED"]);
    mergeTimeout = false;
    return () => execute("GITHUB_MERGE_PR", payload, commandId);
  }

  it("reconciles an unknown merge that did happen into the same DONE, without merging again", async () => {
    const repeat = await unknownMerge(); prMerged = true;
    await expect(repeat()).resolves.toMatchObject({ data: { merged: true, sha: mergeSha } });
    expect([(await mergeRows())[0].status, await taskStatus(), merges().length]).toEqual(["SUCCESS", "DONE", 1]);
    expect((await mergeRows())[0].result.promotion).toMatchObject({ status: "PROMOTED_TO_MAIN", source_commit: headSha, promoted_commit: mergeSha });
  });

  it("reconciles the same merge when only the migration confirmation is written differently", async () => {
    await approve(); mergeTimeout = true;
    const commandId = randomUUID(), payload = { taskId, number: 9, approvedSha: headSha };
    const send = (confirmation: object) => service().execute({ action: "GITHUB_MERGE_PR", projectId, targetId: repositoryId,
      payload: { ...payload, ...confirmation }, commandId }, { actor, correlationId: "t" });
    await expect(send({ migrationIds: [], migrationsUndetermined: true })).rejects.toMatchObject({ code: "GITHUB_UNAVAILABLE" });
    mergeTimeout = false; prMerged = true;
    await expect(send({})).rejects.toMatchObject({ message: "MIGRATIONS_NOT_CONFIRMED" });
    await expect(send({ migrationsUndetermined: true, migrationIds: [] })).resolves.toMatchObject({ data: { merged: true } });
    await expect(send({ number: 10 })).rejects.toMatchObject({ code: "GITHUB_CONFLICT" });
    expect(merges()).toHaveLength(1);
  });

  it("does not adopt a merged pull request whose head is not the approved SHA", async () => {
    const repeat = await unknownMerge(); prMerged = true; prSha = baseSha;
    await expect(repeat()).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect([(await mergeRows())[0].status, await taskStatus()]).toEqual(["UNKNOWN", "APPROVED"]);
  });

  it.each([["current", ""], ["earlier, without a migration list", "migrationIds"]])(
    "keeps a recent unmerged operation unknown, and releases it after ten minutes (%s approval)", async (_name, dropped) => {
    const repeat = await unknownMerge();
    await expect(repeat()).rejects.toMatchObject({ message: "MERGE_NOT_CONFIRMED" });
    expect((await mergeRows())[0].status).toBe("UNKNOWN");
    // created_at is immutable for the ledger trigger, so the owner fixture steps around it.
    const owner = await pool.connect();
    try {
      await owner.query("BEGIN; SET LOCAL session_replication_role = replica");
      await owner.query("UPDATE github_operations SET created_at=NOW()-INTERVAL '11 minutes' WHERE task_id=$1 AND action='GITHUB_MERGE_PR'", [taskId]);
      await owner.query("UPDATE approvals SET evidence=evidence-$2::text WHERE task_id=$1", [taskId, dropped]);
      await owner.query("COMMIT");
    } finally { owner.release(); }
    await expect(repeat()).rejects.toMatchObject({ message: "MERGE_NOT_CONFIRMED" });
    expect([(await mergeRows())[0].status, await taskStatus(), merges().length]).toEqual(["FAILED", "APPROVED", 1]);
  });

  it("refuses a merge without the migration confirmation and into a branch other than main", async () => {
    await approve();
    const payload = { taskId, number: 9, approvedSha: headSha };
    await expect(service().execute({ action: "GITHUB_MERGE_PR", projectId, targetId: repositoryId, payload, commandId: randomUUID() },
      { actor, correlationId: "t" })).rejects.toMatchObject({ code: "CONFLICT", message: "MIGRATIONS_NOT_CONFIRMED" });
    await pool.query("UPDATE repositories SET default_branch='develop' WHERE id=$1", [repositoryId]);
    try { await expect(execute("GITHUB_MERGE_PR", payload)).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" }); }
    finally { await pool.query("UPDATE repositories SET default_branch='main' WHERE id=$1", [repositoryId]); }
    expect([merges().length, await taskStatus()]).toEqual([0, "APPROVED"]);
  });

  it("single operator merges without a second account only after canonical approval and trusted checks", async () => {
    await approve(); serverPolicy = "single"; reviewsEmpty = true;
    await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha }, randomUUID(), service(pool, true, true)))
      .resolves.toMatchObject({ ok: true, data: { merged: true, sha: mergeSha } });
    expect(calls.find(call => call.url.endsWith("/merge"))?.body).toEqual({ sha: headSha, merge_method: "squash" });
    expect(calls.some(call => call.url.includes("CODEOWNERS") || call.url.includes("/collaborators/") || call.url.includes("/users/"))).toBe(false);
    expect(await taskStatus()).toBe("DONE");
  });

  it("single operator cannot merge a running task without canonical human approval", async () => {
    serverPolicy = "single"; reviewsEmpty = true;
    await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha }, randomUUID(), service(pool, true, true)))
      .rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(calls).toEqual([]);
  });

  it.each([
    { approvalMode: "single_operator", requiredChecks: [] },
    { approvalMode: "single_operator", requiredChecks: [{ name: "validate", appId: 15368 }], trustedReviewerIds: [900] },
    { approvalMode: "single_operatr", requiredChecks: [{ name: "validate", appId: 15368 }] },
    { requiredChecks: [{ name: "validate", appId: 15368 }] }
  ])("merge policy requires an explicit valid mode or legacy independent reviewers", policy => {
    expect(() => new GitHubOperations(pool, {} as GitHubAppClient, policy as any))
      .toThrowError("GITHUB_INVALID_CONFIGURATION");
  });

  it("single operator does not need an approval review by the implementer", async () => {
    await approve(); serverPolicy = "single"; reviewerId = 800;
    await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha }, randomUUID(), service(pool, true, true)))
      .resolves.toMatchObject({ ok: true });
  });

  it.each(["no-pr", "missing", "bypass", "admins", "force", "delete", "loose", "checks", "review-required", "codeowners", "last-push", "graphql-bypass", "graphql-error"])(
    "single operator rejects incompatible or bypassable server protection: %s", async scenario => {
      await approve(); serverPolicy = "single-" + scenario; reviewsEmpty = true;
      await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha }, randomUUID(), service(pool, true, true)))
        .rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
      expect(calls.some(call => call.url.endsWith("/merge"))).toBe(false);
    });

  it("single operator accepts only explicit zero bypass allowances when REST omits them", async () => {
    await approve(); serverPolicy = "single-graphql-zero"; reviewsEmpty = true;
    await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha }, randomUUID(), service(pool, true, true)))
      .resolves.toMatchObject({ ok: true });
    expect(calls.some(call => call.url.endsWith("/graphql"))).toBe(true);
  });

  it.each(["head", "checks", "pending-check", "app", "stale", "unrecorded", "changes-requested", "not-admin"])(
    "single operator preserves approval, CI, provenance and authority guards: %s", async scenario => {
      await approve(); serverPolicy = "single"; reviewsEmpty = true;
      if (scenario === "head") prSha = baseSha;
      if (scenario === "checks") checkConclusion = "failure";
      if (scenario === "pending-check") checkStatus = "in_progress";
      if (scenario === "app") checkApp = 999;
      if (scenario === "stale") await pool.query("UPDATE approvals SET stale=TRUE WHERE task_id=$1", [taskId]);
      if (scenario === "unrecorded") unrecordedCommit = true;
      if (scenario === "changes-requested") { reviewsEmpty = false; reviewState = "CHANGES_REQUESTED"; }
      if (scenario === "not-admin") await pool.query("UPDATE users SET role='DEVELOPER' WHERE id=$1", [userId]);
      try {
        await expect(execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha }, randomUUID(), service(pool, true, true)))
          .rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
        expect(calls.some(call => call.url.endsWith("/merge"))).toBe(false);
      } finally {
        if (scenario === "not-admin") await pool.query("UPDATE users SET role='ADMIN' WHERE id=$1", [userId]);
      }
    });
});

describe("JEV's own repository (PLT-038)", () => {
  // Its own repository row: the staging environment of the last test cannot be added next to approved tasks.
  const shared = repositoryId, own = randomUUID();
  beforeAll(async () => {
    await pool.query("INSERT INTO repositories(id,project_id,full_name,role,external_repository_id) VALUES($1,$2,'NOVO34/Jev-Platform','other','42')", [own, projectId]);
    await pool.query("INSERT INTO github_repository_installations(repository_id,installation_id) VALUES($1,$2)", [own, installationId]);
  });
  beforeEach(async () => {
    repoName = "NOVO34/Jev-Platform"; selfDevelopment = true; repositoryId = own;
    await pool.query("UPDATE repositories SET staging_branch='staging' WHERE id=$1", [own]);
    // A task's repository is immutable: a new one here.
    const order = (await pool.query("INSERT INTO orders(project_id,objective) VALUES($1,'own task') RETURNING id", [projectId])).rows[0].id;
    taskId = (await pool.query("SELECT jev_create_task($1,$2,$3,'Own Task','R1','[]'::jsonb) AS id", [projectId, order, own])).rows[0].id;
    await transition("READY"); await transition("RUNNING");
  });
  afterEach(() => { repoName = "owner/op-repo"; selfDevelopment = false; repositoryId = shared; });
  const merge = (control = service()) => execute("GITHUB_MERGE_PR", { taskId, number: 9, approvedSha: headSha, migrationsUndetermined: false }, randomUUID(), control);

  it("writes nothing to GitHub while self development is off", async () => {
    selfDevelopment = false;
    for (const [action, payload] of [["GITHUB_CREATE_BRANCH", { taskId }],
      ["GITHUB_WRITE_FILE", { taskId, path: "a.txt", content: "x", message: "m" }],
      ["GITHUB_CREATE_PR", { taskId, title: "t", body: "b" }]] as const) {
      await expect(execute(action, payload)).rejects.toMatchObject({ message: "SELF_DEVELOPMENT_DISABLED" });
    }
    expect(calls).toHaveLength(0);
  });

  it("refuses the write that records no path, so no gate changes unseen", async () => {
    await expect(execute("GITHUB_WRITE_FILE", { taskId, path: ".github/actions/x/action.yml", content: "x", message: "m" }))
      .rejects.toMatchObject({ message: "USE_COMMIT_FILES" });
    expect(calls).toHaveLength(0);
  });

  it("never integrates into staging without the signed verification", async () => {
    await verifyTask("missing");
    await expect(execute("GITHUB_INTEGRATE_STAGING", { taskId, headSha })).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(calls.filter((call) => call.url.endsWith("/merges"))).toHaveLength(0);
  });

  it("refuses the merge until a staging rollback is proven, and then still requires the signature", async () => {
    const environmentId = (await pool.query(`INSERT INTO environments(project_id,repository_id,kind,name)
      VALUES($1,$2,'staging',$3) RETURNING id`, [projectId, repositoryId, randomUUID()])).rows[0].id;
    const url = "https://self.staging.test";
    await verifyTask();
    await transition("STAGING");
    const deploymentId = await createDeployment(pool, { projectId, repositoryId, environmentId, taskId,
      revision: headSha, status: "READY", url });
    await pool.query("SELECT jev_transition_task($1,'AWAITING_HUMAN','USER',$2,'github test',$3::jsonb)",
      [taskId, userId, JSON.stringify({ stagingDeploymentId: deploymentId, revision: headSha, url })]);
    await createApproval(pool, { projectId, taskId, actorUserId: userId, decision: "APPROVED", revision: headSha,
      commitSha: headSha, pullRequestUrl: `https://github.com/${repoName}/pull/9`, stagingUrl: url,
      evidence: { stagingDeploymentId: deploymentId, migrationIds: [], migrationsUndetermined: false } });
    await transition("APPROVED");
    const refused = () => expect(merge(service(pool, true, true))).rejects.toMatchObject({ message: "ROLLBACK_NOT_PROVEN" });
    await refused();
    const rollback = await createDeployment(pool, { projectId, repositoryId, environmentId, revision: baseSha,
      status: "READY", url, metadata: { pipeline: "STAGING_ROLLBACK" } });
    // A deployment alone is not the staging job's record.
    await refused();
    expect([merges(), await mergeRows(), await taskStatus()]).toEqual([[], [], "APPROVED"]);
    await pool.query(`INSERT INTO audit_events(organization_id,project_id,actor_type,actor_id,action,target_type,target_id,result,evidence)
      VALUES($1,$2,'USER',$3,'ROLLBACK_STAGING_RESULT','TARGET',$4,'SUCCESS',jsonb_build_object('deploymentId',$5::text))`,
      [organizationId, projectId, userId, taskId, rollback]);
    // No approval mode skips it: with no trusted verifier key, nothing merges.
    for (const single of [false, true]) {
      serverPolicy = single ? "single" : "valid";
      await expect(merge(service(pool, true, single, []))).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    }
    expect(merges()).toHaveLength(0);
    await expect(merge(service(pool, true, true))).resolves.toMatchObject({ ok: true });
    expect(await taskStatus()).toBe("DONE");
  });
});

