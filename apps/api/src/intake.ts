import { createHash, randomUUID } from "node:crypto";
import { BlockList, isIP } from "node:net";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Pool, PoolClient } from "pg";
import { AuthError, authorizeProject, type AuthenticatedUser } from "@jev/auth";
import { recordAudit } from "@jev/control";
import { SECRET_PATTERN } from "@jev/execution-plan";
import { IntentAcceptanceService, WorkOrderService, type IntentBriefGenerator } from "@jev/work-orders";
import { requireAuthenticatedUser, withinLimit } from "./auth.js";
import { fail, resolveGenerator, type WorkOrderRoutesOptions } from "./work-orders.js";

// PLT-025. Multimodal Intake: text, images, screenshots, files and links become a work order whose
// attachments keep their role. submitIntake is the one entry point (panel now, channels later); it
// validates and authorizes by itself. Names, links and file contents are untrusted data: none of them
// reaches the model, and no link is ever fetched or resolved by the server.
// Rules and names of Foundation: intake/runtime.py and orders/visual_policy.py.

export const ATTACHMENT_KINDS = ["IMAGE", "SCREENSHOT", "FILE", "LINK"] as const;
export const ATTACHMENT_ROLES = ["CURRENT_BASE", "EDIT_TARGET", "STYLE_REFERENCE", "DESIRED_RESULT",
  "REQUIREMENT_DOCUMENT"] as const;
export const INTAKE_TYPES = ["GENERAL", "IMAGE_REPLACEMENT", "IMAGE_GENERATION", "IMAGE_EDIT",
  "UI_REFERENCE_REDESIGN"] as const;

const MB = 1024 * 1024;
// shortcut: sized for bytes in PostgreSQL; raise them when the attachments move to an object store.
export const INTAKE_LIMITS = {
  attachments: 6, fileBytes: 5 * MB, messageBytes: 12 * MB, projectBytes: 200 * MB, organizationBytes: 1024 * MB
};
export type IntakeLimits = typeof INTAKE_LIMITS;
const BASE64_FILE = Math.ceil(INTAKE_LIMITS.fileBytes / 3) * 4;
/** The message limit in base64 plus the text and the JSON around it. nginx allows the same on this route. */
const BODY_LIMIT = 17 * MB;
const PER_MINUTE = 10;

export interface IntakeAttachmentInput { kind: string; role: string; filename?: string; content?: Buffer; url?: string }
export interface IntakeMessage {
  text: string; intakeType?: string; targetArea?: string; targetRepositoryId?: string;
  attachments?: IntakeAttachmentInput[];
}

export class IntakeError extends Error {
  constructor(readonly status: number, readonly code: string, readonly failures: string[] = []) { super(code); }
}
const invalid = (...failures: string[]) => new IntakeError(400, "INVALID_INTAKE", failures);
const unsafe = (text: string) => text.includes("\u0000") || SECRET_PATTERN.test(text);

const forbidden = new BlockList();
for (const [network, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["224.0.0.0", 3]] as const) {
  forbidden.addSubnet(network, prefix);
}
for (const [network, prefix] of [["::", 127], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) {
  forbidden.addSubnet(network, prefix, "ipv6");
}

/** https without credentials or a private literal host; returns the normalized URL. Names are not resolved. */
export function checkLink(source: string): string {
  let url: URL;
  try { url = new URL(source); } catch { throw invalid("attachment_source_missing"); }
  if (url.protocol !== "https:") throw invalid("attachment_source_scheme_forbidden");
  if (url.username || url.password) throw invalid("attachment_source_userinfo_forbidden");
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!host) throw invalid("attachment_source_host_required");
  const family = isIP(host);
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")
    || (family && forbidden.check(host, family === 6 ? "ipv6" : "ipv4"))) {
    throw invalid("attachment_source_private_host_forbidden");
  }
  if (unsafe(source) || unsafe(url.href)) throw new IntakeError(400, "SECRET_REJECTED");
  return url.href;
}

