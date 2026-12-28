import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  ControlError, GitHubError, STAGING_DEPLOY_JOB_TYPE, STAGING_DEPLOY_QUEUE, STAGING_ROLLBACK_JOB_TYPE,
  type ControlService, type GitHubOperations
} from "@jev/control";
import {
  DEVELOPER_RUN_JOB_TYPE, DEVELOPER_RUN_QUEUE, DeveloperRunService, EditPlanError, ExecutionPlanService, ExecutionPlanServiceError,
  VERIFIER_RUN_JOB_TYPE, VERIFIER_RUN_QUEUE, checkPath, loadRunActor,
  type ExecutionPlanServiceOptions
} from "@jev/execution-plan";
import { ModelGatewayError, ProviderCredentialStore } from "@jev/model-gateway";
import { asUuid, bearerMatcher } from "@jev/shared";

// PLT-032/033: the runners hold no encryption key and no GitHub App key. They get here the provider key,
// a read-only clone token and the GitHub operations of ONE running job. The caller names only the job
// and itself; organization, project, repository, task and requester come from the records.
// PLT-036: the staging deployer gets here the clone token of a private repository, and nothing else.
// Never published: nginx answers 404 for /api/internal (docs/MODEL_GATEWAY.md).

/** The runtime's default threshold to take a worker for lost (WorkerRuntime.staleWorkerAfterMs). */
const LEASE_SECONDS = 60;

/** What each runner may ask GitHub for, about its own task only. */
const ALLOWED_ACTIONS: Record<string, readonly string[]> = {
  [DEVELOPER_RUN_JOB_TYPE]: ["GITHUB_CREATE_BRANCH", "GITHUB_COMMIT_FILES", "GITHUB_CREATE_PR", "GITHUB_READ_PR"],
  [VERIFIER_RUN_JOB_TYPE]: ["GITHUB_READ_PR", "GITHUB_READ_CHECKS"]
};

