// P8-9a InternalLedgerWallet over the in-memory oracle (contract L-4 – L-9). A test model only:
// it does NOT prove PostgreSQL transaction, locking or constraint behaviour (P8-9b).
import { beforeEach, describe, expect, it } from "vitest";
import { digestOf, MAX_INT64 } from "../../src/ledger/keys";
import { MAX_MINOR } from "../../src/ledger/money";
import { reconcile } from "../../src/ledger/reconcile";
import { LedgerStoreError, type LedgerScope, type LedgerStore } from "../../src/ledger/store";
import type { PostingPlan, TerminalKind } from "../../src/ledger/types";
import { InternalLedgerWallet } from "../../src/settlement/internal-ledger-wallet";
import type { GrantCommand, SettleOutcome } from "../../src/settlement/wallet-port";
import { MemoryLedgerStore } from "../helpers/memory-ledger-store";

const P1 = "0190a0b0-0000-7000-8000-000000000001";
const P2 = "0190a0b0-0000-7000-8000-000000000002";
let betCounter = 0;
const newBet = () => `0190a0b0-0000-7000-8000-${(++betCounter).toString(16).padStart(12, "0")}`;

let store: MemoryLedgerStore;
let wallet: InternalLedgerWallet;

beforeEach(() => {
  store = new MemoryLedgerStore();
  wallet = new InternalLedgerWallet(store);
});

const balanceOf = async (playerId: string, currency = "XTS") => {
  const r = await wallet.balance(playerId, currency);
  if (r.status !== "ok") throw new Error(`balance: ${r.status}`);
  return r.balance;
};
const derived = (account: string) => reconcile(store.snapshot()).balances.get(account) ?? 0n;
const expectConsistent = () => {
  const report = reconcile(store.snapshot());
  expect(report.findings).toEqual([]);
  return report;
};
const grant = (playerId: string, amountMinor: bigint, currency = "XTS", authorityEpoch = 1n) =>
  wallet.grant({ playerId, currency, amountMinor, authorityEpoch });
const stake = (betId: string, playerId: string, stakeMinor: bigint, extra: object = {}) =>
  wallet.reserveStake({
    betId,
    playerId,
    currency: "XTS",
    stakeMinor,
    roundNumber: 1n,
    authorityEpoch: 1n,
    ...extra,
  });
const settle = (
  betId: string,
  kind: TerminalKind,
  payoutMinor = 0n,
  epoch = 1n,
  { playerId = P1, currency = "XTS" } = {},
) => {
  const bet = { betId, playerId, currency, authorityEpoch: epoch };
  return kind === "cashout" || kind === "jackpot"
    ? wallet.settleWin({ ...bet, kind, payoutMinor })
    : kind === "loss"
      ? wallet.settleLoss(bet)
      : wallet.voidBet(bet);
};

describe("grant (L-8: mechanism only, amount required, nothing calls it)", () => {
  it("credits the player from the issuance account", async () => {
    const r = await grant(P1, 100_000n);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.transaction.key).toBe(`grant:${P1}:initial`);
    expect(r.transaction.authorityEpoch).toBe(1n);
    expect(r.balance).toEqual({
      balanceMinor: 100_000n,
      currency: "XTS",
      ledgerSeq: r.transaction.seq,
    });
    expect(derived("issuance:XTS")).toBe(-100_000n);
    expectConsistent();
  });

  it("an identical replay returns the original transaction and changes nothing", async () => {
    const first = await grant(P1, 500n);
    const before = store.snapshot();
    const again = await grant(P1, 500n);
    expect(again.status).toBe("replayed");
    if (first.status !== "ok" || again.status !== "replayed") return;
    expect(again.transaction).toBe(first.transaction);
    expect(store.snapshot()).toEqual(before);
  });

  it("the same key with different content is a conflict and changes nothing", async () => {
    await grant(P1, 500n);
    const before = store.snapshot();
    expect(await grant(P1, 501n)).toEqual({ status: "conflict", key: `grant:${P1}:initial` });
    expect((await grant(P1, 500n, "XQA")).status).toBe("conflict");
    expect(store.snapshot()).toEqual(before);
  });

  it("refuses malformed commands before touching the store", async () => {
    for (const amountMinor of [0n, -1n, MAX_MINOR + 1n, 5 as unknown as bigint]) {
      expect(await grant(P1, amountMinor)).toEqual({ status: "invalid", reason: "amount" });
    }
    expect(
      await wallet.grant({ playerId: "p1", currency: "XTS", amountMinor: 1n, authorityEpoch: 1n }),
    ).toEqual({
      status: "invalid",
      reason: "player-id",
    });
    expect(await grant(P1, 1n, "xts")).toEqual({ status: "invalid", reason: "currency" });
    expect(store.transactionCount).toBe(0);
    expect(store.commits + store.aborts).toBe(0);
  });
});

