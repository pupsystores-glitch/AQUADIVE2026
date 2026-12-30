// P8-9 Economy Stage B (prepared in Stage A, NOT RUN there): migration 0012 and AquaCoinWallet on a
// real PostgreSQL. Skipped without AQUADIVE_PG_TEST_URL. Every database is disposable.
//
// `verdict` runs direct SQL in one transaction that is ALWAYS rolled back, so the database's own
// rules are tested without the store's (economy.ts decides the same first).
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { AQC, INITIAL_GRANT_MINOR, REPLENISHMENT_MINOR } from "../../src/ledger/economy";
import { digestOf, grantKey, replenishKey } from "../../src/ledger/keys";
import { reconcile } from "../../src/ledger/reconcile";
import { createPool, sqlState } from "../../src/persistence/db";
import { LedgerReconciler } from "../../src/persistence/ledger-reconciler";
import { PgLedgerStore } from "../../src/persistence/ledger-store";
import { migrate, readMigrations } from "../../src/persistence/migrate";
import {
  checkPrivilegePolicy,
  type PrivilegeFinding,
} from "../../src/persistence/privilege-policy";
import { ROLES } from "../../src/persistence/roles";
import { AquaCoinWallet } from "../../src/settlement/internal-ledger-wallet";
import { describePg, freshDatabase, MIGRATIONS, sleep, type TestDatabase } from "../helpers/pg";
import {
  addPlayers,
  addRound,
  becomeLogin,
  commitProxy,
  ledgerDatabase,
  type LedgerTestDatabase,
  sqlCode,
  takeLease,
  TEST_CURRENCY,
  txCode,
  verified,
} from "../helpers/pg-ledger";

const VERSION = "0012_p8_9_economy";
const REFUSED = "AQ043";
const HOUR = 3_600_000n;

