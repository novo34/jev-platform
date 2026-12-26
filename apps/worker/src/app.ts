import Fastify from "fastify";
import { createHealthStatus, LOG_OPTIONS } from "@jev/shared";

/**
 * A process serves one queue: two runners would silently overwrite each other's. It also keeps the
 * verifier out of the developer's process. Checked before any runner starts.
 */
export function assertOneRunner(env: Record<string, string | undefined>): void {
  const on = ["JEV_DEVELOPER_RUNNER", "JEV_VERIFIER_RUNNER", "JEV_STAGING_DEPLOYER"].filter((flag) => env[flag] === "1");
  if (on.length > 1) throw new Error(`${on.join(" and ")} cannot run in the same worker`);
}

export function buildWorkerHealthServer(logStream?: { write(line: string): void }) {
  const app = Fastify({
    logger: {
      ...LOG_OPTIONS,
      serializers: {
        ...LOG_OPTIONS.serializers,
        req: (request) => ({ method: request.method, url: request.url?.split("?")[0] })
      },
      ...(logStream ? { stream: logStream } : {})
    }
  });
  // Fastify's default 404 logs the full URL, query string included.
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: "NOT_FOUND" }));

  app.get("/health", async () => createHealthStatus("worker"));

  return app;
}