describe("grant: the authority epoch it was authorized under (Holder-Binding A.1)", () => {
  const STALE = { status: "stale-epoch" };

  it("a missing, malformed or out-of-range epoch is invalid before the store is touched", async () => {
    for (const epoch of [undefined, null, 1, "1", true, {}, 0n, -1n, MAX_INT64 + 1n]) {
      const command = { playerId: P1, currency: "XTS", amountMinor: 1n, authorityEpoch: epoch };
      expect(await wallet.grant(command as GrantCommand), String(epoch)).toEqual({
        status: "invalid",
        reason: "epoch",
      });
    }
    const missing = { playerId: P1, currency: "XTS", amountMinor: 1n } as GrantCommand;
    expect(await wallet.grant(missing)).toEqual({ status: "invalid", reason: "epoch" });
    expect(store.commits + store.aborts).toBe(0);
  });

  it("only the current epoch grants: an older, a later and an A → B → A epoch leave nothing", async () => {
    await grant(P1, 500n); // epoch 1: A's first tenure
    const before = store.snapshot();
    for (const current of [2n, 3n]) {
      // 2: a restart, or B; 3: A again. Epoch 1 never becomes valid again.
      store.currentEpoch = current;
      expect(await grant(P2, 5n, "XTS", 1n)).toEqual(STALE);
    }
    expect(await grant(P2, 5n, "XTS", 4n)).toEqual(STALE);
    expect(store.snapshot()).toEqual(before);
    const r = await grant(P2, 5n, "XTS", 3n);
    // The refusals took no sequence number either.
    expect(r).toMatchObject({ status: "ok", transaction: { authorityEpoch: 3n, seq: 2n } });
    expectConsistent();
  });

  it("a committed grant replays under any epoch, unchanged; different content is still a conflict", async () => {
    const first = await grant(P1, 500n);
    if (first.status !== "ok") throw new Error("grant failed");
    store.currentEpoch = 7n;
    const before = store.snapshot();
    // The new holder (7) and the stale one (1): one answer, the original transaction and epoch.
    for (const epoch of [7n, 1n]) {
      expect(await grant(P1, 500n, "XTS", epoch)).toEqual({
        status: "replayed",
        transaction: first.transaction,
      });
      const conflict = { status: "conflict", key: first.transaction.key };
      expect(await grant(P1, 501n, "XTS", epoch)).toEqual(conflict);
      expect(await grant(P1, 500n, "XQA", epoch)).toEqual(conflict);
    }
    expect(first.transaction.authorityEpoch).toBe(1n);
    expect(store.snapshot()).toEqual(before);
  });

  it("an uncertain COMMIT across an epoch change: replayed if it committed, else only the new epoch applies it", async () => {
    for (const [fault, playerId] of [
      ["indeterminate-committed", P1],
      ["indeterminate-lost", P2],
    ] as const) {
      const old = store.currentEpoch;
      store.faults.push(fault);
      const units = store.commits + store.aborts;
      expect(await grant(playerId, 40n, "XTS", old)).toEqual({
        status: "unavailable",
        applied: "unknown",
        reason: "commit-indeterminate",
      });
      expect(store.commits + store.aborts).toBe(units + 1); // one unit: nothing was retried
      store.currentEpoch = old + 1n;
      const committed = fault === "indeterminate-committed";
      expect((await grant(playerId, 40n, "XTS", old)).status).toBe(
        committed ? "replayed" : "stale-epoch",
      );
      const next = await grant(playerId, 40n, "XTS", old + 1n);
      expect(next).toMatchObject({
        status: committed ? "replayed" : "ok",
        transaction: { authorityEpoch: committed ? old : old + 1n },
      });
      expect(await balanceOf(playerId)).toMatchObject({ balanceMinor: 40n });
    }
    expectConsistent();
  });

  it("the command's epoch is the one it was called with, even if the object changes meanwhile", async () => {
    const command = { playerId: P1, currency: "XTS", amountMinor: 5n, authorityEpoch: 1n };
    store.currentEpoch = 2n;
    const running = wallet.grant(command);
    Object.assign(command, { authorityEpoch: 2n, amountMinor: 9n });
    expect(await running).toEqual(STALE);
    expect(store.transactionCount).toBe(0);
  });

  it("a historical grant without an epoch replays as it is, or conflicts; nothing is appended", async () => {
    await grant(P1, 500n);
    const historical = Object.freeze({
      ...store.snapshot().transactions[0]!,
      authorityEpoch: null,
    });
    const old = new InternalLedgerWallet({
      transact: (work) =>
        work({
          lockPlayerAccount: () => Promise.resolve(null),
          findByKey: () => Promise.resolve(historical),
          findTerminal: () => Promise.resolve(null),
          append: () => Promise.reject(new Error("must not append")),
        }),
      playerAccount: () => Promise.resolve(null),
    });
    const command = { playerId: P1, currency: "XTS", amountMinor: 500n, authorityEpoch: 9n };
    expect(await old.grant(command)).toEqual({ status: "replayed", transaction: historical });
    expect(await old.grant({ ...command, amountMinor: 1n })).toEqual({
      status: "conflict",
      key: historical.key,
    });
  });

  it("the grant's key and digest are unchanged and do not depend on the epoch (fixed value)", async () => {
    // SHA-256 of ["aquadive.ledger.v1","grant","<P1>","<currency>","500"].
    const AQC_DIGEST = "875992d09e070b4b77a10dab1ce2f5a8d0bfc27f13ea0e1fd65395710eb71d75";
    const DIGEST = "6fe0cc997353cbad02dc22df1e015033efbbb78a17df1e423c718c8cde58aefe";
    for (const [currency, digest] of [
      ["AQC", AQC_DIGEST],
      ["XTS", DIGEST],
    ] as const) {
      expect(digestOf({ kind: "grant", playerId: P1, currency, amountMinor: 500n })).toBe(digest);
    }
    for (const epoch of [1n, 8n]) {
      store = new MemoryLedgerStore();
      wallet = new InternalLedgerWallet(store);
      store.currentEpoch = epoch;
      expect(await grant(P1, 500n, "XTS", epoch)).toMatchObject({
        transaction: { key: `grant:${P1}:initial`, digest: DIGEST, authorityEpoch: epoch },
      });
    }
  });

  it("the oracle refuses a new grant without an epoch, as the database does", async () => {
    await grant(P1, 5n);
    const { seq: _seq, ...plan } = store.snapshot().transactions[0]!;
    store = new MemoryLedgerStore();
    const append = store.transact(async (scope) => {
      await scope.lockPlayerAccount(P1, "XTS");
      return scope.append({ ...plan, authorityEpoch: null });
    });
    await expect(append).rejects.toMatchObject({ failure: "rejected" });
    expect(store.transactionCount).toBe(0);
  });
});

