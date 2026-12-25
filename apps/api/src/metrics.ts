import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { AuthError } from "@jev/auth";
import { requireAuthenticatedUser } from "./auth.js";

// PLT-031. Core operational metrics, ADMIN only and scoped to the session's organization.
// Latency and errors live in this process (reset on restart, one instance); queue, jobs, runs
// and cost are aggregated by the database. No write per request.
export const METRICS_MAX_WINDOW_HOURS = 720;
export const LATENCY_SAMPLES = 500;
const ROWS = 100;

interface RouteStats { count: number; clientErrors: number; serverErrors: number; totalMs: number; maxMs: number }
interface OrganizationStats { routes: Map<string, RouteStats>; samples: number[]; next: number }

export function registerMetricsRoutes(app: FastifyInstance, pool: Pool): void {
  const since = new Date().toISOString();
  const organizations = new Map<string, OrganizationStats>();

  // Only authenticated requests have an organization; the rest are visible in the logs only.
  app.addHook("onResponse", async (request, reply) => {
    if (!request.organizationId) return;
    let stats = organizations.get(request.organizationId);
    if (!stats) organizations.set(request.organizationId, stats = { routes: new Map(), samples: [], next: 0 });
    // The route template, never the URL: the number of labels is the number of routes.
    const key = `${request.method} ${request.routeOptions.url ?? "unmatched"}`;
    let route = stats.routes.get(key);
    if (!route) stats.routes.set(key, route = { count: 0, clientErrors: 0, serverErrors: 0, totalMs: 0, maxMs: 0 });
    const ms = reply.elapsedTime;
    route.count += 1;
    route.totalMs += ms;
    route.maxMs = Math.max(route.maxMs, ms);
    if (reply.statusCode >= 500) route.serverErrors += 1;
    else if (reply.statusCode >= 400) route.clientErrors += 1;
    stats.samples[stats.next] = ms;
    stats.next = (stats.next + 1) % LATENCY_SAMPLES;
  });

  const apiSnapshot = (organizationId: string) => {
    const stats = organizations.get(organizationId);
    const sorted = [...(stats?.samples ?? [])].sort((a, b) => a - b);
    const percentile = (p: number) => sorted.length ? Math.round(sorted[Math.ceil(sorted.length * p) - 1]!) : null;
    const routes = [...(stats?.routes ?? [])].map(([route, { totalMs, maxMs, ...counts }]) =>
      ({ route, ...counts, avgMs: Math.round(totalMs / counts.count), maxMs: Math.round(maxMs) }));
    const sum = (field: "count" | "clientErrors" | "serverErrors") => routes.reduce((total, row) => total + row[field], 0);
    return {
      since, requests: sum("count"), clientErrors: sum("clientErrors"), serverErrors: sum("serverErrors"),
      latencyMs: { p50: percentile(0.5), p95: percentile(0.95), samples: sorted.length, maxSamples: LATENCY_SAMPLES },
      routes: routes.sort((a, b) => b.count - a.count)
    };
  };

  app.get<{ Querystring: { windowHours: number } }>(
    "/metrics",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { windowHours: { type: "integer", minimum: 1, maximum: METRICS_MAX_WINDOW_HOURS, default: 24 } }
        }
      }
    },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      try {
        const actor = await requireAuthenticatedUser(pool, request);
        if (actor.role !== "ADMIN") return reply.code(403).send({ error: "FORBIDDEN" });
        const { windowHours } = request.query;
        const scope = [actor.organizationId, windowHours];
        const from = "NOW() - make_interval(hours => $2::int)";
        // shortcut: jobs and task_runs have no index for these filters; add one when they grow large.
        const jobs = "FROM jobs j JOIN projects p ON p.id = j.project_id WHERE p.organization_id = $1";
        const age = (column: string, status: string) =>
          `COALESCE(EXTRACT(EPOCH FROM NOW() - MIN(j.${column}) FILTER (WHERE j.status = '${status}')), 0)::int`;

        const [queue, byStatus, runs, cost, calls] = await Promise.all([
          pool.query(
            `SELECT (COUNT(*) FILTER (WHERE j.status = 'QUEUED'))::int AS queued,
                    (COUNT(*) FILTER (WHERE j.status = 'RUNNING'))::int AS running,
                    ${age("created_at", "QUEUED")} AS "oldestQueuedSeconds",
                    ${age("locked_at", "RUNNING")} AS "oldestRunningSeconds"
               ${jobs} AND j.status IN ('QUEUED', 'RUNNING')`, [actor.organizationId]),
          pool.query(
            `SELECT j.job_type AS "jobType", j.status, COUNT(*)::int AS count
               ${jobs} AND j.updated_at >= ${from}
              GROUP BY 1, 2 ORDER BY 1, 2 LIMIT ${ROWS}`, scope),
          pool.query(
            `SELECT CASE WHEN r.handoff_id IS NOT NULL THEN 'developer' WHEN r.head_sha IS NOT NULL THEN 'verifier'
                         ELSE 'other' END AS kind,
                    r.status, COUNT(*)::int AS count,
                    ROUND(AVG(EXTRACT(EPOCH FROM r.finished_at - r.started_at)))::int AS "avgSeconds"
               FROM task_runs r JOIN tasks t ON t.id = r.task_id JOIN projects p ON p.id = t.project_id
              WHERE p.organization_id = $1 AND r.created_at >= ${from}
              GROUP BY 1, 2 ORDER BY 1, 2 LIMIT ${ROWS}`, scope),
          pool.query(
            `SELECT provider, model, currency, SUM(amount)::float8 AS amount, COUNT(*)::int AS events
               FROM cost_events WHERE organization_id = $1 AND created_at >= ${from}
              GROUP BY 1, 2, 3 ORDER BY 4 DESC, 1, 2 LIMIT ${ROWS}`, scope),
          pool.query(
            `SELECT provider, model, outcome, COUNT(*)::int AS count, ROUND(AVG(latency_ms))::int AS "avgLatencyMs"
               FROM model_provider_calls WHERE organization_id = $1 AND created_at >= ${from}
              GROUP BY 1, 2, 3 ORDER BY 1, 2, 3 LIMIT ${ROWS}`, scope)
        ]);

        return reply.send({
          generatedAt: new Date().toISOString(), windowHours, maxRowsPerList: ROWS,
          api: apiSnapshot(actor.organizationId),
          queue: queue.rows[0], jobs: byStatus.rows, runs: runs.rows, cost: cost.rows, modelCalls: calls.rows
        });
      } catch (error) {
        if (error instanceof AuthError) {
          const status = error.code === "UNAUTHENTICATED" || error.code === "INVALID_CREDENTIALS" ? 401 : 403;
          return reply.code(status).send({ error: error.code });
        }
        request.log.error(error);
        return reply.code(500).send({ error: "INTERNAL_ERROR" });
      }
    }
  );
}
