import { checkDatabase } from "@jev/db";
import { buildSignerServer, createSignerPool, loadSignerConfig } from "./signer.js";

// Entry point of the independent signer: its own process, never started by the API or the workers.
const config = await loadSignerConfig(process.env);
const pool = createSignerPool();
const app = buildSignerServer(pool, config);
app.addHook("onClose", async () => { await pool.end(); });

try {
  await checkDatabase(pool);
  // Loopback unless the operator puts it on an internal network; never publish this port.
  await app.listen({ host: process.env.JEV_SIGNER_HOST ?? "127.0.0.1", port: Number(process.env.JEV_SIGNER_PORT ?? 3003) });
} catch (error) {
  app.log.error(error);
  await pool.end().catch(() => undefined);
  process.exit(1);
}
