// PLT-032: after changing JEV_SECRET_ENCRYPTION_KEY, re-seals stored credentials.
// Procedure in docs/MODEL_GATEWAY.md. Prints a count, never a value.
import { createDatabasePool } from "@jev/db";
import { reencryptCredentials } from "@jev/model-gateway";

const pool = createDatabasePool();
try {
  const count = await reencryptCredentials(
    pool,
    process.env.JEV_SECRET_ENCRYPTION_KEY_PREVIOUS,
    process.env.JEV_SECRET_ENCRYPTION_KEY
  );
  console.log(`re-encrypted ${count} provider credential(s)`);
} finally {
  await pool.end();
}
