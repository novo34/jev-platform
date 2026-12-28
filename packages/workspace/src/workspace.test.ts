import { afterEach, describe, expect, it, vi } from "vitest";
import { assertTaskBranch } from "@jev/control";
import {
  COMMAND_ALLOWLIST, DEFAULT_GIT_IMAGE, DEFAULT_IMAGE, FakeDockerCli, SpawnDockerCli, WorkspaceError, WorkspaceExecutor, isTaskBranch, sanitizeOutput,
  type WorkspaceSpec
} from "./index.js";

const TOKEN = "ghs_FAKETOKEN1234567890abcdefghij";
const spec = (over: Partial<WorkspaceSpec> = {}): WorkspaceSpec => ({
  taskId: "task-1", repoFullName: "acme/app", branch: "feat/thing", token: TOKEN, ...over
});

/** Fake whose inspect reports one network until `network disconnect` runs. */
function fakeDocker(opts: { disconnectExit?: number; stillAttached?: boolean } = {}) {
  const fake = new FakeDockerCli();
  let attached = true;
  fake.when(["inspect"], () => ({ stdout: attached ? '{"bridge":{}}' : "{}" }));
  fake.when(["network", "disconnect"], () => {
    if (opts.disconnectExit) return { exitCode: opts.disconnectExit, stderr: "boom" };
    if (!opts.stillAttached) attached = false;
    return {};
  });
  return fake;
}
const executor = (fake: FakeDockerCli, extra: Partial<ConstructorParameters<typeof WorkspaceExecutor>[0]> = {}) =>
  new WorkspaceExecutor({ docker: fake, idGenerator: () => "abc123", ...extra });
const argvAll = (fake: FakeDockerCli) => fake.calls.map((c) => c.args);

describe("pinned images", () => {
  it("pins both images by digest", () => {
    expect(DEFAULT_IMAGE).toMatch(/^node:22-alpine@sha256:[0-9a-f]{64}$/);
    expect(DEFAULT_GIT_IMAGE).toMatch(/^alpine\/git:v2\.47\.2@sha256:[0-9a-f]{64}$/);
  });
});

