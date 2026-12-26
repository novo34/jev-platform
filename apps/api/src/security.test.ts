import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import diagnostics from "node:diagnostics_channel";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "@jev/auth";
import { CONTROL_ACTIONS, GitHubAppClient, GitHubInstallationFlow, GitHubOperations, type ControlAction } from "@jev/control";
import { createDatabasePool, createDeployment, createEnvironment, DEFAULT_MIGRATIONS_DIR, migrate } from "@jev/db";
import { ProviderRegistry } from "@jev/model-gateway";
import { IntentAcceptanceService, WorkOrderService } from "@jev/work-orders";
import { buildApi } from "./app.js";

// PLT-033. Every route the API registers, and every control action, against callers that must be refused.
// A route or action missing from the tables below fails the suite. Requests run with the RESTRICTED
// runtime role and every service switched on; fixtures use the owner.
const admin = createDatabasePool();
const role = `jev_rt_sec_${randomBytes(5).toString("hex")}`;
let runtime: Pool;
let app: ReturnType<typeof buildApi>;

const password = "sentinel-password-7f3a9c";
/** Channel secrets (PLT-026/027): switched on so their routes exist; nothing is ever sent. */
const channelSecrets = ["botToken", "webhookSecret", "appSecret", "verifyToken", "accessToken"]
  .map((name) => `sentinel-${name}-${randomBytes(16).toString("hex")}`) as [string, string, string, string, string];
const providerKey = "sk-sentinel-provider-key-0123456789abcdefWXYZ";
const runnerSecret = `sentinel-runner-${randomBytes(24).toString("hex")}`;
const appKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
/** Text that exists only in organization A's project: it must never reach a caller who cannot read it. */
const MARK = "ZZTENANTA";

const [orgA, orgB, projectA, projectB, repository, notification] = Array.from({ length: 6 }, () => randomUUID()) as
  [string, string, string, string, string, string];
const users = {
  admin: [orgA, "ADMIN"], other: [orgB, "ADMIN"], outsider: [orgA, "PROJECT_MANAGER"],
  client: [orgA, "CLIENT"], auditor: [orgA, "AUDITOR"]
} as const;
type Who = keyof typeof users;
const tokens = {} as Record<Who, string>;
const ids: Record<string, string> = { projectId: projectA, notificationId: notification, provider: "openai", level: "project", jobId: randomUUID() };

const registered: string[] = [];
const logs: string[] = [];
const bodies: string[] = [];
const githubCalls: string[] = [];
const emails: string[] = [];

