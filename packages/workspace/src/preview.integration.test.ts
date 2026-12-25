import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_GIT_IMAGE, DEFAULT_IMAGE, DEFAULT_POSTGRES_IMAGE, SpawnDockerCli, WorkspaceExecutor,
  type PreviewOptions, type PreviewSpec, type WorkspaceSpec
} from "./index.js";

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const orphans = () => ({
  containers: docker("ps", "-a", "--filter", "label=jev.workspace", "--format", "{{.ID}}"),
  volumes: docker("volume", "ls", "-q", "--filter", "label=jev.workspace"),
  networks: docker("network", "ls", "-q", "--filter", "label=jev.workspace")
});
const NONE = { containers: "", volumes: "", networks: "" };
// BROWSER needs an operator image; without it the other evidence is still tested.
const browserImage = process.env.JEV_VERIFIER_BROWSER_IMAGE;
const LISTENER = "jev-it-host-listener";
const REVISION = "d".repeat(40);

const demo: PreviewSpec = {
  startCommand: "npm start", migrationCommand: "node egress.js && node src/migrate.js", seedCommand: "node src/seed.js",
  appPort: 3000, healthPath: "/health", e2eRoutes: [{ path: "/", status: 200, bodyIncludes: "JEV staging demo" }],
  expectedTables: ["greetings"]
};

