import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { AuthError } from "@jev/auth";
import { BUDGET_TIME_ZONE, BudgetStore } from "@jev/model-gateway";
import { readAdaptiveBlockers } from "./adaptive.js";
import { requireAuthenticatedUser } from "./auth.js";
import { SEVERITY, VISIBLE, visibleTo } from "./notifications.js";

// PLT-019. Read model of the dashboard: the server counts, groups and decides
// states; the web only renders. Same visibility as notifications: ADMIN sees the
// organization, others their projects, CLIENT is refused. A fixed number of
// queries, every list capped, every total computed over all visible rows.
export const PROJECT_LIMIT = 100;
export const LIST_LIMIT = 20;

// $1 organization, $2 user, $3 is ADMIN.
export const SCOPE = `p.organization_id = $1 AND ($3::boolean OR EXISTS (
  SELECT 1 FROM project_memberships m WHERE m.project_id = p.id AND m.user_id = $2))`;
// The intake order is JEV's own bookkeeping, not work somebody asked for.
export const REAL_ORDER = "o.work_type <> 'SYSTEM_INTAKE'";
const RUNNING = "'RUNNING','VERIFYING','STAGING'";
const PROBLEM = "'BLOCKED','FAILED','CHANGES_REQUESTED'";
// Stored URLs become links, so only web addresses leave the server.
const webUrl = (column: string) => `CASE WHEN ${column} ~* '^https?://' THEN ${column} END`;

const TASKS = `FROM tasks t
  JOIN projects p ON p.id = t.project_id
  LEFT JOIN orders o ON o.id = t.order_id
 WHERE ${SCOPE} AND (o.id IS NULL OR ${REAL_ORDER})`;