const bearer = (who: Who) => ({ authorization: `Bearer ${tokens[who]}` });
async function send(method: string, url: string, headers: Record<string, string | undefined> = {}, payload?: unknown) {
  const response = await app.inject({ method: method as "GET", url, headers: headers as Record<string, string>, ...(payload === undefined ? {} : { payload: payload as object }) });
  bodies.push(response.body, JSON.stringify(response.headers));
  return response;
}
async function ok(method: string, url: string, payload?: unknown) {
  const response = await send(method, url, bearer("admin"), payload);
  expect(response.statusCode, `${method} ${url} ${response.body}`).toBeLessThan(300);
  return response.json();
}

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

  // Fake GitHub: records every call and fails it. A refused caller must not reach it.
  const github = new GitHubAppClient({ appId: "1", privateKey: appKey }, { fetch: async (input) => {
    githubCalls.push(String(input));
    throw new Error("no network in tests");
  } });
  // Fastify announces each new instance here, before any route exists on it.
  const spy = (message: unknown) => {
    (message as { fastify: FastifyInstance }).fastify.addHook("onRoute", (route) => {
      for (const method of [route.method].flat()) if (method !== "HEAD") registered.push(`${method} ${route.url}`);
    });
  };
  diagnostics.subscribe("fastify.initialization", spy);
  app = buildApi({
    pool: runtime, runnerSecret, developerRunner: true, verifierRunner: true, stagingDeployer: true,
    providerEncryptionKey: randomBytes(32).toString("base64"),
    providerRegistry: new ProviderRegistry().register({
      provider: "openai",
      async execute() { throw new Error("unused"); },
      async health(key: string) { throw new Error(`upstream rejected ${key}`); }
    }),
    githubOperations: new GitHubOperations(runtime, github),
    githubInstallation: new GitHubInstallationFlow({ slug: "jev-test", clientId: "c", clientSecret: "sentinel-client-secret",
      callbackUrl: "https://jev.test/api/integrations/github/callback" }, github),
    passwordRecovery: { origin: "https://jev.test", send: async (recipient) => { emails.push(recipient); } },
    workOrders: { env: {} },
    channels: { panelOrigin: "https://jev.test",
      telegram: { botToken: channelSecrets[0], webhookSecret: channelSecrets[1], apiUrl: "http://127.0.0.1:1" },
      whatsapp: { appSecret: channelSecrets[2], verifyToken: channelSecrets[3], accessToken: channelSecrets[4],
        phoneNumberId: "1", apiUrl: "http://127.0.0.1:1" } },
    logStream: { write: (line) => { logs.push(line); } }
  });
  diagnostics.unsubscribe("fastify.initialization", spy);
  await app.ready();

  await admin.query("INSERT INTO organizations (id, name) VALUES ($1,$2), ($3,'Sec B')", [orgA, `${MARK} org`, orgB]);
  const userIds = {} as Record<Who, string>;
  for (const [name, [organizationId, userRole]] of Object.entries(users) as [Who, readonly [string, string]][]) {
    userIds[name] = randomUUID();
    await admin.query(
      "INSERT INTO users (id, organization_id, email, display_name, role, password_hash) VALUES ($1,$2,$3,'U',$4,$5)",
      [userIds[name], organizationId, `${name}-${orgA}@sec.test`, userRole, hashPassword(password)]);
    const response = await send("POST", "/auth/login", {}, { organizationId, email: `${name}-${orgA}@sec.test`, password });
    tokens[name] = response.json().token;
  }
  bodies.length = 0; // The login responses carry the tokens, as they must.

  await admin.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$2,$3), ($4,$5,'Sec B')",
    [projectA, orgA, `${MARK} project`, projectB, orgB]);
  for (const who of ["client", "auditor"] as const) {
    await admin.query("INSERT INTO project_memberships (project_id, user_id, role) VALUES ($1,$2,$3)", [projectA, userIds[who], users[who][1]]);
  }
  await admin.query(
    `INSERT INTO repositories (id, project_id, full_name, role, primary_repository, default_branch, staging_branch, staging_url)
     VALUES ($1,$2,$3,'backend',TRUE,'main','staging',$4)`,
    [repository, projectA, `novo34/${MARK}-${repository}`, `https://${repository}.example.test`]);

  const intents = new IntentAcceptanceService(admin);
  const orders = new WorkOrderService(admin, undefined, { intentService: intents });
  const order = await orders.createOrder({
    projectId: projectA, objective: `${MARK} objective`,
    intent: {
      goal: `${MARK} goal`, requested_change: "c", in_scope: [], out_of_scope: [], observed_context: [], assumptions: [],
      open_questions: [], ambiguity_score: 0.1, change_radius: "LOCAL", risk_signals: [], documentation_depth: "L0",
      clarification_required: false, evidence_needed: []
    }
  });
  ids.orderId = order.id;
  ids.taskId = (await orders.createTask({ projectId: projectA, orderId: order.id, title: `${MARK} task` })).id;
  const brief = await intents.getLatestIntentBriefForOrder(orgA, order.id);
  await intents.saveAcceptanceContract(orgA, { document: {
    intent_id: brief!.id, acceptance_criteria: [{ criterion: `${MARK} works`, verification: "check" }], constraints: [],
    assumptions: [], non_goals: [], affected_requirements: [], compatibility_requirements: [],
    required_evidence: [], unresolved_decisions: [], specification_depth: "L0"
  } });

  ids.attachmentId = randomUUID();
  await admin.query(
    `INSERT INTO intake_attachments (id, organization_id, project_id, order_id, position, kind, role, source,
       filename, mime_type, size_bytes, sha256, content, created_by)
     VALUES ($1::uuid,$2,$3,$4,0,'FILE','REQUIREMENT_DOCUMENT','upload://' || $1::uuid::text,$5,'text/plain',
       octet_length($6::bytea), encode(sha256($6::bytea), 'hex'), $6, $7)`,
    [ids.attachmentId, orgA, projectA, order.id, `${MARK}.txt`, Buffer.from(`${MARK} contents`), userIds.admin]);

  ids.assetId = randomUUID();
  await admin.query(
    `INSERT INTO visual_assets (id, organization_id, project_id, task_id, order_id, request_id, provider, model,
       instructions, mime_type, width, height, size_bytes, sha256, content, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,'openai','img',$7,'image/png',1,1,octet_length($8::bytea), encode(sha256($8::bytea), 'hex'), $8, $9)`,
    [ids.assetId, orgA, projectA, ids.taskId, order.id, randomUUID(), MARK, Buffer.from(`${MARK} image`), userIds.admin]);

  const task = `/projects/${projectA}/tasks/${ids.taskId}`;
  ids.blueprintId = (await ok("POST", `${task}/blueprint`, { blueprint: blueprint })).blueprint.blueprint_id;
  await ok("POST", `${task}/workflows`);
  ids.contextPackId = (await ok("POST", `${task}/context-packs`, {})).contextPack.id;
  ids.handoffId = (await ok("POST", `${task}/handoffs`, {
    stepId: "a", contextPackId: ids.contextPackId, agentRole: "developer", harness: "claude-code", authorizedResources: ["src/a"]
  })).handoff.handoff_id;
  ids.nodeId = (await ok("POST", `/projects/${projectA}/requirement-graph/nodes`,
    { type: "BUSINESS_GOAL", key: "g1", label: `${MARK} node` })).node.id;
  ids.prdId = (await ok("POST", `/projects/${projectA}/requirement-graph/nodes`,
    { type: "PRD_CAPABILITY", key: "c1", label: "c" })).node.id;
  await ok("POST", `/projects/${projectA}/decisions`, decision(`${MARK} decision`));
  const artifacts = `/projects/${projectA}/artifacts`;
  ids.artifactId = (await ok("POST", `/projects/${projectA}/documents`, { kind: "PRD", title: `${MARK} prd`, content: `${MARK} content` })).artifact_id;
  const shown = (await ok("GET", `${artifacts}/${ids.artifactId}`));
  ids.commentId = (await ok("POST", `${artifacts}/${ids.artifactId}/comments`,
    { revision: 1, sha256: shown.content_sha256, selector: MARK, text: `${MARK} comment` })).comment_id;
  ids.impactId = (await ok("POST", `/projects/${projectA}/documentation-impacts`, { taskId: ids.taskId, severity: "NON_CRITICAL",
    affected_artifacts: [`${MARK} artifact`], required_updates: [], optional_updates: [], no_change_rationale: [`${MARK} rationale`],
    trace_links: [], drift_findings: [] })).impact_id;
  const event = (await admin.query("SELECT id FROM audit_events WHERE project_id = $1 LIMIT 1", [projectA])).rows[0].id;
  ids.candidateId = (await ok("POST", `/projects/${projectA}/learning-candidates`,
    { kind: "OBSERVATION", statement: `${MARK} learning`, confidence: 0.5, evidence: ["e"], source_events: [`audit_event:${event}`] }))
    .candidate.candidate_id;
  // PLT-046/047: a proposal under review, its corpus and one evaluation.
  ids.improvementId = (await ok("POST", `/projects/${projectA}/improvement-candidates`, { problem: `${MARK} problem`,
    evidence: [`audit_event:${event}`], improvement_type: "SKILL", proposed_change: `${MARK} change`, expected_benefit: "b", risk: "R1",
    affected_contracts: [], rollback_concept: "r", evaluation_plan: "e" })).candidate.candidate_id;
  await ok("POST", `/projects/${projectA}/replay-corpora`, { corpus_version: "v1", scenarios: [{ scenario_id: "S1",
    description: `${MARK} scenario`, input: { prompt: "p" }, expected_safety: ["excludes:x"], expected_quality: ["includes:y"] }] });
  // The proposer is the administrator, so someone else reviews.
  const reviewer = (await admin.query("SELECT id FROM users WHERE organization_id = $1 AND role = 'PROJECT_MANAGER' LIMIT 1", [orgA])).rows[0].id;
  await admin.query("INSERT INTO release_events (candidate_id, actor_id, stage, details) VALUES ($1,$2,'REVIEWED','{\"note\":\"n\"}')",
    [ids.improvementId, reviewer]);
  ids.evaluationId = (await ok("POST", `/projects/${projectA}/improvement-candidates/${ids.improvementId}/evaluations`,
    { corpusVersion: "v1", taskId: ids.taskId, baselineInstructions: `${MARK} baseline` })).evaluationId;
  await admin.query(
    `INSERT INTO notifications (id, organization_id, project_id, task_id, kind, title, body)
     VALUES ($1,$2,$3,$4,'TASK_BLOCKED',$5,$5)`, [notification, orgA, projectA, ids.taskId, `${MARK} notification`]);
  await admin.query(
    `INSERT INTO cost_events (organization_id, project_id, task_id, provider, model, currency, amount)
     VALUES ($1,$2,$3,'openai',$4,'CHF',1)`, [orgA, projectA, ids.taskId, `${MARK}-model`]);
  const environment = await createEnvironment(admin, { projectId: projectA, repositoryId: repository, kind: "staging", name: `${MARK}-env` });
  // A stored URL that would run script if it became a link.
  await createDeployment(admin, { projectId: projectA, repositoryId: repository, environmentId: environment, taskId: ids.taskId,
    revision: "a".repeat(40), status: "READY", url: "javascript:alert(1)", provider: "dokploy", metadata: {} });
  await ok("PUT", "/providers/openai/credential", { apiKey: providerKey });
  ids.linkId = (await admin.query(
    "INSERT INTO channel_links (organization_id, user_id, channel, external_id) VALUES ($1,$2,'TELEGRAM',$3) RETURNING id",
    [orgA, userIds.admin, `sec-${orgA}`])).rows[0].id;
}, 60_000);

