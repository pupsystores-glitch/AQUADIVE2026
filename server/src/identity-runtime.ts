// P8-8 runtime identity wiring: the PostgreSQL-backed IdentityService for the executable
// (`main.ts`). PLAY MONEY ONLY; LOCAL DEVELOPMENT ONLY; off unless AQUADIVE_IDENTITY_ENABLED=true
// (config.ts `parseIdentityConfig`).
//
// Startup fails closed: the process does not listen unless every check passes.
//   credentials   the environment holds no credential of the ledger verifier or of the recovery tool
//                 (P8-9 B-1; `recordCredentials`). Checked first, before the URL is even parsed;
//   database-url  the URL must pass persistence/db.ts (postgres://, loopback host, no host
//                 override, not NODE_ENV=production);
//   database      the database answers (bounded by the pool's 5 s connect and statement timeouts);
// then, on the database, in this order (P8-9 identity runtime adoption, owner decisions O-1 … O-5):
//   role (R1)     the connection IS aquadive_identity (session_user and current_user), unelevated,
//                 NOINHERIT, without any role membership, owning nothing, and without CREATE or
//                 TEMPORARY (persistence/roles.ts `verifyIdentityRole`). Checked before
//                 schema_migrations is read. There is no fallback: aquadive_app, the reader, the
//                 auditor, the migrator and a superuser are all refused (unexpected-role);
//   migrations    schema_migrations holds exactly the server's migration files, by version AND
//                 checksum (the P8-7 readiness rule): never migrated, behind, ahead or changed is
//                 refused. Migrations are never applied here: the runtime role cannot, and the
//                 migrator role stays an operator step;
//   role (R2)     the role's privileges are exactly migration 0009's identity grants: tables,
//                 columns, EXECUTE on the three identity guards; no other relation, function,
//                 grant option or PUBLIC grant (`verifyIdentityPrivileges`);
//   role (R3)     the database's advisory-lock functions are hardened: neither PUBLIC nor the role
//                 can execute any of them (`verifyAdvisoryPrivileges`; P8-9 O-9, D-O9-4);
//   role (R4)     this database is AQUADIVE's own and the role can connect to no unmanaged database
//                 of the cluster (`verifyDatabaseIsolation`; P8-9 O-9, D-O9-3).
// A role failure carries a fixed detail: unexpected-role, elevated, inherits, membership, owner,
// create, grants, functions, advisory-inventory, advisory-excess, database-inventory,
// designated-database or foreign-database. `assertLeastPrivilege` stays the Authority's check and
// is not used here.
//   privileges    last (P8-9 O-6): the whole database matches the exact policy of all six roles
//                 (persistence/privilege-policy.ts). Confirmed drift is refused with its reason.
//
// The privilege monitor (persistence/privilege-monitor.ts) then repeats that check while the process
// runs, on this pool. Without current evidence the runtime issues and accepts nothing: guests,
// sessions and tickets are refused (HTTP 503) and readiness is `not-ready`, until a check passes
// again. Logout stays available, except after drift that means `stop`. Confirmed drift is final:
// main.ts shuts the process down.
// The identity rules themselves (sessions, tickets, limits, logout, sweep) are IdentityService
// and PgIdentityStore unchanged.
//
// The runtime owns its pool: `close()` stops the revocation sweep, then ends the pool.
// `buildAppWithIdentity` (main.ts) hands the service to `buildApp` and calls `close()` from the
// app's onClose hook, after every socket and request has finished.
// Failures carry a fixed stage and a value-free detail (a SQLSTATE, a Node error code or an error
// name), never a driver message, the URL, a user name or a password.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildApp, type AppOptions, type ServerApp } from "./app";
import type { IdentityRuntimeConfig, ServerConfig } from "./config";
import { IdentityService } from "./identity/service";
import type { IdentityStore } from "./identity/store";
import { createPool, PersistenceError, sqlState } from "./persistence/db";
import { PgIdentityStore } from "./persistence/identity-store";
import { readMigrations, type MigrationFile } from "./persistence/migrate";
import { PrivilegeMonitor, type PrivilegeEvent } from "./persistence/privilege-monitor";
import {
  AdvisoryPrivilegeError,
  DatabaseIsolationError,
  forbiddenCredentials,
  IdentityRoleError,
  verifyAdvisoryPrivileges,
  verifyDatabaseIsolation,
  verifyIdentityPrivileges,
  verifyIdentityRole,
  type CatalogQueryable,
} from "./persistence/roles";

type Pool = ReturnType<typeof createPool>;

export type IdentityStartupStage =
  | "credentials"
  | "migrations-directory"
  | "database-url"
  | "database"
  | "migrations"
  | "role"
  | "privileges";

export class IdentityStartupError extends Error {
  constructor(
    readonly stage: IdentityStartupStage,
    readonly detail: string,
  ) {
    super(`identity startup failed: ${stage} (${detail})`);
    this.name = "IdentityStartupError";
  }
}

