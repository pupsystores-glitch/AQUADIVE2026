// P8-7: migrations, the authority lease and fencing against a REAL PostgreSQL (test/helpers/pg.ts).
// Skipped (not passed) without AQUADIVE_PG_TEST_URL. Keepers connect as the least-privilege runtime
// role aquadive_app (migration 0003). Since OD-18.9 a lease that was not released is taken over
// only after the standby has SEEN it unchanged for a full TTL on its own monotonic clock.
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { checkDatabaseUrl, PersistenceError, sqlState } from "../../src/persistence/db";
import {
  LeaseKeeper,
  LeaseLostError,
  type LeaseOptions,
  type LostReason,
} from "../../src/persistence/lease";
import { migrate, type MigrateResult, readMigrations } from "../../src/persistence/migrate";
import { describePg, freshDatabase, MIGRATIONS, sleep, type TestDatabase } from "../helpers/pg";
import {
  compareEntries,
  expectedEntries,
  POLICY_BEGIN,
  POLICY_SQL,
} from "../../src/persistence/privilege-policy";
import { ROLES, verifyAdvisoryPrivileges } from "../../src/persistence/roles";
import { releaseLease, sqlCode, takeLease } from "../helpers/pg-ledger";

// Short timings so expiry tests stay fast; the ratios match the defaults (1 : 3 : 5).
// Ratios as the defaults; a 1.5 s stall tolerance (fence − renew) survives the full parallel suite
// on this machine (600 ms did not: a loaded acquisition then self-fences, correctly but uselessly).
const FAST = { ttlMs: 3_000, renewEveryMs: 500, fenceAfterMs: 2_000 } as const;

let db: TestDatabase;
let probe: Pool;

beforeAll(async () => {
  db = await freshDatabase();
  probe = db.pool({ max: 2 });
}, 60_000);

afterAll(async () => {
  await db?.drop();
});

const keepers: LeaseKeeper[] = [];
function keeper(holder: string, extra: Partial<LeaseOptions> = {}, poolLimits = {}): LeaseKeeper {
  const k = new LeaseKeeper(
    db.rolePool("app", { max: 1, ...poolLimits }),
    db.rolePool("app", { max: 2, ...poolLimits }),
    {
      holder,
      // Real-clock keepers renew like production; frozen / fake clocks are driven by the test
      // (both the monotonic and the wall deadline then follow the fake clock).
      autoRenew: extra.now === undefined,
      ...(extra.now !== undefined && extra.wallNow === undefined ? { wallNow: extra.now } : {}),
      ...FAST,
      ...extra,
    },
  );
  keepers.push(k);
  return k;
}

/** Waits until the database considers the lease expired. */
async function waitExpired(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const r = await probe.query(
      "SELECT expires_at <= now() AS e FROM authority_lease WHERE game = 'aquadive'",
    );
    if (r.rows[0].e) return;
    await sleep(50);
  }
  throw new Error("lease never expired");
}

/** Test reset: the lease as after a planned release (immediate acquisition allowed). */
async function freeLease(): Promise<void> {
  await releaseLease(probe); // as the login that holds it (migration 0011)
}

const lease = async () =>
  (
    await probe.query(
      "SELECT holder, epoch::text AS epoch FROM authority_lease WHERE game = 'aquadive'",
    )
  ).rows[0];

/** A frozen monotonic clock: the local gate never trips, so only the DATABASE fence can refuse. */
const frozen = () => 0;

/**
 * Runs `statements` in one transaction on one connection: the SQLSTATE ("ok" on success) of each
 * statement and then of COMMIT, ending at the first failure (rolled back). A statement-time
 * refusal (0008's transition guard, AQ040) thus ends early; a commit-time one (its deferred
 * acquisition-audit check, AQ041) is the last entry after every statement succeeded.
 */
async function txTrace(pool: Pool, statements: readonly string[]): Promise<string[]> {
  const c = await pool.connect();
  const trace: string[] = [];
  try {
    await c.query("BEGIN");
    for (const s of [...statements, "COMMIT"]) {
      try {
        await c.query(s);
        trace.push("ok");
      } catch (e: unknown) {
        trace.push(sqlState(e) ?? "no-sqlstate");
        await c.query("ROLLBACK").catch(() => undefined);
        return trace;
      }
    }
    return trace;
  } finally {
    c.release();
  }
}

/** lease.ts tryAcquire's UPDATE for `holder` (no audit row: that is the caller's choice). */
const acquireSql = (holder: string, epoch = "epoch + 1", renewals = "renewals + 1") =>
  `UPDATE authority_lease SET holder = '${holder}', holder_login = session_user, epoch = ${epoch}, renewals = ${renewals},
          acquired_at = now(), expires_at = now() + interval '1 hour' WHERE game = 'aquadive'`;
/** An 'authority.acquired' audit row (lease.ts tryAcquire's INSERT shape). */
const auditSql = (actor: string, writeEpoch: number, subject = "aquadive") =>
  `INSERT INTO audit_log (actor, write_epoch, action, subject)
   VALUES ('${actor}', ${writeEpoch}, 'authority.acquired', '${subject}')`;

/**
 * migrate.ts's advisory lock key, written down a second time on purpose: runners of two builds
 * exclude each other only while the key stays the same.
 */
const MIGRATION_LOCK = createHash("sha256")
  .update("aquadive|migrations")
  .digest()
  .readBigInt64BE(0)
  .toString();
/** The migrator's own stored limits (roles.ts ROLE_SETTINGS), instead of the pool's 5 s / 2 s. */
const MIGRATOR_LIMITS = { max: 1, statementTimeoutMs: 60_000, lockTimeoutMs: 10_000 } as const;

