import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashPassword } from "@jev/auth";
import { GitHubAppClient, GitHubInstallationFlow, GitHubOperations } from "@jev/control";
import { createDatabasePool, DEFAULT_MIGRATIONS_DIR, migrate } from "@jev/db";
import { ProjectRegistryService } from "@jev/projects";
import { QueueService } from "@jev/queue";
import { COMMIT_DIFF_SCRIPT, DIFF_SCRIPT, FakeDockerCli, READ_SCRIPT, TREE_SCRIPT } from "@jev/workspace";
import { loadDeveloperRunner } from "./developer-runner.js";
import { WorkerRuntime, type WorkerRuntimeOptions } from "./runtime.js";
import { buildSignerServer, createSignerPool, loadSignerConfig } from "./signer.js";
import { loadStagingDeployer } from "./staging-runner.js";
import { loadVerifierRunner } from "./verifier-runner.js";

/**
 * PLT-035, automatic rehearsal. One order goes through the whole circuit with the production code: API
 * routes, worker runners and queues, Model Gateway, signer and both restricted roles. Only the outer edge is
 * faked: the model's HTTP API, GitHub (backed by a real local git repository), Dokploy, the staging health
 * URL and the Docker daemon. It does not replace the real run on the test repository.
 *
 * SQL as the owner appears only where no route exists (organization, users, memberships) and to read results.
 */
const admin = createDatabasePool();
const suffix = randomBytes(5).toString("hex");
const runtimeRole = `jev_rt_pilot_${suffix}`, runnerRole = `jev_run_pilot_${suffix}`;
let runtime: Pool, runner: Pool;

const [org, foreignOrg] = [randomUUID(), randomUUID()];
const number = () => Number.parseInt(randomBytes(5).toString("hex"), 16) + 1;
const installationId = number(), repositoryNumber = number();
const repoName = `novo34/pilot-${suffix}`;
const password = "pilot-rehearsal-password-1";
const people = {
  operator: { id: randomUUID(), org, role: "ADMIN", github: 901 },
  developer: { id: randomUUID(), org, role: "DEVELOPER", github: 902 },
  auditor: { id: randomUUID(), org, role: "AUDITOR", github: 903 },
  foreign: { id: randomUUID(), org: foreignOrg, role: "ADMIN", github: 904 }
};
type Who = keyof typeof people;
const email = (who: Who) => `pilot-${people[who].id}@run.test`;
const BASE_DOMAIN = "jev.test", STAGING_URL = `https://pilot-${suffix}.staging.${BASE_DOMAIN}`;
const MODEL = "claude-sonnet-5-6";
const PRICING = JSON.stringify({ [`anthropic:${MODEL}`]: { inputPerMillionChf: 2, outputPerMillionChf: 10,
  cacheWrite5mPerMillionChf: 2.5, cacheWrite1hPerMillionChf: 4, cacheReadPerMillionChf: 0.2 } });

// --- A real local git repository behind the fake GitHub and the fake workspace. ---
let directory: string, bare: string;
function git(args: string[], input?: string | Buffer, env: Record<string, string> = {}): string {
  return execFileSync("git", ["-c", "core.autocrlf=false", "-c", "core.quotePath=false", "-C", bare, ...args], {
    input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, GIT_AUTHOR_NAME: "pilot",
      GIT_AUTHOR_EMAIL: "pilot@example.invalid", GIT_COMMITTER_NAME: "pilot", GIT_COMMITTER_EMAIL: "pilot@example.invalid", ...env } });
}
const sha = (ref: string) => git(["rev-parse", "--verify", "-q", ref]).trim();
/** A tree on top of `base` with those entries replaced, written through a throwaway index. */
function tree(base: string, entries: Array<{ path: string; mode: string; sha: string | null }>): string {
  const env = { GIT_INDEX_FILE: path.join(directory, "index") };
  rmSync(env.GIT_INDEX_FILE, { force: true });
  git(["read-tree", base], undefined, env);
  git(["update-index", "--index-info"], entries.map((e) => `${e.sha ? e.mode : "0"} ${e.sha ?? "0".repeat(40)}\t${e.path}\n`).join(""), env);
  return git(["write-tree"], undefined, env).trim();
}
const commitTree = (treeSha: string, parents: string[], message: string) =>
  git(["commit-tree", treeSha, ...parents.flatMap((parent) => ["-p", parent])], message).trim();