describe("create", () => {
  it("builds hardened argv with limits, labels and no docker.sock", async () => {
    const fake = fakeDocker();
    await executor(fake).create(spec());
    const create = fake.callsMatching(["create"])[0]!.args;
    const joined = create.join(" ");
    for (const flag of [
      "--user 1000:1000", "--cap-drop ALL", "--security-opt no-new-privileges", "--read-only",
      "--tmpfs /tmp:rw,noexec,nosuid,size=256m", "--cpus 1", "--memory 2g", "--memory-swap 2g", "--pids-limit 256",
      "--label jev.workspace=abc123", "--label jev.task=task-1", "-v jev-ws-abc123:/workspace", `${DEFAULT_IMAGE} sleep infinity`
    ]) expect(joined).toContain(flag);
    expect(fake.callsMatching(["volume", "create"])[0]!.args).toContain("jev.workspace=abc123");
    expect(fake.callsMatching(["start"])).toHaveLength(1);
    expect(JSON.stringify(argvAll(fake))).not.toContain("docker.sock");
    expect(joined).not.toContain("jev-base-");
    // only named volumes are mounted, no host path; the task container never gets the base volume
    for (const args of argvAll(fake)) {
      args.forEach((a, i) => { if (args[i - 1] === "-v") expect(a).toMatch(/^(jev-ws-abc123:\/workspace|jev-base-abc123:\/base)$/); });
    }
  });

  it("sends the token only through stdin and never to argv or logs", async () => {
    const fake = fakeDocker();
    const logs: string[] = [];
    const ws = await executor(fake, { logger: (e) => logs.push(JSON.stringify(e)) }).create(spec());
    await ws.install();
    expect(JSON.stringify(argvAll(fake))).not.toContain(TOKEN);
    expect(logs.join("\n")).not.toContain(TOKEN);
    const clone = fake.callsMatching(["run"])[0]!;
    expect(clone.stdin).toBe(`${TOKEN}\n`);
    expect(clone.args).toContain("--depth");
    expect(clone.args).toContain("feat/thing");
    expect(clone.args.some((a) => a.includes("@") && a.includes("github.com"))).toBe(false);
    expect(clone.args).toContain("https://github.com/acme/app.git");
    expect(clone.args.join(" ")).not.toMatch(/-e [A-Z_]*TOKEN/);
  });

  // PLT-032: the worker's own secrets (production) must not reach a development workspace.
  it("hands containers only fixed variables, never the worker's environment", async () => {
    vi.stubEnv("JEV_SECRET_ENCRYPTION_KEY", "sentinel-master-key");
    vi.stubEnv("DATABASE_URL", "sentinel-database-url");
    const fake = fakeDocker();
    const ws = await executor(fake).create(spec({ baseBranch: "main" }));
    await ws.install();
    await ws.run("npm test");
    await ws.run("git status");

    const passed = fake.calls.flatMap(({ args }) => args.filter((_, i) => args[i - 1] === "-e" && args[i - 2] !== "--entrypoint" && args[0] !== "exec"))
      .filter((value) => /^[A-Za-z_]+(=|$)/.test(value));
    // NAME=value only: a bare NAME would copy the host value into the container.
    expect(passed.length).toBeGreaterThan(0);
    for (const value of passed) expect(value).toMatch(/^(HOME|npm_config_cache|CI|JEV_BASE_BRANCH)=/);
    const flags = fake.calls.flatMap(({ args }) => args);
    expect(flags.filter((a) => a === "--env" || a.startsWith("--env"))).toEqual([]);
    expect(JSON.stringify(fake.calls)).not.toContain("sentinel-");
  });

  it("redacts the token from errors", async () => {
    const fake = fakeDocker();
    fake.when(["run"], { exitCode: 128, stderr: `fatal: https://x-access-token:${TOKEN}@github.com failed ${TOKEN}` });
    const error = await executor(fake).create(spec()).catch((e) => e as WorkspaceError);
    expect(error).toBeInstanceOf(WorkspaceError);
    expect((error as WorkspaceError).code).toBe("clone_failed");
    expect((error as WorkspaceError).message).not.toContain(TOKEN);
    // failed create cleans up
    expect(fake.callsMatching(["volume", "rm"])).toHaveLength(1);
  });

  it.each(["main", "master", "refs/heads/main", "develop", "feat/../x", "feat/x.lock", "feat//x", "-x", "feat/", "feat/x@{1}", "chore/.hidden"])(
    "rejects branch %s before touching docker", async (branch) => {
      const fake = fakeDocker();
      await expect(executor(fake).create(spec({ branch }))).rejects.toMatchObject({ code: "invalid_branch" });
      expect(fake.calls).toHaveLength(0);
    });

  it("rejects invalid taskId, repo and token", async () => {
    const fake = fakeDocker();
    for (const bad of [{ taskId: "a b" }, { taskId: "" }, { repoFullName: "acme" }, { repoFullName: "a/b/c" }, { repoFullName: "acme/.." }, { token: "" }, { token: "a\nb" }]) {
      await expect(executor(fake).create(spec(bad))).rejects.toMatchObject({ code: "invalid_spec" });
    }
    expect(fake.calls).toHaveLength(0);
  });

  it.each(["-x", "--upload-pack=x", "main;id", "main$(id)", "main id"])(
    "rejects base branch %s before touching docker", async (baseBranch) => {
      const fake = fakeDocker();
      await expect(executor(fake).create(spec({ baseBranch }))).rejects.toMatchObject({ code: "invalid_spec" });
      expect(fake.calls).toHaveLength(0);
    });

  it("keeps assertTaskBranch of @jev/control and isTaskBranch in agreement", () => {
    const samples = ["main", "master", "feat/ok", "fix/a.b-c", "chore/x/y", "feat/a..b", "feat//a", "feat/a/", "feat/a.lock", "feat/.a", "feat/a.", "feat/a@{b}", "x/y", "", "feat/" + "a".repeat(200), "refs/heads/main", "feat/ñ", "feat/a b"];
    for (const s of samples) {
      let controlOk = true;
      try { assertTaskBranch(s); } catch { controlOk = false; }
      expect(isTaskBranch(s), s).toBe(controlOk);
    }
  });

  it("does not mount host paths unless test-only option is given", async () => {
    const fake = fakeDocker();
    await executor(fake, { unsafeLocalCloneSourceForTests: { hostDir: "/tmp/src" } }).create(spec());
    const clone = fake.callsMatching(["run"])[0]!.args;
    expect(clone).toContain("/tmp/src:/src:ro");
    expect(fake.callsMatching(["create"])[0]!.args.join(" ")).not.toContain("/tmp/src");
  });

  it("allows safe.directory only for the test-only local clone, not the HTTPS clone", async () => {
    const local = fakeDocker();
    await executor(local, { unsafeLocalCloneSourceForTests: { hostDir: "/tmp/src" } }).create(spec());
    const localArgs = local.callsMatching(["run"])[0]!.args;
    expect(localArgs).toContain("file:///src");
    expect(localArgs.join("\n")).toContain("safe.directory");
    const https = fakeDocker();
    await executor(https).create(spec());
    expect(https.callsMatching(["run"])[0]!.args.join("\n")).not.toContain("safe.directory");
  });
});

