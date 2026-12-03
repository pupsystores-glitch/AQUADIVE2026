// Plain-SQL migration runner (P8-7; docs/09 §6: "SQL migrations as plain files"). PLAY MONEY ONLY.
//
// - Files `NNNN_name.sql` in one directory (the caller names it: the source tree and the compiled
//   build sit at different depths), applied in order, all inside ONE transaction under a
//   transaction-scoped advisory lock: concurrent runners serialize, and a failure applies nothing.
// - Each applied file is recorded in `schema_migrations` with the SHA-256 of its text with line
//   endings normalized to LF (a Windows CRLF checkout and a Linux checkout hash the same). An
//   applied migration whose text changed afterwards is refused (`migration-changed`), never
//   re-run; a recorded migration that no longer exists is refused too (`migration-missing`).

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Pool } from "pg";
import { PersistenceError } from "./db";

const FILE = /^(\d{4})_[a-z0-9_]+\.sql$/;
/** Advisory lock key: the first 8 bytes of SHA-256("aquadive|migrations") as a signed bigint. */
const LOCK_KEY = createHash("sha256").update("aquadive|migrations").digest().readBigInt64BE(0);

export interface MigrationFile {
  readonly version: string;
  readonly sha256: string;
  readonly sql: string;
}

/** The migration files of `dir`, in order, with their normalized checksums. */
export function readMigrations(dir: string): MigrationFile[] {
  const names = readdirSync(dir).filter((n) => n.endsWith(".sql"));
  for (const n of names) {
    if (!FILE.test(n)) throw new PersistenceError("migration-name", `bad migration name: ${n}`);
  }
  names.sort();
  const seen = new Set<string>();
  return names.map((name) => {
    const number = FILE.exec(name)![1]!;
    if (seen.has(number))
      throw new PersistenceError("migration-name", `duplicate number ${number}`);
    seen.add(number);
    const sql = readFileSync(join(dir, name), "utf8").replace(/\r\n/g, "\n");
    const sha256 = createHash("sha256").update(sql, "utf8").digest("hex");
    return Object.freeze({ version: name.slice(0, -4), sha256, sql });
  });
}

export interface MigrateResult {
  readonly applied: readonly string[];
  readonly current: readonly string[];
}

/** Applies every pending migration of `dir` (see the file comment). */
export async function migrate(pool: Pool, dir: string): Promise<MigrateResult> {
  const files = readMigrations(dir);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY.toString()]);
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         version    text        PRIMARY KEY,
         sha256     text        NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
         applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    const done = new Map<string, string>(
      (await client.query("SELECT version, sha256 FROM schema_migrations")).rows.map((r) => [
        r.version as string,
        r.sha256 as string,
      ]),
    );
    const known = new Set(files.map((f) => f.version));
    for (const version of done.keys()) {
      if (!known.has(version)) {
        throw new PersistenceError("migration-missing", `applied migration missing: ${version}`);
      }
    }
    const applied: string[] = [];
    for (const f of files) {
      const recorded = done.get(f.version);
      if (recorded !== undefined) {
        if (recorded !== f.sha256) {
          throw new PersistenceError(
            "migration-changed",
            `applied migration changed: ${f.version}`,
          );
        }
        continue;
      }
      await client.query(f.sql);
      await client.query("INSERT INTO schema_migrations (version, sha256) VALUES ($1, $2)", [
        f.version,
        f.sha256,
      ]);
      applied.push(f.version);
    }
    await client.query("COMMIT");
    return Object.freeze({
      applied: Object.freeze(applied),
      current: Object.freeze(files.map((f) => f.version)),
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
