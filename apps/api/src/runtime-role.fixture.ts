import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Pool } from "pg";
import { createDatabasePool, DEFAULT_MIGRATIONS_DIR } from "@jev/db";

/** A throwaway role with exactly the grants of jev_runtime, to run the routes as in production. */
export async function runtimePool(owner: Pool): Promise<{ pool: Pool; drop: () => Promise<void> }> {
  const role = `jev_rt_${randomBytes(5).toString("hex")}`, password = randomBytes(24).toString("hex");
  const script = await readFile(path.join(DEFAULT_MIGRATIONS_DIR, "..", "security", "provision-runtime-role.sql"), "utf8");
  await owner.query(script.replace(/\bjev_runtime\b/g, role));
  await owner.query(`ALTER ROLE "${role}" PASSWORD '${password}'`);
  const url = new URL(process.env.DATABASE_URL!);
  url.username = role;
  url.password = password;
  const pool = createDatabasePool({ connectionString: url.toString() });
  return { pool, drop: async () => {
    await pool.end();
    await owner.query(`DROP OWNED BY "${role}"`);
    await owner.query(`DROP ROLE "${role}"`);
  } };
}
