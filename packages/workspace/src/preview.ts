import { randomBytes } from "node:crypto";
import { WorkspaceError, type Workspace } from "./executor.js";
import {
  CONTAINER_USER, DEFAULT_POSTGRES_IMAGE, HARDENING_FLAGS, LABEL_TASK, LABEL_WORKSPACE, TMPFS_SPEC, WORKSPACE_DIR, isRepoFullName
} from "./policy.js";
import { sanitizeOutput } from "./sanitize.js";

// PLT-015: an ephemeral preview of the installed head, to produce DATABASE, API, E2E and BROWSER evidence.
// The application is untrusted: it stays in the hardened task container, on an internal network that holds
// only its throwaway database and the probes. What to run and what to expect comes from the operator.

/** Same names as `StagingDeploymentSettings` where they mean the same. */
export interface PreviewSpec {
  startCommand: string;
  migrationCommand?: string;
  seedCommand?: string;
  appPort: number;
  healthPath: string;
  e2eRoutes: { path: string; status: number; bodyIncludes: string }[];
  /** `table` or `schema.table` that must exist after migrate and seed. Without them there is no DATABASE evidence. */
  expectedTables: string[];
}

export interface PreviewCheck { type: "DATABASE" | "API" | "E2E" | "BROWSER"; ok: boolean; detail: string }
export interface PreviewResult { checks: PreviewCheck[]; log?: string }

const PATH_RE = /^\/(?!\/)[A-Za-z0-9._~!$&'()*+,;=:@%/?-]{0,200}$/;
const TABLE_RE = /^[a-z_][a-z0-9_]{0,62}(\.[a-z_][a-z0-9_]{0,62})?$/;
const BROWSER_IMAGE_RE = /^[a-z0-9][A-Za-z0-9._/:-]*@sha256:[0-9a-f]{64}$/;

/** `{"owner/repo": {...}}` from the operator. Anything unknown or out of range throws: the runner must not start. */
export function parsePreviewConfig(json: string): Map<string, PreviewSpec> {
  const invalid = (where: string): never => { throw new Error(`invalid preview configuration: ${where}`); };
  const object = (value: unknown, where: string, keys?: string[]): Record<string, unknown> => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(where);
    if (keys && Object.keys(value as object).some((key) => !keys.includes(key))) invalid(`${where} has unknown keys`);
    return value as Record<string, unknown>;
  };
  const text = (value: unknown, where: string, pattern?: RegExp): string =>
    typeof value === "string" && value.trim() && value.length <= 500 && !value.includes("\0") && (!pattern || pattern.test(value))
      ? value : invalid(where);
  const list = (value: unknown, where: string): unknown[] => Array.isArray(value) && value.length <= 20 ? value : invalid(where);
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { invalid("not JSON"); }
  const result = new Map<string, PreviewSpec>();
  for (const [repo, value] of Object.entries(object(parsed, "root"))) {
    if (!isRepoFullName(repo)) invalid("repository name");
    const entry = object(value, repo,
      ["startCommand", "migrationCommand", "seedCommand", "appPort", "healthPath", "e2eRoutes", "expectedTables"]);
    const appPort = entry.appPort ?? 3000;
    if (!Number.isInteger(appPort) || (appPort as number) < 1024 || (appPort as number) > 65535) invalid(`${repo}.appPort`);
    result.set(repo, {
      startCommand: text(entry.startCommand, `${repo}.startCommand`),
      ...(entry.migrationCommand === undefined ? {} : { migrationCommand: text(entry.migrationCommand, `${repo}.migrationCommand`) }),
      ...(entry.seedCommand === undefined ? {} : { seedCommand: text(entry.seedCommand, `${repo}.seedCommand`) }),
      appPort: appPort as number,
      healthPath: text(entry.healthPath ?? "/health", `${repo}.healthPath`, PATH_RE),
      e2eRoutes: list(entry.e2eRoutes ?? [], `${repo}.e2eRoutes`).map((item, i) => {
        const route = object(item, `${repo}.e2eRoutes[${i}]`, ["path", "status", "bodyIncludes"]);
        const status = route.status ?? 200;
        if (!Number.isInteger(status) || (status as number) < 200 || (status as number) > 599) invalid(`${repo}.e2eRoutes[${i}].status`);
        return {
          path: text(route.path, `${repo}.e2eRoutes[${i}].path`, PATH_RE), status: status as number,
          bodyIncludes: text(route.bodyIncludes, `${repo}.e2eRoutes[${i}].bodyIncludes`)
        };
      }),
      expectedTables: list(entry.expectedTables ?? [], `${repo}.expectedTables`)
        .map((table) => text(table, `${repo}.expectedTables`, TABLE_RE))
    });
  }
  return result;
}

