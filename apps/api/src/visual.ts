import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { Pool, PoolClient } from "pg";
import { authorizeProject } from "@jev/auth";
import {
  ControlError, GitHubError, VISUAL_WORK_TYPES, matchesImagePath, recordAudit, type ControlService
} from "@jev/control";
import {
  EditPlanError, ExecutionPlanService, ExecutionPlanServiceError, SECRET_PATTERN, checkPath, lastPublishedCommit,
  stepStates, succeededSteps, type ExecutionPlanServiceOptions
} from "@jev/execution-plan";
import {
  CachePolicy, IMAGE_FORMATS, IMAGE_SIZES, ModelGateway, ModelGatewayError, PricingCatalog, ProviderCredentialStore,
  createDefaultProviderRegistry, inspectImage, type ImageOutput, type ProviderTarget
} from "@jev/model-gateway";
import { requireAuthenticatedUser, withinLimit } from "./auth.js";
import { IntakeError, answer as intakeAnswer, params, projectReader, sendStored, uuid } from "./intake.js";

// PLT-028. Image generation and editing of a visual task: paid through the Model Gateway, stored as an
// immutable asset, accepted by a person and only then committed to the task branch through the same
// controlled writer, inside the resources the plan authorizes. PLT-029 reads the same records for review.
// OFF unless JEV_IMAGE_MODEL ("provider:model") and its CHF price are configured.

export interface VisualRoutesOptions {
  /** Injected gateway and target (tests). Without them they are built from the environment. */
  imageGateway?: Pick<ModelGateway, "execute">;
  imageTarget?: ProviderTarget;
  encryptionKey?: string;
  env?: NodeJS.ProcessEnv;
}

const IMAGE_WORK_TYPES = ["IMAGE_REPLACEMENT", "IMAGE_GENERATION", "IMAGE_EDIT"];
// shortcut: a count instead of a byte quota; move to the intake quotas if people generate in bulk.
/** Each one holds a connection of the shared pool (10 by default) until the provider answers. */
const MAX_GENERATING = 3;
const MAX_ASSETS_PER_TASK = 10;
const extension = (mime: string) => mime === "image/jpeg" ? "jpg" : mime.split("/")[1]!;

/** Original and reference attachments, results and where they can be applied. Null for other work. */
export async function readVisual(pool: Pool, taskId: string) {
  const task = (await pool.query(
    `SELECT t.project_id, t.order_id, o.work_type, o.constraints FROM tasks t JOIN orders o ON o.id = t.order_id
      WHERE t.id = $1`, [taskId])).rows[0];
  if (!task || !VISUAL_WORK_TYPES.includes(task.work_type)) return null;
  const attachments = (await pool.query(
    `SELECT id, kind, role, source, filename, mime_type AS "mimeType" FROM intake_attachments
      WHERE order_id = $1 AND project_id = $2 ORDER BY position`, [task.order_id, task.project_id])).rows;
  const assets = (await pool.query(
    `SELECT a.id, a.source_attachment_id AS "sourceAttachmentId", a.provider, a.model, a.instructions,
            a.cost_chf::float8 AS "costChf", a.mime_type AS "mimeType", a.width, a.height, a.sha256,
            a.created_at AS "createdAt", r.decision,
            (SELECT f ->> 'path' FROM github_operations g, jsonb_array_elements(g.result -> 'files') f
              WHERE g.task_id = a.task_id AND g.action = 'GITHUB_COMMIT_FILES' AND g.status = 'SUCCESS'
                AND f ->> 'assetId' = a.id::text ORDER BY g.created_at DESC LIMIT 1) AS "appliedPath",
            -- Set while the task runs and this image is the last thing published: it can still be finished
            -- with the same request, which adopts that commit.
            (SELECT f ->> 'handoffId' FROM (SELECT g.result FROM github_operations g JOIN tasks t ON t.id = g.task_id
                WHERE g.task_id = a.task_id AND g.action = 'GITHUB_COMMIT_FILES' AND g.status = 'SUCCESS' AND t.status = 'RUNNING'
                ORDER BY g.created_at DESC, g.command_id DESC LIMIT 1) last, jsonb_array_elements(last.result -> 'files') f
              WHERE f ->> 'assetId' = a.id::text LIMIT 1) AS "finishHandoffId"
       FROM visual_assets a LEFT JOIN visual_asset_reviews r ON r.asset_id = a.id
      WHERE a.task_id = $1 ORDER BY a.created_at DESC, a.id`, [taskId])).rows;
  const handoffs = (await pool.query(
    `SELECT DISTINCT ON (step_id) document ->> 'handoff_id' AS id, step_id AS "stepId",
            document -> 'authorized_resources' AS "authorizedResources"
       FROM execution_step_handoffs WHERE task_id = $1 ORDER BY step_id, created_at DESC`, [taskId])).rows;
  const target = Array.isArray(task.constraints) ? task.constraints[0]?.targetArea : undefined;
  return {
    workType: task.work_type as string, targetArea: typeof target === "string" ? target : null,
    canGenerate: IMAGE_WORK_TYPES.includes(task.work_type), attachments, assets, handoffs
  };
}

