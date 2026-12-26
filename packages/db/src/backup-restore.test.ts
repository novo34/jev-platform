import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, DEFAULT_MIGRATIONS_DIR, migrate } from "./index.js";

// PLT-034. The real script with the real pg_dump/pg_restore/psql (on PATH), between two disposable databases.
const script = fileURLToPath(new URL("../../../deploy/staging/db-backup.sh", import.meta.url)).replaceAll("\\", "/");
const id = randomBytes(5).toString("hex");
const role = `jev_rt_backup_${id}`;
const [source, target, other] = [`jev_backup_src_${id}`, `jev_backup_dst_${id}`, `jev_backup_bad_${id}`];
const admin = createDatabasePool();
const base = new URL(process.env.DATABASE_URL!);
const password = decodeURIComponent(base.password);
base.password = "";
const urlOf = (database: string, secret = "") => {
  const url = new URL(base);
  url.pathname = `/${database}`;
  url.password = secret;
  return url.toString();
};
const poolOf = (database: string) => createDatabasePool({ connectionString: urlOf(database, password) });
let dir: string, dump: string;

function run(database: string, args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number; output: string }>((resolve) => {
    execFile("sh", [script, ...args], { env: { ...process.env, JEV_DB_URL: urlOf(database), PGPASSWORD: password,
      // CI: client tools of the server's version, for this test only.
      ...(process.env.JEV_PG_BIN ? { PATH: `${process.env.JEV_PG_BIN}:${process.env.PATH}` } : {}),
      JEV_RUNTIME_ROLE: role, ...env } }, (error, stdout, stderr) =>
      resolve({ code: error ? Number(error.code) || 1 : 0, output: stdout + stderr }));
  });
}
const objects = async (database: string) => {
  const pool = poolOf(database);
  try {
    return (await pool.query("SELECT count(*)::int AS n FROM pg_class WHERE relnamespace='public'::regnamespace")).rows[0].n;
  } finally { await pool.end(); }
};

beforeAll(async () => {
  dir = (await mkdtemp(path.join(tmpdir(), "jev-backup-"))).replaceAll("\\", "/");
  await admin.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`);
  for (const database of [source, target, other]) await admin.query(`CREATE DATABASE "${database}"`);
  const pool = poolOf(source);
  try {
    await migrate(pool);
    const grants = await readFile(path.join(DEFAULT_MIGRATIONS_DIR, "..", "security", "provision-runtime-role.sql"), "utf8");
    await pool.query(grants.replaceAll("jev_runtime", role));
    const org = (await pool.query("INSERT INTO organizations (name) VALUES ('Copia') RETURNING id")).rows[0].id;
    await pool.query(`INSERT INTO audit_events (organization_id, actor_type, action, target_type, target_id, result, evidence)
      VALUES ($1,'SYSTEM','TEST','PROJECT','x','SUCCESS','{}')`, [org]);
  } finally { await pool.end(); }
}, 60_000);

afterAll(async () => {
  for (const database of [source, target, other]) await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  await admin.query(`DROP ROLE IF EXISTS "${role}"`);
  await admin.end();
  if (dir) await rm(dir, { recursive: true, force: true });
}, 60_000);

describe("database backup and restore", () => {
  it("writes a verified dump with its checksum, never prints the password and only prunes its own files", async () => {
    for (const old of ["jev-20200101T000000Z.dump", "jev-20200101T000000Z.dump.sha256", "jev-manual.dump", "notes.txt"]) {
      await writeFile(path.join(dir, old), "x");
    }
    const kept = await run(source, ["backup", dir]);
    expect(kept.code, kept.output).toBe(0);
    expect(await readdir(dir)).toContain("jev-20200101T000000Z.dump");
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const result = await run(source, ["backup", dir, "--keep", "1"]);
    expect(result.code, result.output).toBe(0);
    const files = (await readdir(dir)).sort();
    expect(files).toHaveLength(4);
    expect(files.slice(2)).toEqual(["jev-manual.dump", "notes.txt"]);
    dump = `${dir}/${files[0]}`;
    expect(result.output + kept.output).not.toContain(`:${password}@`);
    expect(result.output).not.toContain("PGPASSWORD=");
  }, 60_000);

  it("refuses a password in the URL and leaves nothing behind when the dump fails", async () => {
    const leaked = await run(source, ["backup", dir], { JEV_DB_URL: urlOf(source, "s3cret-value") });
    expect(leaked.code).toBe(1);
    expect(leaked.output).not.toContain("s3cret-value");
    const before = await readdir(dir);
    const failed = await run(`missing_${id}`, ["backup", dir]);
    expect(failed.code).toBe(1);
    expect(failed.output).toContain("no backup was written");
    expect(await readdir(dir)).toEqual(before);
  }, 60_000);

  it("refuses a corrupt copy and a copy without checksum, restoring nothing", async () => {
    const bad = `${dir}/corrupt.dump`;
    const bytes = await readFile(dump);
    await writeFile(bad, bytes.subarray(0, bytes.length - 100));
    await copyFile(`${dump}.sha256`, `${bad}.sha256`);
    const corrupt = await run(other, ["restore", bad]);
    expect(corrupt.code).toBe(1);
    expect(corrupt.output).toContain("checksum mismatch");
    await rm(`${bad}.sha256`);
    expect((await run(other, ["restore", bad])).output).toContain("sha256 is missing");
    expect(await objects(other)).toBe(0);
  }, 60_000);

  it("restores into a new database with data, triggers and restricted privileges, and never over data", async () => {
    const restored = await run(target, ["restore", dump]);
    expect(restored.code, restored.output).toBe(0);
    expect(restored.output).toContain("restored and verified");
    const owner = poolOf(target);
    const runtimePassword = randomBytes(12).toString("hex");
    await owner.query(`ALTER ROLE "${role}" PASSWORD '${runtimePassword}'`);
    const url = new URL(urlOf(target, runtimePassword));
    url.username = role;
    const runtime = new Pool({ connectionString: url.toString() });
    try {
      expect((await owner.query("SELECT count(*)::int AS n FROM audit_events")).rows[0].n).toBe(1);
      await expect(owner.query("UPDATE audit_events SET action='changed'")).rejects.toThrow(/append-only/);
      await expect(owner.query("TRUNCATE audit_events")).rejects.toThrow(/append-only/);
      await expect(runtime.query("DELETE FROM audit_events")).rejects.toThrow(/permission denied/);
      await expect(runtime.query("UPDATE tasks SET status='APPROVED'")).rejects.toThrow(/permission denied/);
      expect((await runtime.query("SELECT count(*)::int AS n FROM organizations")).rows[0].n).toBe(1);
    } finally {
      await runtime.end();
      await owner.end();
    }
    const again = await run(target, ["restore", dump]);
    expect(again.code).toBe(1);
    expect(again.output).toContain("not empty");
    expect((await run(source, ["restore", dump])).output).toContain("not empty");
  }, 90_000);
});
