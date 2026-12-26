import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "@jev/auth";
import { createDatabasePool, createDeployment, createEnvironment, DEFAULT_MIGRATIONS_DIR, migrate } from "@jev/db";
import type { ModelGatewayRequest } from "@jev/model-gateway";
import { WorkOrderService } from "@jev/work-orders";
import { buildApi } from "./app.js";
import { channelOptions, type ChannelOptions } from "./channels.js";

// PLT-026/027. Webhooks and panel routes run with the RESTRICTED runtime role; Telegram and Meta are a local
// fake; the model is a fake. No request leaves this machine.
const admin = createDatabasePool();
const role = `jev_rt_ch_${randomBytes(5).toString("hex")}`;
let runtime: Pool;
let app: ReturnType<typeof buildApi>;
let fake: Server;
let origin = "";
let channels: ChannelOptions;

const botToken = `123456:sentinel-bot-token-${randomBytes(16).toString("hex")}`;
const webhookSecret = `sentinel_hook_${randomBytes(20).toString("hex")}`;
const appSecret = randomBytes(16).toString("hex");
const verifyToken = `sentinel-verify-${randomBytes(20).toString("hex")}`;
const accessToken = `sentinel-access-${randomBytes(20).toString("hex")}`;
const phoneNumberId = "1065403522429";
const password = "channel-routes-password-1";
const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

const [org, project, other, repository] = Array.from({ length: 4 }, () => randomUUID()) as [string, string, string, string];
const sent: Array<{ to: string; text: string }> = [];
const downloads: string[] = [];
const logs: string[] = [];
/** What the fake answers for a WhatsApp media id. */
const media: Record<string, { url?: string; redirect?: boolean }> = {};
let failSends = false;

const brief = {
  goal: "g", requested_change: "c", in_scope: [], out_of_scope: [], observed_context: [], assumptions: [],
  open_questions: [], ambiguity_score: 0.1, change_radius: "LOCAL", risk_signals: [], documentation_depth: "L0",
  clarification_required: false, evidence_needed: []
};
const modelCalls: ModelGatewayRequest[] = [];
const fakeModel = { async execute(request: ModelGatewayRequest) {
  modelCalls.push(request);
  const content = request.agentRole.includes("contract")
    ? { intent_id: "x", acceptance_criteria: [{ criterion: "c", verification: "v" }], constraints: [], assumptions: [],
        non_goals: [], affected_requirements: [], compatibility_requirements: [], required_evidence: [],
        unresolved_decisions: [], specification_depth: "L0" }
    : brief;
  return { content: JSON.stringify(content), provider: "openai", model: "fake" } as never;
} };

const build = (withChannels = true) => buildApi({
  pool: runtime, channels: withChannels ? channels : undefined,
  workOrders: { intentGateway: fakeModel, intentTargets: [{ provider: "openai", model: "fake" }] },
  logStream: { write: (line) => { logs.push(line); } }
});

interface Person { id: string; token: string }
async function person(userRole: string, member = true): Promise<Person> {
  const id = randomUUID();
  const email = `${id}@channels.test`;
  await admin.query(
    "INSERT INTO users (id, organization_id, email, display_name, role, password_hash) VALUES ($1,$2,$3,'U',$4,$5)",
    [id, org, email, userRole, hashPassword(password)]);
  if (member && userRole !== "ADMIN") {
    await admin.query("INSERT INTO project_memberships (project_id, user_id, role) VALUES ($1,$2,$3)", [project, id, userRole]);
  }
  const token = (await app.inject({ method: "POST", url: "/auth/login",
    payload: { organizationId: org, email, password } })).json().token;
  return { id, token };
}
const panel = (who: Person, method: "GET" | "POST" | "DELETE", url: string, payload?: object) =>
  app.inject({ method, url, headers: { authorization: `Bearer ${who.token}` }, ...(payload ? { payload } : {}) });
const linkCode = async (who: Person, channel = "TELEGRAM", projectId: string | null = project): Promise<string> => {
  const response = await panel(who, "POST", "/channels/link-codes", { channel, ...(projectId ? { projectId } : {}) });
  expect(response.statusCode, response.body).toBe(201);
  return response.json().code;
};

