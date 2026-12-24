import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabasePool, migrate } from "@jev/db";
import { hashPassword, login, type AuthenticatedUser } from "@jev/auth";
import { ControlService, GitHubAppClient, GitHubOperations } from "./index.js";

const pool = createDatabasePool();
const organizationId = randomUUID(), foreignOrganizationId = randomUUID(), projectId = randomUUID(), foreignProjectId = randomUUID();
const repositoryId = randomUUID(), foreignRepositoryId = randomUUID(), userId = randomUUID(), foreignUserId = randomUUID();
const installationId = Number.parseInt(randomUUID().replaceAll("-", "").slice(0, 12), 16) + 1;
const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const email = `commit-${userId}@operations.test`, foreignEmail = `commit-${foreignUserId}@operations.test`, password = "operations-test-password";
let actor: AuthenticatedUser, foreignActor: AuthenticatedUser, taskId: string, branch: string;

// --- In-memory GitHub: trees are flat path maps, shas are content hashes. ---
type Files = Record<string, { mode: string; sha: string }>;
const hash = (value: unknown) => createHash("sha1").update(JSON.stringify(value)).digest("hex");
let trees: Map<string, Files>, commits: Map<string, { message: string; tree: string; parents: string[] }>, blobs: Map<string, string>;
let head: string, base: string, isProtected: boolean, calls: Array<{ url: string; method: string; body?: any }>;
let fault: undefined | "commit-response-lost" | "ref-not-delivered" | "ref-response-lost" | "ref-rejected";

function storeTree(files: Files): string {
  const sha = hash(["tree", Object.entries(files).sort(([a], [b]) => a.localeCompare(b))]);
  trees.set(sha, files); return sha;
}
function children(files: Files) {
  const result = new Map<string, { path: string; mode: string; type: string; sha: string }>();
  for (const [path, entry] of Object.entries(files)) {
    const [name, ...rest] = path.split("/");
    if (!rest.length) result.set(name, { path: name, ...entry, type: entry.mode === "160000" ? "commit" : "blob" });
    else if (!result.has(name)) {
      const sub = Object.fromEntries(Object.entries(files).filter(([p]) => p.startsWith(`${name}/`)).map(([p, e]) => [p.slice(name.length + 1), e]));
      result.set(name, { path: name, mode: "040000", type: "tree", sha: storeTree(sub) });
    }
  }
  return [...result.values()];
}
function addCommit(message: string, tree: string, parents: string[]) {
  const sha = hash(["commit", message, tree, parents, commits.size]);
  commits.set(sha, { message, tree, parents }); return sha;
}
const files = () => trees.get(commits.get(head)!.tree)!;
const paths = () => Object.keys(files()).sort();

async function fakeGitHub(url: string | URL | Request, init?: RequestInit): Promise<Response> {
  const path = String(url).replace("https://api.github.com", ""), method = init?.method ?? "GET";
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ url: path, method, body });
  if (path.endsWith("/access_tokens")) return Response.json({ token: "test-install-token",
    expires_at: new Date(Date.now() + 3_600_000).toISOString(), repositories: [{ id: 42 }], permissions: body.permissions });
  if (path.includes("/branches/")) return Response.json({ protected: isProtected, commit: { sha: head } });
  if (path.includes("/git/commits/")) {
    const commit = commits.get(path.split("/").at(-1)!)!;
    return Response.json({ message: commit.message, tree: { sha: commit.tree }, parents: commit.parents.map((sha) => ({ sha })) });
  }
  if (path.includes("/git/trees/")) return Response.json({ tree: children(trees.get(path.split("/").at(-1)!)!) });
  if (path.endsWith("/git/blobs")) { const sha = hash(["blob", body.content]); blobs.set(sha, Buffer.from(body.content, "base64").toString()); return Response.json({ sha }, { status: 201 }); }
  if (path.endsWith("/git/trees")) {
    const next = { ...trees.get(body.base_tree)! };
    for (const change of body.tree) {
      if (change.sha === null) delete next[change.path]; else next[change.path] = { mode: change.mode, sha: change.sha };
    }
    return Response.json({ sha: storeTree(next) }, { status: 201 });
  }
  if (path.endsWith("/git/commits")) {
    const sha = addCommit(body.message, body.tree, body.parents);
    if (fault === "commit-response-lost") throw new Error("cut");
    return Response.json({ sha }, { status: 201 });
  }
  if (path.includes("/git/refs/heads/") && method === "PATCH") {
    if (fault === "ref-rejected") return Response.json({ message: "protected test-install-token" }, { status: 422 });
    if (fault === "ref-not-delivered") throw new Error("cut");
    if (body.force !== false || !commits.get(body.sha)!.parents.includes(head)) return Response.json({}, { status: 422 });
    head = body.sha;
    if (fault === "ref-response-lost") throw new Error("cut");
    return Response.json({ ref: `refs/heads/${branch}`, object: { sha: head } });
  }
  return Response.json({}, { status: 404 });
}

