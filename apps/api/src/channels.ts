import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Pool } from "pg";
import { AuthError, authorizeProject, type AuthenticatedUser } from "@jev/auth";
import { recordAudit } from "@jev/control";
import { SECRET_PATTERN } from "@jev/execution-plan";
import type { IntentBriefGenerator } from "@jev/work-orders";
import { loadSharedSecret } from "@jev/shared";
import { requireAuthenticatedUser, withinLimit } from "./auth.js";
import { REAL_ORDER, SCOPE } from "./dashboard.js";
import { checkLink, INTAKE_LIMITS, INTAKE_TYPES, IntakeError, submitIntake, visualFailures } from "./intake.js";
import { visibleTo } from "./notifications.js";
import { telegramAdapter, type TelegramConfig } from "./telegram.js";
import { whatsappAdapter, type WhatsAppConfig } from "./whatsapp.js";
import { fail, resolveGenerator, type WorkOrderRoutesOptions } from "./work-orders.js";

// PLT-026/027. The core both channels share. A message is untrusted data from somebody who may be anyone:
// it is authenticated by the provider's mechanism, stored once, and then acts only as the linked user with the
// permissions that user has at that moment. The only effect is creating an order, after a separate and
// single-use confirmation. Approvals, merges, production and deletions are never done from a channel.
// Names of Foundation: channels/runtime.py.

type Channel = "TELEGRAM" | "WHATSAPP";
export interface ChannelFile { id: string; name: string; image: boolean; size?: number }
export interface Incoming { messageId: string; sender: string; group: boolean; text: string; file?: ChannelFile }
export interface ChannelAdapter {
  channel: Channel;
  bodyLimit: number;
  authentic(headers: IncomingHttpHeaders, raw: Buffer): boolean;
  /** The subscription handshake, for providers that have one. */
  challenge?(query: Record<string, unknown>): string | undefined;
  parse(body: unknown): Incoming[];
  send(to: string, text: string): Promise<void>;
  download(file: ChannelFile, maxBytes: number): Promise<Buffer>;
}

export interface ChannelOptions {
  /** Where the panel lives, for the links in the replies. */
  panelOrigin: string;
  telegram?: TelegramConfig;
  whatsapp?: WhatsAppConfig;
}

/** A channel is off unless all of its variables are set; a partial set stops the start. */
export async function channelOptions(env: Record<string, string | undefined>): Promise<ChannelOptions | undefined> {
  const group = async (name: string, secrets: string[], plain: string[] = []) => {
    const values = [...await Promise.all(secrets.map((key) => loadSharedSecret(env, key))), ...plain.map((key) => env[key]?.trim())];
    if (values.every((value) => !value)) return undefined;
    if (values.some((value) => !value)) throw new Error(`${name}_CONFIGURATION_INCOMPLETE`);
    return values as string[];
  };
  const telegram = await group("TELEGRAM", ["JEV_TELEGRAM_BOT_TOKEN", "JEV_TELEGRAM_WEBHOOK_SECRET"]);
  const whatsapp = await group("WHATSAPP",
    ["JEV_WHATSAPP_APP_SECRET", "JEV_WHATSAPP_VERIFY_TOKEN", "JEV_WHATSAPP_ACCESS_TOKEN"], ["JEV_WHATSAPP_PHONE_NUMBER_ID"]);
  if (!telegram && !whatsapp) return undefined;
  const origin = env.JEV_PANEL_ORIGIN?.trim() ?? "";
  if (!URL.canParse(origin) || new URL(origin).protocol !== "https:") throw new Error("JEV_PANEL_ORIGIN_REQUIRED");
  return {
    panelOrigin: new URL(origin).origin,
    telegram: telegram && { botToken: telegram[0]!, webhookSecret: telegram[1]! },
    whatsapp: whatsapp && { appSecret: whatsapp[0]!, verifyToken: whatsapp[1]!, accessToken: whatsapp[2]!,
      phoneNumberId: whatsapp[3]!, apiVersion: env.JEV_WHATSAPP_API_VERSION?.trim() || undefined }
  };
}

/** Provider calls: bounded, no redirects, and errors that never carry the URL (Telegram's holds the token). */
export async function providerFetch(url: string, init: RequestInit, timeoutMs = 10_000): Promise<Response> {
  const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) })
    .catch(() => { throw new Error("CHANNEL_API_UNREACHABLE"); });
  if (response.ok) return response;
  await response.body?.cancel();
  throw new Error(`CHANNEL_API_${response.status}`);
}