export interface IdentityRuntime {
  readonly service: IdentityService;
  /** P8-9 O-6: the running privilege monitor (always present from `startIdentityRuntime`). */
  readonly privileges?: PrivilegeMonitor;
  /** Stops the privilege checks and the revocation sweep, then ends the pool. Idempotent. */
  close(): Promise<void>;
}

/** Pool settings of the identity runtime (persistence/db.ts supplies the timeouts). */
export const IDENTITY_POOL = Object.freeze({ max: 4, applicationName: "aquadive-identity" });

const SERVER_PACKAGE = "aquadive-server";

/**
 * The server package's `migrations/` directory, found upwards from `from`: the source tree
 * (`server/src`, tsx) and the compiled build (`server/dist/server/src`) sit at different depths.
 */
export function serverMigrationsDir(from: string = __dirname): string {
  for (let dir = from, up = 0; up < 6; up += 1, dir = dirname(dir)) {
    const pkg = join(dir, "package.json");
    if (existsSync(pkg) && existsSync(join(dir, "migrations"))) {
      try {
        if ((JSON.parse(readFileSync(pkg, "utf8")) as { name?: unknown }).name === SERVER_PACKAGE) {
          return join(dir, "migrations");
        }
      } catch {
        // not the server package
      }
    }
  }
  throw new IdentityStartupError("migrations-directory", "not-found");
}

/** A value-free description of a failure: SQLSTATE, Node error code, or the error's name. */
export function failureDetail(error: unknown): string {
  const state = sqlState(error);
  if (state !== null) return state;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^E[A-Z0-9_]{1,40}$/.test(code)) return code;
  return error instanceof Error ? error.name : typeof error;
}

export type MigrationState = "current" | "behind" | "ahead" | "changed";

/** Applied migrations against the expected files (persistence/readiness.ts rule). */
export function migrationState(
  expected: readonly Pick<MigrationFile, "version" | "sha256">[],
  applied: readonly { readonly version: string; readonly sha256: string }[],
): MigrationState {
  const want = new Map(expected.map((m) => [m.version, m.sha256]));
  for (const a of applied) {
    const sha = want.get(a.version);
    if (sha === undefined) return "ahead";
    if (sha !== a.sha256) return "changed";
  }
  return applied.length === expected.length ? "current" : "behind";
}

/** A role check: its refusal is stage `role`; any other failure is a database failure. */
async function roleCheck(check: Promise<void>): Promise<void> {
  try {
    await check;
  } catch (error) {
    if (
      error instanceof IdentityRoleError ||
      error instanceof AdvisoryPrivilegeError ||
      error instanceof DatabaseIsolationError
    ) {
      throw new IdentityStartupError("role", error.detail);
    }
    throw new IdentityStartupError("database", failureDetail(error));
  }
}

/** The startup checks R1 → migrations → R2 → R3 → R4 (see the file comment); throws IdentityStartupError. */
export async function verifyIdentityDatabase(
  pool: Pick<Pool, "query">,
  expected: readonly Pick<MigrationFile, "version" | "sha256">[],
): Promise<void> {
  const db: CatalogQueryable = pool;
  await roleCheck(verifyIdentityRole(db));
  let applied: { version: string; sha256: string }[];
  try {
    const r = await pool.query("SELECT version, sha256 FROM schema_migrations ORDER BY version");
    applied = r.rows as { version: string; sha256: string }[];
  } catch (error) {
    // 42P01 undefined_table: the database was never migrated.
    if (sqlState(error) === "42P01") throw new IdentityStartupError("migrations", "missing");
    throw new IdentityStartupError("database", failureDetail(error));
  }
  const state = migrationState(expected, applied);
  if (state !== "current") throw new IdentityStartupError("migrations", state);
  await roleCheck(verifyIdentityPrivileges(db));
  await roleCheck(verifyAdvisoryPrivileges(db, "identity"));
  await roleCheck(verifyDatabaseIsolation(db));
}

/** An identity operation refused for want of privilege evidence (answered 503, error-handlers.ts). */
export class IdentityUnavailableError extends Error {
  readonly statusCode = 503;
  constructor() {
    super("identity unavailable");
    this.name = "IdentityUnavailableError";
  }
}

/**
 * `store` behind the privilege evidence (P8-9 O-6), checked synchronously before each statement.
 * Revocation only ever withdraws access, so it is refused only when the database itself can no longer
 * be trusted. The sweep (`liveSessions`) can only end connections and stays available.
 */
export function guardedStore(
  store: IdentityStore,
  monitor: Pick<PrivilegeMonitor, "fresh" | "stats">,
): IdentityStore {
  const need = (allowed: boolean) => {
    if (!allowed) throw new IdentityUnavailableError();
  };
  const revocable = () => monitor.stats().response !== "stop";
  return Object.freeze<IdentityStore>({
    createGuest: async (guest) => (need(monitor.fresh()), store.createGuest(guest)),
    authenticate: async (...a) => (need(monitor.fresh()), store.authenticate(...a)),
    issueTicket: async (...a) => (need(monitor.fresh()), store.issueTicket(...a)),
    redeemTicket: async (...a) => (need(monitor.fresh()), store.redeemTicket(...a)),
    revoke: async (...a) => (need(revocable()), store.revoke(...a)),
    revokeByToken: async (...a) => (need(revocable()), store.revokeByToken(...a)),
    liveSessions: (...a) => store.liveSessions(...a),
  });
}

