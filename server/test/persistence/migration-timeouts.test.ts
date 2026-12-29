// P8-9 migration reliability on PostgreSQL: migration 0011 blocked, from the baseline 0010, with the
// approved runtime limits (createPool's defaults, which `--migrate 1` uses: statement 5 s, lock
// 2 s). PLAY MONEY ONLY. Skipped (not passed) without AQUADIVE_PG_TEST_URL.
//
// The blocker is an administrator's open transaction that has read one table (ACCESS SHARE), as an
// ordinary reader or a dump would. 0011 needs ACCESS EXCLUSIVE:
//   at its beginning  on authority_lease, its first ALTER TABLE: nothing of 0011 has run yet;
//   midway            on ledger_transactions: authority_lease and audit_log are altered already and
//                     three functions replaced, in the still open transaction.
// The four concurrent runners with the migrator's stored limits (60 s / 10 s) are a separate
// fixture: lease.test.ts.
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";
import { expect, it } from "vitest";
import { migrate, readMigrations } from "../../src/persistence/migrate";
import {
  compareEntries,
  expectedEntries,
  POLICY_BEGIN,
  POLICY_SQL,
} from "../../src/persistence/privilege-policy";
import { describePg, freshDatabase, MIGRATIONS, sleep, type TestDatabase } from "../helpers/pg";

const BASELINE = "0010_p8_9_identity_revoke";
const RUNNER = "aqd-migration-timeout";
const FILES = readMigrations(MIGRATIONS);
const PENDING = FILES.map((f) => f.version).filter((v) => v > BASELINE);

const POINTS = [
  { point: "at the beginning of 0011", table: "authority_lease", held: [] },
  {
    point: "midway through 0011",
    table: "ledger_transactions",
    held: ["audit_log", "authority_lease"],
  },
] as const;

/** Everything a migration can change here: records, columns, ACLs, constraints, functions, triggers. */
const STATE = `
  SELECT 'record' AS kind, to_jsonb(m)::text AS what FROM schema_migrations m
  UNION ALL SELECT 'lease', to_jsonb(l)::text FROM authority_lease l
  UNION ALL SELECT 'relation', concat_ws(' ', c.relname, c.relkind, c.relacl::text)
    FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
  UNION ALL SELECT 'column', concat_ws(' ', c.relname, a.attnum, a.attname,
                                       a.atttypid::regtype, a.attnotnull, a.attacl::text)
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
   WHERE c.relnamespace = 'public'::regnamespace AND a.attnum > 0
  UNION ALL SELECT 'constraint', concat_ws(' ', conrelid::regclass, conname,
                                           pg_get_constraintdef(oid))
    FROM pg_constraint WHERE connamespace = 'public'::regnamespace
  UNION ALL SELECT 'function', concat_ws(' ', oid::regprocedure, proacl::text, md5(prosrc))
    FROM pg_proc WHERE pronamespace = 'public'::regnamespace
  UNION ALL SELECT 'trigger', pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal
  ORDER BY 1, 2`;

interface Blocked {
  readonly db: TestDatabase;
  readonly admin: Pool;
  readonly runner: Pool;
  readonly before: unknown[];
  /** The runner's session, seen waiting for the blocked table. */
  readonly pid: number;
  /** The migration's failure (or "applied"), and how long it ran. */
  readonly outcome: Promise<{ readonly result: unknown; readonly ms: number }>;
  unblock(): Promise<void>;
}

