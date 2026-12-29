// P8-9c-1: the pure reconcileDataset() over raw snapshot rows. No database: the rows are built from
// real wallet activity on the in-memory oracle (exactly the shape the read-only reader loads), then
// one aspect at a time is corrupted. Proves the rules and the safe report format only; PostgreSQL
// behaviour is proven by pg-reconciler.test.ts.
import { describe, expect, it } from "vitest";
import { accountKey, type LedgerTransaction } from "../../src/ledger/types";
import {
  DISCREPANCY_CODES,
  reconcileDataset,
  SAMPLE_LIMIT,
  type DatasetReconciliation,
  type DiscrepancyCode,
  type LedgerDataset,
} from "../../src/ledger/reconciliation";
import { reconcile } from "../../src/ledger/reconcile";
import { InternalLedgerWallet } from "../../src/settlement/internal-ledger-wallet";
import { MemoryLedgerStore } from "../helpers/memory-ledger-store";

type Row = Record<string, unknown>;
interface MutableDataset {
  currencies: Row[];
  accounts: Row[];
  transactions: Row[];
  entries: Row[];
  rounds: Row[];
  leases: Row[];
  unknownPlayers: { accounts: bigint; transactions: bigint; transactionSamples: unknown[] };
}

const id = (prefix: string, n: number) =>
  `0190a0b0-0000-7000-8000-${prefix}${n.toString(16).padStart(12 - prefix.length, "0")}`;
const PLAYERS = [1, 2, 3, 4].map((n) => id("a", n));
const bet = (n: number) => id("b", n);

/** The raw rows of a memory-oracle snapshot, as the reader would load them. */
function datasetOf(store: MemoryLedgerStore, currencies = ["XTS"]): MutableDataset {
  const snap = store.timedSnapshot();
  const accounts: Row[] = [];
  const ids = new Map<string, string>();
  let next = 1;
  for (const c of currencies) {
    for (const owner of ["house", "escrow", "issuance"] as const) {
      ids.set(`${owner}:${c}`, `${next}`);
      accounts.push({
        id: `${next++}`,
        owner_kind: owner,
        player_id: null,
        currency: c,
        balance_minor: null,
        ledger_seq: null,
      });
    }
  }
  for (const a of snap.playerAccounts) {
    ids.set(accountKey({ owner: "player", playerId: a.playerId, currency: a.currency }), `${next}`);
    accounts.push({
      id: `${next++}`,
      owner_kind: "player",
      player_id: a.playerId,
      currency: a.currency,
      balance_minor: a.balanceMinor.toString(),
      ledger_seq: a.ledgerSeq.toString(),
    });
  }
  const transactions: Row[] = [];
  const entries: Row[] = [];
  const rounds = new Set<string>();
  for (const t of snap.transactions) {
    transactions.push(txRow(t, snap.createdAtUs.get(t.seq)!));
    if (t.roundNumber !== null) rounds.add(t.roundNumber.toString());
    t.entries.forEach((e, i) =>
      entries.push({
        tx_seq: t.seq.toString(),
        leg: `${i + 1}`,
        account_id: ids.get(accountKey(e.account))!,
        currency: e.currency,
        amount_minor: e.amountMinor.toString(),
      }),
    );
  }
  return {
    currencies: currencies.map((code) => ({ code, minor_exponent: "2", is_play_money: true })),
    accounts,
    transactions,
    entries,
    rounds: [...rounds].map((n) => ({ round_number: n, authority_epoch: "1" })),
    leases: [{ epoch: "1" }],
    unknownPlayers: { accounts: 0n, transactions: 0n, transactionSamples: [] },
  };
}

function txRow(t: LedgerTransaction, createdUs: bigint): Row {
  const s = (v: bigint | null) => (v === null ? null : v.toString());
  return {
    seq: t.seq.toString(),
    key: t.key,
    digest: t.digest,
    kind: t.kind,
    player_id: t.playerId,
    currency: t.currency,
    bet_id: t.betId,
    round_number: s(t.roundNumber),
    authority_epoch: s(t.authorityEpoch),
    amount_minor: t.amountMinor.toString(),
    stake_minor: s(t.stakeMinor),
    entry_count: `${t.entries.length}`,
    created_us: createdUs.toString(),
  };
}

