// TEST ONLY (P8-7): a real PostgreSQL for integration tests.
//
// Set AQUADIVE_PG_TEST_URL to a LOOPBACK superuser URL (e.g. postgres://aquadive:…@127.0.0.1:55432/postgres).
// Without it the PostgreSQL suites are skipped (reported as skipped, never as passed). Each call of
// `freshDatabase()` creates its own database, applies server/migrations AS aquadive_migrator (the
// least-privilege roles of migrations 0003, 0009, 0011 and 0013, bootstrapped once per cluster by the
// superuser of the test URL, as P8-9 D-6 requires), and drops it in `drop()`.
//
// Role passwords for the test cluster are derived from the administrator password with HMAC, so
// parallel test workers converge on the same values; they are never printed.
import { createHmac, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Client, type Pool } from "pg";
import { describe } from "vitest";
import { createPool, type PoolLimits } from "../../src/persistence/db";
import { migrate } from "../../src/persistence/migrate";
import {
  bootstrapRoles,
  createPreparedDatabase,
  prepareSchema,
  ROLES,
  type RoleKey,
} from "../../src/persistence/roles";

export const PG_URL = process.env.AQUADIVE_PG_TEST_URL ?? "";
export const MIGRATIONS = fileURLToPath(new URL("../../migrations", import.meta.url));
export const describePg = PG_URL ? describe : describe.skip;
/**
 * D-O9-3 tests that open, isolate or restore the WHOLE cluster: they need a private cluster and must
 * run alone (one file at a time, no parallel suite), so they run only with
 * AQUADIVE_PG_ISOLATION_EXCLUSIVE=1. AQUADIVE_PG_ISOLATION_ALSO names (comma-separated) the databases,
 * beyond the built-in ones, that the private cluster is expected to hold.
 *
 * Every other PostgreSQL suite that starts a runtime needs a cluster that is already isolated:
 * the runtimes refuse to start on any other, in tests as well.
 */
export const describePgExclusive =
  PG_URL && process.env.AQUADIVE_PG_ISOLATION_EXCLUSIVE === "1" ? describe : describe.skip;
export const ALSO_ISOLATE = (process.env.AQUADIVE_PG_ISOLATION_ALSO ?? "")
  .split(",")
  .filter((name) => name !== "");

export interface TestDatabase {
  readonly url: string;
  readonly name: string;
  /** Superuser pool on this database (probes and deliberate tampering only). */
  pool(limits?: PoolLimits): Pool;
  /** A pool as one of the least-privilege roles. */
  rolePool(role: RoleKey, limits?: PoolLimits): Pool;
  /** The URL of this database as one of the least-privilege roles. */
  roleUrl(role: RoleKey): string;
  drop(): Promise<void>;
}

export function withDatabase(url: string, name: string): string {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

export function rolePassword(role: RoleKey): string {
  const admin = decodeURIComponent(new URL(PG_URL).password);
  return createHmac("sha256", `aquadive-test-roles|${admin}`)
    .update(ROLES[role])
    .digest("base64url");
}

export function roleUrl(url: string, role: RoleKey): string {
  const u = new URL(url);
  u.username = ROLES[role];
  u.password = encodeURIComponent(rolePassword(role));
  return u.toString();
}

let rolesReady: Promise<void> | null = null;
/** Creates / updates the eight roles once per worker (serialized cluster-wide by roles.ts). */
export function ensureRoles(): Promise<void> {
  rolesReady ??= (async () => {
    const admin = new Client({ connectionString: PG_URL });
    await admin.connect();
    try {
      // Parallel test workers share the cluster's roles: a higher connection limit than the
      // runtime default (roles.ts CONNECTION_LIMIT), test only.
      await bootstrapRoles(
        admin,
        {
          migrator: rolePassword("migrator"),
          app: rolePassword("app"),
          appB: rolePassword("appB"),
          reader: rolePassword("reader"),
          identity: rolePassword("identity"),
          auditor: rolePassword("auditor"),
          verifier: rolePassword("verifier"),
          recovery: rolePassword("recovery"),
        },
        {
          migrator: 32,
          app: 180,
          appB: 64,
          reader: 32,
          identity: 64,
          auditor: 32,
          verifier: 32, // 1 in operation: 0013's rules rely on it
          recovery: 8,
        },
      );
    } finally {
      await admin.end();
    }
  })();
  return rolesReady;
}

export async function freshDatabase(options: { migrate?: boolean } = {}): Promise<TestDatabase> {
  await ensureRoles();
  const name = `aqd_t_${randomBytes(6).toString("hex")}`;
  const admin = new Client({ connectionString: PG_URL });
  await admin.connect();
  try {
    await createPreparedDatabase(admin, name); // never open to PUBLIC, not even briefly
  } finally {
    await admin.end();
  }
  const url = withDatabase(PG_URL, name);
  const inDb = new Client({ connectionString: url });
  await inDb.connect();
  try {
    await prepareSchema(inDb);
  } finally {
    await inDb.end();
  }
  const pools: Pool[] = [];
  const db: TestDatabase = {
    url,
    name,
    pool(limits) {
      const p = createPool(url, limits);
      pools.push(p);
      return p;
    },
    rolePool(role, limits) {
      const p = createPool(roleUrl(url, role), limits);
      pools.push(p);
      return p;
    },
    roleUrl: (role) => roleUrl(url, role),
    async drop() {
      await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
      const a = new Client({ connectionString: PG_URL });
      await a.connect();
      try {
        await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await a.end();
      }
    },
  };
  if (options.migrate !== false) {
    const p = createPool(roleUrl(url, "migrator"), { max: 1 });
    try {
      await migrate(p, MIGRATIONS);
    } finally {
      await p.end();
    }
  }
  return db;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