// Opt-in like docker.integration.test.ts. `npm ci` downloads the fixture's only dependency (pg).
describe.skipIf(process.env.JEV_DOCKER_TESTS !== "1")("preview (real daemon)", () => {
  const sources: string[] = [];
  const spec: WorkspaceSpec = { taskId: "it-preview", repoFullName: "local/repo", branch: "feat/it", token: "ghs_notused0000000000" };
  let volumesBefore: string;

  /** A repository with the fixture, optionally changed as a pull request would. */
  function repository(change?: (dir: string) => void): string {
    const dir = mkdtempSync(join(tmpdir(), "jev-preview-src-"));
    sources.push(dir);
    cpSync(fileURLToPath(new URL("../test-fixtures/preview-app", import.meta.url)), dir,
      { recursive: true, filter: (from) => !from.includes("node_modules") });
    change?.(dir);
    chmodSync(dir, 0o755);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    git("init", "-q", "-b", "feat/it");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
    return dir;
  }
  const executorFor = (hostDir: string) => new WorkspaceExecutor({ docker: new SpawnDockerCli(), unsafeLocalCloneSourceForTests: { hostDir } });
  const preview = (hostDir: string, app: PreviewSpec, options: Partial<PreviewOptions> = {}, signal?: AbortSignal) =>
    executorFor(hostDir).withWorkspace({ ...spec, signal }, async (ws) => {
      expect((await ws.install()).exitCode).toBe(0);
      expect((await ws.run("npm test")).exitCode).toBe(0);
      return ws.preview(app, { revision: REVISION, browserImage, readyTimeoutMs: 30_000, ...options });
    });
  const results = (checks: { type: string; ok: boolean }[]) => Object.fromEntries(checks.map((check) => [check.type, check.ok]));
  const withBrowser = (ok: boolean): Record<string, boolean> => (browserImage ? { BROWSER: ok } : {});

  let healthy: string;
  beforeAll(() => {
    for (const image of [DEFAULT_IMAGE, DEFAULT_GIT_IMAGE, DEFAULT_POSTGRES_IMAGE]) docker("pull", image);
    healthy = repository();
    // Something listening on the Docker host: the application must not be able to reach it.
    docker("run", "-d", "--rm", "--name", LISTENER, "--network", "host", DEFAULT_IMAGE, "node", "-e",
      "require('net').createServer((s) => s.end()).listen(39999, '0.0.0.0')");
    volumesBefore = docker("volume", "ls", "-q");
  }, 600_000);

  afterAll(async () => {
    try { docker("rm", "-f", LISTENER); } catch { /* not started */ }
    await executorFor(healthy).sweepOrphans();
    for (const dir of sources) rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  it("produces the evidence of a working head, with no way out, and leaves nothing behind", async () => {
    const seen = await preview(healthy, demo);
    expect([seen.log, results(seen.checks)]).toEqual([undefined, { DATABASE: true, API: true, E2E: true, ...withBrowser(true) }]);
    expect(seen.checks.find((check) => check.type === "API")!.detail).toContain("revision ok");
    expect(orphans()).toEqual(NONE);
    // The database lived in memory: no anonymous volume either.
    expect(docker("volume", "ls", "-q")).toBe(volumesBefore);
  }, 600_000);

  it("fails a head that breaks the home page although its tests pass", async () => {
    const broken = repository((dir) => {
      const app = join(dir, "src", "app.js");
      writeFileSync(app, readFileSync(app, "utf8").replaceAll("JEV staging demo", "Oops"));
    });
    const seen = await preview(broken, demo);
    expect(results(seen.checks)).toEqual({ DATABASE: true, API: true, E2E: false, ...withBrowser(false) });
    expect(orphans()).toEqual(NONE);
  }, 600_000);

  it.skipIf(!browserImage)("fails a page that throws in the browser although the server answers right", async () => {
    const throwing = repository((dir) => {
      const app = join(dir, "src", "app.js");
      writeFileSync(app, readFileSync(app, "utf8").replace("</body>", "<script>missing()</script></body>"));
    });
    const seen = await preview(throwing, demo);
    expect(results(seen.checks)).toMatchObject({ E2E: true, BROWSER: false });
    expect(seen.checks.find((check) => check.type === "BROWSER")!.detail).toContain("1 page errors");
  }, 600_000);

  it.skipIf(!browserImage)("judges the page itself, not a broken frame inside it", async () => {
    const framed = repository((dir) => {
      const app = join(dir, "src", "app.js");
      writeFileSync(app, readFileSync(app, "utf8").replace("</body>", '<iframe src="/missing"></iframe></body>'));
    });
    const seen = await preview(framed, demo);
    expect(results(seen.checks)).toMatchObject({ E2E: true, BROWSER: true });
  }, 600_000);

  it.skipIf(!browserImage)("waits for a text the page renders late", async () => {
    const late = repository((dir) => {
      const app = join(dir, "src", "app.js");
      // The server answers with the text hidden in a script: only the rendered page shows it.
      writeFileSync(app, readFileSync(app, "utf8").replace("<h1>JEV staging demo</h1>",
        '<h1 id="late"></h1><script>setTimeout(() => { document.getElementById("late").textContent = "JEV staging demo"; }, 3000)</script>'));
    });
    const seen = await preview(late, demo);
    expect(results(seen.checks)).toMatchObject({ E2E: true, BROWSER: true });
  }, 600_000);

  it("fails, and does not crash, on a failing migration and on an application that never answers", async () => {
    const migration = await preview(healthy, { ...demo, migrationCommand: "exit 3" });
    expect(migration.checks).toEqual([{ type: "DATABASE", ok: false, detail: "migrate failed: exit 3" }]);
    const silent = await preview(healthy, { ...demo, migrationCommand: "node src/migrate.js", startCommand: "echo boom; exit 1" },
      { readyTimeoutMs: 3000, browserImage: undefined });
    expect(results(silent.checks)).toEqual({ DATABASE: true, API: false, E2E: false });
    expect(silent.log).toContain("boom");
    expect(orphans()).toEqual(NONE);
  }, 600_000);

  it("treats an image that cannot be had as infrastructure, and cleans up after an abort", async () => {
    await expect(preview(healthy, demo, { browserImage: `localhost:1/none@sha256:${"0".repeat(64)}` }))
      .rejects.toMatchObject({ code: "docker_failed" });
    expect(orphans()).toEqual(NONE);

    const abort = new AbortController();
    const running = preview(healthy, { ...demo, startCommand: "sleep 600" }, { readyTimeoutMs: 600_000 }, abort.signal);
    const failed = expect(running).rejects.toMatchObject({ code: "aborted" });
    // Abort once the probe is waiting for the application.
    for (let i = 0; i < 600 && !docker("ps", "--filter", "name=jev-probe-", "--format", "{{.ID}}"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    abort.abort();
    await failed;
    expect(orphans()).toEqual(NONE);
  }, 600_000);

  it("sweeps the network and containers a lost worker leaves", async () => {
    const label = ["--label", "jev.workspace=lost"];
    docker("network", "create", "--internal", ...label, "jev-net-lost");
    docker("run", "-d", "--name", "jev-db-lost", ...label, "--network", "jev-net-lost", DEFAULT_IMAGE, "sleep", "600");
    await executorFor(healthy).sweepOrphans();
    expect(orphans()).toEqual(NONE);
  }, 120_000);
});