function seedRepository() {
  git(["init", "-q", "--bare", "-b", "main"]);
  const files = {
    "package.json": JSON.stringify({ name: "pilot", private: true, scripts: { test: "node --test" } }),
    "src/sum.js": "export const sum = (a, b) => a - b;\n"
  };
  git(["read-tree", "--empty"], undefined, { GIT_INDEX_FILE: path.join(directory, "seed") });
  const entries = Object.entries(files).map(([name, content]) =>
    `100644 ${git(["hash-object", "-w", "--stdin"], content).trim()}\t${name}\n`).join("");
  git(["update-index", "--index-info"], entries, { GIT_INDEX_FILE: path.join(directory, "seed") });
  const first = commitTree(git(["write-tree"], undefined, { GIT_INDEX_FILE: path.join(directory, "seed") }).trim(), [], "seed");
  git(["update-ref", "refs/heads/main", first]);
  git(["update-ref", "refs/heads/staging", first]);
}

// --- Fake GitHub. ---
const githubWrites: string[] = [];
const pulls: Array<{ head: string; base: string; title: string; body: string; merged?: string }> = [];
const fakeGitHub = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input)), method = init?.method ?? "GET";
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  const at = url.pathname, repoId = repositoryNumber;
  const reply = (data: unknown, status = 200) => Response.json(data as object, { status });
  if (at === "/login/oauth/access_token") return reply({ access_token: body.code, token_type: "bearer" });
  if (at === "/user") {
    const who = String(new Headers(init!.headers).get("authorization")).split(" ")[1] as Who;
    return reply({ id: people[who].github, login: who });
  }
  if (at === `/app/installations/${installationId}`) return reply({ id: installationId, account: { id: 78, login: "novo34" }, suspended_at: null });
  if (at.endsWith("/access_tokens")) return reply({ token: "ghs_pilot_installation_token",
    expires_at: new Date(Date.now() + 3_600_000).toISOString(), repositories: [{ id: repoId }], permissions: body.permissions });
  if (at === `/user/installations/${installationId}/repositories`) return reply({ repositories: [{ id: repoId }] });
  if (method !== "GET") githubWrites.push(`${method} ${at.replace(`/repos/${repoName}`, "")}`);
  const p = at.replace(`/repos/${repoName}`, "");
  let m: RegExpExecArray | null;
  if (p === "") return reply({ id: repoId, full_name: repoName, default_branch: "main", permissions: { admin: true } });
  const pull = (n: number) => {
    const pr = pulls[n - 1]!;
    return { number: n, state: pr.merged ? "closed" : "open", merged: Boolean(pr.merged), merge_commit_sha: pr.merged ?? null,
      draft: false, html_url: `https://github.com/${repoName}/pull/${n}`, user: { id: 500, login: "jev-app" },
      head: { sha: sha(`refs/heads/${pr.head}`), ref: pr.head, repo: { id: repoId } }, base: { ref: pr.base, repo: { id: repoId } } };
  };
  if ((m = /^\/branches\/(.+)\/protection$/.exec(p))) return reply({ enforce_admins: { enabled: true }, allow_force_pushes: { enabled: false },
    allow_deletions: { enabled: false }, required_status_checks: { strict: true, checks: [{ context: "validate", app_id: 1 }] },
    required_pull_request_reviews: { required_approving_review_count: 0, require_code_owner_reviews: false,
      require_last_push_approval: false, bypass_pull_request_allowances: { users: [], teams: [], apps: [] } } });
  try {
    if ((m = /^\/branches\/(.+)$/.exec(p))) return reply({ protected: false, commit: { sha: sha(`refs/heads/${decodeURIComponent(m[1]!)}`) } });
    if (p === "/git/refs") { git(["update-ref", body.ref, body.sha, "0".repeat(40)]); return reply({ ref: body.ref, object: { sha: body.sha } }, 201); }
    if ((m = /^\/git\/refs\/heads\/(.+)$/.exec(p))) { git(["update-ref", `refs/heads/${m[1]}`, body.sha]); return reply({ object: { sha: body.sha } }); }
    if ((m = /^\/git\/commits\/(\w+)$/.exec(p))) {
      const [head, ...rest] = git(["cat-file", "commit", m[1]!]).split("\n\n");
      return reply({ message: rest.join("\n\n"), tree: { sha: /^tree (\w+)/m.exec(head!)![1] },
        parents: [...head!.matchAll(/^parent (\w+)/gm)].map((found) => ({ sha: found[1] })) });
    }
    if ((m = /^\/git\/trees\/(\w+)$/.exec(p))) return reply({ tree: git(["ls-tree", m[1]!]).trim().split("\n").map((line) => {
      const [, mode, type, object, name] = /^(\d+) (\w+) (\w+)\t(.+)$/.exec(line)!;
      return { path: name, mode, type, sha: object };
    }) });
    if (p === "/git/blobs") return reply({ sha: git(["hash-object", "-w", "--stdin"], Buffer.from(body.content, "base64")).trim() }, 201);
    if (p === "/git/trees") return reply({ sha: tree(body.base_tree, body.tree) }, 201);
    if (p === "/git/commits") return reply({ sha: commitTree(body.tree, body.parents, body.message) }, 201);
    if ((m = /^\/contents\/(.+)$/.exec(p))) {
      const spec = `${url.searchParams.get("ref")}:${m[1]}`, content = git(["cat-file", "blob", spec]);
      return reply({ type: "file", size: Buffer.byteLength(content), sha: sha(spec), encoding: "base64", content: Buffer.from(content).toString("base64") });
    }
  } catch {
    return reply({}, 404);
  }
  if (p === "/pulls" && method === "POST") {
    pulls.push(body);
    return reply({ number: pulls.length, html_url: "u", head: { sha: sha(`refs/heads/${body.head}`) } }, 201);
  }
  if ((m = /^\/pulls\/(\d+)$/.exec(p))) return reply(pull(Number(m[1])));
  if ((m = /^\/pulls\/(\d+)\/commits$/.exec(p))) {
    return reply(git(["rev-list", "--reverse", `main..refs/heads/${pulls[Number(m[1]) - 1]!.head}`]).trim().split("\n").map((one) => ({ sha: one })));
  }
  if (/^\/pulls\/\d+\/reviews$/.test(p)) return reply([]);
  if ((m = /^\/pulls\/(\d+)\/merge$/.exec(p))) {
    const pr = pulls[Number(m[1]) - 1]!;
    if (sha(`refs/heads/${pr.head}`) !== body.sha) return reply({}, 409);
    pr.merged = commitTree(sha(`${body.sha}^{tree}`), [sha("refs/heads/main")], pr.title);
    git(["update-ref", "refs/heads/main", pr.merged]);
    return reply({ merged: true, sha: pr.merged });
  }
  if (p === "/merges") {
    const merged = commitTree(sha(`${body.head}^{tree}`), [sha(`refs/heads/${body.base}`), body.head], body.commit_message);
    git(["update-ref", `refs/heads/${body.base}`, merged]);
    return reply({ sha: merged }, 201);
  }
  // CI of the test repository: green for whatever exact commit is asked about.
  if ((m = /^\/commits\/(\w+)\/check-runs$/.exec(p))) return reply({ total_count: 1, check_runs: [
    { id: 1, name: "validate", head_sha: m[1], status: "completed", conclusion: "success", app: { id: 1 } }] });
  if (/\/status$/.test(p)) return reply({ state: "pending", total_count: 0, statuses: [] });
  if (p === "/actions/runs") return reply({ total_count: 0, workflow_runs: [] });
  throw new Error(`fake GitHub: ${method} ${p} is not implemented`);
};