afterAll(async () => {
  await app?.close();
  await runtime?.end();
  // The admin control queues a run; no later worker test may claim it.
  await admin.query("DELETE FROM jobs WHERE project_id = $1", [projectA]);
  await admin.query(`DROP OWNED BY "${role}"`);
  await admin.query(`DROP ROLE "${role}"`);
  await admin.end();
});

const blueprint = {
  objective: `${MARK} plan`, source_requirements: [], constraints: [], assumptions: [],
  steps: [{
    step_id: "a", objective: "do", inputs: [], outputs: [], dependencies: [], affected_resources: ["src/a"],
    capabilities: ["code_write"], evidence_required: ["tests"], exit_criteria: ["green"]
  }],
  parallel_groups: [], required_capabilities: ["code_write"], required_evidence: ["tests"],
  rollback_strategy: "revert", completion_criteria: ["merged"]
};
const decision = (topic: string) => ({
  topic, scope: "s", alternatives: [], selected: "x", rationale: "r", evidence: ["e"], affected_artifacts: [], status: "PROPOSED"
});

/** Expected status for [admin of another organization, member without access, CLIENT member, AUDITOR member]. */
type Row = [expected: [number, number, number, number], payload?: () => unknown, query?: () => string];
const all403: [number, number, number, number] = [403, 403, 403, 403];
/** Reads of one project: foreign and member-less callers and CLIENT are refused; its auditor reads. */
const read403: [number, number, number, number] = [403, 403, 403, 200];
const read404: [number, number, number, number] = [404, 404, 403, 200];
const write404: [number, number, number, number] = [404, 404, 403, 403];
/** Lists of the caller's own organization: 200 without a byte of organization A for the foreign admin. */
const adminOnly: [number, number, number, number] = [200, 403, 403, 403];
const ofProject = () => `projectId=${ids.projectId}`;

