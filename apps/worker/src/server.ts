import { randomUUID } from "node:crypto";
import { checkDatabase, createDatabasePool } from "@jev/db";
import { QueueService } from "@jev/queue";
import { buildWorkerHealthServer } from "./app.js";
import { loadDeveloperRunner } from "./developer-runner.js";
import { WorkerRuntime } from "./runtime.js";

const host = process.env.WORKER_HOST ?? "0.0.0.0";
const port = Number(process.env.WORKER_HEALTH_PORT ?? 3002);
const workerId = process.env.WORKER_ID ?? `worker-${randomUUID()}`;

const pool = createDatabasePool();
const queue = new QueueService(pool);
// Undefined unless JEV_DEVELOPER_RUNNER=1; an incomplete configuration stops the start here.
const developer = await loadDeveloperRunner(process.env, pool);
const runtime = new WorkerRuntime(queue, { workerId, ...developer });
const app = buildWorkerHealthServer();

app.get("/ready", async (_request, reply) => {
  if (!runtime.isRunning) return reply.code(503).send({ status: "unavailable" });
  try {
    await pool.query("SELECT 1");
    return reply.send({ status: "ready" });
  } catch {
    return reply.code(503).send({ status: "unavailable" });
  }
});

app.addHook("onClose", async () => {
  await runtime.stop();
  await pool.end();
});

try {
  await checkDatabase(pool);
  await runtime.start();
  await app.listen({ host, port });
} catch (error) {
  app.log.error(error);
  await runtime.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  process.exit(1);
}