/** The configured image model, or a clear error before anything is spent. */
function resolveImageGateway(pool: Pool, options: VisualRoutesOptions) {
  const env = options.env ?? process.env;
  const [provider, model] = (env.JEV_IMAGE_MODEL ?? "").split(":");
  const target = options.imageTarget ?? (provider && model ? { provider, model } as ProviderTarget : undefined);
  if (!target) throw new IntakeError(503, "IMAGE_MODEL_NOT_CONFIGURED");
  if (options.imageGateway) return { gateway: options.imageGateway, target };
  let pricing: PricingCatalog;
  try {
    pricing = PricingCatalog.fromJson(env.JEV_MODEL_PRICING_JSON);
  } catch {
    throw new IntakeError(503, "IMAGE_GATEWAY_NOT_CONFIGURED");
  }
  if (!pricing.has(target.provider, target.model)) throw new IntakeError(503, "PRICING_REQUIRED");
  const key = options.encryptionKey ?? env.JEV_SECRET_ENCRYPTION_KEY;
  if (!key) throw new IntakeError(503, "IMAGE_GATEWAY_NOT_CONFIGURED");
  return {
    gateway: new ModelGateway(pool, new ProviderCredentialStore(pool, key), createDefaultProviderRegistry(), pricing,
      3, 30_000, undefined, CachePolicy.fromEnv(env)),
    target
  };
}

const GATEWAY_STATUS: Partial<Record<ModelGatewayError["code"], number>> = {
  BUDGET_POLICY_REQUIRED: 409, BUDGET_EXCEEDED: 409, BUDGET_CURRENCY_UNSUPPORTED: 409, PRICING_REQUIRED: 503,
  VISION_UNSUPPORTED: 503, IMAGE_OUTPUT_UNSUPPORTED: 503
};

function answer(reply: FastifyReply, error: unknown) {
  if (error instanceof ModelGatewayError) {
    return reply.code(GATEWAY_STATUS[error.code] ?? 502).send({ error: error.code });
  }
  if (error instanceof ExecutionPlanServiceError) return reply.code(409).send({ error: error.code });
  if (error instanceof EditPlanError) return reply.code(409).send({ error: "PATH_NOT_AUTHORIZED" });
  if (error instanceof ControlError) {
    return reply.code(error.code === "FORBIDDEN" ? 403 : 409).send({ error: error.message });
  }
  if (error instanceof GitHubError) {
    return reply.code(error.code === "GITHUB_FORBIDDEN" ? 403 : error.code === "GITHUB_CONFLICT" ? 409 : 503)
      .send({ error: error.code });
  }
  return intakeAnswer(reply, error);
}