describePg("P8-7 migrations", () => {
  it("are recorded once, are idempotent, serialize concurrent runners and refuse changed files", async () => {
    const other = await freshDatabase({ migrate: false });
    try {
      // The runners log in as aquadive_migrator. The superuser only holds the gate and verifies.
      const pools = [1, 2, 3, 4].map(() => other.rolePool("migrator", MIGRATOR_LIMITS));
      const admin = other.pool({ max: 2, idleInTransactionMs: 30_000 });
      const pids: number[] = [];
      for (const p of pools) {
        // As --migrate 1 does: this login, unelevated, no membership, exactly its one lock function.
        await verifyAdvisoryPrivileges(p, "migrator");
        const who = await p.query(
          `SELECT session_user::text AS login, current_user::text AS role, r.rolsuper AS superuser,
                  pg_backend_pid() AS pid FROM pg_roles r WHERE r.rolname = current_user`,
        );
        expect(who.rows).toEqual([
          {
            login: ROLES.migrator,
            role: ROLES.migrator,
            superuser: false,
            pid: expect.any(Number),
          },
        ]);
        pids.push(who.rows[0].pid);
      }
      expect(new Set(pids).size).toBe(4);

      // The gate holds the migration lock until all four runners are SEEN waiting for it, so they
      // really compete. Without the lock in migrate(), or with another key, nobody would wait.
      let results: MigrateResult[];
      const gate = await admin.connect();
      try {
        await gate.query("BEGIN");
        await gate.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK]);
        const running = Promise.all(pools.map((p) => migrate(p, MIGRATIONS)));
        running.catch(() => undefined); // awaited below, unless an assertion fails first
        const waiting = async () =>
          (
            await admin.query(
              `SELECT a.pid, a.usename::text AS login FROM pg_locks l JOIN pg_stat_activity a USING (pid)
                WHERE l.locktype = 'advisory' AND NOT l.granted AND a.datname = current_database()
                ORDER BY a.pid`,
            )
          ).rows;
        const deadline = performance.now() + 5_000;
        while ((await waiting()).length < 4 && performance.now() < deadline) await sleep(20);
        expect(await waiting()).toEqual(
          [...pids].sort((a, b) => a - b).map((pid) => ({ pid, login: ROLES.migrator })),
        );
        expect(
          (await admin.query("SELECT to_regclass('public.schema_migrations') IS NULL AS none"))
            .rows,
        ).toEqual([{ none: true }]);
        await gate.query("COMMIT");
        results = await running;
      } finally {
        await gate.query("ROLLBACK").catch(() => undefined);
        gate.release();
      }
      // One runner applied everything; the other three found nothing left to do.
      expect(results.map((r) => r.applied.length).sort((a, b) => a - b)).toEqual([0, 0, 0, 14]);
      expect(results.flatMap((r) => r.applied)).toEqual([
        "0001_p8_7_rounds_lease",
        "0002_p8_7_lease_observation",
        "0003_p8_7_roles",
        "0004_p8_7_single_trip",
        "0005_p8_8_identity",
        "0006_p8_9b_ledger",
        "0007_p8_9d_fencing",
        "0008_p8_9d_lease_integrity",
        "0009_p8_9_security_roles",
        "0010_p8_9_identity_revoke",
        "0011_p8_9_holder_binding",
        "0012_p8_9_economy",
        "0013_p8_9_verification_records",
        "0014_p8_9_round_admission",
      ]);
      const again = await migrate(pools[0]!, MIGRATIONS);
      expect(again.applied).toEqual([]);
      const files = readMigrations(MIGRATIONS);
      const row = (await pools[0]!.query("SELECT sha256 FROM schema_migrations ORDER BY version"))
        .rows;
      expect(row).toEqual(files.map((f) => ({ sha256: f.sha256 })));
      for (const r of results) expect(r.current).toEqual(files.map((f) => f.version));
      // Verified independently, by the superuser: the exact inventory, written by one transaction …
      expect(
        (await admin.query("SELECT version, sha256 FROM schema_migrations ORDER BY version")).rows,
      ).toEqual(files.map((f) => ({ version: f.version, sha256: f.sha256 })));
      expect(
        (
          await admin.query(
            "SELECT count(DISTINCT xmin::text)::int AS transactions FROM schema_migrations",
          )
        ).rows,
      ).toEqual([{ transactions: 1 }]);
      // … no migration lock left behind …
      expect(
        (
          await admin.query(
            `SELECT l.pid FROM pg_locks l JOIN pg_stat_activity a USING (pid)
              WHERE l.locktype = 'advisory' AND a.datname = current_database()`,
          )
        ).rows,
      ).toEqual([]);
      // … and exactly the owners, grants, triggers, functions and constraints of the O-6 policy.
      const catalog = await admin.connect();
      try {
        await catalog.query(POLICY_BEGIN(5_000));
        const expected = expectedEntries({ role: "app", migrations: files });
        for (const part of ["access", "triggers", "functions", "constraints"] as const) {
          const found = compareEntries(await catalog.query(POLICY_SQL[part]), expected[part]);
          expect([part, found]).toEqual([part, []]);
        }
      } finally {
        await catalog.query("ROLLBACK").catch(() => undefined);
        catalog.release();
      }
      // A tampered record (= a changed file) is refused, never re-run.
      await pools[0]!.query("UPDATE schema_migrations SET sha256 = repeat('0', 64)");
      await expect(migrate(pools[0]!, MIGRATIONS)).rejects.toMatchObject({
        code: "migration-changed",
      });
    } finally {
      await other.drop();
    }
  }, 60_000); // four runners, all migrations; slow only under the full parallel suite

  it("the database URL must be loopback", () => {
    expect(() => checkDatabaseUrl("postgres://u:p@10.0.0.5:5432/db")).toThrow(PersistenceError);
    expect(() => checkDatabaseUrl("postgres://u:p@db.example.com/db")).toThrow(/loopback/);
    expect(() => checkDatabaseUrl("postgres://u:p@127.0.0.1/db?host=10.0.0.5")).toThrow(/override/);
    expect(() => checkDatabaseUrl("mysql://127.0.0.1/db")).toThrow(/postgres/);
    expect(checkDatabaseUrl("postgres://u:p@127.0.0.1:55432/db").port).toBe("55432");
  });
});

/** A migration's catalog self-check (its one DO block), to run alone against a changed catalog. */
function selfCheckOf(version: string): string {
  const sql = readFileSync(join(MIGRATIONS, `${version}.sql`), "utf8").replace(/\r\n/g, "\n");
  const blocks = sql.match(/^DO \$\$\n[\s\S]*?^END \$\$;$/gm) ?? [];
  if (blocks.length !== 1) throw new Error(`${version}: expected exactly one self-check`);
  return blocks[0]!;
}
const selfCheck0007 = () => selfCheckOf("0007_p8_9d_fencing");

const LEASE_CATALOG = `
  SELECT c.conname, c.contype::text AS contype, c.condeferrable, c.condeferred, c.convalidated,
         (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
            FROM unnest(c.conkey) WITH ORDINALITY AS k(att, ord)
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.att) AS cols,
         i.indisunique, i.indimmediate, i.indisvalid, i.indnatts::int AS natts,
         i.indnkeyatts::int AS nkeyatts, i.indexprs IS NULL AS no_exprs, i.indpred IS NULL AS no_pred
    FROM pg_constraint c LEFT JOIN pg_index i ON i.indexrelid = c.conindid
   WHERE c.conrelid = 'authority_lease'::regclass AND c.contype IN ('p', 'u', 'f', 'x')
   ORDER BY c.conname`;

const LEASE_PRIVILEGES = `
  SELECT 'table' AS kind, grantee, privilege_type, '' AS col FROM information_schema.table_privileges
   WHERE table_schema = 'public' AND table_name = 'authority_lease'
  UNION ALL
  SELECT 'column', grantee, privilege_type, column_name FROM information_schema.column_privileges
   WHERE table_schema = 'public' AND table_name = 'authority_lease'
   ORDER BY 1, 2, 3, 4`;