// --- Fake model: answers in Anthropic's wire format; the gateway and the adapter are the real ones. ---
const modelCalls: string[] = [];
const FIXED = "export const sum = (a, b) => a + b;\n";
const brief = {
  goal: "sum adds", requested_change: "make sum add its two arguments", in_scope: ["src/sum.js"], out_of_scope: ["package.json"],
  observed_context: [], assumptions: [], open_questions: [], ambiguity_score: 0.1, change_radius: "LOCAL", risk_signals: [],
  documentation_depth: "L0", clarification_required: false, evidence_needed: []
};
function model(body: { system?: unknown; messages: Array<{ content: unknown }> }): Response {
  const all = [body.system, ...body.messages.map((message) => message.content)].flat()
    .map((part) => typeof part === "string" ? part : (part as { text?: string } | undefined)?.text ?? "").join("\n");
  let role: string, answer: unknown;
  if (all.includes("JEV verifier agent")) {
    role = "verifier";
    const ids = (JSON.parse(/criteria>\n(.*)\n<\/UNTRUSTED/.exec(all)![1]!) as Array<{ id: string }>).map((entry) => entry.id);
    answer = { version: 1, criteria: ids.map((id) => ({ id, verdict: "SATISFIED", reason: "sum adds",
      evidence: [{ file: "src/sum.js", side: "new", start: 1, end: 1 }] })) };
  } else if (all.includes("JEV developer agent")) {
    role = "developer";
    answer = { version: 1, edits: [{ op: "replace", path: "src/sum.js", content: FIXED }] };
  } else if (all.includes("into an AcceptanceContract")) {
    role = "contract";
    answer = { intent_id: "PENDING_INTENT_ID", acceptance_criteria: [{ criterion: "sum(1, 2) returns 3", verification: "npm test" }],
      constraints: [], assumptions: [], non_goals: [], affected_requirements: ["REQ-SUM"], compatibility_requirements: [],
      required_evidence: ["tests", "diff"], unresolved_decisions: [], specification_depth: "L0" };
  } else {
    role = "intent";
    answer = brief;
  }
  modelCalls.push(role);
  return Response.json({ id: "msg_pilot", type: "message", content: [{ type: "text", text: JSON.stringify(answer) }],
    stop_reason: "end_turn", usage: { input_tokens: 1000, output_tokens: 500 } });
}