describe("reserveStake (L-6)", () => {
  it("moves the stake from the player to escrow", async () => {
    await grant(P1, 1_000n);
    const bet = newBet();
    const r = await stake(bet, P1, 300n);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.balance.balanceMinor).toBe(700n);
    expect(r.transaction.key).toBe(`stake:${bet}`);
    expect(derived("escrow:XTS")).toBe(300n);
    expectConsistent();
  });

  it("refuses a stake above the available balance, with no effect", async () => {
    await grant(P1, 100n);
    const before = store.snapshot();
    const r = await stake(newBet(), P1, 101n);
    expect(r).toEqual({
      status: "insufficient-funds",
      balance: { balanceMinor: 100n, currency: "XTS", ledgerSeq: 1n },
    });
    expect(store.snapshot()).toEqual(before);
  });

  it("refuses any stake from a player without an account, and creates no account", async () => {
    const r = await stake(newBet(), P2, 1n);
    expect(r).toEqual({
      status: "insufficient-funds",
      balance: { balanceMinor: 0n, currency: "XTS", ledgerSeq: 0n },
    });
    expect(store.snapshot()).toMatchObject({ transactions: [], playerAccounts: [] });
  });

  it("accepts a stake of exactly the balance, leaving zero", async () => {
    await grant(P1, 100n);
    const r = await stake(newBet(), P1, 100n);
    expect(r.status === "ok" && r.balance.balanceMinor).toBe(0n);
    expect((await stake(newBet(), P1, 1n)).status).toBe("insufficient-funds");
  });

  it("one reservation per bet: a replay changes nothing, other content conflicts", async () => {
    await grant(P1, 1_000n);
    await grant(P2, 1_000n);
    const bet = newBet();
    const first = await stake(bet, P1, 100n);
    const before = store.snapshot();
    const replay = await stake(bet, P1, 100n);
    expect(replay.status).toBe("replayed");
    if (first.status === "ok" && replay.status === "replayed") {
      expect(replay.transaction).toBe(first.transaction);
    }
    for (const extra of [
      { stakeMinor: 101n },
      { roundNumber: 2n },
      { playerId: P2 },
      { currency: "XQA" },
    ]) {
      expect(await stake(bet, P1, 100n, extra)).toEqual({
        status: "conflict",
        key: `stake:${bet}`,
      });
    }
    expect(store.snapshot()).toEqual(before);
    // seq 1 = P1's grant, 2 = P2's grant, 3 = this stake.
    expect(await balanceOf(P1)).toEqual({ balanceMinor: 900n, currency: "XTS", ledgerSeq: 3n });
  });

  it("refuses malformed commands", async () => {
    const bet = newBet();
    expect(await stake("bet", P1, 1n)).toEqual({ status: "invalid", reason: "bet-id" });
    expect(await stake(bet, P1, 0n)).toEqual({ status: "invalid", reason: "amount" });
    expect(await stake(bet, P1, 1n, { roundNumber: 0n })).toEqual({
      status: "invalid",
      reason: "round-number",
    });
    expect(await stake(bet, P1, 1n, { authorityEpoch: 0n })).toEqual({
      status: "invalid",
      reason: "epoch",
    });
  });
});