describePg("P8-9d-3 migration 0007: authority_lease epoch is a row-lock key column", () => {
  it("catalog: PRIMARY KEY (game) kept, plus one immediate UNIQUE (game, epoch) on a plain key index", async () => {
    const r = await probe.query(LEASE_CATALOG);
    const key = {
      indisunique: true,
      indimmediate: true,
      indisvalid: true,
      no_exprs: true,
      no_pred: true,
    };
    const plain = { condeferrable: false, condeferred: false, convalidated: true };
    expect(r.rows).toEqual([
      {
        conname: "authority_lease_epoch_key",
        contype: "u",
        cols: "game,epoch",
        natts: 2,
        nkeyatts: 2,
        ...plain,
        ...key,
      },
      {
        conname: "authority_lease_pkey",
        contype: "p",
        cols: "game",
        natts: 1,
        nkeyatts: 1,
        ...plain,
        ...key,
      },
    ]);
    const indexes = await probe.query(
      "SELECT count(*)::int AS n FROM pg_index WHERE indrelid = 'authority_lease'::regclass",
    );
    expect(indexes.rows[0].n).toBe(2);
    const f = readMigrations(MIGRATIONS).find((m) => m.version === "0007_p8_9d_fencing")!;
    const rec = await probe.query("SELECT sha256 FROM schema_migrations WHERE version = $1", [
      f.version,
    ]);
    expect(rec.rows).toEqual([{ sha256: f.sha256 }]);
  });

  it("applies on top of a database migrated through 0006: lease values and grants unchanged (0007, 0008); 0009 adds only the auditor's lease read; 0010 revokes the app's identity privileges; 0011 leaves the held lease unbound and adds the login column's grants and slot b's; 0013 adds only the verifier's lease read; 0014 changes neither", async () => {
    const other = await freshDatabase({ migrate: false });
    const dir = mkdtempSync(join(tmpdir(), "aqd-0006-"));
    try {
      const migrator = other.rolePool("migrator", { max: 1 });
      const admin = other.pool({ max: 1 });
      const files = readMigrations(MIGRATIONS);
      const versions = files.map((f) => f.version);
      expect(versions.slice(6)).toEqual([
        "0007_p8_9d_fencing",
        "0008_p8_9d_lease_integrity",
        "0009_p8_9_security_roles",
        "0010_p8_9_identity_revoke",
        "0011_p8_9_holder_binding",
        "0012_p8_9_economy",
        "0013_p8_9_verification_records",
        "0014_p8_9_round_admission",
      ]);
      const stage = (version: string) =>
        copyFileSync(join(MIGRATIONS, `${version}.sql`), join(dir, `${version}.sql`));
      for (const v of versions.slice(0, 6)) stage(v);
      expect((await migrate(migrator, dir)).applied).toHaveLength(6);
      // Before 0008 no transition guard exists: the superuser seeds a held lease directly.
      await admin.query(
        `UPDATE authority_lease SET holder = 'p89d3-upgrade', epoch = 41, renewals = 7,
                acquired_at = now(), expires_at = now() + interval '1 hour' WHERE game = 'aquadive'`,
      );
      const snapshot = async () => ({
        lease: (await admin.query("SELECT to_jsonb(l) AS l FROM authority_lease l ORDER BY game"))
          .rows,
        privileges: (await admin.query(LEASE_PRIVILEGES)).rows,
      });
      const before = await snapshot();
      expect(before.lease).toHaveLength(1);
      stage("0007_p8_9d_fencing");
      expect((await migrate(migrator, dir)).applied).toEqual(["0007_p8_9d_fencing"]);
      expect(await snapshot()).toEqual(before);
      expect((await admin.query(LEASE_CATALOG)).rows.map((x) => x.conname)).toEqual([
        "authority_lease_epoch_key",
        "authority_lease_pkey",
      ]);
      // P8-9d-4: 0008 on top of 0007 writes no data and changes no table or column grant either.
      stage("0008_p8_9d_lease_integrity");
      expect((await migrate(migrator, dir)).applied).toEqual(["0008_p8_9d_lease_integrity"]);
      expect(await snapshot()).toEqual(before);
      expect((await admin.query(LEASE_CATALOG)).rows.map((x) => x.conname)).toEqual([
        "authority_lease_epoch_key",
        "authority_lease_pkey",
      ]);
      // The 0008 self-check holds at its own boundary (through 0008) …
      const check0008 = selfCheckOf("0008_p8_9d_lease_integrity");
      await migrator.query(check0008);
      // P8-9 Security & Roles: 0009 on top of 0008 writes no data, keeps the lease row, the key
      // constraints and every existing lease grant, and adds exactly the auditor's column SELECT
      // on (game, epoch). Nothing for aquadive_identity on the lease; nothing revoked (D-4).
      // P8-9 revoke: 0010 on top of 0009 removes the runtime role's 0005 identity privileges
      // (the lease grants and the two 0009 roles are untouched).
      // P8-9 Holder-Binding: 0011 on top of 0010 keeps every value of the held lease and leaves its
      // holder_login NULL (nobody's until the next acquisition).
      // P8-9 Economy: 0012 changes neither the lease nor any privilege on it. Correction B-1: 0013
      // adds exactly the verifier's column SELECT on (game, epoch). D-6: 0014 only adds guards that
      // read and lock the lease with the privileges the slots have.
      expect((await migrate(migrator, MIGRATIONS)).applied).toEqual([
        "0009_p8_9_security_roles",
        "0010_p8_9_identity_revoke",
        "0011_p8_9_holder_binding",
        "0012_p8_9_economy",
        "0013_p8_9_verification_records",
        "0014_p8_9_round_admission",
      ]);
      const after = await snapshot();
      expect(after.lease).toEqual(
        before.lease.map((x) => ({ l: { ...(x.l as object), holder_login: null } })),
      );
      type Priv = { kind: string; grantee: string; privilege_type: string; col: string };
      const key = (x: Priv) => `${x.kind}|${x.grantee}|${x.privilege_type}|${x.col}`;
      const rows = (xs: Priv[]) => xs.map(key).sort();
      for (const role of [ROLES.auditor, ROLES.verifier]) {
        const added = (after.privileges as Priv[]).filter((x) => x.grantee === role);
        expect(rows(added)).toEqual([`column|${role}|SELECT|epoch`, `column|${role}|SELECT|game`]);
      }
      expect(
        rows(
          (after.privileges as Priv[]).filter(
            // The owner's implicit privileges on the new column are not a grant.
            (x) =>
              x.col !== "holder_login" &&
              x.grantee !== ROLES.auditor &&
              x.grantee !== ROLES.verifier &&
              x.grantee !== ROLES.appB,
          ),
        ),
      ).toEqual(rows(before.privileges as Priv[]));
      // Slot b holds exactly what aquadive_app holds, the new column's UPDATE included.
      const slot = (role: string) =>
        rows(
          (after.privileges as Priv[])
            .filter((x) => x.grantee === role)
            .map((x) => ({ ...x, grantee: "slot" })),
        );
      expect(slot(ROLES.appB)).toEqual(slot(ROLES.app));
      expect(slot(ROLES.app)).toContain("column|slot|UPDATE|holder_login");
      expect(
        [
          ...new Set(
            (after.privileges as Priv[])
              .filter((x) => x.col === "holder_login")
              .map((x) => x.grantee),
          ),
        ].sort(),
      ).toEqual([ROLES.app, ROLES.appB, ROLES.migrator]);
      expect((after.privileges as Priv[]).some((x) => x.grantee === "aquadive_identity")).toBe(
        false,
      );
      expect((await admin.query(LEASE_CATALOG)).rows.map((x) => x.conname)).toEqual([
        "authority_lease_epoch_key",
        "authority_lease_pkey",
      ]);
      // … and still holds after 0009 (no lease trigger, function or EXECUTE grant changed).
      await migrator.query(check0008);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await other.drop();
    }
  }, 60_000);

  it("the self-check refuses a deferrable, reordered, widened, missing or PK-changing variant (AQ011)", async () => {
    const other = await freshDatabase();
    const check = selfCheck0007();
    const c = await other.rolePool("migrator", { max: 1 }).connect();
    const swap = (to: string) =>
      `ALTER TABLE authority_lease DROP CONSTRAINT authority_lease_epoch_key, ADD CONSTRAINT authority_lease_epoch_key ${to}`;
    try {
      await c.query(check); // the real schema passes
      for (const [what, ddl] of [
        ["deferrable", swap("UNIQUE (game, epoch) DEFERRABLE INITIALLY IMMEDIATE")],
        ["initially deferred", swap("UNIQUE (game, epoch) DEFERRABLE INITIALLY DEFERRED")],
        ["reordered columns", swap("UNIQUE (epoch, game)")],
        ["a different column", swap("UNIQUE (game, holder)")],
        ["an INCLUDE column", swap("UNIQUE (game, epoch) INCLUDE (holder)")],
        ["missing", "ALTER TABLE authority_lease DROP CONSTRAINT authority_lease_epoch_key"],
        [
          "primary key changed",
          "ALTER TABLE authority_lease DROP CONSTRAINT authority_lease_pkey, ADD PRIMARY KEY (game, epoch)",
        ],
      ] as const) {
        await c.query("BEGIN");
        try {
          await c.query(ddl);
          const code = await c.query(check).then(
            () => "ok",
            (e: unknown) => sqlState(e) ?? "no-sqlstate",
          );
          expect(code, what).toBe("AQ011");
        } finally {
          await c.query("ROLLBACK");
        }
      }
      await c.query(check); // every variant was rolled back
    } finally {
      c.release();
      await other.drop();
    }
  }, 60_000);

  it("an epoch change waits for an open FOR KEY SHARE fence; non-key updates still do not", async () => {
    const other = await freshDatabase();
    let fence: PoolClient | null = null;
    try {
      const admin = other.pool({ max: 1 });
      const fencePool = other.rolePool("app", { max: 1, idleInTransactionMs: 30_000 });
      const direct = other.rolePool("app", { max: 1, lockTimeoutMs: 500 });
      // Epoch 5 by five audited acquisitions (migration 0008 accepts no other epoch change).
      for (let e = 1n; e <= 5n; e += 1n) expect(await takeLease(admin, "p89d3-a")).toBe(e);
      const code = (sql: string) =>
        direct.query(sql).then(
          () => "ok",
          (e: unknown) => sqlState(e) ?? "no-sqlstate",
        );
      const epoch = async () =>
        (await admin.query("SELECT epoch::text AS e FROM authority_lease WHERE game = 'aquadive'"))
          .rows[0].e as string;

      fence = await fencePool.connect();
      await fence.query("BEGIN");
      const f = await fence.query(
        `SELECT 1 FROM authority_lease
          WHERE game = 'aquadive' AND epoch = 5 AND expires_at > now() FOR KEY SHARE`,
      );
      expect(f.rowCount).toBe(1);
      // Key changes (any new epoch value, by the runtime role, with or without other columns):
      // the FOR UPDATE row lock conflicts with the fence → lock_timeout.
      for (const sql of [
        "UPDATE authority_lease SET epoch = epoch + 1 WHERE game = 'aquadive'",
        "UPDATE authority_lease SET epoch = 4 WHERE game = 'aquadive'",
        `UPDATE authority_lease SET holder = 'p89d3-b', epoch = epoch + 1, renewals = renewals + 1,
                expires_at = now() + interval '1 hour' WHERE game = 'aquadive'`,
      ]) {
        expect(await code(sql), sql).toBe("55P03");
      }
      expect(await epoch()).toBe("5");
      // Non-key updates do not wait (as before 0007): a renewal, and an unchanged epoch value.
      expect(
        await code(
          "UPDATE authority_lease SET renewals = renewals + 1, expires_at = now() + interval '1 hour' WHERE game = 'aquadive'",
        ),
      ).toBe("ok");
      expect(await code("UPDATE authority_lease SET epoch = epoch WHERE game = 'aquadive'")).toBe(
        "ok",
      );
      // The fence survives the renewal's new row version: the epoch change still waits.
      expect(
        await code("UPDATE authority_lease SET epoch = epoch + 1 WHERE game = 'aquadive'"),
      ).toBe("55P03");
      // OD-H2 (closed by migration 0008): a holder-only change is non-key, so it does not wait on
      // the fence, but the transition guard refuses it (AQ040).
      expect(
        await code("UPDATE authority_lease SET holder = 'p89d3-x' WHERE game = 'aquadive'"),
      ).toBe("AQ040");
      await fence.query("COMMIT");
      fence.release();
      fence = null;
      // Once no fenced transaction is open, the epoch no longer waits. A bare bump is still refused
      // by the transition guard (AQ040), a well-formed acquisition without its audit row by the
      // deferred audit check at COMMIT (AQ041); only the audited acquisition moves the epoch.
      expect(
        await code("UPDATE authority_lease SET epoch = epoch + 1 WHERE game = 'aquadive'"),
      ).toBe("AQ040");
      expect(await txTrace(direct, [acquireSql("p89d3-b")])).toEqual(["ok", "AQ041"]);
      expect(await epoch()).toBe("5");
      expect(await takeLease(direct, "p89d3-b")).toBe(6n);
      expect(await epoch()).toBe("6");
    } finally {
      if (fence !== null) {
        await fence.query("ROLLBACK").catch(() => undefined);
        fence.release();
      }
      await other.drop();
    }
  }, 60_000);
});

