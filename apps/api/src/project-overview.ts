import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { AuthError, authorizeProject } from "@jev/auth";
import { BUDGET_TIME_ZONE, BudgetStore } from "@jev/model-gateway";
import { readProjectHygiene, readTaskAdaptive } from "./adaptive.js";
import { requireAuthenticatedUser } from "./auth.js";
import { LIST_LIMIT, REAL_ORDER, SCOPE } from "./dashboard.js";
import { visibleTo } from "./notifications.js";

// PLT-020. Read model of one project. Requirements/quality and activity are not here: the web reads them
// from /requirement-trace and /audit, which already own their rules. A fixed number of queries; every list
// is a page with the total of the whole project; a section that fails is null and the rest still answers.

// Tasks of the project, without the intake ones. $1 is always the project, already checked as visible.
const TASKS = `tasks t LEFT JOIN orders o ON o.id = t.order_id`;
const OF_PROJECT = `t.project_id = $1 AND (o.id IS NULL OR ${REAL_ORDER})`;

const uuid = { type: "string", format: "uuid" } as const;
const offset = { type: "integer", minimum: 0, maximum: 1_000_000, default: 0 } as const;
const schema = {
  params: { type: "object", required: ["projectId"], properties: { projectId: uuid } },
  querystring: { type: "object", additionalProperties: false,
    properties: { ordersOffset: offset, tasksOffset: offset, branchesOffset: offset, runsOffset: offset } }
} as const;

interface Route {
  Params: { projectId: string };
  Querystring: { ordersOffset: number; tasksOffset: number; branchesOffset: number; runsOffset: number };
}