/**
 * The IdentityService over `pool` (PgIdentityStore, default options); the runtime owns `pool` and
 * `monitor`.
 */
export function identityRuntime(pool: Pool, monitor?: PrivilegeMonitor): IdentityRuntime {
  const store = new PgIdentityStore(pool);
  const service = new IdentityService(monitor === undefined ? store : guardedStore(store, monitor));
  let closing: Promise<void> | undefined;
  return Object.freeze({
    service,
    ...(monitor === undefined ? {} : { privileges: monitor }),
    close: () =>
      (closing ??= (async () => {
        monitor?.stop();
        service.stop(); // no sweep may query the pool once it ends
        await pool.end();
      })()),
  });
}

/**
 * The names (never the values) of the verifier's and the recovery tool's credentials in `env`, in any
 * case: Windows reads a variable by any spelling, and config.ts refuses only the exact one. Neither
 * the identity runtime nor the server may hold them (P8-9 B-1, README §39.10).
 */
export function recordCredentials(env: Readonly<Record<string, string | undefined>>): string[] {
  return forbiddenCredentials(env, "authority").filter((name) =>
    /^AQUADIVE_(VERIFIER|RECOVERY)_/.test(name),
  );
}

/** Opens and checks the identity database (fails closed, see the file comment). */
export async function startIdentityRuntime(
  config: IdentityRuntimeConfig,
  migrationsDir: string = serverMigrationsDir(),
): Promise<IdentityRuntime> {
  const foreign = recordCredentials(process.env);
  if (foreign.length > 0) throw new IdentityStartupError("credentials", foreign.join(" "));
  let expected: MigrationFile[];
  try {
    expected = readMigrations(migrationsDir);
  } catch {
    throw new IdentityStartupError("migrations-directory", "unreadable");
  }
  if (expected.length === 0) throw new IdentityStartupError("migrations-directory", "empty");
  let pool: Pool;
  try {
    pool = createPool(config.databaseUrl, IDENTITY_POOL);
  } catch (error) {
    throw new IdentityStartupError(
      "database-url",
      error instanceof PersistenceError ? error.code : "invalid",
    );
  }
  const monitor = new PrivilegeMonitor(pool, { role: "identity", migrations: expected });
  try {
    await verifyIdentityDatabase(pool, expected);
    const outcome = await monitor.start();
    if (outcome.status === "drift") {
      throw new IdentityStartupError("privileges", outcome.drift.findings[0]!.reason);
    }
    if (outcome.status !== "pass") throw new IdentityStartupError("database", outcome.detail);
  } catch (error) {
    monitor.stop();
    await pool.end().catch(() => undefined);
    throw error instanceof IdentityStartupError
      ? error
      : new IdentityStartupError("database", failureDetail(error));
  }
  return identityRuntime(pool, monitor);
}

/** One log line per monitor event: fixed words, role categories and counters only. */
function logPrivilegeEvent(log: ServerApp["app"]["log"], event: PrivilegeEvent): void {
  switch (event.type) {
    case "unavailable":
      return log.warn({ detail: event.detail }, "privilege check unavailable");
    case "suspect":
      return log.warn({ findings: event.findings }, "privilege drift suspected");
    case "drift":
      return log.error(
        { response: event.drift.response, findings: event.drift.findings },
        "privilege drift confirmed",
      );
    case "stale":
      return log.error("privilege evidence expired: identity refused");
    case "recovered":
    case "cleared":
      return log.info(`privilege check ${event.type}`);
  }
}

/**
 * main.ts: the app, with the runtime's IdentityService when there is one. The app then owns the
 * runtime: its onClose hook calls `close()`; if the app cannot be built, the runtime is closed
 * here. Without a runtime this is exactly `buildApp(config, options)`.
 */
export async function buildAppWithIdentity(
  config: ServerConfig,
  identity: IdentityRuntime | undefined,
  options: Omit<AppOptions, "identity"> = {},
): Promise<ServerApp> {
  if (identity === undefined) return buildApp(config, options);
  let built: ServerApp;
  try {
    built = await buildApp(config, { ...options, identity: identity.service });
  } catch (error) {
    await identity.close().catch(() => undefined);
    throw error;
  }
  built.app.addHook("onClose", async () => identity.close());
  const { privileges } = identity;
  if (privileges !== undefined) {
    built.readiness.setGate(() => (privileges.fresh() ? "ready" : "not-ready"));
    privileges.subscribe((event) => logPrivilegeEvent(built.app.log, event));
  }
  built.app.log.info({ identity: "guest" }, "identity enabled (development only)");
  return built;
}
