import type { FastifyBaseLogger } from "fastify";
import type { QueueJob } from "@jev/queue";
import { QueueService } from "@jev/queue";
import { asUuid } from "@jev/shared";

export interface JobContext {
  /** Aborted when the job times out or the worker stops waiting for it. */
  signal: AbortSignal;
  workerId?: string;
  /** Logger already bound to the job, correlation, project and task ids. */
  log?: FastifyBaseLogger;
}

export type JobHandler = (job: QueueJob, context: JobContext) => Promise<unknown>;

export interface WorkerRuntimeOptions {
  workerId: string;
  queue?: string;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  /** Maximum duration of one job handler. Default: 60 minutes. */
  jobTimeoutMs?: number;
  /** Maximum time `stop()` waits for the in-flight job. Default: 30 seconds. */
  stopTimeoutMs?: number;
  /** A RUNNING job whose worker has no heartbeat for this long is recovered. Default: 60 seconds. */
  staleWorkerAfterMs?: number;
  /** How often orphaned jobs are recovered. Default: 30 seconds. */
  recoveryIntervalMs?: number;
  handlers?: Record<string, JobHandler>;
  /** Runs after each orphan recovery, to close records that belonged to the recovered jobs. */
  onRecovery?: () => Promise<unknown>;
  log?: FastifyBaseLogger;
}

export class WorkerRuntime {
  private running = false;
  private pollTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private recoveryTimer?: NodeJS.Timeout;
  private inFlight?: Promise<boolean>;
  private inFlightAbort?: AbortController;
  private pollFailing = false;
  private readonly jobTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly staleWorkerAfterMs: number;
  private readonly recoveryIntervalMs: number;
  private readonly queueName: string;
  private readonly pollIntervalMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly handlers: Record<string, JobHandler>;

  constructor(
    private readonly queue: QueueService,
    private readonly options: WorkerRuntimeOptions
  ) {
    this.queueName = options.queue ?? "default";
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 5000;
    this.jobTimeoutMs = options.jobTimeoutMs ?? 60 * 60 * 1000;
    this.stopTimeoutMs = options.stopTimeoutMs ?? 30_000;
    this.staleWorkerAfterMs = options.staleWorkerAfterMs ?? 60_000;
    this.recoveryIntervalMs = options.recoveryIntervalMs ?? 30_000;
    this.handlers = options.handlers ?? {
      NOOP: async (job) => ({ processedJobId: job.id })
    };
  }

  get isRunning(): boolean {
    return this.running;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    // A new process has nothing in flight: jobs still locked by this id belong to a previous
    // process. Release them before registerWorker renews the heartbeat and makes them look alive.
    await this.queue.releaseWorkerJobs(this.options.workerId);
    await this.queue.registerWorker(this.options.workerId);

    this.pollTimer = setInterval(() => {
      // A late failure (e.g. the pool closed after a stop timeout) must not become an unhandled rejection.
      this.pollOnce().then(
        () => { this.pollFailing = false; },
        (error) => {
          // Once per outage, not twice a second.
          if (!this.pollFailing) this.options.log?.error({ err: error, workerId: this.options.workerId }, "worker poll failed");
          this.pollFailing = true;
        }
      );
    }, this.pollIntervalMs);

    this.heartbeatTimer = setInterval(() => {
      this.queue.heartbeat(this.options.workerId).catch(() => undefined);
    }, this.heartbeatIntervalMs);

    this.recoveryTimer = setInterval(() => {
      void this.recoverOnce();
    }, this.recoveryIntervalMs);
    void this.recoverOnce();
  }

  async recoverOnce(): Promise<number> {
    try {
      const recovered = await this.queue.recoverStaleJobs(this.staleWorkerAfterMs);
      await this.options.onRecovery?.();
      if (recovered) this.options.log?.warn({ workerId: this.options.workerId, recovered }, "orphaned jobs recovered");
      return recovered;
    } catch (error) {
      this.options.log?.error({ err: error, workerId: this.options.workerId }, "job recovery failed");
      return 0;
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);

    const inFlight = this.inFlight;
    if (inFlight) {
      let waitTimer: NodeJS.Timeout | undefined;
      const finished = await Promise.race([
        inFlight.then(
          () => true,
          () => true
        ),
        new Promise<boolean>((resolve) => {
          waitTimer = setTimeout(() => resolve(false), this.stopTimeoutMs);
        })
      ]);
      if (waitTimer) clearTimeout(waitTimer);
      if (!finished) {
        this.inFlightAbort?.abort(new Error("worker_stopping"));
        // Give the handler (workspace cleanup) and runOnce (final queue.fail/complete) a second,
        // bounded window so the caller does not close the pool underneath them. If even that
        // expires, the job stays RUNNING and orphan recovery requeues it once the heartbeat lapses.
        let graceTimer: NodeJS.Timeout | undefined;
        await Promise.race([
          inFlight.then(
            () => undefined,
            () => undefined
          ),
          new Promise<void>((resolve) => {
            graceTimer = setTimeout(resolve, this.stopTimeoutMs);
          })
        ]);
        if (graceTimer) clearTimeout(graceTimer);
      }
    }

    await this.queue.stopWorker(this.options.workerId);
  }

  async pollOnce(): Promise<boolean> {
    if (!this.running || this.inFlight) return false;

    const run = this.runOnce();
    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) this.inFlight = undefined;
    }
  }

  private async runOnce(): Promise<boolean> {
    const job = await this.queue.claimNext(
      this.options.workerId,
      this.queueName
    );

    if (!job) return false;

    const started = Date.now();
    const log = this.options.log?.child({
      workerId: this.options.workerId, jobId: job.id, jobType: job.jobType, correlationId: job.correlationId,
      requestId: asUuid(job.correlationId), projectId: job.projectId ?? undefined, taskId: job.taskId ?? undefined
    });
    // Never the payload, the result or the error message: they can hold task or command content.
    const failJob = async (error: unknown) => {
      await this.queue.fail(this.options.workerId, job, error);
      log?.error({
        err: error, status: job.attemptCount < job.maxAttempts ? "QUEUED" : "FAILED", durationMs: Date.now() - started
      }, "job failed");
    };
    log?.info({ attempt: job.attemptCount }, "job started");

    const handler = this.handlers[job.jobType];

    if (!handler) {
      await failJob(new Error(`unsupported_job_type:${job.jobType}`));
      return true;
    }

    const abort = new AbortController();
    this.inFlightAbort = abort;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), this.jobTimeoutMs);
    });

    try {
      const outcome = await Promise.race([
        handler(job, { signal: abort.signal, log, workerId: this.options.workerId }).then((result) => ({ result })),
        timeout
      ]);
      if (outcome === "timeout") {
        abort.abort(new Error("job_timeout"));
        await failJob(new Error("job_timeout"));
      } else {
        await this.queue.complete(this.options.workerId, job.id, outcome.result);
        log?.info({ status: "SUCCEEDED", durationMs: Date.now() - started }, "job finished");
      }
    } catch (error) {
      await failJob(error);
    } finally {
      if (timer) clearTimeout(timer);
      this.inFlightAbort = undefined;
    }

    return true;
  }
}
