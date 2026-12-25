import Fastify from "fastify";
import type { Pool } from "pg";
import { createHealthStatus } from "@jev/shared";
import { registerAuthRoutes } from "./auth.js";
import { registerAuditRoutes } from "./audit.js";
import { registerPasswordRecovery, type PasswordRecoveryOptions } from "./password-recovery.js";
import { registerControlRoutes } from "./control.js";
import type { ProviderRegistry } from "@jev/model-gateway";
import { registerProviderRoutes } from "./providers.js";
import { registerBudgetRoutes } from "./budget.js";
import { registerNotificationRoutes } from "./notifications.js";
import { registerDashboardRoutes } from "./dashboard.js";
import { registerReviewRoutes } from "./review.js";
import { registerCacheMetricsRoutes } from "./cache-metrics.js";
import type { ExecutionPlanServiceOptions } from "@jev/execution-plan";
import { registerExecutionPlanRoutes } from "./execution-plan.js";
import { registerWorkOrderRoutes, type WorkOrderRoutesOptions } from "./work-orders.js";
import { ControlService, type GitHubInstallationFlow, type GitHubOperations } from "@jev/control";

interface BuildApiOptions {
  pool?: Pool;
  providerEncryptionKey?: string;
  providerRegistry?: ProviderRegistry;
  githubInstallation?: GitHubInstallationFlow;
  githubOperations?: GitHubOperations;
  passwordRecovery?: PasswordRecoveryOptions;
  /** PLT-040 PR 6: injectable intent gateway/targets (tests); default builds the real gateway lazily from env. */
  workOrders?: WorkOrderRoutesOptions;
  executionPlan?: ExecutionPlanServiceOptions;
  /** PLT-014: lets the API queue developer runs. Off by default. */
  developerRunner?: boolean;
  /** PLT-015: lets the API queue verifications. Off by default. */
  verifierRunner?: boolean;
}

export function buildApi(options: BuildApiOptions = {}) {
  const app = Fastify({ logger: {
    redact: ["req.headers.authorization", "req.headers.cookie", "res.headers.set-cookie"],
    serializers: { req: (request) => ({ method: request.method, url: request.url?.split("?")[0] }) }
  } });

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
    registerAuthRoutes(app, options.pool);
    registerAuditRoutes(app, options.pool);
    registerPasswordRecovery(app, options.pool, options.passwordRecovery);
    const control = new ControlService(options.pool, options.githubInstallation, options.githubOperations);
    registerControlRoutes(app, options.pool, control);
    registerProviderRoutes(app, options.pool, {
      encryptionKey: options.providerEncryptionKey,
      registry: options.providerRegistry
    });
    registerCacheMetricsRoutes(app, options.pool);
    registerBudgetRoutes(app, options.pool);
    registerNotificationRoutes(app, options.pool);
    registerDashboardRoutes(app, options.pool);
    registerReviewRoutes(app, options.pool, options.githubOperations);
    registerWorkOrderRoutes(app, options.pool, { encryptionKey: options.providerEncryptionKey, ...options.workOrders });
    registerExecutionPlanRoutes(app, options.pool, options.executionPlan, options.developerRunner,
      options.verifierRunner && options.githubOperations ? control : undefined);
  }

  return app;
}

