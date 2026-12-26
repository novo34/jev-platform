import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { AuthError, authorizeProject, type AuthenticatedUser } from "@jev/auth";
import { BUDGET_TIME_ZONE, BudgetStore, type BudgetLimits } from "@jev/model-gateway";
import { requireAuthenticatedUser } from "./auth.js";

// PLT-017. Only an organization ADMIN sets limits. Spend is read by anyone with
// access to the project except CLIENT. Notices: notifications.ts.
const uuid = { type: "string", format: "uuid" } as const;
const projectParams = { type: "object", required: ["projectId"], properties: { projectId: uuid } } as const;
const limit = { type: ["number", "null"], minimum: 0, maximum: 99999999 } as const;

/** The only way a limit is written from the API: organization ADMIN, project of the organization. */
export async function setProjectBudget(
  pool: Pool, budgets: BudgetStore, actor: AuthenticatedUser, projectId: string, limits: BudgetLimits
) {
  if (actor.role !== "ADMIN") throw new AuthError("FORBIDDEN");
  // Refuses a project of another organization.
  await authorizeProject(pool, actor, projectId, "project:admin");
  return budgets.setPolicy(actor.organizationId, projectId, actor.id, limits);
}

export function registerBudgetRoutes(app: FastifyInstance, pool: Pool): void {
  const budgets = new BudgetStore(pool);

  async function authorize(request: FastifyRequest, projectId: string, permission: "project:read" | "project:write") {
    const actor = await requireAuthenticatedUser(pool, request);
    await authorizeProject(pool, actor, projectId, permission);
    if (actor.role === "CLIENT") throw new AuthError("FORBIDDEN");
    return actor;
  }

  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof AuthError) {
      const status = error.code === "UNAUTHENTICATED" || error.code === "INVALID_CREDENTIALS" ? 401 : 403;
      return reply.code(status).send({ error: error.code });
    }
    reply.log.error(error);
    return reply.code(500).send({ error: "INTERNAL_ERROR" });
  };

  app.get<{ Params: { projectId: string }; Querystring: { taskId?: string } }>(
    "/projects/:projectId/budget",
    { schema: { params: projectParams, querystring: { type: "object", properties: { taskId: uuid } } } },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        const actor = await authorize(request, request.params.projectId, "project:read");
        const { taskId } = request.query;
        if (taskId) {
          const task = await pool.query(
            "SELECT 1 FROM tasks WHERE id = $1 AND project_id = $2", [taskId, request.params.projectId]
          );
          if (task.rowCount !== 1) return reply.code(404).send({ error: "TASK_NOT_FOUND" });
        }
        const status = await budgets.status(actor.organizationId, request.params.projectId, taskId);
        return reply.send({ currency: "CHF", timeZone: BUDGET_TIME_ZONE, ...status });
      } catch (error) {
        return fail(reply, error);
      }
    }
  );

  app.put<{ Params: { projectId: string }; Body: {
    monthlyLimitChf: number | null; dailyLimitChf: number | null; taskLimitChf: number | null;
    warningThresholdPct?: number;
  } }>(
    "/projects/:projectId/budget",
    {
      schema: {
        params: projectParams,
        body: {
          type: "object",
          additionalProperties: false,
          // All three are required (null = no limit) so a typo cannot drop one silently.
          required: ["monthlyLimitChf", "dailyLimitChf", "taskLimitChf"],
          properties: {
            monthlyLimitChf: limit, dailyLimitChf: limit, taskLimitChf: limit,
            warningThresholdPct: { type: "integer", minimum: 1, maximum: 100 }
          }
        }
      }
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        const actor = await requireAuthenticatedUser(pool, request);
        if (actor.role !== "ADMIN") return reply.code(403).send({ error: "FORBIDDEN" });
        const { monthlyLimitChf, dailyLimitChf, taskLimitChf, warningThresholdPct = 80 } = request.body;
        if (monthlyLimitChf === null && dailyLimitChf === null && taskLimitChf === null) {
          // Same order as before: a foreign project answers 403, not 400.
          await authorizeProject(pool, actor, request.params.projectId, "project:admin");
          return reply.code(400).send({ error: "INVALID_BUDGET", message: "at least one limit is required" });
        }
        const policy = await setProjectBudget(pool, budgets, actor, request.params.projectId,
          { monthlyLimitChf, dailyLimitChf, taskLimitChf, warningThresholdPct });
        return reply.send({ currency: "CHF", policy });
      } catch (error) {
        return fail(reply, error);
      }
    }
  );
}
