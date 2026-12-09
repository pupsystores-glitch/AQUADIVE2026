// P8-9b Stage A, Group C: InternalLedgerWallet over PgLedgerStore on a REAL PostgreSQL
// (AQUADIVE_PG_TEST_URL, a disposable loopback test cluster; skipped, never passed, without it).
// Runs as the least-privilege runtime role. Every case ends with the pure reconcile() (P8-9a) on a
// consistent database snapshot.
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { betKey, digestOf, grantKey, keyOf } from "../../src/ledger/keys";
import { MAX_MINOR } from "../../src/ledger/money";
import { grantEntries, stakeEntries } from "../../src/ledger/posting";
import { reconcile } from "../../src/ledger/reconcile";
import type { PostingPlan } from "../../src/ledger/types";
import { createPool } from "../../src/persistence/db";
import { PgLedgerStore } from "../../src/persistence/ledger-store";
import { InternalLedgerWallet } from "../../src/settlement/internal-ledger-wallet";
import { MemoryLedgerStore } from "../helpers/memory-ledger-store";
import {
  addPlayers,
  addRound,
  AQC,
  commitProxy,
  ledgerDatabase,
  setLease,
  type CommitProxy,
  type LedgerTestDatabase,
} from "../helpers/pg-ledger";
import { describePg, sleep } from "../helpers/pg";

const INDETERMINATE = { status: "unavailable", applied: "unknown", reason: "commit-indeterminate" };

function grantPlan(playerId: string, amountMinor: bigint): PostingPlan {
  const command = { kind: "grant" as const, playerId, currency: AQC, amountMinor };
  return {
    kind: "grant",
    key: keyOf(command),
    digest: digestOf(command),
    playerId,
    currency: AQC,
    betId: null,
    roundNumber: null,
    authorityEpoch: null,
    amountMinor,
    stakeMinor: null,
    entries: grantEntries(playerId, AQC, amountMinor),
  };
}

function stakePlan(
  playerId: string,
  betId: string,
  s: bigint,
  roundNumber: bigint,
  epoch: bigint,
): PostingPlan {
  const command = {
    kind: "stake" as const,
    betId,
    playerId,
    currency: AQC,
    stakeMinor: s,
    roundNumber,
  };
  return {
    kind: "stake",
    key: keyOf(command),
    digest: digestOf(command),
    playerId,
    currency: AQC,
    betId,
    roundNumber,
    authorityEpoch: epoch,
    amountMinor: s,
    stakeMinor: s,
    entries: stakeEntries(playerId, AQC, s),
  };
}