/** Grants, an open stake and one of every settlement kind, in one currency (or two). */
async function workload(currencies = ["XTS"]): Promise<MemoryLedgerStore> {
  const store = new MemoryLedgerStore();
  const w = new InternalLedgerWallet(store);
  for (const [ci, currency] of currencies.entries()) {
    const p = (n: number) => (ci === 0 ? PLAYERS[n]! : id(`c${ci}`, n));
    const b = (n: number) => (ci === 0 ? bet(n) : id(`d${ci}`, n));
    for (let n = 0; n < 4; n += 1) {
      const g = await w.grant({
        playerId: p(n),
        currency,
        amountMinor: 10_000n,
        authorityEpoch: 1n,
      });
      expect(g.status).toBe("ok");
    }
    const stake = async (n: number, player: number, stakeMinor: bigint, round = 1n) =>
      expect(
        (
          await w.reserveStake({
            betId: b(n),
            playerId: p(player),
            currency,
            stakeMinor,
            roundNumber: round,
            authorityEpoch: 1n,
          })
        ).status,
      ).toBe("ok");
    await stake(1, 0, 100n);
    await stake(2, 1, 200n);
    await stake(3, 2, 300n);
    await stake(4, 3, 400n, 2n);
    await stake(5, 0, 50n, 2n); // stays open
    await stake(6, 1, 60n, 2n); // stays open
    const ok = (r: { status: string }) => expect(r.status).toBe("ok");
    ok(
      await w.settleWin({
        betId: b(1),
        playerId: p(0),
        currency,
        kind: "cashout",
        payoutMinor: 250n,
        authorityEpoch: 1n,
      }),
    );
    ok(await w.settleLoss({ betId: b(2), playerId: p(1), currency, authorityEpoch: 1n }));
    ok(await w.voidBet({ betId: b(3), playerId: p(2), currency, authorityEpoch: 1n }));
    ok(
      await w.settleWin({
        betId: b(4),
        playerId: p(3),
        currency,
        kind: "jackpot",
        payoutMinor: 400n,
        authorityEpoch: 1n,
      }),
    );
  }
  return store;
}

const run = (d: MutableDataset): DatasetReconciliation =>
  reconcileDataset(d as unknown as LedgerDataset);
const codes = (r: DatasetReconciliation) => r.discrepancies.map((d) => d.code);
const find = (r: DatasetReconciliation, code: DiscrepancyCode) =>
  r.discrepancies.find((d) => d.code === code);
const txOf = (d: MutableDataset, kind: string, n = 0) =>
  d.transactions.filter((t) => t.kind === kind)[n]!;
const legsOf = (d: MutableDataset, seq: unknown) => d.entries.filter((e) => e.tx_seq === seq);
const accountOf = (d: MutableDataset, owner: string, playerId?: string) =>
  d.accounts.find(
    (a) => a.owner_kind === owner && (playerId === undefined || a.player_id === playerId),
  )!;

/** Corrupts a fresh consistent dataset and expects `expected` among the discrepancy codes. */
async function expectFinding(
  mutate: (d: MutableDataset) => void,
  expected: readonly DiscrepancyCode[],
): Promise<DatasetReconciliation> {
  const d = datasetOf(await workload());
  mutate(d);
  const r = run(d);
  expect(r.status).toBe("discrepancies");
  for (const c of expected) expect(codes(r), c).toContain(c);
  for (const s of r.discrepancies) expect(DISCREPANCY_CODES).toContain(s.code);
  return r;
}

