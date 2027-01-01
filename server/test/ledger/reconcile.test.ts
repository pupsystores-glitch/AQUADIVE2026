// P8-9a reconciliation (contract L-3, L-5, L-6): a healthy ledger has no finding, and each
// intentional corruption of a snapshot is detected with the expected finding.
import { beforeAll, describe, expect, it } from "vitest";
import { digestOf, grantKey, MAX_INT64, replenishKey } from "../../src/ledger/keys";
import { lossEntries } from "../../src/ledger/posting";
import { reconcile, type FindingCode, type LedgerSnapshot } from "../../src/ledger/reconcile";
import type { Entry, LedgerTransaction } from "../../src/ledger/types";
import { AquaCoinWallet, InternalLedgerWallet } from "../../src/settlement/internal-ledger-wallet";
import { MemoryLedgerStore } from "../helpers/memory-ledger-store";

const P1 = "0190a0b0-0000-7000-8000-000000000001";
const P2 = "0190a0b0-0000-7000-8000-000000000002";
const bet = (n: number) => `0190a0b0-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const [B1, B2, B3, B4, B5] = [1, 2, 3, 4, 5].map((n) => bet(0xb0 + n)) as [
  string,
  string,
  string,
  string,
  string,
];

let healthy: LedgerSnapshot;

beforeAll(async () => {
  const store = new MemoryLedgerStore();
  const wallet = new InternalLedgerWallet(store);
  const ok = (r: { status: string }) => expect(r.status).toBe("ok");
  ok(
    await wallet.grant({ playerId: P1, currency: "XTS", amountMinor: 10_000n, authorityEpoch: 1n }),
  );
  ok(
    await wallet.grant({ playerId: P2, currency: "XTS", amountMinor: 5_000n, authorityEpoch: 1n }),
  );
  const place = (betId: string, playerId: string, stakeMinor: bigint) =>
    wallet.reserveStake({
      betId,
      playerId,
      currency: "XTS",
      stakeMinor,
      roundNumber: 3n,
      authorityEpoch: 1n,
    });
  ok(await place(B1, P1, 1_000n));
  ok(await place(B2, P1, 500n));
  ok(await place(B3, P2, 700n));
  ok(await place(B4, P2, 300n));
  ok(await place(B5, P1, 200n));
  ok(
    await wallet.settleWin({
      betId: B1,
      playerId: P1,
      currency: "XTS",
      kind: "cashout",
      payoutMinor: 2_500n,
      authorityEpoch: 1n,
    }),
  );
  ok(await wallet.settleLoss({ betId: B2, playerId: P1, currency: "XTS", authorityEpoch: 1n }));
  ok(await wallet.voidBet({ betId: B3, playerId: P2, currency: "XTS", authorityEpoch: 1n }));
  ok(
    await wallet.settleWin({
      betId: B4,
      playerId: P2,
      currency: "XTS",
      kind: "jackpot",
      payoutMinor: 9_000n,
      authorityEpoch: 1n,
    }),
  );
  healthy = store.snapshot();
});

const at = (snap: LedgerSnapshot, key: string) => {
  const i = snap.transactions.findIndex((t) => t.key === key);
  if (i < 0) throw new Error(`no ${key}`);
  return i;
};
const patchTx = (
  snap: LedgerSnapshot,
  key: string,
  patch: (tx: LedgerTransaction) => Partial<LedgerTransaction> | Record<string, unknown>,
): LedgerSnapshot => {
  const i = at(snap, key);
  return {
    ...snap,
    transactions: snap.transactions.map((t, j) =>
      j === i ? ({ ...t, ...patch(t) } as LedgerTransaction) : t,
    ),
  };
};
const mapEntries = (tx: LedgerTransaction, f: (e: Entry) => Entry) => ({
  entries: tx.entries.map(f),
});
const isPlayer = (e: Entry) => e.account.owner === "player";
const codes = (snap: LedgerSnapshot) => [...new Set(reconcile(snap).findings.map((f) => f.code))];
const expectFindings = (snap: LedgerSnapshot, expected: FindingCode[]) => {
  const report = reconcile(snap);
  expect(report.ok).toBe(false);
  expect(codes(snap)).toEqual(expect.arrayContaining(expected));
  return report;
};

describe("a healthy ledger", () => {
  it("reconciles with no finding", () => {
    const report = reconcile(healthy);
    expect(report.findings).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.transactionCount).toBe(11);
    expect(report.openBets).toBe(1);
    expect(report.settledBets).toBe(4);
  });

  it("derives every account balance exactly", () => {
    const b = reconcile(healthy).balances;
    expect(b.get(`player:${P1}:XTS`)).toBe(10_000n - 1_000n - 500n - 200n + 2_500n);
    expect(b.get(`player:${P2}:XTS`)).toBe(5_000n - 700n - 300n + 700n + 9_000n);
    expect(b.get("issuance:XTS")).toBe(-15_000n);
    expect(b.get("escrow:XTS")).toBe(200n);
    expect(b.get("house:XTS")).toBe(-1_500n + 500n - 8_700n);
  });

  it("an empty ledger reconciles", () => {
    expect(reconcile({ transactions: [], playerAccounts: [] }).ok).toBe(true);
  });
});

describe("intentional corruption is detected", () => {
  it("a changed entry amount (unbalanced transaction)", () => {
    const snap = patchTx(healthy, `cashout:${B1}`, (tx) =>
      mapEntries(tx, (e) => (isPlayer(e) ? { ...e, amountMinor: e.amountMinor + 1n } : e)),
    );
    expectFindings(snap, [
      "posting-invalid",
      "posting-rule-mismatch",
      "currency-unbalanced",
      "player-balance-mismatch",
    ]);
  });

  it("a missing transaction", () => {
    const snap = {
      ...healthy,
      transactions: healthy.transactions.filter((t) => t.key !== `stake:${B2}`),
    };
    expectFindings(snap, ["stake-missing", "player-balance-mismatch", "escrow-total-mismatch"]);
  });

  it("a duplicated transaction", () => {
    const tx = healthy.transactions[at(healthy, `stake:${B5}`)]!;
    const snap = { ...healthy, transactions: [...healthy.transactions, tx] };
    expectFindings(snap, ["duplicate-key", "seq-order", "player-balance-mismatch"]);
  });

  it("a tampered projected balance", () => {
    const snap = {
      ...healthy,
      playerAccounts: healthy.playerAccounts.map((a) =>
        a.playerId === P1 ? { ...a, balanceMinor: a.balanceMinor + 1n } : a,
      ),
    };
    expect(codes(snap)).toEqual(["player-balance-mismatch"]);
  });

  it("a tampered projected ledgerSeq", () => {
    const snap = {
      ...healthy,
      playerAccounts: healthy.playerAccounts.map((a) =>
        a.playerId === P2 ? { ...a, ledgerSeq: a.ledgerSeq - 1n } : a,
      ),
    };
    expect(codes(snap)).toEqual(["player-ledger-seq-mismatch"]);
  });

  it("a negative projected balance", () => {
    const snap = {
      ...healthy,
      playerAccounts: healthy.playerAccounts.map((a) =>
        a.playerId === P2 ? { ...a, balanceMinor: -1n } : a,
      ),
    };
    expectFindings(snap, ["player-balance-mismatch", "player-balance-out-of-range"]);
  });

  it("a missing or duplicated projection", () => {
    const missing = { ...healthy, playerAccounts: healthy.playerAccounts.slice(1) };
    expect(codes(missing)).toEqual(["player-account-missing"]);
    const dup = {
      ...healthy,
      playerAccounts: [...healthy.playerAccounts, healthy.playerAccounts[0]!],
    };
    expect(codes(dup)).toEqual(["player-account-duplicate"]);
  });

  it("a tampered digest, unless digest verification is off", () => {
    const snap = patchTx(healthy, `stake:${B1}`, () => ({ digest: "f".repeat(64) }));
    expect(codes(snap)).toEqual(["digest-mismatch"]);
    expect(reconcile(snap, { verifyDigests: false }).ok).toBe(true);
  });

  it("a payout rewritten consistently but without its digest", () => {
    const snap = patchTx(healthy, `cashout:${B1}`, (tx) => ({
      amountMinor: 2_600n,
      entries: tx.entries.map((e) =>
        isPlayer(e)
          ? { ...e, amountMinor: 2_600n }
          : e.account.owner === "house"
            ? { ...e, amountMinor: -1_600n }
            : e,
      ),
    }));
    expect(codes(snap)).toEqual(["digest-mismatch", "player-balance-mismatch"]);
  });

  it("a key not derived from its fact", () => {
    const snap = patchTx(healthy, `void:${B3}`, () => ({ key: `void:${B4}` }));
    expectFindings(snap, ["key-mismatch"]);
  });

  it("an entry whose currency differs from its account's", () => {
    const snap = patchTx(healthy, `stake:${B5}`, (tx) =>
      mapEntries(tx, (e) => (e.account.owner === "escrow" ? { ...e, currency: "XQA" } : e)),
    );
    expectFindings(snap, ["posting-invalid", "posting-rule-mismatch"]);
  });

  it("a second terminal settlement of one bet", () => {
    const last = healthy.transactions.at(-1)!;
    const second: LedgerTransaction = Object.freeze({
      kind: "loss",
      key: `loss:${B1}`,
      digest: digestOf({ kind: "loss", betId: B1 }),
      playerId: P1,
      currency: "XTS",
      betId: B1,
      roundNumber: 3n,
      authorityEpoch: 1n,
      amountMinor: 1_000n,
      stakeMinor: 1_000n,
      entries: lossEntries("XTS", 1_000n),
      seq: last.seq + 1n,
    });
    const snap = { ...healthy, transactions: [...healthy.transactions, second] };
    expect(codes(snap)).toEqual([
      "terminal-duplicate",
      "bet-escrow-mismatch",
      "escrow-total-mismatch",
    ]);
  });

  it("a terminal whose stake differs from the bet's stake", () => {
    const snap = patchTx(healthy, `loss:${B2}`, () => ({
      amountMinor: 400n,
      stakeMinor: 400n,
      entries: lossEntries("XTS", 400n),
    }));
    expectFindings(snap, [
      "terminal-stake-mismatch",
      "bet-escrow-mismatch",
      "escrow-total-mismatch",
    ]);
  });

  it("a balanced posting that breaks its rule (the win credited to another player)", () => {
    const snap = patchTx(healthy, `cashout:${B1}`, (tx) =>
      mapEntries(tx, (e) =>
        isPlayer(e) ? { ...e, account: { owner: "player", playerId: P2, currency: "XTS" } } : e,
      ),
    );
    expectFindings(snap, ["posting-rule-mismatch", "player-balance-mismatch"]);
  });

  it("a stake whose escrow leg was redirected to the house", () => {
    const snap = patchTx(healthy, `stake:${B5}`, (tx) =>
      mapEntries(tx, (e) =>
        e.account.owner === "escrow" ? { ...e, account: { owner: "house", currency: "XTS" } } : e,
      ),
    );
    expectFindings(snap, ["posting-rule-mismatch", "bet-escrow-mismatch", "escrow-total-mismatch"]);
  });

  it("a history in which a balance went negative (stake before its grant)", () => {
    const txs = [...healthy.transactions];
    const g = at(healthy, `grant:${P1}:initial`);
    const s = at(healthy, `stake:${B1}`);
    [txs[g], txs[s]] = [txs[s]!, txs[g]!];
    expectFindings({ ...healthy, transactions: txs }, ["seq-order", "player-balance-out-of-range"]);
  });

  it("a zero leg", () => {
    const snap = patchTx(healthy, `loss:${B2}`, (tx) => ({
      entries: [
        ...tx.entries,
        { account: { owner: "issuance", currency: "XTS" }, currency: "XTS", amountMinor: 0n },
      ],
    }));
    expectFindings(snap, ["posting-invalid", "posting-rule-mismatch"]);
  });

  it("a malformed field (round-scoped transaction without an epoch)", () => {
    const snap = patchTx(healthy, `stake:${B4}`, () => ({ authorityEpoch: null }));
    expectFindings(snap, ["invalid-field"]);
  });

  it("a grant with an epoch, or (historical) without one, is well formed; an invalid epoch is not", () => {
    const withEpoch = (authorityEpoch: unknown) =>
      patchTx(healthy, `grant:${P1}:initial`, () => ({ authorityEpoch }));
    // P2's grant keeps its epoch: the two kinds of grant are mixed in one history.
    for (const epoch of [null, 1n, MAX_INT64]) {
      expect(reconcile(withEpoch(epoch)).findings).toEqual([]);
    }
    for (const epoch of [0n, -1n, MAX_INT64 + 1n, 1, "1", undefined]) {
      expectFindings(withEpoch(epoch), ["invalid-field"]);
    }
  });

  it("malformed entries", () => {
    const snap = patchTx(healthy, `stake:${B4}`, () => ({ entries: "none" }));
    expectFindings(snap, ["invalid-field", "posting-invalid"]);
  });

  it("an out-of-range sequence number", () => {
    const zero = patchTx(healthy, `grant:${P1}:initial`, () => ({ seq: 0n }));
    expectFindings(zero, ["seq-order"]);
    const last = healthy.transactions.at(-1)!;
    const huge = patchTx(healthy, last.key, () => ({ seq: MAX_INT64 + 1n }));
    expectFindings(huge, ["seq-order"]);
  });
});

describe("replenishments (economy.ts)", () => {
  const key = replenishKey(P1, bet(0xc1));

  /** P1: initial grant, everything but 999 lost, replenished, then an open bet. */
  async function replenished(): Promise<LedgerSnapshot> {
    const store = new MemoryLedgerStore();
    const wallet = new AquaCoinWallet(store);
    const own = { playerId: P1, currency: "AQC", authorityEpoch: 1n };
    const stake = (betId: string, stakeMinor: bigint) =>
      wallet.reserveStake({ ...own, betId, stakeMinor, roundNumber: 3n });
    for (const r of [
      await wallet.grantInitial(own),
      await stake(B1, 99_001n),
      await wallet.settleLoss({ ...own, betId: B1 }),
      await wallet.replenish({ ...own, requestId: bet(0xc1) }),
      await stake(B2, 100n),
    ]) {
      expect(r.status).toBe("ok");
    }
    return store.timedSnapshot();
  }
  /** `snap` with the transaction `moved` placed just before `before`, seqs renumbered. */
  const reorder = (snap: LedgerSnapshot, moved: string, before: string): LedgerSnapshot => {
    const tx = snap.transactions[at(snap, moved)]!;
    const rest = snap.transactions.filter((t) => t !== tx);
    const i = rest.findIndex((t) => t.key === before);
    return {
      ...snap,
      transactions: [...rest.slice(0, i), tx, ...rest.slice(i)].map((t, j) => ({
        ...t,
        seq: BigInt(j + 1),
      })),
    };
  };
  const detail = (snap: LedgerSnapshot) =>
    reconcile(snap)
      .findings.filter((x) => x.code === "replenishment-rule-violation")
      .map((x) => x.detail);

  it("an allowed one is healthy", async () => {
    const snap = await replenished();
    expect(reconcile(snap).findings).toEqual([]);
    expect(reconcile(snap).balances.get(`player:${P1}:AQC`)).toBe(50_899n);
  });

  it("one with an open bet, a balance that was not low, or no earlier initial grant is found", async () => {
    const snap = await replenished();
    expect(detail(reorder(snap, key, `loss:${B1}`))).toEqual([`${key}: unresolved-bet`]);
    expect(detail(reorder(snap, key, `stake:${B1}`))).toEqual([`${key}: balance-not-low`]);
    expect(detail(reorder(snap, key, grantKey(P1)))).toEqual([`${key}: no-initial-grant`]);
  });

  /** `snap` with P1's initial grant in XTS instead: its key does not change. */
  const inOtherCurrency = (snap: LedgerSnapshot): LedgerSnapshot =>
    patchTx(snap, grantKey(P1), (tx) => ({
      currency: "XTS",
      digest: digestOf({
        ...{ kind: "grant", playerId: P1 },
        ...{ currency: "XTS", amountMinor: tx.amountMinor },
      }),
      ...mapEntries(tx, (e) => ({
        ...{ currency: "XTS", amountMinor: e.amountMinor },
        account: { ...e.account, currency: "XTS" },
      })),
    }));

  it("one after an initial grant in another currency only is found", async () => {
    expect(detail(inOtherCurrency(await replenished()))).toEqual([`${key}: no-initial-grant`]);
  });

  it("in a later part only an earlier initial grant in AQC counts, not its key", async () => {
    const snap = await replenished();
    const i = at(snap, key);
    const head = reconcile(
      { ...snap, transactions: snap.transactions.slice(0, i) },
      { projections: false },
    );
    expect(head.findings).toEqual([]);
    const later = (initialGrants: string[]) =>
      reconcile(
        { ...snap, transactions: snap.transactions.slice(i) },
        {
          opening: head.carry,
          earlier: {
            keys: new Set([grantKey(P1)]),
            initialGrants: new Set(initialGrants),
            replenishedAtUs: new Map(),
          },
        },
      ).findings.map((f) => f.detail);
    expect(later([`player:${P1}:AQC`])).toEqual([]);
    for (const other of [[], [`player:${P1}:XTS`], [`player:${P2}:AQC`]]) {
      expect(later(other)).toEqual([`${key}: no-initial-grant`]);
    }
  });

  it("one key for initial grants in two currencies is a duplicate, in one part and across two", async () => {
    const snap = await replenished();
    const first = snap.transactions[0]!;
    const again = { ...inOtherCurrency(snap).transactions[0]!, seq: 99n };
    const duplicates = (r: ReturnType<typeof reconcile>) =>
      r.findings.filter((f) => f.code === "duplicate-key").map((f) => f.seq);
    const empty = { playerAccounts: [] };
    expect(duplicates(reconcile({ ...empty, transactions: [first, again] }))).toEqual([99n]);
    expect(duplicates(reconcile({ ...empty, transactions: [again] }))).toEqual([]);
    const earlier = {
      keys: new Set([first.key]),
      initialGrants: new Set([`player:${P1}:AQC`]),
      replenishedAtUs: new Map(),
    };
    expect(duplicates(reconcile({ ...empty, transactions: [again] }, { earlier }))).toEqual([99n]);
  });

  it("one of another amount, or whose key names another request, is found", async () => {
    const snap = await replenished();
    const other = patchTx(snap, key, (tx) => ({
      amountMinor: 60_000n,
      digest: digestOf({
        kind: "replenish",
        playerId: P1,
        requestId: bet(0xc1),
        currency: "AQC",
        amountMinor: 60_000n,
      }),
      ...mapEntries(tx, (e) => ({ ...e, amountMinor: isPlayer(e) ? 60_000n : -60_000n })),
    }));
    expect(detail(other)).toEqual([`${key}: amount`]);
    const renamed = patchTx(snap, key, () => ({ key: replenishKey(P1, bet(0xc2)) }));
    expect(codes(renamed)).toContain("digest-mismatch");
  });
});