/** Applies, as aquadive_migrator, the migrations before 0012, or up to it. */
async function before0012(db: TestDatabase, itself = false): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "aqd-eco-"));
  try {
    for (const { version } of readMigrations(MIGRATIONS)) {
      if (version < VERSION || (itself && version === VERSION))
        copyFileSync(join(MIGRATIONS, `${version}.sql`), join(dir, `${version}.sql`));
    }
    await migrate(db.rolePool("migrator", { max: 1 }), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const upgrade = (db: TestDatabase) =>
  migrate(db.rolePool("migrator", { max: 1 }), MIGRATIONS).then(
    (r) => r.applied,
    (e: unknown) => sqlState(e) ?? "no-sqlstate",
  );

interface RawGrant {
  readonly player: string;
  readonly key: string;
  readonly epoch: bigint;
  readonly amount?: bigint;
  readonly currency?: string;
}
/** Only the transaction row of a grant. */
const rawTx = ({ player, key, epoch, amount = REPLENISHMENT_MINOR, currency = AQC }: RawGrant) =>
  `INSERT INTO ledger_transactions (idempotency_key, digest, kind, player_id, currency,
                                    authority_epoch, amount_minor, entry_count)
   VALUES ('${key}', repeat('0', 64), 'grant', '${player}', '${currency}', ${epoch}, ${amount}, 2)`;
/** Its projection, as the store writes it. */
const project = (player: string, delta: bigint) =>
  `UPDATE ledger_accounts
      SET balance_minor = balance_minor + ${delta},
          ledger_seq = (SELECT max(seq) FROM ledger_transactions WHERE player_id = '${player}')
    WHERE owner_kind = 'player' AND player_id = '${player}' AND currency = '${AQC}'`;
/** The two entries of the player's latest transaction: `amount` from one account to the other. */
const legs = (player: string, from: string, to: string, amount: bigint) => {
  const account = (kind: string) =>
    `(SELECT id FROM ledger_accounts WHERE owner_kind = '${kind}' AND currency = '${AQC}'${
      kind === "player" ? ` AND player_id = '${player}'` : ""
    })`;
  const seq = `(SELECT max(seq) FROM ledger_transactions WHERE player_id = '${player}')`;
  return `INSERT INTO ledger_entries (tx_seq, leg, account_id, currency, amount_minor)
          VALUES (${seq}, 1, ${account(from)}, '${AQC}', -${amount}),
                 (${seq}, 2, ${account(to)}, '${AQC}', ${amount})`;
};
/** Superuser only: makes a player's replenishments `age` old by the transaction's own now(). */
const ageBy = (player: string, age: string) => [
  "SET LOCAL session_replication_role = replica",
  `UPDATE ledger_transactions SET created_at = now() - interval '${age}'
    WHERE player_id = '${player}' AND idempotency_key LIKE 'grant:%:replenish:%'`,
  "SET LOCAL session_replication_role = origin",
];

/** `setup` as the superuser, then `statements` as aquadive_app; always rolled back. */
async function verdict(
  admin: Pool,
  setup: readonly string[],
  statements: readonly string[],
): Promise<string> {
  const c = await admin.connect();
  try {
    await c.query("BEGIN");
    for (const s of setup) await c.query(s);
    await becomeLogin(c, ROLES.app);
    try {
      for (const s of statements) await c.query(s);
      return "ok";
    } catch (e) {
      const why = / refused: (.+)$/.exec((e as Error).message)?.[1];
      return `${sqlState(e)}${why === undefined ? "" : ` ${why}`}`;
    }
  } finally {
    await c.query("ROLLBACK");
    c.release();
  }
}

describePg("the AquaCoin economy on PostgreSQL (migration 0012)", () => {
  let db: LedgerTestDatabase;
  let admin: Pool;
  let epoch: bigint;
  let round: bigint;
  let wallet: AquaCoinWallet;
  let store: PgLedgerStore;
  const free: string[] = [];
  const player = () => free.pop()!;
  const own = (playerId: string) => ({ playerId, authorityEpoch: epoch });
  const replenish = (playerId: string, requestId: string = randomUUID()) =>
    wallet.replenish({ ...own(playerId), requestId });
  const stake = (playerId: string, stakeMinor: bigint, betId: string = randomUUID()) =>
    wallet.reserveStake({ ...own(playerId), betId, currency: AQC, stakeMinor, roundNumber: round });
  const balance = async (playerId: string) => {
    const r = await wallet.balance(playerId, AQC);
    if (r.status !== "ok") throw new Error(r.status);
    return r.balance.balanceMinor;
  };
  const drainTo = async (playerId: string, left: bigint) => {
    const betId = randomUUID();
    const s = await stake(playerId, (await balance(playerId)) - left, betId);
    expect(s.status).toBe("ok");
    const l = await wallet.settleLoss({ ...own(playerId), betId, currency: AQC });
    expect(l.status).toBe("ok");
  };
  /** A player with the initial grant and `left` minor units. */
  const poor = async (left = 0n) => {
    const p = player();
    expect((await wallet.grantInitial(own(p))).status).toBe("ok");
    await drainTo(p, left);
    return p;
  };
  const grantsOf = async (playerId: string) =>
    (
      await admin.query(
        "SELECT count(*)::int AS n FROM ledger_transactions WHERE player_id = $1 AND kind = 'grant'",
        [playerId],
      )
    ).rows[0].n as number;
  const age = async (playerId: string, by: string) =>
    expect(await txCode(admin, ageBy(playerId, by))).toBe("ok");

  beforeAll(async () => {
    db = await ledgerDatabase();
    admin = db.admin;
    free.push(...(await addPlayers(admin, 60)));
    epoch = await takeLease(admin, "economy-test");
    round = await addRound(admin, epoch); // with the evidence every stake needs (0014)
    store = new PgLedgerStore(db.rolePool("app", { max: 8 }));
    wallet = new AquaCoinWallet(store);
  }, 60_000);
  beforeEach(() => verified(admin)); // it counts for 180 seconds
  afterAll(async () => {
    await db?.drop();
  });

  it("a fresh database has AQC, exponent 2, play money, with its three system accounts", async () => {
    const c = await admin.query(
      "SELECT minor_exponent, is_play_money FROM ledger_currencies WHERE code = $1",
      [AQC],
    );
    expect(c.rows).toEqual([{ minor_exponent: 2, is_play_money: true }]);
    const a = await admin.query(
      `SELECT owner_kind FROM ledger_accounts WHERE currency = $1 AND owner_kind <> 'player'
        ORDER BY owner_kind COLLATE "C"`,
      [AQC],
    );
    expect(a.rows.map((r: { owner_kind: string }) => r.owner_kind)).toEqual([
      "escrow",
      "house",
      "issuance",
    ]);
  });

  it("the O-6 policy matches exactly, as each runtime sees it (printed CHECK, trigger and body)", async () => {
    const migrations = readMigrations(MIGRATIONS);
    for (const role of ["app", "appB", "identity"] as const) {
      const c = await admin.connect();
      const found: PrivilegeFinding[] = [];
      try {
        await c.query("BEGIN");
        await c.query(`SET LOCAL SESSION AUTHORIZATION ${ROLES[role]}`);
        await c.query("SET LOCAL search_path = pg_catalog, pg_temp");
        await checkPrivilegePolicy(c, { role, migrations }, found);
      } finally {
        await c.query("ROLLBACK");
        c.release();
      }
      expect([role, found]).toEqual([role, []]);
    }
  });

  it("the initial grant: exactly once, 8 at a time; it starts no cooldown (G2-1)", async () => {
    const p = player();
    const rs = await Promise.all(Array.from({ length: 8 }, () => wallet.grantInitial(own(p))));
    expect(rs.map((r) => r.status).sort()).toEqual(["ok", ...Array<string>(7).fill("replayed")]);
    expect(await balance(p)).toBe(INITIAL_GRANT_MINOR);
    await drainTo(p, 999n);
    expect(await replenish(p)).toMatchObject({ status: "ok", balance: { balanceMinor: 50_999n } });
  });

  it("G2-2: the database refuses any other AQC initial amount, whoever writes", async () => {
    const p = player();
    const open = `INSERT INTO ledger_accounts (player_id, currency) VALUES ('${p}', '${AQC}')`;
    const key = grantKey(p);
    for (const amount of [1n, 50_000n, 99_999n, 100_001n]) {
      expect(await verdict(admin, [], [open, rawTx({ player: p, key, epoch, amount })])).toBe(
        `${REFUSED} amount`,
      );
    }
    const exact = rawTx({ player: p, key, epoch, amount: INITIAL_GRANT_MINOR });
    expect(await verdict(admin, [], [open, exact])).toBe("ok");
    // Another (test) currency's initial grant is not AquaCoin's.
    const other = rawTx({ player: p, key, epoch, amount: 7n, currency: TEST_CURRENCY });
    expect(await verdict(admin, [], [open.replace(`'${AQC}'`, `'${TEST_CURRENCY}'`), other])).toBe(
      "ok",
    );
  });

  it("the store and the database refuse the same accounts, for the same reason", async () => {
    const attempt = (p: string) =>
      verdict(admin, [], [rawTx({ player: p, key: replenishKey(p, randomUUID()), epoch })]);
    const refused = async (p: string, reason: string, why: string) => {
      expect(await replenish(p)).toMatchObject({ status: "not-eligible", reason });
      expect(await attempt(p)).toBe(`${REFUSED} ${why}`);
    };
    await refused(player(), "no-initial-grant", "no initial grant");
    await refused(await poor(1_000n), "balance-not-low", "balance");
    const p = await poor(999n);
    expect(await attempt(p)).toBe("ok");
    expect((await stake(p, 1n)).status).toBe("ok");
    await refused(p, "unresolved-bet", "unresolved bet");
    const q = await poor();
    expect((await replenish(q)).status).toBe("ok");
    await drainTo(q, 0n);
    await refused(q, "cooldown", "cooldown");
    expect(await grantsOf(q)).toBe(2);
  });

  it("direct SQL: another amount, currency, player, key form or time is refused", async () => {
    const p = await poor();
    const id = randomUUID();
    const key = replenishKey(p, id);
    const base = { player: p, key, epoch };
    const other = player();
    for (const [tx, want] of [
      [rawTx(base), "ok"],
      [rawTx({ ...base, amount: 50_001n }), `${REFUSED} currency or amount`],
      [rawTx({ ...base, amount: 100_000n }), `${REFUSED} currency or amount`],
      [rawTx({ ...base, currency: TEST_CURRENCY }), `${REFUSED} currency or amount`],
      [rawTx({ ...base, key: replenishKey(other, id) }), "23514"],
      [rawTx({ ...base, key: grantKey(other) }), "23514"],
      [rawTx({ ...base, key: key.toUpperCase().replace("GRANT", "grant") }), "23514"],
      [rawTx({ ...base, key: `${key}x` }), "23514"],
      [rawTx({ ...base, key: `grant:${p}:replenish:` }), "23514"],
      [rawTx({ ...base, key: `grant:${p}:bonus:${id}` }), "23514"],
      [rawTx({ ...base, epoch: epoch + 1n }), "AQ001"],
      [
        rawTx(base)
          .replace("entry_count)", "entry_count, created_at)")
          .replace(/2\)$/, "2, '-infinity')"),
        "42501",
      ],
    ] as const) {
      expect([tx, await verdict(admin, [], [tx])]).toEqual([tx, want]);
    }
  });

  it("two replenishments in one transaction: the second is refused, projected or not", async () => {
    const p = await poor();
    const tx = () => rawTx({ player: p, key: replenishKey(p, randomUUID()), epoch });
    expect(await verdict(admin, [], [tx(), tx()])).toBe(`${REFUSED} unprojected transaction`);
    // The whole credit, then a stake and loss of all of it: the balance is low again.
    const all = REPLENISHMENT_MINOR;
    const credit = [tx(), legs(p, "issuance", "player", all), project(p, all)];
    const bet = randomUUID();
    const betTx = (kind: string) =>
      `INSERT INTO ledger_transactions (idempotency_key, digest, kind, player_id, currency, bet_id,
                                        round_number, authority_epoch, amount_minor, stake_minor,
                                        entry_count)
       VALUES ('${kind}:${bet}', repeat('0', 64), '${kind}', '${p}', '${AQC}', '${bet}', ${round},
               ${epoch}, ${all}, ${all}, 2)`;
    const spend = [
      betTx("stake"),
      legs(p, "player", "escrow", all),
      project(p, -all),
      betTx("loss"),
      legs(p, "escrow", "house", all),
    ];
    expect(await verdict(admin, [], [...credit, ...spend])).toBe("ok");
    expect(await verdict(admin, [], [...credit, tx()])).toBe(`${REFUSED} balance`);
    expect(await verdict(admin, [], [...credit, ...spend, tx()])).toBe(`${REFUSED} cooldown`);
  });

  it("the 24 hours, to the microsecond, by the database's clock", async () => {
    const p = await poor();
    expect((await replenish(p)).status).toBe("ok");
    await drainTo(p, 0n);
    const tx = rawTx({ player: p, key: replenishKey(p, randomUUID()), epoch });
    for (const [by, want] of [
      ["23 hours 59 minutes 59.999999 seconds", `${REFUSED} cooldown`],
      ["24 hours", "ok"],
      ["25 hours", "ok"],
    ] as const) {
      expect([by, await verdict(admin, ageBy(p, by), [tx])]).toEqual([by, want]);
    }
    const r = await replenish(p);
    if (r.status !== "not-eligible") throw new Error(r.status);
    expect(r.reason).toBe("cooldown");
    expect(r.retryAfterMs!).toBeGreaterThan(23n * HOUR);
    expect(r.retryAfterMs!).toBeLessThanOrEqual(24n * HOUR);
    await age(p, "24 hours");
    expect((await replenish(p)).status).toBe("ok");
    await drainTo(p, 0n);
    expect(await replenish(p)).toMatchObject({ reason: "cooldown" }); // it rolls
    expect(await grantsOf(p)).toBe(3);
  });

  it("8 at a time: one request credits once and replays; different requests credit once in total", async () => {
    const same = await poor();
    const id = randomUUID();
    const a = await Promise.all(Array.from({ length: 8 }, () => replenish(same, id)));
    expect(a.map((r) => r.status).sort()).toEqual(["ok", ...Array<string>(7).fill("replayed")]);
    const different = await poor();
    const b = await Promise.all(Array.from({ length: 8 }, () => replenish(different)));
    expect(b.map((r) => r.status).sort()).toEqual([...Array<string>(7).fill("not-eligible"), "ok"]);
    for (const p of [same, different]) {
      expect(await balance(p)).toBe(REPLENISHMENT_MINOR);
      expect(await grantsOf(p)).toBe(2);
    }
  });

  it("against stakes: a credit never follows an open bet", async () => {
    for (let i = 0; i < 10; i += 1) {
      const p = await poor(999n);
      const [r, s] = await Promise.all([replenish(p), stake(p, 500n)]);
      expect(s.status).toBe("ok");
      if (r.status === "ok" && s.status === "ok") {
        expect(r.transaction.seq).toBeLessThan(s.transaction.seq);
      } else {
        expect(r).toMatchObject({ status: "not-eligible", reason: "unresolved-bet" });
      }
    }
  }, 60_000);

  it("COMMIT lost before or after the server: unknown; the same request credits once in total", async () => {
    const proxy = await commitProxy(db.roleUrl("app"));
    const pool = createPool(proxy.via(db.roleUrl("app")), { max: 2 });
    try {
      const via = new AquaCoinWallet(new PgLedgerStore(pool));
      for (const [mode, retry] of [
        ["drop-before", "ok"],
        ["drop-after", "replayed"],
      ] as const) {
        const p = await poor();
        const command = { ...own(p), requestId: randomUUID() };
        const dropped = proxy.arm(mode);
        expect(await via.replenish(command)).toEqual({
          status: "unavailable",
          applied: "unknown",
          reason: "commit-indeterminate",
        });
        await dropped;
        await sleep(200);
        expect((await wallet.replenish(command)).status, mode).toBe(retry);
        expect((await wallet.replenish(command)).status, mode).toBe("replayed");
        expect(await balance(p)).toBe(REPLENISHMENT_MINOR);
      }
    } finally {
      await pool.end().catch(() => undefined);
      await proxy.close();
    }
  });

  it("the other slot's login and a stale epoch credit nothing; a committed request replays under the next epoch", async () => {
    const [done, waiting] = [await poor(), await poor()];
    const id = randomUUID();
    expect((await replenish(done, id)).status).toBe("ok");
    const b = new AquaCoinWallet(new PgLedgerStore(db.rolePool("appB", { max: 1 })));
    const command = { ...own(waiting), requestId: randomUUID() };
    expect(await b.replenish(command)).toEqual({ status: "stale-epoch" });
    epoch = await takeLease(admin, "economy-test-2");
    expect(await wallet.replenish(command)).toEqual({ status: "stale-epoch" });
    expect(await balance(waiting)).toBe(0n);
    expect((await replenish(done, id)).status).toBe("replayed");
    expect((await replenish(waiting, command.requestId)).status).toBe("ok");
  });

  it("grants stay append-only and the rule cannot be switched off by a runtime", async () => {
    expect(
      await sqlCode(
        admin,
        "UPDATE ledger_transactions SET created_at = now() WHERE kind = 'grant'",
      ),
    ).toBe("AQ002");
    for (const slot of ["app", "appB"] as const) {
      const pool = db.rolePool(slot, { max: 1 });
      for (const sql of [
        "SET session_replication_role = replica",
        "ALTER TABLE ledger_transactions DISABLE TRIGGER ledger_transactions_grant_rules",
        "DROP FUNCTION ledger_grant_rules() CASCADE",
        "INSERT INTO ledger_currencies VALUES ('XQC', 2, true)",
      ]) {
        expect([sql, await sqlCode(pool, sql)]).toEqual([sql, "42501"]);
      }
    }
  });

  it("the self-check refuses every changed variant (AQ011; rolled back)", async () => {
    const text = readFileSync(join(MIGRATIONS, `${VERSION}.sql`), "utf8").replace(/\r\n/g, "\n");
    const check = text.match(/^DO \$\$\n[\s\S]*?^END \$\$;$/gm)!.at(-1)!;
    // As 0012 left the catalog: 0014 adds two triggers to the table whose triggers it counts.
    const own = await freshDatabase({ migrate: false });
    await before0012(own, true);
    const root = own.pool({ max: 1 });
    const T = "ledger_transactions";
    const rules = `${T}_grant_rules`;
    for (const [ddl, want] of [
      ["SELECT 1", "ok"],
      ["GRANT EXECUTE ON FUNCTION ledger_grant_rules() TO PUBLIC", "AQ011"],
      [`REVOKE EXECUTE ON FUNCTION ledger_grant_rules() FROM ${ROLES.appB}`, "AQ011"],
      ["ALTER FUNCTION ledger_grant_rules() SECURITY DEFINER", "AQ011"],
      ["ALTER FUNCTION ledger_grant_rules() SET search_path = public", "AQ011"],
      [`ALTER TABLE ${T} DISABLE TRIGGER ${rules}`, "AQ011"],
      [`DROP TRIGGER ${rules} ON ${T}`, "AQ011"],
      [
        `DROP TRIGGER ${rules} ON ${T};
         CREATE TRIGGER ${rules} BEFORE INSERT ON ${T}
           FOR EACH ROW WHEN (NEW.kind = 'stake') EXECUTE FUNCTION ledger_grant_rules()`,
        "AQ011",
      ],
      [`ALTER TABLE ${T} DROP CONSTRAINT ${T}_key_by_kind`, "AQ011"],
      [`ALTER TABLE ${T} ADD CHECK (idempotency_key <> 'x')`, "AQ011"],
      ["DROP INDEX audit_log_action_idx", "42P01"], // the ::regclass itself fails
    ] as const) {
      const c = await root.connect();
      try {
        await c.query("BEGIN");
        await c.query(ddl);
        const got = await c.query(check).then(
          () => "ok",
          (e: unknown) => sqlState(e),
        );
        expect([ddl, got]).toEqual([ddl, want]);
      } finally {
        await c.query("ROLLBACK");
        c.release();
      }
    }
    await own.drop();
  }, 60_000);

  // Last: over everything the tests above committed.
  it("both reconciliations find the whole ledger consistent", async () => {
    expect(reconcile(await store.snapshot()).findings).toEqual([]);
    const r = await new LedgerReconciler(db.rolePool("auditor", { max: 1 })).run();
    expect([r.status, r.discrepancies]).toEqual(["consistent", []]);
  });
});

describePg("Economy upgrade 0011 → 0012 on PostgreSQL", () => {
  it("historical AQC grants: rewritten nowhere; they replay or conflict, and count as the initial grant", async () => {
    const db = await freshDatabase({ migrate: false });
    try {
      await before0012(db);
      const admin = db.pool({ max: 2 });
      await admin.query("INSERT INTO ledger_currencies VALUES ($1, 2, true)", [AQC]);
      const [small, exact] = (await addPlayers(admin, 2)) as [string, string];
      const epoch = await takeLease(admin, "before-0012");
      const system = `(SELECT id FROM ledger_accounts WHERE owner_kind = 'issuance' AND currency = '${AQC}')`;
      for (const [p, amount] of [
        [small, 500n],
        [exact, INITIAL_GRANT_MINOR],
      ] as const) {
        const digest = digestOf({
          kind: "grant",
          playerId: p,
          currency: AQC,
          amountMinor: amount,
        });
        const seq = `(SELECT seq FROM ledger_transactions WHERE player_id = '${p}')`;
        expect(
          await txCode(
            admin,
            [
              `INSERT INTO ledger_accounts (player_id, currency) VALUES ('${p}', '${AQC}')`,
              rawTx({ player: p, key: grantKey(p), epoch, amount }).replace(
                "repeat('0', 64)",
                `'${digest}'`,
              ),
              `INSERT INTO ledger_entries (tx_seq, leg, account_id, currency, amount_minor)
               VALUES (${seq}, 1, ${system}, '${AQC}', -${amount}),
                      (${seq}, 2, (SELECT id FROM ledger_accounts WHERE player_id = '${p}'), '${AQC}', ${amount})`,
              project(p, amount),
            ],
            ROLES.app,
          ),
        ).toBe("ok");
      }
      const all = async () =>
        (
          await admin.query(`SELECT
             (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.seq) FROM ledger_transactions t) AS t,
             (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.tx_seq, e.leg) FROM ledger_entries e) AS e,
             (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM ledger_accounts a) AS a,
             (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.code) FROM ledger_currencies c) AS c`)
        ).rows[0] as object;
      const before = await all();
      expect(await upgrade(db)).toEqual([
        VERSION,
        "0013_p8_9_verification_records",
        "0014_p8_9_round_admission",
      ]);
      expect(await all()).toEqual(before);

      const store = new PgLedgerStore(db.rolePool("app", { max: 2 }));
      const wallet = new AquaCoinWallet(store);
      const own = (playerId: string) => ({ playerId, authorityEpoch: epoch });
      expect(await wallet.grantInitial(own(small))).toEqual({
        status: "conflict",
        key: grantKey(small),
      });
      expect((await wallet.grantInitial(own(exact))).status).toBe("replayed");
      expect(await all()).toEqual(before);
      expect(await wallet.replenish({ ...own(small), requestId: randomUUID() })).toMatchObject({
        status: "ok",
        balance: { balanceMinor: 50_500n },
      });
      expect(reconcile(await store.snapshot()).findings).toEqual([]);
      const r = await new LedgerReconciler(db.rolePool("auditor", { max: 1 })).run();
      expect([r.status, r.discrepancies]).toEqual(["consistent", []]);
    } finally {
      await db.drop();
    }
  }, 60_000);

  it("a different AQC, or an unexpected key CHECK: AQ010, nothing applied", async () => {
    for (const change of [
      `INSERT INTO ledger_currencies VALUES ('${AQC}', 3, true)`,
      "ALTER TABLE ledger_transactions ADD CONSTRAINT odd CHECK (idempotency_key <> 'x')",
    ]) {
      const db = await freshDatabase({ migrate: false });
      try {
        await before0012(db);
        const admin = db.pool({ max: 1 });
        await admin.query(change);
        expect([change, await upgrade(db)]).toEqual([change, "AQ010"]);
        const left = await admin.query(
          `SELECT to_regproc('public.ledger_grant_rules') IS NULL AS no_function,
                  to_regclass('public.audit_log_action_idx') IS NULL AS no_index,
                  (SELECT count(*)::int FROM schema_migrations WHERE version = $1) AS recorded`,
          [VERSION],
        );
        expect(left.rows).toEqual([{ no_function: true, no_index: true, recorded: 0 }]);
      } finally {
        await db.drop();
      }
    }
  }, 60_000);
});