async function until(check: () => unknown): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out");
}
const idle = async () => {
  await until(async () => !(await admin.query("SELECT 1 FROM channel_messages WHERE processed_at IS NULL")).rowCount);
  await new Promise((resolve) => setTimeout(resolve, 100));
};

// A database may be reused: senders and update ids are new in every run.
const run = Math.floor(Math.random() * 1e6) * 10_000;
const id = (n: number) => run + n;
let updates = run;
const telegram = (from: number, message: object, extra: { id?: number; secret?: string | null } = {}) => app.inject({
  method: "POST", url: "/webhooks/telegram",
  headers: { "content-type": "application/json",
    ...(extra.secret === null ? {} : { "x-telegram-bot-api-secret-token": extra.secret ?? webhookSecret }) },
  payload: JSON.stringify({ update_id: extra.id ?? ++updates, message: {
    chat: { id: from, type: "private" }, from: { id: from, is_bot: false }, ...message } })
});
/** Sends a text (or a message object) and returns the reply to that chat, if any. */
async function say(from: number, message: string | object, extra: { id?: number } = {}): Promise<string | undefined> {
  const before = sent.length;
  const response = await telegram(from, typeof message === "string" ? { text: message } : message, extra);
  expect(response.statusCode, response.body).toBe(200);
  await idle();
  return sent.slice(before).find((item) => item.to === String(from))?.text;
}
const codeIn = (reply: string | undefined) => /CONFIRMAR ([0-9a-f]{8})/.exec(reply ?? "")![1]!;

const whatsappBody = (from: string, message: object, id: string) => JSON.stringify({
  object: "whatsapp_business_account", entry: [{ id: "1", changes: [{ field: "messages", value: {
    messaging_product: "whatsapp", metadata: { phone_number_id: phoneNumberId },
    messages: [{ from, id, type: "text", ...message }] } }] }]
});
const sign = (raw: string) => `sha256=${createHmac("sha256", appSecret).update(raw).digest("hex")}`;
const whatsapp = (raw: string, signature = sign(raw)) => app.inject({ method: "POST", url: "/webhooks/whatsapp",
  headers: { "content-type": "application/json", "x-hub-signature-256": signature }, payload: raw });
let wamid = 0;
async function wa(from: string, message: object | string): Promise<string | undefined> {
  const before = sent.length;
  const raw = whatsappBody(from, typeof message === "string" ? { text: { body: message } } : message, `wamid.${run}.${++wamid}`);
  expect((await whatsapp(raw)).statusCode).toBe(200);
  await idle();
  return sent.slice(before).find((item) => item.to === from)?.text;
}
const orders = async () => (await admin.query(
  "SELECT count(*)::int AS n FROM orders WHERE project_id = $1 AND work_type <> 'SYSTEM_INTAKE'", [project])).rows[0].n as number;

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

  fake = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const { pathname } = new URL(request.url!, "http://fake");
      const json = (value: unknown, status = 200) =>
        response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
      const bearer = request.headers.authorization === `Bearer ${accessToken}`;
      if (pathname === `/bot${botToken}/sendMessage`) {
        const message = JSON.parse(body);
        expect(message.parse_mode).toBeUndefined();
        if (failSends) return json({ ok: false }, 500);
        sent.push({ to: message.chat_id, text: message.text });
        return json({ ok: true });
      }
      if (pathname === `/bot${botToken}/getFile`) {
        return json({ ok: true, result: { file_path: `photos/${JSON.parse(body).file_id}.png` } });
      }
      if (pathname.startsWith(`/file/bot${botToken}/photos/`)) {
        downloads.push(pathname.split("/").pop()!);
        return response.end(png);
      }
      if (pathname === `/v27.0/${phoneNumberId}/messages` && bearer) {
        const message = JSON.parse(body);
        sent.push({ to: message.to, text: message.text.body });
        return json({ messages: [{ id: "x" }] });
      }
      const found = /^\/(v27\.0|media)\/(\d+)$/.exec(pathname);
      if (found && bearer) {
        const [, kind, id] = found;
        if (kind === "v27.0") return json({ url: media[id!]?.url ?? `${origin}/media/${id}`, file_size: png.length });
        downloads.push(id!);
        return media[id!]?.redirect ? response.writeHead(302, { Location: "http://127.0.0.1:1/" }).end() : response.end(png);
      }
      return json({}, 404);
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  channels = { panelOrigin: "https://jev.test",
    telegram: { botToken, webhookSecret, apiUrl: origin },
    whatsapp: { appSecret, verifyToken, accessToken, phoneNumberId, apiUrl: origin, mediaOrigin: origin } };

  app = build();
  await app.ready();
  await admin.query("INSERT INTO organizations (id, name) VALUES ($1, 'Channels')", [org]);
  await admin.query("INSERT INTO projects (id, organization_id, name) VALUES ($1,$2,'Espacore'), ($3,$2,'Secreto')",
    [project, org, other]);
  await admin.query(
    `INSERT INTO repositories (id, project_id, full_name, role, primary_repository, default_branch, staging_branch)
     VALUES ($1,$2,$3,'backend',TRUE,'main','staging')`, [repository, project, `novo34/ch-${repository}`]);
}, 60_000);

