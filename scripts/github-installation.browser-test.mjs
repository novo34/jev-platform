import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

// Real browser + built web assets; external GitHub and API responses are simulated.
// This regression suite never installs an App or counts as real acceptance.
const root = fileURLToPath(new URL("../apps/web/dist/", import.meta.url));
let browser, server, origin;
before(async () => {
  const candidates = [process.env.JEV_BROWSER_EXECUTABLE, "/usr/bin/chromium", "/usr/bin/google-chrome"].filter(Boolean);
  let executablePath;
  for (const candidate of candidates) {
    try { await access(candidate); executablePath = candidate; break; } catch { /* try next installed browser */ }
  }
  assert.ok(executablePath, "Install Chromium/Chrome or set JEV_BROWSER_EXECUTABLE; browser tests may not be skipped");
  server = createServer(async (request, response) => {
    const pathname = new URL(request.url, "http://localhost").pathname;
    if (pathname === "/favicon.ico") { response.writeHead(204).end(); return; }
    const target = path.resolve(root, `.${pathname === "/" ? "/index.html" : pathname}`);
    if (!target.startsWith(root)) { response.writeHead(403).end(); return; }
    try {
      const data = await readFile(target);
      response.setHeader("Content-Type", target.endsWith(".js") ? "application/javascript" : target.endsWith(".css") ? "text/css" : "text/html");
      response.end(data);
    } catch { response.writeHead(404).end(); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://localhost:${server.address().port}`;
  browser = await chromium.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
});
after(async () => {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
});

const none = { total: 0, items: [] };
const emptyDashboard = {
  generatedAt: "2026-01-02T03:04:05.000Z", canSetBudget: true,
  attention: { critical: 0, warning: 0, info: 0 },
  costs: { spentChf: 0, reservedChf: 0, foreignCurrencyEvents: 0 },
  projects: { total: 0, active: 0, withoutBudget: 0, items: [] },
  adaptive: none, orders: { ...none, blocked: 0 }, running: none, approvals: none, verified: none,
  problems: { ...none, blocked: 0, failed: 0, changesRequested: 0 },
  staging: { ...none, ready: 0, failed: 0 }
};

const noAgent = { allowed: false, reasons: ["TASK_NOT_REWORKABLE"], run: null };
const agents = { rework: { ...noAgent, motive: [] }, verify: noAgent };

async function pageWithSession(controlResponse) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const commands = [], githubRequests = [];
  const sessionCookie = "__Host-jev_session=disposable-browser-session";
  const attributes = "Path=/; Secure; HttpOnly; SameSite=Lax";
  const user = { displayName: "Test Admin", role: "ADMIN" };
  let revoked = false;
  const runtimeErrors = [], consoleErrors = [], networkFailures = [];
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("requestfailed", (request) => networkFailures.push(request.failure()?.errorText));
  await context.route("**/*", async (route) => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin === origin) {
      if (url.pathname === "/api/auth/login") {
        assert.equal(request.headers()["x-jev-browser-session"], "1");
        return route.fulfill({ json: { user }, headers: { "Set-Cookie": `${sessionCookie}; ${attributes}` } });
      }
      if (url.pathname === "/api/auth/me") {
        const cookie = (await request.allHeaders()).cookie;
        return !revoked && cookie?.includes(sessionCookie)
          ? route.fulfill({ json: { user } })
          : route.fulfill({ status: 401, json: { error: "UNAUTHENTICATED" } });
      }
      if (url.pathname === "/api/auth/logout") {
        assert.equal(request.headers()["x-jev-browser-session"], "1");
        const cookie = (await request.allHeaders()).cookie;
        if (revoked || !cookie?.includes(sessionCookie)) {
          return route.fulfill({ status: 401, json: { error: "UNAUTHENTICATED" } });
        }
        revoked = true;
        return route.fulfill({ status: 204, headers: { "Set-Cookie": `__Host-jev_session=; ${attributes}; Max-Age=0` } });
      }
      if (url.pathname === "/api/providers") return route.fulfill({ json: { providers: [] } });
      if (url.pathname === "/api/channels") return route.fulfill({ json: { enabled: [], projects: [], links: [] } });
      if (url.pathname === "/api/dashboard") return route.fulfill({ json: emptyDashboard });
      if (url.pathname === "/api/notifications") return route.fulfill({ json: { notifications: [], nextCursor: null } });
      if (url.pathname === "/api/control/commands") {
        commands.push(request.postDataJSON());
        assert.equal(request.headers().authorization, undefined);
        assert.equal(request.headers()["x-jev-browser-session"], "1");
        assert.ok((await request.allHeaders()).cookie?.includes(sessionCookie));
        return route.fulfill(controlResponse);
      }
      return route.continue();
    }
    if (url.origin === "https://github.com") {
      githubRequests.push(request.headers());
      return route.fulfill({ contentType: "text/html", body: "<h1>Simulated GitHub authorization</h1>" });
    }
    return route.abort();
  });
  await page.goto(origin);
  await page.getByLabel("Email").fill("browser-admin@example.test");
  await page.locator('input[type="password"]').fill("disposable-browser-password");
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  await page.getByRole("link", { name: "Ajustes" }).click();
  const form = page.getByRole("article", { name: "GitHub App" });
  await form.getByLabel("Proyecto del registro (ID)").fill("11111111-1111-4111-8111-111111111111");
  await form.getByLabel("Repositorio del registro (ID)").fill("22222222-2222-4222-8222-222222222222");
  // The initial anonymous session lookup returns an expected 401.
  consoleErrors.length = 0;
  return { context, page, form, commands, githubRequests, runtimeErrors, consoleErrors, networkFailures,
    expireSession: () => { revoked = true; } };
}

function assertBrowserFindings(value, expectedHttpStatus) {
  assert.deepEqual(value.runtimeErrors, []);
  assert.deepEqual(value.networkFailures.filter((message) => message !== "net::ERR_ABORTED"), []);
  assert.deepEqual(value.consoleErrors.filter((message) => !expectedHttpStatus || !message.includes(String(expectedHttpStatus))), []);
}

for (const [button, action] of [
  ["Instalar o vincular GitHub App", "START_GITHUB_INSTALLATION"],
  ["Conectar mi identidad GitHub", "CONNECT_GITHUB_IDENTITY"]
]) test(`browser starts ${action} with shared secure cookie and no credential on GitHub navigation`, async () => {
  const state = "a".repeat(43);
  const value = await pageWithSession({ status: 200, headers: { "Set-Cookie": `__Host-jev_github_install=${state}; Path=/; Secure; HttpOnly; SameSite=Lax` },
    json: { data: { installUrl: `https://github.com/apps/jev-test/installations/new?state=${state}` } } });
  try {
    await value.form.getByRole("button", { name: button, exact: true }).click();
    await value.page.waitForURL("https://github.com/**");
    assert.equal(value.commands.length, 1);
    assert.equal(value.commands[0].action, action);
    assert.equal(value.commands[0].projectId, "11111111-1111-4111-8111-111111111111");
    assert.deepEqual(value.commands[0].payload, { repositoryId: "22222222-2222-4222-8222-222222222222" });
    const cookie = (await value.context.cookies(origin)).find((item) => item.name === "__Host-jev_github_install");
    assert.ok(cookie?.secure && cookie.httpOnly && cookie.sameSite === "Lax");
    assert.equal(value.githubRequests[0].authorization, undefined);
    assert.equal(value.githubRequests[0].cookie, undefined);
    assertBrowserFindings(value);
    await value.page.goto(`${origin}/#ajustes`);
    await value.form.waitFor();
    await value.page.reload();
    await value.form.waitFor();
    await value.page.getByRole("button", { name: "Cerrar sesión" }).click();
    await value.page.getByRole("button", { name: "Entrar", exact: true }).waitFor();
    assert.equal((await value.context.cookies(origin)).find((item) => item.name === "__Host-jev_session"), undefined);
    await value.page.reload();
    await value.page.getByRole("button", { name: "Entrar", exact: true }).waitFor();
  } finally { await value.context.close(); }
});

test("browser displays nested configuration failure without navigating", async () => {
  const value = await pageWithSession({ status: 503, json: { ok: false, error: { code: "UPSTREAM_UNAVAILABLE", message: "GITHUB_INVALID_CONFIGURATION" } } });
  try {
    await value.form.getByRole("button", { name: "Instalar o vincular GitHub App" }).click();
    await value.form.getByRole("alert").waitFor();
    assert.match(await value.form.getByRole("alert").textContent(), /todavía no está configurada/);
    assert.equal(new URL(value.page.url()).origin, origin);
    assertBrowserFindings(value, 503);
  } finally { await value.context.close(); }
});

test("browser refuses an authorization redirect outside GitHub", async () => {
  const value = await pageWithSession({ status: 200, json: { data: { installUrl: "https://untrusted.invalid/" } } });
  try {
    await value.form.getByRole("button", { name: "Conectar mi identidad GitHub" }).click();
    await value.form.getByRole("alert").waitFor();
    assert.match(await value.form.getByRole("alert").textContent(), /Destino de autorización inválido/);
    assert.equal(new URL(value.page.url()).origin, origin);
    assertBrowserFindings(value);
  } finally { await value.context.close(); }
});

test("browser returns to login when logout finds an expired session", async () => {
  const value = await pageWithSession({ status: 200 });
  try {
    value.expireSession();
    await value.page.getByRole("button", { name: "Cerrar sesión" }).click();
    await value.page.getByRole("button", { name: "Entrar", exact: true }).waitFor();
    assertBrowserFindings(value, 401);
  } finally { await value.context.close(); }
});

test("browser requests recovery and submits a reset link without its fragment in the URL", async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const token = "a".repeat(43);
  const password = "disposable-new-password";
  let recovery, reset;
  await context.route(origin + "/api/**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/api/auth/me") return route.fulfill({ status: 401, json: { error: "UNAUTHENTICATED" } });
    if (pathname === "/api/auth/password-recovery") {
      recovery = request.postDataJSON();
      return route.fulfill({ status: 202, json: { accepted: true } });
    }
    if (pathname === "/api/auth/password-reset") {
      reset = request.postDataJSON();
      return route.fulfill({ status: 204 });
    }
    return route.abort();
  });
  try {
    await page.goto(origin);
    await page.getByRole("button", { name: "Olvidé mi contraseña" }).click();
    await page.getByLabel("Email").fill("browser-admin@example.test");
    await page.getByRole("button", { name: "Enviar enlace" }).click();
    await page.getByRole("status").filter({ hasText: "Si existe una cuenta" }).waitFor();
    assert.equal(recovery.email, "browser-admin@example.test");
    const resetPage = await context.newPage();
    await resetPage.goto(origin + "/#reset=" + token);
    await resetPage.getByLabel("Nueva contraseña").fill(password);
    await resetPage.getByLabel("Confirma la contraseña").fill(password);
    assert.equal(new URL(resetPage.url()).hash, "");
    await resetPage.getByRole("button", { name: "Cambiar contraseña" }).click();
    await resetPage.getByRole("status").filter({ hasText: "Contraseña actualizada" }).waitFor();
    assert.deepEqual(reset, { token, password });
  } finally { await context.close(); }
});

