// P8-9a posting rules (contract L-3, L-6, L-8, L-9): every rule balances per currency, keeps each
// leg in its account's currency, omits zero legs, and empties a settled bet's escrow.
import { describe, expect, it } from "vitest";
import { MAX_MINOR } from "../../src/ledger/money";
import {
  entriesFor,
  grantEntries,
  lossEntries,
  omitZeroLegs,
  playerDelta,
  sameEntries,
  stakeEntries,
  validatePosting,
  voidEntries,
  winEntries,
  winRuleError,
} from "../../src/ledger/posting";
import { accountKey, type AccountRef, type Entry } from "../../src/ledger/types";

const P = "0190a0b0-0000-7000-8000-000000000001";
const AQC = "AQC";

const sumsByCurrency = (entries: readonly Entry[]) => {
  const sums = new Map<string, bigint>();
  for (const e of entries) sums.set(e.currency, (sums.get(e.currency) ?? 0n) + e.amountMinor);
  return sums;
};
const legs = (entries: readonly Entry[]) =>
  Object.fromEntries(entries.map((e) => [accountKey(e.account), e.amountMinor]));
const escrowNet = (...lists: (readonly Entry[])[]) =>
  lists.flat().reduce((t, e) => (e.account.owner === "escrow" ? t + e.amountMinor : t), 0n);

const player = (currency = AQC): AccountRef => ({ owner: "player", playerId: P, currency });
const house = (currency = AQC): AccountRef => ({ owner: "house", currency });

describe("posting rules", () => {
  it("grant: issuance −a, player +a", () => {
    expect(legs(grantEntries(P, AQC, 500n))).toEqual({
      "issuance:AQC": -500n,
      [`player:${P}:AQC`]: 500n,
    });
  });

  it("stake: player −s, escrow +s", () => {
    expect(legs(stakeEntries(P, AQC, 250n))).toEqual({
      [`player:${P}:AQC`]: -250n,
      "escrow:AQC": 250n,
    });
  });

  it("cashout / jackpot: escrow −s, house −(p − s), player +p", () => {
    expect(legs(winEntries(P, AQC, 100n, 263n))).toEqual({
      "escrow:AQC": -100n,
      "house:AQC": -163n,
      [`player:${P}:AQC`]: 263n,
    });
  });

  it("loss: escrow −s, house +s; no player leg", () => {
    expect(legs(lossEntries(AQC, 100n))).toEqual({ "escrow:AQC": -100n, "house:AQC": 100n });
  });

  it("void: escrow −s, player +s", () => {
    expect(legs(voidEntries(P, AQC, 100n))).toEqual({
      "escrow:AQC": -100n,
      [`player:${P}:AQC`]: 100n,
    });
  });

  it("a win paying exactly the stake omits the zero house leg (C9 F4)", () => {
    const entries = winEntries(P, AQC, 100n, 100n);
    expect(entries).toHaveLength(2);
    expect(legs(entries)).toEqual({ "escrow:AQC": -100n, [`player:${P}:AQC`]: 100n });
    expect(entries.some((e) => e.amountMinor === 0n)).toBe(false);
    expect(validatePosting(entries)).toBeNull();
  });

  it("omitZeroLegs drops only zero legs and keeps rule order", () => {
    const e = (amountMinor: bigint, account: AccountRef = player()): Entry => ({
      account,
      currency: account.currency,
      amountMinor,
    });
    expect(omitZeroLegs([e(1n), e(0n, house()), e(-1n, house())])).toEqual([
      e(1n),
      e(-1n, house()),
    ]);
  });

  it("a payout below the stake is a multiplier below 1.00 and is refused (M1-D14)", () => {
    expect(winRuleError(100n, 99n)).toBe("payout-below-stake");
    expect(winRuleError(100n, 100n)).toBeNull();
    expect(winRuleError(100n, 101n)).toBeNull();
    expect(
      entriesFor({
        kind: "cashout",
        playerId: P,
        currency: AQC,
        amountMinor: 99n,
        stakeMinor: 100n,
      }),
    ).toBeNull();
  });

  it("every rule balances to zero per currency and keeps each leg in its account's currency", () => {
    for (const currency of ["AQC", "XQA", "Z99"]) {
      const all = [
        grantEntries(P, currency, 7n),
        stakeEntries(P, currency, 7n),
        winEntries(P, currency, 7n, 7n),
        winEntries(P, currency, 7n, 19n),
        lossEntries(currency, 7n),
        voidEntries(P, currency, 7n),
      ];
      for (const entries of all) {
        expect(validatePosting(entries)).toBeNull();
        expect([...sumsByCurrency(entries)]).toEqual([[currency, 0n]]);
        for (const e of entries) expect(e.account.currency).toBe(e.currency);
      }
    }
  });

  it("every terminal kind returns the bet's escrow to zero", () => {
    const stake = stakeEntries(P, AQC, 40n);
    for (const terminal of [
      winEntries(P, AQC, 40n, 40n),
      winEntries(P, AQC, 40n, 1_000n),
      lossEntries(AQC, 40n),
      voidEntries(P, AQC, 40n),
    ]) {
      expect(escrowNet(stake)).toBe(40n);
      expect(escrowNet(stake, terminal)).toBe(0n);
    }
  });

  it("conservation: a full bet cycle changes the system only by the house result", () => {
    const grant = grantEntries(P, AQC, 1_000n);
    const stake = stakeEntries(P, AQC, 100n);
    const win = winEntries(P, AQC, 100n, 250n);
    const all = [...grant, ...stake, ...win];
    expect(sumsByCurrency(all).get(AQC)).toBe(0n);
    expect(playerDelta(all, P, AQC)).toBe(1_150n);
    const houseNet = all
      .filter((e) => e.account.owner === "house")
      .reduce((t, e) => t + e.amountMinor, 0n);
    expect(houseNet).toBe(-150n);
  });

  it("entriesFor reproduces every rule from recorded fields and refuses inconsistent records", () => {
    const base = { playerId: P, currency: AQC };
    expect(entriesFor({ ...base, kind: "grant", amountMinor: 5n, stakeMinor: null })).toEqual(
      grantEntries(P, AQC, 5n),
    );
    expect(entriesFor({ ...base, kind: "stake", amountMinor: 5n, stakeMinor: 5n })).toEqual(
      stakeEntries(P, AQC, 5n),
    );
    expect(entriesFor({ ...base, kind: "jackpot", amountMinor: 9n, stakeMinor: 5n })).toEqual(
      winEntries(P, AQC, 5n, 9n),
    );
    expect(entriesFor({ ...base, kind: "loss", amountMinor: 5n, stakeMinor: 5n })).toEqual(
      lossEntries(AQC, 5n),
    );
    expect(entriesFor({ ...base, kind: "void", amountMinor: 5n, stakeMinor: 5n })).toEqual(
      voidEntries(P, AQC, 5n),
    );
    expect(entriesFor({ ...base, kind: "stake", amountMinor: 5n, stakeMinor: 6n })).toBeNull();
    expect(entriesFor({ ...base, kind: "loss", amountMinor: 5n, stakeMinor: 4n })).toBeNull();
    expect(entriesFor({ ...base, kind: "void", amountMinor: 5n, stakeMinor: null })).toBeNull();
    expect(entriesFor({ ...base, kind: "cashout", amountMinor: 5n, stakeMinor: null })).toBeNull();
  });
});