describe("install and run", () => {
  it("runs npm ci, disconnects every network, verifies, then allows run", async () => {
    const fake = fakeDocker();
    const ws = await executor(fake).create(spec());
    const record = await ws.install();
    expect(record).toMatchObject({ command: "npm ci", exitCode: 0, timedOut: false });
    const execCall = fake.callsMatching(["exec"])[0]!.args;
    expect(execCall).toEqual(["exec", "--user", "1000:1000", "-w", "/workspace", "jev-ws-abc123", "npm", "ci"]);
    expect(fake.callsMatching(["network", "disconnect"])[0]!.args).toEqual(["network", "disconnect", "--force", "bridge", "jev-ws-abc123"]);
    await ws.run("npm test");
    expect(fake.callsMatching(["exec"])[1]!.args.slice(-2)).toEqual(["npm", "test"]);
  });

  it("installs a pnpm repository with the pinned pnpm, and only through install()", async () => {
    const fake = fakeDocker();
    fake.when(["run"], { stdout: `${"a".repeat(40)}\npnpm\n` });
    const ws = await executor(fake).create(spec());
    expect(await ws.install()).toMatchObject({ command: "pnpm install --frozen-lockfile", exitCode: 0 });
    expect(fake.callsMatching(["exec"])[0]!.args.slice(6)).toEqual([
      "npx", "--yes", "--cache", ".git/jev/npm", "pnpm@12.2.1", "--config.pm-on-fail=ignore",
      "install", "--frozen-lockfile", "--store-dir", ".git/jev/store"]);
    expect(fake.callsMatching(["network", "disconnect"])).toHaveLength(1);
    await expect(ws.run("pnpm install --frozen-lockfile")).rejects.toMatchObject({ code: "command_not_allowed" });
  });

  it("destroys and errors when the network cannot be disconnected; run never executes", async () => {
    for (const opts of [{ disconnectExit: 1 }, { stillAttached: true }]) {
      const fake = fakeDocker(opts);
      const ws = await executor(fake).create(spec());
      await expect(ws.install()).rejects.toMatchObject({ code: "network_disconnect_failed" });
      expect(fake.callsMatching(["rm", "-f"])).toHaveLength(1);
      const before = fake.callsMatching(["exec"]).length;
      await expect(ws.run("npm test")).rejects.toBeInstanceOf(WorkspaceError);
      expect(fake.callsMatching(["exec"]).length).toBe(before);
    }
  });

  it("refuses run() before install()", async () => {
    const fake = fakeDocker();
    const ws = await executor(fake).create(spec());
    await expect(ws.run("npm test")).rejects.toMatchObject({ code: "install_required" });
    await expect(ws.run("npm ci")).rejects.toMatchObject({ code: "use_install" });
  });

  it.each(["npm install", "npm test -- --x", "rm -rf /", "npm test; id", "", "NPM TEST", "git push", "sh", "constructor", "__proto__"])(
    "rejects %j as command_not_allowed", async (command) => {
      const fake = fakeDocker();
      const ws = await executor(fake).create(spec());
      await ws.install();
      const before = fake.calls.length;
      await expect(ws.run(command)).rejects.toMatchObject({ code: "command_not_allowed" });
      await expect(ws.run(undefined as unknown as string)).rejects.toMatchObject({ code: "command_not_allowed" });
      expect(fake.calls.length).toBe(before);
    });

  it("allowlist is exactly the seven documented commands", () => {
    expect([...COMMAND_ALLOWLIST.keys()]).toEqual(["npm ci", "npm test", "npm run build", "npm run lint", "git status", "git diff", "git log"]);
  });

  it.each([
    ["git status", ["status"]], ["git diff", ["diff"]], ["git log", ["log"]]
  ])("runs %s in an offline read-only git helper, not in the task container", async (command, sub) => {
    const fake = fakeDocker();
    fake.when(["run", "--rm", "--name", "jev-git-abc123"], { stdout: `ok ${TOKEN}` });
    const ws = await executor(fake).create(spec());
    await ws.install();
    const record = await ws.run(command);
    expect(record).toMatchObject({ command, exitCode: 0 });
    expect(record.output).not.toContain(TOKEN);
    const call = fake.callsMatching(["run", "--rm", "--name", "jev-git-abc123"])[0]!;
    expect(call.args).toEqual([
      "run", "--rm", "--name", "jev-git-abc123", "--label", "jev.workspace=abc123", "--label", "jev.task=task-1",
      "--network", "none", "--user", "1000:1000", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=256m",
      "--cpus", "1", "--memory", "2g", "--memory-swap", "2g", "--pids-limit", "256",
      "-e", "HOME=/tmp", "-v", "jev-ws-abc123:/workspace:ro", "-w", "/workspace",
      "--entrypoint", "git", DEFAULT_GIT_IMAGE,
      "--no-pager", "-c", "safe.directory=/workspace", ...sub
    ]);
    expect(call.timeoutMs).toBe(15 * 60_000);
    expect(call.stdin).toBeUndefined();
    // never an exec into the task container for git
    expect(fake.callsMatching(["exec"]).some((c) => c.args.includes("git"))).toBe(false);
  });

  it("records sanitized, truncated output", async () => {
    const fake = fakeDocker();
    const big = "x".repeat(40_000);
    fake.when(["exec"], { stdout: `${big}\nTOKEN ${TOKEN}\nAuthorization: Bearer abcdefghijk\n`, exitCode: 3 });
    const ws = await executor(fake).create(spec());
    const record = await ws.install();
    expect(record.exitCode).toBe(3);
    expect(record.output.length).toBeLessThanOrEqual(16 * 1024);
    expect(record.output).not.toContain(TOKEN);
    expect(record.output).not.toContain("abcdefghijk");
    expect(ws.records).toHaveLength(1);
  });

  it("applies the per-command timeout, kills the container on timeout", async () => {
    const fake = fakeDocker();
    const ws = await executor(fake, { limits: { commandTimeoutMs: 5000 } }).create(spec());
    await ws.install();
    fake.when(["exec"], { timedOut: true, exitCode: 137 });
    const record = await ws.run("npm test");
    expect(fake.callsMatching(["exec"]).at(-1)!.timeoutMs).toBe(5000);
    expect(record.timedOut).toBe(true);
    expect(fake.callsMatching(["rm", "-f"])).toHaveLength(1);
    await expect(ws.run("npm test")).rejects.toMatchObject({ code: "workspace_destroyed" });
  });

  it("honours the total task deadline", async () => {
    const fake = fakeDocker();
    let now = 1_000_000;
    const ws = await executor(fake, { now: () => now, limits: { commandTimeoutMs: 600_000, taskTimeoutMs: 700_000 } }).create(spec());
    await ws.install();
    now += 500_000;
    await ws.run("npm test");
    expect(fake.callsMatching(["exec"]).at(-1)!.timeoutMs).toBe(200_000);
    now += 250_000;
    const before = fake.callsMatching(["exec"]).length;
    await expect(ws.run("npm test")).rejects.toMatchObject({ code: "task_deadline_exceeded" });
    expect(fake.callsMatching(["exec"]).length).toBe(before);
    expect(fake.callsMatching(["rm", "-f"])).toHaveLength(1);
  });

  it("aborts, destroys and throws when the signal fires", async () => {
    const fake = fakeDocker();
    const controller = new AbortController();
    const ws = await executor(fake).create(spec({ signal: controller.signal }));
    await ws.install();
    controller.abort();
    await expect(ws.run("npm test")).rejects.toMatchObject({ code: "aborted" });
    expect(fake.callsMatching(["exec"])).toHaveLength(1);
  });
});