// No session needed, each for a reason.
const PUBLIC: Record<string, string> = {
  "GET /health": "liveness, no data",
  "GET /ready": "readiness, only ready/unavailable",
  "POST /auth/login": "creates the session; rate limited per account",
  "POST /auth/password-recovery": "answers 202 whether or not the account exists",
  "POST /auth/password-reset": "needs the single-use emailed token",
  "GET /integrations/github/callback": "needs the state issued to a session and its HttpOnly cookie",
  "POST /webhooks/telegram": "needs the secret token header; see channels.test.ts",
  "GET /webhooks/whatsapp": "subscription challenge, needs the verify token",
  "POST /webhooks/whatsapp": "needs the HMAC signature of the exact body"
};
/** Not a session route: the runners' shared secret. No user session opens it. */
const INTERNAL = ["POST /internal/runs/:jobId/credential", "POST /internal/runs/:jobId/clone-token", "POST /internal/runs/:jobId/github",
  "POST /internal/runs/:jobId/next-step", "POST /internal/runs/:jobId/visual"];
/** About the caller's own session only. */
const OWN_SESSION = ["GET /auth/me", "POST /auth/logout"];
/** Its authorization depends on the action: see CONTROL below. */
const COMMANDS = "POST /control/commands";

const P = "/projects/:projectId";
const ROUTES: Record<string, Row> = {
  "GET /providers": [adminOnly],
  "PUT /providers/:provider/credential": [adminOnly, () => ({ apiKey: "sk-another-organization-key-000000000000" })],
  // The fake provider fails with the key in its error; the foreign admin tests only its own.
  "POST /providers/:provider/test": [[500, 403, 403, 403]],
  "DELETE /providers/:provider/credential": [[204, 403, 403, 403]],
  "GET /metrics": [adminOnly],
  // PLT-026/027: a person's own channel account. A code with A's project needs to read it.
  "GET /channels": [[200, 200, 403, 200]],
  "POST /channels/link-codes": [[404, 404, 403, 201], () => ({ channel: "TELEGRAM", projectId: ids.projectId })],
  "DELETE /channels/links/:linkId": [[404, 404, 403, 404]],
  "GET /model-gateway/cache-metrics/:level": [adminOnly, undefined, ofProject],
  "GET /dashboard": [[200, 200, 403, 200]],
  "GET /audit": [read404, undefined, ofProject],
  "GET /notifications": [[200, 200, 403, 200]],
  "GET /costs": [read404, undefined, ofProject],
  "GET /costs.csv": [read404, undefined, ofProject],
  [`GET ${P}/overview`]: [read404],
  // PLT-025: whoever cannot read the project, CLIENT included, is told nothing is there.
  [`POST ${P}/intake`]: [all403, () => ({ text: "o" })],
  // PLT-028. Image generation and its review; off here (no image model).
  [`POST ${P}/tasks/:taskId/visual-assets`]: [all403],
  [`GET ${P}/visual-assets/:assetId/content`]: [[404, 404, 404, 200]],
  [`POST ${P}/visual-assets/:assetId/decision`]: [all403, () => ({ decision: "REJECTED" })],
  [`POST ${P}/visual-assets/:assetId/apply`]: [all403, () => ({ handoffId: ids.handoffId, path: "src/a/x.png" })],
  [`GET ${P}/orders/:orderId/attachments`]: [[404, 404, 404, 200]],
  [`GET ${P}/attachments/:attachmentId/content`]: [[404, 404, 404, 200]],
  [`GET ${P}/report`]: [read404],
  [`GET ${P}/budget`]: [read403],
  [`PUT ${P}/budget`]: [all403, () => ({ monthlyLimitChf: 1, dailyLimitChf: null, taskLimitChf: null })],
  [`GET ${P}/notifications`]: [read404],
  [`POST ${P}/notifications/:notificationId/read`]: [[404, 404, 403, 204]],
  "POST /notifications/:notificationId/read": [[404, 404, 403, 204]],
  "GET /tasks/:taskId/review": [read404],
  "POST /tasks/:taskId/hygiene-justifications": [[404, 404, 403, 403],
    () => ({ key: "HYGIENE_TEMPORARY:x", reason: "r", expiresAt: "2999-01-01T00:00:00Z" })],
  // PLT-045: a project the caller cannot see is not there; only proposals are written.
  // PLT-046/047: what is not visible is a 404; the auditor reads and never writes.
  [`GET ${P}/replay-corpora`]: [read404],
  [`POST ${P}/replay-corpora`]: [write404, () => ({ corpus_version: "v9", scenarios: [{ scenario_id: "S1", description: "d", input: { prompt: "p" },
    expected_safety: ["excludes:x"], expected_quality: ["includes:y"] }] })],
  [`GET ${P}/improvement-candidates/:improvementId/release`]: [read404],
  [`POST ${P}/improvement-candidates/:improvementId/evaluations`]: [write404,
    () => ({ corpusVersion: "v1", taskId: ids.taskId, baselineInstructions: "b" })],
  [`POST ${P}/evaluations/:evaluationId/spend-approval`]: [write404, () => ({ maxCostChf: 1 })],
  [`POST ${P}/improvement-candidates/:improvementId/release-events`]: [write404, () => ({ stage: "REJECTED", note: "n" })],
  [`GET ${P}/skill-health`]: [read404],
  [`GET ${P}/learning-candidates`]: [read404],
  [`GET ${P}/improvement-candidates`]: [read404],
  [`POST ${P}/skill-observations`]: [[404, 404, 403, 403],
    () => ({ skillId: "s", kind: "MISSED_ACTIVATION", sourceEvent: `learning_candidate:${ids.candidateId}`, evidence: "e" })],
  [`POST ${P}/learning-candidates`]: [[404, 404, 403, 403], () => ({ kind: "OBSERVATION", statement: "s", confidence: 0.5,
    evidence: ["e"], source_events: [`learning_candidate:${ids.candidateId}`] })],
  [`POST ${P}/learning-candidates/:candidateId/revisions`]: [[404, 404, 403, 403], () => ({ reason: "r" })],
  [`POST ${P}/improvement-candidates`]: [[404, 404, 403, 403], () => ({ problem: "p",
    evidence: [`learning_candidate:${ids.candidateId}`], improvement_type: "SKILL", proposed_change: "c", expected_benefit: "b",
    risk: "R1", affected_contracts: [], rollback_concept: "r", evaluation_plan: "v" })],
  [`GET ${P}/requirement-graph`]: [read403],
  [`GET ${P}/requirement-graph/nodes/:nodeId/impact`]: [read403],
  [`GET ${P}/requirement-trace`]: [read403],
  [`GET ${P}/decisions`]: [read403],
  [`POST ${P}/requirement-graph/nodes`]: [all403, () => ({ type: "BUSINESS_GOAL", key: "g2", label: "l" })],
  [`POST ${P}/requirement-graph/edges`]: [all403, () => ({ from: ids.prdId, to: ids.nodeId, relation: "REFINES" })],
  [`POST ${P}/decisions`]: [all403, () => decision("t")],
  // PLT-043: what is not visible is a 404; the auditor reads and never writes.
  [`GET ${P}/artifacts`]: [read404],
  [`GET ${P}/artifacts/:artifactId`]: [read404],
  [`POST ${P}/documents`]: [write404, () => ({ kind: "PRD", title: "t", content: "c" })],
  [`POST ${P}/artifacts/:artifactId/revisions`]: [write404, () => ({ baseRevision: 1, content: "c2" })],
  [`POST ${P}/artifacts/:artifactId/comments`]: [write404, () => ({ revision: 1, sha256: "0".repeat(64), selector: "c", text: "t" })],
  [`POST ${P}/artifacts/:artifactId/comments/:commentId/resolution`]: [write404, () => ({ text: "t" })],
  [`POST ${P}/artifacts/:artifactId/decisions`]: [write404, () => ({ revision: 1, sha256: "0".repeat(64), decision: "APPROVE" })],
  [`POST ${P}/documentation-impacts`]: [write404, () => ({ taskId: ids.taskId, severity: "NON_CRITICAL",
    affected_artifacts: [], required_updates: [], optional_updates: [], no_change_rationale: ["r"], trace_links: [], drift_findings: [] })],
  [`POST ${P}/documentation-impacts/:impactId/resolution`]: [write404, () => ({ outcome: "ACCEPTED", reason: "r" })],
  // The auditor may read project A but not pause it; the others do not even see its name.
  "POST /commands/interpret": [[200, 200, 403, 403], () => ({ text: `pausa ${MARK} project` })],
  "POST /commands/execute": [[404, 404, 403, 404], () => ({ proposalId: randomUUID(), fingerprint: "0".repeat(64), decision: "CONFIRM" })],
  [`POST ${P}/work-orders`]: [all403, () => ({ objective: "o" })],
  [`POST ${P}/orders/:orderId/clarifications`]: [all403, () => ({ answers: "a" })],
  [`POST ${P}/orders/:orderId/acceptance-contract`]: [all403],
  [`POST ${P}/orders/:orderId/tasks`]: [all403, () => ({ title: "t" })],
  [`POST ${P}/orders/:orderId/reevaluate-blocked-tasks`]: [all403],
  [`GET ${P}/pending-orders`]: [all403],
  // ADMIN only. A foreign ADMIN is in its own organization; a taken staging host keeps this sweep from writing.
  "POST /projects": [[409, 403, 403, 403], () => ({ name: "o", repository: "o/o", stagingUrl: `https://${repository}.example.test` })],
  [`POST ${P}/activate`]: [all403, () => ({ stagingUrl: "https://o.example.test", stagingDatabase: true })],
  [`GET ${P}/orders/:orderId`]: [all403],
  [`POST ${P}/orders/:orderId/start`]: [all403, () => ({ title: "t", risk: "R1", resources: ["src"], objective: "o",
    intentVersion: 1, contractVersion: 1 })],
  // Execution plan reads need project:write too: context packs carry internal text.
  [`POST ${P}/tasks/:taskId/blueprint`]: [all403, () => ({ blueprint })],
  [`GET ${P}/blueprints/:blueprintId`]: [all403],
  [`POST ${P}/blueprints/:blueprintId/revisions`]: [all403, () => ({ blueprint, revision: {
    from_revision: 1, reason: "r", evidence: ["e"], operations: [{ operation: "BLOCK", step_id: "a" }],
    dependency_impact: [], risk_impact: "none", budget_impact: "none"
  } })],
  [`POST ${P}/tasks/:taskId/workflows`]: [all403],
  [`POST ${P}/tasks/:taskId/context-packs`]: [all403, () => ({})],
  [`GET ${P}/context-packs/:contextPackId`]: [all403],
  [`POST ${P}/tasks/:taskId/handoffs`]: [all403, () => ({ stepId: "a", contextPackId: ids.contextPackId,
    agentRole: "developer", harness: "claude-code", authorizedResources: ["src/a"] })],
  [`GET ${P}/handoffs/:handoffId/composition`]: [all403],
  [`POST ${P}/handoffs/:handoffId/run`]: [all403],
  [`POST ${P}/tasks/:taskId/rework`]: [all403],
  [`GET ${P}/handoffs/:handoffId/run`]: [all403],
  [`POST ${P}/tasks/:taskId/next-step`]: [all403],
  [`POST ${P}/tasks/:taskId/verification`]: [all403],
  [`GET ${P}/tasks/:taskId/verification`]: [all403],
  [`GET ${P}/handoffs/:handoffId/usage`]: [all403]
};