const LEASE_TRIGGERS = `
  SELECT t.tgname, p.proname, t.tgtype::int AS tgtype, t.tgenabled::text AS enabled,
         t.tgconstraint <> 0 AS is_constraint, t.tgdeferrable, t.tginitdeferred
    FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
   WHERE t.tgrelid = 'authority_lease'::regclass AND NOT t.tgisinternal
   ORDER BY t.tgname`;

describePg("P8-9d-4 migration 0008: lease transitions and the acquisition audit", () => {
  it("catalog: four lease triggers, two guard functions (runtime role only), the partial audit index", async () => {
    const plain = {
      enabled: "O",
      is_constraint: false,
      tgdeferrable: false,
      tginitdeferred: false,
    };
    expect((await probe.query(LEASE_TRIGGERS)).rows).toEqual([
      {
        tgname: "authority_lease_acquisition_audit",
        proname: "lease_acquisition_audited",
        tgtype: 17,
        enabled: "O",
        is_constraint: true,
        tgdeferrable: true,
        tginitdeferred: true,
      },
      {
        tgname: "authority_lease_no_insert_delete",
        proname: "lease_transition_guard",
        tgtype: 13,
        ...plain,
      },
      { tgname: "authority_lease_no_truncate", proname: "append_only", tgtype: 34, ...plain },
      {
        tgname: "authority_lease_transition",
        proname: "lease_transition_guard",
        tgtype: 17,
        ...plain,
      },
    ]);
    const fns = await probe.query(
      `SELECT p.proname, p.prosecdef, p.proconfig,
              has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
              has_function_privilege('aquadive_app', p.oid, 'EXECUTE') AS app_exec,
              has_function_privilege('aquadive_reader', p.oid, 'EXECUTE') AS reader_exec
         FROM pg_proc p WHERE p.proname IN ('lease_transition_guard', 'lease_acquisition_audited')
        ORDER BY p.proname`,
    );
    const fn = {
      prosecdef: false,
      proconfig: ["search_path=pg_catalog, pg_temp"],
      public_exec: false,
      app_exec: true,
      reader_exec: false,
    };
    expect(fns.rows).toEqual([
      { proname: "lease_acquisition_audited", ...fn },
      { proname: "lease_transition_guard", ...fn },
    ]);
    const idx = await probe.query(
      `SELECT pg_get_indexdef(i.indexrelid) AS def, i.indisunique, i.indisvalid
         FROM pg_index i WHERE i.indexrelid = 'audit_log_acquired_epoch_idx'::regclass`,
    );
    expect(idx.rows).toEqual([
      {
        def: "CREATE INDEX audit_log_acquired_epoch_idx ON public.audit_log USING btree (write_epoch) WHERE (action = 'authority.acquired'::text)",
        indisunique: false,
        indisvalid: true,
      },
    ]);
    const f = readMigrations(MIGRATIONS).find((m) => m.version === "0008_p8_9d_lease_integrity")!;
    const rec = await probe.query("SELECT sha256 FROM schema_migrations WHERE version = $1", [
      f.version,
    ]);
    expect(rec.rows).toEqual([{ sha256: f.sha256 }]);
  });

  it("refuses every transition but an audited acquisition, a renewal, a release or a no-op (AQ040 / AQ041)", async () => {
    const other = await freshDatabase();
    try {
      const admin = other.pool({ max: 1 });
      const app = other.rolePool("app", { max: 1 });
      const code = (pool: Pool, sql: string) =>
        pool.query(sql).then(
          () => "ok",
          (e: unknown) => sqlState(e) ?? "no-sqlstate",
        );
      const row = async () =>
        (await admin.query("SELECT to_jsonb(l) AS l FROM authority_lease l")).rows[0].l as Record<
          string,
          unknown
        >;
      const acquiredAudits = async () =>
        (
          await admin.query(
            `SELECT actor, subject, write_epoch::text AS e FROM audit_log
              WHERE action = 'authority.acquired' ORDER BY id`,
          )
        ).rows;

      // The never-acquired lease (epoch 0, no holder, '-infinity') cannot be renewed into life.
      expect(
        await code(
          app,
          "UPDATE authority_lease SET renewals = renewals + 1, expires_at = now() + interval '1 hour'",
        ),
      ).toBe("AQ040");
      // Positive control: lease.ts tryAcquire's audited acquisition, by the runtime role.
      expect(await takeLease(app, "g-a")).toBe(1n);
      expect(await acquiredAudits()).toEqual([{ actor: "g-a", subject: "aquadive", e: "1" }]);
      const held = await row();
      expect(held).toMatchObject({ holder: "g-a", epoch: 1, renewals: 1 });

      // Statement-time refusals by the transition guard (AQ040), for the runtime role AND the
      // superuser (the guard is a trigger, not a privilege). An acquisition that names the
      // superuser's own login already fails the holder_login CHECK (migration 0011).
      const set = (s: string) => `UPDATE authority_lease SET ${s} WHERE game = 'aquadive'`;
      const hour = "expires_at = now() + interval '1 hour'";
      for (const [what, sql] of [
        ["epoch regression", set("epoch = epoch - 1")],
        ["epoch regression shaped as an acquisition", acquireSql("g-b", "epoch - 1")],
        ["unapproved epoch transition: a jump of two", acquireSql("g-b", "epoch + 2")],
        ["unapproved epoch transition: a bare bump", set("epoch = epoch + 1")],
        ["acquisition without renewals + 1", acquireSql("g-b", "epoch + 1", "renewals")],
        ["acquisition with renewals + 2", acquireSql("g-b", "epoch + 1", "renewals + 2")],
        [
          "acquisition without a holder",
          set(
            `holder = NULL, epoch = epoch + 1, renewals = renewals + 1, acquired_at = now(), ${hour}`,
          ),
        ],
        [
          "acquisition without an acquisition time",
          set(
            `holder = 'g-b', epoch = epoch + 1, renewals = renewals + 1, acquired_at = NULL, ${hour}`,
          ),
        ],
        [
          "acquisition with an infinite expiry",
          set(
            "holder = 'g-b', epoch = epoch + 1, renewals = renewals + 1, acquired_at = now(), expires_at = 'infinity'",
          ),
        ],
        ["holder-only substitution", set("holder = 'g-x'")],
        [
          "holder substitution shaped as a renewal",
          set(`holder = 'g-x', renewals = renewals + 1, ${hour}`),
        ],
        ["acquisition time rewritten", set("acquired_at = now() - interval '1 day'")],
        ["malformed renewal: counter + 2", set(`renewals = renewals + 2, ${hour}`)],
        ["malformed renewal: counter decreased", set(`renewals = renewals - 1, ${hour}`)],
        [
          "malformed renewal: expiry moved without the counter",
          set("expires_at = now() + interval '2 hours'"),
        ],
        [
          "malformed renewal: infinite expiry",
          set("renewals = renewals + 1, expires_at = 'infinity'"),
        ],
        [
          "invalid release: also moves the counter",
          set("renewals = renewals + 1, expires_at = '-infinity'"),
        ],
        ["invalid release: also drops the holder", set("holder = NULL, expires_at = '-infinity'")],
        [
          "invalid release: also moves the epoch",
          set("epoch = epoch - 1, expires_at = '-infinity'"),
        ],
      ] as const) {
        expect([what, await code(app, sql)]).toEqual([what, "AQ040"]);
        expect([what, await code(admin, sql)]).toEqual([
          what,
          sql.includes("session_user") ? "23514" : "AQ040",
        ]);
      }
      // An audit row does not make an unapproved transition legal: refused at the statement.
      expect(await txTrace(app, [acquireSql("g-b", "epoch + 2"), auditSql("g-b", 3)])).toEqual([
        "AQ040",
      ]);
      // The single lease row: never re-created, deleted, truncated or renamed (runtime role: no
      // privilege at all; superuser: the guard).
      for (const [what, sql, appCode, adminCode] of [
        [
          "a second lease row",
          "INSERT INTO authority_lease (game, epoch, expires_at) VALUES ('other', 0, now())",
          "42501",
          "AQ040",
        ],
        ["the lease row deleted", "DELETE FROM authority_lease", "42501", "AQ040"],
        ["the lease table truncated", "TRUNCATE authority_lease", "42501", "AQ002"],
        ["the game identity changed", set("game = 'other'"), "42501", "AQ040"],
      ] as const) {
        expect([what, await code(app, sql)]).toEqual([what, appCode]);
        expect([what, await code(admin, sql)]).toEqual([what, adminCode]);
      }
      expect(await row()).toEqual(held);

      // Commit-time refusals by the deferred acquisition-audit check (AQ041): each UPDATE is a
      // well-formed acquisition (the guard lets it through), its audit row is missing or wrong.
      for (const [what, statements] of [
        ["no acquisition audit", [acquireSql("g-b")]],
        ["audit by another actor", [acquireSql("g-b"), auditSql("g-z", 2)]],
        ["audit for another subject", [acquireSql("g-b"), auditSql("g-b", 2, "other")]],
        [
          "audit at the previous epoch (before the acquisition)",
          [auditSql("g-b", 1), acquireSql("g-b")],
        ],
        ["two acquisition audits", [acquireSql("g-b"), auditSql("g-b", 2), auditSql("g-b", 2)]],
        [
          "an audit row of another action",
          [
            acquireSql("g-b"),
            `INSERT INTO audit_log (actor, write_epoch, action, subject)
             VALUES ('g-b', 2, 'authority.released', 'aquadive')`,
          ],
        ],
        [
          "audit in a rolled-back savepoint",
          [acquireSql("g-b"), "SAVEPOINT s", auditSql("g-b", 2), "ROLLBACK TO SAVEPOINT s"],
        ],
        // Fail closed (d4-feas): the binding is to the TOP-LEVEL transaction id, so even a released
        // savepoint's row does not count. lease.ts writes no savepoint.
        [
          "audit in a released savepoint",
          [acquireSql("g-b"), "SAVEPOINT s", auditSql("g-b", 2), "RELEASE SAVEPOINT s"],
        ],
      ] as const) {
        expect([what, await txTrace(app, statements)]).toEqual([
          what,
          [...statements.map(() => "ok"), "AQ041"],
        ]);
      }
      // A superuser is no Authority slot: neither under its own login nor claiming a slot's.
      expect(await txTrace(admin, [acquireSql("g-b")])).toEqual(["23514"]);
      expect(
        await txTrace(admin, [acquireSql("g-b").replace("session_user", `'${ROLES.app}'`)]),
      ).toEqual(["AQ040"]);
      // An audit row for an epoch that is not the current one never gets written (fence, AQ001).
      expect(await txTrace(app, [acquireSql("g-b"), auditSql("g-b", 3)])).toEqual(["ok", "AQ001"]);
      expect(await row()).toEqual(held);
      expect(await acquiredAudits()).toEqual([{ actor: "g-a", subject: "aquadive", e: "1" }]);

      // Legal transitions (lease.ts's own statements) are accepted.
      expect(await code(app, set("epoch = epoch, holder = holder, renewals = renewals"))).toBe(
        "ok",
      );
      expect(
        await code(
          app,
          `UPDATE authority_lease SET ${hour}, renewals = renewals + 1
            WHERE game = 'aquadive' AND holder = 'g-a' AND epoch = 1`,
        ),
      ).toBe("ok");
      expect(
        await code(
          app,
          "UPDATE authority_lease SET expires_at = '-infinity' WHERE game = 'aquadive' AND holder = 'g-a' AND epoch = 1",
        ),
      ).toBe("ok");
      // A released lease cannot be renewed back to life …
      expect(await code(app, set(`renewals = renewals + 1, ${hour}`))).toBe("AQ040");
      // … only acquired again, audited.
      expect(await takeLease(app, "g-b")).toBe(2n);
      // renewals: acquisition 1, renewal 2, release 2, acquisition 3.
      expect(await row()).toMatchObject({ holder: "g-b", epoch: 2, renewals: 3 });
      expect(await acquiredAudits()).toEqual([
        { actor: "g-a", subject: "aquadive", e: "1" },
        { actor: "g-b", subject: "aquadive", e: "2" },
      ]);
    } finally {
      await other.drop();
    }
  }, 60_000);

  it("the self-check refuses a missing, extra, re-timed, narrowed or widened object (AQ011)", async () => {
    const other = await freshDatabase();
    const check = selfCheckOf("0008_p8_9d_lease_integrity");
    const c = await other.rolePool("migrator", { max: 1 }).connect();
    const recreate = (name: string, ddl: string) =>
      `DROP TRIGGER ${name} ON authority_lease; ${ddl}`;
    try {
      await c.query(check); // the real schema passes
      for (const [what, ddl] of [
        [
          "audit trigger missing",
          "DROP TRIGGER authority_lease_acquisition_audit ON authority_lease",
        ],
        ["transition guard missing", "DROP TRIGGER authority_lease_transition ON authority_lease"],
        [
          "insert/delete guard missing",
          "DROP TRIGGER authority_lease_no_insert_delete ON authority_lease",
        ],
        ["truncate guard missing", "DROP TRIGGER authority_lease_no_truncate ON authority_lease"],
        [
          "an extra trigger",
          "CREATE TRIGGER authority_lease_extra AFTER UPDATE ON authority_lease FOR EACH ROW EXECUTE FUNCTION lease_transition_guard()",
        ],
        [
          "the guard re-timed BEFORE",
          recreate(
            "authority_lease_transition",
            "CREATE TRIGGER authority_lease_transition BEFORE UPDATE ON authority_lease FOR EACH ROW EXECUTE FUNCTION lease_transition_guard()",
          ),
        ],
        [
          "the guard narrowed to UPDATE OF holder",
          recreate(
            "authority_lease_transition",
            "CREATE TRIGGER authority_lease_transition AFTER UPDATE OF holder ON authority_lease FOR EACH ROW EXECUTE FUNCTION lease_transition_guard()",
          ),
        ],
        [
          "the audit check made immediate",
          recreate(
            "authority_lease_acquisition_audit",
            "CREATE CONSTRAINT TRIGGER authority_lease_acquisition_audit AFTER UPDATE ON authority_lease DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW WHEN (OLD.epoch IS DISTINCT FROM NEW.epoch) EXECUTE FUNCTION lease_acquisition_audited()",
          ),
        ],
        [
          "the audit check without its WHEN clause",
          recreate(
            "authority_lease_acquisition_audit",
            "CREATE CONSTRAINT TRIGGER authority_lease_acquisition_audit AFTER UPDATE ON authority_lease DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION lease_acquisition_audited()",
          ),
        ],
        [
          "PUBLIC may execute the guard",
          "GRANT EXECUTE ON FUNCTION lease_transition_guard() TO PUBLIC",
        ],
        [
          "the audit check SECURITY DEFINER",
          "ALTER FUNCTION lease_acquisition_audited() SECURITY DEFINER",
        ],
        [
          "the guard's search_path changed",
          "ALTER FUNCTION lease_transition_guard() SET search_path = public",
        ],
        ["the audit index missing", "DROP INDEX audit_log_acquired_epoch_idx"],
        [
          "the audit index not partial",
          "DROP INDEX audit_log_acquired_epoch_idx; CREATE INDEX audit_log_acquired_epoch_idx ON audit_log (write_epoch)",
        ],
        [
          "the audit index on another column",
          "DROP INDEX audit_log_acquired_epoch_idx; CREATE INDEX audit_log_acquired_epoch_idx ON audit_log (actor) WHERE action = 'authority.acquired'",
        ],
        [
          "the 0007 key constraint missing",
          "ALTER TABLE authority_lease DROP CONSTRAINT authority_lease_epoch_key",
        ],
      ] as const) {
        await c.query("BEGIN");
        try {
          await c.query(ddl);
          const code = await c.query(check).then(
            () => "ok",
            (e: unknown) => sqlState(e) ?? "no-sqlstate",
          );
          expect(code, what).toBe("AQ011");
        } finally {
          await c.query("ROLLBACK");
        }
      }
      await c.query(check); // every variant was rolled back
    } finally {
      c.release();
      await other.drop();
    }
  }, 60_000);
});