describe("settlement (L-6, L-9)", () => {
  let bet: string;
  beforeEach(async () => {
    await grant(P1, 1_000n);
    bet = newBet();
    await stake(bet, P1, 100n);
  });

  it("cashout: player +payout, house −(payout − stake), escrow back to zero", async () => {
    const r = await settle(bet, "cashout", 263n);
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.balance.balanceMinor).toBe(1_163n);
    expect(r.transaction).toMatchObject({ kind: "cashout", amountMinor: 263n, stakeMinor: 100n });
    expect(derived("house:XTS")).toBe(-163n);
    expect(derived("escrow:XTS")).toBe(0n);
    expectConsistent();
  });

  it("jackpot: the same posting as a cashout under its own key", async () => {
    const r = await settle(bet, "jackpot", 50_000n);
    expect(r.status === "ok" && r.transaction.key).toBe(`jackpot:${bet}`);
    expect(await balanceOf(P1)).toMatchObject({ balanceMinor: 50_900n });
    expect(derived("house:XTS")).toBe(-49_900n);
    expect(derived("escrow:XTS")).toBe(0n);
    expectConsistent();
  });

  it("a win paying exactly the stake posts two legs", async () => {
    const r = await settle(bet, "cashout", 100n);
    expect(r.status === "ok" && r.transaction.entries.length).toBe(2);
    expect(derived("house:XTS")).toBe(0n);
    expect(await balanceOf(P1)).toMatchObject({ balanceMinor: 1_000n });
    expectConsistent();
  });

  it("refuses a win below the stake (multiplier < 1.00), with no effect", async () => {
    const before = store.snapshot();
    expect(await settle(bet, "cashout", 99n)).toEqual({
      status: "invalid",
      reason: "payout-below-stake",
    });
    expect(store.snapshot()).toEqual(before);
  });

  it("loss: escrow to house; the player's balance and ledgerSeq do not move", async () => {
    const before = await balanceOf(P1);
    const r = await settle(bet, "loss");
    expect(r.status).toBe("ok");
    expect(await balanceOf(P1)).toEqual(before);
    expect(derived("house:XTS")).toBe(100n);
    expect(derived("escrow:XTS")).toBe(0n);
    expectConsistent();
  });

  it("void: the stake returns to the player", async () => {
    const r = await settle(bet, "void");
    expect(r.status === "ok" && r.balance.balanceMinor).toBe(1_000n);
    expect(derived("escrow:XTS")).toBe(0n);
    expect(derived("house:XTS")).toBe(0n);
    expectConsistent();
  });

  it("an unknown bet cannot settle, under any kind", async () => {
    const unknown = newBet();
    for (const kind of ["cashout", "jackpot", "loss", "void"] as const) {
      expect(await settle(unknown, kind, 100n)).toEqual({ status: "unknown-bet", betId: unknown });
    }
  });

  it("a bet whose stake was refused stays unknown", async () => {
    const refused = newBet();
    expect((await stake(refused, P1, 10_000n)).status).toBe("insufficient-funds");
    expect(await settle(refused, "loss")).toEqual({ status: "unknown-bet", betId: refused });
  });

  const KINDS: readonly TerminalKind[] = ["cashout", "jackpot", "loss", "void"];
  for (const first of KINDS) {
    for (const second of KINDS) {
      it(`settles once: ${first} then ${second}`, async () => {
        const r1 = await settle(bet, first, 150n);
        expect(r1.status).toBe("ok");
        const before = store.snapshot();
        const r2 = await settle(bet, second, 150n);
        if (first === second) {
          expect(r2.status).toBe("replayed");
        } else {
          expect(r2).toEqual({ status: "already-settled", betId: bet, settledBy: first });
        }
        expect(store.snapshot()).toEqual(before);
        expect(derived("escrow:XTS")).toBe(0n);
        expectConsistent();
      });
    }
  }

  it("a win replayed with another payout is a conflict, with no effect", async () => {
    await settle(bet, "cashout", 150n);
    const before = store.snapshot();
    expect(await settle(bet, "cashout", 151n)).toEqual({
      status: "conflict",
      key: `cashout:${bet}`,
    });
    expect(store.snapshot()).toEqual(before);
  });

  it("another player or currency than the stake's: a conflict before and after the settlement, no effect", async () => {
    await grant(P2, 1_000n);
    const others = [{ playerId: P2 }, { currency: "XQA" }, { playerId: P2, currency: "XQA" }];
    for (const kind of KINDS) {
      const own = newBet();
      await stake(own, P1, 100n);
      const refuseOthers = async (key: string) => {
        const before = store.snapshot();
        for (const other of others) {
          expect(await settle(own, kind, 150n, 1n, other)).toEqual({ status: "conflict", key });
        }
        expect(store.snapshot()).toEqual(before);
      };
      await refuseOthers(`stake:${own}`);
      expect((await settle(own, kind, 150n)).status).toBe("ok");
      await refuseOthers(`${kind}:${own}`); // never a replay of another account's settlement
      expect((await settle(own, kind, 150n)).status).toBe("replayed");
    }
    expectConsistent();
  });

  it("refuses a malformed player or currency before touching the store", async () => {
    const units = store.commits + store.aborts;
    for (const kind of KINDS) {
      expect(await settle(bet, kind, 150n, 1n, { playerId: "p1" })).toEqual({
        status: "invalid",
        reason: "player-id",
      });
      expect(await settle(bet, kind, 150n, 1n, { currency: "xts" })).toEqual({
        status: "invalid",
        reason: "currency",
      });
    }
    expect(store.commits + store.aborts).toBe(units);
  });

  it("refuses an invalid kind passed at run time", async () => {
    const r = await wallet.settleWin({
      betId: bet,
      playerId: P1,
      currency: "XTS",
      kind: "loss" as never,
      payoutMinor: 100n,
      authorityEpoch: 1n,
    });
    expect(r).toEqual({ status: "invalid", reason: "kind" });
  });
});