afterAll(async () => {
  await app?.close();
  await runtime?.end();
  fake?.close();
  await admin.query(`DROP OWNED BY "${role}"`);
  await admin.query(`DROP ROLE "${role}"`);
  await admin.end();
});

describe("configuration", () => {
  it("is off without variables and refuses half of them", async () => {
    expect(await channelOptions({ JEV_TELEGRAM_BOT_TOKEN: "", JEV_WHATSAPP_PHONE_NUMBER_ID: "" })).toBeUndefined();
    await expect(channelOptions({ JEV_TELEGRAM_BOT_TOKEN: botToken })).rejects.toThrow("TELEGRAM_CONFIGURATION_INCOMPLETE");
    await expect(channelOptions({ JEV_WHATSAPP_PHONE_NUMBER_ID: "1" })).rejects.toThrow("WHATSAPP_CONFIGURATION_INCOMPLETE");
    const complete = { JEV_TELEGRAM_BOT_TOKEN: botToken, JEV_TELEGRAM_WEBHOOK_SECRET: webhookSecret };
    await expect(channelOptions(complete)).rejects.toThrow("JEV_PANEL_ORIGIN_REQUIRED");
    expect(await channelOptions({ ...complete, JEV_PANEL_ORIGIN: "https://jev.test/x" })).toEqual(
      { panelOrigin: "https://jev.test", telegram: { botToken, webhookSecret }, whatsapp: undefined });
  });

  it("has no webhooks, offers no channel and calls nobody by default", async () => {
    const off = build(false);
    await off.ready();
    try {
      for (const [method, url] of [["POST", "/webhooks/telegram"], ["GET", "/webhooks/whatsapp"], ["POST", "/webhooks/whatsapp"]] as const) {
        expect((await off.inject({ method, url, payload: {} })).statusCode).toBe(404);
      }
      const who = await person("ADMIN");
      const auth = { authorization: `Bearer ${who.token}` };
      expect((await off.inject({ method: "GET", url: "/channels", headers: auth })).json().enabled).toEqual([]);
      expect((await off.inject({ method: "POST", url: "/channels/link-codes", headers: auth,
        payload: { channel: "TELEGRAM" } })).statusCode).toBe(409);
      expect(sent).toEqual([]);
    } finally { await off.close(); }
  });
});