export function registerVisualRoutes(app: FastifyInstance, pool: Pool, options: VisualRoutesOptions = {},
  control?: Pick<ControlService, "execute">, planOptions?: ExecutionPlanServiceOptions): void {
  const plan = new ExecutionPlanService(pool, planOptions);
  // One per app: the gateway's circuit breaker lives in memory.
  let images: ReturnType<typeof resolveImageGateway> | undefined;
  let generating = 0;

  /** The session's person with that permission on the project; the asset or task must be of that project. */
  async function person(request: Parameters<typeof requireAuthenticatedUser>[1], projectId: string,
    permission: "project:write" | "project:admin") {
    const actor = await requireAuthenticatedUser(pool, request);
    await authorizeProject(pool, actor, projectId, permission);
    return actor;
  }
  const assetOf = async (projectId: string, assetId: string) => {
    const found = (await pool.query(
      `SELECT a.id, a.task_id, a.mime_type, a.content, r.decision FROM visual_assets a
         LEFT JOIN visual_asset_reviews r ON r.asset_id = a.id WHERE a.id = $1 AND a.project_id = $2`,
      [assetId, projectId])).rows[0];
    if (!found) throw new IntakeError(404, "NOT_FOUND");
    return found as { id: string; task_id: string; mime_type: string; content: Buffer; decision: string | null };
  };

  app.post<{ Params: { projectId: string; taskId: string };
    Body: { sourceAttachmentId?: string; instructions?: string; size?: ImageOutput["size"]; format?: ImageOutput["format"] } }>(
    "/projects/:projectId/tasks/:taskId/visual-assets",
    { schema: { params: params("projectId", "taskId"), body: { type: "object", additionalProperties: false, properties: {
      sourceAttachmentId: uuid, instructions: { type: "string", maxLength: 4000 },
      size: { type: "string", enum: [...IMAGE_SIZES] }, format: { type: "string", enum: [...IMAGE_FORMATS] } } } } },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        const { projectId, taskId } = request.params;
        const actor = await person(request, projectId, "project:write");
        const task = (await pool.query(
          `SELECT t.status, t.order_id, o.work_type, o.objective, o.constraints FROM tasks t
             JOIN orders o ON o.id = t.order_id JOIN projects p ON p.id = t.project_id
            WHERE t.id = $1 AND t.project_id = $2 AND p.organization_id = $3`,
          [taskId, projectId, actor.organizationId])).rows[0];
        if (!task) throw new IntakeError(404, "NOT_FOUND");
        if (!IMAGE_WORK_TYPES.includes(task.work_type)) throw new IntakeError(409, "NOT_AN_IMAGE_TASK");
        if (["DONE", "REJECTED"].includes(task.status)) throw new IntakeError(409, "TASK_CLOSED");
        const { sourceAttachmentId, size = "1024x1024", format = "png" } = request.body;
        const instructions = request.body.instructions?.trim() ?? "";
        if (SECRET_PATTERN.test(instructions)) throw new IntakeError(400, "SECRET_REJECTED");
        let source: { mimeType: string; data: Buffer } | undefined;
        if (sourceAttachmentId) {
          const found = (await pool.query(
            `SELECT mime_type, content FROM intake_attachments
              WHERE id = $1 AND order_id = $2 AND project_id = $3 AND content IS NOT NULL`,
            [sourceAttachmentId, task.order_id, projectId])).rows[0];
          if (!found || !inspectImage(found.content)) throw new IntakeError(400, "SOURCE_NOT_USABLE");
          source = { mimeType: found.mime_type, data: found.content };
        } else if (task.work_type !== "IMAGE_GENERATION") {
          throw new IntakeError(400, "SOURCE_REQUIRED");
        }
        const { gateway, target } = images ??= resolveImageGateway(pool, options);
        if (generating >= MAX_GENERATING) throw new IntakeError(429, "GENERATIONS_BUSY");
        if (!withinLimit(`visual:${actor.id}`, 5)) throw new IntakeError(429, "RATE_LIMITED");

        generating += 1;
        let lock: PoolClient | undefined;
        try {
          lock = await pool.connect();
          const key = `jev:visual:${taskId}`;
          if (!(await lock.query("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS held", [key])).rows[0].held) {
            throw new IntakeError(409, "GENERATION_IN_PROGRESS");
          }
          try {
            if ((await pool.query("SELECT count(*)::int AS n FROM visual_assets WHERE task_id = $1", [taskId]))
              .rows[0].n >= MAX_ASSETS_PER_TASK) {
              throw new IntakeError(409, "ASSET_LIMIT_REACHED");
            }
            const targetArea = Array.isArray(task.constraints) ? task.constraints[0]?.targetArea : undefined;
            const prompt = [task.objective, typeof targetArea === "string" ? `Where it is used: ${targetArea}` : "",
              instructions].filter(Boolean).join("\n\n");
            const requestId = randomUUID();
            const result = await gateway.execute({
              requestId, organizationId: actor.organizationId, projectId, taskId, orderId: task.order_id,
              agentRole: "image", prompt, targets: [target], imageOutput: { size, format },
              ...(source ? { images: [{ label: "Original picture", ...source }] } : {}),
              // Never retried: a lost answer may already have been paid.
              timeoutMs: 180_000, maxRetries: 0
            });
            // The answer is hostile: type by signature, size and dimensions, or nothing is stored.
            const bytes = result.image;
            const info = bytes && inspectImage(bytes);
            if (!info || info.mime !== `image/${format}`) throw new IntakeError(502, "IMAGE_REJECTED");
            const id = randomUUID();
            const sha256 = createHash("sha256").update(bytes!).digest("hex");
            await pool.query(
              `INSERT INTO visual_assets (id, organization_id, project_id, task_id, order_id, source_attachment_id,
                 request_id, provider, model, instructions, cost_chf, mime_type, width, height, size_bytes, sha256,
                 content, created_by)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
              [id, actor.organizationId, projectId, taskId, task.order_id, sourceAttachmentId ?? null, requestId,
                result.provider, result.model, instructions, result.estimatedCostChf, info.mime, info.width, info.height,
                bytes!.length, sha256, bytes, actor.id]);
            await recordAudit(pool, { actor, correlationId: request.id },
              { action: "VISUAL_ASSET_GENERATED", commandId: requestId, projectId, targetId: taskId }, "SUCCESS",
              { assetId: id, sha256, sourceAttachmentId: sourceAttachmentId ?? null, costChf: result.estimatedCostChf });
            return reply.code(201).send({ id, sha256, costChf: result.estimatedCostChf, width: info.width, height: info.height });
          } finally {
            await lock.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]);
          }
        } finally {
          lock?.release();
          generating -= 1;
        }
      } catch (error) {
        return answer(reply, error);
      }
    });

  app.get<{ Params: { projectId: string; assetId: string } }>(
    "/projects/:projectId/visual-assets/:assetId/content", { schema: { params: params("projectId", "assetId") } },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        const { projectId, assetId } = request.params;
        await projectReader(pool, request, projectId);
        const asset = await assetOf(projectId, assetId);
        return sendStored(reply, asset.mime_type, `jev-${asset.id}.${extension(asset.mime_type)}`, asset.content);
      } catch (error) {
        return answer(reply, error);
      }
    });

  app.post<{ Params: { projectId: string; assetId: string }; Body: { decision: "ACCEPTED" | "REJECTED" } }>(
    "/projects/:projectId/visual-assets/:assetId/decision",
    { schema: { params: params("projectId", "assetId"), body: { type: "object", required: ["decision"],
      additionalProperties: false, properties: { decision: { type: "string", enum: ["ACCEPTED", "REJECTED"] } } } } },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        const { projectId, assetId } = request.params;
        const actor = await person(request, projectId, "project:admin");
        const asset = await assetOf(projectId, assetId);
        const { decision } = request.body;
        const written = await pool.query(
          `INSERT INTO visual_asset_reviews (asset_id, decision, actor_user_id) VALUES ($1,$2,$3)
           ON CONFLICT (asset_id) DO NOTHING RETURNING asset_id`, [asset.id, decision, actor.id]);
        if (!written.rowCount) throw new IntakeError(409, "ALREADY_DECIDED");
        await recordAudit(pool, { actor, correlationId: request.id },
          { action: "VISUAL_ASSET_REVIEWED", commandId: request.id, projectId, targetId: asset.task_id }, "SUCCESS",
          { assetId, decision });
        return reply.code(201).send({ id: assetId, decision });
      } catch (error) {
        return answer(reply, error);
      }
    });

  app.post<{ Params: { projectId: string; assetId: string }; Body: { handoffId: string; path: string; complete?: boolean } }>(
    "/projects/:projectId/visual-assets/:assetId/apply",
    { schema: { params: params("projectId", "assetId"), body: { type: "object", required: ["handoffId", "path"],
      additionalProperties: false, properties: { handoffId: uuid, path: { type: "string", minLength: 1, maxLength: 400 },
        complete: { type: "boolean" } } } } },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        const { projectId, assetId } = request.params;
        const actor = await person(request, projectId, "project:write");
        const asset = await assetOf(projectId, assetId);
        if (asset.decision !== "ACCEPTED") throw new IntakeError(409, "ASSET_NOT_ACCEPTED");
        if (!control) throw new IntakeError(409, "GITHUB_NOT_CONFIGURED");
        const { handoffId, path, complete } = request.body;
        // The same gate as a developer run: task RUNNING, current plan, granted capability, low risk.
        const run = await plan.loadRunnableHandoff(handoffId);
        if (run.projectId !== projectId || run.taskId !== asset.task_id) throw new IntakeError(404, "NOT_FOUND");
        checkPath(path, run.handoff.authorized_resources ?? [], run.selfRepository);
        if (!matchesImagePath(path, asset.mime_type)) throw new IntakeError(409, "ASSET_PATH_TYPE_MISMATCH");
        if ((await pool.query("SELECT 1 FROM task_runs WHERE task_id = $1 AND finished_at IS NULL", [run.taskId])).rowCount) {
          throw new IntakeError(409, "RUN_EXISTS");
        }
        if (complete) {
          const blueprint = (await pool.query(
            "SELECT document FROM execution_blueprints WHERE task_id = $1 ORDER BY revision DESC LIMIT 1", [run.taskId]
          )).rows[0].document;
          const done = (await succeededSteps(pool, run.taskId, blueprint)).add(run.handoff.step_id);
          if (stepStates(blueprint, done).some((step) => step.state !== "DONE")) throw new IntakeError(409, "STEPS_PENDING");
        }

        const github = async <T>(action: "GITHUB_CREATE_BRANCH" | "GITHUB_COMMIT_FILES" | "GITHUB_CREATE_PR",
          commandId: string, payload: Record<string, unknown>) => (await control.execute<T>(
          { action, commandId, projectId, targetId: run.repositoryId, payload }, { actor, correlationId: request.id })).data;
        const recorded = async (action: string) => (await pool.query(
          `SELECT result FROM github_operations WHERE task_id = $1 AND action = $2 AND status = 'SUCCESS'
            ORDER BY created_at DESC, command_id DESC LIMIT 1`, [run.taskId, action])).rows[0]?.result;

        // Repeating a request that already landed adopts it instead of committing again.
        const last = await recorded("GITHUB_COMMIT_FILES");
        let commitSha: string | undefined = last?.files?.some((file: { path: string; assetId?: string; handoffId?: string }) =>
          file.path === path && file.assetId === assetId && file.handoffId === handoffId.toLowerCase()) ? last.commit.sha : undefined;
        if (!commitSha) {
          if (!await recorded("GITHUB_CREATE_BRANCH")) {
            await github("GITHUB_CREATE_BRANCH", `visual-branch:${assetId}:${actor.id}`, { taskId: run.taskId });
          }
          const head: string = (await lastPublishedCommit(pool, run.taskId))?.sha
            ?? (await recorded("GITHUB_CREATE_BRANCH")).object.sha;
          const command = createHash("sha256").update(JSON.stringify([assetId, path, head, actor.id, handoffId.toLowerCase()])).digest("hex");
          commitSha = (await github<{ commit: { sha: string } }>("GITHUB_COMMIT_FILES", `visual-commit:${command}`, {
            taskId: run.taskId, expectedHeadSha: head, files: [{ path, assetId, handoffId }],
            message: `feat: apply reviewed image\n\nJEV-Task: ${run.taskId}\nJEV-Asset: ${assetId}`
          })).commit.sha;
        }
        const pullRequest = await recorded("GITHUB_CREATE_PR") ?? await github<{ number: number }>(
          "GITHUB_CREATE_PR", `visual-pr:${assetId}:${actor.id}`, { taskId: run.taskId, title: "feat: reviewed image",
            body: `Image accepted by a person and applied by JEV. Not verified or approved yet.\n\n- Task: \`${run.taskId}\`\n- Asset: \`${assetId}\`` });
        if (complete) {
          await pool.query("SELECT jev_transition_task($1,'VERIFYING','USER',$2,'visual_asset_applied',$3::jsonb)",
            [run.taskId, actor.id, JSON.stringify({ assetId, commitSha })]);
        }
        return reply.code(201).send({ commitSha, pullRequest: pullRequest.number, status: complete ? "VERIFYING" : "RUNNING" });
      } catch (error) {
        return answer(reply, error);
      }
    });
}
