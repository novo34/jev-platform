import { describe, expect, it } from "vitest";
import {
  FakeDockerCli, WorkspaceExecutor, parseBrowserImage, parsePreviewConfig, type PreviewOptions, type PreviewSpec
} from "./index.js";

const REVISION = "d".repeat(40);
const BROWSER = `registry.test/pw@sha256:${"a".repeat(64)}`;
const app: PreviewSpec = {
  startCommand: "npm start", migrationCommand: "npm run migrate", seedCommand: "npm run seed", appPort: 3000, healthPath: "/health",
  e2eRoutes: [{ path: "/", status: 200, bodyIncludes: "Home" }], expectedTables: ["greetings"]
};

/** A daemon where the preview works, with the answers of the probes and of the database to override. */
function daemon(over: { health?: object; routes?: object[]; browser?: object[]; tables?: string } = {}) {
  const fake = new FakeDockerCli();
  let network = "";
  fake.when(["network", "create"], (call) => { network = call.args.at(-1)!; return {}; });
  fake.when(["inspect"], (call) => ({ stdout: call.args.join(" ").includes("range") ? `${network} \n` : "{}" }));
  fake.when((args) => args.includes("psql") && args.at(-1)!.startsWith("SELECT"), { stdout: over.tables ?? "public.greetings\n" });
  fake.when((args) => args.some((arg) => arg.startsWith("jev-probe-")) && args[0] === "run", { stdout: JSON.stringify({
    health: over.health ?? { ok: true, status: 200, revision: "ok" }, routes: over.routes ?? [{ status: 200, found: true }] }) });
  fake.when((args) => args.some((arg) => arg.startsWith("jev-browser-")) && args[0] === "run", { stdout: JSON.stringify({
    routes: over.browser ?? [{ status: 200, loaded: true, found: true, errors: 0 }] }) });
  return fake;
}

async function run(fake: FakeDockerCli, options: Partial<PreviewOptions> = {}, signal?: AbortSignal) {
  return new WorkspaceExecutor({ docker: fake, idGenerator: () => "x1", logger: () => undefined }).withWorkspace(
    { taskId: "t", repoFullName: "o/r", branch: "feat/x", token: "ghs_notused0000000000", signal },
    async (ws) => {
      await ws.install();
      return ws.preview(app, { revision: REVISION, ...options });
    });
}
const results = (checks: { type: string; ok: boolean }[]) => Object.fromEntries(checks.map((check) => [check.type, check.ok]));
const removed = (fake: FakeDockerCli) => ({
  containers: fake.callsMatching(["rm", "-f"]).at(-1)!.args,
  networks: fake.callsMatching(["network", "rm"]).map((call) => call.args.at(-1))
});

describe("preview configuration", () => {
  const valid = { startCommand: "npm start", e2eRoutes: [{ path: "/", bodyIncludes: "Home" }] };

  it("accepts the operator's settings and fills the defaults", () => {
    expect(parsePreviewConfig(JSON.stringify({ "o/r": valid })).get("o/r")).toEqual({
      startCommand: "npm start", appPort: 3000, healthPath: "/health",
      e2eRoutes: [{ path: "/", status: 200, bodyIncludes: "Home" }], expectedTables: []
    });
  });

  it.each<[string, unknown]>([
    ["not an object", []],
    ["a bad repository name", { "../r": valid }],
    ["no start command", { "o/r": {} }],
    ["an unknown key", { "o/r": { ...valid, image: "x" } }],
    ["a privileged port", { "o/r": { ...valid, appPort: 80 } }],
    ["a URL as path", { "o/r": { ...valid, healthPath: "//evil.test/" } }],
    ["a route without text", { "o/r": { ...valid, e2eRoutes: [{ path: "/" }] } }],
    ["an informational status", { "o/r": { ...valid, e2eRoutes: [{ path: "/", bodyIncludes: "x", status: 100 }] } }],
    ["SQL as table name", { "o/r": { ...valid, expectedTables: ["a; drop table b"] } }],
    ["an empty command", { "o/r": { ...valid, seedCommand: " " } }]
  ])("refuses %s", (_name, value) => {
    expect(() => parsePreviewConfig(JSON.stringify(value))).toThrow(/invalid preview configuration/);
  });

  it("refuses text that is not JSON and a browser image without a digest", () => {
    expect(() => parsePreviewConfig("{")).toThrow(/not JSON/);
    expect(() => parseBrowserImage("mcr.microsoft.com/playwright:latest")).toThrow(/digest/);
    expect(() => parseBrowserImage(`--privileged@sha256:${"a".repeat(64)}`)).toThrow(/digest/);
    expect(parseBrowserImage(BROWSER)).toBe(BROWSER);
  });
});

