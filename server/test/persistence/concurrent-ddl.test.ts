// P8-9 Checkpoint 3, A10: schema changes that really overlap the privilege checks (O-6), startup, a
// migration or a ledger unit, on PostgreSQL. PLAY MONEY ONLY. Skipped (not passed) unless
// AQUADIVE_PG_TEST_URL and AQUADIVE_PG_EXPECT_SYSTEM_ID name one and the same cluster.
//
// Cases 1 to 7 are the agreed strategy (README §40.2), 8 to 12 the consistent observation of the catalog
// (README §42). There are no timing loops: a change is committed between two named queries of a check, or
// while a session is SEEN waiting for a lock. Cases 2 and 3 passed once before that observation; now the
// check must refuse them. Every case has a disposable database of its own, always dropped, and one expected record, compared
// exactly. The verdict says what a pass means:
//   safe-refusal    the check, the startup or the change was refused;
//   correct-pass    it passed, and the state it describes was correct;
//   known-residual  it passed although the state was, or had just become, wrong; the next check must
//                   stop. Reproducing one is evidence for the owner's A10 decision, not its acceptance.
// Any other outcome fails. Observations are printed as `A10-OBS {json}`: fixed words, no names of
// logins, no URL. Roles and cluster settings are never changed.
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Client, type Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startIdentityRuntime } from "../../src/identity-runtime";
import { sqlState } from "../../src/persistence/db";
import { PgLedgerStore, type LedgerPool } from "../../src/persistence/ledger-store";
import { migrate, readMigrations } from "../../src/persistence/migrate";
import {
  authorityAction,
  PrivilegeMonitor,
  type PrivilegeDrift,
  type PrivilegeOutcome,
} from "../../src/persistence/privilege-monitor";
import {
  CATALOG_STAMP_SQL,
  expectedEntries,
  POLICY_MIGRATIONS_SQL,
  POLICY_SQL,
  type PolicyQuery,
} from "../../src/persistence/privilege-policy";
import { InternalLedgerWallet } from "../../src/settlement/internal-ledger-wallet";
import { buildServer, SERVER } from "../helpers/engine-build";
import { freshDatabase, MIGRATIONS, PG_URL, sleep, type TestDatabase } from "../helpers/pg";
import {
  addPlayers,
  addRound,
  ledgerDatabase,
  setLease,
  TEST_CURRENCY,
} from "../helpers/pg-ledger";

const EXPECT_SYSTEM_ID = process.env.AQUADIVE_PG_EXPECT_SYSTEM_ID ?? "";
const enabled = (url: string, systemId: string) => url !== "" && /^[0-9]{1,20}$/.test(systemId);
const describeA10 = enabled(PG_URL, EXPECT_SYSTEM_ID) ? describe : describe.skip;

const FILES = readMigrations(MIGRATIONS);
const TABLE = "ledger_entries";
const TRIGGER = "ledger_entries_guard";
/** The trigger as migration 0006 makes it. */
const CREATE = (condition = "", fn = "ledger_entries_guard", verb = "CREATE TRIGGER") =>
  `${verb} ${TRIGGER} BEFORE INSERT ON public.${TABLE} FOR EACH ROW${condition} EXECUTE FUNCTION ${fn}()`;
const DISABLE = `ALTER TABLE ${TABLE} DISABLE TRIGGER ${TRIGGER}`;

type Verdict = "safe-refusal" | "correct-pass" | "known-residual";
interface A10Case {
  readonly id: number;
  readonly title: string;
  /** Each step and its outcome, in order. */
  readonly expected: Readonly<Record<string, string>>;
  readonly verdicts: Readonly<Record<string, Verdict>>;
}