describe("Telegram", () => {
  let chat = id(4001);
  let dev: Person;
  beforeAll(async () => { dev = await person("DEVELOPER"); });

  it("checks the secret header before anything", async () => {
    for (const secret of [null, "", "wrong", `${webhookSecret}x`]) {
      expect((await telegram(chat, { text: "estado" }, { secret })).statusCode).toBe(401);
    }
    expect((await admin.query("SELECT 1 FROM channel_messages WHERE sender = $1", [String(chat)])).rowCount).toBe(0);
  });

  it("tells a stranger nothing, ignores groups and keeps no content", async () => {
    const reply = await say(id(9001), "estado\nproyecto: Espacore");
    expect(reply).toContain("no está vinculado");
    expect(reply).not.toMatch(/Espacore|Secreto/);
    expect(await say(id(9002), { chat: { id: -5, type: "group" }, text: "estado" })).toBeUndefined();
    expect((await admin.query("SELECT sender, payload FROM channel_messages WHERE sender = ANY($1)", [[String(id(9001)), String(id(9002))]])).rows)
      .toEqual([{ sender: String(id(9001)), payload: null }]);
  });

  it("links with a one-time code stored only as a hash", async () => {
    const first = await linkCode(dev);
    const code = await linkCode(dev);
    const stored = (await admin.query("SELECT code_hash FROM channel_link_codes WHERE user_id = $1", [dev.id])).rows;
    expect(JSON.stringify(stored)).not.toContain(code);
    expect(stored.map((row) => row.code_hash)).toContain(createHash("sha256").update(code).digest("hex"));
    // Only the newest code works, once, and before it expires.
    expect(await say(chat, `vincular ${first}`)).toContain("no sirve");
    expect(await say(chat, `/start ${code}.`)).toContain("Cuenta vinculada");
    expect(await say(id(9003), `vincular ${code}`)).toContain("no sirve");
    const expired = await linkCode(dev);
    await admin.query("UPDATE channel_link_codes SET expires_at = NOW() - INTERVAL '1 second' WHERE consumed_at IS NULL");
    expect(await say(id(9004), `vincular ${expired}`)).toContain("no sirve");
    const listed = (await panel(dev, "GET", "/channels")).json();
    expect(listed.links).toMatchObject([{ channel: "TELEGRAM", endsWith: String(chat).slice(-4), projectName: "Espacore" }]);
    expect(listed.projects).toEqual([{ id: project, name: "Espacore" }]);
    expect((await panel(dev, "POST", "/channels/link-codes", { channel: "TELEGRAM", projectId: other })).statusCode).toBe(404);
  });

  it("creates nothing until the shown proposal is confirmed, once", async () => {
    const before = { orders: await orders(), calls: modelCalls.length };
    const reply = await say(chat, "pedido: Cambia el título de la portada\npor «Hola <b>mundo</b>»");
    expect(reply).toContain("«Espacore»");
    expect(reply).toContain("Hola <b>mundo</b>");
    const code = codeIn(reply);
    expect({ orders: await orders(), calls: modelCalls.length }).toEqual(before);
    expect(await say(chat, "CONFIRMAR 00000000")).toContain("No hay ninguna propuesta");
    const id = ++updates;
    expect(await say(chat, `confirmar ${code}`, { id })).toMatch(/Pedido [0-9a-f]{8} creado/);
    expect(await orders()).toBe(before.orders + 1);
    // The provider redelivers, and the person repeats: neither creates a second order.
    expect(await say(chat, `confirmar ${code}`, { id })).toBeUndefined();
    expect(await say(chat, `confirmar ${code}`)).toContain("ya se usó");
    expect(await orders()).toBe(before.orders + 1);
    expect((await admin.query("SELECT payload FROM channel_messages WHERE payload IS NOT NULL")).rowCount).toBe(0);
  });

  it("does not run a cancelled, replaced or expired proposal", async () => {
    const before = await orders();
    const first = codeIn(await say(chat, "pedido: uno"));
    const second = codeIn(await say(chat, "pedido: dos"));
    expect(await say(chat, `confirmar ${first}`)).toContain("No hay ninguna propuesta");
    expect(await say(chat, `cancelar ${second}`)).toContain("Cancelado");
    const third = codeIn(await say(chat, "pedido: tres"));
    await admin.query("UPDATE command_proposals SET expires_at = NOW() - INTERVAL '1 second' WHERE consumed_at IS NULL");
    for (const code of [second, third]) expect(await say(chat, `confirmar ${code}`)).toContain("No hay ninguna propuesta");
    expect(await orders()).toBe(before);
  });

  it("never guesses the project", async () => {
    expect(await say(chat, "pedido: x\nproyecto: Espa")).toContain("nombre exacto");
    expect(await say(chat, "pedido: x\nproyecto: Secreto")).toContain("No encuentro");
    expect(await say(chat, "pedido: x\nproyecto: espacore")).toContain("CONFIRMAR");
  });

  it("takes attachments into intake with the roles the person gives, never invented", async () => {
    const before = await orders();
    await say(chat, "pedido: Rediseña la portada\ntipo: rediseño\nzona: home.hero");
    const unlabelled = await say(chat, { photo: [{ file_id: "small" }, { file_id: "shot", file_size: png.length }] });
    expect(unlabelled).toContain("Falta el rol");
    expect(await say(chat, `confirmar ${codeIn(unlabelled)}`)).toContain("Falta el rol");
    expect(await say(chat, "rol: actual")).toContain("rol: referencia");
    const complete = await say(chat, { document: { file_id: "ref", file_name: "../ref.png", file_size: png.length },
      caption: "rol: referencia" });
    expect(complete).toContain("Adjunto 2: ../ref.png (referencia)");
    expect(downloads).toEqual([]);
    expect(await say(chat, `confirmar ${codeIn(complete)}`)).toContain("creado");
    expect(await orders()).toBe(before + 1);
    expect(downloads).toEqual(["shot.png", "ref.png"]);
    expect((await admin.query(
      `SELECT kind, role, filename, size_bytes FROM intake_attachments WHERE project_id = $1 ORDER BY position`,
      [project])).rows).toEqual([
      { kind: "IMAGE", role: "CURRENT_BASE", filename: "foto.png", size_bytes: png.length },
      { kind: "FILE", role: "STYLE_REFERENCE", filename: "ref.png", size_bytes: png.length }
    ]);
    expect(await say(chat, "pedido: y\nenlace: referencia http://example.test")).toContain("https");
    expect(await say(chat, { document: { file_id: "big", file_size: 6 * 1024 * 1024 }, caption: "pedido: z" }))
      .toContain("demasiado grandes");
  });

  it("shows status and the staging link only of what the person can read", async () => {
    const order = (await admin.query(
      "SELECT id FROM orders WHERE project_id = $1 AND work_type <> 'SYSTEM_INTAKE' LIMIT 1", [project])).rows[0].id as string;
    const task = await new WorkOrderService(admin).createTask({ projectId: project, orderId: order, title: "Portada" });
    const environment = await createEnvironment(admin, { projectId: project, repositoryId: repository, kind: "staging", name: "s" });
    await createDeployment(admin, { projectId: project, repositoryId: repository, environmentId: environment, taskId: task.id,
      revision: "a".repeat(40), status: "READY", url: "https://staging.espacore.test", provider: "dokploy", metadata: {} });
    expect(await say(chat, "estado")).toContain(order.slice(0, 8));
    const detail = await say(chat, `estado ${order.slice(0, 8)}`);
    expect(detail).toContain("Staging: https://staging.espacore.test");
    expect(detail).toContain(`https://jev.test/#revision/${task.id}`);

    const outsider = await person("DEVELOPER", false);
    await say(id(4002), `vincular ${await linkCode(outsider, "TELEGRAM", null)}`);
    expect(await say(id(4002), `estado ${order.slice(0, 8)}`)).toContain("No encuentro");
    expect(await say(id(4002), "estado\nproyecto: Espacore")).not.toContain(order.slice(0, 8));
  });

  it("moves the link to the newest account and drops a flood from one sender", async () => {
    expect(await say(id(4100), `vincular ${await linkCode(dev)}`)).toContain("Cuenta vinculada");
    expect((await admin.query("SELECT external_id FROM channel_links WHERE user_id = $1 AND revoked_at IS NULL", [dev.id])).rows)
      .toEqual([{ external_id: String(id(4100)) }]);
    chat = id(4100);
    for (let i = 0; i < 35; i++) await telegram(id(4200), { text: "hola" });
    await idle();
    expect((await admin.query("SELECT count(*)::int AS n FROM channel_messages WHERE sender = $1", [String(id(4200))])).rows[0].n).toBe(30);
  });

  it("sends approvals, merges, production and deletions to the panel", async () => {
    for (const text of ["aprueba la tarea Portada", "fusiona todo", "despliega a producción", "borra el proyecto", "apruebo"]) {
      expect(await say(chat, text), text).toContain("desde este canal");
    }
    expect((await admin.query("SELECT 1 FROM approvals a JOIN tasks t ON t.id = a.task_id WHERE t.project_id = $1", [project])).rowCount).toBe(0);
  });

  it("does not keep a pasted credential", async () => {
    expect(await say(chat, `pedido: usa ghp_${"a".repeat(36)}`)).toContain("credencial");
  });

  it("uses a long message whole or not at all", async () => {
    const pending = async () => (await admin.query("SELECT count(*)::int AS n FROM command_proposals WHERE project_id = $1", [project])).rows[0].n;
    const before = await pending();
    expect(await say(chat, `pedido: ${"a".repeat(8200)}\nproyecto: Otro`)).toContain("no se ha usado nada");
    expect(await pending()).toBe(before);
    const shown = await say(chat, `pedido: ${"a".repeat(4500)} fin`);
    expect(shown).toContain("1500 de 4504");
    const { params } = (await admin.query(
      "SELECT params FROM command_proposals WHERE project_id = $1 ORDER BY created_at DESC LIMIT 1", [project])).rows[0];
    expect(params.text.endsWith("a fin")).toBe(true);
    await say(chat, `cancelar ${/CONFIRMAR ([0-9a-f]{8})/.exec(shown!)![1]}`);
  });

  it("follows the permissions of this moment: viewer, removed, disabled and revoked", async () => {
    const before = await orders();
    const code = codeIn(await say(chat, "pedido: algo"));
    await admin.query("UPDATE users SET role = 'AUDITOR' WHERE id = $1", [dev.id]);
    expect(await say(chat, `confirmar ${code}`)).toContain("Tu rol");
    await admin.query("DELETE FROM project_memberships WHERE user_id = $1", [dev.id]);
    expect(await say(chat, "estado")).not.toContain("Espacore");
    await admin.query("UPDATE users SET status = 'DISABLED' WHERE id = $1", [dev.id]);
    expect(await say(chat, "estado")).toContain("no está vinculado");
    expect(await orders()).toBe(before);
    await admin.query("UPDATE users SET status = 'ACTIVE', role = 'DEVELOPER' WHERE id = $1", [dev.id]);

    const someone = await person("DEVELOPER");
    await say(id(4003), `vincular ${await linkCode(someone)}`);
    const [link] = (await panel(someone, "GET", "/channels")).json().links;
    expect((await panel(dev, "DELETE", `/channels/links/${link.id}`)).statusCode).toBe(404);
    expect((await panel(someone, "DELETE", `/channels/links/${link.id}`)).statusCode).toBe(204);
    expect(await say(id(4003), "estado")).toContain("no está vinculado");
    expect((await panel(await person("CLIENT"), "GET", "/channels")).statusCode).toBe(403);
  });

  it("keeps a stored message when a process dies and handles it once after the restart", async () => {
    const someone = await person("DEVELOPER");
    await say(id(4004), `vincular ${await linkCode(someone)}`);
    // As left by a process that claimed it and died.
    await admin.query(
      `INSERT INTO channel_messages (channel, message_id, sender, payload, attempts, locked_until)
       VALUES ('TELEGRAM',$1,$2,'{"text":"estado"}', 1, NOW() - INTERVAL '1 second')`, [`crashed.${run}`, String(id(4004))]);
    const before = sent.length;
    const restarted = build();
    await restarted.ready();
    try {
      await idle();
      expect(sent.slice(before).filter((item) => item.to === String(id(4004)))).toHaveLength(1);
    } finally { await restarted.close(); }
  });

  it("logs a failed reply by its code, without the URL or the token", async () => {
    failSends = true;
    try { await say(id(9005), "hola"); } finally { failSends = false; }
    await until(() => logs.join("").includes("CHANNEL_API_500"));
    const logged = logs.join("");
    for (const secret of [botToken, webhookSecret, appSecret, verifyToken, accessToken]) expect(logged).not.toContain(secret);
  });
});

