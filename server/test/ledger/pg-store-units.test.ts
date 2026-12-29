// P8-9b Stage A, Group A: PgLedgerStore control flow WITHOUT PostgreSQL. A scripted fake connection
// answers the store's statements, so these tests prove the store's own decisions: statement order
// (player account lock → lookups → lease fence → inserts), COMMIT only after an append and
// sent alone, ROLLBACK otherwise, error classification (gate §3.10), indeterminate COMMIT, and
// connection disposal. They are NOT database evidence: the database's behaviour (locks, triggers,
// constraints) is proven only by pg-schema.test.ts and pg-store.test.ts on a real PostgreSQL.
import { describe, expect, it } from "vitest";
import { betKey, digestOf, grantKey, replenishKey } from "../../src/ledger/keys";
import { MAX_MINOR } from "../../src/ledger/money";
import { grantEntries, stakeEntries } from "../../src/ledger/posting";
import { LedgerStoreError, type LedgerScope } from "../../src/ledger/store";
import type { PostingPlan } from "../../src/ledger/types";
import {
  classifyCommitError,
  classifyStatementError,
  PgLedgerStore,
  subjectOfKey,
  type LedgerClient,
  type LedgerPool,
  type LedgerQueryResult,
} from "../../src/persistence/ledger-store";
import { AquaCoinWallet, InternalLedgerWallet } from "../../src/settlement/internal-ledger-wallet";

const P = "0190a0b0-0000-7000-8000-000000000001";
const B = "0190a0b0-0000-7000-8000-0000000000b1";
const B2 = "0190a0b0-0000-7000-8000-0000000000b2";

const pgError = (code?: string, message = "fake") =>
  Object.assign(new Error(message), code === undefined ? {} : { code });

type Reply = Partial<LedgerQueryResult> | Error;
interface Rule {
  readonly match: RegExp;
  readonly reply: Reply | ((values: unknown[]) => Reply);
  /** How many times the rule applies (default: always). */
  times?: number;
}

/** A label per statement kind, so tests can assert the order. */
function label(sql: string): string {
  const s = sql.replace(/\s+/g, " ").trim();
  if (/^BEGIN/.test(s)) return "begin";
  if (s === "COMMIT") return "commit";
  if (s === "ROLLBACK") return "rollback";
  if (/advisory/i.test(s)) return "advisory";
  if (/FROM authority_lease/.test(s)) return "fence";
  if (/^SELECT t\.seq/.test(s)) return "lookup";
  if (/ AS cooldown_ms FROM /.test(s)) return "economy-state";
  if (/^SELECT id::text AS id, balance_minor/.test(s)) return "player-lock";
  if (/^INSERT INTO ledger_accounts/.test(s)) return "account-insert";
  if (/owner_kind <> 'player'/.test(s)) return "system";
  if (/^INSERT INTO ledger_transactions/.test(s)) return "tx-insert";
  if (/^INSERT INTO ledger_entries/.test(s)) return "entries";
  if (/^UPDATE ledger_accounts/.test(s)) return "projection";
  if (/^SELECT balance_minor/.test(s)) return "account-read";
  return `other:${s.slice(0, 40)}`;
}

class FakeClient implements LedgerClient {
  readonly log: string[] = [];
  readonly sql: string[] = [];
  readonly values: unknown[][] = [];
  released: boolean | undefined = undefined;
  releaseCount = 0;
  private listeners: ((e: Error) => void)[] = [];
  /** Player row: null = no account yet. */
  account: { id: string; balance: bigint; seq: bigint } | null = null;
  constructor(readonly rules: Rule[] = []) {}

  async query(text: string, values: unknown[] = []): Promise<LedgerQueryResult> {
    await Promise.resolve();
    const name = label(text);
    this.log.push(name);
    this.sql.push(text);
    this.values.push(values);
    for (const rule of this.rules) {
      if (!rule.match.test(name) || rule.times === 0) continue;
      if (rule.times !== undefined) rule.times -= 1;
      const reply = typeof rule.reply === "function" ? rule.reply(values) : rule.reply;
      if (reply instanceof Error) throw reply;
      return { rows: [], rowCount: 0, command: name.toUpperCase(), ...reply };
    }
    return this.defaultReply(name, values);
  }

  private defaultReply(name: string, values: unknown[]): LedgerQueryResult {
    const ok = (rows: Record<string, unknown>[] = [], command = "SELECT") => ({
      rows,
      rowCount: rows.length,
      command,
    });
    switch (name) {
      case "begin":
        return ok([], "BEGIN");
      case "commit":
        return ok([], "COMMIT");
      case "rollback":
        return ok([], "ROLLBACK");
      case "player-lock":
        return this.account === null
          ? ok()
          : ok([
              {
                id: this.account.id,
                balance_minor: this.account.balance.toString(),
                ledger_seq: this.account.seq.toString(),
              },
            ]);
      case "account-insert":
        this.account ??= { id: "7", balance: 0n, seq: 0n };
        return ok([], "INSERT");
      case "fence":
        return ok([{ "?column?": 1 }]);
      case "economy-state":
        return ok([{ initial_grant: true, unresolved_bet: false, cooldown_ms: "0" }]);
      case "system":
        return ok([
          { owner_kind: "house", id: "1" },
          { owner_kind: "escrow", id: "2" },
          { owner_kind: "issuance", id: "3" },
        ]);
      case "tx-insert":
        return ok([{ seq: "42" }], "INSERT");
      case "entries": {
        const n = (values[2] as unknown[]).length;
        return { rows: [], rowCount: n, command: "INSERT" };
      }
      case "projection": {
        const a = this.account!;
        a.balance += BigInt(values[0] as string);
        a.seq = BigInt(values[1] as string);
        return ok(
          [{ balance_minor: a.balance.toString(), ledger_seq: a.seq.toString() }],
          "UPDATE",
        );
      }
      case "account-read":
        return this.account === null
          ? ok()
          : ok([
              {
                balance_minor: this.account.balance.toString(),
                ledger_seq: this.account.seq.toString(),
              },
            ]);
      default:
        return ok();
    }
  }

