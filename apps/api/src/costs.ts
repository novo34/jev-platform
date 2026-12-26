import type { FastifyInstance, FastifyReply } from "fastify";
import type { Pool } from "pg";
import { AuthError, type AuthenticatedUser } from "@jev/auth";
import { BudgetStore, BUDGET_TIME_ZONE } from "@jev/model-gateway";
import { requireAuthenticatedUser } from "./auth.js";
import { REAL_ORDER, SCOPE } from "./dashboard.js";
import { visibleTo } from "./notifications.js";

// PLT-023. Read model of costs over the canonical cost_events. Dates are UTC days,
// both ends included. Amounts are summed by PostgreSQL in numeric, per currency,
// and leave as strings. Visibility is the dashboard's.
export const GROUP_LIMIT = 500;
export const CSV_LIMIT = 20_000;
export const MAX_RANGE_DAYS = 366;

// [key, label] of each grouping. Fixed SQL: the request only picks a name.
const GROUPS = {
  project: ["c.project_id::text", "COALESCE(p.name, 'Sin proyecto')"],
  order: ["o.id::text", "COALESCE(o.objective || ' · ' || p.name, 'Sin orden')"],
  task: ["t.id::text", "COALESCE(t.title || ' · ' || p.name, 'Sin tarea')"],
  provider: ["c.provider", "c.provider"],
  model: ["c.provider || '/' || c.model", "c.provider || ' · ' || c.model"],
  day: ["to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')", "to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')"],
  month: ["to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM')", "to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM')"]
} as const;
type GroupBy = keyof typeof GROUPS;

const DAY = (param: string) => `(${param})::date::timestamp AT TIME ZONE 'UTC'`;
// $1 organization, $2 user, $3 is ADMIN, $4 project or null, $5 from, $6 to. Orders and tasks
// are joined inside the event's own project, so a stray id never shows another project's text.
const EVENTS = `FROM cost_events c
  LEFT JOIN projects p ON p.id = c.project_id AND p.organization_id = c.organization_id
  LEFT JOIN tasks t ON t.id = c.task_id AND t.project_id = c.project_id
  LEFT JOIN orders o ON o.id = COALESCE(c.order_id, t.order_id) AND o.project_id = c.project_id
 WHERE c.organization_id = $1 AND ($3::boolean OR EXISTS (
         SELECT 1 FROM project_memberships m WHERE m.project_id = p.id AND m.user_id = $2))
   AND ($4::uuid IS NULL OR c.project_id = $4)
   AND c.created_at >= ${DAY("$5")} AND c.created_at < ${DAY("$6::date + 1")}`;

/** One statement, so the totals and the groups come from the same snapshot. */
async function aggregate(pool: Pool, groupBy: GroupBy, params: unknown[]) {
  const [key, label] = GROUPS[groupBy];
  const byTime = groupBy === "day" || groupBy === "month";
  const rows = (await pool.query(
    `WITH g AS (
       SELECT ${key} AS key, max(${label}) AS label, c.currency, sum(c.amount) AS amount, count(*) AS events
         ${EVENTS} GROUP BY 1, c.currency)
     SELECT TRUE AS "isTotal", NULL AS key, NULL AS label, currency, sum(amount)::text AS amount,
            sum(events)::int AS events, 0 AS groups
       FROM g GROUP BY currency
     UNION ALL
     (SELECT FALSE, key, label, currency, amount::text, events::int, (count(*) OVER())::int
        FROM g ORDER BY ${byTime ? "g.key, g.currency" : "g.currency, g.amount DESC, g.label, g.key"}
       LIMIT ${GROUP_LIMIT})`, params)).rows;
  const items = rows.filter((row) => !row.isTotal);
  return {
    totals: rows.filter((row) => row.isTotal)
      .map(({ currency, amount, events }) => ({ currency, amount, events }))
      .sort((a, b) => a.currency.localeCompare(b.currency)),
    total: (items[0]?.groups as number | undefined) ?? 0,
    items: items.map(({ key, label, currency, amount, events }) => ({ key, label, currency, amount, events }))
  };
}