test("browser shows the panel, sets a missing budget, marks a notice read and returns to login on expiry", async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const projectId = "11111111-1111-4111-8111-111111111111";
  const noticeId = "33333333-3333-4333-8333-333333333333";
  let policy = null, read = false, expired = false, put;
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await context.route(origin + "/api/**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (expired) return route.fulfill({ status: 401, json: { error: "UNAUTHENTICATED" } });
    if (pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test Admin", role: "ADMIN" } } });
    if (pathname === "/api/dashboard") {
      return route.fulfill({ json: { ...emptyDashboard, projects: { total: 1, active: 1, withoutBudget: policy ? 0 : 1, items: [{
        id: projectId, name: "Proyecto de prueba", status: "ACTIVE", openOrders: 0, runningTasks: 0,
        problemTasks: 0, pendingApprovals: 0,
        budget: { state: policy ? "OK" : "NO_POLICY", policy, daySpentChf: 0, dayReservedChf: 0, monthSpentChf: 0, monthReservedChf: 0 }
      }] } } });
    }
    if (pathname === "/api/notifications") {
      return route.fulfill({ json: { nextCursor: null, notifications: read ? [] : [{
        id: noticeId, projectId, taskId: null, kind: "BUDGET_HARD_STOP", severity: "CRITICAL",
        target: { type: "PROJECT", id: projectId }, title: "Budget hard stop", body: "x",
        createdAt: "2026-01-02T03:04:05.000Z"
      }] } });
    }
    if (pathname === `/api/notifications/${noticeId}/read`) { read = true; return route.fulfill({ status: 204 }); }
    if (pathname === `/api/projects/${projectId}/budget`) {
      assert.equal(request.headers()["x-jev-browser-session"], "1");
      put = request.postDataJSON();
      policy = put;
      return route.fulfill({ json: { currency: "CHF", policy } });
    }
    return route.abort();
  });
  try {
    await page.goto(origin);
    await page.getByRole("heading", { name: "Estado del trabajo" }).waitFor();
    await page.getByText("Sin límite definido: la IA está bloqueada").waitFor();
    await page.getByRole("link", { name: "Ver en el panel" }).click();
    assert.equal(await page.evaluate(() => document.activeElement.id), `project-${projectId}`);
    await page.getByText("Definir límite").click();
    await page.getByRole("button", { name: "Guardar límite" }).click();
    await page.getByRole("alert").filter({ hasText: "al menos un límite" }).waitFor();
    assert.equal(put, undefined);
    await page.getByLabel("Límite mensual (CHF)").fill("25.5");
    await page.getByRole("button", { name: "Guardar límite" }).click();
    await page.getByText("Dentro del límite").waitFor();
    assert.deepEqual(put, { monthlyLimitChf: 25.5, dailyLimitChf: null, taskLimitChf: null, warningThresholdPct: 80 });
    await page.getByRole("button", { name: "Marcar como leído" }).click();
    await page.getByText("No hay avisos sin leer.").waitFor();
    expired = true;
    await page.getByRole("button", { name: "Actualizar" }).click();
    await page.getByRole("status").filter({ hasText: "sesión ha caducado" }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("browser reviews a task: stale decision, required comment, disabled production merge and expiry", async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const taskId = "44444444-4444-4444-8444-444444444444", projectId = "11111111-1111-4111-8111-111111111111";
  const commands = [], errors = [];
  let deploymentId = "55555555-5555-4555-8555-555555555555", status = "AWAITING_HUMAN", expired = false;
  page.on("pageerror", (error) => errors.push(error.message));
  const open = { allowed: true, reasons: [] };
  const view = () => ({
    task: { id: taskId, projectId, projectName: "Proyecto de prueba", title: "Tarea en revisión", status, risk: "R2",
      criteria: ["Criterio de prueba"], objective: null },
    repository: { id: "22222222-2222-4222-8222-222222222222", fullName: "demo/repo" },
    staging: { id: deploymentId, status: "READY", url: "https://staging.example.test", revision: "c".repeat(40),
      createdAt: "2026-01-02T03:04:05.000Z", environment: "staging", newerRevision: null, stages: null },
    commitSha: "b".repeat(40), pullRequest: { number: 9, url: "https://github.com/demo/repo/pull/9" },
    changes: null, report: null, decisions: [], agents, migrations: { ids: [], undetermined: false },
    actions: { approve: open, requestChanges: open, reject: open,
      merge: { allowed: false, reasons: ["SIGNED_EVIDENCE_MISSING"] } }
  });
  await context.route(origin + "/api/**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (expired) return route.fulfill({ status: 401, json: { error: "UNAUTHENTICATED" } });
    if (pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test Admin", role: "ADMIN" } } });
    if (pathname === "/api/dashboard") return route.fulfill({ json: { ...emptyDashboard, approvals: { total: 1, items: [{
      id: taskId, projectId, projectName: "Proyecto de prueba", title: "Tarea en revisión", status, risk: "R2",
      updatedAt: "2026-01-02T03:04:05.000Z" }] } } });
    if (pathname === "/api/notifications") return route.fulfill({ json: { notifications: [], nextCursor: null } });
    if (pathname === `/api/tasks/${taskId}/review`) return route.fulfill({ json: view() });
    if (pathname === "/api/control/commands") {
      commands.push(request.postDataJSON());
      if (commands.length === 1) {
        deploymentId = "66666666-6666-4666-8666-666666666666";
        return route.fulfill({ status: 409, json: { ok: false, error: { code: "CONFLICT", message: "REVIEW_STALE" } } });
      }
      status = "CHANGES_REQUESTED";
      return route.fulfill({ json: { ok: true, data: {} } });
    }
    return route.abort();
  });
  try {
    await page.goto(origin);
    await page.getByRole("link", { name: "Revisar Tarea en revisión" }).click();
    await page.getByRole("link", { name: "https://staging.example.test" }).waitFor();
    await page.getByText("No hay informe de verificación.").waitFor();
    assert.ok(await page.getByRole("button", { name: "Fusionar a producción" }).isDisabled());
    await page.getByText("Falta una verificación independiente firmada").waitFor();

    await page.getByRole("button", { name: "Aprobar", exact: true }).click();
    assert.equal(commands.length, 0); // nothing is sent before confirming
    await page.getByRole("button", { name: "Confirmar" }).click();
    await page.getByRole("alert").filter({ hasText: "cambiaron desde que cargaste" }).waitFor();
    assert.equal(commands[0].payload.deploymentId, "55555555-5555-4555-8555-555555555555");

    await page.getByRole("button", { name: "Pedir cambios" }).click();
    await page.getByRole("button", { name: "Confirmar" }).click();
    assert.equal(commands.length, 1); // the comment is required
    await page.getByLabel("Comentario (obligatorio)").fill("Falta una validación");
    await page.getByRole("button", { name: "Confirmar" }).click();
    await page.getByRole("status").filter({ hasText: "Cambios solicitados" }).waitFor();
    assert.deepEqual(commands[1], { action: "REVIEW_TASK", projectId, targetId: taskId, payload: {
      decision: "CHANGES_REQUESTED", deploymentId, commitSha: "b".repeat(40), comment: "Falta una validación" } });

    expired = true;
    await page.getByRole("button", { name: "Actualizar" }).click();
    await page.getByRole("status").filter({ hasText: "sesión ha caducado" }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("browser confirms migrations to approve and merge, checks an unknown merge and shows the promotion, at 375 px", async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  const taskId = "13131313-1313-4313-8313-131313131313", projectId = "11111111-1111-4111-8111-111111111111";
  const migration = "packages/db/migrations/0099_una_migracion_con_un_nombre_bastante_largo.sql";
  const commands = [], errors = [];
  let status = "AWAITING_HUMAN", unconfirmedCommandId = null, promotion = null;
  page.on("pageerror", (error) => errors.push(error.message));
  const closed = { allowed: false, reasons: ["TASK_NOT_IN_REVIEW"] };
  const task = () => ({ id: taskId, projectId, projectName: "Proyecto", title: "Tarea con migración", status, risk: "R2",
    criteria: [], objective: null, updatedAt: "2026-01-02T03:04:05.000Z" });
  await context.route(origin + "/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test Admin", role: "ADMIN" } } });
    if (pathname === "/api/dashboard") return route.fulfill({ json: { ...emptyDashboard, approvals: { total: 1, items: [task()] } } });
    if (pathname === "/api/notifications") return route.fulfill({ json: { notifications: [], nextCursor: null } });
    if (pathname === `/api/tasks/${taskId}/review`) return route.fulfill({ json: {
      task: task(), repository: { id: "22222222-2222-4222-8222-222222222222", fullName: "demo/repo" }, staging: null,
      commitSha: "b".repeat(40), pullRequest: { number: 9, url: "https://github.com/demo/repo/pull/9" }, changes: null,
      report: null, decisions: [], stagingRun: null, agents, promotion,
      migrations: { ids: [migration], undetermined: true },
      actions: { sendToStaging: { ...closed, commitSha: null }, requestChanges: closed, reject: closed,
        approve: status === "AWAITING_HUMAN" ? { allowed: true, reasons: [] } : closed,
        merge: { allowed: status === "APPROVED" && !unconfirmedCommandId, unconfirmedCommandId,
          reasons: status === "APPROVED" && !unconfirmedCommandId ? [] : ["TASK_NOT_APPROVED"] } } } });
    if (pathname === "/api/control/commands") {
      commands.push(route.request().postDataJSON());
      if (commands.length === 1) { status = "APPROVED"; return route.fulfill({ json: { ok: true, data: {} } }); }
      if (commands.length === 2) {
        unconfirmedCommandId = "cmd-unconfirmed";
        return route.fulfill({ status: 503, json: { ok: false, error: { code: "UPSTREAM_UNAVAILABLE", message: "GITHUB_UNAVAILABLE" } } });
      }
      status = "DONE"; unconfirmedCommandId = null;
      promotion = { production_pr: "https://github.com/demo/repo/pull/9", promoted_commit: "c".repeat(40),
        source_commit: "b".repeat(40), promoted_migration_ids: [migration], migrations_undetermined: true };
      return route.fulfill({ json: { ok: true, data: {} } });
    }
    return route.abort();
  });
  const fits = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  const confirmBoth = async () => {
    const before = commands.length;
    await page.getByRole("button", { name: "Confirmar", exact: true }).click();
    assert.equal(commands.length, before); // neither box is ticked
    await page.getByRole("checkbox", { name: "Confirmo exactamente esta lista de migraciones" }).check();
    await page.getByRole("checkbox", { name: "Acepto que no se puede determinar si hay más migraciones" }).check();
    await fits();
    await page.getByRole("button", { name: "Confirmar", exact: true }).click();
  };
  const confirmed = { migrationIds: [migration], migrationsUndetermined: true };
  try {
    await page.goto(origin);
    await page.getByRole("link", { name: "Revisar Tarea con migración" }).click();
    await page.getByRole("button", { name: "Aprobar", exact: true }).click();
    await page.getByRole("dialog").getByText(migration).waitFor();
    await confirmBoth();
    await page.getByRole("status").filter({ hasText: "Aprobada" }).waitFor();
    assert.deepEqual(commands[0].payload, { decision: "APPROVED", deploymentId: null, commitSha: "b".repeat(40), ...confirmed });
    await page.getByRole("button", { name: "Fusionar a producción" }).click();
    await confirmBoth();
    await page.getByRole("button", { name: "Comprobar la fusión en GitHub" }).click();
    await confirmBoth();
    await page.getByText("Promovida a main.").waitFor();
    assert.equal(commands[2].commandId, "cmd-unconfirmed");
    assert.deepEqual(commands[2].payload, commands[1].payload);
    assert.deepEqual(commands[1].payload, { taskId, number: 9, approvedSha: "b".repeat(40), ...confirmed });
    await page.getByText("c".repeat(40)).waitFor();
    assert.equal(await page.getByRole("button", { name: "Fusionar a producción" }).count(), 0);
    await fits();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("browser sends a verified task to staging at 375 px and follows it until it fails", async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  const taskId = "99999999-9999-4999-8999-999999999999", projectId = "11111111-1111-4111-8111-111111111111";
  const commands = [], errors = [];
  let status = "VERIFIED", stagingRun = null, sendable = { allowed: false, reasons: ["ADMIN_REQUIRED"] };
  page.on("pageerror", (error) => errors.push(error.message));
  const closed = { allowed: false, reasons: ["TASK_NOT_IN_REVIEW"] };
  const task = () => ({ id: taskId, projectId, projectName: "Proyecto", title: "Tarea verificada", status, risk: "R1",
    criteria: [], objective: null, updatedAt: "2026-01-02T03:04:05.000Z" });
  await context.route(origin + "/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test Admin", role: "ADMIN" } } });
    if (pathname === "/api/dashboard") return route.fulfill({ json: { ...emptyDashboard, verified: { total: 1, items: [task()] } } });
    if (pathname === "/api/notifications") return route.fulfill({ json: { notifications: [], nextCursor: null } });
    if (pathname === `/api/tasks/${taskId}/review`) return route.fulfill({ json: {
      task: task(), repository: null, staging: null, commitSha: null, pullRequest: null, changes: null, report: null,
      decisions: [], stagingRun, agents, migrations: { ids: [], undetermined: false },
      actions: { sendToStaging: { ...sendable, commitSha: "b".repeat(40) }, approve: closed, requestChanges: closed,
        reject: closed, merge: closed } } });
    if (pathname === "/api/control/commands") {
      commands.push(route.request().postDataJSON());
      status = "STAGING"; stagingRun = { status: "RUNNING", reason: null };
      return route.fulfill({ json: { ok: true, data: {} } });
    }
    return route.abort();
  });
  try {
    await page.goto(origin);
    await page.getByRole("link", { name: "Revisar Tarea verificada" }).click();
    await page.getByText("Solo un ADMIN puede integrar en la rama de staging.").waitFor();
    assert.ok(await page.getByRole("button", { name: "Enviar a staging" }).isDisabled());
    sendable = { allowed: true, reasons: [] };
    await page.getByRole("button", { name: "Actualizar" }).click();
    await page.getByRole("button", { name: "Enviar a staging" }).click();
    assert.equal(commands.length, 0);
    await page.getByRole("button", { name: "Confirmar" }).click();
    await page.getByText("Desplegando en staging…").waitFor();
    assert.deepEqual(commands, [{ action: "SEND_TO_STAGING", projectId, targetId: taskId, payload: { commitSha: "b".repeat(40) } }]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    status = "FAILED"; stagingRun = { status: "SUCCEEDED", reason: "healthCheck: health_status_503" };
    await page.getByText("healthCheck: health_status_503").waitFor({ timeout: 15_000 }); // polled, no click
    await page.getByRole("button", { name: "Reintentar envío a staging" }).click();
    await page.getByRole("button", { name: "Confirmar" }).click();
    await page.getByText("Desplegando en staging…").waitFor();
    assert.deepEqual(commands[1], commands[0]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("browser rolls staging back to the previous version after confirming, at 375 px", async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  const taskId = "13131313-1313-4313-8313-131313131313", projectId = "11111111-1111-4111-8111-111111111111";
  const commands = [], errors = [];
  let rollback = { allowed: true, reasons: [], fromRevision: "b".repeat(40), toRevision: "a".repeat(40),
    migrationsApplied: true, run: null };
  page.on("pageerror", (error) => errors.push(error.message));
  const closed = { allowed: false, reasons: ["TASK_NOT_IN_REVIEW"] };
  const task = () => ({ id: taskId, projectId, projectName: "Proyecto", title: "Tarea que falló", status: "FAILED",
    risk: "R1", criteria: [], objective: null, updatedAt: "2026-01-02T03:04:05.000Z" });
  await context.route(origin + "/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test Admin", role: "ADMIN" } } });
    if (pathname === "/api/dashboard") return route.fulfill({ json: { ...emptyDashboard,
      problems: { total: 1, blocked: 0, failed: 1, changesRequested: 0, items: [task()] } } });
    if (pathname === "/api/notifications") return route.fulfill({ json: { notifications: [], nextCursor: null } });
    if (pathname === `/api/tasks/${taskId}/review`) return route.fulfill({ json: {
      task: task(), repository: null, staging: null, commitSha: null, pullRequest: null, changes: null, report: null,
      decisions: [], stagingRun: null, rollback, migrations: { ids: [], undetermined: false }, agents: { rework: { ...noAgent, motive: [] }, verify: noAgent },
      actions: { sendToStaging: { ...closed, commitSha: null }, approve: closed, requestChanges: closed,
        reject: closed, merge: closed } } });
    if (pathname === "/api/control/commands") {
      commands.push(route.request().postDataJSON());
      rollback = { ...rollback, allowed: false, reasons: ["STAGING_IN_PROGRESS"], run: { status: "RUNNING", reason: null, outcome: null } };
      return route.fulfill({ json: { ok: true, data: {} } });
    }
    return route.abort();
  });
  try {
    await page.goto(origin);
    await page.getByRole("link", { name: "Revisar Tarea que falló" }).click();
    await page.getByText("ejecutó migraciones de base de datos").waitFor();
    await page.getByRole("button", { name: "Volver a la versión anterior" }).click();
    assert.equal(commands.length, 0); // nothing before confirming
    await page.getByRole("dialog").getByText("NO se deshacen").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.getByRole("button", { name: "Confirmar" }).click();
    await page.getByText("Volviendo a la versión anterior…").waitFor();
    assert.deepEqual(commands, [{ action: "ROLLBACK_STAGING", projectId, targetId: taskId, payload: { revision: "a".repeat(40) } }]);
    rollback = { allowed: false, reasons: ["NOTHING_TO_ROLL_BACK"], fromRevision: null, toRevision: null,
      migrationsApplied: false, run: { status: "SUCCEEDED", reason: null, outcome: "READY" } };
    await page.getByText("staging tiene la versión anterior").waitFor({ timeout: 15_000 }); // polled, no click
    assert.equal(await page.getByRole("button", { name: "Volver a la versión anterior" }).count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("browser sends a rejected task back to the developer and verifies it, at 375 px", async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  const taskId = "12121212-1212-4212-8212-121212121212", projectId = "11111111-1111-4111-8111-111111111111";
  const posts = [], errors = [];
  let status = "CHANGES_REQUESTED", run = null, refusal = "BRANCH_MOVED";
  page.on("pageerror", (error) => errors.push(error.message));
  const closed = { allowed: false, reasons: ["TASK_NOT_IN_REVIEW"] };
  const task = () => ({ id: taskId, projectId, projectName: "Proyecto", title: "Tarea devuelta", status, risk: "R1",
    criteria: [], objective: null, updatedAt: "2026-01-02T03:04:05.000Z" });
  const motive = [{ source: "REVIEW", text: "Falta validar " + "x".repeat(300) }];
  await context.route(origin + "/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test Dev", role: "DEVELOPER" } } });
    if (pathname === "/api/dashboard") return route.fulfill({ json: { ...emptyDashboard,
      problems: { total: 1, blocked: 0, failed: 0, changesRequested: 1, items: [task()] } } });
    if (pathname === "/api/notifications") return route.fulfill({ json: { notifications: [], nextCursor: null } });
    if (pathname === `/api/tasks/${taskId}/review`) return route.fulfill({ json: {
      task: task(), repository: null, staging: null, commitSha: null, pullRequest: null, changes: null, report: null,
      decisions: [], stagingRun: null,
      actions: { sendToStaging: { ...closed, commitSha: null }, approve: closed, requestChanges: closed, reject: closed, merge: closed },
      agents: {
        rework: status === "VERIFYING" ? { ...noAgent, motive: [] } : { allowed: true, reasons: [], motive, run },
        verify: status === "VERIFYING" ? { allowed: true, reasons: [], run: null } : noAgent } } });
    if (route.request().method() === "POST") {
      posts.push(pathname);
      if (refusal) {
        const error = refusal;
        refusal = undefined;
        return route.fulfill({ status: 409, json: { error, message: "english detail" } });
      }
      if (pathname.endsWith("/rework")) { status = "RUNNING"; run = { status: "RUNNING", error: null, verdict: null }; }
      return route.fulfill({ status: 202, json: { run: {} } });
    }
    return route.abort();
  });
  try {
    await page.goto(origin);
    await page.getByRole("link", { name: "Revisar Tarea devuelta" }).click();
    await page.getByText("Comentario de la revisión").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

    await page.getByRole("button", { name: "Volver a trabajar" }).click();
    assert.equal(posts.length, 0); // nothing is launched before confirming
    await page.getByRole("button", { name: "Confirmar" }).click();
    await page.getByRole("alert").filter({ hasText: "un commit que no publicó JEV" }).waitFor();

    await page.getByRole("button", { name: "Volver a trabajar" }).click();
    await page.getByRole("button", { name: "Confirmar" }).click();
    await page.getByText("Trabajando").waitFor();
    status = "VERIFYING";
    await page.getByRole("button", { name: "Verificar" }).click({ timeout: 15_000 }); // polled, no reload
    await page.getByRole("button", { name: "Confirmar" }).click();
    await page.getByRole("status").filter({ hasText: "Verificación en cola" }).waitFor();
    assert.deepEqual(posts, ["rework", "rework", "verification"].map((name) => `/api/projects/${projectId}/tasks/${taskId}/${name}`));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("browser shows whose turn it is, runs the next step and discards a blocked task, at 375 px", async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  const taskId = "23232323-2323-4232-8232-232323232323", projectId = "11111111-1111-4111-8111-111111111111";
  const other = "45454545-4545-4454-8454-454545454545";
  const posts = [], errors = [];
  let status = "RUNNING";
  page.on("pageerror", (error) => errors.push(error.message));
  const closed = { allowed: false, reasons: ["TASK_NOT_IN_REVIEW"] };
  const open = { allowed: true, reasons: [] };
  const task = () => ({ id: taskId, projectId, projectName: "Proyecto", title: "Tarea en dos pasos", status, risk: "R1",
    criteria: [], objective: null, updatedAt: "2026-01-02T03:04:05.000Z" });
  const roles = (developer) => ["architect", "developer", "verifier", "integrator"].map((role) =>
    ({ role, state: role === "architect" ? "DONE" : role === "developer" ? developer : "PENDING" }));
  const coordination = () => ({
    roles: roles(status === "RUNNING" ? "TURN" : "BLOCKED"), turn: "developer", stepId: "b",
    blockers: status === "RUNNING" ? [] : [{ code: "RESOURCE_LOCKED", taskId: other, taskTitle: "Otra tarea" }],
    steps: [{ stepId: "a", objective: "primero", state: "DONE", waitingOn: [] },
      { stepId: "b", objective: "segundo", state: "READY", waitingOn: [] }],
    holds: ["src/" + "carpeta-muy-larga-".repeat(8)],
    handovers: [{ at: "2026-01-02T03:04:05.000Z", to: "RUNNING", actorType: "USER", cause: "approved_start" }]
  });
  await context.route(origin + "/api/**", async (route) => {
    const request = route.request(), { pathname } = new URL(request.url());
    if (pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test Admin", role: "ADMIN" } } });
    if (pathname === "/api/dashboard") return route.fulfill({ json: { ...emptyDashboard,
      problems: { total: 1, blocked: 1, failed: 0, changesRequested: 0, items: [task()] } } });
    if (pathname === "/api/notifications") return route.fulfill({ json: { notifications: [], nextCursor: null } });
    if (pathname === `/api/tasks/${taskId}/review`) return route.fulfill({ json: {
      task: task(), repository: null, staging: null, commitSha: null, pullRequest: null, changes: null, report: null,
      decisions: [], stagingRun: null, agents, coordination: coordination(), migrations: { ids: [], undetermined: false },
      actions: { sendToStaging: { ...closed, commitSha: null }, approve: closed, requestChanges: closed, reject: closed,
        merge: closed, nextStep: status === "RUNNING" ? open : closed,
        discard: status === "BLOCKED" ? open : closed } } });
    if (request.method() === "POST") {
      posts.push([pathname, request.postDataJSON()]);
      status = pathname.endsWith("/next-step") ? "BLOCKED" : "REJECTED";
      return route.fulfill({ status: 202, json: {} });
    }
    return route.abort();
  });
  try {
    await page.goto(origin);
    await page.getByRole("link", { name: "Revisar Tarea en dos pasos" }).click();
    const panel = page.locator("section", { has: page.getByRole("heading", { name: "Agentes" }) });
    await panel.getByText("Arquitecto").waitFor();
    for (const text of ["Ahora toca: Desarrollador", "Pasos del plan", "Archivos reservados", "Relevos"]) {
      await panel.getByText(text).waitFor();
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await panel.getByRole("button", { name: "Ejecutar siguiente paso" }).click();
    assert.equal(posts.length, 0);
    await page.getByRole("button", { name: "Confirmar" }).click();
    await panel.getByRole("link", { name: "Otra tarea" }).waitFor();
    await panel.getByRole("button", { name: "Descartar tarea" }).click();
    await page.getByLabel("Motivo (obligatorio)").fill("ya no hace falta");
    await page.getByRole("button", { name: "Confirmar" }).click();
    await page.getByRole("status").filter({ hasText: "Tarea descartada" }).waitFor();
    assert.equal(posts[0][0], `/api/projects/${projectId}/tasks/${taskId}/next-step`);
    assert.equal(posts[1][0], "/api/control/commands");
    assert.deepEqual([posts[1][1].action, posts[1][1].targetId, posts[1][1].payload],
      ["DISCARD_TASK", taskId, { comment: "ya no hace falta" }]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("browser never shows a late response of another task", async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const slow = "77777777-7777-4777-8777-777777777777", current = "88888888-8888-4888-8888-888888888888";
  const closed = { allowed: false, reasons: ["TASK_NOT_IN_REVIEW"] };
  const view = (id, title) => ({
    task: { id, projectId: id, projectName: "Proyecto", title, status: "RUNNING", risk: "R1", criteria: [], objective: null },
    repository: null, staging: null, commitSha: null, pullRequest: null, changes: null, decisions: [], agents,
    report: { source: "VERIFIER_RUN", verdict: "REJECTED", commitSha: null, issuer: "modelo", issuedAt: null, reasons: ["CI_FAILED"],
      criteria: [{ id: "AC1", criterion: "Suma bien", verdict: "NOT_SATISFIED", reason: "resta" }], evidence: [] },
    actions: { approve: closed, requestChanges: closed, reject: closed, merge: closed }
  });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await context.route(origin + "/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test Admin", role: "ADMIN" } } });
    if (pathname === `/api/tasks/${slow}/review`) { await held; return route.fulfill({ json: view(slow, "Tarea lenta") }); }
    if (pathname === `/api/tasks/${current}/review`) return route.fulfill({ json: view(current, "Tarea actual") });
    return route.abort();
  });
  try {
    await page.goto(`${origin}/#revision/${slow}`);
    await page.getByText("Cargando revisión").waitFor();
    await page.evaluate((id) => { location.hash = `revision/${id}`; }, current);
    await page.getByRole("heading", { name: "Tarea actual" }).waitFor();
    await page.getByText("No cumplido").waitFor();
    const late = page.waitForResponse((response) => response.url().includes(slow));
    release();
    await (await late).finished();
    await page.waitForTimeout(200);
    assert.ok(await page.getByRole("heading", { name: "Tarea actual" }).isVisible());
  } finally { await context.close(); }
});

