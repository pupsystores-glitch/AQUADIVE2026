// P8-9 O-6 on a REAL PostgreSQL: the exact policy against real catalogs, real drift and the monitor.
// Skipped (not passed) without AQUADIVE_PG_TEST_URL. The Authority harness under drift is in
// authority-e2e.test.ts.
//
// Most drift is made and undone inside ONE transaction: the superuser changes the database, takes the
// runtime's session authorization, runs the check on its own uncommitted view, and rolls back. What
// only a second session can show is committed in a database of its own. Changes to the ROLES concern
// the whole cluster: they run in the exclusive block only (private cluster, one file at a time).
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startIdentityRuntime } from "../../src/identity-runtime";
import { SESSION_COOKIE } from "../../src/identity/cookie";
import { migrate, readMigrations } from "../../src/persistence/migrate";
import { PrivilegeMonitor } from "../../src/persistence/privilege-monitor";
import {
  checkPrivilegePolicy,
  type PolicyRuntime,
  type PrivilegeFinding,
  type PrivilegeReason,
} from "../../src/persistence/privilege-policy";
import { ROLES } from "../../src/persistence/roles";
import {
  describePg,
  describePgExclusive,
  freshDatabase,
  MIGRATIONS,
  sleep,
  type TestDatabase,
} from "../helpers/pg";

const FILES = readMigrations(MIGRATIONS);
const RUNTIMES = ["app", "appB", "identity", "verifier", "recovery"] as const;
type Runtime = PolicyRuntime["role"];

const monitors: PrivilegeMonitor[] = [];
function monitorOf(db: TestDatabase, role: Runtime = "app"): PrivilegeMonitor {
  const m = new PrivilegeMonitor(db.rolePool(role, { max: 1 }), { role, migrations: FILES });
  monitors.push(m);
  return m;
}
afterAll(() => {
  for (const m of monitors) m.stop();
});

