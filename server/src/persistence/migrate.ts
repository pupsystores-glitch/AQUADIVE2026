// Plain-SQL migration runner (P8-7; docs/09 §6: "SQL migrations as plain files"). PLAY MONEY ONLY.
//
// - Files `NNNN_name.sql` in one directory (the caller names it: the source tree and the compiled
//   build sit at different depths), applied in order, all inside ONE transaction under a
//   transaction-scoped advisory lock: concurrent runners serialize, and a failure applies nothing.
// - Each applied file is recorded in `schema_migrations` with the SHA-256 of its text with line
//   endings normalized to LF (a Windows CRLF checkout and a Linux checkout hash the same). An
//   applied migration whose text changed afterwards is refused (`migration-changed`), never
//   re-run; a recorded migration that no longer exists is refused too (`migration-missing`).
// - A lost connection never crashes the caller and is never retried here. The error names the step
//   and the SQLSTATE only (no driver text, no connection data), and the connection is discarded:
//     migration-unavailable      no connection was made; nothing was applied;
//     migration-connection-lost  lost before COMMIT was sent; nothing was applied;
//     migration-commit-unknown   COMMIT was sent and its outcome is UNKNOWN: all or nothing was
//                                applied. An explicit new run finds out: it waits for the lock the
//                                old transaction holds until it ends, then reads the records.
// - A connection that stays open but silent is bounded here, by the client: a statement (a whole
//   migration file is one), COMMIT or ROLLBACK that is not answered within `queryTimeoutMs` counts
//   as a lost connection, with the codes above. The server's own limits do not cover this: they
//   stop its work, not our wait for an answer that never arrives. The timeout cancels NOTHING on
//   the server: an abandoned statement may run on, and its transaction keep the lock, until the
//   session ends. It cannot commit unless COMMIT was sent. A new run started meanwhile waits for
//   the lock and, at the lock timeout, fails with 55P03 and changes nothing.
// - A statement the server refused (SQLSTATE, e.g. 55P03 for a lock timeout) is rolled back and
//   its own error thrown.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Pool, QueryResult } from "pg";
import { PersistenceError, sqlState } from "./db";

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

/**
 * How long one answer of the server is awaited (provisional). Deliberately far above the server's
 * statement timeout (5 s), which PostgreSQL applies to each statement of a file, not to the file.
 */
export const MIGRATION_QUERY_TIMEOUT_MS = 120_000;

export interface MigrateOptions {
  /** Client-side wait for each answer in ms (default MIGRATION_QUERY_TIMEOUT_MS). */
  readonly queryTimeoutMs?: number;
}

/** No answer in time. What the server did, or still does, is not known from this. */
class NoAnswer extends Error {}

/** SQLSTATEs with which the server ends the session (shutdown, crash, session timeouts). */
const SESSION_ENDED = /^(08...|57P0[1-5]|25P0[34])$/;
/** The answers to COMMIT that prove a rollback: constraints, our own checks, serialization. */
const COMMIT_REFUSED = /^(23...|AQ...|40001|40P01)$/;

const isFatal = (error: unknown): boolean => {
  const severity = (error as { severity?: unknown } | null)?.severity;
  return severity === "FATAL" || severity === "PANIC";
};
/** Whether a failed statement was answered by a server that keeps the session open. */
const isRefusal = (error: unknown): boolean => {
  const code = sqlState(error);
  return code !== null && !SESSION_ENDED.test(code) && !isFatal(error);
};
const reason = (error: unknown): string =>
  error instanceof NoAnswer ? error.message : (sqlState(error) ?? "no SQLSTATE");

/** Applies every pending migration of `dir` (see the file comment). */
export async function migrate(
  pool: Pool,
  dir: string,
  options: MigrateOptions = {},
): Promise<MigrateResult> {
  const limit = options.queryTimeoutMs ?? MIGRATION_QUERY_TIMEOUT_MS;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 600_000) {
    throw new RangeError("queryTimeoutMs");
  }
  const files = readMigrations(dir);
  const client = await pool.connect().catch((error: unknown) => {
    throw new PersistenceError(
      "migration-unavailable",
      `no database connection for the migrations (${reason(error)}); nothing was applied`,
    );
  });
  // node-postgres emits `error` on a checked-out client whose connection drops; without a listener
  // that would end the process.
  let dropped = false;
  const onError = () => {
    dropped = true;
  };
  client.on("error", onError);
  let discard = false;
  const lost = (step: string, why: string) => {
    discard = true;
    return new PersistenceError(
      "migration-connection-lost",
      `connection lost at ${step} (${why}); nothing was applied`,
    );
  };
  /** client.query(), awaited for at most `limit` ms. After a NoAnswer the connection is unusable. */
  const ask = async (sql: string, values?: unknown[]): Promise<QueryResult> => {
    const answer = client.query(sql, values);
    let timer: NodeJS.Timeout | undefined;
    const silence = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new NoAnswer(`no answer within ${limit} ms; the server may still be busy`)),
        limit,
      );
    });
    try {
      // The race also handles the later rejection of an abandoned query.
      return await Promise.race([answer, silence]);
    } finally {
      clearTimeout(timer);
    }
  };
  const run = async (step: string, sql: string, values?: unknown[]): Promise<QueryResult> => {
    try {
      return await ask(sql, values);
    } catch (error) {
      throw isRefusal(error) ? error : lost(step, reason(error));
    }
  };
  try {
    await run("BEGIN", "BEGIN");
    await run("the migration lock", "SELECT pg_advisory_xact_lock($1)", [LOCK_KEY.toString()]);
    await run(
      "schema_migrations",
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         version    text        PRIMARY KEY,
         sha256     text        NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
         applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    const records = await run("schema_migrations", "SELECT version, sha256 FROM schema_migrations");
    const done = new Map<string, string>(
      records.rows.map((r) => [r.version as string, r.sha256 as string]),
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
      await run(f.version, f.sql);
      await run(
        `the record of ${f.version}`,
        "INSERT INTO schema_migrations (version, sha256) VALUES ($1, $2)",
        [f.version, f.sha256],
      );
      applied.push(f.version);
    }
    // Known to be gone before COMMIT is sent: certainly rolled back, not "unknown".
    if (dropped) throw lost("COMMIT (not sent)", "no SQLSTATE");
    let reply: QueryResult;
    try {
      reply = await ask("COMMIT");
    } catch (error) {
      if (isRefusal(error) && COMMIT_REFUSED.test(sqlState(error)!)) throw error;
      discard = true;
      throw new PersistenceError(
        "migration-commit-unknown",
        `the outcome of the migration COMMIT is UNKNOWN (${reason(error)}): either every ` +
          "pending migration was applied or none; not retried. Run again to verify the records",
      );
    }
    if (reply.command === "ROLLBACK") {
      // PostgreSQL answers the COMMIT of an aborted transaction with ROLLBACK.
      throw new PersistenceError(
        "migration-rolled-back",
        "the server rolled the migrations back at COMMIT; nothing was applied",
      );
    }
    return Object.freeze({
      applied: Object.freeze(applied),
      current: Object.freeze(files.map((f) => f.version)),
    });
  } catch (error) {
    // A discarded connection needs no ROLLBACK: the server rolls back when the session ends.
    if (!discard) {
      await ask("ROLLBACK").catch(() => {
        discard = true;
      });
    }
    throw error;
  } finally {
    client.off("error", onError);
    const unusable = discard || dropped;
    client.release(unusable);
    // The driver may close politely and wait for a silent server to do the same: close now.
    if (unusable) client.connection?.stream.destroy();
  }
}