const CASES: readonly A10Case[] = [
  {
    id: 1,
    title: "a trigger is dropped and recreated identically during a check",
    expected: { during: "stop:catalog", next: "pass" },
    verdicts: { during: "safe-refusal", next: "correct-pass" },
  },
  {
    id: 2,
    title: "a trigger is disabled after the check's snapshot",
    expected: { during: "stop:trigger-integrity", next: "stop:trigger-integrity" },
    verdicts: { during: "safe-refusal", next: "safe-refusal" },
  },
  {
    id: 3,
    title: "two wrong trigger definitions combine into a correct one",
    expected: {
      firstState: "stop:trigger-integrity",
      during: "stop:trigger-integrity",
      next: "stop:trigger-integrity",
    },
    verdicts: { firstState: "safe-refusal", during: "safe-refusal", next: "safe-refusal" },
  },
  {
    id: 4,
    title: "a bad change between the startup checks",
    expected: { identity: "refused:trigger-integrity", authority: "refused:trigger-integrity" },
    verdicts: { identity: "safe-refusal", authority: "safe-refusal" },
  },
  {
    id: 5,
    title: "a migration is open but uncommitted, then rolls back",
    expected: { open: "pass", migration: "migration-connection-lost", afterRollback: "pass" },
    verdicts: { open: "correct-pass", migration: "safe-refusal", afterRollback: "correct-pass" },
  },
  {
    id: 6,
    title: "a migration is committed under a running monitor",
    expected: {
      data: "drain:migrations",
      structural: "stop:ownership+privilege-excess+read-excess",
    },
    verdicts: { data: "safe-refusal", structural: "safe-refusal" },
  },
  {
    id: 7,
    title: "a trigger is dropped while a ledger unit is open on its table",
    expected: {
      shortDrop: "55P03",
      firstUnit: "ok",
      guarded: "pass",
      secondUnit: "ok",
      longDrop: "dropped-after-commit",
      next: "stop:trigger-integrity",
    },
    verdicts: {
      shortDrop: "safe-refusal",
      firstUnit: "correct-pass",
      guarded: "correct-pass",
      secondUnit: "correct-pass",
      longDrop: "correct-pass",
      next: "safe-refusal",
    },
  },
  {
    id: 8,
    title: "two wrong constraints combine through swapped column names",
    expected: {
      firstState: "stop:constraint-integrity",
      // The columns' own grants moved with them; the check ends at that first query.
      during: "stop:privilege-excess+privilege-missing",
      next: "stop:privilege-excess+privilege-missing",
    },
    verdicts: { firstState: "safe-refusal", during: "safe-refusal", next: "safe-refusal" },
  },
  {
    id: 9,
    title: "an open advisory-lock function and an excess grant combine",
    expected: {
      firstState: "drain:advisory",
      during: "stop:privilege-excess",
      next: "stop:privilege-excess",
    },
    verdicts: { firstState: "safe-refusal", during: "safe-refusal", next: "safe-refusal" },
  },
  {
    id: 10,
    title: "the catalog changes during the check and during its repeat, and stays correct",
    expected: { before: "pass", once: "pass", twice: "unavailable:inconsistent", next: "pass" },
    verdicts: {
      before: "correct-pass",
      once: "correct-pass",
      twice: "safe-refusal",
      next: "correct-pass",
    },
  },
  {
    id: 11,
    title: "a trigger is disabled after the check's last observation",
    expected: { during: "pass", next: "stop:trigger-integrity" },
    verdicts: { during: "known-residual", next: "safe-refusal" },
  },
  {
    id: 12,
    title: "ledger units, ANALYZE and VACUUM during a check cause no repeat",
    expected: { during: "pass", checks: "1" },
    verdicts: { during: "correct-pass", checks: "correct-pass" },
  },
];

// ── Named points inside a check ─────────────────────────────────────────────────────────────────

const POINTS = new Map<string, string>([
  ...(Object.entries(POLICY_SQL) as [PolicyQuery, string][]).map(([name, sql]) => [sql, name]),
  [POLICY_MIGRATIONS_SQL, "migrations"],
  [CATALOG_STAMP_SQL, "stamp"],
] as [string, string][]);

/**
 * `pool` whose connections call `at(point, values)` before they send a statement and wait for it.
 * `point` is the policy query's name, or the statement itself. Everything else passes through.
 */