describe("authority epoch fence (L-7, modelled)", () => {
  it("a stale epoch writes nothing; the current epoch settles; a stale replay only reads", async () => {
    await grant(P1, 1_000n);
    const bet = newBet();
    await stake(bet, P1, 100n);
    store.currentEpoch = 2n;
    const before = store.snapshot();
    expect(await stake(newBet(), P1, 1n)).toEqual({ status: "stale-epoch" });
    expect(await settle(bet, "loss", 0n, 1n)).toEqual({ status: "stale-epoch" });
    expect(store.snapshot()).toEqual(before);

    const settled = await settle(bet, "loss", 0n, 2n);
    expect(settled.status).toBe("ok");
    // The epoch is not content: a retry by any authority of a committed fact replays.
    expect((await settle(bet, "loss", 0n, 1n)).status).toBe("replayed");
    expect((await settle(bet, "loss", 0n, 3n)).status).toBe("replayed");
    expectConsistent();
  });
});

describe("ledgerSeq (L-3)", () => {
  it("strictly increases on every committed transaction touching the player, and only then", async () => {
    const seqs: bigint[] = [];
    const record = async () => seqs.push((await balanceOf(P1)).ledgerSeq);
    await record();
    await grant(P1, 1_000n);
    await record();
    const b1 = newBet();
    const b2 = newBet();
    const b3 = newBet();
    await stake(b1, P1, 10n);
    await record();
    await stake(b2, P1, 10n);
    await record();
    await stake(b3, P1, 10n);
    await record();
    await settle(b1, "cashout", 30n);
    await record();
    await settle(b2, "void");
    await record();
    expect(seqs).toEqual([...seqs].sort((a, b) => (a < b ? -1 : 1)));
    expect(new Set(seqs).size).toBe(seqs.length);

    const unchanged = (await balanceOf(P1)).ledgerSeq;
    await settle(b3, "loss"); // no player leg
    await stake(newBet(), P1, 10n ** 9n); // refused
    await grant(P1, 1_000n); // replay
    expect((await balanceOf(P1)).ledgerSeq).toBe(unchanged);
  });
});

