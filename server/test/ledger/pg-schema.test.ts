// P8-9b Stage A, Group B: migration 0006 on a REAL PostgreSQL (AQUADIVE_PG_TEST_URL, a disposable
// loopback test cluster; skipped, never passed, without it). Every case writes raw SQL around the
// store, as a superuser or as the runtime role, to prove that the DATABASE refuses each violation by
// itself: constraints, guards (AQ030), commit-time checks (AQ031), append-only (AQ002), the
// authority fence (AQ001; a grant without an epoch AQ042) and least privilege (42501). Since migration 0011 only the
// lease holder's login passes the fences, so the ledger units run as aquadive_app (`asApp`).
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { readMigrations } from "../../src/persistence/migrate";
import { assertLeastPrivilege, ROLES } from "../../src/persistence/roles";
import {
  addPlayers,
  addRound,
  TEST_CURRENCY,
  ledgerDatabase,
  setLease,
  sqlCode,
  txCode,
  verified,
  type LedgerTestDatabase,
} from "../helpers/pg-ledger";
import { describePg, MIGRATIONS } from "../helpers/pg";

/** The unit's own transaction row: nothing else writes meanwhile (the app may not read sequences). */
const SEQ = "(SELECT max(seq) FROM ledger_transactions)";
const ZERO_DIGEST = "0".repeat(64);

const acct = (owner: string, player?: string, currency = TEST_CURRENCY) =>
  owner === "player"
    ? `(SELECT id FROM ledger_accounts WHERE owner_kind = 'player' AND player_id = '${player}' AND currency = '${currency}')`
    : `(SELECT id FROM ledger_accounts WHERE owner_kind = '${owner}' AND currency = '${currency}')`;

interface TxFields {
  key: string;
  kind: string;
  player: string;
  amount: string | bigint;
  count: number;
  bet?: string;
  round?: bigint;
  epoch?: bigint;
  stake?: string | bigint;
  currency?: string;
}
const sqlOrNull = (v: unknown) => (v === undefined ? "NULL" : `'${String(v)}'`);
const txSql = (f: TxFields) =>
  `INSERT INTO ledger_transactions (idempotency_key, digest, kind, player_id, currency, bet_id,
     round_number, authority_epoch, amount_minor, stake_minor, entry_count)
   VALUES ('${f.key}', '${ZERO_DIGEST}', '${f.kind}', '${f.player}', '${f.currency ?? TEST_CURRENCY}',
     ${sqlOrNull(f.bet)}, ${sqlOrNull(f.round)}, ${sqlOrNull(f.epoch)}, ${String(f.amount)},
     ${sqlOrNull(f.stake)}, ${f.count})`;
const legSql = (
  leg: number,
  account: string,
  amount: string | bigint,
  currency = TEST_CURRENCY,
  tx = SEQ,
) =>
  `INSERT INTO ledger_entries (tx_seq, leg, account_id, currency, amount_minor)
   VALUES (${tx}, ${leg}, ${account}, '${currency}', ${String(amount)})`;
const openAccount = (p: string) =>
  `INSERT INTO ledger_accounts (player_id, currency) VALUES ('${p}', '${TEST_CURRENCY}')
   ON CONFLICT (player_id, currency) WHERE owner_kind = 'player' DO NOTHING`;
const project = (p: string, delta: string | bigint, seq = SEQ) =>
  `UPDATE ledger_accounts SET balance_minor = balance_minor + (${String(delta)}), ledger_seq = ${seq}
    WHERE owner_kind = 'player' AND player_id = '${p}' AND currency = '${TEST_CURRENCY}'`;

const grant = (p: string, a: bigint, epoch: bigint | null = 1n) => [
  openAccount(p),
  txSql({
    key: `grant:${p}:initial`,
    kind: "grant",
    player: p,
    amount: a,
    count: 2,
    ...(epoch === null ? {} : { epoch }),
  }),
  legSql(1, acct("issuance"), -a),
  legSql(2, acct("player", p), a),
  project(p, a),
];
const stake = (p: string, bet: string, s: bigint, round: bigint, epoch = 1n) => [
  txSql({
    key: `stake:${bet}`,
    kind: "stake",
    player: p,
    bet,
    round,
    epoch,
    amount: s,
    stake: s,
    count: 2,
  }),
  legSql(1, acct("player", p), -s),
  legSql(2, acct("escrow"), s),
  project(p, -s),
];