function observed(
  pool: { connect(): Promise<PoolClient> },
  at: (point: string, values: unknown[]) => Promise<void> | void,
): Pool {
  const connect = async () => {
    const client = await pool.connect();
    return new Proxy(client, {
      get(target, key) {
        if (key === "query") {
          return async (text: string, values?: unknown[]) => {
            await at(POINTS.get(text) ?? text, values ?? []);
            return target.query(text, values);
          };
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  return { connect } as unknown as Pool;
}

/** The response and every distinct reason, in alphabetical order. */
const labelOfDrift = (d: PrivilegeDrift) =>
  `${d.response}:${[...new Set(d.findings.map((f) => f.reason))].sort().join("+")}`;
function labelOf(outcome: PrivilegeOutcome): string {
  if (outcome.status === "drift") return labelOfDrift(outcome.drift);
  return outcome.status === "pass" ? "pass" : `unavailable:${outcome.detail}`;
}

/** A promise and its resolver. */
function gate() {
  let open = () => {};
  const passed = new Promise<void>((resolve) => (open = resolve));
  return { passed, open };
}

/** Polls an observation (never a duration) until it holds. */
async function seen<T>(what: string, probe: () => Promise<T | null>, ms = 10_000): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (performance.now() > end) throw new Error(`not observed: ${what}`);
    await sleep(10);
  }
}

describe("A10 without a database: the cases and the instrument", () => {
  it("runs only with a URL and the identifier of its cluster", () => {
    expect(enabled("", "7")).toBe(false);
    expect(enabled("postgres://127.0.0.1/x", "")).toBe(false);
    expect(enabled("postgres://127.0.0.1/x", "any")).toBe(false);
    expect(enabled("postgres://127.0.0.1/x", "7723720421706076952")).toBe(true);
  });

  it("holds the agreed cases; every step has an expected outcome and a verdict", () => {
    expect(CASES.map((c) => c.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    for (const c of CASES) expect(Object.keys(c.verdicts)).toEqual(Object.keys(c.expected));
    const residual = CASES.flatMap((c) =>
      Object.entries(c.verdicts).flatMap(([step, v]) =>
        v === "known-residual" ? [`${c.id}.${step}`] : [],
      ),
    );
    expect(residual).toEqual(["11.during"]);
    // Whatever passes wrongly once, or did before §42, must be stopped by the next check.
    for (const id of [2, 3, 8, 9, 11]) expect(CASES[id - 1]!.expected.next).toMatch(/^stop:/);
  });

  it("the trigger under test is one the policy pins, with exactly this definition", () => {
    const { triggers } = expectedEntries({ role: "app", migrations: FILES });
    const printed = CREATE().split(" EXECUTE FUNCTION ")[0]!;
    expect(triggers.filter((t) => t.includes(TRIGGER))).toEqual([
      `trigger O public.ledger_entries_guard - ${printed}`,
    ]);
  });

  it("the instrument waits before exactly the named statement and changes nothing", async () => {
    const log: string[] = [];
    const client = {
      query: async (text: string) => {
        log.push(`sent ${POINTS.get(text) ?? text}`);
        return { rows: [] };
      },
      release: () => log.push("released"),
    };
    const pool = observed({ connect: async () => client as unknown as PoolClient }, async (p) => {
      if (p === "triggers") {
        await sleep(5);
        log.push("changed");
      }
    });
    const c = await pool.connect();
    await c.query(POLICY_SQL.functions);
    await c.query(POLICY_SQL.triggers);
    c.release();
    expect(log).toEqual(["sent functions", "changed", "sent triggers", "released"]);
  });
});

// ── The cases on PostgreSQL ─────────────────────────────────────────────────────────────────────

describeA10("A10: concurrent schema changes on PostgreSQL", () => {
  const reported = new Set<number>();
  const databases: string[] = [];
  let tmp = "";

  async function withAdmin<T>(work: (c: Client) => Promise<T>): Promise<T> {
    const c = new Client({ connectionString: PG_URL, application_name: "aqd-a10-admin" });
    await c.connect();
    try {
      return await work(c);
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    const system = await withAdmin((c) =>
      c.query("SELECT system_identifier::text AS id FROM pg_control_system()"),
    );
    if (system.rows[0].id !== EXPECT_SYSTEM_ID) throw new Error("not the expected cluster");
    tmp = mkdtempSync(join(tmpdir(), "aqd-a10-"));
  });
  afterAll(async () => {
    if (tmp !== "") rmSync(tmp, { recursive: true, force: true });
    const left = await withAdmin((c) =>
      c.query("SELECT datname FROM pg_database WHERE datname = ANY ($1::text[])", [databases]),
    );
    expect(left.rows).toEqual([]);
  });

  /** `work` on a disposable database, dropped whatever happens. */
  async function on<D extends TestDatabase>(
    make: () => Promise<D>,
    work: (db: D, monitor: (pool?: Pool) => PrivilegeMonitor) => Promise<void>,
  ): Promise<void> {
    const db = await make();
    databases.push(db.name);
    const monitors: PrivilegeMonitor[] = [];
    try {
      await work(db, (pool = db.rolePool("app", { max: 1 })) => {
        const m = new PrivilegeMonitor(pool, { role: "app", migrations: FILES });
        monitors.push(m);
        return m;
      });
    } finally {
      for (const m of monitors) m.stop();
      await db.drop();
    }
  }

  /** Compares the whole record of a case and prints it. */
  function report(id: number, outcome: Record<string, string>, evidence: unknown): void {
    const c = CASES.find((x) => x.id === id)!;
    const matches = JSON.stringify(outcome) === JSON.stringify(c.expected);
    console.log(
      `A10-OBS ${JSON.stringify({ case: id, outcome, matches, verdicts: c.verdicts, evidence })}`,
    );
    expect(outcome).toEqual(c.expected);
    reported.add(id);
  }

  /**
   * One check of `db` with `change` committed after the snapshot (it is taken by the first query,
   * "stamp") and before the trigger query: by the owner, or by `as`; the first `times` times that the
   * trigger query comes. The check's transaction is seen open, with its snapshot, on both sides of
   * the change.
   */
  async function duringCheck(
    db: TestDatabase,
    monitor: (pool: Pool) => PrivilegeMonitor,
    change: string,
    { times = 1, as = db.rolePool("migrator", { max: 1 }) }: { times?: number; as?: Pool } = {},
  ) {
    const admin = db.pool({ max: 1 });
    const order: string[] = [];
    const open = async () =>
      (
        await admin.query(
          `SELECT pid, backend_xmin::text AS snapshot FROM pg_stat_activity
            WHERE datname = current_database() AND usename = 'aquadive_app'
              AND xact_start IS NOT NULL AND backend_xmin IS NOT NULL`,
        )
      ).rows as { pid: number; snapshot: string }[];
    let changes = 0;
    const m = monitor(
      observed(db.rolePool("app", { max: 1 }), async (point) => {
        if (point === "triggers" && changes < times) {
          const before = await open();
          expect(before).toHaveLength(1);
          await as.query(change);
          order.push("change committed");
          expect(await open()).toEqual(before);
          changes += 1;
        }
        order.push(point.startsWith("BEGIN") ? "begin" : (point.split(/\s/)[0] ?? point));
      }),
    );
    const during = await m.verifyNow();
    expect(changes).toBe(times);
    expect(order.indexOf("stamp")).toBeLessThan(order.indexOf("change committed"));
    /** Complete checks begun, the repeat included. */
    const checks = order.filter((point) => point === "session").length;
    return { m, during, order, checks };
  }

  it(`1: ${CASES[0]!.title}`, async () => {
    await on(freshDatabase, async (db, monitor) => {
      const change = `DROP TRIGGER ${TRIGGER} ON ${TABLE}; ${CREATE()}`;
      const { m, during, order } = await duringCheck(db, monitor, change);
      expect(during).toMatchObject({ drift: { confirmation: "immediate" } });
      expect(m.fresh()).toBe(false); // final for that process, although the schema is right
      const next = await monitor().verifyNow();
      report(1, { during: labelOf(during), next: labelOf(next) }, { order });
    });
  }, 60_000);

  it(`2: ${CASES[1]!.title}`, async () => {
    await on(freshDatabase, async (db, monitor) => {
      const { m, during, order, checks } = await duringCheck(db, monitor, DISABLE);
      expect([m.fresh(), checks]).toEqual([false, 2]); // refused by the repeat
      const next = await monitor().verifyNow();
      report(2, { during: labelOf(during), next: labelOf(next) }, { order });
    });
  }, 60_000);

  it(`3: ${CASES[2]!.title}`, async () => {
    await on(freshDatabase, async (db, monitor) => {
      const replace = "CREATE OR REPLACE TRIGGER";
      // Committed first: the right function, a definition that never fires.
      await db.pool({ max: 1 }).query(CREATE(" WHEN (false)", undefined, replace));
      const firstState = await monitor().verifyNow();
      // Committed during the check: the right definition, another function.
      const second = CREATE("", "append_only", replace);
      const { m, during, order, checks } = await duringCheck(db, monitor, second);
      expect([m.fresh(), checks]).toEqual([false, 2]);
      const next = await monitor().verifyNow();
      report(
        3,
        { firstState: labelOf(firstState), during: labelOf(during), next: labelOf(next) },
        { order },
      );
    });
  }, 60_000);

  it(`4: ${CASES[3]!.title}`, async () => {
    const dist = buildServer(tmp);
    const outcome: Record<string, string> = {};
    const evidence: unknown[] = [];
    /** Starts a runtime, disables the trigger while it is seen between two startup checks. */
    const startup = async (
      name: string,
      application: string,
      start: (db: TestDatabase) => Promise<string>,
    ) => {
      await on(freshDatabase, async (db) => {
        const locker = await db.pool({ max: 1, idleInTransactionMs: 60_000 }).connect();
        const admin = db.pool({ max: 1 });
        try {
          await locker.query("BEGIN");
          await locker.query("LOCK TABLE schema_migrations IN ACCESS EXCLUSIVE MODE");
          const { pid } = (await locker.query("SELECT pg_backend_pid() AS pid")).rows[0];
          const result = start(db);
          let ended: string | null = null;
          void result.then((r) => (ended = r));
          await seen(
            `${name} waiting for schema_migrations`,
            async () => {
              if (ended !== null) throw new Error(`${name} ended before it waited: ${ended}`);
              const r = await admin.query(
                `SELECT 1 FROM pg_stat_activity
                  WHERE datname = current_database() AND application_name = $1
                    AND $2::int = ANY (pg_blocking_pids(pid))`,
                [application, pid],
              );
              return r.rowCount === 1 ? true : null;
            },
            60_000,
          );
          await admin.query(DISABLE);
          await locker.query("ROLLBACK");
          outcome[name] = await result;
          evidence.push({ name, waitedAt: "schema_migrations", changedWhileWaiting: true });
        } finally {
          await locker.query("ROLLBACK").catch(() => undefined);
          locker.release();
        }
      });
    };

    await startup("identity", "aquadive-identity", (db) =>
      startIdentityRuntime({ databaseUrl: db.roleUrl("identity") }).then(
        async (runtime) => {
          await runtime.close();
          return "started";
        },
        (e: { stage?: string; detail?: string }) =>
          e.stage === "privileges" ? `refused:${e.detail}` : `other:${e.stage}:${e.detail}`,
      ),
    );
    let harness: ChildProcess | null = null;
    try {
      await startup("authority", "aquadive-data", (db) => {
        const proc = spawn(
          process.execPath,
          [join(SERVER, "dev", "authority-pg-dev.cjs"), "--port", "0", "--dist", dist],
          {
            cwd: SERVER,
            env: {
              ...process.env,
              NODE_ENV: "test",
              NODE_PATH: join(SERVER, "node_modules"),
              AQUADIVE_DATABASE_URL: db.roleUrl("app"),
            },
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          },
        );
        harness = proc;
        let out = "";
        let err = "";
        proc.stdout.on("data", (d) => (out += d));
        proc.stderr.on("data", (d) => (err += d));
        return new Promise((resolve) => {
          proc.once("error", () => resolve("other:spawn"));
          proc.once("close", (code) => {
            const line = /^\{"level":"fatal","msg":"startup refused".*\}$/m.exec(err)?.[0];
            const { stage, detail } = JSON.parse(line ?? "{}") as Record<string, string>;
            const refused = code === 2 && out === "" && stage === "privileges";
            resolve(refused ? `refused:${detail}` : `other:${code}:${stage}:${detail}`);
          });
        });
      });
    } finally {
      (harness as ChildProcess | null)?.kill("SIGKILL"); // no effect once it has ended
    }
    report(4, outcome, evidence);
  }, 300_000);

  /** The real migrations and one more, which exists only in this test's temporary directory. */
  function fixtureMigrations(sql: string): string {
    const dir = mkdtempSync(join(tmp, "migrations-"));
    for (const { version } of FILES) {
      copyFileSync(join(MIGRATIONS, `${version}.sql`), join(dir, `${version}.sql`));
    }
    writeFileSync(join(dir, `${FIXTURE}.sql`), sql);
    return dir;
  }
  const FIXTURE = "9999_a10_fixture";
  const STRUCTURAL = `CREATE TABLE a10_fixture (id int); ${DISABLE};`;

  it(`5: ${CASES[4]!.title}`, async () => {
    await on(freshDatabase, async (db, monitor) => {
      const admin = db.pool({ max: 1 });
      const applied = gate();
      const goOn = gate();
      // The real runner: its file has run, its record and its COMMIT have not been sent.
      const runner = db.rolePool("migrator", { max: 1, idleInTransactionMs: 60_000 });
      const migration = migrate(
        observed(runner, async (point, values) => {
          if (point.startsWith("INSERT INTO schema_migrations") && values[0] === FIXTURE) {
            applied.open();
            await goOn.passed;
          }
        }),
        fixtureMigrations(STRUCTURAL),
      ).then(
        () => "applied",
        (e: { code?: string }) => {
          applied.open(); // never wait for a runner that already failed
          return e.code ?? "no code";
        },
      );
      await applied.passed;
      const holder = async () =>
        (
          await admin.query(
            `SELECT a.pid, a.backend_xid::text AS xid FROM pg_stat_activity a JOIN pg_locks l USING (pid)
              WHERE a.datname = current_database() AND a.usename = 'aquadive_migrator'
                AND a.state = 'idle in transaction' AND l.granted
                AND l.relation = '${TABLE}'::regclass AND l.mode = 'ShareRowExclusiveLock'`,
          )
        ).rows as { pid: number; xid: string }[];
      try {
        const before = await holder();
        expect(before).toHaveLength(1);
        const open = await monitor().verifyNow();
        expect(await holder()).toEqual(before); // the same transaction, still open
        await admin.query("SELECT pg_terminate_backend($1, 5000)", [before[0]!.pid]);
        goOn.open();
        const failure = await migration;
        const afterRollback = await monitor().verifyNow();
        const records = await admin.query("SELECT count(*)::int AS n FROM schema_migrations");
        expect(records.rows).toEqual([{ n: FILES.length }]);
        report(
          5,
          { open: labelOf(open), migration: failure, afterRollback: labelOf(afterRollback) },
          { heldLock: "ShareRowExclusiveLock", sameTransactionBeforeAndAfter: true },
        );
      } finally {
        goOn.open();
        await migration;
      }
    });
  }, 60_000);

  it(`6: ${CASES[5]!.title}`, async () => {
    const outcome: Record<string, string> = {};
    const evidence: unknown[] = [];
    for (const [name, sql, findings] of [
      [
        "data",
        `INSERT INTO ledger_currencies (code, minor_exponent, is_play_money)
         VALUES ('${TEST_CURRENCY}', 2, true);`,
        ["migrations:null"],
      ],
      [
        "structural",
        STRUCTURAL,
        ["ownership:migrator", "privilege-excess:migrator", "read-excess:migrator"],
      ],
    ] as const) {
      await on(freshDatabase, async (db) => {
        const m = new PrivilegeMonitor(
          db.rolePool("app", { max: 1 }),
          { role: "app", migrations: FILES },
          { intervalMs: 2_000, deadlineMs: 2_000, tickMs: 50 },
        );
        try {
          const drift = new Promise<PrivilegeDrift>((resolve) => {
            m.subscribe((e) => {
              if (e.type === "drift") resolve(e.drift);
            });
          });
          expect(await m.start()).toEqual({ status: "pass" });
          const passes = m.stats().passes;
          const done = await migrate(db.rolePool("migrator", { max: 1 }), fixtureMigrations(sql));
          expect(done.applied).toEqual([FIXTURE]);
          const d = await Promise.race([
            drift,
            sleep(20_000).then(() => {
              throw new Error("the running monitor reported no drift");
            }),
          ]);
          expect(d.findings.map((f) => `${f.reason}:${f.role}`).sort()).toEqual(findings);
          // What a publishing Authority does about it.
          const action = authorityAction(
            { type: "drift", drift: d },
            { held: true, publishing: true },
          );
          expect(action).toBe(d.response);
          expect(m.fresh()).toBe(false);
          outcome[name] = labelOfDrift(d);
          evidence.push({ name, passesBefore: passes, confirmation: d.confirmation, action });
        } finally {
          m.stop();
        }
      });
    }
    report(6, outcome, evidence);
  }, 90_000);

  it(`7: ${CASES[6]!.title}`, async () => {
    await on(ledgerDatabase, async (db, monitor) => {
      await setLease(db.admin, 1n);
      const roundNumber = await addRound(db.admin, 1n);
      const [playerId] = (await addPlayers(db.admin, 1)) as [string];
      const app = db.rolePool("app", { max: 2, idleInTransactionMs: 60_000 });
      const own = { playerId, currency: TEST_CURRENCY, authorityEpoch: 1n };
      const granted = await new InternalLedgerWallet(new PgLedgerStore(app)).grant({
        ...own,
        amountMinor: 1_000n,
      });
      expect(granted.status).toBe("ok");
      const order: string[] = [];

      /** A real stake that has done everything but its COMMIT, and a drop seen waiting for it. */
      const unitAndDrop = async (name: string, lockTimeoutMs: number, dropFirst: boolean) => {
        const reached = gate();
        const commit = gate();
        const pool = observed(app, async (point) => {
          if (point !== "COMMIT") return;
          reached.open();
          await commit.passed;
        });
        const unit = new InternalLedgerWallet(new PgLedgerStore(pool as unknown as LedgerPool))
          .reserveStake({ ...own, betId: randomUUID(), stakeMinor: 10n, roundNumber })
          .then((r) => {
            reached.open();
            order.push(`${name} unit ${r.status}`);
            return r.status;
          });
        await reached.passed;
        const owner = db.rolePool("migrator", {
          max: 1,
          lockTimeoutMs,
          statementTimeoutMs: 30_000,
          applicationName: `aqd-a10-${name}`,
        });
        const drop = owner.query(`DROP TRIGGER ${TRIGGER} ON ${TABLE}`).then(
          () => "dropped",
          (e: unknown) => sqlState(e) ?? "no sqlstate",
        );
        const dropped = drop.then((r) => {
          order.push(`${name} drop ${r}`);
          return r;
        });
        try {
          await seen(`the ${name} drop waiting for the unit`, async () => {
            const r = await db.admin.query(
              `SELECT 1 FROM pg_stat_activity d JOIN pg_stat_activity u
                   ON u.pid = ANY (pg_blocking_pids(d.pid))
                WHERE d.application_name = $1 AND u.usename = 'aquadive_app'
                  AND u.datname = current_database()`,
              [`aqd-a10-${name}`],
            );
            return r.rowCount === 1 ? true : null;
          });
          if (dropFirst) await dropped;
        } finally {
          commit.open();
        }
        return { unit: await unit, drop: await dropped };
      };

      const first = await unitAndDrop("short", 1_500, true);
      const guarded = await monitor().verifyNow();
      const second = await unitAndDrop("long", 20_000, false);
      const next = await monitor().verifyNow();
      const inOrder = order.indexOf("long unit ok") < order.indexOf("long drop dropped");
      const stored = await db.admin.query(
        `SELECT count(*)::int AS stakes, (SELECT count(*)::int FROM ledger_entries e
                  JOIN ledger_transactions s ON s.seq = e.tx_seq WHERE s.kind = 'stake') AS legs
           FROM ledger_transactions WHERE kind = 'stake'`,
      );
      expect(stored.rows).toEqual([{ stakes: 2, legs: 4 }]);
      report(
        7,
        {
          shortDrop: first.drop,
          firstUnit: first.unit,
          guarded: labelOf(guarded),
          secondUnit: second.unit,
          longDrop: second.drop === "dropped" && inOrder ? "dropped-after-commit" : second.drop,
          next: labelOf(next),
        },
        { order },
      );
    });
  }, 90_000);

  /** Cases 8 and 9: `wrong` before the check, `change` (still wrong) during it. */
  const mixture = async (id: number, wrong: string, change: string) => {
    await on(freshDatabase, async (db, monitor) => {
      const admin = db.pool({ max: 1 });
      expect(await monitor().verifyNow()).toEqual({ status: "pass" });
      await admin.query(wrong);
      const firstState = await monitor().verifyNow();
      const { m, during, order, checks } = await duringCheck(db, monitor, change, { as: admin });
      expect([m.fresh(), checks]).toEqual([false, 2]); // the first check saw nothing wrong
      const next = await monitor().verifyNow();
      report(
        id,
        { firstState: labelOf(firstState), during: labelOf(during), next: labelOf(next) },
        { order },
      );
    });
  };

  it(`8: ${CASES[7]!.title}`, async () => {
    const name = "rounds_admitted_tick_check";
    await mixture(
      8,
      `ALTER TABLE rounds DROP CONSTRAINT ${name};
       ALTER TABLE rounds ADD CONSTRAINT ${name} CHECK (opened_tick >= 0)`,
      `ALTER TABLE rounds RENAME COLUMN admitted_tick TO x;
       ALTER TABLE rounds RENAME COLUMN opened_tick TO admitted_tick;
       ALTER TABLE rounds RENAME COLUMN x TO opened_tick`,
    );
  }, 60_000);

  it(`9: ${CASES[8]!.title}`, async () => {
    await mixture(
      9,
      "GRANT EXECUTE ON FUNCTION pg_catalog.pg_advisory_lock(bigint) TO PUBLIC",
      `REVOKE EXECUTE ON FUNCTION pg_catalog.pg_advisory_lock(bigint) FROM PUBLIC;
       GRANT DELETE ON rounds TO aquadive_app`,
    );
  }, 60_000);

  it(`10: ${CASES[9]!.title}`, async () => {
    await on(freshDatabase, async (db, monitor) => {
      // Disabled and enabled in one transaction: never wrong for anyone else, but another row version.
      const touch = `${DISABLE}; ${DISABLE.replace("DISABLE", "ENABLE")}`;
      const before = await monitor().verifyNow();
      const once = await duringCheck(db, monitor, touch);
      expect([once.m.fresh(), once.m.stats().passes, once.checks]).toEqual([true, 1, 2]);
      const twice = await duringCheck(db, monitor, touch, { times: 2 });
      expect([twice.m.fresh(), twice.m.stats().passes, twice.checks]).toEqual([false, 0, 2]);
      const next = await monitor().verifyNow();
      report(
        10,
        {
          before: labelOf(before),
          once: labelOf(once.during),
          twice: labelOf(twice.during),
          next: labelOf(next),
        },
        { once: once.order, twice: twice.order },
      );
    });
  }, 60_000);

  it(`11: ${CASES[10]!.title}`, async () => {
    await on(freshDatabase, async (db, monitor) => {
      const owner = db.rolePool("migrator", { max: 1 });
      const order: string[] = [];
      const m = monitor(
        observed(db.rolePool("app", { max: 1 }), async (point) => {
          // The last ROLLBACK: the second observation has answered.
          if (point === "ROLLBACK" && order.filter((p) => p === "stamp").length === 2) {
            await owner.query(DISABLE);
            order.push("change committed");
          }
          order.push(point.startsWith("BEGIN") ? "begin" : (point.split(/\s/)[0] ?? point));
        }),
      );
      const during = await m.verifyNow();
      expect(order.slice(-3)).toEqual(["stamp", "change committed", "ROLLBACK"]);
      const next = await m.verifyNow();
      expect(m.fresh()).toBe(false);
      report(11, { during: labelOf(during), next: labelOf(next) }, { order });
    });
  }, 60_000);

  it(`12: ${CASES[11]!.title}`, async () => {
    await on(ledgerDatabase, async (db) => {
      await setLease(db.admin, 1n);
      const roundNumber = await addRound(db.admin, 1n);
      const players = await addPlayers(db.admin, 5);
      const wallet = new InternalLedgerWallet(new PgLedgerStore(db.rolePool("app", { max: 1 })));
      const admin = db.pool({ max: 1 });
      const statuses: string[] = [];
      const work = async () => {
        for (const playerId of players) {
          const own = { playerId, currency: TEST_CURRENCY, authorityEpoch: 1n };
          const stake = { betId: randomUUID(), stakeMinor: 10n, roundNumber };
          statuses.push((await wallet.grant({ ...own, amountMinor: 1_000n })).status);
          statuses.push((await wallet.reserveStake({ ...own, ...stake })).status);
        }
        await admin.query("ANALYZE");
        // Without TRUNCATE false it also waits to cut empty pages off a catalog this check has read.
        await admin.query("VACUUM (TRUNCATE false)");
        await admin.query("CREATE TEMPORARY TABLE a10_temporary (id int)");
      };
      const order: string[] = [];
      const pool = db.rolePool("app", { max: 1, idleInTransactionMs: 60_000 });
      const m = new PrivilegeMonitor(
        observed(pool, async (point) => {
          if (point === "triggers") {
            await work();
            order.push("work committed");
          }
          order.push(point.startsWith("BEGIN") ? "begin" : (point.split(/\s/)[0] ?? point));
        }),
        { role: "app", migrations: FILES },
        // The work is part of the check's time here: the default 5 s are not what is tested.
        { deadlineMs: 20_000, intervalMs: 20_000 },
      );
      const during = await m.verifyNow();
      m.stop();
      expect(statuses).toEqual(players.flatMap(() => ["ok", "ok"]));
      const checks = String(order.filter((p) => p === "session").length);
      report(12, { during: labelOf(during), checks }, { order });
    });
  }, 60_000);

  it("all cases reported their expected record", () => {
    expect([...reported].sort((a, b) => a - b)).toEqual(CASES.map((c) => c.id));
  });
});