describe("reconcileDataset: consistent data", () => {
  it("a balanced ledger with open and settled escrow is consistent; totals count every row", async () => {
    const store = await workload();
    const d = datasetOf(store);
    const r = run(d);
    expect(r.discrepancies).toEqual([]);
    expect(r.status).toBe("consistent");
    expect(r.totals).toEqual({
      currencies: 1,
      accounts: 3 + 4,
      transactions: d.transactions.length,
      entries: d.entries.length,
      openBets: 2,
      settledBets: 4,
    });
    // The P8-9a reconcile() agrees on the same history.
    expect(reconcile(store.snapshot()).findings).toEqual([]);
  });

  it("two currencies reconcile independently and consistently", async () => {
    const r = run(datasetOf(await workload(["XTS", "XTU"]), ["XTS", "XTU"]));
    expect(r.discrepancies).toEqual([]);
    expect(r.totals.openBets).toBe(4);
    expect(r.totals.settledBets).toBe(8);
  });

  it("row order does not matter (the reader's pages are sorted by key, not by commit order)", async () => {
    const d = datasetOf(await workload());
    d.transactions.reverse();
    d.entries.reverse();
    d.accounts.reverse();
    expect(run(d).status).toBe("consistent");
  });

  it("an empty ledger with a currency, its system accounts and the lease is consistent", () => {
    const d = datasetOf(new MemoryLedgerStore());
    expect(run(d).status).toBe("consistent");
    expect(run({ ...d, leases: [{ epoch: "0" }] }).status).toBe("consistent");
  });
});

describe("reconcileDataset: player projection and history", () => {
  it("an incorrect projected balance", async () => {
    await expectFinding(
      (d) => {
        accountOf(d, "player", PLAYERS[0]).balance_minor = "1";
      },
      ["player-balance-mismatch"],
    );
  });

  it("an incorrect projected ledgerSeq", async () => {
    await expectFinding(
      (d) => {
        accountOf(d, "player", PLAYERS[1]).ledger_seq = "1";
      },
      ["player-ledger-seq-mismatch"],
    );
  });

  it("a historically negative player balance (a stake ordered before its funding grant)", async () => {
    await expectFinding(
      (d) => {
        // Player 0's grant (seq 1) and first stake (seq 5) swap places in the history.
        const grant = d.transactions.find((t) => t.key === `grant:${PLAYERS[0]}:initial`)!;
        const stake = d.transactions.find((t) => t.key === `stake:${bet(1)}`)!;
        for (const e of legsOf(d, grant.seq)) e.tx_seq = "999";
        for (const e of legsOf(d, stake.seq)) e.tx_seq = grant.seq;
        for (const e of legsOf(d, "999")) e.tx_seq = stake.seq;
        [grant.seq, stake.seq] = [stake.seq, grant.seq];
      },
      ["player-balance-out-of-range"],
    );
  });

  it("a deleted player account, and an empty committed account", async () => {
    await expectFinding(
      (d) => {
        const a = accountOf(d, "player", PLAYERS[2]);
        d.accounts.splice(d.accounts.indexOf(a), 1);
        d.accounts.push({
          ...a,
          id: "500",
          player_id: id("f", 1),
          balance_minor: "0",
          ledger_seq: "0",
        });
      },
      ["entry-account-unknown", "player-account-empty"],
    );
  });

  it("a player account without a valid projection: entries with no projected account", async () => {
    await expectFinding(
      (d) => {
        accountOf(d, "player", PLAYERS[2]).balance_minor = null;
      },
      ["account-ownership-invalid", "player-account-missing"],
    );
  });
});