// --- Fake Docker daemon: the workspace's files and diffs come from the local repository. ---
function fakeDocker(): FakeDockerCli {
  const fake = new FakeDockerCli();
  let branch = "main", edits: Array<{ op: string; path: string }> = [];
  fake.when(["version"], { stdout: "28.0.0" });
  fake.when(["inspect"], { stdout: "{}" });
  fake.when(["run"], (call) => {
    const text = call.args.join(" ");
    const [base, head] = call.args.slice(-2) as [string, string];
    if (text.includes("--name jev-clone-")) {
      branch = call.args[call.args.indexOf("--branch") + 1]!;
      return { stdout: `${sha(`refs/heads/${branch}`)}\n${git(["merge-base", `refs/heads/${branch}`, "main"]).trim()}\n` };
    }
    if (call.args.includes(READ_SCRIPT)) {
      const { resources } = JSON.parse(call.stdin!) as { resources: string[] };
      const files = git(["ls-tree", "-r", "--name-only", branch]).trim().split("\n")
        .filter((name) => resources.some((r) => name === r || name.startsWith(`${r}/`)))
        .map((name) => ({ path: name, content: git(["cat-file", "blob", `${branch}:${name}`]) }));
      return { stdout: JSON.stringify({ files, omitted: [] }) };
    }
    if (text.includes("--name jev-edit-")) { edits = JSON.parse(call.stdin!).edits; return {}; }
    if (call.args.includes(DIFF_SCRIPT)) return { stdout: `${edits.map((e) => `M\0${e.path}\0`).join("")}\0END\0diff --git a/x b/x\n` };
    if (call.args.includes(COMMIT_DIFF_SCRIPT)) {
      return { stdout: `BEGIN\0${git(["diff-tree", "-r", "--raw", "-z", "--no-renames", base, head])}PATCH\0${git(["diff", "--no-renames", base, head])}\0END` };
    }
    if (call.args.includes(TREE_SCRIPT)) {
      const section = (revision: string, label: string) => `TREE\0${git(["ls-tree", "-r", "-z", "--name-only", revision])}\0` +
        git(["grep", "-I", "-z", "--no-color", "-e", "", revision]).replaceAll(`${revision}:`, `${label}:`);
      return { stdout: `${section(base, "b")}${section(head, "h")}END\0` };
    }
    return {};
  });
  return fake;
}