describe("withWorkspace and destroy", () => {
  it("destroys on success, error and abort", async () => {
    const ok = fakeDocker();
    await expect(executor(ok).withWorkspace(spec(), async () => 42)).resolves.toBe(42);
    expect(ok.callsMatching(["volume", "rm"])).toHaveLength(1);

    const failing = fakeDocker();
    await expect(executor(failing).withWorkspace(spec(), async () => { throw new Error("fn failed"); })).rejects.toThrow("fn failed");
    expect(failing.callsMatching(["rm", "-f"])).toHaveLength(1);
    expect(failing.callsMatching(["volume", "rm"])).toHaveLength(1);

    const aborted = fakeDocker();
    const controller = new AbortController();
    await expect(executor(aborted).withWorkspace(spec({ signal: controller.signal }), async (ws) => {
      await ws.install();
      controller.abort();
      await ws.run("npm test");
    })).rejects.toMatchObject({ code: "aborted" });
    expect(aborted.callsMatching(["volume", "rm"])).toHaveLength(1);
  });

  it("destroy is idempotent and does not throw", async () => {
    const fake = fakeDocker();
    const ws = await executor(fake).create(spec());
    expect(await ws.destroy()).toBe(true);
    expect(await ws.destroy()).toBe(true);
    expect(fake.callsMatching(["volume", "rm"])).toHaveLength(1);
    expect(fake.callsMatching(["rm", "-f"])[0]!.args).toEqual(["rm", "-f", "jev-clone-abc123", "jev-git-abc123", "jev-edit-abc123", "jev-ws-abc123"]);
  });

  it("destroy swallows docker errors and reports false, retrying later", async () => {
    const fake = fakeDocker();
    const ws = await executor(fake).create(spec());
    fake.when(["rm"], { exitCode: 1, stderr: "daemon error" }, { once: true });
    expect(await ws.destroy()).toBe(false);
    expect(await ws.destroy()).toBe(true);
  });
});

