import Fastify from "fastify";
import { createHealthStatus, LOG_OPTIONS } from "@jev/shared";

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