const service = new ControlService(pool, undefined,
  new GitHubOperations(pool, new GitHubAppClient({ appId: "123", privateKey: key }, { fetch: fakeGitHub })));
const change = (extra: Record<string, unknown> = {}) => ({ taskId, expectedHeadSha: base, message: "feat: several files",
  files: [{ path: "src/new.ts", content: "SECRET-CONTENT-ñ" }, { path: "README.md", content: "SECRET-CONTENT-2" }, { path: "old.txt", delete: true }],
  ...extra });
const run = (payload: Record<string, unknown> = change(), commandId: string = randomUUID(), action: "GITHUB_COMMIT_FILES" | "GITHUB_WRITE_FILE" = "GITHUB_COMMIT_FILES") =>
  service.execute<any>({ action, projectId, targetId: repositoryId, payload, commandId }, { actor, correlationId: "commit-files-test" });
const ledger = async (commandId: string) => (await pool.query("SELECT status,result FROM github_operations WHERE organization_id=$1 AND command_id=$2", [organizationId, commandId])).rows[0];
const published = () => calls.filter((call) => call.method === "PATCH");
const writes = () => calls.filter((call) => call.method !== "GET" && !call.url.endsWith("/access_tokens"));

beforeAll(async () => {
  await migrate(pool);
  await pool.query("INSERT INTO organizations(id,name) VALUES($1,'Commit Org'),($2,'Foreign Commit Org')", [organizationId, foreignOrganizationId]);
  await pool.query("INSERT INTO users(id,organization_id,email,display_name,role,password_hash) VALUES($1,$2,$3,'Admin','ADMIN',$7),($4,$5,$6,'Other','ADMIN',$7)",
    [userId, organizationId, email, foreignUserId, foreignOrganizationId, foreignEmail, hashPassword(password)]);
  await pool.query("INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'Commit Project'),($3,$4,'Foreign Commit Project')", [projectId, organizationId, foreignProjectId, foreignOrganizationId]);
  await pool.query("INSERT INTO repositories(id,project_id,full_name,role,external_repository_id) VALUES($1,$2,'owner/commit-repo','other','42'),($3,$4,'foreign/commit-repo','other','99')", [repositoryId, projectId, foreignRepositoryId, foreignProjectId]);
  await pool.query("INSERT INTO github_installations(installation_id,organization_id,account_id,verified_by) VALUES($1,$2,78,$3)", [installationId, organizationId, userId]);
  await pool.query("INSERT INTO github_repository_installations(repository_id,installation_id) VALUES($1,$2)", [repositoryId, installationId]);
  await pool.query("INSERT INTO github_user_identities(organization_id,user_id,github_user_id,github_login) VALUES($1,$2,800,'implementer')", [organizationId, userId]);
});
beforeEach(async () => {
  actor = (await login(pool, { organizationId, email, password })).user;
  foreignActor = (await login(pool, { organizationId: foreignOrganizationId, email: foreignEmail, password })).user;
  const order = (await pool.query("INSERT INTO orders(project_id,objective) VALUES($1,'commit task') RETURNING id", [projectId])).rows[0].id;
  taskId = (await pool.query("SELECT jev_create_task($1,$2,$3,'Commit Task','R1','[]'::jsonb) AS id", [projectId, order, repositoryId])).rows[0].id;
  for (const status of ["READY", "RUNNING"]) await pool.query("SELECT jev_transition_task($1,$2,'USER',$3,'test','{}'::jsonb)", [taskId, status, userId]);
  branch = `feat/jev-${taskId}`;
  trees = new Map(); commits = new Map(); blobs = new Map(); calls = []; isProtected = false; fault = undefined;
  const file = (mode: string) => ({ mode, sha: hash(["seed", mode]) });
  base = head = addCommit("seed", storeTree({ "README.md": file("100644"), "old.txt": file("100644"), "bin/run.sh": file("100755"),
    "link": file("120000"), "vendor": file("160000"), "Docs/Guide.md": file("100644") }), []);
});
afterAll(async () => { await pool.end(); });