export function parseBrowserImage(value: string): string {
  if (!BROWSER_IMAGE_RE.test(value)) throw new Error("the browser image must be pinned by digest (name@sha256:...)");
  return value;
}

const APP_HOST = "jev-preview-app";
const DB_HOST = "jev-preview-db";
const LOG_FILE = "/tmp/jev-preview.log";

/** Trusted, in its own container. Prints only statuses and booleans, never what the application answered. */
export const PROBE_SCRIPT = `
const input = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
const get = async (path) => {
  const response = await fetch(input.base + path, { redirect: "manual", signal: AbortSignal.timeout(10000) });
  const chunks = []; let size = 0;
  for await (const chunk of response.body ?? []) { chunks.push(chunk); size += chunk.length; if (size > 1000000) break; }
  return { response, body: Buffer.concat(chunks).toString("utf8") };
};
(async () => {
  const until = Date.now() + input.waitMs;
  let health = { ok: false, status: 0, revision: "undeclared" };
  for (;;) {
    try {
      const { response, body } = await get(input.healthPath);
      let reported = response.headers.get("x-jev-staging-revision");
      try { const json = JSON.parse(body); reported = json.revision ?? json.JEV_STAGING_REVISION ?? reported; } catch {}
      const revision = !reported ? "undeclared" : String(reported).toLowerCase() === input.revision ? "ok" : "mismatch";
      health = { ok: response.status === 200 && revision !== "mismatch", status: response.status, revision };
    } catch {}
    if (health.status === 200 || Date.now() > until) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const routes = [];
  for (const route of input.routes) {
    try {
      const { response, body } = await get(route.path);
      routes.push({ status: response.status, found: body.includes(route.bodyIncludes) });
    } catch { routes.push({ status: 0, found: false }); }
  }
  process.stdout.write(JSON.stringify({ health, routes }));
})();
`;

/**
 * Runs inside the operator's browser image (node >= 22 and the Chromium of a Playwright image under
 * /ms-playwright). Drives it over CDP, so no npm package is needed there or here.
 */
export const BROWSER_SCRIPT = `
const fs = require("node:fs"), { spawn } = require("node:child_process");
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const root = "/ms-playwright";
const binary = fs.readdirSync(root).filter((dir) => dir.startsWith("chromium")).sort()
  .flatMap((dir) => ["chrome-linux/chrome", "chrome-linux64/chrome", "chrome-linux/headless_shell", "chrome-headless-shell-linux64/chrome-headless-shell"]
    .map((file) => root + "/" + dir + "/" + file)).find((file) => fs.existsSync(file));
if (!binary) throw new Error("no chromium under /ms-playwright");
const chrome = spawn(binary, ["--headless", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run",
  "--remote-debugging-port=0", "--user-data-dir=/tmp/chrome", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
const endpoint = new Promise((resolve, reject) => {
  let log = "";
  chrome.stderr.on("data", (chunk) => { log += chunk; const found = /DevTools listening on (ws:\\S+)/.exec(log); if (found) resolve(found[1]); });
  chrome.on("exit", () => reject(new Error("chromium exited: " + log.slice(-500))));
  setTimeout(() => reject(new Error("chromium did not start")), 30000).unref();
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
(async () => {
  const socket = new WebSocket(await endpoint);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const pending = new Map(); let id = 0, errors = 0, loaded = false, statuses = new Map();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) { pending.get(message.id)?.(message); pending.delete(message.id); return; }
    if (message.method === "Runtime.exceptionThrown") errors++;
    if (message.method === "Page.loadEventFired") loaded = true;
    if (message.method === "Network.responseReceived" && message.params.type === "Document") statuses.set(message.params.frameId, message.params.response.status);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const call = ++id;
    const timer = setTimeout(() => reject(new Error(method + " timed out")), 15000);
    pending.set(call, (message) => { clearTimeout(timer); message.error ? reject(new Error(method)) : resolve(message.result); });
    socket.send(JSON.stringify({ id: call, method, params, sessionId }));
  });
  const routes = [];
  for (const route of input.routes) {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    for (const domain of ["Page", "Runtime", "Network"]) await send(domain + ".enable", {}, sessionId);
    errors = 0; loaded = false; statuses = new Map();
    let found = false, frame;
    // A page that never answers or blocks its own thread is a failure of the page, not of the browser.
    try {
      // Only the page itself: an embedded frame has its own document and status.
      frame = (await send("Page.navigate", { url: input.base + route.path }, sessionId)).frameId;
      const until = Date.now() + 15000;
      while (!loaded && Date.now() < until) await sleep(100);
      // At least a second, for late errors; then until the text is rendered or the time is over.
      do {
        await sleep(1000);
        const text = await send("Runtime.evaluate", { expression: "document.body ? document.body.innerText : ''", returnByValue: true }, sessionId);
        found = String(text.result.value).includes(route.bodyIncludes);
      } while (!found && Date.now() < until);
    } catch {}
    routes.push({ status: statuses.get(frame) ?? 0, loaded, found, errors });
    await send("Target.closeTarget", { targetId });
  }
  process.stdout.write(JSON.stringify({ routes }));
  chrome.kill("SIGKILL");
  process.exit(0);
})().catch((error) => { console.error(error.message); chrome.kill("SIGKILL"); process.exit(1); });
`;