describe("reconcileDataset: completeness and structure", () => {
  it("a missing entry: the count, the zero sum and the posting rule all fail", async () => {
    await expectFinding(
      (d) => {
        const t = txOf(d, "cashout");
        d.entries.splice(d.entries.indexOf(legsOf(d, t.seq)[1]!), 1);
      },
      ["entry-count-mismatch", "leg-numbering-invalid", "posting-invalid", "currency-unbalanced"],
    );
  });

  it("an additional entry", async () => {
    await expectFinding(
      (d) => {
        const t = txOf(d, "loss");
        d.entries.push({
          tx_seq: t.seq,
          leg: "3",
          account_id: accountOf(d, "issuance").id,
          currency: "XTS",
          amount_minor: "7",
        });
      },
      ["entry-count-mismatch", "posting-invalid"],
    );
  });

  it("a transaction with no entries at all is incomplete", async () => {
    await expectFinding(
      (d) => {
        const t = txOf(d, "grant", 3);
        d.entries = d.entries.filter((e) => e.tx_seq !== t.seq);
      },
      ["transaction-incomplete", "posting-invalid"],
    );
  });

  it("a damaged entry_count and broken leg numbering", async () => {
    await expectFinding(
      (d) => {
        txOf(d, "grant").entry_count = "3";
        legsOf(d, txOf(d, "stake").seq)[1]!.leg = "5";
      },
      ["entry-count-mismatch", "leg-numbering-invalid"],
    );
  });

  it("orphaned and duplicated entries", async () => {
    await expectFinding(
      (d) => {
        const leg = legsOf(d, txOf(d, "grant").seq)[0]!;
        d.entries.push({ ...leg, tx_seq: "4242" });
        d.entries.push({ ...leg });
      },
      ["entry-orphaned", "entry-duplicate"],
    );
  });

  it("a damaged transaction structure: wrong legs for the kind, payout rule, key and digest", async () => {
    const r = await expectFinding(
      (d) => {
        // Moves 1 between the house and the player on a cashout: balanced, but not the rule.
        const legs = legsOf(d, txOf(d, "cashout").seq);
        const house = legs.find((e) => e.account_id === accountOf(d, "house").id)!;
        house.amount_minor = `${BigInt(house.amount_minor as string) - 1n}`;
        const p = legs.find((e) => e.account_id === accountOf(d, "player", PLAYERS[0]).id)!;
        p.amount_minor = `${BigInt(p.amount_minor as string) + 1n}`;
        txOf(d, "loss").digest = "0".repeat(64);
        txOf(d, "void").key = `void:${bet(77)}`;
      },
      ["posting-rule-mismatch", "digest-mismatch", "key-mismatch", "player-balance-mismatch"],
    );
    expect(find(r, "digest-mismatch")!.samples).toHaveLength(1);
  });

  it("a duplicate idempotency key is found across currencies", async () => {
    const d = datasetOf(await workload(["XTS", "XTU"]), ["XTS", "XTU"]);
    const aqd = d.transactions.find((t) => t.currency === "XTU" && t.kind === "grant")!;
    aqd.key = d.transactions.find((t) => t.currency === "XTS" && t.kind === "grant")!.key;
    const r = run(d);
    expect(codes(r)).toContain("duplicate-key");
    expect(find(r, "duplicate-key")!.currency).toBe("XTU");
  });
});

describe("reconcileDataset: bets and escrow", () => {
  it("a second terminal settlement, and a settlement without a stake", async () => {
    await expectFinding(
      (d) => {
        const loss = txOf(d, "loss");
        const stake = d.transactions.find((t) => t.key === `stake:${loss.bet_id as string}`)!;
        // Remove the stake of the lost bet (and its legs): the loss now has no stake.
        d.transactions.splice(d.transactions.indexOf(stake), 1);
        d.entries = d.entries.filter((e) => e.tx_seq !== stake.seq);
        // A void of the cashed-out bet: a second terminal settlement.
        const cashout = txOf(d, "cashout");
        d.transactions.push({
          ...txOf(d, "void"),
          seq: "900",
          key: `void:${cashout.bet_id as string}`,
          bet_id: cashout.bet_id,
        });
      },
      ["stake-missing", "terminal-duplicate"],
    );
  });

  it("open-stake escrow that differs from the actual escrow entries", async () => {
    await expectFinding(
      (d) => {
        // The open stake of bet 5 moves 1 less into escrow (and 1 less out of the player).
        const legs = legsOf(d, d.transactions.find((t) => t.key === `stake:${bet(5)}`)!.seq);
        for (const e of legs) {
          const v = BigInt(e.amount_minor as string);
          e.amount_minor = `${v > 0n ? v - 1n : v + 1n}`;
        }
      },
      ["bet-escrow-mismatch", "escrow-total-mismatch", "posting-rule-mismatch"],
    );
  });

  it("settled escrow that does not net to zero", async () => {
    await expectFinding(
      (d) => {
        const legs = legsOf(d, txOf(d, "loss").seq);
        for (const e of legs) {
          const v = BigInt(e.amount_minor as string);
          e.amount_minor = `${v > 0n ? v - 5n : v + 5n}`;
        }
      },
      ["bet-escrow-mismatch", "escrow-total-mismatch"],
    );
  });
});