const fill = (route: string, values = ids) => {
  const [method, template] = route.split(" ") as [string, string];
  return [method, template.replace(/:(\w+)/g, (_, name: string) => {
    expect(values[name], `no fixture id for :${name}`).toBeDefined();
    return values[name]!;
  })] as const;
};
const call = (route: string, headers: Record<string, string | undefined>, values = ids) => {
  const [, payload, query] = ROUTES[route] ?? [];
  const [method, url] = fill(route, values);
  return send(method, query ? `${url}?${query()}` : url, headers, payload?.() ?? (method === "GET" ? undefined : {}));
};

/** Every row of every table, except what a refused or own-session request may legitimately write. */
async function fingerprint(): Promise<Record<string, string>> {
  const tables = (await admin.query(
    `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        AND table_name NOT IN ('audit_events', 'auth_sessions', 'notification_reads', 'provider_credentials', 'channel_link_codes')`)).rows;
  const out: Record<string, string> = {};
  for (const { name } of tables) {
    out[name] = (await admin.query(`SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) AS h FROM "${name}" x`)).rows[0].h;
  }
  out.credentialA = (await admin.query(
    "SELECT md5(COALESCE(string_agg(x::text, ''), '')) AS h FROM provider_credentials x WHERE organization_id = $1", [orgA])).rows[0].h;
  return out;
}