  release(destroy?: boolean): void {
    this.releaseCount += 1;
    this.released = destroy;
  }
  on(_event: "error", listener: (error: Error) => void): unknown {
    this.listeners.push(listener);
    return this;
  }
  off(_event: "error", listener: (error: Error) => void): unknown {
    this.listeners = this.listeners.filter((l) => l !== listener);
    return this;
  }
  emitError(): void {
    for (const l of this.listeners) l(new Error("connection dropped"));
  }
  get listenerCount(): number {
    return this.listeners.length;
  }
  get destroyed(): boolean {
    return this.released === true;
  }
}

class FakePool implements LedgerPool {
  connectError: Error | null = null;
  readonly clients: FakeClient[] = [];
  constructor(private readonly make: () => FakeClient = () => new FakeClient()) {}
  async connect(): Promise<LedgerClient> {
    if (this.connectError !== null) throw this.connectError;
    const c = this.make();
    this.clients.push(c);
    return c;
  }
  readError: Error | null = null;
  readRows: Record<string, unknown>[] = [];
  async query(): Promise<LedgerQueryResult> {
    if (this.readError !== null) throw this.readError;
    return { rows: this.readRows, rowCount: this.readRows.length, command: "SELECT" };
  }
}

function setup(rules: Rule[] = [], account: FakeClient["account"] = null) {
  const pool = new FakePool(() => {
    const c = new FakeClient(rules.map((r) => ({ ...r })));
    c.account = account === null ? null : { ...account };
    return c;
  });
  const store = new PgLedgerStore(pool);
  return {
    pool,
    store,
    wallet: new InternalLedgerWallet(store),
    aqc: new AquaCoinWallet(store),
    last: () => pool.clients.at(-1)!,
  };
}

const stakeCommand = (betId = B, stakeMinor = 300n) => ({
  betId,
  playerId: P,
  currency: "XTS",
  stakeMinor,
  roundNumber: 9n,
  authorityEpoch: 3n,
});

/** A committed transaction row as the lookup statement returns it. */
function stakeRow(betId = B, stake = 300n) {
  return {
    seq: "40",
    key: betKey("stake", betId),
    digest: digestOf({
      kind: "stake",
      betId,
      playerId: P,
      currency: "XTS",
      stakeMinor: stake,
      roundNumber: 9n,
    }),
    kind: "stake",
    player_id: P,
    currency: "XTS",
    bet_id: betId,
    round_number: "9",
    authority_epoch: "3",
    amount_minor: stake.toString(),
    stake_minor: stake.toString(),
    entries: [
      ["player", P, "XTS", (-stake).toString()],
      ["escrow", null, "XTS", stake.toString()],
    ],
  };
}

/** Lookups that find the open bet B: its stake, and no settlement. */
const OPEN_BET: Rule = {
  match: /lookup/,
  reply: (v) => ({ rows: v[0] === betKey("stake", B) ? [stakeRow()] : [] }),
};
/** The bet B as its own account names it. */
const OWN = { betId: B, playerId: P, currency: "XTS" };

describe("error classification (gate §3.10)", () => {
  it("statement failures before COMMIT: rule breaks are rejected, operational ones unavailable", () => {
    for (const code of [
      "23502",
      "23503",
      "23505",
      "23514",
      "AQ002",
      "AQ030",
      "AQ031",
      "42501",
      "22003",
      "22P02",
    ]) {
      expect(classifyStatementError(pgError(code)), code).toBe("rejected");
    }
    for (const code of [
      "55P03",
      "57014",
      "40001",
      "40P01",
      "53300",
      "53200",
      "08006",
      "08003",
      "57P01",
      "57P03",
      "25P03",
      "42P01",
      "XX000",
    ]) {
      expect(classifyStatementError(pgError(code)), code).toBe("unavailable");
    }
    expect(classifyStatementError(new Error("Connection terminated unexpectedly"))).toBe(
      "unavailable",
    );
    expect(classifyStatementError(pgError("ECONNRESET"))).toBe("unavailable");
    expect(classifyStatementError(null)).toBe("unavailable");
  });

  it("COMMIT failures: only an answered refusal or retryable abort proves nothing was applied", () => {
    for (const code of ["23505", "23514", "AQ031", "AQ030"]) {
      expect(classifyCommitError(pgError(code)), code).toBe("rejected");
    }
    expect(classifyCommitError(pgError("40001"))).toBe("unavailable");
    expect(classifyCommitError(pgError("40P01"))).toBe("unavailable");
    for (const code of [
      "08006",
      "08003",
      "08000",
      "57P01",
      "57P02",
      "57P03",
      "57014",
      "53100",
      "XX000",
      "EPIPE",
    ]) {
      expect(classifyCommitError(pgError(code)), code).toBe("indeterminate");
    }
    expect(classifyCommitError(new Error("Connection terminated unexpectedly"))).toBe(
      "indeterminate",
    );
    expect(classifyCommitError(undefined)).toBe("indeterminate");
  });
});