describe("reconcileDataset: currencies and accounts", () => {
  it("entry, transaction and account currencies that disagree or are unknown", async () => {
    await expectFinding(
      (d) => {
        legsOf(d, txOf(d, "grant").seq)[0]!.currency = "XTU";
        txOf(d, "grant", 1).currency = "ZZZ";
        accountOf(d, "player", PLAYERS[3]).currency = "QQQ";
      },
      ["entry-currency-mismatch", "transaction-currency-unknown", "account-currency-unknown"],
    );
  });

  it("a missing and a duplicated system account", async () => {
    await expectFinding(
      (d) => {
        const house = accountOf(d, "house");
        d.accounts.splice(d.accounts.indexOf(house), 1);
        d.accounts.push({ ...accountOf(d, "escrow"), id: "777" });
      },
      ["system-account-missing", "system-account-duplicate", "entry-account-unknown"],
    );
  });

  it("invalid account ownership: a system account with a balance, a player account without a player", async () => {
    await expectFinding(
      (d) => {
        accountOf(d, "issuance").balance_minor = "0";
        accountOf(d, "player", PLAYERS[1]).player_id = null;
      },
      ["account-ownership-invalid"],
    );
  });

  it("a player leg on another player's account", async () => {
    await expectFinding(
      (d) => {
        const leg = legsOf(d, txOf(d, "void").seq).find(
          (e) => e.account_id === accountOf(d, "player", PLAYERS[2]).id,
        )!;
        leg.account_id = accountOf(d, "player", PLAYERS[3]).id;
      },
      ["player-leg-foreign"],
    );
  });

  it("a currency that is not play money, or malformed", async () => {
    await expectFinding(
      (d) => {
        d.currencies[0]!.is_play_money = false;
        d.currencies.push({ code: "XTU", minor_exponent: "19", is_play_money: true });
      },
      ["currency-invalid"],
    );
  });

  it("references to unknown players (counted by the reader) carry their counts and samples", async () => {
    const r = await expectFinding(
      (d) => {
        d.unknownPlayers = { accounts: 2n, transactions: 3n, transactionSamples: ["4", "2", "x"] };
      },
      ["account-player-unknown", "transaction-player-unknown"],
    );
    expect(find(r, "account-player-unknown")).toMatchObject({ count: 2n, samples: [] });
    expect(find(r, "transaction-player-unknown")).toMatchObject({ count: 3n, samples: [2n, 4n] });
  });
});

