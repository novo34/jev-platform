import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { AuthError, authorizeProject, type AuthenticatedUser } from "@jev/auth";
import { requireAuthenticatedUser } from "./auth.js";

// PLT-017/018. Anyone who can read the project except CLIENT; read state is per
// user. What the caller cannot see is a 404, whether or not it exists.
const uuid = { type: "string", format: "uuid" } as const;
const listQuery = {
  type: "object",
  properties: {
    projectId: uuid,
    unread: { type: "boolean" },
    limit: { type: "integer", minimum: 1, maximum: 100, default: 100 },
    before: uuid,
    // Critical first (PLT-019 attention center). A single page: no cursor.
    sort: { type: "string", enum: ["severity"] }
  }
} as const;

export const SEVERITY = `CASE WHEN n.kind IN ('BUDGET_HARD_STOP', 'CRITICAL_FAILURE') THEN 'CRITICAL'
  WHEN n.kind = 'STAGING_READY' THEN 'INFO' ELSE 'WARNING' END`;

// $1 organization, $2 user, $3 is ADMIN. Same rule as authorizeProject(project:read).
export const VISIBLE = `n.organization_id = $1 AND (n.user_id IS NULL OR n.user_id = $2)
  AND ($3::boolean OR EXISTS (
    SELECT 1 FROM project_memberships m WHERE m.project_id = n.project_id AND m.user_id = $2))`;
export const visibleTo = (actor: AuthenticatedUser) => [actor.organizationId, actor.id, actor.role === "ADMIN"];

type ListQuery = { unread?: boolean; limit: number; before?: string; sort?: "severity" };

export function registerNotificationRoutes(app: FastifyInstance, pool: Pool): void {
  async function authorize(request: FastifyRequest, projectId: string | undefined) {
    const actor = await requireAuthenticatedUser(pool, request);
    if (actor.role === "CLIENT") throw new AuthError("FORBIDDEN");
    if (projectId === undefined) return { actor, visible: true };
    try {
      await authorizeProject(pool, actor, projectId, "project:read");
    } catch (error) {
      if (error instanceof AuthError) return { actor, visible: false };
      throw error;
    }
    return { actor, visible: true };
  }

  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof AuthError) {
      const status = error.code === "UNAUTHENTICATED" || error.code === "INVALID_CREDENTIALS" ? 401 : 403;
      return reply.code(status).send({ error: error.code });
    }
    reply.log.error(error);
    return reply.code(500).send({ error: "INTERNAL_ERROR" });
  };

  async function list(
    request: FastifyRequest, reply: FastifyReply, projectId: string | undefined,
    query: ListQuery
  ) {
    reply.header("Cache-Control", "no-store");
    try {
      if (query.sort && query.before) return reply.code(400).send({ error: "SORT_HAS_NO_CURSOR" });
      const { actor, visible } = await authorize(request, projectId);
      if (!visible) return reply.code(404).send({ error: "PROJECT_NOT_FOUND" });
      const found = await pool.query(
        `SELECT n.id, n.project_id AS "projectId", n.task_id AS "taskId", n.kind,
                ${SEVERITY} AS severity,
                CASE WHEN n.deployment_id IS NOT NULL
                       THEN json_build_object('type', 'STAGING_REVIEW', 'id', n.deployment_id)
                     WHEN n.task_id IS NOT NULL THEN json_build_object('type', 'TASK', 'id', n.task_id)
                     ELSE json_build_object('type', 'PROJECT', 'id', n.project_id) END AS target,
                n.title, n.body,
                CASE WHEN r.user_id IS NOT NULL THEN 'READ' ELSE n.status END AS status,
                n.metadata, n.created_at AS "createdAt", COALESCE(r.read_at, n.read_at) AS "readAt"
           FROM notifications n
           LEFT JOIN notification_reads r ON r.notification_id = n.id AND r.user_id = $2
          WHERE ${VISIBLE}
            AND ($4::uuid IS NULL OR n.project_id = $4)
            AND (NOT $5::boolean OR (r.user_id IS NULL AND n.status = 'UNREAD'))
            AND ($6::uuid IS NULL OR (n.created_at, n.id) <
                 (SELECT c.created_at, c.id FROM notifications c WHERE c.id = $6 AND c.organization_id = $1))
          ORDER BY ${query.sort ? `array_position(ARRAY['CRITICAL','WARNING','INFO'], ${SEVERITY}), ` : ""}n.created_at DESC, n.id DESC
          LIMIT $7`,
        [...visibleTo(actor), projectId ?? null, query.unread ?? false, query.before ?? null, query.limit + 1]
      );
      const page = found.rows.slice(0, query.limit);
      return reply.send({
        notifications: page,
        nextCursor: !query.sort && found.rows.length > query.limit ? page.at(-1)!.id as string : null
      });
    } catch (error) {
      return fail(reply, error);
    }
  }

  async function markRead(
    request: FastifyRequest, reply: FastifyReply, projectId: string | undefined, notificationId: string
  ) {
    try {
      const { actor, visible } = await authorize(request, projectId);
      const found = visible ? await pool.query(
        `SELECT n.id FROM notifications n
          WHERE ${VISIBLE} AND n.id = $4 AND ($5::uuid IS NULL OR n.project_id = $5)`,
        [...visibleTo(actor), notificationId, projectId ?? null]
      ) : undefined;
      if (found?.rowCount !== 1) return reply.code(404).send({ error: "NOTIFICATION_NOT_FOUND" });
      await pool.query(
        "INSERT INTO notification_reads (notification_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
        [notificationId, actor.id]
      );
      return reply.code(204).send();
    } catch (error) {
      return fail(reply, error);
    }
  }

  app.get<{ Querystring: ListQuery & { projectId?: string } }>(
    "/notifications",
    { schema: { querystring: listQuery } },
    (request, reply) => list(request, reply, request.query.projectId, request.query)
  );

  app.get<{ Params: { projectId: string }; Querystring: ListQuery }>(
    "/projects/:projectId/notifications",
    {
      schema: {
        params: { type: "object", required: ["projectId"], properties: { projectId: uuid } },
        querystring: listQuery
      }
    },
    (request, reply) => list(request, reply, request.params.projectId, request.query)
  );

  app.post<{ Params: { notificationId: string } }>(
    "/notifications/:notificationId/read",
    { schema: { params: { type: "object", required: ["notificationId"], properties: { notificationId: uuid } } } },
    (request, reply) => markRead(request, reply, undefined, request.params.notificationId)
  );

  app.post<{ Params: { projectId: string; notificationId: string } }>(
    "/projects/:projectId/notifications/:notificationId/read",
    {
      schema: {
        params: {
          type: "object", required: ["projectId", "notificationId"],
          properties: { projectId: uuid, notificationId: uuid }
        }
      }
    },
    (request, reply) => markRead(request, reply, request.params.projectId, request.params.notificationId)
  );
}
