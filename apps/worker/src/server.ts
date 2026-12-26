import { randomUUID } from "node:crypto";
import { checkDatabase, createDatabasePool } from "@jev/db";
import { QueueService } from "@jev/queue";
import { assertNoSigningKey } from "@jev/shared";
import { buildWorkerHealthServer } from "./app.js";
import { loadDeveloperRunner } from "./developer-runner.js";
import { WorkerRuntime } from "./runtime.js";
import { loadStagingDeployer } from "./staging-runner.js";
import { loadVerifierRunner } from "./verifier-runner.js";

assertNoSigningKey(process.env);
const host = process.env.WORKER_HOST ?? "0.0.0.0";
const port = Number(process.env.WORKER_HEALTH_PORT ?? 3002);
const workerId = process.env.WORKER_ID ?? `worker-${randomUUID()}`;

const pool = createDatabasePool();
const queue = new QueueService(pool);
// Independence and one-runner-per-host: a process is a developer or a verifier, never both.
if (process.env.JEV_DEVELOPER_RUNNER === "1" && process.env.JEV_VERIFIER_RUNNER === "1") {
  throw new Error("JEV_DEVELOPER_RUNNER and JEV_VERIFIER_RUNNER cannot run in the same worker");
}
// Undefined unless its flag is 1; an incomplete configuration stops the start here.
const developer = await loadDeveloperRunner(process.env, pool);
const verifier = await loadVerifierRunner(process.env, pool);
const staging = await loadStagingDeployer(process.env, pool);
const app = buildWorkerHealthServer();
const runtime = new WorkerRuntime(queue, { workerId, log: app.log, ...developer, ...verifier, ...staging });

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
  await checkDatabase(pool, developer || verifier ? "jev_runner" : "jev_runtime");
  await runtime.start();
  await app.listen({ host, port });
} catch (error) {
  app.log.error(error);
  await runtime.stop().catch(() => undefined);
  await pool.end().catch(() => undefined);
  process.exit(1);
}