/** Runs `check` while the migrator waits for `table` in the middle of applying 0011. */
async function whileBlocked(
  { table, held }: (typeof POINTS)[number],
  check: (b: Blocked) => Promise<void>,
): Promise<void> {
  const db = await freshDatabase({ migrate: false });
  const dir = mkdtempSync(join(tmpdir(), "aqd-mig-timeout-"));
  let gate: PoolClient | null = null;
  try {
    for (const { version } of FILES) {
      if (version <= BASELINE) {
        copyFileSync(join(MIGRATIONS, `${version}.sql`), join(dir, `${version}.sql`));
      }
    }
    // The default limits, unchanged: this is what the test is about.
    const runner = db.rolePool("migrator", { max: 1, applicationName: RUNNER });
    expect((await migrate(runner, dir)).applied.at(-1)).toBe(BASELINE);
    const limits = `SELECT session_user::text AS login, current_setting('statement_timeout') AS s,
                           current_setting('lock_timeout') AS l, pg_backend_pid() AS pid`;
    const session = (await runner.query(limits)).rows[0] as { pid: number };
    expect(session).toMatchObject({ login: "aquadive_migrator", s: "5s", l: "2s" });

    const admin = db.pool({ max: 1 });
    const before = (await admin.query(STATE)).rows;
    // The blocker idles in its transaction longer than the default limit (2 s) allows.
    gate = await db.pool({ max: 1, idleInTransactionMs: 60_000 }).connect();
    await gate.query("BEGIN");
    await gate.query(`LOCK TABLE ${table} IN ACCESS SHARE MODE`);

    const t0 = performance.now();
    const outcome = migrate(runner, MIGRATIONS).then(
      () => ({ result: "applied" as unknown, ms: performance.now() - t0 }),
      (result: unknown) => ({ result, ms: performance.now() - t0 }),
    );
    // Seen waiting for exactly this table, and holding exactly the locks of this point of 0011.
    const locks = async (granted: boolean) =>
      (
        await admin.query(
          `SELECT relation::regclass::text AS t FROM pg_locks
            WHERE pid = $1 AND granted = $2 AND locktype = 'relation'
              AND mode = 'AccessExclusiveLock'
              AND relation IN ('authority_lease'::regclass, 'audit_log'::regclass,
                               'ledger_transactions'::regclass)
            ORDER BY 1`,
          [session.pid, granted],
        )
      ).rows.map((r) => r.t as string);
    const deadline = performance.now() + 1_500;
    while ((await locks(false)).length === 0 && performance.now() < deadline) await sleep(10);
    expect(await locks(false)).toEqual([table]);
    expect(await locks(true)).toEqual(held);

    const blocker = gate;
    await check({
      db,
      admin,
      runner,
      before,
      pid: session.pid,
      outcome,
      unblock: async () => void (await blocker.query("ROLLBACK")),
    });
  } finally {
    if (gate !== null) {
      await gate.query("ROLLBACK").catch(() => undefined);
      gate.release();
    }
    await db.drop();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Nothing of the failed run is left: catalog, records, locks, open transactions. */
async function expectRolledBack({ admin, before, pid }: Blocked): Promise<void> {
  expect((await admin.query(STATE)).rows).toEqual(before);
  const left = await admin.query(
    `SELECT (SELECT count(*)::int FROM pg_locks WHERE pid = $1) AS locks,
            (SELECT count(*)::int FROM pg_stat_activity
              WHERE pid = $1 AND state <> 'idle') AS busy`,
    [pid],
  );
  expect(left.rows).toEqual([{ locks: 0, busy: 0 }]);
}

/** An explicit new run applies the rest, and the result is the O-6 policy's. */
async function expectRetrySucceeds({ admin, runner }: Blocked): Promise<void> {
  expect((await migrate(runner, MIGRATIONS)).applied).toEqual(PENDING);
  const records = await admin.query("SELECT version, sha256 FROM schema_migrations ORDER BY 1");
  expect(records.rows).toEqual(FILES.map(({ version, sha256 }) => ({ version, sha256 })));
  const expected = expectedEntries({ role: "app", migrations: FILES });
  const catalog = await admin.connect();
  try {
    await catalog.query(POLICY_BEGIN(5_000));
    for (const part of ["access", "triggers", "functions", "constraints"] as const) {
      const found = compareEntries(await catalog.query(POLICY_SQL[part]), expected[part]);
      expect([part, found]).toEqual([part, []]);
    }
  } finally {
    await catalog.query("ROLLBACK").catch(() => undefined);
    catalog.release();
  }
  expect((await migrate(runner, MIGRATIONS)).applied).toEqual([]);
}

describePg("migration 0011 blocked from baseline 0010 (statement 5 s, lock 2 s)", () => {
  it.each(POINTS)(
    "$point: lock timeout 55P03, clean rollback, then an explicit retry succeeds",
    async (at) => {
      await whileBlocked(at, async (b) => {
        const { result, ms } = await b.outcome;
        expect(result).toMatchObject({ code: "55P03" });
        expect(ms).toBeGreaterThanOrEqual(1_900);
        expect(ms).toBeLessThan(5_000); // the lock limit, not the statement limit
        await expectRolledBack(b);
        // Still blocked: a second run fails the same way and leaves nothing either.
        await expect(migrate(b.runner, MIGRATIONS)).rejects.toMatchObject({ code: "55P03" });
        await expectRolledBack(b);
        await b.unblock();
        await expectRetrySucceeds(b);
        // The same session throughout: a lock timeout does not cost the connection.
        expect((await b.runner.query("SELECT pg_backend_pid() AS pid")).rows).toEqual([
          { pid: b.pid },
        ]);
      });
    },
    60_000,
  );

  it("midway through 0011 the session is terminated: migration-connection-lost, clean rollback, retry succeeds", async () => {
    await whileBlocked(POINTS[1], async (b) => {
      await b.admin.query("SELECT pg_terminate_backend($1, 5000)", [b.pid]);
      expect((await b.outcome).result).toMatchObject({
        name: "PersistenceError",
        code: "migration-connection-lost",
        message: expect.stringContaining("0011_p8_9_holder_binding"),
      });
      expect(b.runner.totalCount).toBe(0);
      await expectRolledBack(b);
      await b.unblock();
      await expectRetrySucceeds(b);
    });
  }, 60_000);
});