export function registerRunCredentialRoutes(
  app: FastifyInstance, pool: Pool, runnerSecret: string, encryptionKey: string | undefined,
  control: ControlService, github: GitHubOperations | undefined,
  /** PLT-016: present only when the developer runner and chaining are both on. */
  chaining?: DeveloperRunService,
  planOptions?: ExecutionPlanServiceOptions
): void {
  const authorized = bearerMatcher(runnerSecret);
  const store = new ProviderCredentialStore(pool, encryptionKey);

  const plan = new ExecutionPlanService(pool, planOptions);
  const route = {
    bodyLimit: 1024,
    onRequest: async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header("cache-control", "no-store");
      if (!authorized(request.headers.authorization)) return reply.code(401).send({ error: "UNAUTHORIZED" });
    }
  };

  /**
   * The open run of a RUNNING job held by that worker, or why there is none. The chaining route asks
   * instead for the run this same job has just closed with success.
   */
  const openRun = async (rawJobId: string, workerId: unknown, state: "RUNNING" | "SUCCEEDED" = "RUNNING") => {
    const jobId = asUuid(rawJobId);
    if (!jobId) return { jobId, reason: "JOB_NOT_FOUND" } as const;
    const row = (await pool.query(
      `SELECT j.status, j.job_type, j.locked_by, j.correlation_id,
              EXISTS (SELECT 1 FROM worker_instances w WHERE w.worker_id = j.locked_by
                AND w.last_heartbeat_at > clock_timestamp() - make_interval(secs => $6)) AS leased,
              r.id AS run_id, r.provider, r.handoff_id, r.head_sha, r.requested_by, r.session_id,
              r.created_at AS run_created_at, t.id AS task_id, t.repository_id, p.id AS project_id, p.organization_id, p.status AS project_status,
              g.full_name
         FROM jobs j
         LEFT JOIN task_runs r ON r.metadata ->> 'jobId' = j.id::text AND r.task_id = j.task_id
           AND r.status = $7 AND (r.finished_at IS NULL) = ($7 = 'RUNNING')
           AND CASE j.job_type WHEN $3 THEN r.handoff_id::text = j.payload ->> 'handoffId'
                               ELSE r.id::text = j.payload ->> 'verificationId' END
         LEFT JOIN tasks t ON t.id = r.task_id
         LEFT JOIN projects p ON p.id = t.project_id AND p.id = j.project_id
         LEFT JOIN repositories g ON g.id = t.repository_id AND g.project_id = p.id
        WHERE j.id = $1 AND ((j.queue = $2 AND j.job_type = $3) OR (j.queue = $4 AND j.job_type = $5))`,
      [jobId, DEVELOPER_RUN_QUEUE, DEVELOPER_RUN_JOB_TYPE, VERIFIER_RUN_QUEUE, VERIFIER_RUN_JOB_TYPE, LEASE_SECONDS, state]
    )).rows[0];
    const reason = !row ? "JOB_NOT_FOUND"
      : row.status !== "RUNNING" ? "JOB_NOT_RUNNING"
      : row.locked_by !== workerId ? "WORKER_MISMATCH"
      : !row.leased ? "LEASE_EXPIRED"
      : !row.run_id || !row.provider ? "RUN_NOT_OPEN"
      : row.project_status !== "ACTIVE" ? "PROJECT_NOT_ACTIVE" : undefined;
    return reason ? { jobId, reason } : { jobId: jobId!, row };
  };

  /** The RUNNING staging job held by that worker, with the repository it deploys. */
  const openStagingJob = async (jobId: string, workerId: unknown) => {
    const row = (await pool.query(
      `SELECT j.status, j.job_type, j.locked_by, j.task_id,
              EXISTS (SELECT 1 FROM worker_instances w WHERE w.worker_id = j.locked_by
                AND w.last_heartbeat_at > clock_timestamp() - make_interval(secs => $5)) AS leased,
              p.id AS project_id, p.organization_id, p.status AS project_status, g.id AS repository_id, g.full_name
         FROM jobs j
         LEFT JOIN projects p ON p.id = j.project_id
         LEFT JOIN repositories g ON g.id::text = j.payload ->> 'repositoryId' AND g.project_id = p.id
        WHERE j.id = $1 AND j.queue = $2 AND j.job_type IN ($3, $4)`,
      [jobId, STAGING_DEPLOY_QUEUE, STAGING_DEPLOY_JOB_TYPE, STAGING_ROLLBACK_JOB_TYPE, LEASE_SECONDS]
    )).rows[0];
    const reason = !row ? "JOB_NOT_FOUND"
      : row.status !== "RUNNING" ? "JOB_NOT_RUNNING"
      : row.locked_by !== workerId ? "WORKER_MISMATCH"
      : !row.leased ? "LEASE_EXPIRED"
      : row.project_status !== "ACTIVE" ? "PROJECT_NOT_ACTIVE" : undefined;
    return reason ? { jobId, reason } : { jobId, row };
  };

  const refuse = (request: FastifyRequest, reply: FastifyReply, jobId: string | undefined, reason: string) => {
    request.log.warn({ jobId, reason }, "run request refused");
    return reply.code(409).send({ error: "REFUSED", reason });
  };

  /** Recorded before anything leaves: no audit, no delivery. */
  const delivered = (row: Record<string, unknown>, workerId: unknown, action: string, target: string, id: unknown, jobId: string) =>
    pool.query(
      `INSERT INTO audit_events (organization_id, project_id, task_id, actor_type, actor_id, action,
         target_type, target_id, result, provider, evidence)
       VALUES ($1, $2, $3, 'AGENT', $4, $5, $6, $7, 'SUCCESS', $8, $9::jsonb)`,
      [row.organization_id, row.project_id, row.task_id, workerId, action, target, id,
        target === "PROVIDER_CREDENTIAL" ? row.provider : "github",
        JSON.stringify({ jobId, runId: row.run_id, jobType: row.job_type })]
    );

  app.post<{ Params: { jobId: string }; Body: { workerId?: unknown } }>("/internal/runs/:jobId/credential", route,
    async (request, reply) => {
      const workerId = request.body?.workerId;
      let jobId: string | undefined;
      try {
        const run = await openRun(request.params.jobId, workerId);
        jobId = run.jobId;
        if (!run.row) return refuse(request, reply, jobId, run.reason!);
        const apiKey = await store.getSecret(run.row.organization_id, run.row.provider);
        await delivered(run.row, workerId, "PROVIDER_CREDENTIAL_DELIVERED", "PROVIDER_CREDENTIAL", run.row.provider, run.jobId!);
        return { organizationId: run.row.organization_id, provider: run.row.provider, apiKey };
      } catch (error) {
        if (error instanceof ModelGatewayError && error.code === "PROVIDER_CREDENTIAL_MISSING") {
          return refuse(request, reply, jobId, "CREDENTIAL_MISSING");
        }
        request.log.error({ err: error, jobId }, "run credential failed");
        return reply.code(503).send({ error: "UNAVAILABLE" });
      }
    });

  // Read-only, one repository, short-lived (GitHubOperations.cloneToken); never a token that can write.
  app.post<{ Params: { jobId: string }; Body: { workerId?: unknown } }>("/internal/runs/:jobId/clone-token", route,
    async (request, reply) => {
      const workerId = request.body?.workerId;
      let jobId: string | undefined;
      try {
        let run: { jobId: string | undefined; reason?: string; row?: any } = await openRun(request.params.jobId, workerId);
        if (run.jobId && run.reason === "JOB_NOT_FOUND") run = await openStagingJob(run.jobId, workerId);
        jobId = run.jobId;
        if (!run.row) return refuse(request, reply, jobId, run.reason!);
        if (!github || !run.row.full_name) return refuse(request, reply, jobId, "GITHUB_NOT_CONFIGURED");
        const { token } = await github.cloneToken(run.row.project_id, run.row.full_name);
        await delivered(run.row, workerId, "CLONE_TOKEN_DELIVERED", "REPOSITORY", run.row.repository_id, run.jobId!);
        return { repoFullName: run.row.full_name, token };
      } catch (error) {
        if (error instanceof GitHubError) return reply.code(422).send({ error: "GITHUB", code: error.code });
        request.log.error({ err: error, jobId }, "clone token failed");
        return reply.code(503).send({ error: "UNAVAILABLE" });
      }
    });

  // PLT-029: the screenshots of a UI redesign, with their roles, for the developer run of that task only.
  app.post<{ Params: { jobId: string }; Body: { workerId?: unknown } }>("/internal/runs/:jobId/visual", route,
    async (request, reply) => {
      const workerId = request.body?.workerId;
      let jobId: string | undefined;
      try {
        const run = await openRun(request.params.jobId, workerId);
        jobId = run.jobId;
        if (!run.row) return refuse(request, reply, jobId, run.reason!);
        if (run.row.job_type !== DEVELOPER_RUN_JOB_TYPE) return refuse(request, reply, jobId, "ACTION_NOT_ALLOWED");
        const order = (await pool.query(
          `SELECT o.id, o.work_type, o.constraints FROM tasks t JOIN orders o ON o.id = t.order_id WHERE t.id = $1`,
          [run.row.task_id])).rows[0];
        if (order?.work_type !== "UI_REFERENCE_REDESIGN") return { workType: order?.work_type ?? "GENERAL", images: [] };
        const images = (await pool.query(
          `SELECT role, mime_type, content FROM intake_attachments
            WHERE order_id = $1 AND project_id = $2 AND mime_type LIKE 'image/%' ORDER BY position`,
          [order.id, run.row.project_id])).rows;
        await delivered(run.row, workerId, "VISUAL_ATTACHMENTS_DELIVERED", "REPOSITORY", run.row.repository_id, run.jobId!);
        const targetArea = Array.isArray(order.constraints) ? order.constraints[0]?.targetArea : undefined;
        return {
          workType: order.work_type, targetArea: typeof targetArea === "string" ? targetArea : null,
          images: images.map((image) => ({ role: image.role, mimeType: image.mime_type, data: image.content.toString("base64") }))
        };
      } catch (error) {
        request.log.error({ err: error, jobId }, "run attachments failed");
        return reply.code(503).send({ error: "UNAVAILABLE" });
      }
    });

  // PLT-016: after a successful run, the API itself decides whether and what to queue next.
  // shortcut: repeated requests share one attempt per process, or each would make the other's context stale;
  // across several API processes the loser is refused and the button in the review remains.
  const chainingNow = new Map<string, Promise<{ handoffId: string }>>();
  app.post<{ Params: { jobId: string }; Body: { workerId?: unknown } }>("/internal/runs/:jobId/next-step", route,
    async (request, reply) => {
      const workerId = request.body?.workerId;
      let jobId: string | undefined;
      try {
        const run = await openRun(request.params.jobId, workerId, "SUCCEEDED");
        jobId = run.jobId;
        const row = run.row;
        if (!row) return refuse(request, reply, jobId, run.reason!);
        if (row.job_type !== DEVELOPER_RUN_JOB_TYPE) return refuse(request, reply, jobId, "ACTION_NOT_ALLOWED");
        if (!chaining) return { handoffId: null };
        // A repeated request, or a person who got there first: any later run of the task answers it.
        const later = async () => (await pool.query(
          `SELECT handoff_id FROM task_runs WHERE task_id = $1 AND handoff_id IS NOT NULL
              AND created_at > (SELECT created_at FROM task_runs WHERE id = $2) ORDER BY created_at LIMIT 1`,
          [row.task_id, row.run_id])).rows[0]?.handoff_id as string | undefined;
        const already = await later();
        if (already) return { handoffId: already };
        const actor = await loadRunActor(pool, row.project_id, row.requested_by, row.session_id);
        if (!actor) return refuse(request, reply, jobId, "REQUESTER_NOT_ALLOWED");
        let handoffId: string;
        try {
          const other = chainingNow.get(row.run_id);
          if (other) return { handoffId: (await other).handoffId };
          const attempt = chaining.next(actor, row.project_id, row.task_id, row.correlation_id);
          chainingNow.set(row.run_id, attempt);
          ({ handoffId } = await attempt.finally(() => chainingNow.delete(row.run_id)));
        } catch (error) {
          // Two requests at once: the open-run index let one in.
          const winner = error instanceof ExecutionPlanServiceError && error.code === "RUN_EXISTS" ? await later() : undefined;
          if (!winner) throw error;
          return { handoffId: winner };
        }
        await pool.query(
          `INSERT INTO audit_events (organization_id, project_id, task_id, actor_type, actor_id, action,
             target_type, target_id, result, evidence)
           VALUES ($1, $2, $3, 'SYSTEM', 'api', 'developer_run.chained', 'task_run', $4, 'SUCCESS', $5::jsonb)`,
          [row.organization_id, row.project_id, row.task_id, row.run_id, JSON.stringify({ jobId, nextHandoffId: handoffId })]);
        return { handoffId };
      } catch (error) {
        if (error instanceof ExecutionPlanServiceError) return refuse(request, reply, jobId, error.code);
        request.log.error({ err: error, jobId }, "run chaining failed");
        return reply.code(503).send({ error: "UNAVAILABLE" });
      }
    });

  // The GitHub App key stays here: the API runs the operation for the run's requester.
  app.post<{ Params: { jobId: string }; Body: Record<string, unknown> }>("/internal/runs/:jobId/github",
    { ...route, bodyLimit: 3_000_000 }, async (request, reply) => {
      const { workerId, action, commandId, payload } = (request.body ?? {}) as {
        workerId?: unknown; action?: any; commandId?: unknown; payload?: Record<string, any>;
      };
      let jobId: string | undefined;
      try {
        const run = await openRun(request.params.jobId, workerId);
        jobId = run.jobId;
        const no = (reason: string) => refuse(request, reply, jobId, reason);
        const row = run.row;
        if (!row) return no(run.reason!);
        if (!ALLOWED_ACTIONS[row.job_type]?.includes(action)) return no("ACTION_NOT_ALLOWED");
        if (typeof commandId !== "string" || !payload || typeof payload !== "object") return no("INVALID_REQUEST");

        if (action === "GITHUB_READ_PR") {
          const own = (await pool.query(
            `SELECT 1 FROM github_operations WHERE project_id = $1 AND task_id = $2 AND action = 'GITHUB_CREATE_PR'
                AND status = 'SUCCESS' AND result ->> 'number' = $3`, [row.project_id, row.task_id, String(payload.number)]
          )).rowCount;
          if (!own) return no("NOT_THIS_TASK");
        } else if (action === "GITHUB_READ_CHECKS") {
          if (payload.sha !== row.head_sha) return no("NOT_THIS_TASK");
        } else {
          // A write: this run's own command ids, its task, and the people still allowed to ask for it.
          if (!commandId.startsWith(`developer-run:${row.run_id}:`) || payload.taskId !== row.task_id) return no("NOT_THIS_TASK");
          const handoff = await plan.loadRunnableHandoff(row.handoff_id);
          if (!(await loadRunActor(pool, row.project_id, handoff.createdBy, null))) return no("REQUESTER_NOT_ALLOWED");
          if (action === "GITHUB_COMMIT_FILES") {
            if (!Array.isArray(payload.files)) return no("INVALID_REQUEST");
            // Images are applied by a person, never by a runner.
            if (payload.files.some((file) => file && "assetId" in file)) return no("ACTION_NOT_ALLOWED");
            for (const file of payload.files) {
              checkPath(String(file?.path), handoff.handoff.authorized_resources ?? [], handoff.selfRepository);
            }
          }
        }
        const actor = await loadRunActor(pool, row.project_id, row.requested_by, row.session_id);
        if (!actor) return no("REQUESTER_NOT_ALLOWED");
        return await control.execute(
          { action, commandId, projectId: row.project_id, targetId: row.repository_id, payload },
          { actor, correlationId: row.correlation_id }
        );
      } catch (error) {
        if (error instanceof EditPlanError) return refuse(request, reply, jobId, "PATH_NOT_AUTHORIZED");
        if (error instanceof ExecutionPlanServiceError) return refuse(request, reply, jobId, error.code);
        if (error instanceof GitHubError) return reply.code(422).send({ error: "GITHUB", code: error.code });
        if (error instanceof ControlError) return reply.code(422).send({ error: "CONTROL", code: error.code, message: error.message });
        request.log.error({ err: error, jobId }, "run GitHub operation failed");
        return reply.code(503).send({ error: "UNAVAILABLE" });
      }
    });
}