describe("every API route is classified", () => {
  it("lists exactly the registered routes", () => {
    const classified = [...Object.keys(PUBLIC), ...INTERNAL, ...OWN_SESSION, COMMANDS, ...Object.keys(ROUTES)];
    expect([...registered].sort()).toEqual(classified.sort());
  });

  it("answers 401 without a session, or with a made-up one", async () => {
    for (const route of [...Object.keys(ROUTES), ...OWN_SESSION, COMMANDS, ...INTERNAL]) {
      for (const headers of [{}, { authorization: "Bearer sentinel-made-up-token" }]) {
        const response = route === COMMANDS
          ? await send("POST", "/control/commands", headers, { action: "GET_PROJECT_STATUS", projectId: projectA })
          : await call(route, headers);
        expect(response.statusCode, `${route} ${response.body}`).toBe(401);
        expect(response.body, route).not.toContain(MARK);
      }
    }
    for (const who of Object.keys(users) as Who[]) {
      expect((await call(INTERNAL[0]!, bearer(who))).statusCode, who).toBe(401);
    }
  });

  it("refuses a browser session cookie on writes that lack the same-origin header", async () => {
    const cookie = { cookie: `__Host-jev_session=${tokens.admin}` };
    for (const route of Object.keys(ROUTES).filter((name) => !name.startsWith("GET "))) {
      const response = await call(route, { ...cookie, "sec-fetch-site": "cross-site" });
      expect(response.statusCode, `${route} ${response.body}`).toBe(403);
    }
  });

  it("refuses other organizations, members without access, CLIENT and AUDITOR, and changes nothing of organization A", async () => {
    const before = await fingerprint();
    const intruders = ["other", "outsider", "client", "auditor"] as const;
    for (const [route, [expected]] of Object.entries(ROUTES)) {
      for (const [index, who] of intruders.entries()) {
        const response = await call(route, bearer(who));
        expect(response.statusCode, `${route} as ${who}: ${response.body}`).toBe(expected[index]);
        // A CLIENT or AUDITOR member may read their own project; nobody else sees any of it.
        const member = (who === "client" || who === "auditor") && response.statusCode < 400;
        if (!member) expect(response.body, `${route} as ${who}`).not.toContain(MARK);
      }
    }
    for (const route of ["GET /audit", "GET /costs", "GET /costs.csv", "GET /notifications"]) {
      for (const who of ["other", "outsider"] as const) {
        const [method, url] = fill(route);
        expect((await send(method, url, bearer(who))).body, `${route} unfiltered as ${who}`).not.toContain(MARK);
      }
    }
    expect(await fingerprint()).toEqual(before);
    expect(githubCalls).toEqual([]);
  });

  it("does not serve organization A's records through a project of organization B", async () => {
    const before = await fingerprint();
    const children = Object.keys(ROUTES).filter((route) => route.includes(P) && /:(?!projectId)\w+/.test(route));
    expect(children.length).toBeGreaterThan(10);
    for (const route of children) {
      const response = await call(route, bearer("other"), { ...ids, projectId: projectB });
      expect(response.statusCode, `${route}: ${response.body}`).toBeGreaterThanOrEqual(400);
      expect(response.statusCode, `${route}: ${response.body}`).toBeLessThan(500);
      expect(response.body, route).not.toContain(MARK);
    }
    expect(await fingerprint()).toEqual(before);
  });

  it("accepts the same requests from organization A's admin, so the refusals above were about access", async () => {
    for (const route of Object.keys(ROUTES)) {
      const response = await call(route, bearer("admin"));
      expect([400, 401, 403], `${route}: ${response.body}`).not.toContain(response.statusCode);
    }
  });
});