describe("validatePosting", () => {
  const e = (account: AccountRef, amountMinor: bigint, currency = account.currency): Entry => ({
    account,
    currency,
    amountMinor,
  });

  it("accepts a balanced two-leg posting", () => {
    expect(validatePosting([e(player(), 1n), e(house(), -1n)])).toBeNull();
  });

  it("refuses fewer than two entries", () => {
    expect(validatePosting([])).toBe("too-few-entries");
    expect(validatePosting([e(player(), 0n)])).toBe("too-few-entries");
  });

  it("refuses zero, non-bigint and unrepresentable amounts", () => {
    expect(validatePosting([e(player(), 0n), e(house(), 0n)])).toBe("invalid-amount");
    const asNumber = { ...e(player(), 1n), amountMinor: 1 as unknown as bigint };
    expect(validatePosting([asNumber, e(house(), -1n)])).toBe("invalid-amount");
    expect(validatePosting([e(player(), MAX_MINOR + 1n), e(house(), -(MAX_MINOR + 1n))])).toBe(
      "invalid-amount",
    );
    expect(validatePosting([e(player(), MAX_MINOR), e(house(), -MAX_MINOR)])).toBeNull();
  });

  it("refuses an entry whose currency differs from its account's currency", () => {
    expect(validatePosting([e(player("AQC"), 5n, "XQA"), e(house("XQA"), -5n)])).toBe(
      "currency-mismatch",
    );
  });

  it("refuses two legs on the same account", () => {
    expect(validatePosting([e(player(), 5n), e(player(), -5n)])).toBe("duplicate-account");
  });

  it("refuses an unbalanced posting, also when currencies offset each other", () => {
    expect(validatePosting([e(player(), 5n), e(house(), -4n)])).toBe("unbalanced");
    expect(validatePosting([e(player("AQC"), 5n), e(house("XQA"), -5n)])).toBe("unbalanced");
    expect(
      validatePosting([
        e(player("AQC"), 5n),
        e(house("AQC"), -5n),
        e(player("XQA"), 3n),
        e(house("XQA"), -3n),
      ]),
    ).toBeNull();
  });

  it("sameEntries compares legs in any order", () => {
    const a = winEntries(P, AQC, 1n, 3n);
    expect(sameEntries(a, [...a].reverse())).toBe(true);
    expect(sameEntries(a, winEntries(P, AQC, 1n, 4n))).toBe(false);
    expect(sameEntries(a, a.slice(1))).toBe(false);
  });
});