export async function readCapped(response: Response, maxBytes: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    // Leaving the loop early cancels the body.
    for await (const chunk of response.body!) {
      total += chunk.length;
      if (total > maxBytes) break;
      chunks.push(chunk);
    }
  } catch {
    throw new Error("CHANNEL_API_UNREACHABLE");
  }
  if (total > maxBytes) throw new IntakeError(413, "INTAKE_TOO_LARGE", ["attachment_too_large"]);
  return Buffer.concat(chunks);
}

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_MINUTES = 10;
const PROPOSAL_MINUTES = 5;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
// Anything after the code is dropped with the message, so a code is never stored in clear.
const LINK_CODE = /^\s*(?:\/start|vincular)\s+([A-Z2-9]{10})\b/i;
// Above what either provider delivers in one message (4096 characters). Longer is refused, never cut.
const MAX_TEXT = 8192;
const FIELD = /^\s*(pedido|proyecto|tipo|zona|rol|enlace)\s*:\s*(.*)$/i;
const FORBIDDEN_HERE = /^(aprueb|aprob|rechaz|fusion|despl[ie]|public|borr|elimin|revert|revier|vuelve atr|producci)/i;

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[_\s]+/g, " ").trim();
const ROLE_WORDS: Record<string, string> = {
  actual: "CURRENT_BASE", editar: "EDIT_TARGET", referencia: "STYLE_REFERENCE", resultado: "DESIRED_RESULT",
  requisitos: "REQUIREMENT_DOCUMENT"
};
const TYPE_WORDS: Record<string, string> = {
  general: "GENERAL", sustituir: "IMAGE_REPLACEMENT", generar: "IMAGE_GENERATION", editar: "IMAGE_EDIT",
  rediseno: "UI_REFERENCE_REDESIGN"
};
const roleOf = (word: string) => ROLE_WORDS[fold(word)]
  ?? Object.values(ROLE_WORDS).find((role) => fold(role) === fold(word));
const typeOf = (word: string) => TYPE_WORDS[fold(word)] ?? INTAKE_TYPES.find((type) => fold(type) === fold(word));
const wordOf = (words: Record<string, string>, value: string) => Object.keys(words).find((key) => words[key] === value);
const ROLE_HELP = `Roles: ${Object.keys(ROLE_WORDS).join(", ")}.`;

const GENERIC = "Este número o cuenta no está vinculado a JEV. Si usas JEV, genera un código en Ajustes del panel y envía: vincular CÓDIGO";
const HELP = `Puedo crear pedidos y decirte cómo van.

pedido: qué hay que hacer
proyecto: nombre exacto (si no es tu proyecto por defecto)
tipo: ${Object.keys(TYPE_WORDS).join(" | ")} (opcional)
zona: parte de la pantalla (para rediseño)
enlace: referencia https://...

Después envía las fotos o archivos con el pie «rol: referencia». ${ROLE_HELP}
estado -> últimos pedidos. estado ID -> detalle y enlaces.
Nada se crea hasta que respondas CONFIRMAR con el código. Aprobar, fusionar, desplegar y borrar se hace en el panel.`;
const INTAKE_ERRORS: Record<string, string> = {
  FORBIDDEN: "Tu rol no puede crear pedidos en este proyecto.",
  SECRET_REJECTED: "El texto o un archivo parece contener una credencial. No se ha guardado nada.",
  ATTACHMENT_QUOTA_EXCEEDED: "No queda espacio para más adjuntos en este proyecto u organización.",
  INTAKE_TOO_LARGE: "Adjuntos demasiado grandes: 5 MB por archivo, 12 MB y 6 adjuntos por pedido.",
  RATE_LIMITED: "Demasiados pedidos seguidos. Espera un minuto.",
  BUDGET_POLICY_REQUIRED: "El proyecto no tiene presupuesto. Un administrador debe definirlo.",
  BUDGET_EXCEEDED: "El presupuesto del proyecto no cubre la llamada al modelo.",
  REPOSITORY_NOT_FOUND: "El proyecto no tiene repositorio registrado.",
  CHANNEL_FILE_UNAVAILABLE: "No se ha podido descargar un adjunto. Vuelve a enviarlo.",
  visual_target_area_required: "Falta la zona (línea «zona: ...»).",
  visual_references_required: "Falta al menos un adjunto.",
  style_reference_required: "Falta un adjunto con «rol: referencia».",
  edit_target_required: "Falta un adjunto con «rol: editar».",
  attachment_type_forbidden: "Solo se admiten PNG, JPEG, GIF, WebP, PDF y texto.",
  attachment_source_scheme_forbidden: "Los enlaces deben empezar por https://.",
  attachment_source_private_host_forbidden: "No se admiten enlaces a direcciones locales o privadas.",
  attachment_source_missing: "El enlace no es válido."
};