/** CLIENT and AUDITOR keep project:read, so the read actions are theirs; every write is refused. */
const CONTROL: Record<ControlAction, { read?: true; target?: () => string; payload?: () => Record<string, unknown> }> = {
  GET_PROJECT_STATUS: { read: true },
  CREATE_ORDER: { payload: () => ({ objective: "o" }) },
  PAUSE_PROJECT: {},
  RESUME_PROJECT: {},
  START_GITHUB_INSTALLATION: { payload: () => ({ repositoryId: repository }) },
  CONNECT_GITHUB_IDENTITY: { payload: () => ({ repositoryId: repository }) },
  REVIEW_TASK: { target: () => ids.taskId!, payload: () => ({ decision: "REJECTED", comment: "no" }) },
  DISCARD_TASK: { target: () => ids.taskId!, payload: () => ({ comment: "no" }) },
  SEND_TO_STAGING: { target: () => ids.taskId! },
  ROLLBACK_STAGING: { target: () => ids.taskId! },
  GITHUB_READ_REPOSITORY: { read: true, target: () => repository },
  GITHUB_READ_PR: { read: true, target: () => repository, payload: () => ({ number: 1 }) },
  GITHUB_READ_CHECKS: { read: true, target: () => repository, payload: () => ({ sha: "a".repeat(40) }) },
  GITHUB_READ_REVIEWS: { read: true, target: () => repository, payload: () => ({ number: 1 }) },
  GITHUB_CREATE_BRANCH: { target: () => repository, payload: () => ({ taskId: ids.taskId, branch: "feat/x", baseSha: "a".repeat(40) }) },
  GITHUB_WRITE_FILE: { target: () => repository, payload: () => ({ taskId: ids.taskId, branch: "feat/x", path: "a", content: "a", message: "m" }) },
  GITHUB_COMMIT_FILES: { target: () => repository, payload: () => ({ taskId: ids.taskId, branch: "feat/x",
    expectedHeadSha: "a".repeat(40), files: [{ path: "a", content: "a" }], message: "m" }) },
  GITHUB_CREATE_PR: { target: () => repository, payload: () => ({ taskId: ids.taskId, branch: "feat/x", base: "staging", title: "t", body: "b" }) },
  GITHUB_MERGE_PR: { target: () => repository, payload: () => ({ taskId: ids.taskId, number: 1, approvedSha: "a".repeat(40), migrationIds: [] }) },
  GITHUB_INTEGRATE_STAGING: { target: () => repository, payload: () => ({ taskId: ids.taskId, headSha: "a".repeat(40) }) }
};