/** UTC range; by default the current month up to today. Null when not acceptable. */
function range(from: string | undefined, to: string | undefined) {
  const end = to ?? new Date().toISOString().slice(0, 10);
  const start = from ?? `${end.slice(0, 7)}-01`;
  const time = (day: string) => {
    const value = Date.parse(`${day}T00:00:00Z`);
    return !Number.isNaN(value) && new Date(value).toISOString().startsWith(day) ? value : NaN;
  };
  const days = (time(end) - time(start)) / 86_400_000 + 1;
  return days >= 1 && days <= MAX_RANGE_DAYS ? { from: start, to: end } : null;
}

/** Quoted cell; a leading = + - @ tab or CR would run as a formula in a spreadsheet. */
export const csvCell = (value: unknown) => {
  const text = String(value ?? "");
  return `"${(/^[=+\-@\t\r]/.test(text) ? `'${text}` : text).replaceAll('"', '""')}"`;
};

interface Query { from?: string; to?: string; projectId?: string; groupBy?: GroupBy }

const day = { type: "string", pattern: "^20\\d{2}-\\d{2}-\\d{2}$" } as const;
const uuid = { type: "string", format: "uuid" } as const;
const querystring = { type: "object", properties: {
  from: day, to: day, projectId: uuid, groupBy: { type: "string", enum: Object.keys(GROUPS) } } } as const;

export function registerCostRoutes(app: FastifyInstance, pool: Pool): void {
  const budgets = new BudgetStore(pool);

  const visibleProject = async (actor: AuthenticatedUser, projectId: string) => (await pool.query(
    `SELECT p.id, p.name, p.status FROM projects p WHERE p.id = $4 AND ${SCOPE}`,
    [...visibleTo(actor), projectId])).rows[0] as { id: string; name: string; status: string } | undefined;

  // Authentication, role, range and project visibility, the same for the three routes.
  const route = (url: string, projectOf: (request: { params: unknown; query: unknown }) => string | undefined,
    handle: (context: { actor: AuthenticatedUser; query: Query; reply: FastifyReply;
      period: { from: string; to: string }; project: Awaited<ReturnType<typeof visibleProject>>;
      params: unknown[] }) => Promise<unknown>, schema: object) => {
    app.get(url, { schema }, async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        const actor = await requireAuthenticatedUser(pool, request);
        if (actor.role === "CLIENT") throw new AuthError("FORBIDDEN");
        const query = request.query as Query;
        const period = range(query.from, query.to);
        if (!period) return reply.code(400).send({ error: "INVALID_RANGE" });
        const projectId = projectOf(request);
        const project = projectId ? await visibleProject(actor, projectId) : undefined;
        // A project the actor cannot see looks like one that does not exist.
        if (projectId && !project) return reply.code(404).send({ error: "NOT_FOUND" });
        return await handle({ actor, query, reply, period, project,
          params: [...visibleTo(actor), projectId ?? null, period.from, period.to] });
      } catch (error) {
        if (error instanceof AuthError) {
          const status = error.code === "UNAUTHENTICATED" || error.code === "INVALID_CREDENTIALS" ? 401 : 403;
          return reply.code(status).send({ error: error.code });
        }
        request.log.error(error);
        return reply.code(500).send({ error: "INTERNAL_ERROR" });
      }
    });
  };
  const fromQuery = (request: { query: unknown }) => (request.query as Query).projectId;

  route("/costs", fromQuery, async ({ actor, query, reply, period, project, params }) => {
    const groupBy = query.groupBy ?? "project";
    const [costs, projects, budget] = await Promise.all([
      aggregate(pool, groupBy, params),
      pool.query(`SELECT p.id, p.name FROM projects p WHERE ${SCOPE} ORDER BY lower(p.name), p.id LIMIT ${GROUP_LIMIT}`,
        visibleTo(actor)),
      // Budgets are Zurich days and months: those that contain the last day asked for.
      project ? budgets.status(actor.organizationId, project.id, undefined, `${period.to}T12:00:00Z`) : null
    ]);
    return reply.send({
      timeZone: "UTC", ...period, groupBy, projectId: project?.id ?? null, ...costs,
      budget: budget && { currency: "CHF", timeZone: BUDGET_TIME_ZONE, ...budget },
      projects: projects.rows
    });
  }, { querystring });

  route("/costs.csv", fromQuery, async ({ reply, period, params }) => {
    const rows = (await pool.query(
      `SELECT to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS date,
              p.name AS project, o.objective AS "order", t.title AS task, c.provider, c.model, c.currency,
              c.amount::text AS amount
         ${EVENTS} ORDER BY c.created_at, c.id LIMIT ${CSV_LIMIT + 1}`, params)).rows;
    // A truncated file would add up to less than was spent.
    if (rows.length > CSV_LIMIT) return reply.code(422).send({ error: "TOO_MANY_ROWS" });
    const lines = [["fecha_utc", "proyecto", "orden", "tarea", "proveedor", "modelo", "moneda", "importe"],
      ...rows.map((r) => [r.date, r.project, r.order, r.task, r.provider, r.model, r.currency, r.amount])];
    return reply
      .header("Content-Type", "text/csv; charset=utf-8")
      .header("Content-Disposition", `attachment; filename="costes-${period.from}-${period.to}.csv"`)
      .send(`\ufeff${lines.map((line) => line.map(csvCell).join(",")).join("\r\n")}\r\n`);
  }, { querystring });

  // Report of one project: orders, tasks and staging as they are now; costs and
  // verifications of the range.
  route("/projects/:projectId/report", (request) => (request.params as { projectId: string }).projectId,
    async ({ reply, period, project, params }) => {
      const id = project!.id;
      const inRange = (column: string) => `${column} >= ${DAY("$2")} AND ${column} < ${DAY("$3::date + 1")}`;
      const dates = [id, period.from, period.to];
      const [costs, orders, tasks, runs, signed, deployments] = await Promise.all([
        aggregate(pool, "model", params),
        pool.query(
          `SELECT o.status, count(*)::int AS count FROM orders o
            WHERE o.project_id = $1 AND ${REAL_ORDER} GROUP BY 1 ORDER BY 1`, [id]),
        pool.query(
          `SELECT t.status, count(*)::int AS count FROM tasks t LEFT JOIN orders o ON o.id = t.order_id
            WHERE t.project_id = $1 AND (o.id IS NULL OR ${REAL_ORDER}) GROUP BY 1 ORDER BY 1`, [id]),
        // Only verifier runs carry a head_sha.
        pool.query(
          `SELECT r.status, r.metadata->>'verdict' AS verdict, count(*)::int AS count
             FROM task_runs r JOIN tasks t ON t.id = r.task_id
            WHERE t.project_id = $1 AND r.head_sha IS NOT NULL AND ${inRange("r.created_at")}
            GROUP BY 1, 2 ORDER BY 1, 2`, dates),
        pool.query(
          `SELECT count(DISTINCT h.task_id)::int AS count
             FROM task_state_history h JOIN tasks t ON t.id = h.task_id
            WHERE t.project_id = $1 AND h.to_status = 'VERIFIED' AND h.evidence ? 'technicalVerification'
              AND ${inRange("h.created_at")}`, dates),
        pool.query(
          `SELECT DISTINCT ON (e.id) e.name AS environment, e.kind, d.status, d.revision
             FROM deployments d JOIN environments e ON e.id = d.environment_id
            WHERE d.project_id = $1 ORDER BY e.id, d.insertion_seq DESC`, [id])
      ]);
      return reply.send({
        timeZone: "UTC", ...period, generatedAt: new Date().toISOString(), project,
        costs, orders: orders.rows, tasks: tasks.rows,
        verifications: { runs: runs.rows, signedTasks: signed.rows[0].count as number },
        deployments: deployments.rows
      });
    }, { querystring: { type: "object", properties: { from: day, to: day } },
      params: { type: "object", required: ["projectId"], properties: { projectId: uuid } } });
}