interface Draft { kind: string; role: string | null; file?: ChannelFile; url?: string }
interface Proposal { text: string; intakeType: string; targetArea: string | null; attachments: Draft[] }
interface Payload { text?: string; file?: ChannelFile; linkHash?: string; secret?: true; tooLong?: true }
interface Project { id: string; name: string }
interface Link { id: string; projectId: string | null; actor: AuthenticatedUser }

/** What may be stored of a message: never a link code in clear, never a pasted credential. */
function payloadOf(message: Incoming): Payload {
  // PostgreSQL JSON refuses NUL and lone surrogates; a message must never be stuck being redelivered.
  const clean = (text: string, max: number) => text.slice(0, max).replace(/[\u0000\p{Cs}]/gu, "");
  if (message.text.length > MAX_TEXT) return { tooLong: true };
  const text = clean(message.text, MAX_TEXT);
  const code = LINK_CODE.exec(text);
  if (code) return { linkHash: sha256(code[1]!.toUpperCase()) };
  const file = message.file && { ...message.file, name: clean(message.file.name, 200), id: clean(message.file.id, 500) };
  if (SECRET_PATTERN.test(text) || SECRET_PATTERN.test(file?.name ?? "")) return { secret: true };
  return { text, file };
}

export function registerChannelRoutes(
  app: FastifyInstance, pool: Pool, channels: ChannelOptions | undefined, workOrders: WorkOrderRoutesOptions = {}
): void {
  const adapters = new Map<Channel, ChannelAdapter>();
  if (channels?.telegram) adapters.set("TELEGRAM", telegramAdapter(channels.telegram));
  if (channels?.whatsapp) adapters.set("WHATSAPP", whatsappAdapter(channels.whatsapp));
  const panel = channels?.panelOrigin ?? "";
  // One per app: the gateway's circuit breaker lives in memory.
  let generator: IntentBriefGenerator | undefined;
  const intentGenerator = () => generator ??= resolveGenerator(pool, workOrders);

  const audit = (link: { actor: AuthenticatedUser }, action: string, targetId: string, projectId: string | null,
    details: Record<string, unknown>) => recordAudit(pool, { actor: link.actor, correlationId: randomUUID() },
    { action, commandId: targetId, projectId: projectId ?? "", targetId }, "SUCCESS", details, projectId);

  // ---- What a linked person can ask -------------------------------------------------------------

  const projectsOf = async (actor: AuthenticatedUser) => (await pool.query(
    `SELECT p.id, p.name FROM projects p WHERE ${SCOPE} ORDER BY lower(p.name), p.id`, visibleTo(actor))).rows as Project[];

  /** The project the person named exactly, else the default of the link; never a guess. */
  async function projectFor(link: Link, named: string | undefined): Promise<Project | string> {
    const projects = await projectsOf(link.actor);
    const found = named ? projects.filter((project) => fold(project.name) === fold(named))
      : projects.filter((project) => project.id === link.projectId);
    if (found.length === 1) return found[0]!;
    return `${named ? "No encuentro un único proyecto tuyo con ese nombre exacto." : "¿En qué proyecto?"} Añade una línea «proyecto: nombre».${
      projects.length ? ` Tus proyectos: ${projects.slice(0, 20).map((project) => project.name).join(", ")}.` : ""}`;
  }

  async function status(link: Link, orderPrefix: string | undefined, named: string | undefined): Promise<string> {
    if (!orderPrefix) {
      const project = await projectFor(link, named);
      if (typeof project === "string") return project;
      await authorizeProject(pool, link.actor, project.id, "project:read");
      const orders = (await pool.query(
        `SELECT o.id, o.status, o.objective FROM orders o WHERE o.project_id = $1 AND ${REAL_ORDER}
          ORDER BY o.created_at DESC, o.id LIMIT 5`, [project.id])).rows;
      return orders.length ? `Pedidos de ${project.name}:\n${orders.map((order) =>
        `${order.id.slice(0, 8)} [${order.status}] ${order.objective.slice(0, 80)}`).join("\n")}\nDetalle: estado ID`
        : `${project.name} no tiene pedidos.`;
    }
    const [order, another] = (await pool.query(
      `SELECT o.id, o.status, o.objective, p.id AS "projectId", p.name FROM orders o JOIN projects p ON p.id = o.project_id
        WHERE ${SCOPE} AND ${REAL_ORDER} AND left(o.id::text, 8) = $4 LIMIT 2`,
      [...visibleTo(link.actor), orderPrefix.toLowerCase()])).rows;
    if (!order || another) return "No encuentro ese pedido entre los tuyos.";
    await authorizeProject(pool, link.actor, order.projectId, "project:read");
    // The latest deployment of each task: an older READY one may no longer be what staging serves.
    const tasks = (await pool.query(
      `SELECT t.id, t.title, t.status, d.url FROM tasks t LEFT JOIN LATERAL (
          SELECT CASE WHEN x.status = 'READY' AND x.url ~* '^https://' THEN x.url END AS url
            FROM deployments x JOIN environments e ON e.id = x.environment_id AND e.kind = 'staging'
           WHERE x.task_id = t.id ORDER BY x.created_at DESC, x.id LIMIT 1) d ON TRUE
        WHERE t.order_id = $1 AND t.project_id = $2 ORDER BY t.created_at, t.id LIMIT 8`, [order.id, order.projectId])).rows;
    return [`Pedido ${order.id.slice(0, 8)} de ${order.name}: ${order.status}`, order.objective.slice(0, 300),
      ...tasks.map((task) => `- ${task.title.slice(0, 80)}: ${task.status}${
        task.url ? `\n  Staging: ${task.url}` : ""}\n  Revisión: ${panel}/#revision/${task.id}`),
      tasks.length ? "" : "Todavía no tiene tareas.", `Proyecto: ${panel}/#proyecto/${order.projectId}`
    ].filter(Boolean).join("\n");
  }

  /** The one pending proposal of a link; `code` narrows it to the one the person was shown. */
  const pending = async (link: Link, code?: string) => (await pool.query(
    `SELECT id, project_id AS "projectId", params FROM command_proposals
      WHERE session_id = $1 AND user_id = $2 AND organization_id = $3 AND action = 'CHANNEL_CREATE_ORDER'
        AND consumed_at IS NULL AND expires_at > NOW() AND ($4::text IS NULL OR left(id::text, 8) = $4)
      ORDER BY created_at DESC, id LIMIT 1`,
    [link.id, link.actor.id, link.actor.organizationId, code?.toLowerCase() ?? null])).rows[0] as
    { id: string; projectId: string; params: Proposal } | undefined;

  const discard = (link: Link) => pool.query(
    `UPDATE command_proposals SET consumed_at = NOW()
      WHERE session_id = $1 AND user_id = $2 AND action = 'CHANNEL_CREATE_ORDER' AND consumed_at IS NULL`,
    [link.id, link.actor.id]);

  const missingIn = (proposal: Proposal) => [
    ...(proposal.attachments.some((item) => !item.role) ? [`Falta el rol de un adjunto: responde «rol: ...». ${ROLE_HELP}`] : []),
    // A roleless attachment may still turn out to be the one that is missing.
    ...visualFailures(proposal.intakeType, proposal.attachments.map((item) => item.role), proposal.targetArea ?? undefined)
      .map((failure) => INTAKE_ERRORS[failure]!)
  ];

  /** Stores a proposal (replacing the previous one) and returns what the person has to confirm. */
  async function propose(link: Link, project: Project, proposal: Proposal): Promise<string> {
    await authorizeProject(pool, link.actor, project.id, "project:write");
    const { attachments } = proposal;
    if (attachments.length > INTAKE_LIMITS.attachments || attachments.some((item) => (item.file?.size ?? 0) > INTAKE_LIMITS.fileBytes)) {
      return INTAKE_ERRORS.INTAKE_TOO_LARGE!;
    }
    // Without a model the order would have no brief: say so now, not after the confirmation.
    try { intentGenerator(); } catch { return "No hay modelo configurado: ahora no se pueden crear pedidos."; }
    await discard(link);
    const id = randomUUID();
    const params = JSON.stringify(proposal);
    await pool.query(
      `INSERT INTO command_proposals (id, organization_id, user_id, session_id, project_id, action, params, fingerprint, expires_at)
       VALUES ($1,$2,$3,$4,$5,'CHANNEL_CREATE_ORDER',$6::jsonb,$7, NOW() + make_interval(mins => ${PROPOSAL_MINUTES}))`,
      [id, link.actor.organizationId, link.actor.id, link.id, project.id, params, sha256(`${id}|${link.id}|${project.id}|${params}`)]);
    await audit(link, "COMMAND_PROPOSED", id, project.id, { intent: "CHANNEL_CREATE_ORDER" });
    const code = id.slice(0, 8);
    const missing = missingIn(proposal);
    return [`Voy a crear un pedido en «${project.name}»:`, proposal.text.length > 1500
        ? `${proposal.text.slice(0, 1500)}… (se muestran 1500 de ${proposal.text.length} caracteres; el pedido lleva el texto completo)` : proposal.text,
      proposal.intakeType === "GENERAL" ? "" : `Tipo: ${wordOf(TYPE_WORDS, proposal.intakeType)}`,
      proposal.targetArea ? `Zona: ${proposal.targetArea}` : "",
      ...attachments.map((item, index) => `Adjunto ${index + 1}: ${(item.url ?? item.file!.name).slice(0, 200)} (${
        item.role ? wordOf(ROLE_WORDS, item.role) : "sin rol"})`),
      "El modelo analizará el pedido y su coste se carga al presupuesto del proyecto.",
      ...missing,
      `${missing.length ? "Cuando esté completo, responde" : "Responde"} CONFIRMAR ${code} (caduca en ${PROPOSAL_MINUTES} minutos) o CANCELAR ${code}.`
    ].filter(Boolean).join("\n");
  }

  async function confirm(link: Link, code: string, adapter: ChannelAdapter): Promise<string> {
    const gone = "No hay ninguna propuesta pendiente con ese código: ha caducado, ya se usó o no existe. No se ha hecho nada.";
    const found = await pending(link, code);
    if (!found) return gone;
    const missing = missingIn(found.params);
    if (missing.length) return missing.join("\n");
    // Single use: taken before anything runs, in one statement.
    if (!(await pool.query("UPDATE command_proposals SET consumed_at = NOW() WHERE id = $1 AND consumed_at IS NULL", [found.id]))
      .rowCount) return gone;
    await audit(link, "COMMAND_CONFIRMED", found.id, found.projectId, { intent: "CHANNEL_CREATE_ORDER" });
    const { text, intakeType, targetArea, attachments } = found.params;
    try {
      // The same allowance as the panel route: each order pays for a model call.
      if (!withinLimit(`intake:${link.actor.id}`, 10)) throw new IntakeError(429, "RATE_LIMITED");
      // Nothing is downloaded for somebody who may no longer write; submitIntake checks again.
      await authorizeProject(pool, link.actor, found.projectId, "project:write");
      let left = INTAKE_LIMITS.messageBytes;
      const files = [];
      for (const item of attachments) {
        const content = item.file && await adapter.download(item.file, Math.min(left, INTAKE_LIMITS.fileBytes));
        left -= content?.length ?? 0;
        files.push({ kind: item.kind, role: item.role!, url: item.url, filename: item.file?.name, content });
      }
      const { order } = await submitIntake(pool, link.actor, found.projectId,
        { text, intakeType, targetArea: targetArea ?? undefined, attachments: files },
        { generator: intentGenerator, correlationId: found.id });
      return `Pedido ${order.id.slice(0, 8)} creado. Escribe «estado ${order.id.slice(0, 8)}».\n${panel}/#proyecto/${found.projectId}`;
    } catch (error) {
      const codes = error instanceof IntakeError ? [...error.failures, error.code]
        : [(error as { code?: string }).code ?? (error as Error).message];
      const known = codes.map((value) => INTAKE_ERRORS[value]).find(Boolean);
      if (!known) app.log.error({ err: error }, "channel order failed");
      return `No se ha creado el pedido. ${known ?? "Revisa el proyecto en el panel antes de repetirlo."}`;
    }
  }

  async function answerTo(link: Link, payload: Payload, adapter: ChannelAdapter): Promise<string> {
    const text = (payload.text ?? "").trim();
    const fields: Record<string, string> = {};
    const links: string[] = [];
    let last = "";
    for (const line of text.split("\n")) {
      const [, key, value] = FIELD.exec(line) ?? [];
      if (key?.toLowerCase() === "enlace") links.push(value!.trim());
      else if (key) fields[last = key.toLowerCase()] = value!.trim();
      // The objective may take several lines.
      else if (last === "pedido") fields.pedido += `\n${line}`;
    }
    const role = fields.rol === undefined ? null : roleOf(fields.rol);
    if (role === undefined) return `No conozco ese rol. ${ROLE_HELP}`;
    const file: Draft | undefined = payload.file
      && { kind: payload.file.image ? "IMAGE" : "FILE", role, file: payload.file };

    const [, verb, code] = /^(confirmar|cancelar)\s+([0-9a-f]{8})\.?$/i.exec(text) ?? [];
    if (verb && !file) {
      if (verb.toLowerCase() === "confirmar") return confirm(link, code!, adapter);
      if (!await pending(link, code)) return "No hay ninguna propuesta pendiente con ese código.";
      await discard(link);
      return "Cancelado. No se ha creado nada.";
    }
    const linkDrafts: Draft[] = [];
    for (const value of links) {
      const [, word, url] = /^(\S+)\s+(\S+)$/.exec(value) ?? [];
      const linkRole = roleOf(word ?? "");
      if (!linkRole) return `Escribe los enlaces así: «enlace: referencia https://...». ${ROLE_HELP}`;
      try {
        linkDrafts.push({ kind: "LINK", role: linkRole, url: checkLink(url!) });
      } catch (error) {
        const failure = error instanceof IntakeError ? error.failures[0] ?? error.code : "";
        return INTAKE_ERRORS[failure] ?? "El enlace no es válido.";
      }
    }
    const drafts = [...(file ? [file] : []), ...linkDrafts];

    if (fields.pedido !== undefined) {
      if (!fields.pedido.trim()) return "Escribe qué hay que hacer después de «pedido:».";
      const intakeType = fields.tipo ? typeOf(fields.tipo) : "GENERAL";
      if (!intakeType) return `No conozco ese tipo. Usa: ${Object.keys(TYPE_WORDS).join(", ")}.`;
      const project = await projectFor(link, fields.proyecto);
      return typeof project === "string" ? project : propose(link, project,
        { text: fields.pedido.trim(), intakeType, targetArea: fields.zona?.slice(0, 200) || null, attachments: drafts });
    }
    // More attachments, or their role, for the pending proposal.
    if (drafts.length || role || fields.zona) {
      const found = await pending(link);
      const project = found && (await projectsOf(link.actor)).find((item) => item.id === found.projectId);
      if (!found || !project) return "Primero envía «pedido: ...» y después los adjuntos (o ponlo en el pie del primero).";
      const attachments = [...found.params.attachments.map((item) => !file && role && !item.role ? { ...item, role } : item), ...drafts];
      return propose(link, project, { ...found.params, targetArea: fields.zona?.slice(0, 200) || found.params.targetArea, attachments });
    }
    const [, orderPrefix] = /^(?:estado|c[oó]mo va)(?:\s+([0-9a-f]{8}))?\s*(?:\n|$)/i.exec(text) ?? [];
    if (/^(estado|c[oó]mo va)\b/i.test(text)) return status(link, orderPrefix, fields.proyecto);
    if (FORBIDDEN_HERE.test(text)) return `Eso no se puede hacer desde este canal. Hazlo en el panel: ${panel}/#panel`;
    return HELP;
  }

  async function redeem(channel: Channel, sender: string, codeHash: string): Promise<string> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const code = (await client.query(
        `UPDATE channel_link_codes c SET consumed_at = NOW() FROM users u
          WHERE c.code_hash = $1 AND c.channel = $2 AND c.consumed_at IS NULL AND c.expires_at > NOW()
            AND u.id = c.user_id AND u.organization_id = c.organization_id AND u.status = 'ACTIVE' AND u.role <> 'CLIENT'
          RETURNING c.organization_id AS "organizationId", c.user_id AS "userId", c.project_id AS "projectId"`,
        [codeHash, channel])).rows[0];
      if (!code) {
        await client.query("ROLLBACK");
        return "Ese código no sirve: ha caducado, ya se usó o no existe. Genera otro en el panel.";
      }
      // One account per user and one user per account: the previous link ends here.
      await client.query(
        "UPDATE channel_links SET revoked_at = NOW() WHERE channel = $1 AND revoked_at IS NULL AND (external_id = $2 OR user_id = $3)",
        [channel, sender, code.userId]);
      const { id } = (await client.query(
        `INSERT INTO channel_links (organization_id, user_id, channel, external_id, project_id)
         VALUES ($1,$2,$3,$4,$5) RETURNING id`, [code.organizationId, code.userId, channel, sender, code.projectId])).rows[0];
      await recordAudit(client, { actor: { id: code.userId, organizationId: code.organizationId }, correlationId: randomUUID() },
        { action: "CHANNEL_LINKED", commandId: id, projectId: "", targetId: id }, "SUCCESS", { channel }, null);
      await client.query("COMMIT");
      return `Cuenta vinculada.\n\n${HELP}`;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  /** The reply to one stored message, with what the person may do right now. */
  async function handle(adapter: ChannelAdapter, sender: string, payload: Payload): Promise<string | undefined> {
    if (payload.linkHash) return redeem(adapter.channel, sender, payload.linkHash);
    const row = (await pool.query(
      `SELECT l.id, l.project_id AS "projectId", u.id AS "userId", u.organization_id AS "organizationId", u.email,
              u.display_name AS "displayName", u.role
         FROM channel_links l JOIN users u ON u.id = l.user_id AND u.organization_id = l.organization_id
        WHERE l.channel = $1 AND l.external_id = $2 AND l.revoked_at IS NULL AND u.status = 'ACTIVE' AND u.role <> 'CLIENT'`,
      [adapter.channel, sender])).rows[0];
    // Not linked, revoked, disabled or without access: one answer that tells nothing, and not too often.
    if (!row) return withinLimit(`unlinked:${adapter.channel}:${sender}`, 2) ? GENERIC : undefined;
    if (payload.secret) return "Eso parece contener una credencial. No se ha guardado ni usado; bórrala del chat.";
    if (payload.tooLong) return `El mensaje supera los ${MAX_TEXT} caracteres y no se ha usado nada de él. Acórtalo o crea el pedido en el panel.`;
    const { id, projectId, userId, ...user } = row;
    try {
      return await answerTo({ id, projectId, actor: { ...user, id: userId, sessionId: id } }, payload, adapter);
    } catch (error) {
      if (error instanceof AuthError) return "Tu rol no permite hacer eso en ese proyecto.";
      throw error;
    }
  }

  // ---- Inbox ------------------------------------------------------------------------------------

  /** One stored message; false when none is waiting. A crash leaves it locked and it is taken again. */
  async function processOne(): Promise<boolean> {
    const row = (await pool.query(
      `UPDATE channel_messages SET attempts = attempts + 1, locked_until = NOW() + INTERVAL '5 minutes'
        WHERE (channel, message_id) = (
          SELECT channel, message_id FROM channel_messages
           WHERE processed_at IS NULL AND channel = ANY($1) AND (locked_until IS NULL OR locked_until < NOW())
           ORDER BY received_at LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING channel, message_id AS "messageId", sender, payload, attempts`, [[...adapters.keys()]])).rows[0];
    if (!row) return false;
    const adapter = adapters.get(row.channel)!;
    let reply: string | undefined;
    try {
      reply = row.attempts > 3 ? "No se pudo procesar tu mensaje. Comprueba el estado en el panel."
        : await handle(adapter, row.sender, row.payload);
    } catch (error) {
      app.log.error({ err: error }, "channel message failed");
      await pool.query("UPDATE channel_messages SET locked_until = NOW() + INTERVAL '1 minute' WHERE channel = $1 AND message_id = $2",
        [row.channel, row.messageId]);
      return true;
    }
    await pool.query("UPDATE channel_messages SET processed_at = NOW(), payload = NULL WHERE channel = $1 AND message_id = $2",
      [row.channel, row.messageId]);
    // shortcut: a reply that cannot be sent is not retried (retrying would act twice); «estado» tells what happened.
    if (reply) await adapter.send(row.sender, reply.slice(0, 3500)).catch((error: Error) =>
      app.log.error({ channel: row.channel, code: error.message }, "channel reply not sent"));
    return true;
  }

  // shortcut: one message at a time per process keeps a sender's messages in order; a slow order delays the
  // rest. Partition by sender if traffic ever needs it.
  let running: Promise<void> | undefined;
  let again = false;
  let closed = false;
  function drain(): void {
    again = true;
    running ??= (async () => {
      while (again && !closed) {
        again = false;
        while (!closed && await processOne());
      }
    })().catch((error: unknown) => { again = false; app.log.error({ err: error }, "channel inbox failed"); })
      .finally(() => { running = undefined; if (again && !closed) drain(); });
  }

  if (adapters.size) {
    // Retries and whatever a previous process left behind.
    const timer = setInterval(drain, 30_000);
    timer.unref();
    app.addHook("onReady", async () => drain());
    app.addHook("preClose", async () => { closed = true; clearInterval(timer); await running; });
  }

  // ---- Webhooks: registered only for configured channels, so anything else is a plain 404 ---------

  for (const adapter of adapters.values()) {
    const url = `/webhooks/${adapter.channel.toLowerCase()}`;
    app.register(async (scope) => {
      // The signature is over the exact bytes: nothing is parsed before it is checked.
      scope.removeAllContentTypeParsers();
      scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => done(null, body));
      if (adapter.challenge) {
        scope.get<{ Querystring: Record<string, unknown> }>(url, async (request, reply) => {
          const answer = adapter.challenge!(request.query);
          return answer === undefined ? reply.code(403).send() : reply.type("text/plain").send(answer);
        });
      }
      scope.post<{ Body: Buffer }>(url, { bodyLimit: adapter.bodyLimit }, async (request, reply) => {
        const raw = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
        if (!adapter.authentic(request.headers, raw)) return reply.code(401).send();
        // After authentication, so strangers cannot use up the provider's allowance. A 429 is redelivered.
        if (!withinLimit(`webhook:${adapter.channel}`, 600)) return reply.code(429).send();
        let body: unknown;
        try { body = JSON.parse(raw.toString("utf8")); } catch { return reply.code(400).send(); }
        for (const message of adapter.parse(body)) {
          // Group chats are not served at all; a flood from one sender is dropped, not queued.
          if (message.group || !withinLimit(`channel:${adapter.channel}:${message.sender}`, 30)) continue;
          // Stored before answering: once the provider hears 200 it will not send it again.
          await pool.query(
            "INSERT INTO channel_messages (channel, message_id, sender, payload) VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT DO NOTHING",
            [adapter.channel, message.messageId.slice(0, 200), message.sender, JSON.stringify(payloadOf(message))]);
        }
        drain();
        return reply.code(200).send();
      });
    });
  }

  // ---- Panel: a person links and unlinks their own account ----------------------------------------

  const answer = (reply: FastifyReply, error: unknown) => {
    if (error instanceof IntakeError) return reply.code(error.status).send({ error: error.code });
    if (!(error instanceof AuthError)) reply.log.error(error);
    return fail(reply, error);
  };
  async function actorOf(request: Parameters<typeof requireAuthenticatedUser>[1]) {
    const actor = await requireAuthenticatedUser(pool, request);
    if (actor.role === "CLIENT") throw new AuthError("FORBIDDEN");
    return actor;
  }

  app.get("/channels", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    try {
      const actor = await actorOf(request);
      const projects = await projectsOf(actor);
      const links = (await pool.query(
        `SELECT id, channel, right(external_id, 4) AS "endsWith", project_id AS "projectId", created_at AS "createdAt"
           FROM channel_links WHERE user_id = $1 AND organization_id = $2 AND revoked_at IS NULL ORDER BY channel`,
        [actor.id, actor.organizationId])).rows;
      return reply.send({ enabled: [...adapters.keys()], projects, links: links.map(({ projectId, ...link }) =>
        ({ ...link, projectName: projects.find((project) => project.id === projectId)?.name ?? null })) });
    } catch (error) {
      return answer(reply, error);
    }
  });

  app.post<{ Body: { channel: Channel; projectId?: string } }>("/channels/link-codes", {
    schema: { body: { type: "object", additionalProperties: false, required: ["channel"], properties: {
      channel: { type: "string", enum: ["TELEGRAM", "WHATSAPP"] }, projectId: { type: "string", format: "uuid" }
    } } }
  }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    try {
      const actor = await actorOf(request);
      const { channel, projectId = null } = request.body;
      if (!adapters.has(channel)) throw new IntakeError(409, "CHANNEL_NOT_ENABLED");
      if (projectId && !(await projectsOf(actor)).some((project) => project.id === projectId)) throw new IntakeError(404, "NOT_FOUND");
      if (!withinLimit(`link-code:${actor.id}`, 5)) throw new IntakeError(429, "RATE_LIMITED");
      // Only the newest code works.
      await pool.query("UPDATE channel_link_codes SET consumed_at = NOW() WHERE user_id = $1 AND channel = $2 AND consumed_at IS NULL",
        [actor.id, channel]);
      const code = Array.from(randomBytes(10), (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join("");
      const { expiresAt } = (await pool.query(
        `INSERT INTO channel_link_codes (code_hash, organization_id, user_id, channel, project_id, expires_at)
         VALUES ($1,$2,$3,$4,$5, NOW() + make_interval(mins => ${CODE_MINUTES})) RETURNING expires_at AS "expiresAt"`,
        [sha256(code), actor.organizationId, actor.id, channel, projectId])).rows[0];
      return reply.code(201).send({ code, expiresAt });
    } catch (error) {
      return answer(reply, error);
    }
  });

  app.delete<{ Params: { linkId: string } }>("/channels/links/:linkId", {
    schema: { params: { type: "object", required: ["linkId"], properties: { linkId: { type: "string", format: "uuid" } } } }
  }, async (request, reply) => {
    try {
      const actor = await actorOf(request);
      const { rowCount } = await pool.query(
        `UPDATE channel_links SET revoked_at = NOW()
          WHERE id = $1 AND user_id = $2 AND organization_id = $3 AND revoked_at IS NULL`,
        [request.params.linkId, actor.id, actor.organizationId]);
      if (!rowCount) throw new IntakeError(404, "NOT_FOUND");
      await audit({ actor }, "CHANNEL_REVOKED", request.params.linkId, null, {});
      return reply.code(204).send();
    } catch (error) {
      return answer(reply, error);
    }
  });
}