describe("WhatsApp", () => {
  const phone = `346${run}`;
  let dev: Person;
  beforeAll(async () => { dev = await person("DEVELOPER"); });

  it("answers the subscription challenge only to the verify token", async () => {
    const get = (token: string, mode = "subscribe") => app.inject({ method: "GET",
      url: `/webhooks/whatsapp?hub.mode=${mode}&hub.verify_token=${encodeURIComponent(token)}&hub.challenge=1158201444` });
    expect((await get(verifyToken)).body).toBe("1158201444");
    expect((await get("wrong")).statusCode).toBe(403);
    expect((await get(verifyToken, "x")).statusCode).toBe(403);
    expect(logs.join("")).not.toContain(verifyToken);
  });

  it("verifies the signature over the exact bytes and limits the body", async () => {
    const raw = whatsappBody(phone, { text: { body: "h\\u00f3la" } }, `wamid.signed.${run}`);
    for (const signature of ["", "sha256=00", sign(`${raw} `), `sha256=${createHmac("sha256", "x").update(raw).digest("hex")}`]) {
      expect((await whatsapp(raw, signature)).statusCode).toBe(401);
    }
    // Same JSON, different bytes.
    expect((await whatsapp(JSON.stringify(JSON.parse(raw), null, 1), sign(raw))).statusCode).toBe(401);
    const huge = "x".repeat(3 * 1024 * 1024 + 1);
    expect((await whatsapp(huge)).statusCode).toBe(413);
    const broken = "{";
    expect((await whatsapp(broken)).statusCode).toBe(400);
    expect((await admin.query("SELECT 1 FROM channel_messages WHERE message_id = $1", [`wamid.signed.${run}`])).rowCount).toBe(0);
  });

  it("links, proposes, downloads from the media host only and creates one order", async () => {
    expect(await wa(phone, `vincular ${await linkCode(dev, "WHATSAPP")}`)).toContain("Cuenta vinculada");
    const before = await orders();
    const code = codeIn(await wa(phone, { type: "image", image: { id: "111", caption: "pedido: Usa esta imagen\nrol: resultado" } }));
    expect(await wa(phone, `CONFIRMAR ${code}`)).toContain("creado");
    expect(downloads).toContain("111");
    expect(await orders()).toBe(before + 1);

    for (const [id, answer] of [["222", { url: "http://127.0.0.2:1/media/222" }], ["333", { redirect: true }]] as const) {
      media[id] = answer;
      const bad = codeIn(await wa(phone, { type: "document", document: { id, caption: "pedido: otra\nrol: requisitos", filename: "r.pdf" } }));
      expect(await wa(phone, `CONFIRMAR ${bad}`), id).toContain("No se ha creado");
    }
    expect(downloads).not.toContain("222");
    expect(await orders()).toBe(before + 1);
  });

  it("stores a redelivered message once and ignores groups, other numbers and statuses", async () => {
    const before = sent.length;
    const raw = whatsappBody(phone, { text: { body: "estado" } }, `wamid.twice.${run}`);
    await Promise.all([whatsapp(raw), whatsapp(raw)]);
    await idle();
    await whatsapp(raw);
    await idle();
    expect(sent.length).toBe(before + 1);
    expect(await wa(phone, { text: { body: "estado" }, group_id: "g" })).toBeUndefined();
    for (const other of [whatsappBody(phone, { text: { body: "estado" } }, `wamid.other.${run}`).replace(phoneNumberId, "999"),
      JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: phoneNumberId }, statuses: [{}] } }] }] })]) {
      expect((await whatsapp(other)).statusCode).toBe(200);
    }
    await idle();
    expect(sent.length).toBe(before + 1);
  });
});
