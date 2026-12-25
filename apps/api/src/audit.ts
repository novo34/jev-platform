import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { AuthError, authorizeProject, rolesWith } from "@jev/auth";
import { requireAuthenticatedUser } from "./auth.js";

// PLT-030: read-only view of audit_events for audit:read. ADMIN sees the whole
// organization (events without project included); everyone else only the
// projects where their membership grants audit:read.
const uuid = { type: "string", format: "uuid" } as const;
const name = { type: "string", minLength: 1, maxLength: 200 } as const;
const instant = { type: "string", format: "date-time" } as const;
const querystring = {
  type: "object",
  additionalProperties: false,
  properties: {
    projectId: uuid, taskId: uuid, action: name, actor: name, from: instant, to: instant,
    limit: { type: "integer", minimum: 1, maximum: 100, default: 50 },
    before: uuid
  }
} as const;

// Evidence is written by many modules and can hold free text or internal values:
// only these keys leave, and only as numbers or identifier-like strings.
const EVIDENCE_KEYS = ["code", "reason", "commandId", "correlationId", "requestedAction", "taskId", "orderId",
  "intentId", "previousIntentId", "contractId", "handoffId", "jobId", "version", "provider", "period", "periodStart"];

export function publicEvidence(evidence: Record<string, unknown>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const key of EVIDENCE_KEYS) {
    const value = evidence[key];
    if (typeof value === "number" || (typeof value === "string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(value))) {
      out[key] = value;
    }
  }
  return out;
}

type AuditQuery = {
  projectId?: string; taskId?: string; action?: string; actor?: string;
  from?: string; to?: string; limit: number; before?: string;
};

export function registerAuditRoutes(app: FastifyInstance, pool: Pool): void {
  app.get<{ Querystring: AuditQuery }>("/audit", { schema: { querystring } }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const query = request.query;
    try {
      const actor = await requireAuthenticatedUser(pool, request);
      const readers = rolesWith("audit:read");
      if (actor.role !== "ADMIN" && !readers.includes(actor.role)) throw new AuthError("FORBIDDEN");

      // A filter naming something the caller cannot audit is a 404, whether or not it exists.
      let taskProject: string | undefined;
      if (query.taskId) {
        taskProject = (await pool.query("SELECT project_id FROM tasks WHERE id = $1", [query.taskId])).rows[0]?.project_id;
        if (!taskProject) return reply.code(404).send({ error: "TASK_NOT_FOUND" });
      }
      for (const [projectId, error] of [[query.projectId, "PROJECT_NOT_FOUND"], [taskProject, "TASK_NOT_FOUND"]]) {
        if (!projectId) continue;
        try {
          await authorizeProject(pool, actor, projectId, "audit:read");
        } catch (failure) {
          if (failure instanceof AuthError) return reply.code(404).send({ error });
          throw failure;
        }
      }

      const found = await pool.query(
        `SELECT a.id, a.created_at AS "createdAt", a.project_id AS "projectId", a.task_id AS "taskId",
                a.actor_type AS "actorType", a.actor_id AS actor, a.action, a.target_type AS "targetType",
                a.target_id AS "targetId", a.result, a.risk, a.provider, a.model, a.cost, a.evidence
           FROM audit_events a
          WHERE a.organization_id = $1
            AND ($2::boolean OR EXISTS (SELECT 1 FROM project_memberships m
                  WHERE m.project_id = a.project_id AND m.user_id = $3 AND m.role = ANY($4::text[])))
            AND ($5::uuid IS NULL OR a.project_id = $5)
            -- GitHub control events name their task only in the evidence, and history is not rewritten.
            AND ($6::uuid IS NULL OR (a.project_id = $13 AND (a.task_id = $6 OR a.evidence ->> 'taskId' = $6::text)))
            AND ($7::text IS NULL OR a.action = $7)
            AND ($8::text IS NULL OR a.actor_id = $8)
            AND ($9::timestamptz IS NULL OR a.created_at >= $9)
            AND ($10::timestamptz IS NULL OR a.created_at <= $10)
            AND ($11::uuid IS NULL OR (a.created_at, a.id) <
                 (SELECT c.created_at, c.id FROM audit_events c WHERE c.id = $11 AND c.organization_id = $1))
          ORDER BY a.created_at DESC, a.id DESC
          LIMIT $12`,
        [actor.organizationId, actor.role === "ADMIN", actor.id, readers,
          query.projectId ?? null, query.taskId ?? null, query.action ?? null, query.actor ?? null,
          query.from ?? null, query.to ?? null, query.before ?? null, query.limit + 1,
          taskProject ?? null]
      );
      const events = found.rows.slice(0, query.limit).map((row) => ({ ...row, evidence: publicEvidence(row.evidence) }));
      return reply.send({ events, nextCursor: found.rows.length > query.limit ? events.at(-1)!.id as string : null });
    } catch (error) {
      if (error instanceof AuthError) {
        const status = error.code === "UNAUTHENTICATED" || error.code === "INVALID_CREDENTIALS" ? 401 : 403;
        return reply.code(status).send({ error: error.code });
      }
      reply.log.error(error);
      return reply.code(500).send({ error: "INTERNAL_ERROR" });
    }
  });
}