export function registerProjectOverviewRoutes(app: FastifyInstance, pool: Pool): void {
  const budgets = new BudgetStore(pool);

  app.get<Route>("/projects/:projectId/overview", { schema }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    try {
      const actor = await requireAuthenticatedUser(pool, request);
      if (actor.role === "CLIENT") throw new AuthError("FORBIDDEN");
      const project = (await pool.query(
        `SELECT p.id, p.name, p.status FROM projects p WHERE p.id = $4 AND ${SCOPE}`,
        [...visibleTo(actor), request.params.projectId])).rows[0] as { id: string; name: string; status: string } | undefined;
      // A project the actor cannot see looks like one that does not exist.
      if (!project) return reply.code(404).send({ error: "NOT_FOUND" });
      const canCreateOrder = await authorizeProject(pool, actor, project.id, "project:write")
        .then(() => true, (error: unknown) => {
          if (error instanceof AuthError) return false;
          throw error;
        });

      const rows = async (sql: string, values: unknown[] = [project.id]) => (await pool.query(sql, values)).rows;
      const section = <T>(name: string, read: Promise<T>): Promise<T | null> => read.catch((error: unknown) => {
        request.log.error({ err: error, section: name }, "project overview section failed");
        return null;
      });
      // Counts by status over everything, and one page of the newest.
      const paged = async (counts: string, list: string, from: number) => {
        const [byStatus, items] = await Promise.all([
          rows(counts), rows(`${list} LIMIT ${LIST_LIMIT} OFFSET $2`, [project.id, from])
        ]);
        return { total: byStatus.reduce((sum, row) => sum + (row.count as number), 0), byStatus, offset: from, items };
      };
      const { ordersOffset, tasksOffset, branchesOffset, runsOffset } = request.query;
      // Tasks with something on GitHub.
      const published = `${TASKS} JOIN repositories r ON r.id = t.repository_id AND r.project_id = t.project_id
        WHERE ${OF_PROJECT} AND EXISTS (SELECT 1 FROM github_operations g
          WHERE g.task_id = t.id AND g.project_id = t.project_id AND g.status = 'SUCCESS')`;
      const done = (action: string) => `SELECT 1 FROM github_operations g
        WHERE g.task_id = t.id AND g.project_id = t.project_id AND g.status = 'SUCCESS' AND g.action = '${action}'`;
      const RUNS = `FROM task_runs x JOIN ${TASKS} ON t.id = x.task_id WHERE ${OF_PROJECT}`;

      const [budget, orders, tasks, github, agents] = await Promise.all([
        section("budget", budgets.overview(actor.organizationId, [project.id]).then(([found]) => {
          const { projectId: _, ...rest } = found!;
          return { ...rest, timeZone: BUDGET_TIME_ZONE };
        })),
        section("orders", paged(
          `SELECT o.status, count(*)::int AS count FROM orders o
            WHERE o.project_id = $1 AND ${REAL_ORDER} GROUP BY 1 ORDER BY 1`,
          `SELECT o.id, o.objective, o.status, o.priority, o.updated_at AS "updatedAt",
                  (SELECT count(*)::int FROM intake_attachments a WHERE a.order_id = o.id) AS attachments FROM orders o
            WHERE o.project_id = $1 AND ${REAL_ORDER} ORDER BY o.updated_at DESC, o.id`, ordersOffset)),
        section("tasks", paged(
          `SELECT t.status, count(*)::int AS count FROM ${TASKS} WHERE ${OF_PROJECT} GROUP BY 1 ORDER BY 1`,
          `SELECT t.id, t.title, t.status, t.risk, t.updated_at AS "updatedAt" FROM ${TASKS}
            WHERE ${OF_PROJECT} ORDER BY t.updated_at DESC, t.id`, tasksOffset)),
        section("github", Promise.all([
          rows(
            `SELECT r.id, r.full_name AS "fullName", r.role, r.default_branch AS "defaultBranch",
                    r.staging_branch AS "stagingBranch", i.repository_id IS NOT NULL AS connected,
                    (count(*) OVER())::int AS total
               FROM repositories r LEFT JOIN github_repository_installations i ON i.repository_id = r.id
              WHERE r.project_id = $1 ORDER BY r.full_name, r.id LIMIT ${LIST_LIMIT}`),
          rows(`SELECT count(*)::int AS count FROM ${published}`),
          rows(
            `SELECT t.id AS "taskId", t.title, r.full_name AS "fullName",
                    COALESCE(t.branch_name, 'feat/jev-' || t.id) AS branch,
                    (SELECT g.result->>'number' FROM github_operations g WHERE g.task_id = t.id AND g.project_id = t.project_id
                        AND g.status = 'SUCCESS' AND g.action = 'GITHUB_CREATE_PR'
                      ORDER BY g.created_at DESC LIMIT 1) AS number,
                    EXISTS (${done("GITHUB_MERGE_PR")}) AS merged
               FROM ${published} ORDER BY t.updated_at DESC, t.id LIMIT ${LIST_LIMIT} OFFSET $2`,
            [project.id, branchesOffset])
        ]).then(([repositories, [count], branches]) => ({
          repositories: {
            total: (repositories[0]?.total as number | undefined) ?? 0,
            items: repositories.map(({ total: _, ...row }) => row)
          },
          branches: {
            total: count!.count as number, offset: branchesOffset,
            // Only a positive integer becomes a link; the URL is built here, never stored text.
            items: branches.map(({ number, fullName, ...row }) => ({ ...row, repository: fullName,
              pullRequest: /^[1-9]\d{0,9}$/.test(number ?? "")
                ? { number: Number(number), url: `https://github.com/${fullName}/pull/${number}` } : null }))
          }
        }))),
        // Only status and verdict: run metadata holds command output and evidence.
        section("agents", paged(
          `SELECT x.status, count(*)::int AS count ${RUNS} GROUP BY 1 ORDER BY 1`,
          `SELECT x.id, t.id AS "taskId", t.title, x.status, x.model,
                  CASE WHEN x.head_sha IS NOT NULL THEN 'VERIFIER' WHEN x.handoff_id IS NOT NULL THEN 'DEVELOPER' END AS kind,
                  CASE WHEN x.metadata->>'verdict' IN ('PASSED', 'REJECTED') THEN x.metadata->>'verdict' END AS verdict,
                  x.created_at AS "createdAt" ${RUNS} ORDER BY x.created_at DESC, x.id`, runsOffset))
      ]);

      // PLT-049: of the tasks on this page only.
      const [adaptive, hygiene] = await Promise.all([
        tasks && section("adaptive", readTaskAdaptive(pool, tasks.items.map((task) => task.id as string))),
        section("hygiene", readProjectHygiene(pool, project.id))
      ]);

      return reply.send({
        generatedAt: new Date().toISOString(), project,
        canCreateOrder, canSetBudget: actor.role === "ADMIN",
        budget, orders, tasks, github, agents, adaptive, hygiene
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
