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
import { LedgerStoreError, type LedgerStore } from "../../src/ledger/store";
import type { PostingPlan } from "../../src/ledger/types";
import { createPool } from "../../src/persistence/db";
import { PgLedgerStore } from "../../src/persistence/ledger-store";
import { InternalLedgerWallet } from "../../src/settlement/internal-ledger-wallet";
import { MemoryLedgerStore } from "../helpers/memory-ledger-store";
import {
  addPlayers,
  addRound,
  TEST_CURRENCY,
  commitProxy,
  ledgerDatabase,
  setLease,
  sqlCode,
  verified,
  type CommitProxy,
  type LedgerTestDatabase,
} from "../helpers/pg-ledger";
import { describePg, sleep } from "../helpers/pg";

/** A second fixture currency (test databases only, like TEST_CURRENCY). */
const AQB = "AQB";
/** Refused by the database itself: nothing applied. */
const REFUSED = { status: "unavailable", applied: "no", reason: "store-rejected" };
const INDETERMINATE = { status: "unavailable", applied: "unknown", reason: "commit-indeterminate" };

function grantPlan(playerId: string, amountMinor: bigint): PostingPlan {
  const command = { kind: "grant" as const, playerId, currency: TEST_CURRENCY, amountMinor };
  return {
    kind: "grant",
    key: keyOf(command),
    digest: digestOf(command),
    playerId,
    currency: TEST_CURRENCY,
    betId: null,
    roundNumber: null,
    authorityEpoch: 1n,
    amountMinor,
    stakeMinor: null,
    entries: grantEntries(playerId, TEST_CURRENCY, amountMinor),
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
    currency: TEST_CURRENCY,
    stakeMinor: s,
    roundNumber,
  };
  return {
    kind: "stake",
    key: keyOf(command),
    digest: digestOf(command),
    playerId,
    currency: TEST_CURRENCY,
    betId,
    roundNumber,
    authorityEpoch: epoch,
    amountMinor: s,
    stakeMinor: s,
    entries: stakeEntries(playerId, TEST_CURRENCY, s),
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
    expect(
      (
        await wallet.grant({
          playerId: p,
          currency: TEST_CURRENCY,
          amountMinor: amount,
          authorityEpoch: 1n,
        })
      ).status,
    ).toBe("ok");
    return p;
  };
  const stake = (playerId: string, stakeMinor: bigint, betId = randomUUID(), authorityEpoch = 1n) =>
    wallet.reserveStake({
      betId,
      playerId,
      currency: TEST_CURRENCY,
      stakeMinor,
      roundNumber: round,
      authorityEpoch,
    });
  /** The settlement identity of a bet at epoch 1. */
  const own = (betId: string, playerId: string, currency = TEST_CURRENCY) => ({
    betId,
    playerId,
    currency,
    authorityEpoch: 1n,
  });
  const count = async (sql: string, values: unknown[] = []) =>
    BigInt(((await admin.query(sql, values)).rows[0] as { n: string }).n);

  beforeAll(async () => {
    db = await ledgerDatabase();
    admin = db.admin;
    await admin.query(
      "INSERT INTO ledger_currencies (code, minor_exponent, is_play_money) VALUES ($1, 2, true)",
      [AQB],
    );
    app = db.rolePool("app", { max: 12 });
    store = new PgLedgerStore(app);
    wallet = new InternalLedgerWallet(store);
    free.push(...(await addPlayers(admin, 120)));
    await setLease(admin, 1n);
    round = await addRound(admin, 1n);
  }, 120_000);
  afterEach(async () => {
    await setLease(admin, 1n);
    await verified(admin); // for the stakes of the next test: it counts for 180 seconds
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
      expect(await wallet.balance(p, TEST_CURRENCY)).toMatchObject({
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
        ...own(b1, p),
        kind: "cashout",
        payoutMinor: odd * 100n + 1n,
      });
      expect(win.status === "ok" && win.balance.balanceMinor).toBe(odd * 102n + 1n);
      expect(await wallet.settleLoss(own(b1, p))).toEqual({
        status: "already-settled",
        betId: b1,
        settledBy: "cashout",
      });
      expect(await wallet.voidBet(own(randomUUID(), p))).toMatchObject({
        status: "unknown-bet",
      });
      const b2 = randomUUID();
      expect((await stake(p, 7n, b2)).status).toBe("ok");
      expect(await wallet.settleWin({ ...own(b2, p), kind: "jackpot", payoutMinor: 6n })).toEqual({
        status: "invalid",
        reason: "payout-below-stake",
      });
      expect(
        await wallet.settleWin({
          ...own(b2, p),
          kind: "jackpot",
          payoutMinor: MAX_MINOR,
        }),
      ).toEqual({
        status: "not-representable",
      });
      expect((await wallet.voidBet(own(b2, p))).status).toBe("ok");
      const b3 = randomUUID();
      expect((await stake(p, 1n, b3)).status).toBe("ok");
      const loss = await wallet.settleLoss(own(b3, p));
      expect(loss.status === "ok" && loss.transaction.entries).toHaveLength(2);
      // A replay comes back exactly as the original, entries in posting order.
      const again = await wallet.settleWin({
        ...own(b1, p),
        kind: "cashout",
        payoutMinor: odd * 100n + 1n,
      });
      expect(win.status).toBe("ok");
      expect(again).toEqual({
        status: "replayed",
        transaction: (win as { transaction: unknown }).transaction,
      });
    });

    it("an unknown player or currency is refused by the database (store-rejected), nothing applied", async () => {
      expect(
        await wallet.grant({
          playerId: randomUUID(),
          currency: TEST_CURRENCY,
          amountMinor: 5n,
          authorityEpoch: 1n,
        }),
      ).toEqual({
        status: "unavailable",
        applied: "no",
        reason: "store-rejected",
      });
      const p = player();
      expect(
        await wallet.grant({ playerId: p, currency: "XQZ", amountMinor: 5n, authorityEpoch: 1n }),
      ).toMatchObject({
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
          await s.lockPlayerAccount(p, TEST_CURRENCY);
          expect(await s.findByKey(grantKey(p))).toBeNull();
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
          await s.lockPlayerAccount(p, TEST_CURRENCY);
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
      expect(
        await viaProxy.grant({
          playerId: p,
          currency: TEST_CURRENCY,
          amountMinor: 40n,
          authorityEpoch: 1n,
        }),
      ).toEqual(INDETERMINATE);
      await dropped;
      await sleep(200);
      expect(
        await count("SELECT count(*)::text AS n FROM ledger_transactions WHERE player_id = $1", [
          p,
        ]),
      ).toBe(0n);
      expect(
        (
          await wallet.grant({
            playerId: p,
            currency: TEST_CURRENCY,
            amountMinor: 40n,
            authorityEpoch: 1n,
          })
        ).status,
      ).toBe("ok");
      expect(
        (
          await wallet.grant({
            playerId: p,
            currency: TEST_CURRENCY,
            amountMinor: 40n,
            authorityEpoch: 1n,
          })
        ).status,
      ).toBe("replayed");
    });

    it("COMMIT answer lost: applied unknown; it DID commit; the retry replays", async () => {
      const p = player();
      const dropped = proxy!.arm("drop-after");
      expect(
        await viaProxy.grant({
          playerId: p,
          currency: TEST_CURRENCY,
          amountMinor: 41n,
          authorityEpoch: 1n,
        }),
      ).toEqual(INDETERMINATE);
      await dropped;
      expect(
        await count("SELECT count(*)::text AS n FROM ledger_transactions WHERE player_id = $1", [
          p,
        ]),
      ).toBe(1n);
      expect(
        (
          await wallet.grant({
            playerId: p,
            currency: TEST_CURRENCY,
            amountMinor: 41n,
            authorityEpoch: 1n,
          })
        ).status,
      ).toBe("replayed");
      expect(await wallet.balance(p, TEST_CURRENCY)).toMatchObject({
        balance: { balanceMinor: 41n },
      });
    });

    it("a stake with an unknown outcome, then a void: it refunds a committed stake, or finds no bet", async () => {
      const p = await funded(100n);
      for (const [mode, voided] of [
        ["drop-before", "unknown-bet"],
        ["drop-after", "ok"],
      ] as const) {
        const b = randomUUID();
        const dropped = proxy!.arm(mode);
        expect(
          await viaProxy.reserveStake({
            ...own(b, p),
            stakeMinor: 10n,
            roundNumber: round,
          }),
        ).toEqual(INDETERMINATE);
        await dropped;
        expect([mode, (await wallet.voidBet(own(b, p))).status]).toEqual([mode, voided]);
        expect(await wallet.balance(p, TEST_CURRENCY)).toMatchObject({
          balance: { balanceMinor: 100n },
        });
      }
    });
  });

  // O-9 Option C on real locks: one unit is held open after its writes, a second command is started
  // and OBSERVED waiting for it (pg_blocking_pids), then the first commits or rolls back.
  describe("account-row serialization (O-9 Option C)", () => {
    type End = "commit" | "rollback";
    const HOLD = "aqd-ledger-hold";
    const WAIT = "aqd-ledger-wait";
    let holdStore: PgLedgerStore;
    let waiter: InternalLedgerWallet;
    beforeAll(() => {
      const limits = {
        max: 1,
        lockTimeoutMs: 15_000,
        statementTimeoutMs: 20_000,
        idleInTransactionMs: 60_000,
      };
      holdStore = new PgLedgerStore(db.rolePool("app", { ...limits, applicationName: HOLD }));
      waiter = new InternalLedgerWallet(
        new PgLedgerStore(db.rolePool("app", { ...limits, applicationName: WAIT })),
      );
    });

    /** Runs `first` up to its COMMIT, `second` until it waits for it, then ends `first`. */
    async function race<A extends { status: string }, B extends { status: string }>(
      first: (w: InternalLedgerWallet) => Promise<A>,
      second: (w: InternalLedgerWallet) => Promise<B>,
      end: End,
    ): Promise<{ first: A; second: B; advisoryLocks: bigint }> {
      let finish!: (how: End) => void;
      const gate = new Promise<End>((r) => (finish = r));
      let ready!: () => void;
      const written = new Promise<void>((r) => (ready = r));
      const gated: LedgerStore = {
        playerAccount: (p, c) => holdStore.playerAccount(p, c),
        transact: (work) =>
          holdStore.transact(async (s) => {
            const result = await work(s);
            ready();
            if ((await gate) === "rollback") {
              throw new LedgerStoreError("unavailable", "rolled back by the test");
            }
            return result;
          }),
      };
      const held = first(new InternalLedgerWallet(gated));
      try {
        await Promise.race([
          written,
          held.then((r) => Promise.reject(new Error(`the held unit ended: ${r.status}`))),
        ]);
        let ended = false;
        const waiting = second(waiter).finally(() => (ended = true));
        for (let i = 0; ; i += 1) {
          const blocked = await count(
            `SELECT count(*)::text AS n FROM pg_stat_activity w JOIN pg_stat_activity h
                 ON h.pid = ANY (pg_blocking_pids(w.pid))
              WHERE w.datname = current_database() AND h.datname = current_database()
                AND w.application_name = $1 AND h.application_name = $2`,
            [WAIT, HOLD],
          );
          if (blocked === 1n) break;
          if (ended) throw new Error(`did not wait: ${(await waiting).status}`);
          if (i >= 500) throw new Error("the second unit was never observed waiting");
          await sleep(10);
        }
        const advisoryLocks = await count(
          `SELECT count(*)::text AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
            WHERE l.locktype = 'advisory' AND a.application_name IN ($1, $2)`,
          [WAIT, HOLD],
        );
        finish(end);
        return { first: await held, second: await waiting, advisoryLocks };
      } finally {
        finish("rollback");
        await held;
      }
    }
    const stakeOn = (playerId: string, betId: string, stakeMinor = 10n) => ({
      ...own(betId, playerId),
      stakeMinor,
      roundNumber: round,
    });
    const balanceOf = async (playerId: string, currency = TEST_CURRENCY) => {
      const r = await wallet.balance(playerId, currency);
      return r.status === "ok" ? r.balance.balanceMinor : r.status;
    };
    const keyed = (key: string) =>
      count("SELECT count(*)::text AS n FROM ledger_transactions WHERE idempotency_key = $1", [
        key,
      ]);
    const accounts = (playerId: string) =>
      count("SELECT count(*)::text AS n FROM ledger_accounts WHERE player_id = $1", [playerId]);

    it("the runtime role cannot take an advisory lock, and no ledger unit holds one", async () => {
      expect(await sqlCode(app, "SELECT pg_advisory_xact_lock(1::bigint)")).toBe("42501");
      const p = await funded(100n);
      const b = randomUUID();
      const r = await race(
        (w) => w.reserveStake(stakeOn(p, b)),
        (w) => w.settleLoss(own(b, p)),
        "commit",
      );
      expect([r.first.status, r.second.status, r.advisoryLocks]).toEqual(["ok", "ok", 0n]);
    });

    it("a void waits for its stake in flight: commit → refunded once, rollback → unknown bet", async () => {
      const p = await funded(100n);
      for (const [end, first, second] of [
        ["commit", "ok", "ok"],
        ["rollback", "unavailable", "unknown-bet"],
      ] as const) {
        const b = randomUUID();
        const r = await race(
          (w) => w.reserveStake(stakeOn(p, b)),
          (w) => w.voidBet(own(b, p)),
          end,
        );
        expect([end, r.first.status, r.second.status]).toEqual([end, first, second]);
        expect(await balanceOf(p)).toBe(100n);
        expect(await keyed(betKey("void", b))).toBe(end === "commit" ? 1n : 0n);
      }
    });

    it("the same command retried while in flight: commit → replayed, rollback → applied once", async () => {
      const p = await funded(100n);
      let expected = 100n;
      for (const [end, second] of [
        ["commit", "replayed"],
        ["rollback", "ok"],
      ] as const) {
        const b = randomUUID();
        const again = (w: InternalLedgerWallet) => w.reserveStake(stakeOn(p, b));
        const r = await race(again, again, end);
        expect([end, r.second.status]).toEqual([end, second]);
        expected -= 10n;
        expect(await balanceOf(p)).toBe(expected);
        expect((await again(wallet)).status).toBe("replayed");
      }
    });

    it("an absent account created by two units at once: one row, or none if nothing applied", async () => {
      const grant = (p: string) => (w: InternalLedgerWallet) =>
        w.grant({ playerId: p, currency: TEST_CURRENCY, amountMinor: 100n, authorityEpoch: 1n });
      for (const [end, status] of [
        ["commit", "replayed"],
        ["rollback", "ok"],
      ] as const) {
        const p = player();
        expect([end, (await race(grant(p), grant(p), end)).second.status]).toEqual([end, status]);
        expect([await accounts(p), await balanceOf(p)]).toEqual([1n, 100n]);
      }
      for (const [end, status, rows, balance] of [
        ["commit", "ok", 1n, 90n],
        ["rollback", "insufficient-funds", 0n, 0n],
      ] as const) {
        const p = player();
        const r = await race(grant(p), (w) => w.reserveStake(stakeOn(p, randomUUID())), end);
        expect([end, r.second.status]).toEqual([end, status]);
        expect([await accounts(p), await balanceOf(p)]).toEqual([rows, balance]);
      }
    });

    it("D3: two players on one bet id: the loser applies nothing and then conflicts; a rollback lets it proceed", async () => {
      const [p, q] = [await funded(100n), await funded(100n)];
      const b = randomUUID();
      const lost = await race(
        (w) => w.reserveStake(stakeOn(p, b)),
        (w) => w.reserveStake(stakeOn(q, b)),
        "commit",
      );
      expect(lost.first.status).toBe("ok");
      expect(lost.second).toEqual(REFUSED);
      expect([await balanceOf(p), await balanceOf(q)]).toEqual([90n, 100n]);
      for (let i = 0; i < 2; i += 1) {
        expect(await wallet.reserveStake(stakeOn(q, b))).toEqual({
          status: "conflict",
          key: betKey("stake", b),
        });
      }
      expect(await keyed(betKey("stake", b))).toBe(1n);
      expect((await wallet.voidBet(own(b, p))).status).toBe("ok"); // the escrow is not stranded

      const b2 = randomUUID();
      const won = await race(
        (w) => w.reserveStake(stakeOn(p, b2)),
        (w) => w.reserveStake(stakeOn(q, b2)),
        "rollback",
      );
      expect(won.second.status).toBe("ok");
      expect([await balanceOf(p), await balanceOf(q)]).toEqual([100n, 90n]);
      expect((await wallet.voidBet(own(b2, q))).status).toBe("ok");
    });

    it("D3: one player's initial grant in two currencies: one grant, no second account, then a conflict", async () => {
      const grant = (p: string, currency: string) => (w: InternalLedgerWallet) =>
        w.grant({ playerId: p, currency, amountMinor: 50n, authorityEpoch: 1n });
      const p = player();
      const lost = await race(grant(p, TEST_CURRENCY), grant(p, AQB), "commit");
      expect(lost.first.status).toBe("ok");
      expect(lost.second).toEqual(REFUSED);
      expect([await accounts(p), await keyed(grantKey(p))]).toEqual([1n, 1n]);
      expect(await grant(p, AQB)(wallet)).toEqual({ status: "conflict", key: grantKey(p) });
      expect([await balanceOf(p), await balanceOf(p, AQB)]).toEqual([50n, 0n]);

      const q = player();
      expect((await race(grant(q, TEST_CURRENCY), grant(q, AQB), "rollback")).second.status).toBe(
        "ok",
      );
      expect([await accounts(q), await balanceOf(q), await balanceOf(q, AQB)]).toEqual([
        1n,
        0n,
        50n,
      ]);
    });

    it("a loss and a cashout in flight on one bet: exactly one settles, in either order", async () => {
      const cashout = (p: string, b: string) => (w: InternalLedgerWallet) =>
        w.settleWin({ ...own(b, p), kind: "cashout", payoutMinor: 25n });
      const loss = (p: string, b: string) => (w: InternalLedgerWallet) => w.settleLoss(own(b, p));
      for (const cashoutFirst of [true, false]) {
        for (const end of ["commit", "rollback"] as const) {
          const p = await funded(100n);
          const b = randomUUID();
          expect((await stake(p, 10n, b)).status).toBe("ok");
          const [first, second] = cashoutFirst
            ? [cashout(p, b), loss(p, b)]
            : [loss(p, b), cashout(p, b)];
          const r = await race(first, second, end);
          if (end === "commit") {
            expect(r.first.status).toBe("ok");
            expect(r.second).toEqual({
              status: "already-settled",
              betId: b,
              settledBy: cashoutFirst ? "cashout" : "loss",
            });
          } else {
            expect(r.second.status).toBe("ok");
          }
          const cashedOut = cashoutFirst === (end === "commit");
          expect(await balanceOf(p)).toBe(cashedOut ? 115n : 90n);
          expect((await keyed(betKey("cashout", b))) + (await keyed(betKey("loss", b)))).toBe(1n);
        }
      }
    });

    it("a settlement for another player or currency is a conflict and leaves nothing", async () => {
      const [p, q, absent] = [await funded(100n), await funded(100n), player()];
      const kinds = {
        cashout: (c: ReturnType<typeof own>) =>
          wallet.settleWin({ ...c, kind: "cashout", payoutMinor: 20n }),
        jackpot: (c: ReturnType<typeof own>) =>
          wallet.settleWin({ ...c, kind: "jackpot", payoutMinor: 20n }),
        loss: (c: ReturnType<typeof own>) => wallet.settleLoss(c),
        void: (c: ReturnType<typeof own>) => wallet.voidBet(c),
      };
      for (const [kind, settle] of Object.entries(kinds)) {
        const b = randomUUID();
        expect((await stake(p, 10n, b)).status).toBe("ok");
        const refuseOthers = async (key: string) => {
          for (const other of [own(b, q), own(b, absent), own(b, p, AQB)]) {
            expect([kind, await settle(other)]).toEqual([kind, { status: "conflict", key }]);
          }
        };
        await refuseOthers(betKey("stake", b));
        expect([kind, (await settle(own(b, p))).status]).toEqual([kind, "ok"]);
        await refuseOthers(`${kind}:${b}`);
        expect([kind, (await settle(own(b, p))).status]).toEqual([kind, "replayed"]);
      }
      expect(await balanceOf(q)).toBe(100n);
      expect([await accounts(p), await accounts(absent)]).toEqual([1n, 0n]);
      // A currency that does not exist cannot be locked: refused by the database, nothing applied.
      expect(await wallet.settleLoss(own(randomUUID(), p, "XQZ"))).toEqual(REFUSED);
    });
  });

  describe("authority fencing", () => {
    // P8-9d-4 (migration 0008): an epoch never moves back, so this case advances the lease on its
    // OWN disposable database; the shared fixture above stays at epoch 1 for every other case.
    it("a stale or expired epoch, or another login, applies nothing, grants included", async () => {
      const mine = await ledgerDatabase();
      try {
        const ownStore = new PgLedgerStore(mine.rolePool("app", { max: 2 }));
        const ownWallet = new InternalLedgerWallet(ownStore);
        const [p, q] = await addPlayers(mine.admin, 2);
        await setLease(mine.admin, 1n);
        let ownRound = await addRound(mine.admin, 1n);
        const ownStake = (betId: string, authorityEpoch: bigint) =>
          ownWallet.reserveStake({
            betId,
            playerId: p!,
            currency: TEST_CURRENCY,
            stakeMinor: 10n,
            roundNumber: ownRound,
            authorityEpoch,
          });
        expect(
          (
            await ownWallet.grant({
              playerId: p!,
              currency: TEST_CURRENCY,
              amountMinor: 100n,
              authorityEpoch: 1n,
            })
          ).status,
        ).toBe("ok");
        const b = randomUUID();
        expect(await ownStake(b, 2n)).toEqual({ status: "stale-epoch" });
        await setLease(mine.admin, 2n);
        expect(await ownStake(b, 1n)).toEqual({ status: "stale-epoch" });
        // Migration 0014: a round takes stakes only in the epoch that admitted it.
        await verified(mine.admin);
        expect(await ownStake(b, 2n)).toEqual(REFUSED);
        ownRound = await addRound(mine.admin, 2n);
        expect((await ownStake(b, 2n)).status).toBe("ok");
        await setLease(mine.admin, 2n, true);
        expect(await ownWallet.settleLoss({ ...own(b, p!), authorityEpoch: 2n })).toEqual({
          status: "stale-epoch",
        });
        // Migration 0011: an expired lease, an older epoch, or the other slot's login (right epoch)
        // grants nothing.
        const STALE = { status: "stale-epoch" };
        const grantTo = (wallet: InternalLedgerWallet, authorityEpoch = 2n) =>
          wallet.grant({ playerId: q!, currency: TEST_CURRENCY, amountMinor: 1n, authorityEpoch });
        expect(await grantTo(ownWallet)).toEqual(STALE);
        // The former restore to epoch 1 is an epoch regression: the fixture refuses it.
        await expect(setLease(mine.admin, 1n)).rejects.toThrow(/epoch regression/);
        await setLease(mine.admin, 2n);
        const slotB = new InternalLedgerWallet(
          new PgLedgerStore(mine.rolePool("appB", { max: 2 })),
        );
        expect(await grantTo(slotB)).toEqual(STALE);
        expect(await grantTo(ownWallet, 1n)).toEqual(STALE);
        const accountsOfQ = "SELECT count(*)::text AS n FROM ledger_accounts WHERE player_id = $1";
        expect((await mine.admin.query(accountsOfQ, [q])).rows).toEqual([{ n: "0" }]);
        expect(await grantTo(ownWallet)).toMatchObject({
          status: "ok",
          transaction: { authorityEpoch: 2n },
        });
        expect(
          (
            await mine.admin.query(
              "SELECT count(*)::text AS n FROM ledger_transactions WHERE bet_id = $1",
              [b],
            )
          ).rows[0],
        ).toEqual({ n: "1" });
        const report = reconcile(await ownStore.snapshot());
        expect(report.findings).toEqual([]);
      } finally {
        await mine.drop();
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
        await s.lockPlayerAccount(p, TEST_CURRENCY);
        expect(await s.findByKey(betKey("stake", b))).toBeNull();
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
      expect(await wallet.balance(p, TEST_CURRENCY)).toMatchObject({
        balance: { balanceMinor: 0n },
      });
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
            currency: TEST_CURRENCY,
            stakeMinor: 1n,
            roundNumber: round,
            authorityEpoch: 1n,
          }),
        ).toEqual({ status: "unavailable", applied: "no", reason: "store-unavailable" });
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
      expect(await wallet.balance(p, TEST_CURRENCY)).toMatchObject({
        balance: { balanceMinor: 100n },
      });
    });

    it("N identical commands: one ok, the rest replayed; N grants make one account", async () => {
      const p = player();
      const grants = await Promise.all(
        Array.from({ length: 10 }, () =>
          wallet.grant({
            playerId: p,
            currency: TEST_CURRENCY,
            amountMinor: 500n,
            authorityEpoch: 1n,
          }),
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
          wallet.settleWin({ ...own(b, p), kind: "cashout", payoutMinor: 15n }),
          wallet.settleLoss(own(b, p)),
          wallet.voidBet(own(b, p)),
          wallet.settleWin({ ...own(b, p), kind: "jackpot", payoutMinor: 20n }),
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
                ...own(bet.betId, bet.playerId),
                kind: "cashout",
                payoutMinor: 60n,
              })
            : wallet.voidBet(own(bet.betId, bet.playerId));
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
    const bets: { betId: string; playerId: string }[] = [];
    for (let i = 0; i < 400; i += 1) {
      const p = players[next(players.length)]!;
      const roll = next(10);
      const epoch = next(25) === 0 ? 2n : 1n;
      const known = bets.length > 0 && roll >= 4 ? bets[next(bets.length)]! : null;
      const bet = known?.betId ?? randomUUID();
      // A settlement names its bet's player, or (1 in 12) whichever player was drawn.
      const settled = {
        betId: bet,
        playerId: known === null || next(12) === 0 ? p : known.playerId,
        currency: TEST_CURRENCY,
        authorityEpoch: epoch,
      };
      let run: (w: InternalLedgerWallet) => Promise<unknown>;
      if (roll === 0) {
        const amountMinor = BigInt(1 + next(5_000));
        run = (w) =>
          w.grant({ playerId: p, currency: TEST_CURRENCY, amountMinor, authorityEpoch: epoch });
      } else if (roll < 4) {
        bets.push({ betId: bet, playerId: p });
        const stakeMinor = BigInt(1 + next(400));
        run = (w) =>
          w.reserveStake({
            betId: bet,
            playerId: p,
            currency: TEST_CURRENCY,
            stakeMinor,
            roundNumber: round,
            authorityEpoch: epoch,
          });
      } else if (roll < 6) {
        const payoutMinor = BigInt(next(900));
        const kind = next(2) === 0 ? ("cashout" as const) : ("jackpot" as const);
        run = (w) =>
          w.settleWin({
            ...settled,
            kind,
            payoutMinor: payoutMinor === 0n ? 1n : payoutMinor,
          });
      } else if (roll < 8) {
        run = (w) => w.settleLoss(settled);
      } else {
        run = (w) => w.voidBet(settled);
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