describePg("P8-7 authority lease and fencing (real PostgreSQL)", () => {
  // Each case starts with a free lease (a previous case may have left one to lapse).
  beforeEach(freeLease, 10_000);

  it("concurrent acquisition: exactly one of 12 contenders becomes authority", async () => {
    const ks = Array.from({ length: 12 }, (_, i) => keeper(`race-${i}`));
    const won = await Promise.all(ks.map((k) => k.tryAcquire()));
    expect(won.filter(Boolean)).toHaveLength(1);
    const winner = ks[won.indexOf(true)]!;
    expect(winner.state).toBe("held");
    expect(await lease()).toEqual({ holder: winner.holder, epoch: winner.epoch!.toString() });
    for (const k of ks) if (k !== winner) expect(k.state).toBe("idle");
    // A live lease is not taken over.
    expect(await keeper("late").tryAcquire()).toBe(false);
    await winner.release();
  });

  it("lease expiration: a standby takes over only after seeing the lease unchanged for a TTL", async () => {
    const a = keeper("exp-a", { autoRenew: false }); // must lapse
    expect(await a.tryAcquire()).toBe(true);
    const b = keeper("exp-b");
    expect(await b.tryAcquire()).toBe(false); // first sight of (epoch, renewals)
    const firstSeen = performance.now();
    await waitExpired();
    const before = a.epoch!;
    expect(await b.acquire({ pollMs: 50 })).toBe(before + 1n);
    expect(performance.now() - firstSeen).toBeGreaterThanOrEqual(FAST.ttlMs);
    expect(b.state).toBe("held");
    const audit = await probe.query(
      "SELECT actor, write_epoch::text AS e, detail FROM audit_log WHERE action = 'authority.acquired' ORDER BY id DESC LIMIT 1",
    );
    expect(audit.rows[0]).toMatchObject({ actor: "exp-b", e: b.epoch!.toString() });
    expect(audit.rows[0].detail).toMatchObject({
      previousHolder: "exp-a",
      previousEpoch: before.toString(),
      takeover: "observed-stale",
    });
    await b.release();
  });

  it("renewal keeps the lease past its TTL; a release hands over at once", async () => {
    const a = keeper("renew-a", { autoRenew: true });
    expect(await a.tryAcquire()).toBe(true);
    // A standby polling all along never takes over a holder that keeps renewing.
    const watcher = keeper("renew-watch");
    const stop = new AbortController();
    const watching = watcher.acquire({ pollMs: 50, signal: stop.signal }).catch((e) => e);
    await sleep(FAST.ttlMs * 2.5);
    expect(watcher.state).toBe("idle");
    stop.abort();
    expect(await watching).toMatchObject({ code: "aborted" });
    expect(a.state).toBe("held");
    expect(a.canPublish()).toBe(true);
    expect(await keeper("renew-b").tryAcquire()).toBe(false);
    await a.release();
    expect(a.state).toBe("released");
    expect(a.canPublish()).toBe(false);
    const c = keeper("renew-c");
    expect(await c.tryAcquire()).toBe(true); // no TTL wait after a planned release
    await c.release();
  });

  it("stale fencing token: the database refuses the old epoch even when the local gate passes", async () => {
    const lost: LostReason[] = [];
    const a = keeper("stale-a", { now: frozen, onLost: (r) => lost.push(r) });
    expect(await a.tryAcquire()).toBe(true);
    await a.fenced((tx) =>
      tx.query(
        "INSERT INTO audit_log (actor, write_epoch, action) VALUES ($1, $2, 'test.before')",
        [tx.holder, tx.epoch.toString()],
      ),
    );
    await waitExpired();
    const b = keeper("stale-b");
    await b.acquire({ pollMs: 50 }); // polls: the WSL2 database clock can step back
    expect(a.canPublish()).toBe(true); // frozen clock: only the database knows
    await expect(
      a.fenced((tx) =>
        tx.query(
          "INSERT INTO audit_log (actor, write_epoch, action) VALUES ($1, $2, 'test.stale')",
          [tx.holder, tx.epoch.toString()],
        ),
      ),
    ).rejects.toMatchObject({ code: "lease-lost", reason: "fenced" });
    expect(a.state).toBe("lost");
    expect(lost).toEqual(["fenced"]);
    expect(a.canPublish()).toBe(false);
    // LOST is terminal: no re-acquisition by this keeper.
    await expect(a.tryAcquire()).rejects.toBeInstanceOf(LeaseLostError);
    const stale = await probe.query(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = 'test.stale'",
    );
    expect(stale.rows[0].n).toBe(0);
    await b.release();
  });

  it("the database fence (trigger) refuses a stale epoch even without the application's check", async () => {
    const a = keeper("trig-a", { autoRenew: false }); // must lapse
    expect(await a.tryAcquire()).toBe(true);
    const old = a.epoch! - 1n;
    // As the holder's own login, so that only the epoch (then only the expiry) can refuse.
    const app = db.rolePool("app", { max: 1 });
    const rogue = (pool: Pool, epoch: bigint) =>
      sqlCode(
        pool,
        "INSERT INTO audit_log (actor, write_epoch, action) VALUES ('rogue', $1, 'test.rogue')",
        [epoch.toString()],
      );
    expect(await rogue(app, old > 0n ? old : 999n)).toBe("AQ001");
    // And with the current epoch but an EXPIRED lease.
    await waitExpired();
    expect(await rogue(app, a.epoch!)).toBe("AQ001");
    a.close();
  });

  it("a fenced write in flight is ordered before a takeover (KEY SHARE vs FOR UPDATE)", async () => {
    const a = keeper("flight-a", { now: frozen }, { idleInTransactionMs: 15_000 }); // outlives the TTL
    expect(await a.tryAcquire()).toBe(true);
    const b = keeper("flight-b", {}, { lockTimeoutMs: 5_000 });
    expect(await b.tryAcquire()).toBe(false); // b starts observing
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let checked!: () => void;
    const passedCheck = new Promise<void>((r) => (checked = r));
    const write = a.fenced(async (tx) => {
      checked();
      await gate; // the authority stalls after its fence check, holding FOR KEY SHARE
      await tx.query(
        "INSERT INTO audit_log (actor, write_epoch, action) VALUES ($1, $2, 'test.inflight')",
        [tx.holder, tx.epoch.toString()],
      );
    });
    await passedCheck;
    await waitExpired();
    await sleep(FAST.ttlMs); // b's observation period has passed too
    let bDone = false;
    const takeover = b.tryAcquire().then((v) => ((bDone = true), v));
    await sleep(300);
    expect(bDone).toBe(false); // waits for the in-flight fenced transaction
    release();
    await write;
    expect(await takeover).toBe(true);
    const order = await probe.query(
      `SELECT action, write_epoch::text AS e FROM audit_log
        WHERE action IN ('test.inflight', 'authority.acquired') AND id >= (SELECT max(id) - 1 FROM audit_log)
        ORDER BY id`,
    );
    expect(order.rows).toEqual([
      { action: "test.inflight", e: a.epoch!.toString() },
      { action: "authority.acquired", e: b.epoch!.toString() },
    ]);
    // After the takeover, the old authority's next write is refused.
    await expect(a.fenced(async () => undefined)).rejects.toMatchObject({ reason: "fenced" });
    await b.release();
  });

  it("a paused authority's open transaction is aborted by the server; the standby takes over", async () => {
    const a = keeper("pause-a", { now: frozen }, { idleInTransactionMs: 800 });
    expect(await a.tryAcquire()).toBe(true);
    const b = keeper("pause-b");
    expect(await b.tryAcquire()).toBe(false); // b starts observing
    const write = a
      .fenced(async (tx) => {
        await sleep(2_500); // "paused" with an open transaction
        await tx.query(
          "INSERT INTO audit_log (actor, write_epoch, action) VALUES ($1, $2, 'test.paused')",
          [tx.holder, tx.epoch.toString()],
        );
      })
      .then(
        () => "committed",
        () => "refused",
      );
    await waitExpired();
    await sleep(FAST.ttlMs);
    const t0 = performance.now();
    expect(await b.tryAcquire()).toBe(true);
    expect(performance.now() - t0).toBeLessThan(1_500);
    expect(await write).toBe("refused");
    const n = await probe.query(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = 'test.paused'",
    );
    expect(n.rows[0].n).toBe(0);
    await b.release();
  });

  it("a refused renewal and a missed local deadline both self-fence (terminal)", async () => {
    const lost: LostReason[] = [];
    const a = keeper("dead-a", { now: frozen, onLost: (r) => lost.push(r) });
    expect(await a.tryAcquire()).toBe(true);
    await waitExpired();
    const b = keeper("dead-b");
    await b.acquire({ pollMs: 50 }); // polls: the WSL2 database clock can step back
    expect(await a.renewOnce()).toBe(false);
    expect([a.state, a.lostReason, lost]).toEqual(["lost", "renew-refused", ["renew-refused"]]);
    await b.release();

    let t = 0;
    const c = keeper("dead-c", { now: () => t });
    expect(await c.tryAcquire()).toBe(true);
    t = FAST.fenceAfterMs - 1;
    expect(c.canPublish()).toBe(true);
    t = FAST.fenceAfterMs; // e.g. the process wakes up from a pause
    expect(c.canPublish()).toBe(false);
    expect(c.lostReason).toBe("deadline-passed");
    expect(() => c.assertPublish()).toThrow(LeaseLostError);
    await expect(c.fenced(async () => undefined)).rejects.toBeInstanceOf(LeaseLostError);
    // A renewal reply cannot revive it.
    t = 0;
    expect(await c.renewOnce()).toBe(false);
    expect(c.state).toBe("lost");
  });

  it("a renewal sent late cannot extend the deadline beyond its send time", async () => {
    let t = 0;
    const a = keeper("late-a", { now: () => t });
    expect(await a.tryAcquire()).toBe(true);
    t = 500;
    const renewal = a.renewOnce(); // sent at 500 …
    t = 2_450; // … and the reply is read only at 2,450 (the process stalled meanwhile)
    expect(await renewal).toBe(true);
    expect(a.remainingMs()).toBe(50); // deadline = SEND time 500 + 2,000, not reply time + 2,000
    t = 2_499;
    expect(a.canPublish()).toBe(true);
    t = 2_500;
    expect(a.canPublish()).toBe(false);
  });

  it("P8-9 O-6: a guard that refuses leaves the lease row untouched and unlocked", async () => {
    await freeLease();
    const row = () => probe.query("SELECT * FROM authority_lease WHERE game = 'aquadive'");
    const before = (await row()).rows;
    let allowed = false;
    const a = keeper("guard-a", { mayAcquire: () => allowed });
    expect(await a.tryAcquire()).toBe(false);
    expect((await row()).rows).toEqual(before);
    await probe.query("SELECT 1 FROM authority_lease FOR UPDATE NOWAIT"); // no lock is left behind
    allowed = true;
    expect(await a.tryAcquire()).toBe(true);
    await a.release();
  });

  it("refuses inconsistent timings", () => {
    const p = db.pool({ max: 1 });
    expect(
      () =>
        new LeaseKeeper(p, p, { holder: "x", ttlMs: 1000, renewEveryMs: 500, fenceAfterMs: 1000 }),
    ).toThrow(RangeError);
    expect(() => new LeaseKeeper(p, p, { holder: "bad holder" })).toThrow(RangeError);
  });
});

afterAll(() => {
  for (const k of keepers) k.close();
});