describe("sweepOrphans", () => {
  it("removes labelled containers then volumes", async () => {
    const fake = new FakeDockerCli();
    fake.when(["ps"], { stdout: "c1\nc2\n" });
    fake.when(["volume", "ls"], { stdout: "jev-ws-a\n" });
    const result = await executor(fake).sweepOrphans();
    expect(result).toEqual({ containers: ["c1", "c2"], volumes: ["jev-ws-a"], networks: [] });
    expect(fake.calls[0]!.args).toContain("label=jev.workspace");
    expect(fake.callsMatching(["rm", "-f"])[0]!.args).toEqual(["rm", "-f", "c1", "c2"]);
    expect(fake.callsMatching(["volume", "rm"])[0]!.args).toEqual(["volume", "rm", "-f", "jev-ws-a"]);
  });

  it("ignores unsafe names and skips removal when nothing is found", async () => {
    const fake = new FakeDockerCli();
    fake.when(["ps"], { stdout: "--all\n" });
    const result = await executor(fake).sweepOrphans();
    expect(result).toEqual({ containers: [], volumes: [], networks: [] });
    expect(fake.callsMatching(["rm"])).toHaveLength(0);
  });
});

describe("sanitizeOutput", () => {
  it("removes the token and credential patterns", () => {
    const text = [
      `token ${TOKEN}`, "ghp_abcdefghijklmnopqrstuvwxyz0123", "github_pat_11ABCDEFG0abcdefghijklmn",
      "https://x-access-token:s3cret@github.com/a/b", "Authorization: Basic eC1hY2Nlc3M6dG9rZW4=",
      "authorization=Bearer qwertyuiop", `b64 ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`
    ].join("\n");
    const out = sanitizeOutput(text, [TOKEN]);
    for (const leak of [TOKEN, "ghp_abcdef", "github_pat_11", "s3cret", "eC1hY2Nlc3M6", "qwertyuiop"]) expect(out).not.toContain(leak);
    expect(out).toContain("x-access-token:[REDACTED]@github.com");
  });

  it("keeps harmless text", () => {
    expect(sanitizeOutput("npm test ok\n3 passed")).toBe("npm test ok\n3 passed");
  });
});