test("browser manages a provider credential at 375 px without showing it again", async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  const secret = "sk-disposable-browser-value-WXYZ";
  const calls = [], runtimeErrors = [];
  let configured = false;
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  await context.route(origin + "/api/**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test Admin", role: "ADMIN" } } });
    if (pathname === "/api/channels") return route.fulfill({ json: { enabled: [], projects: [], links: [] } });
    if (pathname === "/api/providers") return route.fulfill({ json: { providers: configured
      ? [{ provider: "openai", configured: true, lastFour: "WXYZ", updatedAt: "2026-01-02T03:04:05.000Z" }] : [] } });
    calls.push([request.method(), pathname]);
    if (pathname.endsWith("/test")) return route.fulfill({ status: 502, json: { ok: false, detail: "PROVIDER_HTTP_ERROR" } });
    configured = request.method() === "PUT";
    if (configured) assert.deepEqual(request.postDataJSON(), { apiKey: secret });
    return configured ? route.fulfill({ json: {} }) : route.fulfill({ status: 204 });
  });
  try {
    await page.goto(`${origin}/#ajustes`);
    const card = page.getByRole("article", { name: "OpenAI / Codex" });
    await card.getByLabel("Clave API").fill(secret);
    await card.getByRole("button", { name: "Guardar" }).click();
    await card.getByText(/Termina en ••••WXYZ/).waitFor();
    assert.equal(await card.getByLabel(/Nueva clave API/).inputValue(), "");
    assert.ok(!(await page.content()).includes(secret));
    await card.getByRole("button", { name: "Probar conexión" }).click();
    await card.getByRole("status").filter({ hasText: "La prueba falló" }).waitFor();
    await card.getByLabel(/Nueva clave API/).fill(secret);
    await card.getByRole("button", { name: "Reemplazar" }).click();
    await card.getByRole("status").filter({ hasText: "guardada" }).waitFor();
    page.once("dialog", (dialog) => dialog.accept());
    await card.getByRole("button", { name: "Eliminar" }).click();
    await card.getByText("Sin configurar").first().waitFor();
    assert.deepEqual(calls.map(([method]) => method), ["PUT", "POST", "PUT", "DELETE"]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.deepEqual(runtimeErrors, []);
  } finally { await context.close(); }
});

