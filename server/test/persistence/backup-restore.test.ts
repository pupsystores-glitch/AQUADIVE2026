// P8-9 (README §45): is a dump of a database of migration 0014 (pg_dump -Fc), restored into a new
// database, the same database, and is it safe to go on with it? PLAY MONEY ONLY; loopback only.
//
// The checks of the helper itself run without PostgreSQL. Everything else needs the three variables of
// helpers/pg-backup.ts (skipped, not passed, without them) and must run ALONE on the private cluster:
// one test leaves a database open to PUBLIC for a moment, and then no AQUADIVE program may start.
//
// The programs of this and of older builds against such databases: build-compatibility.test.ts.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verifyIdentityDatabase } from "../../src/identity-runtime";
import { AQC } from "../../src/ledger/economy";
import { digestOf, grantKey } from "../../src/ledger/keys";
import { fingerprintOf } from "../../src/ledger/verification";
import { sqlState } from "../../src/persistence/db";
import { PgIdentityStore } from "../../src/persistence/identity-store";
import { LedgerReconciler } from "../../src/persistence/ledger-reconciler";
import { migrate, readMigrations } from "../../src/persistence/migrate";
import { PrivilegeMonitor } from "../../src/persistence/privilege-monitor";
import type { PolicyRuntime } from "../../src/persistence/privilege-policy";
import {
  assertLeastPrivilege,
  prepareDatabase,
  prepareSchema,
  ROLES,
  verifyAdvisoryPrivileges,
  verifyAuthoritySlots,
  verifyDatabaseIsolation,
} from "../../src/persistence/roles";
import {
  clearDiscrepancy,
  openDiscrepancies,
  PgVerificationRecorder,
} from "../../src/persistence/verification-records";
import { freshDatabase, MIGRATIONS, type TestDatabase } from "../helpers/pg";
import {
  addPlayers,
  addRound,
  asLogin,
  setLease,
  sqlCode,
  TEST_CURRENCY,
  txCode,
} from "../helpers/pg-ledger";
import {
  authorityOn,
  backupDirectory,
  contentsOf,
  definitionsOf,
  describeBackup,
  disposableTarget,
  dump,
  isCustomDump,
  objectsIn,
  redacted,
  restore,
  summaryOf,
  unpreparedDatabase,
  verifyLedger,
  type Contents,
} from "../helpers/pg-backup";

const NO_EVIDENCE = "admission refused: no valid ledger verification";
const VERIFIED = ["consistent full", "consistent incremental"];
const OK = expect.objectContaining({ status: "ok" }) as unknown;
const hex = () => randomBytes(32).toString("hex");
const files = readMigrations(MIGRATIONS);

describe("the backup helper (no PostgreSQL)", () => {
  const url = "postgres://admin:s3cr%2Ft@127.0.0.1:55432/aqd_t_0123456789ab";
  it("takes a disposable loopback database, and nothing else; the refusal names no part of the URL", () => {
    expect(disposableTarget(url)).toEqual({
      ...{ host: "127.0.0.1", port: "55432", user: "admin", password: "s3cr/t" },
      database: "aqd_t_0123456789ab",
    });
    for (const [from, to, why] of [
      ["127.0.0.1", "10.0.0.5", "host"],
      ["127.0.0.1", "db.example.com", "host"],
      ["aqd_t_0123456789ab", "aquadive", "name"],
      ["aqd_t_0123456789ab", "postgres", "name"],
      ["aqd_t_0123456789ab", "aqd_t_0123456789abc", "name"],
      ["aqd_t_0123456789ab", "aqd_t_0123456789ab?host=10.0.0.5", "options"],
      ["postgres:", "https:", "protocol"],
      [":s3cr%2Ft", "", "login"],
      [url, "s3cr/t", "url"],
    ] as const) {
      expect(() => disposableTarget(url.replace(from, to))).toThrow(
        new Error(`not a disposable test database: ${why}`),
      );
    }
  });

  it("removes a password in every form it can be printed in", () => {
    const said = `failed for ${url}: s3cr/t, s3cr%2Ft, postgresql://x:y@h/d`;
    expect(redacted(said, "s3cr/t")).toBe(
      "failed for postgres://<redacted>@127.0.0.1:55432/aqd_t_0123456789ab: " +
        "<redacted>, <redacted>, postgresql://<redacted>@h/d",
    );
  });

  it("a directory of dumps is private to one use and removed with its files", () => {
    const [a, b] = [backupDirectory(), backupDirectory()];
    expect(a.dir).not.toBe(b.dir);
    writeFileSync(a.file("x"), "x");
    a.dispose();
    a.dispose();
    expect([existsSync(a.dir), existsSync(b.dir)]).toEqual([false, true]);
    b.dispose();
  });
});