export function registerDashboardRoutes(app: FastifyInstance, pool: Pool): void {
  const budgets = new BudgetStore(pool);

  app.get("/dashboard", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    try {
      const actor = await requireAuthenticatedUser(pool, request);
      if (actor.role === "CLIENT") throw new AuthError("FORBIDDEN");
      const scope = visibleTo(actor);

      const list = async <T extends Record<string, unknown>>(sql: string, counts: string[] = ["total"]) => {
        const rows = (await pool.query(`${sql} LIMIT ${LIST_LIMIT}`, scope)).rows as T[];
        const totals = Object.fromEntries(counts.map((name) => [name, (rows[0]?.[name] as number | undefined) ?? 0]));
        return { ...totals, items: rows.map((row) => {
          const item: Record<string, unknown> = { ...row };
          for (const name of counts) delete item[name];
          return item;
        }) };
      };
      const count = (status: string, column = "t.status") =>
        `(count(*) FILTER (WHERE ${column} = '${status}') OVER())::int`;
      const taskList = (statuses: string, counts: string) => `
        SELECT t.id, t.project_id AS "projectId", p.name AS "projectName", t.title, t.status, t.risk,
               t.updated_at AS "updatedAt", (count(*) OVER())::int AS total${counts}
          ${TASKS} AND t.status IN (${statuses})
         ORDER BY t.updated_at DESC, t.id`;

      const [summary, projects, orders, running, problems, approvals, verified, staging, attention, month, adaptive] = await Promise.all([
        pool.query(
          `SELECT count(*)::int AS total, (count(*) FILTER (WHERE p.status = 'ACTIVE'))::int AS active,
                  (count(*) FILTER (WHERE NOT EXISTS (
                    SELECT 1 FROM budget_policies b WHERE b.project_id = p.id AND b.organization_id = $1)))::int
                    AS "withoutBudget"
             FROM projects p WHERE ${SCOPE}`, scope),
        pool.query(
          `SELECT p.id, p.name, p.status,
                  (SELECT count(*) FROM orders o WHERE o.project_id = p.id AND ${REAL_ORDER}
                      AND o.status NOT IN ('COMPLETED','CANCELLED'))::int AS "openOrders",
                  c."runningTasks", c."problemTasks", c."pendingApprovals"
             FROM projects p
            CROSS JOIN LATERAL (
              SELECT (count(*) FILTER (WHERE t.status IN (${RUNNING})))::int AS "runningTasks",
                     (count(*) FILTER (WHERE t.status IN (${PROBLEM})))::int AS "problemTasks",
                     (count(*) FILTER (WHERE t.status = 'AWAITING_HUMAN'))::int AS "pendingApprovals"
                FROM tasks t LEFT JOIN orders o ON o.id = t.order_id
               WHERE t.project_id = p.id AND (o.id IS NULL OR ${REAL_ORDER})) c
            WHERE ${SCOPE}
            ORDER BY lower(p.name), p.id LIMIT ${PROJECT_LIMIT}`, scope),
        list(
          `SELECT o.id, o.project_id AS "projectId", p.name AS "projectName", o.objective, o.status, o.priority,
                  o.updated_at AS "updatedAt", (count(*) OVER())::int AS total,
                  ${count("BLOCKED", "o.status")} AS blocked
             FROM orders o JOIN projects p ON p.id = o.project_id
            WHERE ${SCOPE} AND ${REAL_ORDER} AND o.status NOT IN ('COMPLETED','CANCELLED')
            ORDER BY (o.status = 'BLOCKED') DESC, o.updated_at DESC, o.id`, ["total", "blocked"]),
        list(taskList(RUNNING, "")),
        list(taskList(PROBLEM, `, ${count("BLOCKED")} AS blocked, ${count("FAILED")} AS failed,
          ${count("CHANGES_REQUESTED")} AS "changesRequested"`), ["total", "blocked", "failed", "changesRequested"]),
        list(taskList("'AWAITING_HUMAN'", "")),
        list(taskList("'VERIFIED'", "")),
        // The latest deployment of each staging environment.
        list(
          `SELECT l.id, l."projectId", l."projectName", l."taskId", l.environment, l.status, l.revision, l.url,
                  l."createdAt", (count(*) OVER())::int AS total,
                  ${count("READY", "l.status")} AS ready, ${count("FAILED", "l.status")} AS failed
             FROM (
               SELECT DISTINCT ON (d.environment_id)
                      d.id, d.project_id AS "projectId", p.name AS "projectName", d.task_id AS "taskId",
                      e.name AS environment, d.status, d.revision, ${webUrl("d.url")} AS url,
                      d.created_at AS "createdAt"
                 FROM deployments d
                 JOIN environments e ON e.id = d.environment_id AND e.kind = 'staging'
                 JOIN projects p ON p.id = d.project_id
                WHERE ${SCOPE}
                ORDER BY d.environment_id, d.insertion_seq DESC) l
            ORDER BY l."createdAt" DESC, l.id`, ["total", "ready", "failed"]),
        pool.query(
          `SELECT ${SEVERITY} AS severity, count(*)::int AS unread
             FROM notifications n
             LEFT JOIN notification_reads r ON r.notification_id = n.id AND r.user_id = $2
            WHERE ${VISIBLE} AND r.user_id IS NULL AND n.status = 'UNREAD'
            GROUP BY 1`, scope),
        budgets.monthTotals(actor.organizationId, actor.role === "ADMIN" ? null : actor.id),
        readAdaptiveBlockers(pool, scope, LIST_LIMIT)
      ]);

      const overview = new Map((await budgets.overview(actor.organizationId, projects.rows.map((p) => p.id as string)))
        .map(({ projectId, ...budget }) => [projectId, budget]));
      const unread = Object.fromEntries(attention.rows.map((row) => [row.severity, row.unread as number]));

      return reply.send({
        currency: "CHF",
        timeZone: BUDGET_TIME_ZONE,
        generatedAt: new Date().toISOString(),
        canSetBudget: actor.role === "ADMIN",
        attention: {
          critical: unread.CRITICAL ?? 0, warning: unread.WARNING ?? 0, info: unread.INFO ?? 0
        },
        costs: month,
        adaptive,
        projects: {
          ...summary.rows[0],
          items: projects.rows.map((p) => ({ ...p, budget: overview.get(p.id as string)! }))
        },
        orders, running, problems, approvals, verified, staging
      });
    } catch (error) {
      if (error instanceof AuthError) {
        const status = error.code === "UNAUTHENTICATED" || error.code === "INVALID_CREDENTIALS" ? 401 : 403;
        return reply.code(status).send({ error: error.code });
      }
      request.log.error(error);
      return reply.code(500).send({ error: "INTERNAL_ERROR" });
    }
  });
}