test("browser filters costs at 375 px, shows the project report and downloads the CSV", async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 800 }, acceptDownloads: true });
  const page = await context.newPage();
  const projectId = "11111111-1111-4111-8111-111111111111";
  const requests = [], errors = [];
  let mode = "ok";
  page.on("pageerror", (error) => errors.push(error.message));
  await context.route(origin + "/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test Admin", role: "ADMIN" } } });
    if (mode === "expired") return route.fulfill({ status: 401, json: { error: "UNAUTHENTICATED" } });
    assert.equal(route.request().headers()["x-jev-browser-session"], "1");
    requests.push(url.pathname + url.search);
    if (mode === "error") return route.fulfill({ status: 500, json: { error: "INTERNAL_ERROR" } });
    const selected = url.searchParams.get("projectId");
    const filled = selected || url.searchParams.get("groupBy") !== "project";
    if (url.pathname === "/api/costs") return route.fulfill({ json: {
      from: url.searchParams.get("from"), to: url.searchParams.get("to"), projectId: selected,
      total: filled ? 1 : 0, totals: filled ? [{ currency: "CHF", amount: "12.500000", events: 2 }] : [],
      items: filled ? [{ key: "m", label: "openai · modelo-con-un-nombre-muy-largo-para-movil", currency: "CHF",
        amount: "12.500000", events: 2 }] : [],
      budget: selected ? { currency: "CHF", timeZone: "Europe/Zurich", periods: [
        { period: "MONTH", periodStart: "2026-01-01", limitChf: 50, spentChf: 12.5, reservedChf: 0 }] } : null,
      projects: [{ id: projectId, name: "Proyecto de prueba" }]
    } });
    if (url.pathname === "/api/projects/" + projectId + "/report") return route.fulfill({ json: {
      generatedAt: "2026-01-02T03:04:05.000Z", project: { name: "Proyecto de prueba", status: "ACTIVE" },
      orders: [{ status: "PLANNED", count: 3 }], tasks: [{ status: "BLOCKED", count: 1 }],
      verifications: { signedTasks: 4, runs: [] }, deployments: []
    } });
    if (url.pathname === "/api/costs.csv") return route.fulfill({ contentType: "text/csv; charset=utf-8",
      body: '\ufeff"importe"\r\n"12.500000"\r\n' });
    return route.abort();
  });
  try {
    await page.goto(origin + "/#costes");
    await page.getByText("No hay costes en este rango.").waitFor();
    await page.getByRole("combobox", { name: "Proyecto" }).selectOption(projectId);
    await page.getByRole("combobox", { name: "Agrupar por" }).selectOption("model");
    await page.getByRole("button", { name: "Aplicar" }).click();
    await page.getByRole("row", { name: /Total CHF CHF 12\.50 2/ }).waitFor();
    await page.getByRole("heading", { name: "Informe de Proyecto de prueba" }).waitFor();
    await page.getByText("Tareas con verificación firmada: 4").waitFor();
    assert.ok(requests.some((r) => r.startsWith("/api/costs?groupBy=model&from=") && r.includes("projectId=" + projectId)));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    const [file] = await Promise.all([
      page.waitForEvent("download"), page.getByRole("button", { name: "Descargar CSV" }).click()
    ]);
    assert.match(file.suggestedFilename(), /^costes-.*\.csv$/);
    assert.equal(await readFile(await file.path(), "utf8"), '\ufeff"importe"\r\n"12.500000"\r\n');
    mode = "error";
    await page.getByRole("button", { name: "Aplicar" }).click();
    await page.getByRole("alert").filter({ hasText: "No se pudieron cargar los costes." }).waitFor();
    mode = "expired";
    await page.getByRole("button", { name: "Aplicar" }).click();
    await page.getByRole("status").filter({ hasText: "sesión ha caducado" }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("browser filters the quality matrix on the server, opens a requirement and reports errors, at 375 px", async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  const projectId = "11111111-1111-4111-8111-111111111111";
  const requests = [], errors = [];
  let mode = "ok";
  page.on("pageerror", (error) => errors.push(error.message));
  const absent = { status: "MISSING", nodeIds: [] };
  const entry = (key, state) => ({
    id: key, key, title: "Requisito-con-un-título-muy-largo-para-una-pantalla-de-móvil", state, verification: state,
    missing: ["goal", "code", "release"], criterionCoverage: "MISSING",
    links: {
      goal: absent, prd: absent, spec: { status: "PRESENT", nodeIds: [] }, adr: absent, roadmap: absent,
      task: { status: "PRESENT", nodeIds: ["t"] }, code: absent, test: { status: state, nodeIds: ["x"] },
      evidence: { status: state, nodeIds: [] }, release: absent
    }
  });
  const nodes = [{ id: "t", type: "TASK", label: "Tarea de prueba", state: "PRESENT" },
    { id: "x", type: "TEST", label: "TEST cmd:test", state: "FAILED", taskId: "t" }];
  const counts = { total: 2, VERIFIED: 1, UNVERIFIED: 0, MISSING: 0, FAILED: 1 };
  await context.route(origin + "/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test Admin", role: "ADMIN" } } });
    if (url.pathname === "/api/costs") return route.fulfill({ json: { projects: [{ id: projectId, name: "Proyecto de prueba" }] } });
    requests.push(url.pathname + url.search);
    if (mode === "large") return route.fulfill({ status: 422, json: { error: "GRAPH_TOO_LARGE" } });
    const state = url.searchParams.get("state");
    const next = url.searchParams.get("after");
    const requirements = state === "FAILED" ? [entry("R-2", "FAILED")] : state === "MISSING" ? []
      : next ? [entry("R-2", "FAILED")] : [entry("R-1", "VERIFIED")];
    return route.fulfill({ json: { requirements, nodes, counts, nextCursor: state === "ALL" && !next ? "R-1" : null } });
  });
  const narrow = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  try {
    await page.goto(origin + "/#calidad");
    await page.getByRole("button", { name: "R-1" }).waitFor();
    await page.getByText("Criterios de aceptación: sin demostrar.").first().waitFor();
    assert.equal(await narrow(), true);
    await page.getByRole("button", { name: "Página siguiente" }).click();
    await page.getByRole("button", { name: "R-2" }).waitFor();
    await page.getByRole("button", { name: "Fallidos (1)" }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Fallidos (1)", pressed: true }).waitFor();
    await page.getByRole("button", { name: "R-2" }).press("Enter");
    await page.getByText("Falta: Objetivo de negocio, Código, Entrega a producción.").waitFor();
    await page.getByRole("listitem").filter({ hasText: "TEST cmd:test Fallido" }).first().waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.id), "detail-title");
    assert.equal(await narrow(), true);
    // Changing the filter starts again from the first page.
    assert.equal(requests.at(-1), "/api/projects/" + projectId + "/requirement-trace?state=FAILED&limit=25");
    await page.getByRole("button", { name: "Ausentes (0)" }).click();
    await page.getByText("Ningún requisito en este estado.").waitFor();
    mode = "large";
    await page.getByRole("button", { name: "Todos (2)" }).click();
    await page.getByRole("alert").filter({ hasText: "máximo de 5000 elementos" }).waitFor();
    mode = "ok";
    await page.getByRole("button", { name: "Reintentar" }).click();
    await page.getByRole("button", { name: "R-1" }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("browser runs a command only after confirming what was shown, by keyboard, at 375 px", async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  const sent = [], errors = [];
  let executeStatus = 200;
  page.on("pageerror", (error) => errors.push(error.message));
  const proposal = { id: "33333333-3333-4333-8333-333333333333", fingerprint: "a".repeat(64), requiresConfirmation: true,
    summary: "Poner en pausa el proyecto «Espacore-con-un-nombre-muy-largo-sin-espacios-para-móvil»." };
  await context.route(origin + "/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test Admin", role: "ADMIN" } } });
    if (url.pathname === "/api/dashboard") return route.fulfill({ json: emptyDashboard });
    if (url.pathname === "/api/notifications") return route.fulfill({ json: { notifications: [], nextCursor: null } });
    const body = route.request().postDataJSON();
    sent.push([url.pathname, body]);
    if (url.pathname === "/api/commands/interpret") {
      if (body.text === "frase libre") return route.fulfill({ status: 503, json: { error: "INTENT_MODEL_NOT_CONFIGURED" } });
      if (body.text === "aprueba login") return route.fulfill({ json: { status: "SCREEN", message: "Se hace en revisión.",
        link: "#revision/44444444-4444-4444-8444-444444444444" } });
      return route.fulfill({ json: { status: "PROPOSAL", proposal } });
    }
    if (executeStatus !== 200) return route.fulfill({ status: executeStatus, json: { error: "STATE_CHANGED" } });
    return route.fulfill({ json: body.decision === "CANCEL" ? { status: "CANCELLED" }
      : { status: "EXECUTED", message: "Espacore: En pausa.", link: "#proyecto/11111111-1111-4111-8111-111111111111" } });
  });
  const narrow = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  try {
    await page.goto(origin);
    const box = page.getByRole("region", { name: "Órdenes" });
    const input = box.getByLabel("Orden en tus palabras");
    const order = async (text) => { await input.fill(text); await input.press("Enter"); };
    const confirm = box.getByRole("button", { name: "Confirmar" });

    await order("pausa Espacore");
    await box.getByText(proposal.summary).waitFor();
    assert.equal(sent.length, 1, "nothing runs before confirming");
    assert.equal(await narrow(), true);
    await box.getByRole("button", { name: "Cancelar" }).press("Enter");
    await box.getByText("Orden cancelada").waitFor();

    await order("pausa Espacore");
    await confirm.press("Enter");
    await box.getByText("Espacore: En pausa.").waitFor();
    assert.deepEqual(sent.at(-1), ["/api/commands/execute",
      { proposalId: proposal.id, fingerprint: proposal.fingerprint, decision: "CONFIRM" }]);

    executeStatus = 409;
    await order("pausa Espacore");
    await confirm.press("Enter");
    await box.getByRole("alert").filter({ hasText: "Algo ha cambiado" }).waitFor();
    await order("frase libre");
    await box.getByRole("alert").filter({ hasText: "no se ha gastado nada" }).waitFor();
    await order("aprueba login");
    await box.getByRole("link", { name: "Abrir la pantalla" }).waitFor();
    assert.equal(await confirm.count(), 0);
    assert.equal(await narrow(), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("browser manages two projects apart, drops late answers and keeps working when a source fails, at 375 px", async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  const espacore = "11111111-1111-4111-8111-111111111111", nuvurent = "22222222-2222-4222-8222-222222222222";
  const names = { [espacore]: "Espacore", [nuvurent]: "Nuvurent" };
  const errors = [], orders = [];
  let release, held = false, mode = "ok";
  page.on("pageerror", (error) => errors.push(error.message));
  const long = "-con-un-nombre-muy-largo-sin-espacios-para-una-pantalla-de-móvil";
  const overview = (id, offset) => {
    const name = names[id];
    const paged = (items, total = items.length) => ({ total, offset: 0, byStatus: total ? [{ status: "PLANNED", count: total }] : [], items });
    return {
      generatedAt: "2026-01-02T03:04:05.000Z", project: { id, name, status: "ACTIVE" }, canCreateOrder: true, canSetBudget: true,
      budget: { state: "OK", policy: null, timeZone: "Europe/Zurich", daySpentChf: 0, dayReservedChf: 0,
        monthSpentChf: 1, monthReservedChf: 0 },
      orders: paged([{ id: "o", objective: `Orden de ${name}${long}`, status: "PLANNED", priority: "NORMAL",
        updatedAt: "2026-01-02T03:04:05.000Z" }]),
      tasks: { ...paged([{ id, title: offset ? `Tarea antigua de ${name}` : `Tarea de ${name}`, status: "BLOCKED", risk: "R1",
        updatedAt: "2026-01-02T03:04:05.000Z" }], 21), offset },
      github: { repositories: { total: 1, items: [{ id: "r", fullName: `${name}/app${long}`, role: "backend",
        defaultBranch: "main", stagingBranch: "staging", connected: false }] },
        branches: { total: 1, offset: 0, items: [{ taskId: id, title: `Tarea de ${name}`, repository: `${name}/app`,
          branch: `feat/${name}${long}`, merged: true, pullRequest: { number: 7, url: `https://github.com/${name}/app/pull/7` } }] } },
      agents: name === "Nuvurent" ? null : paged([])
    };
  };
  await context.route(origin + "/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test Admin", role: "ADMIN" } } });
    if (url.pathname === "/api/dashboard") return route.fulfill({ json: { ...emptyDashboard, projects: { total: 2, active: 2,
      withoutBudget: 2, items: Object.entries(names).map(([id, name]) => ({ id, name, status: "ACTIVE", openOrders: 0,
        runningTasks: 0, problemTasks: 0, pendingApprovals: 0, budget: { state: "NO_POLICY", policy: null, daySpentChf: 0,
          dayReservedChf: 0, monthSpentChf: 0, monthReservedChf: 0 } })) } } });
    if (url.pathname === "/api/notifications") return route.fulfill({ json: { notifications: [], nextCursor: null } });
    if (url.pathname === "/api/costs") return route.fulfill({ json: { from: "2026-01-01", to: "2026-01-02",
      projectId: url.searchParams.get("projectId"), total: 0, totals: [], items: [], budget: null,
      projects: Object.entries(names).map(([id, name]) => ({ id, name })) } });
    if (url.pathname.endsWith("/report")) return route.fulfill({ json: { generatedAt: "2026-01-02T03:04:05.000Z",
      project: { name: names[url.pathname.split("/")[3]], status: "ACTIVE" }, orders: [], tasks: [],
      verifications: { signedTasks: 0, runs: [] }, deployments: [] } });
    const id = url.pathname.split("/")[3] ?? url.searchParams.get("projectId");
    if (url.pathname.endsWith("/pending-orders")) return route.fulfill({ json: { developerRunner: true, offset: 0, total: 0, items: [] } });
    if (url.pathname.endsWith("/intake")) {
      orders.push([id, route.request().postDataJSON()]);
      return route.fulfill({ status: 409, json: { error: "BUDGET_POLICY_REQUIRED", message: "no budget" } });
    }
    if (url.pathname.endsWith("/overview")) {
      // The first answer of Espacore is held until another project is on screen.
      if (id === espacore && !held) { held = true; await new Promise((resolve) => { release = resolve; }); }
      if (mode === "gone") return route.fulfill({ status: 404, json: { error: "NOT_FOUND" } });
      return route.fulfill({ json: overview(id, Number(url.searchParams.get("tasksOffset"))) });
    }
    if (url.pathname.endsWith("/requirement-trace")) {
      return id === nuvurent ? route.fulfill({ status: 500, json: { error: "INTERNAL_ERROR" } })
        : route.fulfill({ json: { requirements: [], nodes: [], nextCursor: null,
          counts: { total: 3, VERIFIED: 1, UNVERIFIED: 2, MISSING: 0, FAILED: 0 } } });
    }
    if (url.pathname === "/api/audit") {
      return id === nuvurent ? route.fulfill({ status: 403, json: { error: "FORBIDDEN" } })
        : route.fulfill({ json: { nextCursor: null, events: [{ id: "a", createdAt: "2026-01-02T03:04:05.000Z",
          actorType: "USER", action: "order.of.espacore", result: "SUCCESS" }] } });
    }
    return route.abort();
  });
  const narrow = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  try {
    await page.goto(origin);
    await page.getByRole("link", { name: "Espacore" }).press("Enter");
    await page.getByRole("status").filter({ hasText: "Cargando proyecto" }).waitFor();
    await page.evaluate((id) => { window.location.hash = `#proyecto/${id}`; }, nuvurent);
    await page.getByRole("heading", { name: "Nuvurent", exact: true }).waitFor();
    const late = page.waitForResponse((response) => response.url().includes(`${espacore}/overview`));
    release();
    await late;
    await page.getByText("No se pudieron cargar los requisitos.").waitFor();
    await page.getByText("Tu rol no puede ver la actividad").waitFor();
    await page.getByRole("region", { name: "Agentes" }).getByText("No se pudo cargar esta sección.").waitFor();
    await page.getByRole("heading", { name: "Tarea de Nuvurent" }).waitFor();
    assert.equal(await page.getByText(/espacore/i).count(), 0);
    assert.equal(await narrow(), true);

    await page.evaluate((id) => { window.location.hash = `#proyecto/${id}`; }, espacore);
    await page.getByRole("heading", { name: "Espacore", exact: true }).waitFor();
    await page.getByText("order.of.espacore").waitFor();
    await page.getByRole("region", { name: /Requisitos y calidad/ }).getByText("(3)").waitFor();
    assert.equal(await page.getByText(/nuvurent/i).count(), 0);
    assert.equal(await page.getByRole("link", { name: "PR #7" }).getAttribute("href"), "https://github.com/Espacore/app/pull/7");
    await page.getByRole("button", { name: "Siguientes tareas" }).press("Enter");
    await page.getByRole("heading", { name: "Tarea antigua de Espacore" }).waitFor();
    await page.getByText("Crear orden").first().click();
    await page.getByLabel("Objetivo").fill("Nueva orden");
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Crear orden" }).click();
    await page.getByRole("alert").filter({ hasText: "no tiene presupuesto" }).waitFor();
    assert.deepEqual(orders, [[espacore, { text: "Nueva orden" }]]);
    assert.equal(await narrow(), true);

    await page.getByRole("link", { name: "Abrir Calidad de este proyecto" }).click();
    await page.getByRole("heading", { name: "Calidad" }).waitFor();
    assert.equal(await page.getByRole("combobox", { name: "Proyecto" }).inputValue(), espacore);
    await page.goto(`${origin}/#costes/${nuvurent}`);
    await page.getByRole("heading", { name: "Informe de Nuvurent" }).waitFor();
    assert.equal(await page.getByRole("combobox", { name: "Proyecto" }).inputValue(), nuvurent);

    mode = "gone";
    await page.goto(`${origin}/#proyecto/${nuvurent}`);
    await page.getByRole("alert").filter({ hasText: "No se encontró el proyecto." }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("browser creates an order with files and links by role and offers the download of an attachment, at 375 px", async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  const projectId = "11111111-1111-4111-8111-111111111111", orderId = "22222222-2222-4222-8222-222222222222";
  const imageId = "33333333-3333-4333-8333-333333333333";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
  const long = "captura-con-un-nombre-muy-largo-sin-espacios-para-una-pantalla-de-móvil.png";
  const posts = [], errors = [];
  let refuse = true;
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", (dialog) => dialog.accept());
  const none = { total: 0, offset: 0, byStatus: [], items: [] };
  await context.route(origin + "/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test Admin", role: "ADMIN" } } });
    if (pathname.endsWith("/overview")) return route.fulfill({ json: {
      generatedAt: "2026-01-02T03:04:05.000Z", project: { id: projectId, name: "Espacore", status: "ACTIVE" },
      canCreateOrder: true, canSetBudget: false, budget: null, tasks: none, github: null, agents: null,
      orders: { total: 1, offset: 0, byStatus: [{ status: "PLANNED", count: 1 }], items: [{ id: orderId, objective: "Con adjuntos",
        status: "PLANNED", priority: "NORMAL", attachments: 2, updatedAt: "2026-01-02T03:04:05.000Z" }] } } });
    if (pathname.endsWith("/requirement-trace")) return route.fulfill({ json: { requirements: [], nodes: [], nextCursor: null,
      counts: { total: 0, VERIFIED: 0, UNVERIFIED: 0, MISSING: 0, FAILED: 0 } } });
    if (pathname === "/api/audit") return route.fulfill({ json: { events: [], nextCursor: null } });
    if (pathname.endsWith("/intake")) {
      posts.push(route.request().postDataJSON());
      return refuse ? route.fulfill({ status: 400, json: { error: "INVALID_INTAKE", failures: ["style_reference_required"] } })
        : route.fulfill({ status: 201, json: {} });
    }
    if (pathname.endsWith("/attachments")) return route.fulfill({ json: { intakeType: "UI_REFERENCE_REDESIGN",
      targetArea: "home.hero", attachments: [
        { id: imageId, kind: "SCREENSHOT", role: "CURRENT_BASE", source: "upload://x", filename: long, mimeType: "image/png", sizeBytes: png.length },
        { id: "l", kind: "LINK", role: "STYLE_REFERENCE", source: "https://example.test/ref", filename: null, mimeType: null, sizeBytes: 0 }
      ] } });
    if (pathname.endsWith("/content")) return route.fulfill({ body: png, headers: { "Content-Type": "image/png",
      "Content-Disposition": 'attachment; filename="c.png"' } });
    return route.abort();
  });
  const narrow = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  try {
    await page.goto(`${origin}/#proyecto/${projectId}`);
    await page.getByText("Crear orden").first().click();
    await page.getByLabel("Objetivo").fill("Como la referencia");
    await page.getByLabel("Tipo de pedido").selectOption("UI_REFERENCE_REDESIGN");
    await page.getByLabel("Sección o componente a cambiar").fill("home.hero");
    await page.getByLabel(/Añadir archivos/).setInputFiles({ name: long, mimeType: "image/png", buffer: png });
    await page.getByRole("button", { name: "Añadir enlace" }).press("Enter");
    await page.getByLabel("Dirección https").fill("https://example.test/ref");
    const create = page.getByRole("button", { name: "Crear orden" });
    await create.click();
    assert.equal(posts.length, 0, "every attachment needs a role chosen by the person");
    const roles = page.getByLabel("Para qué sirve");
    await roles.nth(0).selectOption("CURRENT_BASE");
    await roles.nth(1).selectOption("STYLE_REFERENCE");
    await page.getByLabel("Tipo de imagen").selectOption("SCREENSHOT");
    assert.equal(await narrow(), true);
    await create.click();
    await page.getByRole("alert").filter({ hasText: "referencia de estilo" }).waitFor();
    assert.deepEqual(posts[0], { text: "Como la referencia", intakeType: "UI_REFERENCE_REDESIGN", targetArea: "home.hero",
      attachments: [
        { kind: "SCREENSHOT", role: "CURRENT_BASE", filename: long, contentBase64: png.toString("base64") },
        { kind: "LINK", role: "STYLE_REFERENCE", url: "https://example.test/ref" }
      ] });
    refuse = false;
    await create.click();
    await page.getByRole("status").filter({ hasText: "Orden creada." }).waitFor();
    assert.equal(await roles.count(), 0);

    await page.getByText("Adjuntos (2)").press("Enter");
    await page.getByRole("img", { name: `Vista previa de ${long}` }).waitFor();
    assert.equal(await page.getByRole("link", { name: "https://example.test/ref" }).getAttribute("rel"), "noreferrer noopener");
    // The server's Content-Disposition is tested by the API suite; a routed response cannot drive a real download.
    const link = page.getByRole("link", { name: `Descargar ${long}` });
    assert.equal(await link.getAttribute("href"), `/api/projects/${projectId}/attachments/${imageId}/content`);
    assert.equal(await link.getAttribute("download"), long);
    assert.equal(await narrow(), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("browser reviews a document: hostile text stays text, comment by selection, decision, staleness and impact, at 375 px", async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  const projectId = "11111111-1111-4111-8111-111111111111", id = "document:22222222-2222-4222-8222-222222222222";
  const hostile = "# PRD\n<img src=x onerror=alert(1)> <script>alert(2)</script>\n[enlace](javascript:alert(3))\n" + "a".repeat(120);
  const posts = [], errors = [], dialogs = [];
  let decided = false, resolved = false;
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", (dialog) => { dialogs.push(dialog.message()); return dialog.accept(); });
  const at = "2026-01-02T03:04:05.000Z";
  await context.route(origin + "/api/**", async (route) => {
    const request = route.request(), url = new URL(request.url());
    if (url.pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test Admin", role: "ADMIN" } } });
    if (request.method() === "POST") {
      posts.push([url.pathname.split(projectId)[1], request.postDataJSON()]);
      if (url.pathname.endsWith("/comments")) return route.fulfill({ status: 400, json: { error: "SELECTOR_NOT_FOUND" } });
      if (url.pathname.endsWith("/decisions")) decided = true;
      if (url.pathname.endsWith("/resolution")) resolved = true;
      return route.fulfill({ status: 201, json: {} });
    }
    if (url.pathname.endsWith("/artifacts")) return route.fulfill({ json: { project: "Espacore", canWrite: true, canDecide: true,
      artifacts: [{ artifact_id: id, kind: "PRD", title: "PRD de pagos", revision: 2, updatedAt: at, decision: "APPROVE",
        stale: true, decisionRevision: 1, unresolvedComments: 0 }],
      impacts: [{ impact_id: "i1", taskId: projectId, taskTitle: "Cobro con tarjeta", severity: "CRITICAL", blocking: !resolved,
        createdAt: at, createdBy: "Dev", outcome: resolved ? "ACCEPTED" : null, reason: resolved ? "Va después" : null,
        resolvedBy: resolved ? "Test Admin" : null, document: { affected_artifacts: ["SPEC"], required_updates: ["SPEC"],
          optional_updates: [], no_change_rationale: [], trace_links: [], drift_findings: [] } }],
      tasks: [{ id: projectId, title: "Cobro con tarjeta", status: "AWAITING_HUMAN", documentation: "BLOCKING" },
        { id: "t2", title: "Otra tarea", status: "PLANNED", documentation: "NOT_EVALUATED" }] } });
    if (url.pathname.includes("/artifacts/")) return route.fulfill({ json: {
      artifact: { artifact_id: id, kind: "PRD", title: "PRD de pagos", latestRevision: 2 }, canWrite: true, canDecide: true,
      revision: 2, content: hostile, content_sha256: "a".repeat(64),
      revisions: [{ revision: 1, createdAt: at, author: "Dev" }, { revision: 2, createdAt: at, author: "Dev" }],
      review: { decision: decided ? "REQUEST_CHANGES" : "PENDING" }, comments: [],
      decisions: [{ revision: 1, decision: "APPROVE", reason: "", decidedBy: "Test Admin", createdAt: at, stale: true }] } });
    return route.abort();
  });
  const narrow = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  try {
    await page.goto(`${origin}/#documentos/${projectId}`);
    await page.getByText("Bloquea la entrega").first().waitFor();
    await page.getByText("Estado por tarea").click();
    await page.getByText("Sin evaluar", { exact: true }).waitFor();
    await page.getByText("Desfasado: la decisión era de la revisión 1").waitFor();
    assert.equal(await narrow(), true);

    await page.getByRole("button", { name: "PRD de pagos" }).press("Enter");
    const content = page.getByLabel("Contenido de la revisión 2");
    await content.waitFor();
    assert.equal(await content.textContent(), hostile);
    assert.equal(await page.locator("pre img, pre script, pre a").count(), 0);
    await page.getByText("ya no vigente").waitFor();
    assert.equal(await narrow(), true);

    await page.getByText("Comentar un fragmento").click();
    await content.evaluate((node) => window.getSelection().selectAllChildren(node));
    await page.getByRole("button", { name: "Usar el texto seleccionado" }).click();
    const quoted = page.getByLabel("Fragmento citado (tal como aparece)");
    assert.equal(await quoted.inputValue(), hostile);
    await quoted.fill("no está");
    await page.getByLabel("Comentario", { exact: true }).fill("Falta el efectivo");
    await page.getByRole("button", { name: "Comentar", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "no aparece tal cual" }).waitFor();
    // A refused write keeps what was typed.
    assert.equal(await page.getByLabel("Comentario", { exact: true }).inputValue(), "Falta el efectivo");

    await page.getByRole("button", { name: "Pedir cambios" }).click();
    await page.getByRole("alert").filter({ hasText: "Escribe el motivo." }).waitFor();
    await page.getByLabel("Motivo (obligatorio para pedir cambios o rechazar)").fill("Falta el efectivo");
    await page.getByRole("button", { name: "Pedir cambios" }).click();
    await page.getByRole("status").filter({ hasText: "Decisión registrada." }).waitFor();
    await page.getByRole("button", { name: "Aprobar" }).waitFor({ state: "detached" });

    await page.getByText("Resolver o aceptar").click();
    await page.getByLabel("Cómo se cierra").selectOption("ACCEPTED");
    await page.locator('textarea[name="reason"]').first().fill("Va después");
    await page.getByRole("button", { name: "Guardar", exact: true }).click();
    await page.getByText("Aceptado", { exact: true }).waitFor();

    assert.equal(dialogs.length, 1);
    assert.deepEqual(posts, [
      [`/artifacts/${id}/comments`, { revision: 2, sha256: "a".repeat(64), selector: "no está", text: "Falta el efectivo" }],
      [`/artifacts/${id}/decisions`, { revision: 2, sha256: "a".repeat(64), decision: "REQUEST_CHANGES", reason: "Falta el efectivo" }],
      ["/documentation-impacts/i1/resolution", { outcome: "ACCEPTED", reason: "Va después" }]
    ]);
    assert.deepEqual(errors, []);
    assert.equal(await narrow(), true);
  } finally { await context.close(); }
});

test("browser shows skill health without inventing zeros and candidates with contradictions, by keyboard, at 375 px", async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  const projectId = "11111111-1111-4111-8111-111111111111";
  const errors = [], writes = [];
  let mode = "ok";
  page.on("pageerror", (error) => errors.push(error.message));
  const skill = {
    skill_id: "verifier", subject: "AGENT_ROLE", activation_count: 3, successful_activations: 2, false_activations: null,
    missed_activations: null, verifier_failure_rate: null, correction_rate: null, average_cost: 0.5, average_latency_ms: 2000,
    overlap_score: null, freshness: "2026-01-02T03:04:05.000Z", evidence: ["task_run:abc"]
  };
  const answers = {
    "skill-health": { skills: [skill] },
    "learning-candidates": { truncated: false, candidates: [{
      candidate_id: "l1", version: 2, kind: "PATTERN", scope: "PROJECT", statement: "Aprendizaje-<b>con</b>-un-texto-muy-largo-para-el-móvil",
      confidence: 0.3, evidence: ["visto dos veces"], contradictions: ["una vez no ocurrió"], source_events: ["task_run:abc"],
      status: "CANDIDATE", reason: "nueva contradicción"
    }] },
    "improvement-candidates": { truncated: false, candidates: [{
      candidate_id: "i1", problem: "Falla a menudo", evidence: ["task_run:abc"], improvement_type: "SKILL", proposed_change: "Cambiar",
      expected_benefit: "Menos fallos", risk: "R1", affected_contracts: [], rollback_concept: "Revertir", evaluation_plan: "Comparar"
    }] }
  };
  const arm = { measured: 1, quality: 0.5, safety_passed: 1, cost_chf: 0.001, latency_ms: 10, corrections: 1, completed: 1 };
  const release = {
    declaredRisk: "R1", stage: "REVIEWED", latestReportId: "e1", events: [{ seq: 1, stage: "REVIEWED", automatic: false,
      details: { note: "leída" }, createdAt: "2026-01-02T03:04:05.000Z" }],
    evaluations: [{ id: "e1", phase: "BENCHMARK", corpusVersion: "v1", baselineInstructions: "<img src=x>", candidateInstructions: "nuevas",
      maxCostChf: 1, jobStatus: "SUCCEEDED", sha256: "f".repeat(64), createdAt: "2026-01-02T03:04:05.000Z",
      report: { verdict: "PASS", regressions: [], wins: ["S1:quality"], uncertainty: [],
        aggregate_metrics: { baseline: arm, candidate: { ...arm, quality: 1, cost_chf: null }, worsened: ["S1:latency"], scenarios: 1, model: "openai:m" } } }],
    corpora: [{ corpusVersion: "v1" }], tasks: [{ id: "t1", title: "Tarea" }], evaluate: { allowed: true, reason: null },
    actions: [{ stage: "APPROVED_FOR_CANARY", allowed: true, reason: null }, { stage: "REJECTED", allowed: true, reason: null }]
  };
  const posted = [];
  await context.route(origin + "/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() !== "GET") {
      writes.push(url.pathname);
      posted.push(route.request().postDataJSON());
      return route.fulfill({ status: 400, json: { error: "NO_INDEPENDENT_APPROVER" } });
    }
    if (url.pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test Admin", role: "ADMIN" } } });
    if (url.pathname === "/api/costs") return route.fulfill({ json: { projects: [{ id: projectId, name: "Proyecto de prueba" }] } });
    if (url.pathname.endsWith("/release")) return route.fulfill({ json: release });
    if (mode === "expired") return route.fulfill({ status: 401, json: { error: "UNAUTHENTICATED" } });
    if (mode === "broken") return route.fulfill({ status: 500, json: { error: "INTERNAL_ERROR" } });
    return route.fulfill({ json: answers[url.pathname.split("/").pop()] });
  });
  try {
    await page.goto(`${origin}/#aprendizaje`);
    await page.getByRole("heading", { name: "Aprendizaje", exact: true }).waitFor();
    const health = page.getByRole("region", { name: "Salud por habilidad o rol" });
    await health.getByText("Activaciones: 3").waitFor();
    await health.getByText("Activaciones perdidas: sin datos").waitFor();
    assert.equal(await health.getByText("Activaciones perdidas: 0").count(), 0);
    await page.getByText("Con contradicciones: no está confirmado.").waitFor();
    const summary = page.locator("summary", { hasText: "Evidencia y contradicciones" });
    await summary.focus();
    await page.keyboard.press("Enter");
    await page.getByText("una vez no ocurrió").waitFor();
    await page.locator("summary", { hasText: "Detalle y evidencia" }).click();
    await page.getByText("Comparar").waitFor();
    // Candidate text is text, and the page never scrolls sideways on a phone.
    assert.equal(await page.locator("h3 b").count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    assert.deepEqual(writes, []);

    // PLT-046/047: comparison, state, allowed actions and the reason of a refusal.
    await page.locator("summary", { hasText: "Evaluación y promoción" }).focus();
    await page.keyboard.press("Enter");
    await page.getByText("Estado: Revisada: pendiente de pruebas y aprobación").waitFor();
    await page.getByRole("row", { name: "Coste 0.0010 CHF sin datos" }).waitFor();
    await page.getByText("Empeora: S1:latency").waitFor();
    await page.getByText("riesgo R4 (la propuesta declaraba R1)").waitFor();
    await page.getByLabel("Acepto lo que empeora según el último informe").check();
    await page.getByRole("button", { name: "Aprobar para canario" }).click();
    await page.getByRole("alert").filter({ hasText: "no tiene otro administrador" }).waitFor();
    assert.deepEqual(posted, [{ stage: "APPROVED_FOR_CANARY", reportId: "e1", acknowledgeWorsening: true }]);
    assert.equal(await page.locator("p img").count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    mode = "broken";
    await page.reload();
    await page.getByRole("alert").filter({ hasText: "No se pudo cargar el aprendizaje." }).waitFor();
    mode = "expired";
    await page.getByRole("button", { name: "Reintentar" }).click();
    await page.getByRole("status").filter({ hasText: "sesión ha caducado" }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("browser compares a visual task with staging, pays for an image only on confirm, accepts and applies it, at 375 px", async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  const taskId = "77777777-7777-4777-8777-777777777777", projectId = "11111111-1111-4111-8111-111111111111";
  const original = "88888888-8888-4888-8888-888888888888", assetId = "99999999-9999-4999-8999-999999999999";
  const handoffId = "66666666-6666-4666-8666-666666666666";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  const errors = [], posts = [];
  let asset = null, refused = true;
  page.on("pageerror", (error) => errors.push(error.message));
  const open = { allowed: true, reasons: [] }, blocked = { allowed: false, reasons: ["VISUAL_STAGING_REQUIRED"] };
  const view = () => ({
    task: { id: taskId, projectId, projectName: "Proyecto", title: "Tarea visual", status: "RUNNING", risk: "R1",
      criteria: [], objective: null },
    repository: { id: "22222222-2222-4222-8222-222222222222", fullName: "demo/repo" },
    staging: { id: "55555555-5555-4555-8555-555555555555", status: "READY", url: "https://staging.example.test",
      revision: "c".repeat(40), createdAt: "2026-01-02T03:04:05.000Z", environment: "staging", newerRevision: null, stages: null },
    commitSha: "b".repeat(40), pullRequest: null, changes: null, report: null, decisions: [], agents,
    migrations: { ids: [], undetermined: false }, canJustify: true, canWrite: true,
    visual: { workType: "IMAGE_REPLACEMENT", targetArea: "home.hero", canGenerate: true,
      attachments: [
        { id: original, kind: "IMAGE", role: "EDIT_TARGET", source: "upload://x", filename: "hero.png", mimeType: "image/png" },
        { id: taskId, kind: "SCREENSHOT", role: "STYLE_REFERENCE", source: "upload://y", filename: "ref.png", mimeType: "image/png" }
      ],
      assets: asset ? [asset] : [], handoffs: [{ id: handoffId, stepId: "a", authorizedResources: ["public"] }] },
    actions: { approve: blocked, requestChanges: open, reject: open, merge: { allowed: false, reasons: ["TASK_NOT_APPROVED"] } }
  });
  await context.route(origin + "/api/**", async (route) => {
    const request = route.request(), pathname = new URL(request.url()).pathname;
    if (pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test Admin", role: "ADMIN" } } });
    if (pathname === "/api/dashboard") return route.fulfill({ json: { ...emptyDashboard, approvals: { total: 1, items: [{
      id: taskId, projectId, projectName: "Proyecto", title: "Tarea visual", status: "RUNNING", risk: "R1",
      updatedAt: "2026-01-02T03:04:05.000Z" }] } } });
    if (pathname === "/api/notifications") return route.fulfill({ json: { notifications: [], nextCursor: null } });
    if (pathname === `/api/tasks/${taskId}/review`) return route.fulfill({ json: view() });
    if (pathname.endsWith("/content")) return route.fulfill({ contentType: "image/png", body: png });
    if (request.method() === "POST") {
      posts.push([pathname, request.postDataJSON()]);
      if (pathname.endsWith("/visual-assets")) {
        if (refused) { refused = false; return route.fulfill({ status: 503, json: { error: "IMAGE_MODEL_NOT_CONFIGURED" } }); }
        asset = { id: assetId, sourceAttachmentId: original, provider: "openai", model: "img", instructions: "", costChf: 0.041,
          mimeType: "image/png", width: 1, height: 1, createdAt: "2026-01-02T03:04:05.000Z", decision: null, appliedPath: null, finishHandoffId: null };
      } else if (pathname.endsWith("/decision")) asset = { ...asset, decision: "ACCEPTED" };
      else asset = { ...asset, appliedPath: "public/hero.png", finishHandoffId: request.postDataJSON().complete ? null : handoffId };
      return route.fulfill({ status: 201, json: {} });
    }
    return route.abort();
  });
  try {
    await page.goto(origin);
    await page.getByRole("link", { name: "Revisar Tarea visual" }).click();
    const panel = page.getByRole("region", { name: "Revisión visual" });
    await panel.getByRole("img", { name: "Original a editar o sustituir: hero.png" }).waitFor();
    await panel.getByRole("img", { name: "Referencia de estilo: ref.png" }).waitFor();
    assert.equal(await panel.getByRole("link", { name: /Abrir staging para comparar/ }).getAttribute("href"),
      "https://staging.example.test");
    await panel.getByText("home.hero").waitFor();
    await page.getByText("Es un pedido visual: hace falta un despliegue").waitFor();

    const generate = panel.getByRole("button", { name: "Generar imagen" });
    page.once("dialog", (dialog) => dialog.dismiss());
    await generate.click();
    assert.equal(posts.length, 0);
    page.on("dialog", (dialog) => dialog.accept());
    await generate.click();
    await panel.getByRole("alert").filter({ hasText: "está apagada" }).waitFor();
    await generate.click();
    await panel.getByRole("img", { name: "Imagen generada 1" }).waitFor();
    assert.deepEqual(posts[1][1], { sourceAttachmentId: original, instructions: "", size: "1024x1024", format: "png" });
    await panel.getByRole("button", { name: "Aceptar Resultado 1" }).click();
    await panel.getByLabel("Ruta del archivo en el repositorio").fill("public/hero.png");
    await panel.getByRole("button", { name: "Aplicar a la rama Resultado 1" }).press("Enter");
    await panel.getByText("public/hero.png", { exact: true }).waitFor();
    assert.deepEqual(posts.at(-1), [`/api/projects/${projectId}/visual-assets/${assetId}/apply`,
      { handoffId, path: "public/hero.png", complete: false }]);
    // Applied without finishing: finishing is still one click away and applies nothing new.
    const finish = panel.getByRole("button", { name: "enviar a verificación Resultado 1" });
    await finish.press("Enter");
    await finish.waitFor({ state: "detached" });
    assert.deepEqual(posts.at(-1)[1], { handoffId, path: "public/hero.png", complete: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("browser links and unlinks a messaging channel from settings, at 375 px", async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  const projectId = "11111111-1111-4111-8111-111111111111", linkId = "22222222-2222-4222-8222-222222222222";
  const name = "Proyecto-con-un-nombre-muy-largo-sin-espacios-para-una-pantalla-de-móvil";
  const sent = [], errors = [];
  let linked = false;
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", (dialog) => dialog.accept());
  await context.route(origin + "/api/**", async (route) => {
    const request = route.request(), { pathname } = new URL(request.url());
    if (pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test Admin", role: "ADMIN" } } });
    if (pathname === "/api/providers") return route.fulfill({ json: { providers: [] } });
    if (pathname === "/api/channels") return route.fulfill({ json: { enabled: ["TELEGRAM", "WHATSAPP"],
      projects: [{ id: projectId, name }], links: linked
        ? [{ id: linkId, channel: "TELEGRAM", endsWith: "4001", projectName: name, createdAt: "2026-01-02T03:04:05.000Z" }] : [] } });
    sent.push([request.method(), pathname, request.postDataJSON()]);
    if (pathname === "/api/channels/link-codes") return route.fulfill({ status: 201,
      json: { code: "ABCDEFGH23", expiresAt: "2026-01-02T03:14:05.000Z" } });
    if (pathname === `/api/channels/links/${linkId}`) { linked = false; return route.fulfill({ status: 204 }); }
    return route.abort();
  });
  const narrow = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  try {
    await page.goto(origin + "/#ajustes");
    const section = page.getByRole("region", { name: "Telegram y WhatsApp" });
    await section.getByText("No tienes ninguna cuenta vinculada.").waitFor();
    await section.getByLabel("Proyecto por defecto").selectOption(projectId);
    await section.getByRole("button", { name: "Generar código de vínculo" }).press("Enter");
    await section.getByRole("status").getByText("vincular ABCDEFGH23").waitFor();
    assert.equal(await narrow(), true);
    linked = true;
    await section.getByRole("button", { name: "Actualizar lista" }).press("Enter");
    await section.getByRole("button", { name: "Desvincular Telegram" }).press("Enter");
    await section.getByText("No tienes ninguna cuenta vinculada.").waitFor();
    assert.equal(await narrow(), true);
    assert.deepEqual(sent, [
      ["POST", "/api/channels/link-codes", { channel: "TELEGRAM", projectId }],
      ["DELETE", `/api/channels/links/${linkId}`, null]
    ]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("browser shows adaptive state and blocks with their links, unmeasured as 'sin datos', by keyboard, at 390 px", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const projectId = "11111111-1111-4111-8111-111111111111", taskId = "23232323-2323-4232-8232-232323232323";
  const long = "nombre-muy-largo-sin-espacios-".repeat(5);
  const errors = [], writes = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const none = { total: 0, offset: 0, byStatus: [], items: [] };
  const state = { intentDepth: "L2", blueprintRevision: 2, context: { state: "BLOCKED", reason: `REQUIRED_MISSING: ${long}` },
    workflow: { version: 1, budgetClass: "DEEP", steps: ["ground_sources"], gates: ["no_direct_main_write"], evidence: [long] },
    hygiene: null, blockers: ["CONTEXT_BLOCKED"] };
  await context.route(origin + "/api/**", async (route) => {
    const request = route.request(), { pathname } = new URL(request.url());
    if (request.method() !== "GET") writes.push(pathname);
    if (pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test", role: "DEVELOPER" } } });
    if (pathname === "/api/dashboard") return route.fulfill({ json: { ...emptyDashboard, adaptive: { total: 1, items: [
      { kind: "CONTEXT_BLOCKED", projectId, projectName: "Espacore", taskId, title: `Tarea ${long}` }] } } });
    if (pathname === "/api/notifications") return route.fulfill({ json: { nextCursor: null, notifications: [{ id: "n", projectId,
      taskId: null, kind: "CRITICAL_FAILURE", severity: "CRITICAL", target: { type: "PROJECT", id: projectId },
      title: "Improvement rolled back", createdAt: "2026-01-02T03:04:05.000Z" }] } });
    if (pathname === "/api/costs") return route.fulfill({ json: { projects: [{ id: "other", name: "Otro" }, { id: projectId, name: "Espacore" }] } });
    if (pathname.endsWith("/overview")) return route.fulfill({ json: {
      generatedAt: "2026-01-02T03:04:05.000Z", project: { id: projectId, name: "Espacore", status: "ACTIVE" },
      canCreateOrder: false, canSetBudget: false, budget: null, orders: none, github: null, agents: none,
      tasks: { total: 1, offset: 0, byStatus: [{ status: "READY", count: 1 }],
        items: [{ id: taskId, title: `Tarea ${long}`, status: "READY", risk: "R1", updatedAt: "2026-01-02T03:04:05.000Z" }] },
      adaptive: { [taskId]: state }, hygiene: { latest: null } } });
    if (pathname.endsWith("/requirement-trace")) return route.fulfill({ json: { requirements: [], nodes: [], nextCursor: null,
      counts: { total: 0, VERIFIED: 0, UNVERIFIED: 0, MISSING: 0, FAILED: 0 } } });
    if (pathname === "/api/audit") return route.fulfill({ json: { events: [], nextCursor: null } });
    if (pathname.endsWith("/skill-health")) return route.fulfill({ json: { skills: [
      { skill_id: long, activation_count: null, benchmark_status: "NOT_RUN", evidence: [], freshness: null,
        ...Object.fromEntries(["successful_activations", "false_activations", "missed_activations", "verifier_failure_rate",
          "correction_rate", "average_cost", "average_latency_ms", "overlap_score"].map((key) => [key, null])) }] } });
    if (pathname.endsWith("/improvement-candidates")) return route.fulfill({ json: { truncated: false, candidates: [{ candidate_id: "c", problem: long, evidence: [], affected_contracts: [] }] } });
    if (pathname.endsWith("/learning-candidates")) return route.fulfill({ json: { candidates: [], truncated: false } });
    return route.abort();
  });
  const narrow = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  try {
    await page.goto(origin);
    await page.getByRole("heading", { name: "Bloqueos adaptativos (1)" }).waitFor();
    await page.getByRole("heading", { name: "Falta contexto obligatorio" }).waitFor();
    await page.getByRole("heading", { name: "Canario fallido y revertido" }).waitFor();
    assert.equal(await page.getByRole("link", { name: /^Abrir la tarea/ }).getAttribute("href"), `#revision/${taskId}`);
    assert.equal(await narrow(), true);
    await page.getByRole("link", { name: /^Abrir Aprendizaje/ }).press("Enter");
    await page.getByRole("heading", { name: "Aprendizaje", exact: true }).waitFor();
    assert.equal(await page.getByRole("combobox", { name: "Proyecto" }).inputValue(), projectId);

    await page.goto(`${origin}/#proyecto/${projectId}`);
    await page.getByText("Intención: L2 · Plan: revisión 2 · Contexto: bloqueado · Flujo: profundo · Higiene: sin datos").waitFor();
    await page.getByText("Bloqueado: Falta contexto obligatorio.").waitFor();
    await page.getByText("Sin datos: ninguna verificación ha analizado la higiene.").waitFor();
    await page.getByText("Trazabilidad sin datos").waitFor();
    await page.getByText("activaciones sin datos").waitFor();
    await page.getByText("Mejoras propuestas: 1.").waitFor();
    assert.equal(await narrow(), true);
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("browser creates a request, shows why it cannot start and starts it after confirming, at 375 px", async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  const projectId = "11111111-1111-4111-8111-111111111111", orderId = "33333333-3333-4333-8333-333333333333";
  const taskId = "23232323-2323-4232-8232-232323232323";
  const long = "carpeta-muy-larga-sin-espacios-".repeat(5);
  const errors = [], sent = [];
  let runner = false, budget = false;
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", (dialog) => dialog.accept());
  const none = { total: 0, offset: 0, byStatus: [], items: [] };
  await context.route(origin + "/api/**", async (route) => {
    const request = route.request(), { pathname } = new URL(request.url());
    if (request.method() === "POST") sent.push([pathname, request.postDataJSON()]);
    if (pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test", role: "DEVELOPER" } } });
    if (pathname.endsWith("/overview")) return route.fulfill({ json: {
      generatedAt: "2026-01-02T03:04:05.000Z", project: { id: projectId, name: "Espacore", status: "ACTIVE" },
      canCreateOrder: true, canSetBudget: false, budget: null, orders: none, github: null, agents: none, tasks: none,
      adaptive: {}, hygiene: { latest: null } } });
    if (pathname.endsWith("/pending-orders")) return route.fulfill({ json: { developerRunner: runner, offset: 0, total: 0, items: [] } });
    if (pathname.endsWith("/work-orders")) return route.fulfill({ status: 201, json: { order: { id: orderId } } });
    if (pathname.endsWith(`/orders/${orderId}`)) return route.fulfill({ json: { developerRunner: runner,
      order: { id: orderId, objective: "Que sumar sume", status: "PLANNED" },
      requirements: [{ id: "r", title: "t", description: "2 + 2 da 4" }], repositories: [{ id: "a", fullName: "x/y" }],
      intent: { version: 1, needsClarification: false, goal: "Arreglar la suma", requestedChange: "sumar", inScope: [long],
        outOfScope: ["No tocar pagos"], assumptions: [], openQuestions: [] },
      contract: { version: 2, criteria: [{ criterion: "La suma es correcta", verification: "prueba" }] }, task: null } });
    if (pathname.endsWith("/start")) return budget ? route.fulfill({ status: 201, json: { taskId } })
      : route.fulfill({ status: 409, json: { error: "BUDGET_POLICY_REQUIRED" } });
    return route.abort();
  });
  const narrow = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  try {
    await page.goto(`${origin}/#proyecto/${projectId}`);
    await page.getByText("Los agentes están apagados").waitFor();
    await page.getByText("Nuevo pedido").press("Enter");
    await page.getByLabel("¿Qué quieres?").fill("Que sumar sume");
    await page.getByLabel("Resultado esperado 1").fill("2 + 2 da 4");
    await page.getByRole("button", { name: "Añadir otro resultado" }).press("Enter");
    await page.getByLabel("Resultado esperado 2").fill("No se rompe nada");
    assert.equal(await narrow(), true);
    await page.getByRole("button", { name: "Enviar pedido" }).press("Enter");

    // Runner off: said before anything can be started.
    await page.getByRole("heading", { name: "Lo que JEV ha entendido" }).waitFor();
    await page.getByRole("alert").filter({ hasText: "agentes están apagados" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Empezar el trabajo" }).isDisabled(), true);
    assert.deepEqual(sent[0][1].requirements.map((item) => item.description), ["2 + 2 da 4", "No se rompe nada"]);
    assert.equal(sent.length, 1);

    runner = true;
    await page.getByRole("button", { name: "Actualizar" }).click();
    await page.getByText("No tocar pagos").waitFor();
    await page.getByLabel("Título del trabajo").fill("Arreglar suma");
    await page.getByLabel("Carpetas o archivos que puede tocar").fill(`src\n${long}\n`);
    const submit = page.getByRole("button", { name: "Empezar el trabajo" });
    await submit.press("Enter");
    assert.equal(sent.length, 1, "without the confirmation nothing is sent");
    await page.getByRole("checkbox", { name: /autorizo este trabajo/ }).press("Space");
    await submit.press("Enter");
    await page.getByRole("alert").filter({ hasText: "no tiene presupuesto" }).waitFor();
    budget = true;
    await submit.press("Enter");
    await page.getByRole("status").filter({ hasText: "El trabajo está pedido" }).waitFor();
    assert.equal(await page.getByRole("link", { name: "Ver la revisión de la tarea" }).getAttribute("href"), `#revision/${taskId}`);
    assert.deepEqual(sent.at(-1)[1], { title: "Arreglar suma", risk: "R1", objective: "sumar", resources: ["src", long],
      intentVersion: 1, contractVersion: 2 });
    assert.equal(await narrow(), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("browser retries a failed attempt and an ADMIN creates, connects and activates a project, at 375 px", async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const page = await context.newPage();
  const projectId = "11111111-1111-4111-8111-111111111111", orderId = "33333333-3333-4333-8333-333333333333";
  const repositoryId = "22222222-2222-4222-8222-222222222222", taskId = "23232323-2323-4232-8232-232323232323";
  const errors = [], sent = [];
  let retried = false;
  let duplicate = true, status = "SETUP";
  page.on("pageerror", (error) => errors.push(error.message));
  const none = { total: 0, offset: 0, byStatus: [], items: [] };
  await context.route(origin + "/api/**", async (route) => {
    const request = route.request(), { pathname } = new URL(request.url());
    if (request.method() === "POST") sent.push([pathname, request.postDataJSON()]);
    if (pathname === "/api/auth/me") return route.fulfill({ json: { user: { displayName: "Test", role: "ADMIN" } } });
    if (pathname === "/api/providers") return route.fulfill({ json: { providers: [] } });
    if (pathname === "/api/channels") return route.fulfill({ json: { enabled: [], projects: [], links: [] } });
    if (pathname === "/api/projects") {
      if (duplicate) return route.fulfill({ status: 409, json: { error: "REPOSITORY_IN_USE" } });
      return route.fulfill({ status: 201, json: { project: { id: projectId, status: "SETUP", repositoryId } } });
    }
    if (pathname.endsWith("/activate")) { status = "ACTIVE"; return route.fulfill({ json: { status } }); }
    if (pathname.endsWith("/overview")) return route.fulfill({ json: {
      generatedAt: "2026-01-02T03:04:05.000Z", project: { id: projectId, name: "Espacore", status },
      canCreateOrder: false, canSetBudget: true, budget: null, orders: none, agents: none, tasks: none, adaptive: {},
      hygiene: { latest: null }, github: { repositories: { total: 1, items: [{ id: repositoryId, fullName: "acme/app",
        role: "other", defaultBranch: "main", stagingBranch: "staging", connected: false }] }, branches: none } } });
    if (pathname.endsWith(`/orders/${orderId}`)) return route.fulfill({ json: { developerRunner: true,
      order: { id: orderId, objective: "Que sumar sume", status: "PLANNED" }, requirements: [], repositories: [],
      intent: { version: 1, needsClarification: false, goal: "g", requestedChange: "c", inScope: [], outOfScope: [],
        assumptions: [], openQuestions: [] },
      contract: { version: 1, criteria: [] },
      task: { id: taskId, title: "Arreglar", risk: "R1", status: "RUNNING", hasRun: true, failure: retried ? null : "CHECKS_FAILED",
        resources: ["src"], objective: "sumar" } } });
    if (pathname.endsWith("/start")) { retried = true; return route.fulfill({ status: 201, json: { taskId } }); }
    return route.abort();
  });
  const narrow = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  try {
    await page.goto(`${origin}/#pedido/${projectId}/${orderId}`);
    await page.getByRole("alert").filter({ hasText: "El intento anterior falló: las comprobaciones" }).waitFor();
    await page.getByRole("checkbox", { name: /autorizo este trabajo/ }).press("Space");
    await page.getByRole("button", { name: "Empezar el trabajo" }).press("Enter");
    await page.getByRole("status").filter({ hasText: "El trabajo está pedido" }).waitFor();
    assert.equal(await narrow(), true);
    // The new attempt fails too: refreshing shows it, without leaving the page.
    retried = false;
    await page.getByRole("button", { name: "Actualizar" }).press("Enter");
    await page.getByRole("alert").filter({ hasText: "El intento anterior falló" }).waitFor();

    await page.goto(`${origin}/#ajustes`);
    await page.getByLabel("Nombre del proyecto").fill("Espacore");
    await page.getByLabel("Repositorio de GitHub (dueño/nombre)").fill("acme/app");
    await page.getByRole("button", { name: "Crear proyecto" }).press("Enter");
    await page.getByRole("alert").filter({ hasText: "ya está en otro proyecto" }).waitFor();
    duplicate = false;
    await page.getByRole("button", { name: "Crear proyecto" }).press("Enter");
    await page.getByRole("status").filter({ hasText: "creado en preparación" }).waitFor();
    assert.deepEqual(sent.at(-1)[1], { name: "Espacore", repository: "acme/app", stagingDatabase: false });
    assert.equal(await narrow(), true);
    await page.getByRole("link", { name: "Conectar su repositorio con GitHub" }).press("Enter");
    const form = page.getByRole("article", { name: "GitHub App" });
    await form.getByLabel("Repositorio del registro (ID)").and(page.locator(`[value="${repositoryId}"]`)).waitFor();
    assert.equal(await form.getByLabel("Proyecto del registro (ID)").inputValue(), projectId);

    await page.goto(`${origin}/#proyecto/${projectId}`);
    assert.equal(await page.getByRole("link", { name: /^Conectar con GitHub/ }).getAttribute("href"),
      `#ajustes/${projectId}/${repositoryId}`);
    await page.getByLabel("Dirección del entorno de pruebas").fill("https://pruebas.example.test");
    await page.getByRole("checkbox", { name: /propia base de datos/ }).press("Space");
    await page.getByRole("button", { name: "Activar el proyecto" }).press("Enter");
    await page.getByRole("heading", { name: "Proyecto en preparación" }).waitFor({ state: "detached" });
    assert.deepEqual(sent.at(-1)[1], { stagingUrl: "https://pruebas.example.test", stagingDatabase: true });
    assert.equal(await narrow(), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});