describe("subjects (what a key names)", () => {
  it("a key names its bet, or the player of a grant; anything else has no subject", () => {
    for (const kind of ["stake", "cashout", "loss", "jackpot", "void"] as const) {
      expect(subjectOfKey(betKey(kind, B))).toBe(`bet:${B}`);
    }
    expect(subjectOfKey(grantKey(P))).toBe(`player:${P}`);
    expect(subjectOfKey(replenishKey(P, B))).toBe(`player:${P}`);
    for (const bad of [
      "",
      "stake:",
      `stake:${B.toUpperCase()}`,
      `grant:${P}`,
      `grant:${P}:replenish`,
      `grant:${P}:replenish:x`,
      `bonus:${B}`,
      `stake:${B}:x`,
      `stake:${"z".repeat(36)}`,
    ]) {
      expect(subjectOfKey(bad), bad).toBeNull();
    }
  });
});

describe("unit control flow (fake connection)", () => {
  it("grant: player account lock (created 0/0) → lookup → lease fence → inserts → projection → COMMIT alone", async () => {
    const { wallet, last } = setup();
    const r = await wallet.grant({
      playerId: P,
      currency: "XTS",
      amountMinor: 1_000n,
      authorityEpoch: 3n,
    });
    expect(r.status).toBe("ok");
    expect(r.status === "ok" && r.balance).toEqual({
      balanceMinor: 1_000n,
      currency: "XTS",
      ledgerSeq: 42n,
    });
    const c = last();
    expect(c.log).toEqual([
      "begin",
      "player-lock",
      "account-insert",
      "player-lock",
      "lookup",
      "fence",
      "system",
      "tx-insert",
      "entries",
      "projection",
      "commit",
    ]);
    // The fence and the row carry the command's own epoch.
    expect(c.values[5]).toEqual(["3"]);
    expect(c.values[7]!.slice(6, 11)).toEqual([null, "3", "1000", null, "2"]);
    expect(c.sql[0]).toBe("BEGIN ISOLATION LEVEL READ COMMITTED");
    expect(c.sql.at(-1)).toBe("COMMIT");
    expect(c.sql[1]).toMatch(
      /owner_kind = 'player' AND player_id = \$1::uuid AND currency = \$2\s+FOR UPDATE$/,
    );
    expect(c.values[1]).toEqual([P, "XTS"]);
    expect(c.sql[2]).toMatch(/ON CONFLICT .* DO NOTHING$/);
    expect(c.released).toBe(false);
    expect(c.listenerCount).toBe(0);
  });

  it("stake: the lease fence comes after the account lock and the lookup, and before the insert (G-2, G-3)", async () => {
    const { wallet, last } = setup([], { id: "7", balance: 500n, seq: 12n });
    const r = await wallet.reserveStake(stakeCommand());
    expect(r.status === "ok" && r.balance.balanceMinor).toBe(200n);
    const c = last();
    expect(c.log).toEqual([
      "begin",
      "player-lock",
      "lookup",
      "fence",
      "system",
      "tx-insert",
      "entries",
      "projection",
      "commit",
    ]);
    expect(c.values[3]).toEqual(["3"]);
    expect(c.sql[3]).toMatch(/epoch = \$1::bigint AND expires_at > now\(\) FOR KEY SHARE/);
    // All 64-bit values cross the driver as text.
    const tx = c.values[5]!;
    expect(tx.slice(6, 11)).toEqual(["9", "3", "300", "300", "2"]);
    expect(c.values[6]).toEqual(["42", "XTS", ["1", "2"], ["7", "2"], ["-300", "300"]]);
  });

  it("a loss, which has no player leg, still locks the account before its three lookups", async () => {
    const { wallet, last } = setup([OPEN_BET], { id: "7", balance: 500n, seq: 40n });
    const r = await wallet.settleLoss({ ...OWN, authorityEpoch: 3n });
    expect(r.status === "ok" && r.balance).toEqual({
      balanceMinor: 500n,
      currency: "XTS",
      ledgerSeq: 40n,
    });
    const c = last();
    expect(c.values.at(-2)).toEqual(["7"]);
    expect(c.log).toEqual([
      "begin",
      "player-lock",
      "lookup",
      "lookup",
      "lookup",
      "fence",
      "system",
      "tx-insert",
      "entries",
      "account-read",
      "commit",
    ]);
  });

  it("cashout, jackpot and void: one account lock, then the lookups, the fence and the inserts", async () => {
    for (const run of [
      (w: InternalLedgerWallet) =>
        w.settleWin({ ...OWN, kind: "cashout", payoutMinor: 900n, authorityEpoch: 3n }),
      (w: InternalLedgerWallet) =>
        w.settleWin({ ...OWN, kind: "jackpot", payoutMinor: 900n, authorityEpoch: 3n }),
      (w: InternalLedgerWallet) => w.voidBet({ ...OWN, authorityEpoch: 3n }),
    ]) {
      const { wallet, last } = setup([OPEN_BET], { id: "7", balance: 500n, seq: 40n });
      expect((await run(wallet)).status).toBe("ok");
      expect(last().log).toEqual([
        "begin",
        "player-lock",
        "lookup",
        "lookup",
        "lookup",
        "fence",
        "system",
        "tx-insert",
        "entries",
        "projection",
        "commit",
      ]);
    }
  });

  it("a settlement for another player or currency: conflict, no fence, nothing inserted, ROLLBACK", async () => {
    for (const other of [{ playerId: B2 }, { currency: "XQA" }]) {
      const { wallet, last } = setup([OPEN_BET]);
      expect(await wallet.voidBet({ ...OWN, ...other, authorityEpoch: 3n })).toEqual({
        status: "conflict",
        key: betKey("stake", B),
      });
      // The account it created to lock is rolled back with the unit.
      expect(last().log).toEqual([
        "begin",
        "player-lock",
        "account-insert",
        "player-lock",
        "lookup",
        "lookup",
        "rollback",
      ]);
    }
  });

  it("D3: a key race lost to another account is rejected and rolled back, never retried or replayed; the next attempt conflicts", async () => {
    let committed = false;
    const other = { ...stakeRow(), player_id: B2, digest: "f".repeat(64) };
    const { wallet, pool } = setup(
      [
        { match: /lookup/, reply: () => ({ rows: committed ? [other] : [] }) },
        {
          match: /tx-insert/,
          reply: () => {
            committed = true; // the competing unit committed while this INSERT waited
            return pgError("23505");
          },
        },
      ],
      { id: "7", balance: 500n, seq: 1n },
    );
    expect(await wallet.reserveStake(stakeCommand())).toEqual({
      status: "unavailable",
      applied: "no",
      reason: "store-rejected",
    });
    expect(pool.clients).toHaveLength(1);
    expect(pool.clients[0]!.log.slice(-2)).toEqual(["tx-insert", "rollback"]);
    for (let i = 0; i < 2; i += 1) {
      expect(await wallet.reserveStake(stakeCommand())).toEqual({
        status: "conflict",
        key: betKey("stake", B),
      });
    }
  });

  it("replay: the lookup finds the key → nothing appended → ROLLBACK, never COMMIT", async () => {
    const { wallet, last } = setup([{ match: /lookup/, reply: { rows: [stakeRow()] } }]);
    const r = await wallet.reserveStake(stakeCommand());
    expect(r.status).toBe("replayed");
    if (r.status !== "replayed") return;
    expect(r.transaction.seq).toBe(40n);
    expect(r.transaction.entries).toEqual(stakeEntries(P, "XTS", 300n));
    expect(last().log).toEqual([
      "begin",
      "player-lock",
      "account-insert",
      "player-lock",
      "lookup",
      "rollback",
    ]);
    const conflict = await setup([
      { match: /lookup/, reply: { rows: [stakeRow()] } },
    ]).wallet.reserveStake(stakeCommand(B, 301n));
    expect(conflict).toEqual({ status: "conflict", key: betKey("stake", B) });
  });

  it("a refusal (insufficient funds) rolls back the 0/0 account it created", async () => {
    const { wallet, last } = setup();
    const r = await wallet.reserveStake(stakeCommand());
    expect(r).toEqual({
      status: "insufficient-funds",
      balance: { balanceMinor: 0n, currency: "XTS", ledgerSeq: 0n },
    });
    expect(last().log).toEqual([
      "begin",
      "player-lock",
      "account-insert",
      "player-lock",
      "lookup",
      "rollback",
    ]);
  });

  it("a fresh account (ledger_seq 0) is 'none yet' to the unit, as in the test oracle", async () => {
    const { store } = setup();
    const seen = await store.transact((s) => s.lockPlayerAccount(P, "XTS"));
    expect(seen).toBeNull();
    const held = setup([], { id: "7", balance: 5n, seq: 3n });
    expect(await held.store.transact((s) => s.lockPlayerAccount(P, "XTS"))).toEqual({
      playerId: P,
      currency: "XTS",
      balanceMinor: 5n,
      ledgerSeq: 3n,
    });
    expect(held.last().log.at(-1)).toBe("rollback");
  });

  it("stale epoch from the lease check: nothing inserted, ROLLBACK, outcome stale-epoch", async () => {
    const { wallet, last } = setup([{ match: /fence/, reply: { rows: [] } }], {
      id: "7",
      balance: 500n,
      seq: 1n,
    });
    expect(await wallet.reserveStake(stakeCommand())).toEqual({ status: "stale-epoch" });
    expect(last().log).toEqual(["begin", "player-lock", "lookup", "fence", "rollback"]);
  });

  it("stale epoch from the fence trigger (AQ001 on insert): stale-epoch, ROLLBACK", async () => {
    const { wallet, last } = setup([{ match: /tx-insert/, reply: pgError("AQ001") }], {
      id: "7",
      balance: 500n,
      seq: 1n,
    });
    expect(await wallet.reserveStake(stakeCommand())).toEqual({ status: "stale-epoch" });
    expect(last().log.at(-1)).toBe("rollback");
    expect(last().log).not.toContain("commit");
  });

  it("a fenced unit refuses any further operation and never commits", async () => {
    const { store, last } = setup([{ match: /fence/, reply: { rows: [] } }], {
      id: "7",
      balance: 500n,
      seq: 1n,
    });
    const plan: PostingPlan = {
      kind: "stake",
      key: betKey("stake", B),
      digest: "0".repeat(64),
      playerId: P,
      currency: "XTS",
      betId: B,
      roundNumber: 9n,
      authorityEpoch: 3n,
      amountMinor: 300n,
      stakeMinor: 300n,
      entries: stakeEntries(P, "XTS", 300n),
    };
    await expect(
      store.transact(async (s) => {
        await s.lockPlayerAccount(P, "XTS");
        expect((await s.append(plan)).status).toBe("stale-epoch");
        return s.append(plan);
      }),
    ).rejects.toMatchObject({ failure: "rejected" });
    expect(last().log).not.toContain("commit");
    expect(last().log.at(-1)).toBe("rollback");
  });

  it("statement failures: rejected or unavailable, ROLLBACK, nothing committed", async () => {
    const dup = setup([{ match: /tx-insert/, reply: pgError("23505") }], {
      id: "7",
      balance: 500n,
      seq: 1n,
    });
    expect(await dup.wallet.reserveStake(stakeCommand())).toEqual({
      status: "unavailable",
      applied: "no",
      reason: "store-rejected",
    });
    expect(dup.last().log.at(-1)).toBe("rollback");
    const busy = setup([{ match: /player-lock/, reply: pgError("55P03") }]);
    expect(await busy.wallet.reserveStake(stakeCommand())).toEqual({
      status: "unavailable",
      applied: "no",
      reason: "store-unavailable",
    });
    expect(busy.last().log).not.toContain("commit");
    const lost = setup([
      { match: /lookup/, reply: new Error("Connection terminated unexpectedly") },
    ]);
    expect(
      await lost.wallet.grant({
        playerId: P,
        currency: "XTS",
        amountMinor: 1n,
        authorityEpoch: 3n,
      }),
    ).toMatchObject({
      status: "unavailable",
      applied: "no",
    });
  });

  it("COMMIT: connection lost / no answer → indeterminate (applied unknown), connection destroyed", async () => {
    for (const reply of [
      new Error("Connection terminated unexpectedly"),
      pgError("08006"),
      pgError("57P01"),
      pgError("57014"),
    ]) {
      const { wallet, last } = setup([{ match: /commit/, reply }]);
      expect(
        await wallet.grant({ playerId: P, currency: "XTS", amountMinor: 1n, authorityEpoch: 3n }),
      ).toEqual({
        status: "unavailable",
        applied: "unknown",
        reason: "commit-indeterminate",
      });
      expect(last().destroyed).toBe(true);
      expect(last().log.at(-1)).toBe("commit");
    }
  });

  it("COMMIT refused by a deferred check, answered ROLLBACK, or 40001: applied no", async () => {
    const cases: [Reply, string][] = [
      [pgError("AQ031"), "store-rejected"],
      [pgError("23505"), "store-rejected"],
      [{ command: "ROLLBACK" }, "store-rejected"],
      [pgError("40001"), "store-unavailable"],
      [pgError("40P01"), "store-unavailable"],
    ];
    for (const [reply, reason] of cases) {
      const { wallet, last } = setup([{ match: /commit/, reply }]);
      expect(
        await wallet.grant({ playerId: P, currency: "XTS", amountMinor: 1n, authorityEpoch: 3n }),
      ).toEqual({
        status: "unavailable",
        applied: "no",
        reason,
      });
      expect(last().destroyed).toBe(true);
    }
  });

  it("work that throws: ROLLBACK and the same error, unchanged", async () => {
    const { store, last } = setup();
    const boom = new Error("boom");
    await expect(
      store.transact(async (s) => {
        await s.lockPlayerAccount(P, "XTS");
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(last().log.at(-1)).toBe("rollback");
    expect(last().destroyed).toBe(false);
  });

  it("a failed ROLLBACK destroys the connection", async () => {
    const { store, last } = setup([{ match: /rollback/, reply: new Error("socket gone") }]);
    await expect(store.transact(async () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect(last().destroyed).toBe(true);
    const refused = setup([{ match: /rollback/, reply: new Error("socket gone") }]);
    expect(await refused.store.transact(async () => "nothing appended")).toBe("nothing appended");
    expect(refused.last().destroyed).toBe(true);
  });

  it("connect or BEGIN failure: unavailable, applied no; BEGIN failure destroys the connection", async () => {
    const a = setup();
    a.pool.connectError = new Error("ECONNREFUSED");
    await expect(a.store.transact(async () => 1)).rejects.toMatchObject({ failure: "unavailable" });
    expect(
      await a.wallet.grant({ playerId: P, currency: "XTS", amountMinor: 1n, authorityEpoch: 3n }),
    ).toMatchObject({
      status: "unavailable",
      applied: "no",
    });
    const b = setup([{ match: /begin/, reply: pgError("57P03") }]);
    await expect(b.store.transact(async () => 1)).rejects.toMatchObject({ failure: "unavailable" });
    expect(b.last().destroyed).toBe(true);
  });

  it("an error event before COMMIT: no COMMIT is sent, unavailable, destroyed", async () => {
    const { store, last } = setup([], { id: "7", balance: 500n, seq: 1n });
    const plan: PostingPlan = {
      kind: "grant",
      key: grantKey(P),
      digest: "0".repeat(64),
      playerId: P,
      currency: "XTS",
      betId: null,
      roundNumber: null,
      authorityEpoch: 3n,
      amountMinor: 5n,
      stakeMinor: null,
      entries: [
        { account: { owner: "issuance", currency: "XTS" }, currency: "XTS", amountMinor: -5n },
        {
          account: { owner: "player", playerId: P, currency: "XTS" },
          currency: "XTS",
          amountMinor: 5n,
        },
      ],
    };
    await expect(
      store.transact(async (s) => {
        await s.lockPlayerAccount(P, "XTS");
        await s.append(plan);
        last().emitError();
      }),
    ).rejects.toMatchObject({ failure: "unavailable" });
    expect(last().log).not.toContain("commit");
    expect(last().destroyed).toBe(true);
  });
});

describe("grants are fenced by the command's own epoch (Holder-Binding A.1)", () => {
  const command = { playerId: P, currency: "XTS", amountMinor: 5n, authorityEpoch: 3n };
  const grantRow = (epoch: string | null) => ({
    seq: "40",
    key: grantKey(P),
    digest: digestOf({ kind: "grant", playerId: P, currency: "XTS", amountMinor: 5n }),
    kind: "grant",
    player_id: P,
    currency: "XTS",
    bet_id: null,
    round_number: null,
    authority_epoch: epoch,
    amount_minor: "5",
    stake_minor: null,
    entries: [
      ["issuance", null, "XTS", "-5"],
      ["player", P, "XTS", "5"],
    ],
  });
  const BEFORE_FENCE = ["begin", "player-lock", "account-insert", "player-lock", "lookup"];

  it("a stale epoch at the lease check: nothing inserted, the account it created is rolled back", async () => {
    const { wallet, pool, last } = setup([{ match: /fence/, reply: { rows: [] } }]);
    expect(await wallet.grant(command)).toEqual({ status: "stale-epoch" });
    expect(last().log).toEqual([...BEFORE_FENCE, "fence", "rollback"]);
    expect(last().values[5]).toEqual(["3"]);
    expect(pool.clients).toHaveLength(1); // no second attempt
  });

  it("the database's refusals: another login or epoch (AQ001) is stale-epoch, no epoch (AQ042) store-rejected", async () => {
    for (const [code, outcome] of [
      ["AQ001", { status: "stale-epoch" }],
      ["AQ042", { status: "unavailable", applied: "no", reason: "store-rejected" }],
    ] as const) {
      const { wallet, pool, last } = setup([{ match: /tx-insert/, reply: pgError(code) }]);
      expect(await wallet.grant(command)).toEqual(outcome);
      expect(last().log.slice(-2)).toEqual(["tx-insert", "rollback"]);
      expect(pool.clients).toHaveLength(1);
    }
  });

  it("a committed grant (epoch 1, or historical without one) replays under epoch 3: no fence, no write", async () => {
    for (const [stored, epoch] of [
      ["1", 1n],
      [null, null],
    ] as const) {
      const { wallet, last } = setup([{ match: /lookup/, reply: { rows: [grantRow(stored)] } }]);
      expect(await wallet.grant(command)).toMatchObject({
        status: "replayed",
        transaction: { seq: 40n, authorityEpoch: epoch },
      });
      expect(last().log).toEqual([...BEFORE_FENCE, "rollback"]);
      expect(await wallet.grant({ ...command, amountMinor: 6n })).toEqual({
        status: "conflict",
        key: grantKey(P),
      });
      expect(last().log).toEqual([...BEFORE_FENCE, "rollback"]);
    }
  });

  it("an uncertain COMMIT, then a takeover: never retried by itself; a retry sends the same epoch and is stale", async () => {
    let takenOver = false;
    const { wallet, pool, last } = setup([
      { match: /commit/, reply: new Error("Connection terminated unexpectedly") },
      { match: /fence/, reply: () => ({ rows: takenOver ? [] : [{}] }) },
    ]);
    expect(await wallet.grant(command)).toMatchObject({ applied: "unknown" });
    expect(pool.clients).toHaveLength(1);
    expect(last().destroyed).toBe(true);
    takenOver = true;
    // A new connection gains nothing: the command still carries its own epoch.
    expect(await wallet.grant(command)).toEqual({ status: "stale-epoch" });
    expect(pool.clients).toHaveLength(2);
    for (const c of pool.clients) {
      const lease = c.sql.flatMap((s, i) => (s.includes("authority_lease") ? [i] : []));
      expect(lease).toHaveLength(1);
      expect(c.sql[lease[0]!]).toMatch(/^SELECT 1 FROM authority_lease/); // compared, never read
      expect(c.values[lease[0]!]).toEqual(["3"]);
    }
  });
});

describe("the AquaCoin economy (migration 0012, G2-1 … G2-3)", () => {
  const command = { playerId: P, requestId: B, authorityEpoch: 3n };
  const LOW = { id: "7", balance: 999n, seq: 5n };
  const DECIDE = ["begin", "player-lock", "lookup", "economy-state"];
  const REFUSED = { status: "unavailable", applied: "no", reason: "store-rejected" };
  const state = (row: Record<string, unknown>): Rule => ({
    match: /economy-state/,
    reply: { rows: [{ initial_grant: true, unresolved_bet: false, cooldown_ms: "0", ...row }] },
  });

  it("replenish: lock → lookup → state → fence → inserts → projection → COMMIT", async () => {
    const { aqc, last } = setup([], LOW);
    const r = await aqc.replenish(command);
    expect(r).toMatchObject({ status: "ok", balance: { balanceMinor: 50_999n, currency: "AQC" } });
    const c = last();
    expect(c.log).toEqual([
      ...DECIDE,
      "fence",
      "system",
      "tx-insert",
      "entries",
      "projection",
      "commit",
    ]);
    expect(c.values[2]).toEqual([replenishKey(P, B)]);
    expect(c.values[3]).toEqual([P, "AQC", grantKey(P)]);
    expect(c.values[4]).toEqual(["3"]);
    expect(c.values[6]!.slice(0, 1)).toEqual([replenishKey(P, B)]);
    expect(c.values[6]).toContain("50000");
    // The time is the database's; no statement carries one.
    expect(c.sql[3]).toMatch(/interval '24 hours' - now\(\)/);
    expect(c.sql[6]).not.toMatch(/created_at/);
  });

  it("not eligible: nothing inserted, no fence, ROLLBACK, and why", async () => {
    for (const [row, account, reason, retryAfterMs] of [
      [{ initial_grant: false }, null, "no-initial-grant", null],
      [{ unresolved_bet: true }, LOW, "unresolved-bet", null],
      [{}, { ...LOW, balance: 1_000n }, "balance-not-low", null],
      [{ cooldown_ms: "1" }, LOW, "cooldown", 1n],
    ] as const) {
      const { aqc, last } = setup([state(row)], account);
      expect(await aqc.replenish(command)).toMatchObject({
        status: "not-eligible",
        reason,
        retryAfterMs,
        balance: { balanceMinor: account?.balance ?? 0n },
      });
      expect(last().log.slice(-2)).toEqual(["economy-state", "rollback"]);
    }
  });

  it("a state the database did not answer properly is a defect, never eligibility", async () => {
    for (const row of [
      { initial_grant: null },
      { initial_grant: "t" },
      { unresolved_bet: undefined },
      { cooldown_ms: null },
      { cooldown_ms: "-1" },
      { cooldown_ms: "1.5" },
    ]) {
      const { aqc, last } = setup([state(row)], LOW);
      expect(await aqc.replenish(command), JSON.stringify(row)).toEqual(REFUSED);
      expect(last().log).toEqual([...DECIDE, "rollback"]);
    }
  });

  it("a committed request replays before any eligibility check, under any epoch", async () => {
    const row = {
      ...stakeRow(),
      key: replenishKey(P, B),
      digest: digestOf({
        kind: "replenish",
        playerId: P,
        requestId: B,
        currency: "AQC",
        amountMinor: 50_000n,
      }),
      kind: "grant",
      currency: "AQC",
      bet_id: null,
      round_number: null,
      authority_epoch: "1",
      amount_minor: "50000",
      stake_minor: null,
      entries: [
        ["issuance", null, "AQC", "-50000"],
        ["player", P, "AQC", "50000"],
      ],
    };
    const { aqc, last } = setup([{ match: /lookup/, reply: { rows: [row] } }], LOW);
    expect(await aqc.replenish(command)).toMatchObject({
      status: "replayed",
      transaction: { seq: 40n, authorityEpoch: 1n },
    });
    expect(last().log).toEqual(["begin", "player-lock", "lookup", "rollback"]);
  });

  it("the database's refusals: AQ043 is store-rejected, the fence stale-epoch; one attempt", async () => {
    for (const [code, outcome] of [
      ["AQ043", REFUSED],
      ["AQ001", { status: "stale-epoch" }],
    ] as const) {
      const { aqc, pool, last } = setup([{ match: /tx-insert/, reply: pgError(code) }], LOW);
      expect(await aqc.replenish(command)).toEqual(outcome);
      expect(last().log.slice(-2)).toEqual(["tx-insert", "rollback"]);
      expect(pool.clients).toHaveLength(1);
    }
  });

  it("an unanswered COMMIT is unknown, never retried by itself", async () => {
    const lost = new Error("Connection terminated unexpectedly");
    const { aqc, pool } = setup([{ match: /commit/, reply: lost }], LOW);
    expect(await aqc.replenish(command)).toEqual({
      status: "unavailable",
      applied: "unknown",
      reason: "commit-indeterminate",
    });
    expect(pool.clients).toHaveLength(1);
  });

  it("G2-2: a new AQC initial grant of another amount is refused before the fence", async () => {
    for (const amountMinor of [1n, 50_000n, 99_999n, 100_001n]) {
      const { wallet, last } = setup();
      const grant = { playerId: P, currency: "AQC", amountMinor, authorityEpoch: 3n };
      expect(await wallet.grant(grant)).toEqual(REFUSED);
      expect(last().log).not.toContain("fence");
      expect(last().log.at(-1)).toBe("rollback");
    }
    const { aqc, last } = setup();
    expect(await aqc.grantInitial({ playerId: P, authorityEpoch: 3n })).toMatchObject({
      status: "ok",
      balance: { balanceMinor: 100_000n, currency: "AQC" },
    });
    expect(last().log.at(-1)).toBe("commit");
  });

  it("the store itself refuses a replenishment of another amount or currency", async () => {
    for (const [currency, amountMinor] of [
      ["AQC", 50_001n],
      ["AQC", 100_000n],
      ["XTS", 50_000n],
    ] as const) {
      const { store, last } = setup([], LOW);
      const plan: PostingPlan = {
        kind: "grant",
        key: replenishKey(P, B),
        digest: digestOf({ kind: "replenish", playerId: P, requestId: B, currency, amountMinor }),
        playerId: P,
        currency,
        betId: null,
        roundNumber: null,
        authorityEpoch: 3n,
        amountMinor,
        stakeMinor: null,
        entries: grantEntries(P, currency, amountMinor),
      };
      await expect(
        store.transact(async (s) => {
          await s.lockPlayerAccount(P, currency);
          return s.append(plan);
        }),
      ).rejects.toMatchObject({ failure: "rejected" });
      expect(last().log).toEqual(["begin", "player-lock", "rollback"]);
    }
  });

  it("the state needs the account lock first", async () => {
    const { store, last } = setup([], LOW);
    await expect(store.transact((s) => s.replenishmentState())).rejects.toMatchObject({
      failure: "rejected",
    });
    expect(last().log).toEqual(["begin", "rollback"]);
  });
});

describe("unit discipline (lock order and misuse are defects, never committed)", () => {
  const grantPlan = (amount = 5n): PostingPlan => ({
    kind: "grant",
    key: grantKey(P),
    digest: "0".repeat(64),
    playerId: P,
    currency: "XTS",
    betId: null,
    roundNumber: null,
    authorityEpoch: 3n,
    amountMinor: amount,
    stakeMinor: null,
    entries: [
      { account: { owner: "issuance", currency: "XTS" }, currency: "XTS", amountMinor: -amount },
      {
        account: { owner: "player", playerId: P, currency: "XTS" },
        currency: "XTS",
        amountMinor: amount,
      },
    ],
  });

  async function refused(work: (s: LedgerScope) => Promise<unknown>) {
    const { store, last } = setup([], { id: "7", balance: 500n, seq: 1n });
    const error = await store.transact(work).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(LedgerStoreError);
    expect((error as LedgerStoreError).failure).toBe("rejected");
    expect(last().log).not.toContain("commit");
    expect(last().log.at(-1)).toBe("rollback");
    return last();
  }

  it("no lookup and no append before the account lock: refused before any statement", async () => {
    for (const work of [
      (s: LedgerScope) => s.findByKey(betKey("stake", B)),
      (s: LedgerScope) => s.findTerminal(B),
      (s: LedgerScope) => s.append(grantPlan()),
    ]) {
      expect((await refused(work)).log).toEqual(["begin", "rollback"]);
    }
  });

  it("one player account per unit: neither another player nor another currency", async () => {
    for (const [playerId, currency] of [
      ["0190a0b0-0000-7000-8000-000000000002", "XTS"],
      [P, "XQA"],
    ] as const) {
      const c = await refused(async (s) => {
        await s.lockPlayerAccount(P, "XTS");
        await s.lockPlayerAccount(playerId, currency);
      });
      expect(c.log).toEqual(["begin", "player-lock", "rollback"]);
    }
  });

  it("an append for an account other than the locked one is refused before the fence", async () => {
    const c = await refused(async (s) => {
      await s.lockPlayerAccount(B2, "XTS");
      await s.append(grantPlan());
    });
    expect(c.log).toEqual(["begin", "player-lock", "rollback"]);
  });

  it("malformed keys and ids are refused before any statement", async () => {
    const c = await refused((s) => s.findByKey("stake:not-a-uuid"));
    expect(c.log).toEqual(["begin", "rollback"]);
    await refused((s) => s.findTerminal("nope"));
    await refused((s) => s.lockPlayerAccount(P, "aqc"));
  });

  it("an invalid plan is refused before any insert", async () => {
    const bad = { ...grantPlan(), entries: grantPlan().entries.slice(0, 1) };
    const c = await refused((s) => s.append(bad));
    expect(c.log).toEqual(["begin", "rollback"]);
    const foreign = {
      ...grantPlan(),
      entries: [
        grantPlan().entries[0]!,
        {
          account: { owner: "player" as const, playerId: B, currency: "XTS" },
          currency: "XTS",
          amountMinor: 5n,
        },
      ],
    };
    await refused((s) => s.append(foreign));
    await refused((s) => s.append({ ...grantPlan(), key: grantKey(B) }));
  });

  it("a new grant or stake without a valid epoch is refused before the fence", async () => {
    for (const authorityEpoch of [null, undefined, 0n, 2n ** 63n, 3, "3"]) {
      for (const plan of [
        grantPlan(),
        { ...grantPlan(), kind: "stake", key: betKey("stake", B), betId: B, stakeMinor: 5n },
      ]) {
        const c = await refused(async (s) => {
          await s.lockPlayerAccount(P, "XTS");
          await s.append({ ...plan, authorityEpoch } as PostingPlan);
        });
        expect(c.log).toEqual(["begin", "player-lock", "rollback"]);
      }
    }
  });

  it("concurrent operations in one unit are refused", async () => {
    await refused(async (s) => {
      await s.lockPlayerAccount(P, "XTS");
      await Promise.all([s.findByKey(grantKey(P)), s.findByKey(grantKey(P))]);
    });
  });

  it("an append left running when work returns sends nothing after the unit ends (no autocommit)", async () => {
    const { store, last } = setup([], { id: "7", balance: 500n, seq: 1n });
    await expect(
      store.transact(async (s) => {
        await s.lockPlayerAccount(P, "XTS");
        void s.append(grantPlan()).catch(() => undefined);
        return "returned early";
      }),
    ).rejects.toMatchObject({ failure: "rejected" });
    expect(last().log).toEqual(["begin", "player-lock", "fence", "rollback"]);
  });

  it("a swallowed failure still prevents COMMIT and is thrown", async () => {
    const { store, last } = setup([{ match: /entries/, reply: pgError("23503") }], {
      id: "7",
      balance: 1n,
      seq: 1n,
    });
    await expect(
      store.transact(async (s) => {
        await s.lockPlayerAccount(P, "XTS");
        await s.append(grantPlan()).catch(() => undefined);
        return "pretend ok";
      }),
    ).rejects.toMatchObject({ failure: "rejected" });
    expect(last().log).not.toContain("commit");
  });

  it("a scope used after its unit ended is refused", async () => {
    const { store } = setup();
    let escaped: LedgerScope | null = null;
    await store.transact(async (s) => {
      escaped = s;
    });
    await expect(escaped!.findByKey(grantKey(P))).rejects.toBeInstanceOf(LedgerStoreError);
  });
});

describe("64-bit values (no JavaScript number holds money)", () => {
  it("amounts above 2^53 and MAX_MINOR round-trip exactly as text", async () => {
    const odd = 2n ** 53n + 1n;
    const { wallet, last } = setup([], { id: "7", balance: MAX_MINOR - odd, seq: 1n });
    const r = await wallet.grant({
      playerId: P,
      currency: "XTS",
      amountMinor: odd,
      authorityEpoch: 3n,
    });
    expect(r.status === "ok" && r.balance.balanceMinor).toBe(MAX_MINOR);
    expect(last().values.find((v) => v.includes(odd.toString()))).toBeDefined();
  });

  it("a malformed numeric field from the database is a defect, not a guess", async () => {
    for (const amount of ["1e3", "", "12.5", " 1", "99999999999999999999"]) {
      const { wallet } = setup([
        { match: /lookup/, reply: { rows: [{ ...stakeRow(), amount_minor: amount }] } },
      ]);
      expect(await wallet.reserveStake(stakeCommand()), amount).toEqual({
        status: "unavailable",
        applied: "no",
        reason: "store-rejected",
      });
    }
  });

  it("playerAccount: a read; any failure is unavailable", async () => {
    const { pool, store, wallet } = setup();
    expect(await store.playerAccount(P, "XTS")).toBeNull();
    pool.readRows = [{ balance_minor: MAX_MINOR.toString(), ledger_seq: "9223372036854775807" }];
    expect(await store.playerAccount(P, "XTS")).toEqual({
      playerId: P,
      currency: "XTS",
      balanceMinor: MAX_MINOR,
      ledgerSeq: 2n ** 63n - 1n,
    });
    pool.readError = pgError("57P01");
    await expect(store.playerAccount(P, "XTS")).rejects.toMatchObject({ failure: "unavailable" });
    expect(await wallet.balance(P, "XTS")).toEqual({
      status: "unavailable",
      applied: "no",
      reason: "store-unavailable",
    });
  });
});