/** Applies, as aquadive_migrator, the migrations up to `last`. */
async function through(db: TestDatabase, last: string): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "aqd-backup-m-"));
  try {
    for (const { version } of files) {
      if (version <= last) {
        copyFileSync(join(MIGRATIONS, `${version}.sql`), join(dir, `${version}.sql`));
      }
    }
    await migrate(db.rolePool("migrator", { max: 1 }), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The statement's SQLSTATE and message, or "ok"; as `login`, in a transaction of its own. */
const attempt = (admin: Pool, login: typeof ROLES.app | typeof ROLES.appB, sql: string) =>
  asLogin(admin, login, (tx) => tx.query(sql)).then(
    () => "ok",
    (e: unknown) => `${sqlState(e)} ${(e as Error).message}`,
  );
/** A stake's transaction row alone: the rules of 0014 are asked before anything else is checked. */
const rawStake = (round: string, epoch: bigint, player: string, bet = randomUUID()) =>
  `INSERT INTO ledger_transactions (idempotency_key, digest, kind, player_id, currency, bet_id,
     round_number, authority_epoch, amount_minor, stake_minor, entry_count)
   VALUES ('stake:${bet}', '${"0".repeat(64)}', 'stake', '${player}', '${AQC}', '${bet}',
     ${round}, ${epoch}, 100, 100, 2)`;

/** What stands between each runtime login and its work; "pass": nothing. */
const RUNTIMES = ["app", "appB", "identity", "verifier", "recovery"] as const;
async function startChecks(db: TestDatabase) {
  const out: Record<string, string[]> = {};
  for (const role of RUNTIMES) {
    const pool = db.rolePool(role, { max: 1 });
    const found: string[] = [];
    const ask = async (name: string, check: () => Promise<unknown>) =>
      check().catch((e: unknown) => {
        const { detail, code } = e as { detail?: string; code?: string };
        found.push(`${name}: ${detail ?? code ?? (e as Error).name}`);
      });
    // As the programs ask them when they start.
    await ask("advisory", () => verifyAdvisoryPrivileges(pool, role));
    await ask("isolation", () => verifyDatabaseIsolation(pool));
    if (role === "app" || role === "appB") {
      await ask("least privilege", () => assertLeastPrivilege(pool));
      await ask("slots", () => verifyAuthoritySlots(pool));
    }
    if (role === "identity") await ask("identity", () => verifyIdentityDatabase(pool, files));
    const monitor = new PrivilegeMonitor(pool, { role, migrations: files } as PolicyRuntime);
    const o6 = await monitor.start();
    monitor.stop();
    if (o6.status === "drift") {
      found.push(...new Set(o6.drift.findings.map((f) => `O-6: ${f.reason}`)));
    } else if (o6.status !== "pass") found.push(`O-6: ${o6.detail}`);
    await pool.end();
    out[role] = found.length === 0 ? ["pass"] : found;
  }
  return out;
}
const ALL_PASS = Object.fromEntries(RUNTIMES.map((r) => [r, ["pass"]]));

const same = (a: Contents, b: Contents) => {
  // Table by table first: a difference is then readable.
  expect(Object.keys(b.rows)).toEqual(Object.keys(a.rows));
  for (const [table, rows] of Object.entries(a.rows)) {
    expect([table, b.rows[table]]).toEqual([table, rows]);
  }
  expect(b).toEqual(a);
};

const FINDING = (code: string) => {
  const findings = [{ code, currency: AQC, count: 1n, samples: [1n] }];
  return { outcome: "discrepancy" as const, fingerprint: fingerprintOf(findings), findings };
};

describeBackup("dump and restore of a database of migration 0014 (run alone)", () => {
  const dbs: TestDatabase[] = [];
  const closing: { close(): void }[] = [];
  let backups: ReturnType<typeof backupDirectory>;
  let original: TestDatabase;
  let admin: Pool;
  /** The original at each of the two dumps. */
  let clean: Contents;
  let found: Contents;
  let players: Record<"old" | "winner" | "loser" | "open1" | "open2" | "late" | "test", string>;
  let openBets: [string, string];
  /** The epoch of the newest evidence and of the open round in the first dump. */
  let epoch: bigint;

  /** A new, prepared, empty database with the contents of a dump. */
  async function restored(name: string): Promise<TestDatabase> {
    const db = await freshDatabase({ migrate: false });
    dbs.push(db);
    await restore(backups.file(name), db);
    return db;
  }
  async function authority(db: TestDatabase, slot: "app" | "appB", holder: string) {
    const a = await authorityOn(db, slot, holder);
    closing.push(a.lease);
    return a;
  }
  type Authority = Awaited<ReturnType<typeof authority>>;
  /** Registers a chain and admits its first round; `open` is what the scheduler sends next. */
  async function nextRound(a: Authority) {
    const [chainId, roundId] = [hex(), hex()];
    await a.rounds.registerChain({ chainId, chainLength: 100, fv: 1 });
    await a.rounds.ingest(chainId, [
      { seq: 1, tick: 0, type: "scheduler.started", round: null, firstOpeningTick: 240 },
      { seq: 2, tick: 240, type: "round.admitted", round: 1, roundId, chainIndex: 1 },
    ]);
    const open = { seq: 3, tick: 240, type: "round.betting", round: 1, roundId, closesAtTick: 540 };
    return {
      chainId,
      open: async () => (await a.rounds.ingest(chainId, [open])).refused?.reason ?? "opened",
    };
  }
  const numberOf = async (pool: Pool, chainId: string, round: number) =>
    BigInt(
      (
        await pool.query(
          "SELECT round_number::text AS n FROM rounds WHERE chain_id = $1 AND chain_round = $2",
          [chainId, round],
        )
      ).rows[0]!.n as string,
    );
  const consistent = async (db: TestDatabase) => {
    const r = await new LedgerReconciler(db.rolePool("auditor", { max: 1 })).run();
    expect([r.status, r.discrepancies]).toEqual(["consistent", []]);
  };

  beforeAll(async () => {
    backups = backupDirectory();
    original = await freshDatabase({ migrate: false });
    dbs.push(original);
    admin = original.pool({ max: 3 });

    // From before the holder-binding and the economy: grants without an epoch, one of 5.00 AQC.
    await through(original, "0010_p8_9_identity_revoke");
    await admin.query("INSERT INTO ledger_currencies VALUES ($1, 2, true), ($2, 2, true)", [
      ...[AQC, TEST_CURRENCY],
    ]);
    const [old, winner, loser, open1, open2, late, test] = await addPlayers(admin, 7);
    players = { old, winner, loser, open1, open2, late, test } as typeof players;
    for (const [playerId, currency] of [
      [players.old, AQC],
      [players.test, TEST_CURRENCY],
    ] as const) {
      const digest = digestOf({ kind: "grant", playerId, currency, amountMinor: 500n });
      const seq = `(SELECT seq FROM ledger_transactions WHERE player_id = '${playerId}')`;
      const system = `(SELECT id FROM ledger_accounts WHERE owner_kind = 'issuance' AND currency = '${currency}')`;
      const own = `(SELECT id FROM ledger_accounts WHERE player_id = '${playerId}')`;
      expect(
        await txCode(original.rolePool("app", { max: 1 }), [
          `INSERT INTO ledger_accounts (player_id, currency) VALUES ('${playerId}', '${currency}')`,
          `INSERT INTO ledger_transactions (idempotency_key, digest, kind, player_id, currency,
             amount_minor, entry_count)
           VALUES ('${grantKey(playerId)}', '${digest}', 'grant', '${playerId}', '${currency}', 500, 2)`,
          `INSERT INTO ledger_entries (tx_seq, leg, account_id, currency, amount_minor)
           VALUES (${seq}, 1, ${system}, '${currency}', -500), (${seq}, 2, ${own}, '${currency}', 500)`,
          `UPDATE ledger_accounts SET balance_minor = 500, ledger_seq = ${seq} WHERE id = ${own}`,
        ]),
      ).toBe("ok");
    }

    // From before the independent records: a discrepancy in the audit log, which 0013 imports.
    await through(original, "0012_p8_9_economy");
    const before = await authority(original, "app", "before-0013");
    const legacy = FINDING("digest-mismatch");
    await asLogin(admin, ROLES.app, (tx) =>
      tx.query(
        `INSERT INTO audit_log (actor, write_epoch, action, detail)
         VALUES ('before-0013', $1, 'reconciliation.discrepancy', $2)`,
        [
          before.epoch.toString(),
          JSON.stringify({
            fingerprint: legacy.fingerprint,
            findings: legacy.findings.map((f) => ({ ...f, count: "1", samples: ["1"] })),
          }),
        ],
      ),
    );
    await before.lease.release();
    await migrate(original.rolePool("migrator", { max: 1 }), MIGRATIONS);

    // It is cleared as the owner would, then two rounds: one played and settled, one open.
    const a = await authority(original, "app", "authority-a");
    epoch = a.epoch;
    expect(await verifyLedger(original, epoch)).toEqual(VERIFIED);
    const recovery = original.rolePool("recovery", { max: 1 });
    const { open, newestFull } = await openDiscrepancies(recovery);
    expect(open).toHaveLength(1);
    const { result, fingerprint } = open[0]!;
    const clearance = { result, fingerprint, cleanRun: newestFull!.run, approval: "OWNER-1" };
    expect(await clearDiscrepancy(recovery, clearance)).toMatchObject({ status: "cleared" });

    for (const playerId of [winner, loser, open1, open2] as string[]) {
      expect(await a.wallet.grantInitial({ playerId, authorityEpoch: epoch })).toEqual(OK);
    }
    const chainId = hex();
    const ids = [hex(), hex()];
    await a.rounds.registerChain({ chainId, chainLength: 100, fv: 1 });
    const ev = (seq: number, tick: number, type: string, round: number | null, f: object = {}) => ({
      ...{ seq, tick, type, round },
      ...f,
    });
    await a.rounds.ingest(chainId, [
      ev(1, 0, "scheduler.started", null, { firstOpeningTick: 240 }),
      ev(2, 240, "round.admitted", 1, { roundId: ids[0], chainIndex: 1 }),
      ev(3, 240, "round.betting", 1, { roundId: ids[0], closesAtTick: 540 }),
    ]);
    const stake = async (playerId: string, round: bigint, stakeMinor: bigint) => {
      const command = { betId: randomUUID(), playerId, currency: AQC, authorityEpoch: epoch };
      expect(await a.wallet.reserveStake({ ...command, stakeMinor, roundNumber: round })).toEqual(
        OK,
      );
      return command;
    };
    const first = await numberOf(admin, chainId, 1);
    const won = await stake(players.winner, first, 1_000n);
    const jackpot = await stake(players.winner, first, 200n);
    const returned = await stake(players.winner, first, 300n);
    const lost = await stake(players.loser, first, 99_500n);
    await a.rounds.ingest(chainId, [
      ev(4, 480, "round.admitted", 2, { roundId: ids[1], chainIndex: 2 }),
      ev(5, 540, "round.dive", 1),
      ev(6, 805, "round.crashed", 1, { crashAt: 1.4536530041616833, endsAtTick: 925 }),
      ev(7, 925, "round.ended", 1, { outcome: "crash", reveal: "deferred" }),
      ev(8, 925, "round.betting", 2, { roundId: ids[1], closesAtTick: 1225 }),
    ]);
    const seed = hex();
    await a.rounds.recordReveal(chainId, {
      ...{ schema: "aquadive.authority.reveal", version: 1, chainId, fv: 1, chainLength: 100 },
      ...{ round: 1, chainIndex: 1, seed, salt: hex() },
      previousLink: createHash("sha256").update(Buffer.from(seed, "hex")).digest("hex"),
    });
    expect(await a.wallet.settleWin({ ...won, kind: "cashout", payoutMinor: 1_450n })).toEqual(OK);
    expect(await a.wallet.settleWin({ ...jackpot, kind: "jackpot", payoutMinor: 9_000n })).toEqual(
      OK,
    );
    expect(await a.wallet.voidBet(returned)).toEqual(OK);
    expect(await a.wallet.settleLoss(lost)).toEqual(OK);
    expect(
      await a.wallet.replenish({
        ...{ playerId: players.loser, requestId: randomUUID(), authorityEpoch: epoch },
      }),
    ).toEqual(OK);
    const second = await numberOf(admin, chainId, 2);
    openBets = [
      (await stake(players.open1, second, 2_500n)).betId,
      (await stake(players.open2, second, 700n)).betId,
    ];

    // Identity: a session, one that was revoked, and a ticket.
    const identity = new PgIdentityStore(original.rolePool("identity", { max: 1 }));
    const guest = () => ({
      ...{ playerId: randomUUID(), sessionId: randomUUID(), tokenHash: randomBytes(32) },
      absoluteSeconds: 3_600,
    });
    const [here, gone] = [guest(), guest()];
    for (const g of [here, gone]) await identity.createGuest(g);
    expect(await identity.issueTicket(here.sessionId, randomBytes(32), 30, 600)).not.toBeNull();
    expect(await identity.revoke(gone.sessionId, "security")).toBe(true);

    // The newest evidence covers all of it. Then this Authority is gone without a release.
    expect(await verifyLedger(original, epoch)).toEqual(VERIFIED);
    a.lease.close();
    clean = await contentsOf(original);
    await dump(original, backups.file("clean"));
    same(clean, await contentsOf(original));

    // After the first dump: another slot takes over, one more grant, and two findings on record. The
    // second kind says that history itself was changed: nothing ever clears it (0013, D-3).
    const b = await authority(original, "appB", "authority-b");
    await b.rounds.recover();
    expect(
      await b.wallet.grantInitial({ playerId: players.late, authorityEpoch: b.epoch }),
    ).toEqual(OK);
    expect(await verifyLedger(original, b.epoch)).toEqual(VERIFIED);
    const verifier = original.rolePool("verifier", { max: 1 });
    for (const code of ["digest-mismatch", "history-chain-mismatch"]) {
      const recorder = new PgVerificationRecorder(verifier);
      await recorder.finish(await recorder.begin("full", b.epoch), FINDING(code));
    }
    b.lease.close();
    found = await contentsOf(original);
    await dump(original, backups.file("found"));
  }, 180_000);

  afterAll(async () => {
    for (const c of closing) c.close();
    await Promise.all(dbs.map((d) => d.drop()));
    backups?.dispose();
  }, 60_000);

  it("the original holds something in every table, and every kind of transaction, round and record", async () => {
    const empty = Object.entries(clean.rows).filter(([, rows]) => rows.length === 0);
    expect(empty).toEqual([]);
    const { rows } = await admin.query(
      `SELECT (SELECT array_agg(DISTINCT kind ORDER BY kind) FROM ledger_transactions) AS kinds,
              (SELECT count(*)::int FROM ledger_transactions WHERE idempotency_key ~ ':replenish:') AS replenished,
              (SELECT count(*)::int FROM ledger_transactions WHERE authority_epoch IS NULL) AS historical,
              (SELECT array_agg(state ORDER BY round_number) FROM rounds) AS rounds,
              (SELECT array_agg(outcome || ':' || (run_id IS NULL) ORDER BY id)
                 FROM verification_results) AS results`,
    );
    expect(rows[0]).toEqual({
      kinds: ["cashout", "grant", "jackpot", "loss", "stake", "void"],
      ...{ replenished: 1, historical: 2, rounds: ["ended", "interrupted"] },
      results: [
        "discrepancy:true",
        ...Array<string>(6).fill("consistent:false"),
        ...["discrepancy:false", "discrepancy:false"],
      ],
    });
    console.log(`original, first dump:  ${summaryOf(clean)}`);
    console.log(`original, second dump: ${summaryOf(found)}`);
  });

  it("into a prepared database: every row, sequence, object and privilege is the same", async () => {
    for (const [name, want] of [
      ["clean", clean],
      ["found", found],
    ] as const) {
      const db = await restored(name);
      const got = await contentsOf(db);
      same(want, got);
      expect(summaryOf(got)).toBe(summaryOf(want));
      console.log(`restored, ${name}: ${summaryOf(got)}`);
      const pool = db.pool({ max: 1 });
      const versions = await pool.query("SELECT version, sha256 FROM schema_migrations ORDER BY 1");
      expect(versions.rows).toEqual(files.map(({ version, sha256 }) => ({ version, sha256 })));
      const durable = await pool.query(
        `SELECT DISTINCT relpersistence FROM pg_class WHERE relnamespace = 'public'::regnamespace`,
      );
      expect(durable.rows).toEqual([{ relpersistence: "p" }]);
      await consistent(db);
      // A second opinion: the definitions as pg_dump itself writes them.
      const definitions = await definitionsOf(db);
      expect(definitions.length).toBeGreaterThan(50_000);
      expect(definitions).toBe(await definitionsOf(original));
    }
    // The next number of each sequence follows what was restored.
    const db = await restored("clean");
    const pool = db.pool({ max: 1 });
    const highest = async () =>
      (await pool.query("SELECT max(id) AS id FROM audit_log")).rows[0]!.id as string;
    const last = BigInt(await highest());
    await setLease(pool, epoch + 1n);
    expect(BigInt(await highest())).toBeGreaterThan(last);
    same(found, await contentsOf(original));
  }, 120_000);

  it("all five runtime logins accept the prepared copy; O-6 and A10 still see a change in it", async () => {
    const db = await restored("clean");
    expect(await startChecks(db)).toEqual(ALL_PASS);
    const pool = db.pool({ max: 1 });
    for (const [table, trigger] of [
      ["rounds", "rounds_opening_guard"],
      ["ledger_transactions", "ledger_transactions_stake_admission"],
      ["verification_results", "verification_results_append_only"],
    ]) {
      await pool.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
      const got = await startChecks(db);
      expect(Object.values(got)).toEqual(RUNTIMES.map(() => ["O-6: trigger-integrity"]));
      await pool.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
    }
    expect(await startChecks(db)).toEqual(ALL_PASS);
  }, 120_000);

  it("into an unprepared database: what the dump brings itself, and what only the preparation does", async () => {
    const db = await unpreparedDatabase();
    try {
      await restore(backups.file("clean"), db);
      const got = await contentsOf(db);
      const { access, ...others } = got.catalog;
      const { access: wanted, ...expected } = clean.catalog;
      expect(others).toEqual(expected);
      expect([got.rows, got.sequences]).toEqual([clean.rows, clean.sequences]);
      // Owners and privileges of the schema, tables, columns, sequences and functions are in the dump,
      // the hardened advisory-lock functions included. Of the database itself nothing is.
      const [missing, additional] = [
        wanted!.filter((e) => !access!.includes(e)),
        access!.filter((e) => !wanted!.includes(e)),
      ];
      expect([...missing, ...additional].filter((e) => !/ database current$/.test(e))).toEqual([]);
      expect(missing).toContain(`owner ${ROLES.migrator} database current`);
      expect(additional).toContain("grant PUBLIC CONNECT database current");

      // No program starts on it, and none passes on ANY database of the cluster while it is open.
      const drift = ["ownership", "privilege-excess", "read-excess", "privilege-missing"];
      const inCopy = ["isolation: designated-database", ...drift.map((d) => `O-6: ${d}`)];
      const elsewhere = ["isolation: foreign-database", "O-6: isolation"];
      expect(await startChecks(db)).toEqual({
        ...Object.fromEntries(RUNTIMES.map((role) => [role, inCopy])),
        identity: [inCopy[0], "identity: create", ...inCopy.slice(1)],
      });
      expect(await startChecks(original)).toEqual({
        ...Object.fromEntries(RUNTIMES.map((role) => [role, elsewhere])),
        identity: [elsewhere[0], "identity: foreign-database", elsewhere[1]],
      });

      const own = db.pool({ max: 1 });
      await prepareDatabase(own as never, db.name);
      await prepareSchema(own as never);
      same(clean, await contentsOf(db));
      expect(await startChecks(db)).toEqual(ALL_PASS);
    } finally {
      await db.drop();
    }
    expect(await startChecks(original)).toEqual(ALL_PASS);
  }, 120_000);

  it("no round and no stake before a new verification in the new epoch; accepted stakes are settled at once", async () => {
    const db = await restored("clean");
    const pool = db.pool({ max: 2 });
    const open = (
      await pool.query("SELECT round_number::text AS n FROM rounds WHERE state = 'betting'")
    ).rows as { n: string }[];
    expect(open).toHaveLength(1);
    // The old epoch: its lease has run out, and its evidence is worth nothing without it.
    expect(await attempt(pool, ROLES.app, rawStake(open[0]!.n, epoch, players.winner))).toMatch(
      /^AQ001 /,
    );

    const a = await authority(db, "appB", "after-restore");
    expect(a.epoch).toBe(epoch + 1n);
    const evidence = await pool.query(
      `SELECT DISTINCT v.authority_epoch::text AS epoch FROM verification_runs v
         JOIN verification_results r ON r.run_id = v.id WHERE r.outcome = 'consistent'`,
    );
    expect(evidence.rows).toEqual([{ epoch: epoch.toString() }]); // it came along, of the old epoch
    const stakes = async () => [
      await attempt(pool, ROLES.appB, rawStake(open[0]!.n, epoch, players.winner)),
      await attempt(pool, ROLES.appB, rawStake(open[0]!.n, a.epoch, players.winner)),
    ];
    expect(await stakes()).toEqual([
      expect.stringMatching(/^AQ001 /) as unknown,
      `AQ071 ${NO_EVIDENCE}`,
    ]);
    expect((await a.rounds.recover()).interrupted).toEqual([
      { roundNumber: open[0]!.n, fromState: "betting" },
    ]);
    const next = await nextRound(a);
    expect(await next.open()).toBe("database");
    const raw = `UPDATE rounds SET state = 'betting', opened_tick = 240, betting_closes_tick = 540,
                   write_epoch = ${a.epoch} WHERE chain_id = '${next.chainId}'`;
    expect(await attempt(pool, ROLES.appB, raw)).toBe(`AQ070 ${NO_EVIDENCE}`);

    // The two stakes that were open in the dump: settled without any verification, each once.
    const bet = (i: 0 | 1) => ({
      ...{ betId: openBets[i], playerId: i === 0 ? players.open1 : players.open2 },
      ...{ currency: AQC, authorityEpoch: a.epoch },
    });
    expect(await a.wallet.voidBet(bet(0))).toEqual(OK);
    expect(await a.wallet.settleLoss(bet(1))).toEqual(OK);
    expect(await a.wallet.voidBet(bet(0))).toMatchObject({ status: "replayed" });
    expect(await a.wallet.settleLoss(bet(0))).toMatchObject({ status: "already-settled" });
    expect(await a.wallet.balance(players.open1, AQC)).toMatchObject({
      balance: { balanceMinor: 100_000n },
    });
    expect(await a.wallet.balance(players.open2, AQC)).toMatchObject({
      balance: { balanceMinor: 99_300n },
    });
    // The 24 hours of a replenishment were restored with it.
    const again = { playerId: players.loser, requestId: randomUUID(), authorityEpoch: a.epoch };
    expect(await a.wallet.replenish(again)).toMatchObject({ status: "not-eligible" });

    expect(await next.open()).toBe("database");
    expect(await verifyLedger(db, a.epoch)).toEqual(VERIFIED);
    expect(await next.open()).toBe("opened");
    const roundNumber = await numberOf(pool, next.chainId, 1);
    expect(
      await a.wallet.reserveStake({
        ...{ betId: randomUUID(), playerId: players.winner, currency: AQC, stakeMinor: 100n },
        ...{ roundNumber, authorityEpoch: a.epoch },
      }),
    ).toEqual(OK);
    await consistent(db);
    await a.lease.release();
    same(found, await contentsOf(original));
  }, 120_000);

  it("open findings stay open and stop everything new; a permanent one cannot be cleared or removed", async () => {
    const db = await restored("found");
    const recovery = db.rolePool("recovery", { max: 1 });
    const before = await openDiscrepancies(recovery);
    expect(before).toEqual(await openDiscrepancies(original.rolePool("recovery", { max: 1 })));
    expect(before.open).toHaveLength(2);
    const [ordinary, permanent] = before.open as [(typeof before.open)[0], (typeof before.open)[0]];

    const a = await authority(db, "app", "after-findings");
    const next = await nextRound(a);
    expect(await verifyLedger(db, a.epoch)).toEqual(VERIFIED); // the ledger itself is in order
    expect(await next.open()).toBe("database");

    const { newestFull } = await openDiscrepancies(recovery);
    const clear = ({ result, fingerprint }: typeof ordinary, cleanRun = newestFull!.run) =>
      clearDiscrepancy(recovery, { result, fingerprint, cleanRun, approval: "OWNER-2" });
    expect(await clear(ordinary, before.newestFull!.run)).toEqual({
      ...{ status: "refused", reason: "rule" }, // evidence from before the restore clears nothing
    });
    expect(await clear(permanent)).toEqual({ status: "refused", reason: "rule" });
    expect(await clear(ordinary)).toMatchObject({ status: "cleared" });
    expect(await verifyLedger(db, a.epoch)).toEqual(VERIFIED);
    expect(await next.open()).toBe("database");

    const pool = db.pool({ max: 1 });
    for (const sql of [
      "DELETE FROM verification_results",
      "UPDATE verification_results SET outcome = 'incomplete'",
      "TRUNCATE verification_results CASCADE",
    ]) {
      for (const role of ["app", "verifier", "recovery"] as const) {
        const own = db.rolePool(role, { max: 1 });
        expect([role, sql, await sqlCode(own, sql)]).toEqual([role, sql, "42501"]);
        await own.end();
      }
      expect([sql, await sqlCode(pool, sql)]).toEqual([sql, "AQ002"]); // not even the owner's rights
    }
    expect((await openDiscrepancies(recovery)).open.map((o) => o.result)).toEqual([
      permanent.result,
    ]);
    await a.lease.release();
    same(found, await contentsOf(original));
  }, 120_000);

  it("LIMIT (B-2): a dump from before a finding does not know it; rounds open, and nothing in it says so", async () => {
    const db = await restored("clean");
    expect((await openDiscrepancies(db.rolePool("recovery", { max: 1 }))).open).toEqual([]);
    expect((await openDiscrepancies(original.rolePool("recovery", { max: 1 }))).open).toHaveLength(
      2,
    );
    const a = await authority(db, "app", "after-rollback");
    await a.rounds.recover();
    const next = await nextRound(a);
    expect(await verifyLedger(db, a.epoch)).toEqual(VERIFIED);
    expect(await next.open()).toBe("opened");
    // What was written after the dump is gone as well.
    expect(await a.wallet.balance(players.late, AQC)).toMatchObject({
      balance: { balanceMinor: 0n },
    });
    expect(await new PgWallet(original).balance(players.late)).toBe("100000");
    await a.lease.release();
  }, 120_000);

  it("LIMIT: until the lease in the dump has run out, its holder's login is still believed in the copy", async () => {
    // The lease of a real Authority runs for 5 s; here an hour, so that the case is certain.
    const db = await freshDatabase();
    dbs.push(db);
    const own = db.pool({ max: 2 });
    const [player] = (await addPlayers(own, 1)) as [string];
    await setLease(own, 1n);
    const round = (await addRound(own, 1n)).toString();
    await dump(db, backups.file("live"));
    const copy = await restored("live");
    const pool = copy.pool({ max: 2 });
    const trial = async (login: typeof ROLES.app | typeof ROLES.appB) =>
      attempt(pool, login, rawStake(round, 1n, player));
    // The rules of 0014 let it pass; it then fails only because this row has no entries (AQ031).
    expect(await trial(ROLES.app)).toMatch(/^AQ031 /);
    expect(await trial(ROLES.appB)).toMatch(/^AQ001 /);
    // Any new Authority begins a new epoch, and then the old one and its evidence are worth nothing.
    await setLease(pool, 2n);
    expect(await trial(ROLES.app)).toMatch(/^AQ001 /);
    expect(await attempt(pool, ROLES.app, rawStake(round, 2n, player))).toBe(
      `AQ071 ${NO_EVIDENCE}`,
    );
  }, 120_000);

  it("a dump taken while grants are written is one moment of the ledger", async () => {
    const db = await freshDatabase();
    dbs.push(db);
    const own = db.pool({ max: 2 });
    const ids = await addPlayers(own, 400);
    const a = await authority(db, "app", "busy");
    let written = 0;
    let stop = false;
    const writing = (async () => {
      while (!stop && ids.length > 0) {
        const playerId = ids.pop()!;
        expect(await a.wallet.grantInitial({ playerId, authorityEpoch: a.epoch })).toEqual(OK);
        written += 1;
      }
    })();
    while (written < 5) await new Promise((r) => setTimeout(r, 5));
    const before = written;
    await dump(db, backups.file("busy"));
    stop = true;
    const after = written;
    await writing;
    a.lease.close();
    const copy = await restored("busy");
    const count = await copy
      .pool({ max: 1 })
      .query("SELECT count(*)::int AS n FROM ledger_transactions");
    const n = count.rows[0]!.n as number;
    console.log(`grants: ${before} before the dump, ${n} in it, ${after} after it`);
    expect(after).toBeGreaterThan(before); // there was something to be torn apart
    expect(n).toBeGreaterThanOrEqual(before);
    expect(n).toBeLessThanOrEqual(after + 1);
    await consistent(copy);
  }, 120_000);

  it("the comparison itself: one changed value, object or privilege of any kind is seen", async () => {
    const db = await restored("clean");
    const pool = db.pool({ max: 1 });
    for (const [kind, change, undo] of [
      ["sequences", "SELECT nextval('audit_log_id_seq')", null],
      [
        "constraints",
        "ALTER TABLE rounds ADD CONSTRAINT x CHECK (true)",
        "ALTER TABLE rounds DROP CONSTRAINT x",
      ],
      ["indexes", "CREATE INDEX x ON rounds (state)", "DROP INDEX x"],
      [
        "triggers",
        "ALTER TABLE rounds DISABLE TRIGGER rounds_opening_guard",
        "ALTER TABLE rounds ENABLE TRIGGER rounds_opening_guard",
      ],
      ["functions", "ALTER FUNCTION append_only() SECURITY DEFINER", null],
      [
        "defaults",
        "ALTER TABLE sessions ALTER COLUMN token_hash SET DEFAULT ''",
        "ALTER TABLE sessions ALTER COLUMN token_hash DROP DEFAULT",
      ],
      [
        "table privileges",
        `GRANT DELETE ON rounds TO ${ROLES.app}`,
        `REVOKE DELETE ON rounds FROM ${ROLES.app}`,
      ],
      [
        "schema privileges",
        `GRANT CREATE ON SCHEMA public TO ${ROLES.app}`,
        `REVOKE CREATE ON SCHEMA public FROM ${ROLES.app}`,
      ],
      [
        "database privileges",
        `GRANT TEMPORARY ON DATABASE ${db.name} TO ${ROLES.app}`,
        `REVOKE TEMPORARY ON DATABASE ${db.name} FROM ${ROLES.app}`,
      ],
      ["persistence", "ALTER TABLE ws_tickets SET UNLOGGED", "ALTER TABLE ws_tickets SET LOGGED"],
      [
        "migrations",
        "UPDATE schema_migrations SET sha256 = repeat('0', 64) WHERE version LIKE '0014%'",
        null,
      ],
      ["rows", "INSERT INTO players (id, kind) VALUES (gen_random_uuid(), 'guest')", null],
    ] as const) {
      const before = await contentsOf(db);
      await pool.query(change);
      const after = await contentsOf(db);
      expect([kind, summaryOf(after) === summaryOf(before)]).toEqual([kind, false]);
      if (undo !== null) {
        await pool.query(undo);
        expect([kind, await contentsOf(db)]).toEqual([kind, before]);
      }
    }
    // What O-6 does not judge, such as a planner's cost, only pg_dump's own definitions show.
    const [contents, definitions] = [await contentsOf(db), await definitionsOf(db)];
    await pool.query("ALTER FUNCTION append_only() COST 7");
    expect(await contentsOf(db)).toEqual(contents);
    expect((await definitionsOf(db)) === definitions).toBe(false);
  }, 120_000);

  it("a damaged dump, a file or database in use: refused, nothing changed, nothing left, no password", async () => {
    const whole = readFileSync(backups.file("clean"));
    expect(isCustomDump(backups.file("clean"))).toBe(true);
    expect(whole.includes(decodeURIComponent(new URL(original.url).password))).toBe(false);
    writeFileSync(backups.file("half"), whole.subarray(0, Math.floor(whole.length / 2)));
    writeFileSync(backups.file("none"), "not a dump");
    const empty = await freshDatabase({ migrate: false });
    dbs.push(empty);
    const untouched = await contentsOf(empty);
    const failure = (work: Promise<unknown>) =>
      work.then(
        () => "ok",
        (e: unknown) => (e as Error).message,
      );
    for (const name of ["half", "none"]) {
      const said = await failure(restore(backups.file(name), empty));
      expect(said).toMatch(/^pg_restore failed \(1\): /);
      expect(said).not.toContain(decodeURIComponent(new URL(empty.url).password));
      expect(await objectsIn(empty)).toBe(0);
    }
    same(untouched, await contentsOf(empty));
    expect(await failure(restore(backups.file("missing"), empty))).toBe("no such dump file");
    expect(await failure(restore(backups.file("clean"), original))).toBe(
      "the target of a restore must be empty",
    );
    expect(await failure(dump(original, backups.file("clean")))).toBe(
      "the dump file exists already",
    );
    expect(readFileSync(backups.file("clean")).equals(whole)).toBe(true);
    // pg_dump itself fails (the directory does not exist): no file, no password.
    const said = await failure(dump(original, join(backups.dir, "no", "x.dump")));
    expect(said).toMatch(/^pg_dump failed \(1\): /);
    expect(said).not.toContain(decodeURIComponent(new URL(original.url).password));
    // The same dump still restores into the database that refused the damaged ones.
    await restore(backups.file("clean"), empty);
    same(clean, await contentsOf(empty));
    same(found, await contentsOf(original));
  }, 120_000);
});

/** A balance read as the superuser: the original has no Authority any more. */
class PgWallet {
  constructor(private readonly db: TestDatabase) {}
  async balance(playerId: string): Promise<string | null> {
    const pool = this.db.pool({ max: 1 });
    const r = await pool.query(
      "SELECT balance_minor::text AS b FROM ledger_accounts WHERE player_id = $1 AND currency = $2",
      [playerId, AQC],
    );
    return (r.rows[0]?.b as string | undefined) ?? null;
  }
}
