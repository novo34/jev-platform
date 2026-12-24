import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { AuthError, authorizeProject, type AuthenticatedUser } from "@jev/auth";
import {
  ExecutionPlanError,
  ExecutionPlanService,
  ExecutionPlanServiceError,
  type ExecutionPlanServiceErrorCode,
  type ExecutionPlanServiceOptions
} from "@jev/execution-plan";
import { requireAuthenticatedUser } from "./auth.js";

// PLT-041 PR 3. Same authentication and authorization as work-orders.ts
// (session + project:write), for reads too: context packs carry internal text.
// Another project's ids are 404. No route runs an agent or calls a provider.

const STATUS: Record<ExecutionPlanServiceErrorCode, number> = {
  INVALID_INPUT: 400,
  TASK_NOT_FOUND: 404,
  BLUEPRINT_NOT_FOUND: 404,
  CONTEXT_PACK_NOT_FOUND: 404,
  HANDOFF_NOT_FOUND: 404,
  SYSTEM_TASK: 409,
  BLUEPRINT_EXISTS: 409,
  BLUEPRINT_REQUIRED: 409,
  INTENT_REQUIRED: 409,
  INTENT_NEEDS_CLARIFICATION: 409,
  DROP_APPROVAL_REQUIRED: 409,
  CONTEXT_BLOCKED: 409,
  STALE_CONTEXT: 409,
  CAPABILITY_BLOCKED: 409,
  CAPABILITY_UNSUPPORTED: 409,
  STALE_BLUEPRINT: 409
};

function fail(reply: FastifyReply, error: unknown) {
  if (error instanceof AuthError) {
    const status = error.code === "UNAUTHENTICATED" || error.code === "INVALID_CREDENTIALS" ? 401 : 403;
    return reply.code(status).send({ error: error.code });
  }
  if (error instanceof ExecutionPlanServiceError) {
    return reply.code(STATUS[error.code]).send({ error: error.code, message: error.message, details: error.details });
  }
  if (error instanceof ExecutionPlanError) {
    const status = error.code === "STALE_PLAN_REVISION" || error.code === "UNDECLARED_WORK_TYPE" ? 409 : 400;
    return reply.code(status).send({ error: error.code, details: error.details.slice(0, 50) });
  }
  return reply.code(500).send({ error: "INTERNAL_ERROR" });
}

const uuid = { type: "string", format: "uuid" } as const;
const params = (name: string) => ({
  type: "object", required: ["projectId", name], properties: { projectId: uuid, [name]: uuid }
} as const);
const body = (required: string[], properties: Record<string, object>) =>
  ({ type: "object", additionalProperties: false, required, properties }) as const;
const short = { type: "string", minLength: 1, maxLength: 512 } as const;
const list = { type: "array", maxItems: 200, items: short } as const;
/** Documents are validated against the Foundation schemas by the service. */
const document = { type: "object" } as const;
const BODY_LIMIT = 256 * 1024;

export function registerExecutionPlanRoutes(
  app: FastifyInstance,
  pool: Pool,
  options: ExecutionPlanServiceOptions = {}
): void {
  const service = new ExecutionPlanService(pool, options);

  function route(
    method: "GET" | "POST",
    url: string,
    schema: object,
    run: (actor: AuthenticatedUser, request: FastifyRequest<{ Params: Record<string, string>; Body: Record<string, any> }>) => Promise<object>
  ): void {
    app.route<{ Params: Record<string, string>; Body: Record<string, any> }>({
      method, url, schema, bodyLimit: BODY_LIMIT,
      handler: async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        try {
          const actor = await requireAuthenticatedUser(pool, request);
          await authorizeProject(pool, actor, request.params.projectId!, "project:write");
          const result = await run(actor, request);
          return reply.code(method === "POST" ? 201 : 200).send(result);
        } catch (error) {
          return fail(reply, error);
        }
      }
    });
  }

  route("POST", "/projects/:projectId/tasks/:taskId/blueprint",
    { params: params("taskId"), body: body(["blueprint"], { blueprint: document }) },
    async (actor, { params: p, body: b }) =>
      ({ blueprint: await service.createBlueprint(actor, p.projectId!, p.taskId!, b.blueprint) }));

  route("GET", "/projects/:projectId/blueprints/:blueprintId", { params: params("blueprintId") },
    async (actor, { params: p }) => service.getBlueprint(actor, p.projectId!, p.blueprintId!));

  route("POST", "/projects/:projectId/blueprints/:blueprintId/revisions",
    {
      params: params("blueprintId"),
      body: body(["revision", "blueprint"], {
        revision: document, blueprint: document,
        approveDroppedRequirements: { type: "array", maxItems: 500, items: { type: "string", maxLength: 20000 } }
      })
    },
    async (actor, { params: p, body: b }) => service.revisePlan(actor, p.projectId!, p.blueprintId!, b as Parameters<ExecutionPlanService["revisePlan"]>[3]));

  route("POST", "/projects/:projectId/tasks/:taskId/workflows", { params: params("taskId") },
    async (actor, { params: p }) => ({ workflow: await service.compileWorkflow(actor, p.projectId!, p.taskId!) }));

  route("POST", "/projects/:projectId/tasks/:taskId/context-packs",
    { params: params("taskId"), body: body([], { maxIterations: { type: "integer", minimum: 1, maximum: 8 } }) },
    async (actor, { params: p, body: b }) =>
      ({ contextPack: await service.buildContextPack(actor, p.projectId!, p.taskId!, b) }));

  route("GET", "/projects/:projectId/context-packs/:contextPackId", { params: params("contextPackId") },
    async (actor, { params: p }) =>
      ({ contextPack: await service.getContextPack(actor, p.projectId!, p.contextPackId!) }));

  route("POST", "/projects/:projectId/tasks/:taskId/handoffs",
    {
      params: params("taskId"),
      body: body(["stepId", "contextPackId", "agentRole", "harness", "authorizedResources"],
        { stepId: short, contextPackId: uuid, agentRole: short, harness: short, authorizedResources: list })
    },
    async (actor, { params: p, body: b }) =>
      ({ handoff: await service.createHandoff(actor, p.projectId!, p.taskId!, b as Parameters<ExecutionPlanService["createHandoff"]>[3]) }));

  route("GET", "/projects/:projectId/handoffs/:handoffId/composition", { params: params("handoffId") },
    async (actor, { params: p }) => service.getHandoffComposition(actor, p.projectId!, p.handoffId!));

  route("GET", "/projects/:projectId/handoffs/:handoffId/usage", { params: params("handoffId") },
    async (actor, { params: p }) => ({ usage: await service.compareHandoffUsage(actor, p.projectId!, p.handoffId!) }));
}