describe("preview", () => {
  it("isolates the application, records each check and removes everything", async () => {
    const fake = daemon();
    const seen = await run(fake, { browserImage: BROWSER });
    expect(results(seen.checks)).toEqual({ DATABASE: true, API: true, E2E: true, BROWSER: true });
    expect(fake.callsMatching(["network", "create"])[0]!.args).toEqual(expect.arrayContaining(
      ["--internal", "com.docker.network.bridge.gateway_mode_ipv4=isolated", "jev.workspace=x1", "jev-net-x1"]));
    const containers = fake.callsMatching(["run"]).filter((call) => call.args.includes("jev-net-x1"));
    expect(containers).toHaveLength(3);
    for (const { args } of containers) {
      expect(args).toEqual(expect.arrayContaining(["--cap-drop", "ALL", "--read-only", "--memory", "--pids-limit", "jev.workspace=x1"]));
      expect(args.join(" ")).not.toMatch(/ -p |--publish|docker\.sock|--privileged|--cap-add/);
    }
    expect(removed(fake)).toEqual({
      containers: ["rm", "-f", "jev-clone-x1", "jev-git-x1", "jev-edit-x1", "jev-ws-x1", "jev-db-x1", "jev-probe-x1", "jev-browser-x1"],
      networks: ["jev-net-x1"]
    });
  });

  it("has no BROWSER check without an operator image", async () => {
    const fake = daemon();
    expect(results((await run(fake)).checks)).toEqual({ DATABASE: true, API: true, E2E: true });
    expect(fake.calls.some((call) => call.args.includes("jev-browser-x1") && call.args[0] === "run")).toBe(false);
  });

  it.each<[string, Parameters<typeof daemon>[0], Record<string, boolean>]>([
    ["a missing table", { tables: "public.other\n" }, { DATABASE: false }],
    ["another revision", { health: { ok: false, status: 200, revision: "mismatch" } }, { API: false }],
    ["a route without its text", { routes: [{ status: 200, found: false }] }, { E2E: false }],
    ["a route with another status", { routes: [{ status: 500, found: true }] }, { E2E: false }],
    ["a page error", { browser: [{ status: 200, loaded: true, found: true, errors: 1 }] }, { BROWSER: false }]
  ])("fails the check of %s", async (_name, over, failed) => {
    const seen = await run(daemon(over), { browserImage: BROWSER });
    expect(results(seen.checks)).toMatchObject(failed);
  });

  it("reports a failing migration as a failed check, with a bounded log without the password", async () => {
    const fake = daemon();
    let password = "";
    fake.when((args) => args.at(-1) === "npm run migrate", (call) => {
      password = /postgresql:\/\/app:([0-9a-f]+)@/.exec(call.args.join(" "))![1]!;
      return { exitCode: 1, stderr: `${"x".repeat(5000)}\ncannot connect with ${password}` };
    });
    const seen = await run(fake);
    expect(seen.checks).toEqual([{ type: "DATABASE", ok: false, detail: "migrate failed: exit 1" }]);
    expect(seen.log).toContain("[REDACTED]");
    expect(seen.log).not.toContain(password);
    expect(seen.log!.length).toBeLessThanOrEqual(1000);
    expect(removed(fake).networks).toEqual(["jev-net-x1"]);
  });

  it.each<[string, (args: string[]) => boolean, object]>([
    ["the database image cannot be downloaded", (args) => args[0] === "pull" || (args[0] === "image" && args[1] === "inspect"), { exitCode: 1 }],
    ["the network cannot be created", (args) => args[0] === "network" && args[1] === "create", { exitCode: 1 }],
    ["a probe container cannot start", (args) => args[0] === "run" && args.includes("jev-probe-x1"), { exitCode: 125 }],
    ["the daemon refuses the migration", (args) => args.at(-1) === "npm run migrate", { exitCode: 1, stderr: "Error response from daemon: gone" }],
    ["another network is attached", (args) => args[0] === "inspect" && args.join(" ").includes("range"), { stdout: "bridge jev-net-x1 " }]
  ])("throws, instead of failing the pull request, when %s", async (_name, match, response) => {
    const fake = daemon();
    fake.when(match, response);
    await expect(run(fake)).rejects.toMatchObject({ code: "docker_failed" });
    expect(removed(fake).containers).toContain("jev-ws-x1");
  });

  it("cleans up a cancelled preview", async () => {
    const fake = daemon();
    const abort = new AbortController();
    fake.when((args) => args.includes("jev-probe-x1") && args[0] === "run", () => { abort.abort(); return {}; });
    await expect(run(fake, {}, abort.signal)).rejects.toMatchObject({ code: "aborted" });
    expect(removed(fake)).toMatchObject({ networks: ["jev-net-x1"] });
  });
});