describe("atomicity and store failures (A9: unavailable is indeterminate)", () => {
  it("a failure before or during the unit leaves the ledger unchanged", async () => {
    await grant(P1, 1_000n);
    for (const fault of ["unavailable-before", "unavailable-before-commit"] as const) {
      const before = store.snapshot();
      store.faults.push(fault);
      expect(await stake(newBet(), P1, 10n)).toEqual({
        status: "unavailable",
        applied: "no",
        reason: "store-unavailable",
      });
      expect(store.snapshot()).toEqual(before);
    }
  });

  it("an unanswered COMMIT that did not commit: unknown to the caller; a retry applies once", async () => {
    await grant(P1, 1_000n);
    const bet = newBet();
    const before = store.snapshot();
    store.faults.push("indeterminate-lost");
    expect(await stake(bet, P1, 10n)).toEqual({
      status: "unavailable",
      applied: "unknown",
      reason: "commit-indeterminate",
    });
    expect(store.snapshot()).toEqual(before);
    expect((await stake(bet, P1, 10n)).status).toBe("ok");
    expect((await stake(bet, P1, 10n)).status).toBe("replayed");
    expect(await balanceOf(P1)).toMatchObject({ balanceMinor: 990n });
  });

  it("an unanswered COMMIT that did commit: a retry replays, never debits twice", async () => {
    await grant(P1, 1_000n);
    const bet = newBet();
    store.faults.push("indeterminate-committed");
    expect((await stake(bet, P1, 10n)).status).toBe("unavailable");
    const count = store.transactionCount;
    expect((await stake(bet, P1, 10n)).status).toBe("replayed");
    expect(store.transactionCount).toBe(count);
    expect(await balanceOf(P1)).toMatchObject({ balanceMinor: 990n });
    expectConsistent();
  });

  it("a unit that throws after appending commits nothing", async () => {
    await grant(P1, 1_000n);
    const before = store.snapshot();
    const work = store.transact(async (scope) => {
      await scope.lockPlayerAccount(P2, "XTS");
      const r = await scope.append({
        kind: "grant",
        key: `grant:${P2}:initial`,
        digest: "0".repeat(64),
        playerId: P2,
        currency: "XTS",
        betId: null,
        roundNumber: null,
        authorityEpoch: 1n,
        amountMinor: 5n,
        stakeMinor: null,
        entries: [
          { account: { owner: "issuance", currency: "XTS" }, currency: "XTS", amountMinor: -5n },
          {
            account: { owner: "player", playerId: P2, currency: "XTS" },
            currency: "XTS",
            amountMinor: 5n,
          },
        ],
      });
      expect(r.status).toBe("appended");
      throw new Error("crash after the insert");
    });
    await expect(work).rejects.toThrow("crash after the insert");
    expect(store.snapshot()).toEqual(before);
  });

  it("the store refuses an unbalanced or overdrawing posting as a backstop", async () => {
    await grant(P1, 10n);
    const before = store.snapshot();
    const plan = {
      kind: "grant" as const,
      key: `grant:${P2}:initial`,
      digest: "0".repeat(64),
      playerId: P2,
      currency: "XTS",
      betId: null,
      roundNumber: null,
      authorityEpoch: 1n,
      amountMinor: 5n,
      stakeMinor: null,
    };
    const unbalanced = store.transact(async (scope) => {
      await scope.lockPlayerAccount(P2, "XTS");
      return scope.append({
        ...plan,
        entries: [
          { account: { owner: "issuance", currency: "XTS" }, currency: "XTS", amountMinor: -4n },
          {
            account: { owner: "player", playerId: P2, currency: "XTS" },
            currency: "XTS",
            amountMinor: 5n,
          },
        ],
      });
    });
    await expect(unbalanced).rejects.toMatchObject({ failure: "rejected" });
    const overdraw = store.transact(async (scope) => {
      await scope.lockPlayerAccount(P1, "XTS");
      return scope.append({
        ...plan,
        key: `stake:${newBet()}`,
        playerId: P1,
        entries: [
          {
            account: { owner: "player", playerId: P1, currency: "XTS" },
            currency: "XTS",
            amountMinor: -11n,
          },
          { account: { owner: "house", currency: "XTS" }, currency: "XTS", amountMinor: 11n },
        ],
      });
    });
    await expect(overdraw).rejects.toThrow(/player balance would be -1$/);
    expect(store.snapshot()).toEqual(before);
  });

  it("the oracle refuses a lookup or an append without the account lock, and a second account", async () => {
    await grant(P1, 10n);
    const before = store.snapshot();
    const refusals: [(s: LedgerScope) => Promise<unknown>, RegExp][] = [
      [(s) => s.findByKey(`grant:${P1}:initial`), /must be locked first/],
      [(s) => s.findTerminal(newBet()), /must be locked first/],
      [(s) => s.append({} as PostingPlan), /must be locked first/],
      [
        async (s) => {
          await s.lockPlayerAccount(P1, "XTS");
          await s.lockPlayerAccount(P2, "XTS");
        },
        /one player account at most/,
      ],
      [
        async (s) => {
          await s.lockPlayerAccount(P1, "XTS");
          await s.lockPlayerAccount(P1, "XQA");
        },
        /one player account at most/,
      ],
    ];
    for (const [work, message] of refusals)
      await expect(store.transact(work)).rejects.toThrow(message);
    expect(store.snapshot()).toEqual(before);
  });

  it("maps a store rejection and an unexpected error to typed unavailable outcomes", async () => {
    const failing = (error: unknown): LedgerStore => ({
      transact: () => Promise.reject(error),
      playerAccount: () => Promise.reject(error),
    });
    const rejected = new InternalLedgerWallet(failing(new LedgerStoreError("rejected", "x")));
    expect(
      await rejected.grant({ playerId: P1, currency: "XTS", amountMinor: 1n, authorityEpoch: 1n }),
    ).toEqual({
      status: "unavailable",
      applied: "no",
      reason: "store-rejected",
    });
    const broken = new InternalLedgerWallet(failing(new TypeError("bug")));
    expect(
      await broken.settleLoss({
        betId: newBet(),
        playerId: P1,
        currency: "XTS",
        authorityEpoch: 1n,
      }),
    ).toEqual({
      status: "unavailable",
      applied: "unknown",
      reason: "internal-error",
    });
    expect(await broken.balance(P1, "XTS")).toEqual({
      status: "unavailable",
      applied: "no",
      reason: "internal-error",
    });
  });

  it("a stale epoch poisons the unit, so nothing staged before it commits", async () => {
    await grant(P1, 1_000n);
    const before = store.snapshot();
    store.currentEpoch = 5n;
    const stakeTx = (betId: string, epoch: bigint) => ({
      kind: "stake" as const,
      key: `stake:${betId}`,
      digest: "0".repeat(64),
      playerId: P1,
      currency: "XTS",
      betId,
      roundNumber: 1n,
      authorityEpoch: epoch,
      amountMinor: 1n,
      stakeMinor: 1n,
      entries: [
        {
          account: { owner: "player" as const, playerId: P1, currency: "XTS" },
          currency: "XTS",
          amountMinor: -1n,
        },
        {
          account: { owner: "escrow" as const, currency: "XTS" },
          currency: "XTS",
          amountMinor: 1n,
        },
      ],
    });
    const result = await store.transact(async (scope) => {
      await scope.lockPlayerAccount(P1, "XTS");
      expect((await scope.append(stakeTx(newBet(), 5n))).status).toBe("appended");
      return scope.append(stakeTx(newBet(), 4n));
    });
    expect(result).toEqual({ status: "stale-epoch" });
    expect(store.snapshot()).toEqual(before);
  });

  it("balance reads report unavailable on a read failure", async () => {
    store.failReads = true;
    expect(await wallet.balance(P1, "XTS")).toEqual({
      status: "unavailable",
      applied: "no",
      reason: "store-unavailable",
    });
    expect(await wallet.balance("x", "XTS")).toEqual({ status: "invalid", reason: "player-id" });
    expect(await wallet.balance(P1, "a")).toEqual({ status: "invalid", reason: "currency" });
  });

  it("returned records are frozen: a caller cannot alter the ledger through them", async () => {
    const r = await grant(P1, 10n);
    if (r.status !== "ok") throw new Error("grant failed");
    expect(Object.isFrozen(r.transaction)).toBe(true);
    expect(Object.isFrozen(r.transaction.entries)).toBe(true);
    expect(Object.isFrozen(r.transaction.entries[0])).toBe(true);
    expect(() => {
      (r.transaction as { amountMinor: bigint }).amountMinor = 99n;
    }).toThrow(TypeError);
    expectConsistent();
  });
});

