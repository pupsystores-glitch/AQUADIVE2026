// P8-9 O-6 on a REAL PostgreSQL: the exact policy against real catalogs, real drift and the monitor.
// Skipped (not passed) without AQUADIVE_PG_TEST_URL. The Authority harness under drift is in
// authority-e2e.test.ts.
//
// Most drift is made and undone inside ONE transaction: the superuser changes the database, takes the
// runtime's session authorization, runs the check on its own uncommitted view, and rolls back. What
// only a second session can show is committed in a database of its own. Changes to the ROLES concern
// the whole cluster: they run in the exclusive block only (private cluster, one file at a time).
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startIdentityRuntime } from "../../src/identity-runtime";
import { SESSION_COOKIE } from "../../src/identity/cookie";
import { migrate, readMigrations } from "../../src/persistence/migrate";
import { PrivilegeMonitor } from "../../src/persistence/privilege-monitor";
import {
  CATALOG_STAMP_SQL,
  catalogStamp,
  checkPrivilegePolicy,
  compareEntries,
  expectedEntries,
  POLICY_BEGIN,
  POLICY_SQL,
  type PolicyRuntime,
  type PrivilegeFinding,
  type PrivilegeReason,
} from "../../src/persistence/privilege-policy";
import { ROLES } from "../../src/persistence/roles";
import { buildServer, SERVER } from "../helpers/engine-build";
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
      "the unique idempotency key lost",
      () =>
        `ALTER TABLE ledger_transactions DROP CONSTRAINT ledger_transactions_idempotency_key_key`,
      "constraint-integrity",
      [null],
    ],
    [
      "one settlement for each bet lost",
      () => `DROP INDEX ledger_transactions_terminal_uq`,
      "constraint-integrity",
      [null],
    ],
    [
      "the balance range lost",
      () => `ALTER TABLE ledger_accounts DROP CONSTRAINT ledger_accounts_balance_minor_check`,
      "constraint-integrity",
      [null],
    ],
    [
      "the balance range weakened under its own name",
      () =>
        `ALTER TABLE ledger_accounts DROP CONSTRAINT ledger_accounts_balance_minor_check; ALTER TABLE ledger_accounts ADD CONSTRAINT ledger_accounts_balance_minor_check CHECK (balance_minor >= -1000000)`,
      "constraint-integrity",
      [null],
    ],
    [
      "a CHECK that is not validated",
      () =>
        `ALTER TABLE ledger_accounts DROP CONSTRAINT ledger_accounts_balance_minor_check; ALTER TABLE ledger_accounts ADD CONSTRAINT ledger_accounts_balance_minor_check CHECK (balance_minor BETWEEN 0 AND 999999999999999999) NOT VALID`,
      "constraint-integrity",
      [null],
    ],
    [
      "a foreign key that cascades",
      () =>
        `ALTER TABLE sessions DROP CONSTRAINT sessions_player_id_fkey; ALTER TABLE sessions ADD CONSTRAINT sessions_player_id_fkey FOREIGN KEY (player_id) REFERENCES players (id) ON DELETE CASCADE`,
      "constraint-integrity",
      [null],
    ],
    [
      "a plain index in the place of the unique one",
      () =>
        `DROP INDEX ledger_transactions_terminal_uq; CREATE INDEX ledger_transactions_terminal_uq ON ledger_transactions (bet_id) WHERE kind IN ('cashout', 'loss', 'jackpot', 'void')`,
      "constraint-integrity",
      [null],
    ],
    [
      "a unique index that covers fewer rows",
      () =>
        `DROP INDEX ledger_transactions_terminal_uq; CREATE UNIQUE INDEX ledger_transactions_terminal_uq ON ledger_transactions (bet_id) WHERE kind IN ('cashout', 'jackpot', 'void')`,
      "constraint-integrity",
      [null],
    ],
    [
      "a unique index with other operators",
      () =>
        `DROP INDEX ledger_accounts_player_uq; CREATE UNIQUE INDEX ledger_accounts_player_uq ON ledger_accounts (player_id, currency text_pattern_ops) WHERE owner_kind = 'player'`,
      "constraint-integrity",
      [null],
    ],
    [
      "an index that is not valid",
      () =>
        `UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'public.ledger_transactions_terminal_uq'::regclass`,
      "constraint-integrity",
      [null],
    ],
    [
      "a plain index dropped",
      () => `DROP INDEX ledger_entries_account_idx`,
      "constraint-integrity",
      [null],
    ],
    [
      "an additional index",
      () => `CREATE INDEX extra ON rounds (state)`,
      "constraint-integrity",
      [null],
    ],
    [
      "a column that may be NULL",
      () => `ALTER TABLE ledger_transactions ALTER COLUMN digest DROP NOT NULL`,
      "column-integrity",
      [null],
    ],
    [
      "another column type",
      () => `ALTER TABLE ledger_entries ALTER COLUMN amount_minor TYPE numeric`,
      "column-integrity",
      [null],
    ],
    [
      "another collation",
      () => `ALTER TABLE players ALTER COLUMN tenant_id TYPE text COLLATE "C"`,
      "column-integrity",
      [null],
    ],
    [
      "another default",
      () => `ALTER TABLE ledger_transactions ALTER COLUMN created_at SET DEFAULT '2000-01-01'`,
      "column-integrity",
      [null],
    ],
    [
      "an identity that may be chosen",
      () => `ALTER TABLE ledger_transactions ALTER COLUMN seq SET GENERATED BY DEFAULT`,
      "column-integrity",
      [null],
    ],
    [
      "an additional column",
      () => `ALTER TABLE rounds ADD COLUMN extra text`,
      "column-integrity",
      [null],
    ],
    [
      "a dropped column of the check's own table",
      () => `ALTER TABLE schema_migrations DROP COLUMN applied_at`,
      "column-integrity",
      [null],
    ],
    [
      "the ledger's entries UNLOGGED (empty after a crash)",
      () => `ALTER TABLE ledger_entries SET UNLOGGED`,
      "storage-integrity",
      [null],
    ],
    [
      "the audit log UNLOGGED",
      () => `ALTER TABLE audit_log SET UNLOGGED`,
      "storage-integrity",
      [null],
    ],
    [
      "a sequence that starts again",
      () => `ALTER SEQUENCE ledger_transactions_seq_seq MAXVALUE 1000000 CYCLE`,
      "storage-integrity",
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

  it("does not take the session's own printing style for drift", async () => {
    const c = await db.pool({ max: 1 }).connect();
    try {
      await c.query("SET IntervalStyle = iso_8601; SET quote_all_identifiers = on");
      await c.query(`SET SESSION AUTHORIZATION ${ROLES.app}`);
      await c.query(POLICY_BEGIN(5_000));
      const found: PrivilegeFinding[] = [];
      await checkPrivilegePolicy(c, { role: "app", migrations: FILES }, found);
      expect(found).toEqual([]);
    } finally {
      c.release(true);
    }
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

  it("A10: the catalog stamp is the same for every runtime login, and shows every change, also an undone one", async () => {
    const own = await freshDatabase();
    try {
      const owner = own.pool({ max: 1 });
      // One connection for each login: the roles have connection limits.
      const pools = new Map(RUNTIMES.map((role) => [role, own.rolePool(role, { max: 1 })]));
      const stampAs = async (role: Runtime) => {
        const c = await pools.get(role)!.connect();
        try {
          await c.query(POLICY_BEGIN(5_000));
          const stamp = catalogStamp(await c.query(CATALOG_STAMP_SQL));
          await c.query("ROLLBACK");
          return stamp;
        } finally {
          c.release();
        }
      };
      const changed = (a: string, b: string) => {
        const after = new Set(b.split("\n"));
        return a.split("\n").flatMap((l) => (after.has(l) ? [] : [l.split(" ")[0]!]));
      };
      let last = (await stampAs("app"))!;
      expect(last).not.toBeNull();
      for (const role of RUNTIMES) expect([role, await stampAs(role)]).toEqual([role, last]);
      const table = "ALTER TABLE ledger_transactions";
      for (const [catalog, make, undo] of [
        ["pg_trigger", `${table} DISABLE TRIGGER ALL`, `${table} ENABLE TRIGGER ALL`],
        [
          "pg_attribute",
          `${table} ALTER digest DROP NOT NULL`,
          `${table} ALTER digest SET NOT NULL`,
        ],
        [
          "pg_attrdef",
          `${table} ALTER created_at DROP DEFAULT`,
          `${table} ALTER created_at SET DEFAULT now()`,
        ],
        [
          "pg_constraint",
          "ALTER TABLE ledger_entries RENAME CONSTRAINT ledger_entries_leg_check TO x",
          "ALTER TABLE ledger_entries RENAME CONSTRAINT x TO ledger_entries_leg_check",
        ],
        [
          "pg_index",
          "DROP INDEX sessions_player_idx",
          "CREATE INDEX sessions_player_idx ON sessions (player_id)",
        ],
        [
          "pg_class",
          "GRANT DELETE ON rounds TO aquadive_app",
          "REVOKE DELETE ON rounds FROM aquadive_app",
        ],
        [
          "pg_proc",
          "GRANT EXECUTE ON FUNCTION pg_catalog.pg_advisory_lock(bigint) TO PUBLIC",
          "REVOKE EXECUTE ON FUNCTION pg_catalog.pg_advisory_lock(bigint) FROM PUBLIC",
        ],
        [
          "pg_namespace",
          "GRANT CREATE ON SCHEMA public TO PUBLIC",
          "REVOKE CREATE ON SCHEMA public FROM PUBLIC",
        ],
        [
          "pg_sequence",
          "ALTER SEQUENCE audit_log_id_seq CACHE 5",
          "ALTER SEQUENCE audit_log_id_seq CACHE 1",
        ],
        [
          "pg_database",
          `GRANT TEMPORARY ON DATABASE ${own.name} TO PUBLIC`,
          `REVOKE TEMPORARY ON DATABASE ${own.name} FROM PUBLIC`,
        ],
      ] as const) {
        await owner.query(make);
        await owner.query(undo);
        const now = (await stampAs("app"))!;
        expect([catalog, changed(last, now)]).toEqual([catalog, expect.arrayContaining([catalog])]);
        last = now;
      }
      expect(await monitorOf(own).verifyNow()).toEqual({ status: "pass" }); // every change undone
    } finally {
      await own.drop();
    }
  }, 60_000);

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

  it("constraints, indexes, columns and storage: a definition changed or repaired during a check is read from its snapshot", async () => {
    const PARTS = ["constraints", "indexes", "columns", "storage"] as const;
    const db = await freshDatabase();
    try {
      const admin = db.pool({ max: 1 });
      const expected = expectedEntries({ role: "app", migrations: FILES });
      /** A check whose snapshot is taken first and whose queries run after `change` is committed. */
      const during = async (change: string) => {
        const c = await db.rolePool("app", { max: 1 }).connect();
        try {
          await c.query(POLICY_BEGIN(5_000));
          await c.query(POLICY_SQL.session); // the first query takes the snapshot
          await admin.query(change);
          const findings: Record<string, number> = {};
          for (const p of PARTS) {
            findings[p] = compareEntries(await c.query(POLICY_SQL[p]), expected[p]).length;
          }
          await c.query("ROLLBACK");
          return findings;
        } finally {
          c.release(true);
        }
      };
      const clean = Object.fromEntries(PARTS.map((p) => [p, 0]));
      const range = "ledger_accounts_balance_minor_check";
      const damaged = `ALTER TABLE ledger_accounts DROP CONSTRAINT ${range};
        ALTER TABLE ledger_accounts ADD CONSTRAINT ${range} CHECK (balance_minor >= -1000000);
        DROP INDEX ledger_transactions_terminal_uq;
        CREATE INDEX ledger_transactions_terminal_uq ON ledger_transactions (bet_id);
        ALTER TABLE ledger_transactions ALTER COLUMN digest DROP NOT NULL;
        ALTER TABLE audit_log SET UNLOGGED`;
      const repaired = `ALTER TABLE ledger_accounts DROP CONSTRAINT ${range};
        ALTER TABLE ledger_accounts ADD CONSTRAINT ${range}
          CHECK (balance_minor BETWEEN 0 AND 999999999999999999);
        DROP INDEX ledger_transactions_terminal_uq;
        CREATE UNIQUE INDEX ledger_transactions_terminal_uq ON ledger_transactions (bet_id)
          WHERE kind IN ('cashout', 'loss', 'jackpot', 'void');
        ALTER TABLE ledger_transactions ALTER COLUMN digest SET NOT NULL;
        ALTER TABLE audit_log SET LOGGED`;
      expect(await during(damaged)).toEqual(clean); // still the state of its snapshot
      expect(await monitorOf(db).verifyNow()).toMatchObject({
        status: "drift",
        drift: { response: "stop", confirmation: "immediate" },
      });
      // The snapshot is wrong; the repair during the check must not make it pass. Each changed entry
      // is missing once and additional once; the audit log has its table and its sequence.
      expect(await during(repaired)).toEqual({
        ...{ constraints: 2, indexes: 2, columns: 2, storage: 4 },
      });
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

  // ── J-4: what a role can do with its own login, without any administrator ─────────────────────────

  /**
   * As `key`, on a new connection of its real login. The reader and the auditor begin read-only, but
   * that is only a default of the session: the role itself can lift it.
   */
  const asRole = async (key: keyof typeof ROLES, sql: string, on = db, lift = true) => {
    const pool = on.rolePool(key, { max: 1 });
    try {
      if (lift) await pool.query("SET default_transaction_read_only = off");
      return (await pool.query(sql)).rows[0];
    } finally {
      await pool.end();
    }
  };
  const SETTING = "ALTER ROLE CURRENT_USER SET synchronous_commit = off";
  /** Every stop finding of one runtime's check, and that it was final at once. */
  const stopOf = async (role: Runtime) => {
    const outcome = await verifyOnce(role);
    if (outcome.status !== "drift") return outcome.status;
    const { response, confirmation, findings } = outcome.drift;
    return [response, confirmation, ...findings.map((f) => `${f.reason} ${f.role}`)].join(", ");
  };
  const everyRuntime = async (wanted: string) => {
    for (const role of RUNTIMES) expect([role, await stopOf(role)]).toEqual([role, wanted]);
  };

  it("J-4: each of the eight logins can store an unsafe setting on itself: it works, and every runtime stops", async () => {
    for (const key of ["reader", "auditor"] as const) {
      await expect(asRole(key, SETTING, db, false)).rejects.toMatchObject({ code: "25006" });
    }
    for (const [key, name] of NAMES) {
      await asRole(key, SETTING);
      try {
        // Not only a deviation: new sessions of this login no longer commit durably.
        expect([key, await asRole(key, "SHOW synchronous_commit")]).toEqual([
          ...[key, { synchronous_commit: "off" }],
        ]);
        await everyRuntime(`stop, immediate, unsafe-setting ${key}`);
      } finally {
        await admin.query(`ALTER ROLE ${name} RESET synchronous_commit`);
      }
    }
    await everyRuntime("pass");
  }, 120_000);

  it("J-4: each login but the migrator's that creates a large object stops every runtime, those of other databases too", async () => {
    const other = await freshDatabase();
    try {
      for (const [key] of NAMES) {
        const { oid } = await asRole(key, "SELECT lo_create(0)::text AS oid", other);
        try {
          // The policy expects the migrator to own objects: its large object is not seen (README §37.4).
          await everyRuntime(key === "migrator" ? "pass" : `stop, immediate, ownership ${key}`);
        } finally {
          await other.pool({ max: 1 }).query("SELECT lo_unlink($1::oid)", [oid]);
        }
      }
      await everyRuntime("pass");
    } finally {
      await other.drop();
    }
  }, 120_000);

  it("J-4: to lock out a login, NOLOGIN is itself drift; a connection limit of 0 is not", async () => {
    for (const role of RUNTIMES) {
      const found = await contained(admin, "ALTER ROLE aquadive_reader NOLOGIN", role);
      expect(found.map((f) => f.reason)).toContain("role-attributes");
      expect(await contained(admin, "ALTER ROLE aquadive_reader CONNECTION LIMIT 0", role)).toEqual(
        [],
      );
    }
  });

  it("J-4: the reader's login alone ends both Authorities, the identity runtime and the verifier with exit 8, and blocks their restart until the database is corrected", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "aqd-j4-"));
    const own = await freshDatabase();
    const procs: ChildProcess[] = [];
    try {
      const dist = buildServer(tmp);
      // Laid out like the package: the identity runtime looks for its migrations beside its build.
      copyFileSync(join(SERVER, "package.json"), join(tmp, "package.json"));
      cpSync(MIGRATIONS, join(tmp, "migrations"), { recursive: true });
      const url = (key: keyof typeof ROLES) => own.roleUrl(key);
      const authority = [
        ...["--port", "0", "--chain", "random", "--debug-commands", "1", "--ttl-ms", "3000"],
        ...["--renew-ms", "500", "--fence-ms", "2000", "--poll-ms", "200"],
      ];
      const tool = (name: string, ...args: string[]) => [
        ...[join(SERVER, "dev", name), "--dist", dist, ...args],
      ];
      const PROGRAMS = {
        slotA: [tool("authority-pg-dev.cjs", ...authority), { AQUADIVE_DATABASE_URL: url("app") }],
        slotB: [
          tool("authority-pg-dev.cjs", ...authority, "--slot", "b"),
          { AQUADIVE_DATABASE_URL: url("appB") },
        ],
        identity: [
          [join(dist, "server", "src", "main.js")],
          {
            NODE_ENV: "development",
            AQUADIVE_IDENTITY_ENABLED: "true",
            AQUADIVE_IDENTITY_DATABASE_URL: url("identity"),
            AQUADIVE_SERVER_HOST: "127.0.0.1",
            AQUADIVE_SERVER_PORT: "0",
          },
        ],
        verifier: [
          tool("ledger-verifier-dev.cjs", "--stop-on-stdin-end", "1"),
          {
            AQUADIVE_AUDITOR_DATABASE_URL: url("auditor"),
            AQUADIVE_VERIFIER_DATABASE_URL: url("verifier"),
          },
        ],
        recovery: [
          tool("ledger-recovery-dev.cjs", "--list", "1"),
          { AQUADIVE_RECOVERY_DATABASE_URL: url("recovery") },
        ],
      } as const;
      const env = Object.entries(process.env).filter(([k]) => !/^(AQUADIVE_|PG)/i.test(k));
      const start = (name: keyof typeof PROGRAMS) => {
        const [args, vars] = PROGRAMS[name];
        const proc = spawn(process.execPath, [...args], {
          cwd: SERVER,
          env: {
            ...Object.fromEntries(env),
            ...{ NODE_ENV: "test", NODE_PATH: join(SERVER, "node_modules") },
            ...vars,
          },
          windowsHide: true,
        });
        procs.push(proc);
        let out = "";
        for (const s of [proc.stdout, proc.stderr]) s.on("data", (d) => (out += d));
        const exited = new Promise<[name: string, code: number | null, at: number]>((r) =>
          proc.once("close", (code) => r([name, code, performance.now()])),
        );
        const until = async (text: string) => {
          for (const end = performance.now() + 60_000; !out.includes(text); await sleep(20)) {
            if (proc.exitCode !== null || performance.now() > end) {
              throw new Error(`${name}: no ${text}: ${out.slice(-2_000)}`);
            }
          }
        };
        return { proc, exited, until, out: () => out };
      };
      const log = async () =>
        (
          await own.pool({ max: 1 }).query(
            `SELECT count(*)::int AS lines,
                    (count(*) FILTER (WHERE action = 'authority.released'))::int AS released
               FROM audit_log`,
          )
        ).rows[0] as { lines: number; released: number };
      /** The holder (slot A), then the others. */
      const startAll = async () => {
        const [verifier, slotA] = [start("verifier"), start("slotA")];
        await slotA.until('"ready":true');
        const [slotB, identity] = [start("slotB"), start("identity")];
        await Promise.all([slotB.until('"standby"'), identity.until("listening")]);
        return [slotA, slotB, identity, verifier];
      };

      let object = "";
      for (const [what, attack, reason, correct] of [
        [
          "setting",
          () => asRole("reader", SETTING, own),
          "unsafe-setting",
          () => "ALTER ROLE aquadive_reader RESET synchronous_commit",
        ],
        [
          "large object",
          async () => {
            object = (await asRole("reader", "SELECT lo_create(0)::text AS oid", own)).oid;
          },
          "ownership",
          () => `SELECT lo_unlink(${object}::oid)`,
        ],
      ] as const) {
        const running = await startAll();
        const t0 = performance.now();
        await attack();
        try {
          const ended = await Promise.all(running.map((p) => p.exited));
          expect([what, ...ended.map(([name, code]) => [name, code])]).toEqual([
            ...[what, ["slotA", 8], ["slotB", 8], ["identity", 8], ["verifier", 8]],
          ]);
          for (const p of running) expect(p.out()).toContain(`"reason":"${reason}"`);
          const before = await log();
          expect(before.released).toBe(0); // the lease was left to expire
          const names = Object.keys(PROGRAMS) as (keyof typeof PROGRAMS)[];
          const refused = names.map(start);
          const codes = (await Promise.all(refused.map((p) => p.exited))).map(([n, code]) => [
            ...[n, code],
          ]);
          expect([what, ...codes]).toEqual([
            ...[what, ["slotA", 2], ["slotB", 2], ["identity", 1], ["verifier", 2]],
            ["recovery", 2],
          ]);
          for (const p of refused) expect(p.out()).toContain(reason);
          expect(await log()).toEqual(before);
          const afterMs = Object.fromEntries(ended.map(([n, , at]) => [n, Math.round(at - t0)]));
          process.stdout.write(`${JSON.stringify({ j4: { what, exitAfterMs: afterMs } })}\n`);
        } finally {
          await own.pool({ max: 1 }).query(correct());
        }
      }
      const again = await startAll();
      for (const p of again) p.proc.stdin.end("stop\n");
      expect((await again[0]!.exited)[1]).toBe(7); // its own command, not drift
    } finally {
      for (const p of procs) p.kill();
      await sleep(500);
      await own.drop();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 300_000);
});