describePg("P8-9b migration 0006 (real PostgreSQL)", () => {
  let db: LedgerTestDatabase;
  let admin: Pool;
  let app: Pool;
  let reader: Pool;
  let round: bigint;
  const pool: string[] = [];
  const player = () => {
    const p = pool.pop();
    if (p === undefined) throw new Error("fixture players exhausted");
    return p;
  };
  /** One transaction as the lease holder's login. */
  const asApp = (statements: readonly string[]) => txCode(admin, statements, ROLES.app);
  /** A player with a committed grant of `a`. */
  const funded = async (a = 1_000n) => {
    const p = player();
    expect(await asApp(grant(p, a))).toBe("ok");
    return p;
  };

  beforeAll(async () => {
    db = await ledgerDatabase();
    admin = db.admin;
    app = db.rolePool("app", { max: 2 });
    reader = db.rolePool("reader", { max: 1 });
    pool.push(...(await addPlayers(admin, 40)));
    await setLease(admin, 1n);
    round = await addRound(admin, 1n);
  }, 120_000);
  beforeEach(() => verified(admin)); // for the stakes (migration 0014)
  afterAll(async () => {
    await setLease(admin, 1n).catch(() => undefined);
    await db?.drop();
  }, 60_000);

  it("0006 is applied and recorded with its LF checksum; it seeds no currency (D-1 option B): AQC is 0012's", async () => {
    const files = readMigrations(MIGRATIONS);
    const f = files.find((m) => m.version === "0006_p8_9b_ledger")!;
    const r = await admin.query("SELECT sha256 FROM schema_migrations WHERE version = $1", [
      f.version,
    ]);
    expect(r.rows).toEqual([{ sha256: f.sha256 }]);
    // Migration 0012's AQC and the fixture's currency, nothing else.
    const c = await admin.query(
      "SELECT code, minor_exponent, is_play_money FROM ledger_currencies ORDER BY code",
    );
    expect(c.rows).toEqual(
      ["AQC", TEST_CURRENCY].map((code) => ({ code, minor_exponent: 2, is_play_money: true })),
    );
  });

  it("currencies: play money only, a valid code and exponent, immutable, not writable by the app", async () => {
    expect(await sqlCode(admin, "INSERT INTO ledger_currencies VALUES ('XQB', 2, false)")).toBe(
      "23514",
    );
    expect(await sqlCode(admin, "INSERT INTO ledger_currencies VALUES ('XQB', 19, true)")).toBe(
      "23514",
    );
    expect(await sqlCode(admin, "INSERT INTO ledger_currencies VALUES ('xqb', 2, true)")).toBe(
      "23514",
    );
    expect(await sqlCode(admin, "UPDATE ledger_currencies SET minor_exponent = 3")).toBe("AQ002");
    expect(await sqlCode(admin, "DELETE FROM ledger_currencies")).toBe("AQ002");
    expect(await sqlCode(admin, "TRUNCATE ledger_currencies CASCADE")).toBe("AQ002");
    expect(
      await sqlCode(
        app,
        "INSERT INTO ledger_currencies (code, minor_exponent, is_play_money) VALUES ('XQB', 2, true)",
      ),
    ).toBe("42501");
  });

  it("accounts: each currency has exactly one house, escrow and issuance; one account per player", async () => {
    const r = await admin.query(
      `SELECT owner_kind, balance_minor, ledger_seq, player_id FROM ledger_accounts
        WHERE currency = $1 AND owner_kind <> 'player' ORDER BY owner_kind`,
      [TEST_CURRENCY],
    );
    expect(r.rows).toEqual(
      ["escrow", "house", "issuance"].map((owner_kind) => ({
        owner_kind,
        balance_minor: null,
        ledger_seq: null,
        player_id: null,
      })),
    );
    expect(
      await sqlCode(
        admin,
        `INSERT INTO ledger_accounts (owner_kind, currency, balance_minor, ledger_seq) VALUES ('house', '${TEST_CURRENCY}', NULL, NULL)`,
      ),
    ).toBe("23505");
    const p = await funded();
    expect(
      await sqlCode(
        admin,
        `INSERT INTO ledger_accounts (player_id, currency) VALUES ('${p}', '${TEST_CURRENCY}')`,
      ),
    ).toBe("23505");
    // The app may name only player_id and currency: never an owner kind or a balance.
    expect(
      await sqlCode(
        app,
        `INSERT INTO ledger_accounts (owner_kind, currency) VALUES ('house', '${TEST_CURRENCY}')`,
      ),
    ).toBe("42501");
    expect(
      await sqlCode(
        app,
        `INSERT INTO ledger_accounts (player_id, currency, balance_minor) VALUES ('${player()}', '${TEST_CURRENCY}', 5)`,
      ),
    ).toBe("42501");
    // A player account starts at 0/0 even for the owner, and needs a registered player (G-8).
    expect(
      await txCode(admin, [
        `INSERT INTO ledger_accounts (player_id, currency, balance_minor) VALUES ('${player()}', '${TEST_CURRENCY}', 5)`,
      ]),
    ).toBe("AQ030");
    expect(await txCode(admin, [openAccount(randomUUID())])).toBe("23503");
    // No empty account commits (G-4).
    expect(await txCode(admin, [openAccount(player())])).toBe("AQ031");
  });

  it("transaction CHECKs: key derivation, grant shape, amount range, win below stake", async () => {
    const p = await funded();
    const bet = randomUUID();
    const base: TxFields = {
      key: `stake:${bet}`,
      kind: "stake",
      player: p,
      bet,
      round,
      epoch: 1n,
      amount: 10n,
      stake: 10n,
      count: 2,
    };
    expect(await asApp([txSql({ ...base, key: `stake:${randomUUID()}` })])).toBe("23514");
    expect(await asApp([txSql({ ...base, key: `cashout:${bet}` })])).toBe("23514");
    expect(
      await asApp([
        txSql({
          key: `grant:${p}:initial`,
          kind: "grant",
          player: p,
          amount: 5n,
          count: 2,
          epoch: 1n,
          bet,
        }),
      ]),
    ).toBe("23514");
    // Only a grant's epoch may be NULL (0011's CHECK), and a new grant's may not (its trigger). A
    // stake's is refused before the CHECK, as nobody's epoch (0014); a settlement's by the CHECK, below.
    expect(await asApp([txSql({ ...base, epoch: undefined })])).toBe("AQ001");
    expect(await asApp([txSql({ ...base, amount: 0n, stake: 0n })])).toBe("23514");
    // 10^18 fits a bigint but exceeds MAX_MINOR (10^18 − 1): the CHECK, not an overflow, refuses it.
    const over = "1000000000000000000";
    expect(await asApp([txSql({ ...base, amount: over, stake: over })])).toBe("23514");
    expect(await asApp([txSql({ ...base, amount: 11n })])).toBe("23514");
    expect(await asApp([txSql({ ...base, count: 1 })])).toBe("23514");
    expect(await asApp([...stake(p, bet, 10n, round)])).toBe("ok");
    const loss = { ...base, key: `loss:${bet}`, kind: "loss", epoch: undefined };
    expect(await asApp([txSql(loss)])).toBe("23514");
    expect(
      await asApp([
        txSql({
          key: `cashout:${bet}`,
          kind: "cashout",
          player: p,
          bet,
          round,
          epoch: 1n,
          amount: 9n,
          stake: 10n,
          count: 3,
        }),
      ]),
    ).toBe("23514");
    expect(await asApp([txSql(base).replace(ZERO_DIGEST, "XYZ")])).toBe("23514");
  });

  it("entries: no zero leg, one leg per account, currency of the account and the transaction", async () => {
    await admin.query(
      "INSERT INTO ledger_currencies VALUES ('XQA', 0, true) ON CONFLICT DO NOTHING",
    );
    const p = await funded();
    const bet = randomUUID();
    const head = stake(p, bet, 10n, round).slice(0, 1);
    expect(await asApp([...head, legSql(1, acct("player", p), 0n)])).toBe("23514");
    expect(
      await asApp([...head, legSql(1, acct("escrow"), 10n), legSql(2, acct("escrow"), -10n)]),
    ).toBe("23505");
    expect(await asApp([...head, legSql(1, acct("escrow", undefined, "XQA"), 10n, "XQA")])).toBe(
      "23503",
    );
    expect(await asApp([...head, legSql(1, acct("escrow"), 10n, "XQA")])).toBe("23503");
  });

  it("commit-time checks (AQ031): unbalanced, too few or no legs, legs added later, unprojected", async () => {
    const p = await funded();
    const s = (bet: string) => stake(p, bet, 10n, round);
    const [tx, l1, l2, proj] = s(randomUUID());
    expect(await asApp([tx!, l1!, legSql(2, acct("escrow"), 11n), project(p, -10n)])).toBe("AQ031");
    expect(await asApp([tx!, l1!, project(p, -10n)])).toBe("AQ031");
    expect(await asApp([tx!])).toBe("AQ031");
    expect(await asApp([tx!, l1!, l2!])).toBe("AQ031");
    expect(await asApp([tx!, l1!, legSql(3, acct("escrow"), 10n), proj!])).toBe("AQ031");
    // A balanced pair added to a COMMITTED transaction breaks its entry count.
    const bet = randomUUID();
    expect(await asApp(s(bet))).toBe("ok");
    const committed = `(SELECT seq FROM ledger_transactions WHERE idempotency_key = 'stake:${bet}')`;
    expect(
      await asApp([
        legSql(3, acct("house"), 5n, TEST_CURRENCY, committed),
        legSql(4, acct("issuance"), -5n, TEST_CURRENCY, committed),
      ]),
    ).toBe("AQ031");
  });

  it("guards (AQ030), projections even for the owner: settlements need their stake; projections follow entries", async () => {
    const p = await funded(1_000n);
    const bet = randomUUID();
    const loss = (b: string, stakeMinor: bigint, r = round, who = p) =>
      txSql({
        key: `loss:${b}`,
        kind: "loss",
        player: who,
        bet: b,
        round: r,
        epoch: 1n,
        amount: stakeMinor,
        stake: stakeMinor,
        count: 2,
      });
    expect(await asApp([loss(bet, 10n)])).toBe("AQ030");
    expect(await asApp(stake(p, bet, 10n, round))).toBe("ok");
    expect(await asApp([loss(bet, 11n)])).toBe("AQ030");
    const other = await funded();
    expect(await asApp([loss(bet, 10n, round, other)])).toBe("AQ030");
    const round2 = await addRound(admin, 1n);
    expect(await asApp([loss(bet, 10n, round2)])).toBe("AQ030");
    // Projection guards.
    const id = acct("player", p);
    expect(
      await txCode(admin, [
        `UPDATE ledger_accounts SET balance_minor = balance_minor + 1 WHERE id = ${id}`,
      ]),
    ).toBe("AQ030");
    expect(
      await txCode(admin, [
        `UPDATE ledger_accounts SET ledger_seq = ledger_seq - 1 WHERE id = ${id}`,
      ]),
    ).toBe("AQ030");
    expect(
      await txCode(admin, [`UPDATE ledger_accounts SET currency = 'XQA' WHERE id = ${id}`]),
    ).toBe("AQ030");
    expect(
      await txCode(admin, [
        `UPDATE ledger_accounts SET ledger_seq = 1 WHERE id = ${acct("house")}`,
      ]),
    ).toBe("AQ030");
    const [tx, l1, l2] = stake(p, randomUUID(), 10n, round);
    expect(await asApp([tx!, l1!, l2!, project(p, -11n)])).toBe("AQ030");
    // An entry below the account's ledger_seq: p's loss (no player leg) lies below p's next stake.
    const settled = randomUUID();
    expect(await asApp(stake(p, settled, 10n, round))).toBe("ok");
    expect(
      await asApp([
        loss(settled, 10n),
        legSql(1, acct("escrow"), -10n),
        legSql(2, acct("house"), 10n),
      ]),
    ).toBe("ok");
    expect(await asApp(stake(p, randomUUID(), 10n, round))).toBe("ok");
    const lossSeq = `(SELECT seq FROM ledger_transactions WHERE idempotency_key = 'loss:${settled}')`;
    expect(await asApp([legSql(3, acct("player", p), 1n, TEST_CURRENCY, lossSeq)])).toBe("AQ030");
    // A player leg of another player.
    const [tx2, , l22] = stake(p, randomUUID(), 10n, round);
    expect(
      await asApp([tx2!, legSql(1, acct("player", other), -10n), l22!, project(other, -10n)]),
    ).toBe("AQ030");
    // A projection that skips an entry of the same unit.
    const b1 = randomUUID();
    const b2 = randomUUID();
    const [ta, la1, la2] = stake(p, b1, 5n, round);
    const [tb, lb1, lb2, pb] = stake(p, b2, 5n, round);
    expect(await asApp([ta!, la1!, la2!, tb!, lb1!, lb2!, pb!])).toBe("AQ030");
  });

  it("append-only (AQ002 for the owner, 42501 for the app); accounts are never deleted", async () => {
    await funded();
    for (const t of ["ledger_transactions", "ledger_entries"]) {
      expect(await sqlCode(admin, `UPDATE ${t} SET amount_minor = amount_minor`), t).toBe("AQ002");
      expect(await sqlCode(admin, `DELETE FROM ${t}`), t).toBe("AQ002");
      expect(await sqlCode(admin, `TRUNCATE ${t} CASCADE`), t).toBe("AQ002");
      expect(await sqlCode(app, `UPDATE ${t} SET amount_minor = amount_minor`), t).toBe("42501");
      expect(await sqlCode(app, `DELETE FROM ${t}`), t).toBe("42501");
      expect(await sqlCode(app, `TRUNCATE ${t}`), t).toBe("42501");
    }
    expect(await sqlCode(admin, "DELETE FROM ledger_accounts WHERE owner_kind = 'player'")).toBe(
      "AQ002",
    );
    expect(await sqlCode(admin, "TRUNCATE ledger_accounts CASCADE")).toBe("AQ002");
    expect(await sqlCode(app, "DELETE FROM ledger_accounts")).toBe("42501");
    expect(await sqlCode(app, "UPDATE ledger_accounts SET currency = currency")).toBe("42501");
    for (const ddl of [
      "ALTER TABLE ledger_entries DISABLE TRIGGER ledger_entries_append_only",
      "DROP TRIGGER ledger_accounts_guard ON ledger_accounts",
      "SET session_replication_role = replica",
    ]) {
      expect(await sqlCode(app, ddl), ddl).toBe("42501");
    }
  });

  it("the authority fence (AQ001): stale or expired epochs, even bypassing the store, grants included; a grant without an epoch (AQ042)", async () => {
    const p = await funded();
    expect(await asApp(stake(p, randomUUID(), 1n, round, 2n))).toBe("AQ001");
    await setLease(admin, 1n, true);
    try {
      expect(await asApp(stake(p, randomUUID(), 1n, round, 1n))).toBe("AQ001");
      expect(await asApp(grant(player(), 5n))).toBe("AQ001");
    } finally {
      await setLease(admin, 1n);
    }
    expect(await asApp(stake(p, randomUUID(), 1n, round, 1n))).toBe("ok");
    const latePlayer = player();
    const late = grant(latePlayer, 5n);
    for (const epoch of [2n, 0n, -1n]) {
      expect(await asApp(grant(latePlayer, 5n, epoch))).toBe("AQ001");
    }
    // The live lease does not help another login: neither a superuser nor the other slot.
    for (const other of [null, ROLES.appB]) {
      expect(await txCode(admin, stake(p, randomUUID(), 1n, round, 1n), other)).toBe("AQ001");
      expect(await txCode(admin, late, other)).toBe("AQ001");
    }
    // No epoch: refused for everyone, the holder's login and a superuser included.
    for (const login of [ROLES.app, ROLES.appB, null]) {
      expect(await txCode(admin, grant(latePlayer, 5n, null), login)).toBe("AQ042");
    }
    const left = await admin.query(
      `SELECT (SELECT count(*) FROM ledger_accounts WHERE player_id = $1)::text AS accounts,
              (SELECT count(*) FROM ledger_transactions WHERE player_id = $1)::text AS transactions`,
      [latePlayer],
    );
    expect(left.rows).toEqual([{ accounts: "0", transactions: "0" }]);
    expect(await asApp(late)).toBe("ok");
  });

  it("privileges: the runtime role's exact ledger grants; the reader and PUBLIC get nothing", async () => {
    const tables = await admin.query(
      `SELECT table_name || ':' || privilege_type AS p FROM information_schema.role_table_grants
        WHERE grantee = $1 AND table_name LIKE 'ledger\\_%' ORDER BY 1`,
      [ROLES.app],
    );
    expect(tables.rows.map((x) => x.p)).toEqual([
      "ledger_accounts:SELECT",
      "ledger_currencies:SELECT",
      "ledger_entries:SELECT",
      "ledger_transactions:SELECT",
    ]);
    const cols = await admin.query(
      `SELECT privilege_type || ' ' || table_name || '.' || column_name AS c
         FROM information_schema.column_privileges
        WHERE grantee = $1 AND table_name LIKE 'ledger\\_%' AND privilege_type IN ('INSERT', 'UPDATE')
        ORDER BY 1`,
      [ROLES.app],
    );
    expect(cols.rows.map((x) => x.c)).toEqual(
      [
        "INSERT ledger_accounts.currency",
        "INSERT ledger_accounts.player_id",
        "INSERT ledger_entries.account_id",
        "INSERT ledger_entries.amount_minor",
        "INSERT ledger_entries.currency",
        "INSERT ledger_entries.leg",
        "INSERT ledger_entries.tx_seq",
        "INSERT ledger_transactions.amount_minor",
        "INSERT ledger_transactions.authority_epoch",
        "INSERT ledger_transactions.bet_id",
        "INSERT ledger_transactions.currency",
        "INSERT ledger_transactions.digest",
        "INSERT ledger_transactions.entry_count",
        "INSERT ledger_transactions.idempotency_key",
        "INSERT ledger_transactions.kind",
        "INSERT ledger_transactions.player_id",
        "INSERT ledger_transactions.round_number",
        "INSERT ledger_transactions.stake_minor",
        "UPDATE ledger_accounts.balance_minor",
        "UPDATE ledger_accounts.ledger_seq",
      ].sort(),
    );
    const none = await admin.query(
      `SELECT c.relname, g.who FROM pg_class c CROSS JOIN (VALUES ($1), ('public')) AS g(who)
        WHERE c.relname LIKE 'ledger\\_%' AND c.relkind = 'r'
          AND (has_table_privilege(g.who, c.oid, 'SELECT') OR has_table_privilege(g.who, c.oid, 'INSERT')
               OR has_table_privilege(g.who, c.oid, 'UPDATE'))`,
      [ROLES.reader],
    );
    expect(none.rows).toEqual([]);
    expect(await sqlCode(reader, "SELECT 1 FROM ledger_transactions")).toBe("42501");
    const publicExec = await admin.query(
      `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname LIKE 'ledger\\_%'
          AND has_function_privilege('public', p.oid, 'EXECUTE')`,
    );
    expect(publicExec.rows).toEqual([]);
    const definer = await admin.query(
      `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname LIKE 'ledger\\_%' AND p.prosecdef`,
    );
    expect(definer.rows).toEqual([]);
    await expect(assertLeastPrivilege(app)).resolves.toMatchObject({
      superuser: false,
      forbidden: [],
    });
  });
});