describe("representability bound (L-1: not an economic limit)", () => {
  it("refuses a credit that would take a balance above MAX_MINOR, with no effect", async () => {
    expect((await grant(P1, MAX_MINOR)).status).toBe("ok");
    const bet = newBet();
    await stake(bet, P1, 10n);
    const before = store.snapshot();
    expect(await settle(bet, "cashout", 11n)).toEqual({ status: "not-representable" });
    expect(store.snapshot()).toEqual(before);
    const r = await settle(bet, "cashout", 10n);
    expect(r.status === "ok" && r.balance.balanceMinor).toBe(MAX_MINOR);
    expectConsistent();
  });

  it("a grant checks the bound itself, even onto a balance that already exists", async () => {
    // Unreachable through the store today (one initial grant per player, so the account is empty
    // when it runs); pinned here so a future top-up or import cannot rely on the store backstop.
    const appended: string[] = [];
    const existing: LedgerStore = {
      transact: (work) =>
        work({
          findByKey: () => Promise.resolve(null),
          findTerminal: () => Promise.resolve(null),
          lockPlayerAccount: (playerId, currency) =>
            Promise.resolve({ playerId, currency, balanceMinor: MAX_MINOR - 5n, ledgerSeq: 9n }),
          append: (plan) => {
            appended.push(plan.key);
            return Promise.reject(new Error("must not append"));
          },
        }),
      playerAccount: () => Promise.resolve(null),
    };
    const guarded = new InternalLedgerWallet(existing);
    const g = (amountMinor: bigint) =>
      guarded.grant({ playerId: P1, currency: "XTS", amountMinor, authorityEpoch: 1n });
    expect(await g(6n)).toEqual({ status: "not-representable" });
    expect(appended).toEqual([]);
    expect(await g(5n)).toMatchObject({ status: "unavailable" }); // reaches append: within bound
    expect(appended).toEqual([`grant:${P1}:initial`]);
  });
});

