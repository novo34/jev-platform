import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import {
  DEVELOPER_RUN_JOB_TYPE, DEVELOPER_RUN_QUEUE, VERIFIER_RUN_JOB_TYPE, VERIFIER_RUN_QUEUE
} from "@jev/execution-plan";
import { ModelGatewayError, ProviderCredentialStore } from "@jev/model-gateway";
import { asUuid, bearerMatcher } from "@jev/shared";

// PLT-032: the runners hold no encryption key. They get here the provider key of ONE running job.
// The caller names only the job and itself; organization and provider come from the records.
// Never published: nginx answers 404 for /api/internal (docs/MODEL_GATEWAY.md).

/** The runtime's default threshold to take a worker for lost (WorkerRuntime.staleWorkerAfterMs). */
const LEASE_SECONDS = 60;

export function registerRunCredentialRoutes(
  app: FastifyInstance, pool: Pool, runnerSecret: string, encryptionKey: string | undefined
): void {
  const authorized = bearerMatcher(runnerSecret);
  const store = new ProviderCredentialStore(pool, encryptionKey);

  app.post<{ Params: { jobId: string }; Body: { workerId?: unknown } }>("/internal/runs/:jobId/credential", {
    bodyLimit: 1024,
    onRequest: async (request, reply) => {
      reply.header("cache-control", "no-store");
      if (!authorized(request.headers.authorization)) return reply.code(401).send({ error: "UNAUTHORIZED" });
    }
  }, async (request, reply) => {
    const jobId = asUuid(request.params.jobId);
    const workerId = request.body?.workerId;
    const refuse = (reason: string) => {
      request.log.warn({ jobId, reason }, "run credential refused");
      return reply.code(409).send({ error: "REFUSED", reason });
    };
    if (!jobId) return refuse("JOB_NOT_FOUND");
    try {
      const row = (await pool.query(
        `SELECT j.status, j.job_type, j.locked_by,
                EXISTS (SELECT 1 FROM worker_instances w WHERE w.worker_id = j.locked_by
                  AND w.last_heartbeat_at > clock_timestamp() - make_interval(secs => $6)) AS leased,
                r.id AS run_id, r.provider, t.id AS task_id, p.id AS project_id, p.organization_id, p.status AS project_status
           FROM jobs j
           LEFT JOIN task_runs r ON r.metadata ->> 'jobId' = j.id::text AND r.task_id = j.task_id
             AND r.status = 'RUNNING' AND r.finished_at IS NULL
             AND CASE j.job_type WHEN $3 THEN r.handoff_id::text = j.payload ->> 'handoffId'
                                 ELSE r.id::text = j.payload ->> 'verificationId' END
           LEFT JOIN tasks t ON t.id = r.task_id
           LEFT JOIN projects p ON p.id = t.project_id AND p.id = j.project_id
          WHERE j.id = $1 AND ((j.queue = $2 AND j.job_type = $3) OR (j.queue = $4 AND j.job_type = $5))`,
        [jobId, DEVELOPER_RUN_QUEUE, DEVELOPER_RUN_JOB_TYPE, VERIFIER_RUN_QUEUE, VERIFIER_RUN_JOB_TYPE, LEASE_SECONDS]
      )).rows[0];
      if (!row) return refuse("JOB_NOT_FOUND");
      if (row.status !== "RUNNING") return refuse("JOB_NOT_RUNNING");
      if (row.locked_by !== workerId) return refuse("WORKER_MISMATCH");
      if (!row.leased) return refuse("LEASE_EXPIRED");
      if (!row.run_id || !row.provider) return refuse("RUN_NOT_OPEN");
      if (row.project_status !== "ACTIVE") return refuse("PROJECT_NOT_ACTIVE");

      const apiKey = await store.getSecret(row.organization_id, row.provider);
      // Recorded before it leaves: no audit, no delivery.
      await pool.query(
        `INSERT INTO audit_events (organization_id, project_id, task_id, actor_type, actor_id, action,
           target_type, target_id, result, provider, evidence)
         VALUES ($1, $2, $3, 'AGENT', $4, 'PROVIDER_CREDENTIAL_DELIVERED', 'PROVIDER_CREDENTIAL', $5, 'SUCCESS', $5, $6::jsonb)`,
        [row.organization_id, row.project_id, row.task_id, workerId, row.provider,
          JSON.stringify({ jobId, runId: row.run_id, jobType: row.job_type })]
      );
      return { organizationId: row.organization_id, provider: row.provider, apiKey };
    } catch (error) {
      if (error instanceof ModelGatewayError && error.code === "PROVIDER_CREDENTIAL_MISSING") return refuse("CREDENTIAL_MISSING");
      request.log.error({ err: error, jobId }, "run credential failed");
      return reply.code(503).send({ error: "UNAVAILABLE" });
    }
  });
}