const starts = (bytes: Buffer, ...signature: number[]) => signature.every((byte, i) => bytes[i] === byte);
/** Allowed types, told by their bytes and never by what the sender says. The first extension is canonical. */
export function detectType(bytes: Buffer): { mime: string; extensions: string[] } | undefined {
  if (starts(bytes, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { mime: "image/png", extensions: ["png"] };
  if (starts(bytes, 0xff, 0xd8, 0xff)) return { mime: "image/jpeg", extensions: ["jpg", "jpeg"] };
  const head = bytes.subarray(0, 12).toString("latin1");
  if (/^GIF8[79]a/.test(head)) return { mime: "image/gif", extensions: ["gif"] };
  if (/^RIFF[\s\S]{4}WEBP$/.test(head)) return { mime: "image/webp", extensions: ["webp"] };
  if (head.startsWith("%PDF-")) return { mime: "application/pdf", extensions: ["pdf"] };
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return undefined; }
  // Plain text only: no control bytes and nothing a browser would take for markup (HTML, SVG, XML).
  if (/[\u0000-\u0008\u000b\u000e-\u001f]/.test(text) || /^\s*</.test(text)
    || /<\s*(?:!doctype|html|svg|script|iframe|\?xml)/i.test(text)) return undefined;
  return { mime: "text/plain", extensions: ["txt", "md", "csv", "json", "log", "yaml", "yml"] };
}

/** A bare file name that cannot travel, hide its direction or claim another type. */
export function safeFilename(name: string, extensions: string[]): string {
  const base = (name.normalize("NFC").split(/[\\/]/).pop() ?? "")
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "").replace(/[<>:"|?*]/g, "_").trim().replace(/^\.+|\.+$/g, "");
  const cut = Array.from(base || "adjunto").slice(0, 120).join("");
  return extensions.includes(cut.split(".").pop()!.toLowerCase()) && cut.includes(".") ? cut : `${cut}.${extensions[0]}`;
}

interface Prepared {
  id: string; kind: string; role: string; source: string; filename: string | null; mime: string | null;
  content: Buffer | null; sha256: string | null;
}

/** The visual work order policy; the channels ask for what is missing before anything is confirmed. */
export function visualFailures(type: string, roles: Array<string | null>, targetArea?: string): string[] {
  const failures: string[] = [];
  if (type !== "GENERAL" && !roles.length) failures.push("visual_references_required");
  if (type === "UI_REFERENCE_REDESIGN") {
    if (!targetArea?.trim()) failures.push("visual_target_area_required");
    if (!roles.includes("STYLE_REFERENCE")) failures.push("style_reference_required");
  }
  if (type === "IMAGE_EDIT" && !roles.includes("EDIT_TARGET")) failures.push("edit_target_required");
  return failures;
}

/** Everything that can be refused without a database or a model. */
export function validateIntake(message: IntakeMessage, limits: IntakeLimits = INTAKE_LIMITS): Prepared[] {
  const type = message.intakeType ?? "GENERAL";
  const inputs = message.attachments ?? [];
  // shortcut: an order needs words (orders.objective); a channel must ask for them when it only gets a file.
  if (!message.text.trim()) throw invalid("empty_intake");
  if (!(INTAKE_TYPES as readonly string[]).includes(type)) throw invalid("invalid_intake_type");
  if (inputs.length > limits.attachments) throw new IntakeError(413, "INTAKE_TOO_LARGE", ["too_many_attachments"]);
  if (unsafe(message.text) || unsafe(message.targetArea ?? "")) throw new IntakeError(400, "SECRET_REJECTED");

  let total = 0;
  const prepared = inputs.map((input): Prepared => {
    if (!(ATTACHMENT_KINDS as readonly string[]).includes(input.kind)) throw invalid("invalid_attachment_kind");
    if (!(ATTACHMENT_ROLES as readonly string[]).includes(input.role)) throw invalid("invalid_attachment_role");
    const id = randomUUID();
    const base = { id, kind: input.kind, role: input.role };
    if (input.kind === "LINK") {
      if (input.content || !input.url) throw invalid("attachment_source_missing");
      return { ...base, source: checkLink(input.url), filename: null, mime: null, content: null, sha256: null };
    }
    const bytes = input.content;
    if (input.url !== undefined || !bytes?.length) throw invalid("attachment_content_missing");
    total += bytes.length;
    if (bytes.length > limits.fileBytes || total > limits.messageBytes) {
      throw new IntakeError(413, "INTAKE_TOO_LARGE", ["attachment_too_large"]);
    }
    const found = detectType(bytes);
    if (!found || (input.kind !== "FILE" && !found.mime.startsWith("image/"))) throw invalid("attachment_type_forbidden");
    if (unsafe(input.filename ?? "") || (found.mime === "text/plain" && unsafe(bytes.toString("utf8")))) {
      throw new IntakeError(400, "SECRET_REJECTED");
    }
    return { ...base, source: `upload://${id}`, filename: safeFilename(input.filename ?? "", found.extensions),
      mime: found.mime, content: bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
  });

  const failures = visualFailures(type, prepared.map((item) => item.role), message.targetArea);
  if (failures.length) throw invalid(...failures);
  return prepared;
}

async function assertQuota(
  db: Pool | PoolClient, organizationId: string, projectId: string, bytes: number, limits: IntakeLimits
): Promise<void> {
  if (!bytes) return;
  const used = (await db.query(
    `SELECT COALESCE(SUM(size_bytes), 0)::float8 AS organization,
            COALESCE(SUM(size_bytes) FILTER (WHERE project_id = $2), 0)::float8 AS project
       FROM intake_attachments WHERE organization_id = $1`, [organizationId, projectId])).rows[0];
  if (used.project + bytes > limits.projectBytes || used.organization + bytes > limits.organizationBytes) {
    throw new IntakeError(409, "ATTACHMENT_QUOTA_EXCEEDED");
  }
}

/** Validates, authorizes and creates the order with its attachments, through the usual intent flow. */
export async function submitIntake(
  pool: Pool, actor: AuthenticatedUser, projectId: string, message: IntakeMessage,
  options: { generator: () => IntentBriefGenerator; correlationId: string; limits?: IntakeLimits }
) {
  await authorizeProject(pool, actor, projectId, "project:write");
  const limits = options.limits ?? INTAKE_LIMITS;
  const prepared = validateIntake(message, limits);
  const type = message.intakeType ?? "GENERAL";
  const targetArea = message.targetArea?.trim() || null;
  const targetRepositoryId = message.targetRepositoryId ?? null;
  if (targetRepositoryId && !(await pool.query("SELECT 1 FROM repositories WHERE id = $1 AND project_id = $2",
    [targetRepositoryId, projectId])).rowCount) {
    throw invalid("target_repository_unknown");
  }
  const bytes = prepared.reduce((sum, item) => sum + (item.content?.length ?? 0), 0);
  // Before paying for the model; checked again, locked, when the bytes are written.
  await assertQuota(pool, actor.organizationId, projectId, bytes, limits);

  const service = new WorkOrderService(pool, undefined,
    { intentService: new IntentAcceptanceService(pool), intentGenerator: options.generator() });
  const intake = await service.ensureIntakeTask(projectId);
  const references = prepared.map(({ id, kind, role }) => ({ attachment_id: id, kind, role }));
  const order = await service.createOrderWithGeneratedIntent({
    projectId, authorUserId: actor.id, objective: message.text, workType: type, attachments: references,
    // What the model may know: fixed role names and the person's target, never file names, links or bytes.
    constraints: type === "GENERAL" && !references.length && !targetArea && !targetRepositoryId ? [] : [{
      targetArea, targetRepositoryId, attachmentRoles: references.map((item) => item.role),
      attachmentsVisibleToModel: false
    }],
    onInsert: async (client, orderId) => {
      if (!prepared.length) return;
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))",
        [`jev:intake-quota:${actor.organizationId}`]);
      await assertQuota(client, actor.organizationId, projectId, bytes, limits);
      for (const [position, item] of prepared.entries()) {
        await client.query(
          `INSERT INTO intake_attachments (id, organization_id, project_id, order_id, position, kind, role, source,
             filename, mime_type, size_bytes, sha256, content, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [item.id, actor.organizationId, projectId, orderId, position, item.kind, item.role, item.source,
            item.filename, item.mime, item.content?.length ?? 0, item.sha256, item.content, actor.id]);
      }
      await recordAudit(client, { actor, correlationId: options.correlationId },
        { action: "INTAKE_RECEIVED", commandId: options.correlationId, projectId, targetId: orderId }, "SUCCESS",
        { intakeType: type, attachments: prepared.map(({ id, role, sha256 }) => ({ id, role, sha256 })) });
    }
  }, intake.taskId, intake.orderId);
  return { order, manualStagingReview: type !== "GENERAL" };
}

/** A reader of the project; CLIENT, like in the project screen, is not one. Everything else is "not there". */
export async function projectReader(pool: Pool, request: Parameters<typeof requireAuthenticatedUser>[1], projectId: string) {
  const actor = await requireAuthenticatedUser(pool, request);
  if (actor.role === "CLIENT") throw new IntakeError(404, "NOT_FOUND");
  await authorizeProject(pool, actor, projectId, "project:read").catch((error: unknown) => {
    throw error instanceof AuthError ? new IntakeError(404, "NOT_FOUND") : error;
  });
  return actor;
}

/** Stored bytes leave as a download; an <img> may still show a raster image, which is all the panel previews. */
export function sendStored(reply: FastifyReply, mime: string, filename: string, content: Buffer) {
  const ascii = filename.replace(/[^\w.\- ]/g, "_");
  const encoded = encodeURIComponent(filename).replace(/['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return reply
    .header("Content-Type", mime === "text/plain" ? "text/plain; charset=utf-8" : mime)
    .header("Content-Disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`)
    .header("X-Content-Type-Options", "nosniff")
    .header("Content-Security-Policy", "default-src 'none'; sandbox")
    .header("Cross-Origin-Resource-Policy", "same-origin")
    .send(content);
}

export const uuid = { type: "string", format: "uuid" } as const;
export const params = (...names: string[]) => ({
  type: "object", required: names, properties: Object.fromEntries(names.map((name) => [name, uuid]))
});
const body = {
  type: "object", additionalProperties: false, required: ["text"],
  properties: {
    text: { type: "string", minLength: 1, maxLength: 20_000 },
    intakeType: { type: "string", maxLength: 64 },
    targetArea: { type: "string", maxLength: 200 },
    targetRepositoryId: uuid,
    attachments: { type: "array", maxItems: INTAKE_LIMITS.attachments, items: {
      type: "object", additionalProperties: false, required: ["kind", "role"],
      properties: {
        kind: { type: "string", maxLength: 32 }, role: { type: "string", maxLength: 32 },
        filename: { type: "string", maxLength: 255 }, url: { type: "string", maxLength: 2048 },
        contentBase64: { type: "string", maxLength: BASE64_FILE }
      }
    } }
  }
} as const;

function decode(base64: string | undefined): Buffer | undefined {
  if (base64 === undefined) return undefined;
  const bytes = Buffer.from(base64, "base64");
  // Buffer skips what it does not understand: only an exact round trip is accepted.
  if (bytes.toString("base64") !== base64) throw invalid("attachment_content_invalid");
  return bytes;
}

export function answer(reply: FastifyReply, error: unknown) {
  if (error instanceof IntakeError) return reply.code(error.status).send({ error: error.code, failures: error.failures });
  if (!(error instanceof AuthError)) reply.log.error(error);
  return fail(reply, error);
}

export function registerIntakeRoutes(app: FastifyInstance, pool: Pool, options: WorkOrderRoutesOptions = {}): void {
  // One per app: the gateway's circuit breaker lives in memory.
  let generator: IntentBriefGenerator | undefined;
  const actors = new WeakMap<object, AuthenticatedUser>();

  app.post<{ Params: { projectId: string }; Body: Omit<IntakeMessage, "attachments"> & {
    attachments?: Array<Omit<IntakeAttachmentInput, "content"> & { contentBase64?: string }> } }>(
    "/projects/:projectId/intake",
    {
      schema: { params: params("projectId"), body }, bodyLimit: BODY_LIMIT,
      // Before the body is read: nobody without write access gets megabytes buffered.
      onRequest: async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        try {
          const actor = await requireAuthenticatedUser(pool, request);
          const { projectId } = request.params as { projectId: string };
          // A malformed id is left to the schema, which answers 400.
          if (/^[0-9a-f-]{36}$/i.test(projectId)) await authorizeProject(pool, actor, projectId, "project:write");
          // shortcut: per process, like the other limits; share it when the API is scaled out.
          if (!withinLimit(`intake:${actor.id}`, PER_MINUTE)) throw new IntakeError(429, "RATE_LIMITED");
          actors.set(request, actor);
        } catch (error) {
          return answer(reply, error);
        }
      }
    },
    async (request, reply) => {
      try {
        const attachments = request.body.attachments?.map(({ contentBase64, ...rest }) =>
          ({ ...rest, content: decode(contentBase64) }));
        const result = await submitIntake(pool, actors.get(request)!, request.params.projectId,
          { ...request.body, attachments },
          { generator: () => generator ??= resolveGenerator(pool, options), correlationId: request.id });
        return reply.code(201).send(result);
      } catch (error) {
        return answer(reply, error);
      }
    }
  );

  app.get<{ Params: { projectId: string; orderId: string } }>(
    "/projects/:projectId/orders/:orderId/attachments",
    { schema: { params: params("projectId", "orderId") } },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        const { projectId, orderId } = request.params;
        const actor = await projectReader(pool, request, projectId);
        const order = (await pool.query(
          `SELECT o.work_type, o.constraints FROM orders o JOIN projects p ON p.id = o.project_id
            WHERE o.id = $1 AND o.project_id = $2 AND p.organization_id = $3`,
          [orderId, projectId, actor.organizationId])).rows[0];
        if (!order) throw new IntakeError(404, "NOT_FOUND");
        const attachments = (await pool.query(
          `SELECT id, kind, role, source, filename, mime_type AS "mimeType", size_bytes AS "sizeBytes", sha256
             FROM intake_attachments WHERE order_id = $1 AND project_id = $2 ORDER BY position`,
          [orderId, projectId])).rows;
        const target = Array.isArray(order.constraints) ? order.constraints[0]?.targetArea : undefined;
        return reply.send({
          intakeType: order.work_type, targetArea: typeof target === "string" ? target : null, attachments
        });
      } catch (error) {
        return answer(reply, error);
      }
    }
  );

  app.get<{ Params: { projectId: string; attachmentId: string } }>(
    "/projects/:projectId/attachments/:attachmentId/content",
    { schema: { params: params("projectId", "attachmentId") } },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        const { projectId, attachmentId } = request.params;
        const actor = await projectReader(pool, request, projectId);
        const found = (await pool.query(
          `SELECT filename, mime_type, content FROM intake_attachments
            WHERE id = $1 AND project_id = $2 AND organization_id = $3 AND content IS NOT NULL`,
          [attachmentId, projectId, actor.organizationId])).rows[0];
        if (!found) throw new IntakeError(404, "NOT_FOUND");
        return sendStored(reply, found.mime_type, found.filename, found.content);
      } catch (error) {
        return answer(reply, error);
      }
    }
  );
}