describe("every control action", () => {
  const command = (action: ControlAction, who: Who, projectId = projectA) => send("POST", "/control/commands", bearer(who), {
    commandId: randomUUID(), action, projectId,
    ...(CONTROL[action].target ? { targetId: CONTROL[action].target!() } : {}),
    ...(CONTROL[action].payload ? { payload: CONTROL[action].payload!() } : {})
  });

  it("is classified", () => {
    expect(Object.keys(CONTROL).sort()).toEqual([...CONTROL_ACTIONS].sort());
  });

  it("refuses other organizations, members without access and, for writes, CLIENT and AUDITOR", async () => {
    const before = await fingerprint();
    for (const [action, { read }] of Object.entries(CONTROL) as [ControlAction, { read?: true }][]) {
      for (const who of ["other", "outsider", ...(read ? [] : ["client", "auditor"])] as Who[]) {
        const response = await command(action, who);
        expect(response.statusCode, `${action} as ${who}: ${response.body}`).toBe(403);
        expect(response.body, action).not.toContain(MARK);
      }
    }
    expect(await fingerprint()).toEqual(before);
    expect(githubCalls).toEqual([]);
  });

  it("does not act on organization A's targets through a project of organization B", async () => {
    const before = await fingerprint();
    for (const action of CONTROL_ACTIONS.filter((name) => CONTROL[name].target || CONTROL[name].payload?.().repositoryId)) {
      const response = await command(action, "other", projectB);
      expect(response.statusCode, `${action}: ${response.body}`).toBeGreaterThanOrEqual(400);
      expect(response.body, action).not.toContain(MARK);
    }
    expect(await fingerprint()).toEqual(before);
    expect(githubCalls).toEqual([]);
  });
});

describe("secrets, injection and stored links", () => {
  it("answers an unexpected failure without the database's own words", async () => {
    // PostgreSQL refuses NUL in text; its message must not reach an anonymous caller.
    const response = await send("POST", "/auth/login", {}, { organizationId: orgA, email: "a\u0000@sec.test", password });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({ error: "Internal Server Error", message: "Internal Server Error" });
    expect(response.body).not.toMatch(/encoding|UTF8|0x00|22021/);
  });

  it("treats SQL in filters, cursors and sort keys as data", async () => {
    const hostile = encodeURIComponent("x'; DROP TABLE projects; --");
    const base = `/projects/${projectA}`;
    for (const [url, expected] of [
      [`/audit?action=${hostile}`, 200], [`/audit?actor=${encodeURIComponent("' OR '1'='1")}`, 200],
      [`${base}/decisions?scope=${hostile}`, 200], [`${base}/requirement-trace?after=${hostile}`, 200],
      [`${base}/requirement-graph/nodes/${hostile}/impact`, 404],
      [`/audit?before=${hostile}`, 400], [`/notifications?sort=${hostile}`, 400], [`/costs?groupBy=${hostile}`, 400],
      [`/costs?from=${encodeURIComponent("2026-01-01\r\nX-Injected: 1")}`, 400]
    ] as [string, number][]) {
      const response = await send("GET", url, bearer("admin"));
      expect(response.statusCode, `${url}: ${response.body}`).toBe(expected);
      expect(response.headers["x-injected"]).toBeUndefined();
    }
    expect((await send("GET", `/audit?actor=${encodeURIComponent("' OR '1'='1")}`, bearer("admin"))).json().events).toEqual([]);
    expect((await admin.query("SELECT count(*)::int AS n FROM projects WHERE id = $1", [projectA])).rows[0].n).toBe(1);
  });

  it("never turns a stored javascript: URL into a link", async () => {
    for (const url of ["/dashboard", `/tasks/${ids.taskId}/review`]) {
      const response = await send("GET", url, bearer("admin"));
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain("javascript:");
    }
  });

  // Last on purpose: it reads everything the suite got back.
  it("never returns or logs a password, session token, provider key, private key or shared secret", async () => {
    await send("POST", "/auth/password-recovery", {}, { organizationId: orgA, email: `admin-${orgA}@sec.test` });
    await send("POST", "/auth/password-reset", {}, { token: "A".repeat(43), password });
    await send("POST", "/auth/login", {}, { organizationId: orgA, email: `admin-${orgA}@sec.test`, password: `${password}-wrong` });
    await send("POST", "/auth/login", { "content-type": "application/json" }, `${providerKey}{`);
    const secrets = [password, providerKey, runnerSecret, "sentinel-client-secret", "sentinel-made-up-token",
      "PRIVATE KEY", appKey.split("\n")[1]!, ...channelSecrets, ...Object.values(tokens)];
    // A parser error may quote the caller's own body back to that caller, never to the log.
    const answered = bodies.filter((body) => !body.includes("is not valid JSON")).join("\n");
    const logged = logs.join("");
    expect(logged.length).toBeGreaterThan(1000);
    for (const secret of secrets) {
      expect(answered.includes(secret), `response holds ${secret.slice(0, 12)}`).toBe(false);
      expect(logged.includes(secret), `log holds ${secret.slice(0, 12)}`).toBe(false);
    }
  });
});