describe("reconcileDataset: authority epochs (necessary conditions only)", () => {
  it("an epoch above the current lease epoch", async () => {
    await expectFinding(
      (d) => {
        d.leases = [{ epoch: "0" }];
      },
      ["epoch-above-lease"],
    );
  });

  it("a grant's epoch: checked against the lease; a historical grant without one is consistent", async () => {
    const d = datasetOf(await workload());
    const [first, second] = d.transactions.filter((t) => t.kind === "grant");
    first!.authority_epoch = null; // mixed with epoch-bearing grants
    expect(run(d).discrepancies).toEqual([]);
    second!.authority_epoch = "2";
    const above = run(d);
    expect(above.discrepancies.map((x) => x.code)).toEqual(["epoch-above-lease"]);
    expect(find(above, "epoch-above-lease")).toMatchObject({
      count: 1n,
      samples: [BigInt(second!.seq as string)],
    });
    second!.authority_epoch = "0";
    expect(run(d).discrepancies.map((x) => x.code)).toContain("invalid-field");
  });

  it("an epoch below its round's admitting epoch", async () => {
    await expectFinding(
      (d) => {
        d.rounds[0]!.authority_epoch = "2";
        d.leases = [{ epoch: "2" }];
      },
      ["epoch-below-round"],
    );
  });

  it("a settlement with an epoch below its stake's", async () => {
    await expectFinding(
      (d) => {
        const s = d.transactions.find((t) => t.key === `stake:${bet(2)}`)!;
        s.authority_epoch = "2";
        d.leases = [{ epoch: "2" }];
      },
      ["epoch-regression"],
    );
  });

  it("a missing referenced round, and a missing or duplicated lease row", async () => {
    await expectFinding(
      (d) => {
        d.rounds.pop();
        d.leases = [];
      },
      ["round-missing", "authority-lease-invalid"],
    );
    await expectFinding(
      (d) => {
        d.leases = [{ epoch: "1" }, { epoch: "1" }];
      },
      ["authority-lease-invalid"],
    );
  });

  it("a newer lease epoch than every recorded one is consistent (the past is not provable)", async () => {
    const d = datasetOf(await workload());
    d.leases = [{ epoch: "9" }];
    expect(run(d).status).toBe("consistent");
  });
});

describe("reconcileDataset: malformed rows and the safe report", () => {
  it("malformed values of every table are discrepancies, never exceptions", async () => {
    const r = await expectFinding(
      (d) => {
        d.transactions[0]!.seq = "1.5";
        d.transactions[1]!.amount_minor = 5; // a JavaScript number: never accepted
        d.entries[0]!.amount_minor = "99999999999999999999"; // beyond 64 bits
        d.accounts[0]!.id = null;
        d.currencies.push({ code: 7, minor_exponent: "2", is_play_money: true });
        d.rounds.push({ round_number: "abc", authority_epoch: "1" });
        d.leases = [{ epoch: "-" }];
      },
      ["malformed-row", "authority-lease-invalid"],
    );
    expect(find(r, "malformed-row")!.count).toBeGreaterThanOrEqual(6n);
  });

  it("samples are capped at SAMPLE_LIMIT per code and currency, ascending; counts stay exact", async () => {
    const d = datasetOf(await workload());
    // 25 extra grants with a wrong digest.
    for (let n = 0; n < 25; n += 1) {
      const t = txOf(d, "grant");
      d.transactions.push({ ...t, seq: `${1000 - n}`, digest: "f".repeat(64) });
    }
    const r = run(d);
    const s = find(r, "digest-mismatch")!;
    expect(s.count).toBe(25n);
    expect(s.samples).toHaveLength(SAMPLE_LIMIT);
    expect(s.samples).toEqual([...s.samples].sort((a, b) => (a < b ? -1 : 1)));
    expect(s.samples[0]).toBe(976n);
    expect(find(r, "duplicate-key")!.count).toBe(25n);
  });

  it("the report holds no player id, bet id, key, digest or amount", async () => {
    const r = await expectFinding(
      (d) => {
        accountOf(d, "player", PLAYERS[0]).balance_minor = "123456789";
        txOf(d, "loss").digest = "0".repeat(64);
        txOf(d, "void").key = `void:${bet(77)}`;
        d.leases = [{ epoch: "0" }];
      },
      ["player-balance-mismatch"],
    );
    const text = JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(text).not.toMatch(/grant:|stake:|void:|cashout:|loss:/);
    expect(text).not.toMatch(/123456789|0{64}|10000/);
    for (const s of r.discrepancies) {
      expect(Object.keys(s).sort()).toEqual(["code", "count", "currency", "samples"]);
    }
  });

  it("the result is frozen and every code is a declared code", async () => {
    const d = datasetOf(await workload());
    d.leases = [];
    const r = run(d);
    expect(Object.isFrozen(r)).toBe(true);
    expect(Object.isFrozen(r.discrepancies)).toBe(true);
    expect(new Set(DISCREPANCY_CODES).size).toBe(DISCREPANCY_CODES.length);
  });
});
