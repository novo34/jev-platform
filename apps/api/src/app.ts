import { randomUUID } from "node:crypto";
import { STATUS_CODES } from "node:http";
import Fastify, { type FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { asUuid, createHealthStatus, LOG_OPTIONS } from "@jev/shared";
import { registerMetricsRoutes } from "./metrics.js";
import { registerAuthRoutes } from "./auth.js";
import { registerArtifactRoutes } from "./artifacts.js";
import { registerAuditRoutes } from "./audit.js";
import { registerPasswordRecovery, type PasswordRecoveryOptions } from "./password-recovery.js";
import { registerChannelRoutes, type ChannelOptions } from "./channels.js";
import { registerCommandRoutes } from "./commands.js";
import { registerControlRoutes } from "./control.js";
import type { ProviderRegistry } from "@jev/model-gateway";
import { registerProviderRoutes } from "./providers.js";
import { registerBudgetRoutes } from "./budget.js";
import { registerNotificationRoutes } from "./notifications.js";
import { registerDashboardRoutes } from "./dashboard.js";
import { registerIntakeRoutes } from "./intake.js";
import { registerVisualRoutes, type VisualRoutesOptions } from "./visual.js";
import { registerCostRoutes } from "./costs.js";
import { registerProjectOverviewRoutes } from "./project-overview.js";
import { registerRequirementGraphRoutes } from "./requirement-graph.js";
import { registerReviewRoutes } from "./review.js";
import { registerLearningRoutes } from "./learning.js";
import { registerEvaluationRoutes } from "./evaluation.js";
import { registerCacheMetricsRoutes } from "./cache-metrics.js";
import { registerRunCredentialRoutes } from "./run-credentials.js";
import { DeveloperRunService, ExecutionPlanService, type ExecutionPlanServiceOptions } from "@jev/execution-plan";
import { registerExecutionPlanRoutes } from "./execution-plan.js";
import { registerProjectRegistrationRoutes } from "./project-registration.js";
import { registerOrderStartRoutes } from "./order-start.js";
import { registerWorkOrderRoutes, type WorkOrderRoutesOptions } from "./work-orders.js";
import { ControlService, type GitHubInstallationFlow, type GitHubOperations } from "@jev/control";

interface BuildApiOptions {
  pool?: Pool;
  providerEncryptionKey?: string;
  providerRegistry?: ProviderRegistry;
  githubInstallation?: GitHubInstallationFlow;
  githubOperations?: GitHubOperations;
  /** PLT-038: `JEV_SELF_DEVELOPMENT=1`. */
  selfDevelopment?: boolean;
  passwordRecovery?: PasswordRecoveryOptions;
  /** PLT-040 PR 6: injectable intent gateway/targets (tests); default builds the real gateway lazily from env. */
  workOrders?: WorkOrderRoutesOptions;
  executionPlan?: ExecutionPlanServiceOptions;
  /** PLT-028: injectable image gateway/target (tests); default builds it from env. OFF without JEV_IMAGE_MODEL. */
  visual?: VisualRoutesOptions;
  /** PLT-014: lets the API queue developer runs. Off by default. */
  developerRunner?: boolean;
  /** PLT-016: queue the next step of a plan after a successful run. Off by default: each step pays for a model call. */
  agentChaining?: boolean;
  /** PLT-015: lets the API queue verifications. Off by default. */
  verifierRunner?: boolean;
  /** Lets the API send tasks to staging. Off by default. */
  stagingDeployer?: boolean;
  /** Shared with the runners. Without it the internal credential route does not exist. */
  runnerSecret?: string;
  /** PLT-026/027: Telegram and WhatsApp. Off by default: without it there are no webhooks and no outbound calls. */
  channels?: ChannelOptions;
  /** Where the JSON log lines go (tests). Default: stdout. */
  logStream?: { write(line: string): void };
}

/** Project and task named by the request, only when they are well-formed ids. */
function requestScope(request: FastifyRequest): Record<string, string> {
  const body = request.body as { payload?: unknown } | undefined;
  const sources = [request.params, request.query, body, body?.payload] as Array<Record<string, unknown> | null | undefined>;
  const scope: Record<string, string> = {};
  for (const key of ["projectId", "taskId"]) {
    const value = sources.map((source) => asUuid(source?.[key])).find(Boolean);
    if (value) scope[key] = value;
  }
  return scope;
}

export function buildApi(options: BuildApiOptions = {}) {
  const app = Fastify({
    logger: {
      ...LOG_OPTIONS,
      redact: ["req.headers.authorization", "req.headers.cookie", "res.headers.set-cookie"],
      serializers: {
        ...LOG_OPTIONS.serializers,
        req: (request) => ({ method: request.method, url: request.url?.split("?")[0] })
      },
      ...(options.logStream ? { stream: options.logStream } : {})
    },
    // The request id is also the correlation id of the jobs and runs the request creates.
    requestIdHeader: false,
    genReqId: (raw) => asUuid(raw.headers["x-request-id"]) ?? randomUUID(),
    childLoggerFactory: (logger, { reqId }, loggerOptions) =>
      logger.child({ requestId: reqId, correlationId: reqId }, loggerOptions)
  });

  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });
  app.addHook("preHandler", async (request, reply) => {
    request.log = reply.log = request.log.child(requestScope(request));
  });
  // Fastify's defaults log the error message and, for a 404, the URL with its query string.
  // The responses keep the default shape.
  app.setErrorHandler((error: Error & { statusCode?: number; code?: string; headers?: Record<string, string> }, request, reply) => {
    const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    request.log[status >= 500 ? "error" : "info"]({ err: error }, "request failed");
    if (error.headers) reply.headers(error.headers);
    // An unexpected failure carries database or library text: the caller gets the status only.
    if (status >= 500) return reply.code(status).send({ statusCode: status, error: STATUS_CODES[status], message: STATUS_CODES[status] });
    return reply.code(status).send({ statusCode: status, code: error.code, error: STATUS_CODES[status], message: error.message });
  });
  app.setNotFoundHandler((request, reply) => reply.code(404).send({
    statusCode: 404, error: "Not Found", message: `Route ${request.method}:${request.url.split("?")[0]} not found`
  }));

  app.get("/health", async () => createHealthStatus("api"));

  if (options.pool) {
    app.get("/ready", async (_request, reply) => {
      try {
        await options.pool!.query("SELECT 1");
        return reply.send({ status: "ready" });
      } catch {
        return reply.code(503).send({ status: "unavailable" });
      }
    });
  }

  if (options.pool) {
    registerMetricsRoutes(app, options.pool);
    registerAuthRoutes(app, options.pool);
    const executionPlan = { ...options.executionPlan, selfDevelopment: options.selfDevelopment };
    registerAuditRoutes(app, options.pool);
    registerPasswordRecovery(app, options.pool, options.passwordRecovery);
    const control = new ControlService(options.pool, options.githubInstallation, options.githubOperations,
      options.stagingDeployer);
    registerControlRoutes(app, options.pool, control);
    registerProviderRoutes(app, options.pool, {
      encryptionKey: options.providerEncryptionKey,
      registry: options.providerRegistry
    });
    registerCacheMetricsRoutes(app, options.pool);
    if (options.runnerSecret) {
      registerRunCredentialRoutes(app, options.pool, options.runnerSecret, options.providerEncryptionKey,
        control, options.githubOperations, options.developerRunner && options.agentChaining
          ? new DeveloperRunService(options.pool, new ExecutionPlanService(options.pool, executionPlan)) : undefined, executionPlan);
    }
    registerBudgetRoutes(app, options.pool);
    registerNotificationRoutes(app, options.pool);
    registerDashboardRoutes(app, options.pool);
    registerCostRoutes(app, options.pool);
    registerProjectOverviewRoutes(app, options.pool);
    registerProjectRegistrationRoutes(app, options.pool);
    registerRequirementGraphRoutes(app, options.pool);
    registerArtifactRoutes(app, options.pool);
    registerLearningRoutes(app, options.pool);
    registerEvaluationRoutes(app, options.pool);
    registerReviewRoutes(app, options.pool, options.githubOperations, options.stagingDeployer,
      options.developerRunner, options.verifierRunner, options.selfDevelopment);
    registerWorkOrderRoutes(app, options.pool, { encryptionKey: options.providerEncryptionKey, ...options.workOrders });
    registerIntakeRoutes(app, options.pool, { encryptionKey: options.providerEncryptionKey, ...options.workOrders });
    registerVisualRoutes(app, options.pool, { encryptionKey: options.providerEncryptionKey, ...options.visual },
      options.githubOperations ? control : undefined, executionPlan);
    registerCommandRoutes(app, options.pool, control, { encryptionKey: options.providerEncryptionKey, ...options.workOrders });
    registerChannelRoutes(app, options.pool, options.channels,
      { encryptionKey: options.providerEncryptionKey, ...options.workOrders });
    registerExecutionPlanRoutes(app, options.pool, executionPlan, options.developerRunner,
      options.verifierRunner && options.githubOperations ? control : undefined,
      options.githubOperations ? control : undefined);
    registerOrderStartRoutes(app, options.pool, executionPlan, options.developerRunner);
  }

  return app;
}