export interface PreviewOptions { revision: string; browserImage?: string; readyTimeoutMs?: number }

/** Call through `Workspace.preview`, which owns the cleanup of everything created here. */
export async function runPreview(ws: Workspace, spec: PreviewSpec, options: PreviewOptions): Promise<PreviewResult> {
  const password = randomBytes(24).toString("hex");
  const clean = (text: string) => ws.clean(sanitizeOutput(text, [password]));
  const labels = ["--label", `${LABEL_WORKSPACE}=${ws.id}`, "--label", `${LABEL_TASK}=${ws.taskId}`];
  const limits = ws.limitFlags();
  const waitMs = options.readyTimeoutMs ?? 60_000;
  const infrastructure = (what: string): never => { throw new WorkspaceError("docker_failed", `preview: ${what}`); };

  // Pulled before anything of the pull request runs: an image that cannot be had is never its fault.
  for (const image of [DEFAULT_POSTGRES_IMAGE, ...(options.browserImage ? [options.browserImage] : [])]) {
    const present = await ws.docker(["image", "inspect", "--format", "{{.Id}}", image], { allowFailure: true });
    if (present.exitCode !== 0) await ws.docker(["pull", image]);
  }

  // Kill what build and tests left running.
  await ws.docker(["restart", "-t", "0", ws.containerName]);
  // No route out, and no address of the host on the bridge (Docker 28 or later).
  await ws.docker(["network", "create", "--internal", "-o", "com.docker.network.bridge.gateway_mode_ipv4=isolated", ...labels, ws.netName]);
  await ws.docker(["run", "-d", "--name", ws.dbName, ...labels, "--network", ws.netName, "--network-alias", DB_HOST,
    "--user", "70:70", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only", "--tmpfs", TMPFS_SPEC,
    "--tmpfs", "/var/run/postgresql:rw,uid=70,gid=70", "--tmpfs", "/var/lib/postgresql/data:rw,size=1g,uid=70,gid=70,mode=700",
    ...limits, "-e", `POSTGRES_PASSWORD=${randomBytes(24).toString("hex")}`, DEFAULT_POSTGRES_IMAGE]);
  for (let attempt = 0; ; attempt++) {
    // Over TCP: the temporary server of the initialization only listens on the socket.
    const ready = await ws.docker(["exec", ws.dbName, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"], { allowFailure: true });
    if (ready.exitCode === 0) break;
    if (attempt >= 120) infrastructure("the database did not start");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const psql = (database: string, ...sql: string[]) => ws.docker(["exec", ws.dbName, "psql", "-U", "postgres", "-d", database,
    "-v", "ON_ERROR_STOP=1", "-At", ...sql.flatMap((statement) => ["-c", statement])]);
  // Not a superuser: the application cannot run programs in the database container.
  await psql("postgres", `CREATE ROLE app LOGIN PASSWORD '${password}'`, "CREATE DATABASE app OWNER app");

  await ws.docker(["network", "connect", "--alias", APP_HOST, ws.netName, ws.containerName]);
  // Restarted so that its resolver knows the network.
  await ws.docker(["restart", "-t", "0", ws.containerName]);
  const attached = await ws.docker(["inspect", "--format", "{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}", ws.containerName]);
  if (attached.stdout.trim() !== ws.netName) infrastructure("the application container has unexpected networks");

  // shortcut: the throwaway password travels in argv of the docker client; it opens nothing but this database.
  const env = [
    `DATABASE_URL=postgresql://app:${password}@${DB_HOST}:5432/app`, `JEV_STAGING_REVISION=${options.revision}`,
    `PORT=${spec.appPort}`, ...(spec.seedCommand ? ["STAGING_SEED_SYNTHETIC_ONLY=1"] : [])
  ].flatMap((entry) => ["-e", entry]);
  const inApp = (flags: string[], script: string) => ws.docker(
    ["exec", ...flags, ...env, "--user", CONTAINER_USER, "-w", WORKSPACE_DIR, ws.containerName, "sh", "-c", script],
    { allowFailure: true });

  const checks: PreviewCheck[] = [];
  for (const [step, command] of [["migrate", spec.migrationCommand], ["seed", spec.seedCommand]] as const) {
    if (!command) continue;
    const result = await inApp([], command);
    if (result.exitCode === 125 || result.stderr.startsWith("Error response from daemon")) infrastructure(`${step} could not run`);
    if (result.exitCode !== 0 || result.timedOut) {
      return {
        checks: [{ type: "DATABASE", ok: false, detail: `${step} failed: exit ${result.exitCode}${result.timedOut ? " (timeout)" : ""}` }],
        log: clean(`${result.stdout}\n${result.stderr}`).slice(-1000)
      };
    }
  }
  if (spec.expectedTables.length) {
    const listed = await ws.docker(["exec", ws.dbName, "psql", "-U", "postgres", "-d", "app", "-At", "-c",
      "SELECT schemaname || '.' || tablename FROM pg_tables"], { allowFailure: true });
    const tables = new Set(listed.stdout.split("\n").map((line) => line.trim()));
    const missing = spec.expectedTables.filter((table) => !tables.has(table.includes(".") ? table : `public.${table}`));
    const ok = listed.exitCode === 0 && !listed.timedOut && !missing.length;
    checks.push({ type: "DATABASE", ok, detail: ok ? `migrate and seed finished; tables present: ${spec.expectedTables.join(", ")}`
      : listed.exitCode !== 0 || listed.timedOut ? "the database does not answer" : `missing tables: ${missing.join(", ")}` });
  }

  await inApp(["-d"], `( ${spec.startCommand}\n) > ${LOG_FILE} 2>&1`);
  const trusted = async <T>(name: string, image: string, script: string, input: object): Promise<T> => {
    const result = await ws.docker(["run", "--rm", "-i", "--name", name, ...labels, "--network", ws.netName, ...HARDENING_FLAGS,
      ...limits, "-e", "HOME=/tmp", "--entrypoint", "node", image, "-e", script],
    { stdin: JSON.stringify(input), allowFailure: true, timeoutMs: waitMs + 5 * 60_000 });
    try {
      if (result.exitCode !== 0 || result.timedOut) throw new Error();
      return JSON.parse(result.stdout) as T;
    } catch {
      return infrastructure(`a probe could not run: ${clean(result.stderr).slice(-300)}`);
    }
  };
  const base = `http://${APP_HOST}:${spec.appPort}`;
  const probe = await trusted<{
    health: { ok: boolean; status: number; revision: string }; routes: { status: number; found: boolean }[];
  }>(ws.probeName, ws.image, PROBE_SCRIPT,
    { base, healthPath: spec.healthPath, revision: options.revision, waitMs, routes: spec.e2eRoutes });
  checks.push({ type: "API", ok: probe.health.ok,
    detail: `GET ${spec.healthPath}: status ${probe.health.status}, revision ${probe.health.revision}` });
  if (spec.e2eRoutes.length) {
    const results = spec.e2eRoutes.map((route, i) => {
      const got = probe.routes[i];
      const ok = got?.status === route.status && got.found;
      return { ok, text: `GET ${route.path}: status ${got?.status ?? 0} (expected ${route.status}), text ${JSON.stringify(route.bodyIncludes)} ${got?.found ? "found" : "missing"}` };
    });
    checks.push({ type: "E2E", ok: results.every((entry) => entry.ok), detail: results.map((entry) => entry.text).join("; ") });
  }
  // Only pages: a route expected to fail or redirect is not something a browser renders.
  const pages = spec.e2eRoutes.filter((route) => route.status < 300);
  if (options.browserImage && pages.length) {
    const seen = await trusted<{ routes: { status: number; loaded: boolean; found: boolean; errors: number }[] }>(
      ws.browserName, options.browserImage, BROWSER_SCRIPT, { base, routes: pages });
    const results = pages.map((route, i) => {
      const got = seen.routes[i];
      const ok = !!got && got.loaded && got.status === route.status && got.found && got.errors === 0;
      return { ok, text: `${route.path}: status ${got?.status ?? 0}, ${got?.loaded ? "loaded" : "not loaded"}, text ${JSON.stringify(route.bodyIncludes)} ${got?.found ? "found" : "missing"}, ${got?.errors ?? 0} page errors` };
    });
    checks.push({ type: "BROWSER", ok: results.every((entry) => entry.ok), detail: results.map((entry) => entry.text).join("; ") });
  }
  if (checks.every((check) => check.ok)) return { checks };
  const log = await ws.docker(["exec", "--user", CONTAINER_USER, ws.containerName, "tail", "-c", "2000", LOG_FILE], { allowFailure: true });
  return { checks, log: clean(log.stdout).slice(-1000) };
}