describe("PLT-035 rehearsal: order to main", () => {
  const closers: Array<() => Promise<unknown>> = [];
  const outside = (file: string) => import(/* @vite-ignore */ fileURLToPath(new URL(file, import.meta.url))) as Promise<any>;
  const tokens = {} as Record<Who, string>;
  let api: any, dokploy: any;
  let project: string, repository: string;
  let workers: Record<"developer" | "verifier" | "staging", Partial<WorkerRuntimeOptions>>;

  async function call(who: Who, method: "GET" | "POST" | "PUT", url: string, payload?: object, cookie?: string) {
    const response = await api.inject({ method, url, payload, headers: { authorization: `Bearer ${tokens[who]}`, ...(cookie ? { cookie } : {}) } });
    return { status: response.statusCode as number, body: response.body ? response.json() : undefined, headers: response.headers };
  }
  async function ok(who: Who, method: "GET" | "POST" | "PUT", url: string, payload?: object) {
    const response = await call(who, method, url, payload);
    expect([url, response.status < 300 ? "ok" : response.body]).toEqual([url, "ok"]);
    return response.body;
  }
  const command = (who: Who, action: string, targetId: string, payload: object) =>
    call(who, "POST", "/control/commands", { action, projectId: project, targetId, payload });
  /** START_* command plus GitHub's redirects back to the public callback, with the browser's cookie. */
  async function connectGitHub(who: Who, action: string) {
    const started = await call(who, "POST", "/control/commands", { action, projectId: project, payload: { repositoryId: repository } });
    expect(started.status).toBe(200);
    const cookie = String(started.headers["set-cookie"]).split(";")[0]!;
    const state = cookie.split("=")[1]!;
    const back = (query: string) => api.inject({ method: "GET", url: `/integrations/github/callback?state=${state}&${query}`, headers: { cookie } });
    if (action === "START_GITHUB_INSTALLATION") expect((await back(`installation_id=${installationId}&setup_action=install`)).statusCode).toBe(302);
    expect((await back(`code=${who}`)).statusCode).toBe(200);
  }
  /** One job through the real runtime of that kind of worker. */
  async function work(kind: keyof typeof workers) {
    const pool = kind === "staging" ? runtime : runner;
    const worker = new WorkerRuntime(new QueueService(pool), { workerId: `pilot-${kind}-${randomUUID()}`, ...workers[kind], pollIntervalMs: 3_600_000 });
    await worker.start();
    try { expect(await worker.pollOnce()).toBe(true); } finally { await worker.stop(); }
  }

  beforeAll(async () => {
    directory = mkdtempSync(path.join(tmpdir(), "jev-pilot-"));
    closers.push(async () => rmSync(directory, { recursive: true, force: true }));
    bare = path.join(directory, "origin.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    seedRepository();

    // Nothing outside this machine is reachable: the model is answered here, any other host is an error.
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === "api.anthropic.com") return model(JSON.parse(String(init!.body)));
      if (["127.0.0.1", "localhost"].includes(url.hostname)) return realFetch(input, init);
      throw new Error(`unexpected network call to ${url.host}`);
    });

    await migrate(admin);
    const secret = randomBytes(24).toString("hex");
    const restricted = async (script: string, placeholder: string, role: string) => {
      const sql = await readFile(path.join(DEFAULT_MIGRATIONS_DIR, "..", "security", script), "utf8");
      await admin.query(sql.replace(new RegExp(`\\b${placeholder}\\b`, "g"), role));
      await admin.query(`ALTER ROLE "${role}" PASSWORD '${secret}'`);
      const url = new URL(process.env.DATABASE_URL!);
      url.username = role;
      url.password = secret;
      return url.toString();
    };
    const runtimeUrl = await restricted("provision-runtime-role.sql", "jev_runtime", runtimeRole);
    runtime = createDatabasePool({ connectionString: runtimeUrl, max: 10 });
    runner = createDatabasePool({ connectionString: await restricted("provision-runner-role.sql", "jev_runner", runnerRole), max: 10 });
    // The test database is shared: jobs left queued by other files must not be claimed here.
    await admin.query("UPDATE jobs SET status='CANCELLED' WHERE queue IN ('developer','verifier','staging') AND status='QUEUED'");

    // No route creates organizations or users.
    await admin.query("INSERT INTO organizations(id,name) VALUES($1,'Pilot'),($2,'Foreign')", [org, foreignOrg]);
    for (const [who, person] of Object.entries(people)) {
      await admin.query("INSERT INTO users(id,organization_id,email,display_name,role,password_hash) VALUES($1,$2,$3,$4,$5,$6)",
        [person.id, person.org, email(who as Who), who, person.role, hashPassword(password)]);
    }
    // No route registers a project or a member: the product service, and SQL for the memberships.
    const registered = await new ProjectRegistryService(admin).register({ organizationId: org, name: `Pilot ${suffix}`, status: "ACTIVE",
      repositories: [{ fullName: repoName, role: "backend", primary: true, productionBranch: "main", stagingBranch: "staging",
        stagingUrl: STAGING_URL, stagingDatabaseEnabled: true }] });
    project = registered.id;
    repository = registered.repositories[0]!.id;
    for (const who of ["developer", "auditor"] as const) {
      await admin.query("INSERT INTO project_memberships(project_id,user_id,role) VALUES($1,$2,$3)", [project, people[who].id, people[who].role]);
    }

    // Ephemeral keys of this run. The signing key is only ever read by the signer.
    const signing = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
    const keyFile = path.join(directory, "signing.pem");
    writeFileSync(keyFile, signing.privateKey, { mode: 0o600 });
    const appKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const signerSecret = randomBytes(32).toString("hex"), runnerSecret = randomBytes(32).toString("hex");
    const encryptionKey = randomBytes(32).toString("base64"), tenantSecret = "pilot-tenant-namespace-secret";

    const signerPool = createSignerPool({ connectionString: runtimeUrl });
    const signer = buildSignerServer(signerPool, await loadSignerConfig({ JEV_VERIFICATION_SIGNING_KEY_FILE: keyFile,
      JEV_VERIFICATION_SIGNING_KEY_ID: "pilot-v1", JEV_VERIFICATION_SIGNING_ISSUER: "independent-qa",
      JEV_VERIFICATION_SIGNER_SECRET: signerSecret }));
    const signerUrl = await signer.listen({ host: "127.0.0.1", port: 0 });
    closers.push(() => signer.close(), () => signerPool.end());

    const app = new GitHubAppClient({ appId: "123", privateKey: appKey }, { fetch: fakeGitHub });
    const operations = new GitHubOperations(runtime, app,
      { approvalMode: "single_operator", requiredChecks: [{ name: "validate", appId: 1 }] },
      [{ keyId: "pilot-v1", issuer: "independent-qa", purpose: "independent_verifier", publicKey: signing.publicKey }]);
    const { buildApi } = await outside("../../api/src/app.js");
    const { repositoryContextSource } = await import("@jev/execution-plan");
    api = buildApi({
      pool: runtime, githubOperations: operations, logStream: { write: () => undefined },
      githubInstallation: new GitHubInstallationFlow({ slug: "jev-pilot", clientId: "pilot-client", clientSecret: "pilot-client-secret-0000",
        callbackUrl: "https://jev.test/integrations/github/callback" }, app, fakeGitHub as typeof fetch),
      providerEncryptionKey: encryptionKey, runnerSecret, developerRunner: true, verifierRunner: true, stagingDeployer: true,
      workOrders: { env: { JEV_INTENT_MODEL: `anthropic:${MODEL}`, JEV_MODEL_PRICING_JSON: PRICING,
        JEV_TENANT_NAMESPACE_SECRET: tenantSecret, JEV_PROMPT_CACHE: "off" } },
      executionPlan: { contextSources: [repositoryContextSource(runtime, operations)] }
    });
    const apiUrl = await api.listen({ host: "127.0.0.1", port: 0 });
    closers.unshift(() => api.close());

    const env = { JEV_RUNNER_API_URL: apiUrl, JEV_RUNNER_SECRET: runnerSecret, JEV_TENANT_NAMESPACE_SECRET: tenantSecret,
      JEV_MODEL_PRICING_JSON: PRICING, JEV_PROMPT_CACHE: "off" };
    const { MockDokploy } = await outside("../../../packages/staging/src/mock-dokploy.js");
    dokploy = new MockDokploy("dk-pilot-key-123456");
    await dokploy.start();
    closers.push(() => dokploy.stop());
    workers = {
      developer: (await loadDeveloperRunner({ ...env, JEV_DEVELOPER_RUNNER: "1", JEV_DEVELOPER_PROVIDER: "anthropic",
        JEV_DEVELOPER_MODEL: MODEL }, runner, fakeDocker()))!,
      verifier: (await loadVerifierRunner({ ...env, JEV_VERIFIER_RUNNER: "1", JEV_VERIFIER_PROVIDER: "anthropic",
        JEV_VERIFIER_MODEL: MODEL, JEV_VERIFICATION_SIGNER_URL: signerUrl, JEV_VERIFICATION_SIGNER_SECRET: signerSecret },
        runner, fakeDocker()))!,
      staging: (await loadStagingDeployer({ JEV_STAGING_DEPLOYER: "1", JEV_STAGING_DOKPLOY_URL: dokploy.url,
        JEV_STAGING_DOKPLOY_API_KEY: "dk-pilot-key-123456", JEV_STAGING_BASE_DOMAIN: BASE_DOMAIN,
        JEV_STAGING_DOKPLOY_ENVIRONMENT_ID: "env_1", JEV_STAGING_REPOSITORIES_JSON: JSON.stringify({ [repoName]: {} }) },
        runtime, { pollIntervalMs: 1, fetchImpl: async () => new Response("ok") }))!
    };

    for (const who of Object.keys(people) as Who[]) {
      const login = await api.inject({ method: "POST", url: "/auth/login",
        payload: { organizationId: people[who].org, email: email(who), password } });
      tokens[who] = login.json().token;
    }
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    for (const close of closers.reverse()) await close();
    await runtime?.end();
    await runner?.end();
    for (const role of [runtimeRole, runnerRole]) {
      await admin.query(`DROP OWNED BY "${role}"`);
      await admin.query(`DROP ROLE "${role}"`);
    }
    await admin.end();
  });

  it("takes one order to main with only its outer edge faked", async () => {
    const main = sha("refs/heads/main");

    // --- Project set-up through the panel's routes. ---
    await connectGitHub("operator", "START_GITHUB_INSTALLATION");
    await connectGitHub("developer", "CONNECT_GITHUB_IDENTITY");
    await ok("operator", "PUT", "/providers/anthropic/credential", { apiKey: "sk-ant-pilot-not-a-key-000000" });
    await ok("operator", "PUT", `/projects/${project}/budget`, { monthlyLimitChf: 50, dailyLimitChf: 20, taskLimitChf: 10 });

    // --- Order with intent brief and acceptance contract, then the panel's one confirmation. ---
    const { order } = await ok("developer", "POST", `/projects/${project}/work-orders`, { objective: "Make sum add its two arguments",
      requirements: [{ key: "REQ-SUM", title: "sum adds", description: "sum(a, b) returns a + b" }] });
    expect(order).toMatchObject({ authorUserId: people.developer.id, intent: { version: 1 } });
    expect(order.acceptanceContract).toBeDefined();
    const requirement = order.requirements[0].id as string;
    const { items } = await ok("developer", "GET", `/projects/${project}/pending-orders`);
    expect(items).toMatchObject([{ id: order.id }]);
    const shown = await ok("developer", "GET", `/projects/${project}/orders/${order.id}`);
    const { taskId } = await ok("developer", "POST", `/projects/${project}/orders/${order.id}/start`, { title: "Fix sum",
      risk: "R1", resources: ["src"], objective: "make sum add", intentVersion: shown.intent.version,
      contractVersion: shown.contract.version }) as { taskId: string };
    const inTask = `/projects/${project}/tasks/${taskId}`;
    const handoffId = (await admin.query("SELECT handoff_id FROM task_runs WHERE task_id = $1", [taskId])).rows[0].handoff_id as string;

    const review = () => ok("operator", "GET", `/tasks/${taskId}/review`);
    const status = async () => (await review()).task.status as string;
    const decide = (who: Who, commitSha: string | null, deploymentId: string | null, extra: object = {}) =>
      command(who, "REVIEW_TASK", taskId, { decision: "APPROVED", commitSha, deploymentId, ...extra });
    const notYet = async () => {
      const early = await decide("operator", null, null, { migrationIds: [] });
      expect([early.status, early.body.error.message]).toEqual([409, "TASK_NOT_IN_REVIEW"]);
    };

    // --- Implementation: branch, commit and pull request by the App, from the developer runner. ---
    expect(await status()).toBe("RUNNING");
    await work("developer");
    const { run } = await ok("developer", "GET", `/projects/${project}/handoffs/${handoffId}/run`);
    expect([run.trace.error, run.status, await status()]).toEqual([undefined, "SUCCEEDED", "VERIFYING"]);
    const branch = `feat/jev-${taskId}`, head = sha(`refs/heads/${branch}`);
    expect(git(["cat-file", "blob", `${head}:src/sum.js`])).toBe(FIXED);
    expect(run.trace).toMatchObject({ commitSha: head, pullRequest: { number: 1 } });
    expect(pulls).toMatchObject([{ head: branch, base: "main" }]);
    await notYet();

    // --- Independent verification of that exact commit, signed by the signer. ---
    await ok("developer", "POST", `${inTask}/verification`);
    await work("verifier");
    const [verification] = (await ok("developer", "GET", `${inTask}/verification`)).runs;
    expect(verification).toMatchObject({ status: "SUCCEEDED", verdict: "PASSED", trace: { reasons: [] } });
    expect(await status()).toBe("VERIFIED");
    expect((await review()).report).toMatchObject({ verdict: "PASS", commitSha: head });
    await notYet();

    // --- Staging of that commit. ---
    expect((await command("developer", "SEND_TO_STAGING", taskId, { commitSha: head })).status).toBe(403);
    expect((await command("operator", "SEND_TO_STAGING", taskId, { commitSha: main })).status).toBe(409);
    expect((await command("operator", "SEND_TO_STAGING", taskId, { commitSha: head })).status).toBe(200);
    await notYet();
    await work("staging");
    const view = await review();
    const integrated = sha("refs/heads/staging");
    expect(view).toMatchObject({ task: { status: "AWAITING_HUMAN", criteria: ["sum(1, 2) returns 3"] }, commitSha: head,
      report: { source: "SIGNED_REPORT", criteria: expect.arrayContaining([expect.objectContaining({ id: "AC1", verdict: "SATISFIED" })]) },
      staging: { status: "READY", url: STAGING_URL, revision: integrated }, actions: { approve: { allowed: true } } });
    expect(git(["rev-parse", `${integrated}^{tree}`])).toBe(git(["rev-parse", `${head}^{tree}`]));

    // --- Human approval, only by someone who may and only of what is on screen. ---
    const confirmed = { migrationIds: view.migrations.ids, migrationsUndetermined: view.migrations.undetermined };
    for (const who of ["developer", "auditor", "foreign"] as const) {
      expect([who, (await decide(who, head, view.staging.id, confirmed)).status]).toEqual([who, 403]);
    }
    const stale = await decide("operator", main, view.staging.id, confirmed);
    expect([stale.status, stale.body.error.message]).toEqual([409, "REVIEW_STALE"]);
    const merge = (who: Who, approvedSha: string) =>
      command(who, "GITHUB_MERGE_PR", repository, { taskId, number: 1, approvedSha, migrationIds: [] });
    expect((await merge("operator", head)).status).toBe(403);
    expect((await decide("operator", head, view.staging.id, confirmed)).status).toBe(200);

    // --- Selective promotion of the approved commit. ---
    expect((await merge("developer", head)).status).toBe(403);
    expect((await merge("operator", integrated)).status).toBe(403);
    expect(sha("refs/heads/main")).toBe(main);
    const promoted = await merge("operator", head);
    expect([promoted.status, promoted.body.data?.merged]).toEqual([200, true]);
    const released = sha("refs/heads/main");
    expect(git(["rev-parse", `${released}^{tree}`])).toBe(git(["rev-parse", `${head}^{tree}`]));
    expect(git(["rev-parse", `${released}^`]).trim()).toBe(main);
    expect(githubWrites.filter((write) => write.startsWith("PUT"))).toEqual(["PUT /pulls/1/merge"]);

    // --- Traceability, audit and costs, as the API shows them. ---
    const final = await review();
    expect(final).toMatchObject({
      task: { status: "DONE", objective: "Make sum add its two arguments" }, commitSha: head,
      pullRequest: { number: 1, url: `https://github.com/${repoName}/pull/1` },
      report: { verdict: "PASS", commitSha: head },
      decisions: [{ decision: "APPROVED", commitSha: head, actorName: "operator" }],
      promotion: { status: "PROMOTED_TO_MAIN", source_commit: head, promoted_commit: released }
    });
    const trace = await ok("auditor", "GET", `/projects/${project}/requirement-trace`);
    expect(trace.requirements).toMatchObject([{ id: requirement, key: "REQ-SUM", links: {
      task: { nodeIds: [taskId] }, code: { status: "PRESENT", nodeIds: [`code:${taskId}:${head}`] },
      evidence: { status: "VERIFIED" } } }]);

    const audit = async (query: string) => (await ok("auditor", "GET", `/audit?${query}&limit=100`)).events as
      Array<{ action: string; actorType: string; actor: string; result: string }>;
    const events = await audit(`taskId=${taskId}`);
    const done = events.filter((event) => event.result === "SUCCESS").map((event) => event.action);
    for (const action of ["ORDER_START_CONFIRMED", "developer_run.queued", "developer_run.finished", "GITHUB_CREATE_BRANCH", "GITHUB_COMMIT_FILES",
      "GITHUB_CREATE_PR", "verification.finished", "GITHUB_INTEGRATE_STAGING", "SEND_TO_STAGING", "REVIEW_TASK", "GITHUB_MERGE_PR"]) {
      expect(done).toContain(action);
    }
    expect(events.find((event) => event.action === "REVIEW_TASK" && event.result === "SUCCESS")!.actor).toBe(people.operator.id);
    expect((await call("foreign", "GET", `/audit?taskId=${taskId}`)).status).toBe(404);

    // Every model call was paid through the gateway and shows up in the project's costs.
    expect(modelCalls).toEqual(["intent", "contract", "developer", "verifier"]);
    const costs = await ok("operator", "GET", `/costs?projectId=${project}&groupBy=task`);
    expect(costs.totals).toMatchObject([{ currency: "CHF", events: 4 }]);
    expect(Number(costs.totals[0].amount)).toBeCloseTo(4 * 0.007, 6);
    expect(costs.items.map((item: { key: string }) => item.key)).toContain(taskId);
    const report = await ok("operator", "GET", `/projects/${project}/report`);
    expect(report).toMatchObject({ tasks: expect.arrayContaining([{ status: "DONE", count: 1 }]),
      verifications: { signedTasks: 1, runs: [{ status: "SUCCEEDED", verdict: "PASSED", count: 1 }] } });
  }, 60_000);
});
