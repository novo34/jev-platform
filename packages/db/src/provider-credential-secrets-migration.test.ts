import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createDatabasePool, DEFAULT_MIGRATIONS_DIR } from "./index.js";

const pool = createDatabasePool();
const MIGRATION = "0041_provider_credential_secrets.sql";

afterAll(async () => {
  await pool.end();
});

describe("migration 0041 (encrypted material apart from metadata)", () => {
  it("moves stored credentials intact and blocks writing material back into metadata", async () => {
    const schema = "jev_mig41_" + randomUUID().replaceAll("-", "");
    const owner = await pool.connect();
    try {
      await owner.query(`CREATE SCHEMA "${schema}"`);
      await owner.query(`SET search_path TO "${schema}", public`);
      const files = (await readdir(DEFAULT_MIGRATIONS_DIR)).filter(f => /^\d+_.+\.sql$/.test(f)).sort();
      const index = files.indexOf(MIGRATION);
      expect(index).toBeGreaterThan(0);
      for (const file of files.slice(0, index)) {
        let sql = await readFile(path.join(DEFAULT_MIGRATIONS_DIR, file), "utf8");
        if (file.startsWith("0001_")) sql = sql.replace("CREATE EXTENSION IF NOT EXISTS pgcrypto;", "");
        await owner.query(sql);
      }
      const org = randomUUID();
      await owner.query("INSERT INTO organizations (id, name) VALUES ($1, 'O')", [org]);
      await owner.query(
        `INSERT INTO provider_credentials (organization_id, provider, ciphertext, iv, auth_tag, last_four)
         VALUES ($1, 'openai', 'sealed-text', 'sealed-iv', 'sealed-tag', 'ABCD')`, [org]);

      await owner.query(await readFile(path.join(DEFAULT_MIGRATIONS_DIR, MIGRATION), "utf8"));

      expect((await owner.query(
        "SELECT ciphertext, iv, auth_tag, key_id FROM provider_credential_secrets WHERE organization_id = $1", [org]
      )).rows).toEqual([{ ciphertext: "sealed-text", iv: "sealed-iv", auth_tag: "sealed-tag", key_id: null }]);
      expect((await owner.query(
        "SELECT ciphertext, iv, auth_tag, last_four FROM provider_credentials WHERE organization_id = $1", [org]
      )).rows).toEqual([{ ciphertext: null, iv: null, auth_tag: null, last_four: "ABCD" }]);
      // Code older than 0041 fails closed.
      await expect(owner.query(
        "UPDATE provider_credentials SET ciphertext = 'x' WHERE organization_id = $1", [org]
      )).rejects.toMatchObject({ code: "23514" });

      await owner.query("DELETE FROM provider_credentials WHERE organization_id = $1", [org]);
      expect((await owner.query("SELECT 1 FROM provider_credential_secrets")).rows).toHaveLength(0);
    } finally {
      await owner.query("RESET search_path");
      await owner.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      owner.release();
    }
  });
});