describe("interleaved asynchronous operations (model only; not PostgreSQL evidence)", () => {
  it("fifty concurrent stakes cannot overdraw", async () => {
    await grant(P1, 100n);
    const results = await Promise.all(Array.from({ length: 50 }, () => stake(newBet(), P1, 10n)));
    const count = (s: string) => results.filter((r) => r.status === s).length;
    expect(count("ok")).toBe(10);
    expect(count("insufficient-funds")).toBe(40);
    expect(await balanceOf(P1)).toMatchObject({ balanceMinor: 0n });
    expectConsistent();
  });

  it("concurrent duplicates of one stake apply once", async () => {
    await grant(P1, 100n);
    const bet = newBet();
    const results = await Promise.all(Array.from({ length: 20 }, () => stake(bet, P1, 10n)));
    expect(results.filter((r) => r.status === "ok")).toHaveLength(1);
    expect(results.filter((r) => r.status === "replayed")).toHaveLength(19);
    expect(await balanceOf(P1)).toMatchObject({ balanceMinor: 90n });
  });

  it("concurrent settlements of one bet: exactly one terminal", async () => {
    await grant(P1, 100n);
    const bet = newBet();
    await stake(bet, P1, 10n);
    const kinds: TerminalKind[] = ["cashout", "loss", "void", "jackpot", "cashout", "loss"];
    const results: SettleOutcome[] = await Promise.all(kinds.map((k) => settle(bet, k, 20n)));
    expect(results.filter((r) => r.status === "ok")).toHaveLength(1);
    expect(results.every((r) => ["ok", "replayed", "already-settled"].includes(r.status))).toBe(
      true,
    );
    const report = expectConsistent();
    expect(report.settledBets).toBe(1);
    expect(derived("escrow:XTS")).toBe(0n);
  });
});

describe("currencies are preserved per account (L-1, L-3)", () => {
  it("each bet settles in its own currency and each currency balances", async () => {
    await grant(P1, 1_000n, "XTS");
    await grant(P2, 1_000n, "XQA");
    const a = newBet();
    const b = newBet();
    await stake(a, P1, 100n);
    await stake(b, P2, 100n, { currency: "XQA" });
    expect((await stake(newBet(), P1, 1n, { currency: "XQA" })).status).toBe("insufficient-funds");
    await settle(a, "cashout", 300n);
    await settle(b, "loss", 0n, 1n, { playerId: P2, currency: "XQA" });
    for (const tx of store.snapshot().transactions) {
      for (const e of tx.entries) {
        expect(e.currency).toBe(tx.currency);
        expect(e.account.currency).toBe(tx.currency);
      }
    }
    const report = expectConsistent();
    expect(report.balances.get("house:XTS")).toBe(-200n);
    expect(report.balances.get("house:XQA")).toBe(100n);
    expect(await balanceOf(P1, "XQA")).toEqual({
      balanceMinor: 0n,
      currency: "XQA",
      ledgerSeq: 0n,
    });
  });
});

describe("conservation over every path", () => {
  it("issuance, house, escrow and players always sum to zero", async () => {
    await grant(P1, 10_000n);
    await grant(P2, 10_000n);
    const bets = Array.from({ length: 5 }, newBet);
    for (const [i, bet] of bets.entries()) await stake(bet, i % 2 ? P2 : P1, 1_000n);
    await settle(bets[0]!, "cashout", 2_500n);
    await settle(bets[1]!, "jackpot", 40_000n, 1n, { playerId: P2 });
    await settle(bets[2]!, "loss");
    await settle(bets[3]!, "void", 0n, 1n, { playerId: P2 });
    const report = expectConsistent();
    expect(report.balances.get("issuance:XTS")).toBe(-20_000n);
    expect(report.balances.get("escrow:XTS")).toBe(1_000n); // bets[4] is open
    expect(report.balances.get("house:XTS")).toBe(1_000n - 1_500n - 39_000n);
    let total = 0n;
    for (const v of report.balances.values()) total += v;
    expect(total).toBe(0n);
    expect(report.openBets).toBe(1);
    expect(report.settledBets).toBe(4);
  });
});