describe("GITHUB_COMMIT_FILES", () => {
  it("publishes one commit that creates, replaces and deletes, with a contents:write token and no content in the trail", async () => {
    const commandId = randomUUID();
    const response = await run(change(), commandId);
    expect(response.data).toEqual({ commit: { sha: head }, branch, expectedHeadSha: base, files: [
      { path: "src/new.ts", bytes: 17 }, { path: "README.md", bytes: 16 }, { path: "old.txt", deleted: true }] });
    expect(commits.get(head)!.parents).toEqual([base]);
    expect(commits.get(head)!.message).toMatch(/^feat: several files\n\nJEV-Operation: [a-f0-9]{64}$/);
    expect(paths()).toEqual(["Docs/Guide.md", "README.md", "bin/run.sh", "link", "src/new.ts", "vendor"]);
    expect(blobs.get(files()["src/new.ts"].sha)).toBe("SECRET-CONTENT-ñ");
    expect(published()).toHaveLength(1);
    expect(published()[0]!.body).toEqual({ sha: head, force: false });
    expect(published()[0]!.url).toBe(`/repos/owner/commit-repo/git/refs/heads/feat/jev-${taskId}`);
    expect(calls.filter((call) => call.url.endsWith("/access_tokens")).map((call) => call.body)).toEqual([{ repository_ids: [42], permissions: { contents: "write" } }]);
    const audit = await pool.query("SELECT evidence FROM audit_events WHERE evidence->>'commandId'=$1", [commandId]);
    expect(audit.rows.length).toBeGreaterThan(1);
    expect(JSON.stringify([audit.rows, await ledger(commandId), response])).not.toMatch(/SECRET-CONTENT|test-install-token/);

    const count = calls.length;
    expect(await run(change(), commandId)).toEqual(response);
    await expect(run(change({ message: "feat: other" }), commandId)).rejects.toMatchObject({ code: "GITHUB_CONFLICT" });
    expect(calls).toHaveLength(count);
  });

  it("keeps 100755 and uses 100644 for new files", async () => {
    await run(change({ files: [{ path: "bin/run.sh", content: "#!" }, { path: "bin/other.sh", content: "#!" }] }));
    expect([files()["bin/run.sh"].mode, files()["bin/other.sh"].mode]).toEqual(["100755", "100644"]);
  });

  it("returns a typed conflict and writes nothing when the branch moved", async () => {
    head = addCommit("someone else", commits.get(base)!.tree, [base]);
    const commandId = randomUUID(), moved = head;
    await expect(run(change(), commandId)).rejects.toMatchObject({ code: "GITHUB_CONFLICT" });
    expect(head).toBe(moved);
    expect(writes()).toEqual([]);
    expect((await ledger(commandId)).status).toBe("FAILED");
  });

  it("refuses a protected branch and default or staging branch assignments", async () => {
    isProtected = true;
    await expect(run()).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(writes()).toEqual([]);
    calls = [];
    await pool.query("UPDATE tasks SET branch_name='main' WHERE id=$1", [taskId]);
    await expect(run()).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(calls).toEqual([]);
  });

  it("records a rejected ref update as FAILED and allows the same command again", async () => {
    fault = "ref-rejected";
    const commandId = randomUUID();
    await expect(run(change(), commandId)).rejects.toMatchObject({ code: "GITHUB_CONFLICT" });
    expect([head, (await ledger(commandId)).status]).toEqual([base, "FAILED"]);
    fault = undefined;
    await run(change(), commandId);
    expect((await ledger(commandId)).status).toBe("SUCCESS");
  });

  it("publishes once when the cut happens after creating the commit and before the ref update", async () => {
    fault = "commit-response-lost";
    const commandId = randomUUID();
    await expect(run(change(), commandId)).rejects.toMatchObject({ code: "GITHUB_UNAVAILABLE" });
    expect([head, (await ledger(commandId)).status, published().length]).toEqual([base, "FAILED", 0]);
    fault = undefined;
    await run(change(), commandId);
    expect(commits.get(head)!.parents).toEqual([base]);
    expect(published()).toHaveLength(1);
  });

  it("adopts its own commit after a lost ref response, without duplicating it", async () => {
    fault = "ref-response-lost";
    const commandId = randomUUID();
    await expect(run(change(), commandId)).rejects.toMatchObject({ code: "GITHUB_UNAVAILABLE" });
    expect((await ledger(commandId)).status).toBe("UNKNOWN");
    const own = head, total = commits.size;
    fault = undefined;
    await expect(run(change(), commandId)).resolves.toMatchObject({ data: { commit: { sha: own } } });
    expect([head, commits.size, published().length]).toEqual([own, total, 1]);
    expect(await ledger(commandId)).toMatchObject({ status: "SUCCESS", result: { commit: { sha: own } } });
  });

  it("never republishes an UNKNOWN command and never adopts somebody else's commit", async () => {
    fault = "ref-not-delivered";
    const commandId = randomUUID();
    await expect(run(change(), commandId)).rejects.toMatchObject({ code: "GITHUB_UNAVAILABLE" });
    fault = undefined; calls = [];
    await expect(run(change(), commandId)).rejects.toMatchObject({ code: "GITHUB_CONFLICT" });
    expect(writes()).toEqual([]);
    // Same parent and tree as ours would be, but not this command's message.
    head = addCommit("feat: several files", commits.get(base)!.tree, [base]);
    await expect(run(change(), commandId)).rejects.toMatchObject({ code: "GITHUB_CONFLICT" });
    expect(published()).toEqual([]);
    expect((await ledger(commandId)).status).toBe("UNKNOWN");
  });

  it("does not adopt a commit that carries the marker but a different tree", async () => {
    fault = "ref-response-lost";
    const commandId = randomUUID();
    await expect(run(change(), commandId)).rejects.toMatchObject({ code: "GITHUB_UNAVAILABLE" });
    fault = undefined;
    head = addCommit(commits.get(head)!.message, commits.get(base)!.tree, [base]);
    await expect(run(change(), commandId)).rejects.toMatchObject({ code: "GITHUB_CONFLICT" });
    expect((await ledger(commandId)).status).toBe("UNKNOWN");
  });

  it("allows UNKNOWN to SUCCESS in the ledger only for this action", async () => {
    for (const [action, allowed] of [["GITHUB_COMMIT_FILES", true], ["GITHUB_WRITE_FILE", false]] as const) {
      const commandId = randomUUID();
      await pool.query(`INSERT INTO github_operations(organization_id,project_id,repository_id,task_id,actor_id,command_id,action,request_hash,status)
        VALUES($1,$2,$3,$4,$5,$6,$7,repeat('a',64),'PENDING')`, [organizationId, projectId, repositoryId, taskId, userId, commandId, action]);
      await pool.query("UPDATE github_operations SET status='UNKNOWN' WHERE command_id=$1", [commandId]);
      const update = pool.query("UPDATE github_operations SET status='SUCCESS',result='{}'::jsonb WHERE command_id=$1", [commandId]);
      if (allowed) await expect(update).resolves.toMatchObject({ rowCount: 1 });
      else await expect(update).rejects.toMatchObject({ code: "23514" });
    }
  });

  it("rejects another organization and a task that is not RUNNING before calling GitHub", async () => {
    await expect(service.execute({ action: "GITHUB_COMMIT_FILES", projectId, targetId: repositoryId, payload: change(), commandId: randomUUID() },
      { actor: foreignActor, correlationId: "foreign" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(service.execute({ action: "GITHUB_COMMIT_FILES", projectId, targetId: foreignRepositoryId, payload: change(), commandId: randomUUID() },
      { actor, correlationId: "foreign-repo" })).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    await pool.query("SELECT jev_transition_task($1,'VERIFYING','USER',$2,'test','{}'::jsonb)", [taskId, userId]);
    await expect(run()).rejects.toMatchObject({ code: "GITHUB_FORBIDDEN" });
    expect(calls).toEqual([]);
  });

  it.each([".github/workflows/ci.yml", ".github/actions/a/action.yml", ".GitHub/Workflows/ci.yml", ".github", ".git/config", "a/.GIT/config", "git~1/config", ".git./x", ".git /x",
    "../x", "a/../x", "/x", "a//b", "a/", ".", "a\\b", "a\nb", ".g\u200cit/x", "a\ud800"])("rejects the hostile path %j", async (path) => {
    await expect(run(change({ files: [{ path, content: "x" }] }))).rejects.toMatchObject({ code: "GITHUB_INVALID_REQUEST" });
    expect(calls).toEqual([]);
  });

  it.each([
    ["duplicate", [{ path: "a", content: "1" }, { path: "a", delete: true }]],
    ["case collision", [{ path: "a.txt", content: "1" }, { path: "A.txt", content: "2" }]],
    ["directory case collision", [{ path: "dir/a", content: "1" }, { path: "DIR/b", content: "2" }]],
    ["file and directory", [{ path: "a", content: "1" }, { path: "a/b", content: "2" }]],
    ["too many files", Array.from({ length: 101 }, (_, i) => ({ path: `f${i}`, content: "" }))],
    ["too many bytes", [{ path: "a", content: "x".repeat(600_000) }, { path: "b", content: "x".repeat(600_000) }]],
    ["empty", []],
    ["mode from the caller", [{ path: "a", content: "1", mode: "120000" }]]
  ])("rejects %s before calling GitHub", async (_name, list) => {
    await expect(run(change({ files: list }))).rejects.toMatchObject({ code: "GITHUB_INVALID_REQUEST" });
    expect(calls).toEqual([]);
  });

  it.each([
    ["replacing a symlink", { path: "link", content: "x" }], ["deleting a symlink", { path: "link", delete: true }],
    ["replacing a submodule", { path: "vendor", content: "x" }], ["writing inside a submodule", { path: "vendor/a", content: "x" }],
    ["writing through a symlink", { path: "link/a", content: "x" }], ["replacing a directory", { path: "bin", content: "x" }],
    ["case collision with the repository", { path: "readme.md", content: "x" }], ["directory case collision with the repository", { path: "docs/new.md", content: "x" }],
    ["deleting a missing file", { path: "missing", delete: true }]
  ])("conflicts on %s without writing anything", async (_name, file) => {
    await expect(run(change({ files: [file] }))).rejects.toMatchObject({ code: "GITHUB_CONFLICT" });
    expect(writes()).toEqual([]);
    expect(head).toBe(base);
  });
});