describePg("P8-9b PgLedgerStore (real PostgreSQL)", () => {
  let db: LedgerTestDatabase;
  let admin: Pool;
  let app: Pool;
  let store: PgLedgerStore;
  let wallet: InternalLedgerWallet;
  let round: bigint;
  const free: string[] = [];
  const player = () => {
    const p = free.pop();
    if (p === undefined) throw new Error("fixture players exhausted");
    return p;
  };
  const funded = async (amount: bigint) => {
    const p = player();
    expect((await wallet.grant({ playerId: p, currency: AQC, amountMinor: amount })).status).toBe(
      "ok",
    );
    return p;
  };
  const stake = (playerId: string, stakeMinor: bigint, betId = randomUUID(), authorityEpoch = 1n) =>
    wallet.reserveStake({
      betId,
      playerId,
      currency: AQC,
      stakeMinor,
      roundNumber: round,
      authorityEpoch,
    });
  const count = async (sql: string, values: unknown[] = []) =>
    BigInt(((await admin.query(sql, values)).rows[0] as { n: string }).n);

  beforeAll(async () => {
    db = await ledgerDatabase();
    admin = db.admin;
    app = db.rolePool("app", { max: 12 });
    store = new PgLedgerStore(app);
    wallet = new InternalLedgerWallet(store);
    free.push(...(await addPlayers(admin, 80)));
    await setLease(admin, 1n);
    round = await addRound(admin, 1n);
  }, 120_000);
  afterEach(async () => {
    await setLease(admin, 1n);
    const report = reconcile(await store.snapshot());
    expect(report.findings).toEqual([]);
  }, 30_000);
  afterAll(async () => {
    await db?.drop();
  }, 60_000);

  describe("outcomes", () => {
    it("every wallet outcome, with amounts above 2^53 exact through the database", async () => {
      const odd = 2n ** 53n + 1n;
      const p = await funded(odd * 3n);
      expect(await wallet.balance(p, AQC)).toMatchObject({
        status: "ok",
        balance: { balanceMinor: odd * 3n },
      });
      const b1 = randomUUID();
      const s1 = await stake(p, odd, b1);
      expect(s1.status === "ok" && s1.balance.balanceMinor).toBe(odd * 2n);
      expect(await stake(p, odd, b1)).toMatchObject({ status: "replayed" });
      expect(await stake(p, odd + 1n, b1)).toEqual({
        status: "conflict",
        key: betKey("stake", b1),
      });
      expect(await stake(p, odd * 3n)).toMatchObject({ status: "insufficient-funds" });
      const win = await wallet.settleWin({
        betId: b1,
        kind: "cashout",
        payoutMinor: odd * 100n + 1n,
        authorityEpoch: 1n,
      });
      expect(win.status === "ok" && win.balance.balanceMinor).toBe(odd * 102n + 1n);
      expect(await wallet.settleLoss({ betId: b1, authorityEpoch: 1n })).toEqual({
        status: "already-settled",
        betId: b1,
        settledBy: "cashout",
      });
      expect(await wallet.voidBet({ betId: randomUUID(), authorityEpoch: 1n })).toMatchObject({
        status: "unknown-bet",
      });
      const b2 = randomUUID();
      expect((await stake(p, 7n, b2)).status).toBe("ok");
      expect(
        await wallet.settleWin({ betId: b2, kind: "jackpot", payoutMinor: 6n, authorityEpoch: 1n }),
      ).toEqual({
        status: "invalid",
        reason: "payout-below-stake",
      });
      expect(
        await wallet.settleWin({
          betId: b2,
          kind: "jackpot",
          payoutMinor: MAX_MINOR,
          authorityEpoch: 1n,
        }),
      ).toEqual({
        status: "not-representable",
      });
      expect((await wallet.voidBet({ betId: b2, authorityEpoch: 1n })).status).toBe("ok");
      const b3 = randomUUID();
      expect((await stake(p, 1n, b3)).status).toBe("ok");
      const loss = await wallet.settleLoss({ betId: b3, authorityEpoch: 1n });
      expect(loss.status === "ok" && loss.transaction.entries).toHaveLength(2);
      // A replay comes back exactly as the original, entries in posting order.
      const again = await wallet.settleWin({
        betId: b1,
        kind: "cashout",
        payoutMinor: odd * 100n + 1n,
        authorityEpoch: 1n,
      });
      expect(win.status).toBe("ok");
      expect(again).toEqual({
        status: "replayed",
        transaction: (win as { transaction: unknown }).transaction,
      });
    });

    it("an unknown player or currency is refused by the database (store-rejected), nothing applied", async () => {
      expect(
        await wallet.grant({ playerId: randomUUID(), currency: AQC, amountMinor: 5n }),
      ).toEqual({
        status: "unavailable",
        applied: "no",
        reason: "store-rejected",
      });
      const p = player();
      expect(await wallet.grant({ playerId: p, currency: "XQZ", amountMinor: 5n })).toMatchObject({
        status: "unavailable",
        applied: "no",
      });
      expect(
        await count("SELECT count(*)::text AS n FROM ledger_accounts WHERE player_id = $1", [p]),
      ).toBe(0n);
    });
  });

  describe("atomicity", () => {
    it("a refusal, a replay and a throw after an append leave nothing, not even an empty account", async () => {
      const p = player();
      expect(await stake(p, 5n)).toMatchObject({ status: "insufficient-funds" });
      expect(
        await count("SELECT count(*)::text AS n FROM ledger_accounts WHERE player_id = $1", [p]),
      ).toBe(0n);
      await expect(
        store.transact(async (s) => {
          await s.findByKey(grantKey(p));
          await s.lockPlayerAccount(p, AQC);
          expect((await s.append(grantPlan(p, 50n))).status).toBe("appended");
          throw new Error("after the append");
        }),
      ).rejects.toThrow("after the append");
      expect(
        await count("SELECT count(*)::text AS n FROM ledger_transactions WHERE player_id = $1", [
          p,
        ]),
      ).toBe(0n);
      expect(
        await count("SELECT count(*)::text AS n FROM ledger_accounts WHERE player_id = $1", [p]),
      ).toBe(0n);
    });

    it("a backend killed before COMMIT: unavailable, applied no, nothing committed", async () => {
      const killPool = db.rolePool("app", { max: 1, applicationName: "aqd-ledger-kill" });
      const killStore = new PgLedgerStore(killPool);
      const p = player();
      const error = await killStore
        .transact(async (s) => {
          await s.findByKey(grantKey(p));
          expect((await s.append(grantPlan(p, 9n))).status).toBe("appended");
          await admin.query(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'aqd-ledger-kill'",
          );
          await sleep(300);
        })
        .catch((e: unknown) => e);
      expect(error).toMatchObject({ failure: "unavailable" });
      expect(
        await count("SELECT count(*)::text AS n FROM ledger_transactions WHERE player_id = $1", [
          p,
        ]),
      ).toBe(0n);
    });
  });

  describe("indeterminate COMMIT (loopback proxy)", () => {
    let proxy: CommitProxy | null = null;
    let proxyPool: Pool | null = null;
    let viaProxy: InternalLedgerWallet;
    beforeAll(async () => {
      proxy = await commitProxy(db.roleUrl("app"));
      proxyPool = createPool(proxy.via(db.roleUrl("app")), { max: 2 });
      viaProxy = new InternalLedgerWallet(new PgLedgerStore(proxyPool));
    });
    afterAll(async () => {
      await proxyPool?.end().catch(() => undefined);
      await proxy?.close();
    });

    it("COMMIT lost before the server: applied unknown; it did NOT commit; the retry applies once", async () => {
      const p = player();
      const dropped = proxy!.arm("drop-before");
      expect(await viaProxy.grant({ playerId: p, currency: AQC, amountMinor: 40n })).toEqual(
        INDETERMINATE,
      );
      await dropped;
      await sleep(200);
      expect(
        await count("SELECT count(*)::text AS n FROM ledger_transactions WHERE player_id = $1", [
          p,
        ]),
      ).toBe(0n);
      expect((await wallet.grant({ playerId: p, currency: AQC, amountMinor: 40n })).status).toBe(
        "ok",
      );
      expect((await wallet.grant({ playerId: p, currency: AQC, amountMinor: 40n })).status).toBe(
        "replayed",
      );
    });

    it("COMMIT answer lost: applied unknown; it DID commit; the retry replays", async () => {
      const p = player();
      const dropped = proxy!.arm("drop-after");
      expect(await viaProxy.grant({ playerId: p, currency: AQC, amountMinor: 41n })).toEqual(
        INDETERMINATE,
      );
      await dropped;
      expect(
        await count("SELECT count(*)::text AS n FROM ledger_transactions WHERE player_id = $1", [
          p,
        ]),
      ).toBe(1n);
      expect((await wallet.grant({ playerId: p, currency: AQC, amountMinor: 41n })).status).toBe(
        "replayed",
      );
      expect(await wallet.balance(p, AQC)).toMatchObject({ balance: { balanceMinor: 41n } });
    });
  });

  describe("authority fencing", () => {
    // P8-9d-4 (migration 0008): an epoch never moves back, so this case advances the lease on its
    // OWN disposable database; the shared fixture above stays at epoch 1 for every other case.
    it("a stale or expired epoch applies nothing; grants are not fenced", async () => {
      const own = await ledgerDatabase();
      try {
        const ownStore = new PgLedgerStore(own.rolePool("app", { max: 2 }));
        const ownWallet = new InternalLedgerWallet(ownStore);
        const [p, q] = await addPlayers(own.admin, 2);
        await setLease(own.admin, 1n);
        const ownRound = await addRound(own.admin, 1n);
        const ownStake = (betId: string, authorityEpoch: bigint) =>
          ownWallet.reserveStake({
            betId,
            playerId: p!,
            currency: AQC,
            stakeMinor: 10n,
            roundNumber: ownRound,
            authorityEpoch,
          });
        expect(
          (await ownWallet.grant({ playerId: p!, currency: AQC, amountMinor: 100n })).status,
        ).toBe("ok");
        const b = randomUUID();
        expect(await ownStake(b, 2n)).toEqual({ status: "stale-epoch" });
        await setLease(own.admin, 2n);
        expect(await ownStake(b, 1n)).toEqual({ status: "stale-epoch" });
        expect((await ownStake(b, 2n)).status).toBe("ok");
        await setLease(own.admin, 2n, true);
        expect(await ownWallet.settleLoss({ betId: b, authorityEpoch: 2n })).toEqual({
          status: "stale-epoch",
        });
        expect(
          (await ownWallet.grant({ playerId: q!, currency: AQC, amountMinor: 1n })).status,
        ).toBe("ok");
        // The former restore to epoch 1 is an epoch regression: the fixture refuses it.
        await expect(setLease(own.admin, 1n)).rejects.toThrow(/epoch regression/);
        await setLease(own.admin, 2n);
        expect(
          (
            await own.admin.query(
              "SELECT count(*)::text AS n FROM ledger_transactions WHERE bet_id = $1",
              [b],
            )
          ).rows[0],
        ).toEqual({ n: "1" });
        const report = reconcile(await ownStore.snapshot());
        expect(report.findings).toEqual([]);
      } finally {
        await own.drop();
      }
    }, 120_000);

    it("a unit past its fence check blocks a takeover's FOR UPDATE until it ends (G-2)", async () => {
      const p = await funded(100n);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let fenced!: () => void;
      const passed = new Promise<void>((r) => (fenced = r));
      const b = randomUUID();
      const unit = store.transact(async (s) => {
        await s.findByKey(betKey("stake", b));
        await s.lockPlayerAccount(p, AQC);
        expect((await s.append(stakePlan(p, b, 10n, round, 1n))).status).toBe("appended");
        fenced();
        await gate;
      });
      await passed;
      const takeover = await admin.connect();
      try {
        await takeover.query("BEGIN");
        await takeover.query("SET LOCAL lock_timeout = '300ms'");
        await expect(
          takeover.query("SELECT 1 FROM authority_lease WHERE game = 'aquadive' FOR UPDATE"),
        ).rejects.toMatchObject({ code: "55P03" });
        await takeover.query("ROLLBACK");
        release();
        await unit;
        await takeover.query("BEGIN");
        await takeover.query("SET LOCAL lock_timeout = '300ms'");
        await takeover.query("SELECT 1 FROM authority_lease WHERE game = 'aquadive' FOR UPDATE");
        await takeover.query("ROLLBACK");
      } finally {
        takeover.release();
      }
    });
  });

  describe("concurrency", () => {
    it("N concurrent stakes on one player: exactly floor(balance / stake) succeed", async () => {
      const p = await funded(1_000n);
      const results = await Promise.all(Array.from({ length: 14 }, () => stake(p, 100n)));
      expect(results.filter((r) => r.status === "ok")).toHaveLength(10);
      expect(results.filter((r) => r.status === "insufficient-funds")).toHaveLength(4);
      expect(await wallet.balance(p, AQC)).toMatchObject({ balance: { balanceMinor: 0n } });
    });

    it("a player row held past the lock timeout: unavailable, applied no, nothing applied", async () => {
      const p = await funded(100n);
      const short = new InternalLedgerWallet(
        new PgLedgerStore(db.rolePool("app", { max: 1, lockTimeoutMs: 200 })),
      );
      const holder = await admin.connect();
      try {
        await holder.query("BEGIN");
        await holder.query(
          "SELECT 1 FROM ledger_accounts WHERE owner_kind = 'player' AND player_id = $1 FOR UPDATE",
          [p],
        );
        expect(
          await short.reserveStake({
            betId: randomUUID(),
            playerId: p,
            currency: AQC,
            stakeMinor: 1n,
            roundNumber: round,
            authorityEpoch: 1n,
          }),
        ).toEqual({ status: "unavailable", applied: "no", reason: "store-unavailable" });
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
      expect(await wallet.balance(p, AQC)).toMatchObject({ balance: { balanceMinor: 100n } });
    });

    it("N identical commands: one ok, the rest replayed; N grants make one account", async () => {
      const p = player();
      const grants = await Promise.all(
        Array.from({ length: 10 }, () =>
          wallet.grant({ playerId: p, currency: AQC, amountMinor: 500n }),
        ),
      );
      expect(grants.filter((r) => r.status === "ok")).toHaveLength(1);
      expect(grants.filter((r) => r.status === "replayed")).toHaveLength(9);
      expect(
        await count("SELECT count(*)::text AS n FROM ledger_accounts WHERE player_id = $1", [p]),
      ).toBe(1n);
      const b = randomUUID();
      const stakes = await Promise.all(Array.from({ length: 10 }, () => stake(p, 50n, b)));
      expect(stakes.filter((r) => r.status === "ok")).toHaveLength(1);
      expect(stakes.filter((r) => r.status === "replayed")).toHaveLength(9);
    });

    it("cashout, loss and void racing on one bet: one ok, the rest already-settled", async () => {
      const p = await funded(100n);
      for (let i = 0; i < 5; i += 1) {
        const b = randomUUID();
        expect((await stake(p, 10n, b)).status).toBe("ok");
        const results = await Promise.all([
          wallet.settleWin({ betId: b, kind: "cashout", payoutMinor: 15n, authorityEpoch: 1n }),
          wallet.settleLoss({ betId: b, authorityEpoch: 1n }),
          wallet.voidBet({ betId: b, authorityEpoch: 1n }),
          wallet.settleWin({ betId: b, kind: "jackpot", payoutMinor: 20n, authorityEpoch: 1n }),
        ]);
        expect(results.filter((r) => r.status === "ok")).toHaveLength(1);
        expect(results.filter((r) => r.status === "already-settled")).toHaveLength(3);
      }
    });

    it("mixed concurrent load: no deadlock, no timeout, every outcome a business outcome", async () => {
      const players = await Promise.all([1, 2, 3, 4].map(() => funded(10_000n)));
      const bets: { betId: string; playerId: string }[] = [];
      for (let wave = 0; wave < 6; wave += 1) {
        const ops = Array.from({ length: 24 }, (_, i) => {
          const pick = (i * 7 + wave) % 4;
          if (i % 3 !== 0 || bets.length === 0) {
            const betId = randomUUID();
            bets.push({ betId, playerId: players[pick]! });
            return stake(players[pick]!, BigInt(1 + ((i * 13 + wave) % 50)), betId);
          }
          const bet = bets[(i * 5 + wave) % bets.length]!;
          return i % 2 === 0
            ? wallet.settleWin({
                betId: bet.betId,
                kind: "cashout",
                payoutMinor: 60n,
                authorityEpoch: 1n,
              })
            : wallet.voidBet({ betId: bet.betId, authorityEpoch: 1n });
        });
        const results = await Promise.all(ops);
        for (const r of results)
          expect(
            r.status,
            JSON.stringify(r, (_, v) => (typeof v === "bigint" ? `${v}` : v)),
          ).not.toBe("unavailable");
      }
    }, 60_000);
  });
});

describePg("P8-9b differential: PostgreSQL vs the in-memory oracle (seeded, serial)", () => {
  let db: LedgerTestDatabase;
  afterAll(async () => {
    await db?.drop();
  }, 60_000);

  it("the same seeded command sequence gives exactly the same outcomes and the same ledger", async () => {
    db = await ledgerDatabase();
    const players = await addPlayers(db.admin, 4);
    await setLease(db.admin, 1n);
    const round = await addRound(db.admin, 1n);
    const pg = new InternalLedgerWallet(new PgLedgerStore(db.rolePool("app", { max: 2 })));
    const memory = new MemoryLedgerStore();
    const oracle = new InternalLedgerWallet(memory);

    let state = 0x89a5eed1;
    const next = (n: number) => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) % n;
    };
    const bets: string[] = [];
    for (let i = 0; i < 400; i += 1) {
      const p = players[next(players.length)]!;
      const roll = next(10);
      const epoch = next(25) === 0 ? 2n : 1n;
      const bet = bets.length > 0 && roll >= 4 ? bets[next(bets.length)]! : randomUUID();
      let run: (w: InternalLedgerWallet) => Promise<unknown>;
      if (roll === 0) {
        const amountMinor = BigInt(1 + next(5_000));
        run = (w) => w.grant({ playerId: p, currency: AQC, amountMinor });
      } else if (roll < 4) {
        bets.push(bet);
        const stakeMinor = BigInt(1 + next(400));
        run = (w) =>
          w.reserveStake({
            betId: bet,
            playerId: p,
            currency: AQC,
            stakeMinor,
            roundNumber: round,
            authorityEpoch: epoch,
          });
      } else if (roll < 6) {
        const payoutMinor = BigInt(next(900));
        const kind = next(2) === 0 ? ("cashout" as const) : ("jackpot" as const);
        run = (w) =>
          w.settleWin({
            betId: bet,
            kind,
            payoutMinor: payoutMinor === 0n ? 1n : payoutMinor,
            authorityEpoch: epoch,
          });
      } else if (roll < 8) {
        run = (w) => w.settleLoss({ betId: bet, authorityEpoch: epoch });
      } else {
        run = (w) => w.voidBet({ betId: bet, authorityEpoch: epoch });
      }
      memory.currentEpoch = 1n;
      const expected = await run(oracle);
      const actual = await run(pg);
      expect(actual, `step ${i}`).toEqual(expected);
    }
    const pgStore = new PgLedgerStore(db.rolePool("app", { max: 1 }));
    const snapshot = await pgStore.snapshot();
    expect(reconcile(snapshot).findings).toEqual([]);
    expect(snapshot).toEqual(memory.snapshot());
  }, 120_000);
});