/** Makes `ddl` as the superuser, checks as `role` in the same transaction, and rolls back. */
async function contained(admin: Pool, ddl: string, role: Runtime): Promise<PrivilegeFinding[]> {
  const c = await admin.connect();
  const found: PrivilegeFinding[] = [];
  try {
    await c.query("BEGIN");
    if (ddl !== "") await c.query(ddl);
    await c.query(`SET LOCAL SESSION AUTHORIZATION ${ROLES[role]}`);
    await c.query("SET LOCAL search_path = pg_catalog, pg_temp");
    // A revoked privilege may also make the last query fail: the findings are kept.
    const failure = await checkPrivilegePolicy(c, { role, migrations: FILES }, found).then(
      () => null,
      (e: unknown) => e,
    );
    if (failure !== null && found.length === 0) throw failure;
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
  return found;
}

describePg("the exact policy on PostgreSQL", () => {
  let db: TestDatabase;
  let admin: Pool;
  beforeAll(async () => {
    db = await freshDatabase();
    admin = db.pool({ max: 2 });
  }, 60_000);
  afterAll(async () => {
    await db?.drop();
  });

  it.each(RUNTIMES)(
    "a freshly migrated database passes for %s, as its real login",
    async (role) => {
      expect(await contained(admin, "", role)).toEqual([]); // shows what differs, if anything does
      expect(await monitorOf(db, role).verifyNow()).toEqual({ status: "pass" });
    },
  );

  it("a database upgraded from migration 0008 passes as well", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aqd-o6-up-"));
    const old = await freshDatabase({ migrate: false });
    try {
      for (const m of FILES.slice(0, 8)) {
        copyFileSync(join(MIGRATIONS, `${m.version}.sql`), join(dir, `${m.version}.sql`));
      }
      const migrator = old.rolePool("migrator", { max: 1 });
      await migrate(migrator, dir);
      expect((await monitorOf(old).verifyNow()).status).not.toBe("pass");
      await migrate(migrator, MIGRATIONS);
      expect(await contained(old.pool({ max: 1 }), "", "app")).toEqual([]);
      expect(await monitorOf(old).verifyNow()).toEqual({ status: "pass" });
    } finally {
      await old.drop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it.each<[string, (name: string) => string, PrivilegeReason, PrivilegeFinding["role"][]]>([
    [
      "the same DELETE grant to both slots",
      () => "GRANT DELETE ON rounds TO aquadive_app, aquadive_app_b",
      "privilege-excess",
      ["app", "appB"],
    ],
    ["PUBLIC reads rounds", () => "GRANT SELECT ON rounds TO PUBLIC", "read-excess", ["public"]],
    [
      "the reader reads a session column",
      () => "GRANT SELECT (id) ON sessions TO aquadive_reader",
      "read-excess",
      ["reader"],
    ],
    [
      "a grant option",
      () => "GRANT SELECT ON rounds TO aquadive_reader WITH GRANT OPTION",
      "privilege-excess",
      ["reader"],
    ],
    [
      "a revoked slot column",
      () => "REVOKE UPDATE (epoch) ON authority_lease FROM aquadive_app_b",
      "privilege-missing",
      ["appB"],
    ],
    [
      "the check's own privilege revoked",
      () => "REVOKE SELECT ON schema_migrations FROM aquadive_app",
      "privilege-missing",
      ["app"],
    ],
    [
      "CREATE on the schema",
      () => "GRANT CREATE ON SCHEMA public TO aquadive_identity",
      "privilege-excess",
      ["identity"],
    ],
    [
      "TEMPORARY for PUBLIC",
      (name) => `GRANT TEMPORARY ON DATABASE ${name} TO PUBLIC`,
      "privilege-excess",
      ["public"],
    ],
    [
      "a table owned by a slot",
      () => "ALTER TABLE rounds OWNER TO aquadive_app",
      "ownership",
      ["app", "migrator"],
    ],
    ["an unknown table", () => "CREATE TABLE extra (x int)", "ownership", ["other"]],
    [
      "an advisory function for the reader",
      () => "GRANT EXECUTE ON FUNCTION pg_catalog.pg_advisory_lock(bigint) TO aquadive_reader",
      "advisory",
      ["reader"],
    ],
    [
      "a disabled trigger",
      () => "ALTER TABLE rounds DISABLE TRIGGER rounds_fence",
      "trigger-integrity",
      [null],
    ],
    [
      "a disabled foreign-key trigger",
      () => "ALTER TABLE ledger_entries DISABLE TRIGGER ALL",
      "trigger-integrity",
      [null],
    ],
    [
      "a dropped trigger",
      () => "DROP TRIGGER ledger_transactions_grant_fence ON ledger_transactions",
      "trigger-integrity",
      [null],
    ],
    [
      "a replaced fence body",
      () =>
        `CREATE OR REPLACE FUNCTION public.fence_epoch() RETURNS trigger LANGUAGE plpgsql
           SET search_path = pg_catalog, pg_temp AS $$ BEGIN RETURN NEW; END $$`,
      "function-integrity",
      [null],
    ],
    [
      "a SECURITY DEFINER function",
      () => "ALTER FUNCTION public.fence_epoch() SECURITY DEFINER",
      "function-integrity",
      [null],
    ],
    [
      "a dropped holder-login constraint",
      () => "ALTER TABLE authority_lease DROP CONSTRAINT authority_lease_holder_login_slot",
      "constraint-integrity",
      [null],
    ],
    [
      "row security",
      () => "ALTER TABLE rounds ENABLE ROW LEVEL SECURITY",
      "constraint-integrity",
      [null],
    ],
    [
      "a rewrite rule",
      () => "CREATE RULE nothing AS ON DELETE TO rounds DO INSTEAD NOTHING",
      "constraint-integrity",
      [null],
    ],
    [
      "session_replication_role",
      () => "SET LOCAL session_replication_role = replica",
      "replication-role",
      [null],
    ],
    [
      "commits that are not durable",
      (name) => `ALTER DATABASE ${name} SET synchronous_commit = off`,
      "unsafe-setting",
      ["other"],
    ],
    [
      "a changed migration",
      () => "UPDATE schema_migrations SET sha256 = repeat('0', 64) WHERE version LIKE '0007%'",
      "migrations",
      [null],
    ],
  ])("finds %s, from every runtime login", async (_name, ddl, reason, roles) => {
    for (const role of RUNTIMES) {
      const found = await contained(admin, ddl(db.name), role);
      const kinds = new Set(found.filter((f) => f.reason === reason).map((f) => f.role));
      expect([role, [...kinds].sort()]).toEqual([role, [...roles].sort()]);
    }
    expect(await contained(admin, "", "app")).toEqual([]); // rolled back
  });

  it("holds no row lock and no advisory lock, and leaves no transaction open", async () => {
    const pool = db.rolePool("app", { max: 1 });
    const c = await pool.connect();
    try {
      await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await c.query("SET LOCAL search_path = pg_catalog, pg_temp");
      const found: PrivilegeFinding[] = [];
      await checkPrivilegePolicy(c, { role: "app", migrations: FILES }, found);
      const pid = (await c.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const locks = await admin.query(
        "SELECT DISTINCT locktype, mode FROM pg_locks WHERE pid = $1 AND locktype <> 'virtualxid'",
        [pid],
      );
      expect(locks.rows).toEqual([{ locktype: "relation", mode: "AccessShareLock" }]);
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
    const m = new PrivilegeMonitor(pool, { role: "app", migrations: FILES });
    expect(await m.verifyNow()).toEqual({ status: "pass" });
    const open = await admin.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = $1 AND usename = 'aquadive_app' AND xact_start IS NOT NULL`,
      [db.name],
    );
    expect(open.rows[0].n).toBe(0);
  });

  it("records how long one check takes (O6-4 is provisional)", async () => {
    const m = monitorOf(db);
    const ms: number[] = [];
    for (let i = 0; i < 40; i += 1) {
      const t0 = performance.now();
      expect(await m.verifyNow()).toEqual({ status: "pass" });
      ms.push(performance.now() - t0);
    }
    ms.sort((x, y) => x - y);
    const at = (q: number) => Math.round(ms[Math.ceil(q * ms.length) - 1]! * 10) / 10;
    process.stdout.write(
      `${JSON.stringify({ o6CheckMs: { n: ms.length, p50: at(0.5), p95: at(0.95), max: at(1) } })}\n`,
    );
    expect(at(1)).toBeLessThan(5_000);
  }, 60_000);
});

describePg("the monitor on PostgreSQL (committed changes, each in its own database)", () => {
  it("confirms committed drift for good; a new monitor passes once it is undone", async () => {
    const db = await freshDatabase();
    try {
      const admin = db.pool({ max: 1 });
      const m = monitorOf(db);
      expect(await m.verifyNow()).toEqual({ status: "pass" });
      await admin.query("ALTER TABLE rounds DISABLE TRIGGER rounds_fence");
      expect(m.fresh()).toBe(true); // unknown until the next check: the stated detection window
      expect(await m.verifyNow()).toEqual({
        status: "drift",
        drift: {
          response: "stop",
          confirmation: "immediate",
          findings: [{ reason: "trigger-integrity", role: null }],
        },
      });
      await admin.query("ALTER TABLE rounds ENABLE TRIGGER rounds_fence");
      expect([(await m.verifyNow()).status, m.fresh()]).toEqual(["drift", false]);
      expect(await monitorOf(db).verifyNow()).toEqual({ status: "pass" });
    } finally {
      await db.drop();
    }
  }, 60_000);

  it("O-6 FIX1: a stop finding does not wait for a later catalog query that is blocked", async () => {
    const db = await freshDatabase();
    const locker = await db.pool({ max: 1 }).connect();
    try {
      const m = monitorOf(db);
      expect(await m.verifyNow()).toEqual({ status: "pass" });
      await db.pool({ max: 1 }).query("ALTER TABLE rounds DISABLE TRIGGER rounds_fence");
      await locker.query("BEGIN; SET LOCAL idle_in_transaction_session_timeout = 0");
      await locker.query("LOCK TABLE schema_migrations IN ACCESS EXCLUSIVE MODE");
      const t0 = performance.now();
      expect(await m.verifyNow()).toMatchObject({
        status: "drift",
        drift: { response: "stop", confirmation: "immediate" },
      });
      // Far below the statement timeout (2 s) that the blocked query would have used up.
      expect(performance.now() - t0).toBeLessThan(1_500);
      expect([m.fresh(), await m.verifyHandover()]).toEqual([false, false]);
    } finally {
      locker.release(true);
      await db.drop();
    }
  }, 60_000);

  it("a blocked query and a lost connection are unavailable, not drift; the next check passes", async () => {
    const db = await freshDatabase();
    const locker = await db.pool({ max: 1 }).connect();
    const admin = db.pool({ max: 1 });
    try {
      const m = monitorOf(db);
      expect(await m.verifyNow()).toEqual({ status: "pass" });
      await locker.query("BEGIN; SET LOCAL idle_in_transaction_session_timeout = 0");
      await locker.query("LOCK TABLE schema_migrations IN ACCESS EXCLUSIVE MODE");
      const blocked = await m.verifyNow();
      expect(blocked).toMatchObject({ status: "unavailable" });
      expect((blocked as { detail: string }).detail).toMatch(/^(57014|55P03)$/);
      expect(m.fresh()).toBe(true); // the earlier evidence still counts, and only it

      const lost = m.verifyNow();
      let ended = 0;
      for (let i = 0; i < 40 && ended === 0; i += 1) {
        await sleep(25);
        const r = await admin.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE datname = $1 AND usename = 'aquadive_app' AND wait_event_type = 'Lock'`,
          [db.name],
        );
        ended = r.rowCount ?? 0;
      }
      expect(ended).toBe(1);
      expect(await lost).toMatchObject({ status: "unavailable" });
      await locker.query("ROLLBACK");
      expect(await m.verifyNow()).toEqual({ status: "pass" });
      expect(m.stats()).toMatchObject({ unavailable: 2, suspected: 0, response: null });
    } finally {
      locker.release(true);
      await db.drop();
    }
  }, 60_000);

  it("identity: drift confirmed while running refuses new guests; logout only as the response allows", async () => {
    for (const [ddl, response, logout] of [
      ["GRANT SELECT ON players TO aquadive_reader", "drain", true],
      ["GRANT DELETE ON sessions TO aquadive_app, aquadive_app_b", "stop", false],
    ] as const) {
      const db = await freshDatabase();
      const runtime = await startIdentityRuntime({ databaseUrl: db.roleUrl("identity") });
      try {
        const guest = await runtime.service.createGuest(undefined, "127.0.0.1");
        if (guest.kind !== "created") throw new Error(guest.kind);
        await db.pool({ max: 1 }).query(ddl);
        expect(await runtime.privileges!.verifyNow()).toMatchObject({
          status: "drift",
          drift: { response },
        });
        await expect(runtime.service.createGuest(undefined, "127.0.0.1")).rejects.toMatchObject({
          statusCode: 503,
        });
        const revoked = runtime.service.logout(`${SESSION_COOKIE}=${guest.token}`, "127.0.0.1");
        if (logout) expect(await revoked).toEqual({ kind: "ended", revoked: true });
        else await expect(revoked).rejects.toMatchObject({ statusCode: 503 });
      } finally {
        await runtime.close();
        await db.drop();
      }
    }
  }, 60_000);
});

describePgExclusive("drift of the cluster's roles (private cluster, run alone)", () => {
  let db: TestDatabase;
  let admin: Pool;
  beforeAll(async () => {
    db = await freshDatabase();
    admin = db.pool({ max: 1 });
  }, 60_000);
  afterAll(async () => {
    await db?.drop();
  });

  const NAMES = Object.entries(ROLES) as [keyof typeof ROLES, string][];
  /** One check; its connection ends with it: 45 per case would exceed a role's connection limit. */
  const verifyOnce = async (role: Runtime) => {
    const pool = db.rolePool(role, { max: 1 });
    const monitor = new PrivilegeMonitor(pool, { role, migrations: FILES });
    try {
      return await monitor.verifyNow();
    } finally {
      monitor.stop();
      await pool.end();
    }
  };
  it.each<[string, (role: string) => [string, string], PrivilegeReason]>([
    [
      "a membership",
      (r) => [`GRANT pg_read_all_data TO ${r}`, `REVOKE pg_read_all_data FROM ${r}`],
      "role-membership",
    ],
    [
      "an elevated attribute",
      (r) => [`ALTER ROLE ${r} CREATEDB`, `ALTER ROLE ${r} NOCREATEDB`],
      "role-elevated",
    ],
    [
      "inheritance",
      (r) => [`ALTER ROLE ${r} INHERIT`, `ALTER ROLE ${r} NOINHERIT`],
      "role-attributes",
    ],
    [
      "an unsafe setting",
      (r) => [
        `ALTER ROLE ${r} SET synchronous_commit = off`,
        `ALTER ROLE ${r} RESET synchronous_commit`,
      ],
      "unsafe-setting",
    ],
    [
      "a parameter grant",
      (r) => [
        `GRANT SET ON PARAMETER session_replication_role TO ${r}`,
        `REVOKE SET ON PARAMETER session_replication_role FROM ${r}`,
      ],
      "parameter-grant",
    ],
  ])(
    "O6-7: finds %s of each of the eight roles, from every runtime login",
    async (_n, change, reason) => {
      for (const [key, name] of NAMES) {
        const [make, undo] = change(name);
        await admin.query(make);
        try {
          for (const role of RUNTIMES) {
            const outcome = await verifyOnce(role);
            expect([key, role, outcome]).toMatchObject([key, role, { status: "drift" }]);
            if (outcome.status !== "drift") throw new Error(outcome.status);
            expect(outcome.drift.findings).toContainEqual({ reason, role: key });
          }
        } finally {
          await admin.query(undo);
        }
      }
      for (const role of RUNTIMES) {
        expect(await verifyOnce(role)).toEqual({ status: "pass" });
      }
    },
    120_000,
  );
});