describe("task deadline owned by the executor", () => {
  afterEach(() => { vi.useRealTimers(); });
  const limits = { commandTimeoutMs: 600_000, taskTimeoutMs: 10_000 };

  it("destroys an idle workspace when the deadline passes and later operations fail with task_deadline_exceeded", async () => {
    vi.useFakeTimers();
    const fake = fakeDocker();
    const ws = await executor(fake, { limits }).create(spec());
    expect(fake.callsMatching(["volume", "rm"])).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(fake.callsMatching(["rm", "-f"])).toHaveLength(1);
    expect(fake.callsMatching(["volume", "rm"])).toHaveLength(1);
    await expect(ws.install()).rejects.toMatchObject({ code: "task_deadline_exceeded" });
    await expect(ws.run("npm test")).rejects.toMatchObject({ code: "task_deadline_exceeded" });
  });

  it("cancels the timer on destroy()", async () => {
    vi.useFakeTimers();
    const fake = fakeDocker();
    const ws = await executor(fake, { limits }).create(spec());
    expect(vi.getTimerCount()).toBe(1);
    await ws.destroy();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fake.callsMatching(["volume", "rm"])).toHaveLength(1);
  });

  it("caps every docker call during create() by the time left", async () => {
    vi.useFakeTimers();
    const fake = fakeDocker();
    await executor(fake, { limits: { commandTimeoutMs: 600_000, taskTimeoutMs: 5_000 } }).create(spec());
    const timeouts = fake.calls.filter((c) => c.args[0] !== "rm" && c.args[0] !== "volume" || c.args[1] === "create").map((c) => c.timeoutMs);
    expect(timeouts.length).toBeGreaterThan(3);
    for (const t of timeouts) expect(t).toBeLessThanOrEqual(5_000);
  });

  it("fails create() with task_deadline_exceeded and cleans up when the deadline passes during the clone", async () => {
    vi.useFakeTimers();
    const fake = fakeDocker();
    fake.when(["run"], async () => { await vi.advanceTimersByTimeAsync(11_000); return {}; });
    await expect(executor(fake, { limits }).create(spec())).rejects.toMatchObject({ code: "task_deadline_exceeded" });
    expect(fake.callsMatching(["create"])).toHaveLength(0);
    expect(fake.callsMatching(["volume", "rm"]).length).toBeGreaterThanOrEqual(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("repeats the full sweep after the pending one when create() was still running at the deadline", async () => {
    vi.useFakeTimers();
    const fake = fakeDocker();
    let releaseCreate!: () => void;
    let releaseRm!: () => void;
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    const rmGate = new Promise<void>((resolve) => { releaseRm = resolve; });
    let rmCalls = 0;
    // The deadline timer fires while `docker create` is still pending; its sweep is slow to finish.
    fake.when(["create"], async () => { await createGate; return {}; });
    fake.when(["rm", "-f"], async () => { if (rmCalls++ === 0) await rmGate; return {}; });
    const created = executor(fake, { limits }).create(spec());
    const outcome = created.then(() => undefined, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(fake.callsMatching(["rm", "-f"])).toHaveLength(1);
    releaseCreate(); // the container now exists; create() catches the abort and calls destroy(true)
    await vi.advanceTimersByTimeAsync(0);
    releaseRm();
    expect(await outcome).toMatchObject({ code: "task_deadline_exceeded" });
    const createIndex = fake.calls.findIndex((c) => c.args[0] === "create");
    const after = fake.calls.slice(createIndex + 1);
    expect(after.filter((c) => c.args[0] === "rm" && c.args[1] === "-f")).toHaveLength(2);
    expect(fake.callsMatching(["rm", "-f"])).toHaveLength(2);
    expect(fake.callsMatching(["volume", "rm"])).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("withWorkspace cleanup", () => {
  const failingRm = () => {
    const fake = fakeDocker();
    fake.when(["volume", "rm"], { exitCode: 1, stderr: `volume busy ${TOKEN}` });
    return fake;
  };

  it("throws cleanup_failed when destroy fails after a successful fn", async () => {
    const fake = failingRm();
    const logs: string[] = [];
    const error = await executor(fake, { logger: (e) => logs.push(`${e.level}:${e.message}`) })
      .withWorkspace(spec(), async () => "ok").catch((e) => e as WorkspaceError);
    expect(error).toBeInstanceOf(WorkspaceError);
    expect((error as WorkspaceError).code).toBe("cleanup_failed");
    expect(logs.some((l) => l.startsWith("warn:"))).toBe(true);
    expect(logs.join("\n")).not.toContain(TOKEN);
  });

  it("keeps the original error and attaches the cleanup error when both fail", async () => {
    const fake = failingRm();
    const original = new Error("boom");
    const error = await executor(fake).withWorkspace(spec(), async () => { throw original; }).catch((e) => e);
    expect(error).toBe(original);
    expect(error.cleanupError).toMatchObject({ code: "cleanup_failed" });
  });

  it("returns the result when cleanup succeeds", async () => {
    await expect(executor(fakeDocker()).withWorkspace(spec(), async () => 7)).resolves.toBe(7);
  });

  it("default logger warns on failed cleanup, sanitized", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await executor(failingRm()).withWorkspace(spec(), async () => 1).catch(() => undefined);
      expect(warn).toHaveBeenCalled();
      expect(warn.mock.calls.flat().join("\n")).not.toContain(TOKEN);
    } finally { warn.mockRestore(); }
  });
});

describe("credential redaction", () => {
  it("drops the line cut in two by the output limit, so half a credential cannot survive", async () => {
    const script = 'process.stdout.write("x".repeat(50) + " token abcdefghij\\nlast line\\n")';
    const result = await new SpawnDockerCli({ binary: process.execPath, maxOutputChars: 20 })
      .run(["-e", script], { timeoutMs: 10_000 });
    expect(result.stdout).toBe("last line\n");
  });

  it("covers a private key whose BEGIN line was cut away, and keeps the URL shape", () => {
    const end = `-----END ${"PRIVATE"} KEY-----`;
    expect(sanitizeOutput(`MIIEpQIBAAKCAQEA\n${end}\nafter`)).toBe("[REDACTED]\nafter");
    expect(sanitizeOutput("https://x-access-token:abc@github.com/a postgres://u:p4ss@db/x"))
      .toBe("https://x-access-token:[REDACTED]@github.com/a postgres://[REDACTED]@db/x");
  });
});
