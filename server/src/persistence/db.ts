// PostgreSQL connection pools for the P8-7 persistence layer. PLAY MONEY ONLY; LOCAL DEVELOPMENT
// ONLY (owner directive OD-18.8: development networking stays local).
//
// - The database URL must name a loopback host (127.0.0.1, ::1 or localhost); anything else is
//   refused, as is NODE_ENV=production (managed PostgreSQL and secrets are OD-4, not decided).
// - Every connection gets server-side limits, so a stalled or paused process cannot hold the lease
//   row or a fenced transaction indefinitely: `idle_in_transaction_session_timeout` makes the
//   server abort a transaction whose client stopped talking (a paused authority's open fenced
//   transaction is rolled back and its lock released, so a standby can take over); statement and
//   lock timeouts bound every query.
// - Pools swallow idle-client errors (a dropped connection must not crash the process); the next
//   query reports the failure to its caller, which fails closed.

import { Pool, type PoolConfig } from "pg";

export class PersistenceError extends Error {
  constructor(
    readonly code: string,
    message: string = code,
  ) {
    super(message);
    this.name = "PersistenceError";
  }
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

export interface PoolLimits {
  /** Maximum connections (default 4). */
  readonly max?: number;
  /** Server-side statement timeout in ms (default 5,000). */
  readonly statementTimeoutMs?: number;
  /** Server-side lock wait timeout in ms (default 2,000). */
  readonly lockTimeoutMs?: number;
  /** Server-side abort of an idle open transaction in ms (default 2,000). */
  readonly idleInTransactionMs?: number;
  /** `application_name` (letters, digits, `._:-`). */
  readonly applicationName?: string;
}

const ms = (v: number | undefined, fallback: number, what: string): number => {
  const n = v ?? fallback;
  if (!Number.isSafeInteger(n) || n < 1 || n > 600_000) throw new RangeError(what);
  return n;
};

/** Parses and checks a loopback-only database URL (throws PersistenceError otherwise). */
export function checkDatabaseUrl(url: string): URL {
  if (process.env.NODE_ENV === "production") {
    throw new PersistenceError("development-only", "persistence refused: NODE_ENV=production");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new PersistenceError("invalid-url", "invalid database URL");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new PersistenceError("invalid-url", "database URL must be postgres://");
  }
  if (!LOOPBACK.has(parsed.hostname)) {
    throw new PersistenceError("non-loopback", "database host must be loopback (local only)");
  }
  if (parsed.searchParams.has("host")) {
    throw new PersistenceError("non-loopback", "database URL may not override the host");
  }
  return parsed;
}

/** A pool on a loopback database with the limits above. */
export function createPool(url: string, limits: PoolLimits = {}): Pool {
  checkDatabaseUrl(url);
  const app = limits.applicationName ?? "aquadive";
  if (!/^[A-Za-z0-9._:-]{1,63}$/.test(app)) throw new RangeError("applicationName");
  const config: PoolConfig = {
    connectionString: url,
    max: limits.max ?? 4,
    application_name: app,
    statement_timeout: ms(limits.statementTimeoutMs, 5_000, "statementTimeoutMs"),
    lock_timeout: ms(limits.lockTimeoutMs, 2_000, "lockTimeoutMs"),
    idle_in_transaction_session_timeout: ms(
      limits.idleInTransactionMs,
      2_000,
      "idleInTransactionMs",
    ),
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 10_000,
  };
  const pool = new Pool(config);
  pool.on("error", () => {
    // An idle client lost its connection; the pool discards it. Callers see failures on use.
  });
  return pool;
}

/** The SQLSTATE of a driver error, or null. */
export function sqlState(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : null;
}
