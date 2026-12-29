// P8-9 Economy Stage A (OD-15a, OD-15b, G2-1 … G2-3): the AquaCoin rules and AquaCoinWallet over the
// in-memory oracle, without PostgreSQL. NOT database evidence: migration 0012's own rules are proven
// only by pg-economy.test.ts. The last block pins the numbers in the migration's TEXT to economy.ts.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AQC,
  AQC_EXPONENT,
  INITIAL_GRANT_MINOR,
  isGrantAmountAllowed,
  REPLENISHMENT_BALANCE_BELOW_MINOR,
  REPLENISHMENT_COOLDOWN_MS,
  REPLENISHMENT_MINOR,
  replenishmentRefusal,
} from "../../src/ledger/economy";
import { digestOf, grantKey, replenishKey } from "../../src/ledger/keys";
import { grantEntries } from "../../src/ledger/posting";
import { reconcile } from "../../src/ledger/reconcile";
import { AquaCoinWallet } from "../../src/settlement/internal-ledger-wallet";
import { MemoryLedgerStore } from "../helpers/memory-ledger-store";

const id = (n: number) => `0190a0b0-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const P1 = id(1);
const P2 = id(2);
const R1 = id(0xc1);
const R2 = id(0xc2);
const HOUR = 3_600_000n;

let bets = 0;
function setup() {
  const store = new MemoryLedgerStore();
  const wallet = new AquaCoinWallet(store);
  const own = (playerId: string) => ({ playerId, authorityEpoch: store.currentEpoch });
  const initial = (playerId = P1) => wallet.grantInitial(own(playerId));
  const replenish = (requestId = R1, playerId = P1) =>
    wallet.replenish({ ...own(playerId), requestId });
  const stake = (stakeMinor: bigint, playerId = P1, betId = id(0xb000 + (bets += 1))) =>
    wallet
      .reserveStake({ ...own(playerId), betId, currency: AQC, stakeMinor, roundNumber: 1n })
      .then((r) => ({ r, betId }));
  const lose = (betId: string, playerId = P1) =>
    wallet.settleLoss({ ...own(playerId), betId, currency: AQC });
  const balance = async (playerId = P1) => {
    const r = await wallet.balance(playerId, AQC);
    if (r.status !== "ok") throw new Error(r.status);
    return r.balance.balanceMinor;
  };
  /** Bets and loses everything above `left`. */
  const drainTo = async (left: bigint, playerId = P1) => {
    const { r, betId } = await stake((await balance(playerId)) - left, playerId);
    expect(r.status).toBe("ok");
    expect((await lose(betId, playerId)).status).toBe("ok");
  };
  const grants = () => store.snapshot().transactions.filter((t) => t.kind === "grant");
  /** After every test: the ledger reconciles. */
  const healthy = () => expect(reconcile(store.timedSnapshot()).findings).toEqual([]);
  return { store, wallet, initial, replenish, stake, lose, balance, drainTo, grants, healthy };
}
const statuses = (rs: readonly { status: string }[]) => rs.map((r) => r.status).sort();

describe("the approved numbers", () => {
  it("AQC, exponent 2; 1,000.00 once; 500.00 below 10.00, every 24 hours", () => {
    const unit = 10n ** AQC_EXPONENT;
    expect([AQC, AQC_EXPONENT]).toEqual(["AQC", 2n]);
    expect(INITIAL_GRANT_MINOR).toBe(1_000n * unit);
    expect(REPLENISHMENT_MINOR).toBe(500n * unit);
    expect(REPLENISHMENT_BALANCE_BELOW_MINOR).toBe(10n * unit);
    expect(REPLENISHMENT_COOLDOWN_MS).toBe(24n * HOUR);
  });

  it("eligibility: strictly below 1000 minor units, no open bet, an initial grant, no time left", () => {
    const ok = { initialGrant: true, unresolvedBet: false, cooldownMs: 0n };
    expect(replenishmentRefusal(0n, ok)).toBeNull();
    expect(replenishmentRefusal(999n, ok)).toBeNull();
    expect(replenishmentRefusal(1_000n, ok)).toBe("balance-not-low");
    expect(replenishmentRefusal(0n, { ...ok, cooldownMs: 1n })).toBe("cooldown");
    expect(replenishmentRefusal(0n, { ...ok, unresolvedBet: true })).toBe("unresolved-bet");
    expect(replenishmentRefusal(0n, { ...ok, initialGrant: false })).toBe("no-initial-grant");
  });

  it("amounts: exact, and a replenishment exists in AQC only", () => {
    expect(isGrantAmountAllowed("initial", AQC, 100_000n)).toBe(true);
    expect(isGrantAmountAllowed("initial", AQC, 99_999n)).toBe(false);
    expect(isGrantAmountAllowed("initial", AQC, 50_000n)).toBe(false);
    expect(isGrantAmountAllowed("initial", "XTS", 1n)).toBe(true);
    expect(isGrantAmountAllowed("replenishment", AQC, 50_000n)).toBe(true);
    expect(isGrantAmountAllowed("replenishment", AQC, 100_000n)).toBe(false);
    expect(isGrantAmountAllowed("replenishment", "XTS", 50_000n)).toBe(false);
  });
});

describe("the initial grant", () => {
  it("credits 1,000.00 once; every repetition replays, concurrent ones too", async () => {
    const t = setup();
    const rs = await Promise.all(Array.from({ length: 8 }, () => t.initial()));
    expect(statuses(rs)).toEqual(["ok", ...Array<string>(7).fill("replayed")]);
    expect((await t.initial()).status).toBe("replayed");
    expect(await t.balance()).toBe(INITIAL_GRANT_MINOR);
    expect(t.grants()).toHaveLength(1);
    expect((await t.initial(P2)).status).toBe("ok");
    t.healthy();
  });

  it("a historical grant of another amount stands: conflict, nothing credited; it counts as the initial one", async () => {
    const t = setup();
    const historical = { playerId: P1, currency: AQC, amountMinor: 500n, authorityEpoch: 1n };
    t.store.beforeEconomy = true; // a row from before migration 0012
    expect((await t.wallet.grant(historical)).status).toBe("ok");
    t.store.beforeEconomy = false;
    expect(await t.initial()).toEqual({ status: "conflict", key: grantKey(P1) });
    expect(await t.balance()).toBe(500n);
    expect((await t.replenish()).status).toBe("ok");
    expect(await t.balance()).toBe(50_500n);
    t.healthy();
  });
});

describe("the oracle mirrors migration 0012", () => {
  it("the generic grant cannot credit another initial AQC amount; another currency is not judged", async () => {
    const t = setup();
    const grant = (currency: string, amountMinor: bigint) =>
      t.wallet.grant({ playerId: P1, currency, amountMinor, authorityEpoch: 1n });
    for (const amount of [1n, INITIAL_GRANT_MINOR - 1n, INITIAL_GRANT_MINOR + 1n]) {
      expect(await grant(AQC, amount)).toMatchObject({ status: "unavailable" });
    }
    expect(t.grants()).toHaveLength(0);
    expect((await grant(AQC, INITIAL_GRANT_MINOR)).status).toBe("ok");
    expect(
      (await t.wallet.grant({ playerId: P2, currency: "XTS", amountMinor: 7n, authorityEpoch: 1n }))
        .status,
    ).toBe("ok");
    t.healthy();
  });
});

describe("a replenishment", () => {
  it("needs an initial grant, a settled account and a balance below 10.00; G2-1: no wait after the initial grant", async () => {
    const t = setup();
    const refused = async (reason: string, balanceMinor: bigint) =>
      expect(await t.replenish()).toMatchObject({
        status: "not-eligible",
        reason,
        retryAfterMs: null,
        balance: { balanceMinor, currency: AQC },
      });
    await refused("no-initial-grant", 0n);
    await t.initial();
    await refused("balance-not-low", 100_000n);
    await t.drainTo(1_000n);
    await refused("balance-not-low", 1_000n);
    const { betId } = await t.stake(1n);
    await refused("unresolved-bet", 999n); // the balance is low, the bet is open
    await t.lose(betId);
    // An open bet is looked for last: with a balance that is not low it is not the reason named.
    const other = await t.initial(P2);
    expect(other.status).toBe("ok");
    await t.stake(1n, P2);
    expect(await t.replenish(R1, P2)).toMatchObject({ reason: "balance-not-low" });
    const r = await t.replenish(); // the clock never moved since the initial grant
    expect(r).toMatchObject({
      status: "ok",
      transaction: { key: replenishKey(P1, R1), kind: "grant", amountMinor: REPLENISHMENT_MINOR },
      balance: { balanceMinor: 50_999n },
    });
    t.healthy();
  });

  it("a refused request leaves no trace: the same id succeeds once the account is eligible", async () => {
    const t = setup();
    await t.initial();
    expect((await t.replenish()).status).toBe("not-eligible");
    expect(t.grants()).toHaveLength(1);
    await t.drainTo(0n);
    expect((await t.replenish()).status).toBe("ok");
  });

  it("rolling 24 hours after the latest replenishment: refused 1 ms before, allowed exactly then", async () => {
    const t = setup();
    await t.initial();
    await t.drainTo(0n);
    t.store.nowMs = 5n * HOUR;
    expect((await t.replenish(R1)).status).toBe("ok");
    await t.drainTo(0n);
    expect(await t.replenish(R2)).toMatchObject({ reason: "cooldown", retryAfterMs: 24n * HOUR });
    t.store.nowMs = 29n * HOUR - 1n;
    expect(await t.replenish(R2)).toMatchObject({ reason: "cooldown", retryAfterMs: 1n });
    t.store.nowMs = 29n * HOUR;
    expect((await t.replenish(R2)).status).toBe("ok");
    await t.drainTo(0n);
    // It rolls: the period now runs from the second one.
    t.store.nowMs = 52n * HOUR;
    expect(await t.replenish(id(0xc3))).toMatchObject({ retryAfterMs: HOUR });
    // The clock stepping back only makes it longer.
    t.store.nowMs = 28n * HOUR;
    expect(await t.replenish(id(0xc3))).toMatchObject({ retryAfterMs: 25n * HOUR });
    t.healthy();
  });

  it("the same request replays exactly, whatever the account became, under a new epoch too", async () => {
    const t = setup();
    await t.initial();
    await t.drainTo(0n);
    const first = await t.replenish();
    if (first.status !== "ok") throw new Error(first.status);
    await t.stake(10n); // open bet, high balance, cooldown running
    t.store.currentEpoch = 2n;
    expect(await t.replenish()).toMatchObject({
      status: "replayed",
      transaction: first.transaction,
    });
    expect(t.grants()).toHaveLength(2);
    t.healthy();
  });

  it("a request id is one player's: another player's same id is a request of their own", async () => {
    const t = setup();
    for (const p of [P1, P2]) {
      await t.initial(p);
      await t.drainTo(0n, p);
    }
    expect((await t.replenish(R1, P1)).status).toBe("ok");
    expect(await t.balance(P2)).toBe(0n);
    expect((await t.replenish(R1, P2)).status).toBe("ok");
    expect(await t.balance(P2)).toBe(REPLENISHMENT_MINOR);
    t.healthy();
  });

  it("G2-3: whatever else a request carries has no effect; a malformed id is invalid and never stored", async () => {
    const t = setup();
    await t.initial();
    const extra = {
      playerId: P1,
      requestId: R1,
      authorityEpoch: 1n,
      amountMinor: 9_999_999n,
      currency: "XTS",
      balance: 0n,
      initialGrant: true,
      now: 10n ** 15n,
      cooldownMs: 0n,
    };
    expect(await t.wallet.replenish(extra)).toMatchObject({ reason: "balance-not-low" });
    await t.drainTo(0n);
    expect(await t.wallet.replenish(extra)).toMatchObject({
      status: "ok",
      transaction: { amountMinor: REPLENISHMENT_MINOR, currency: AQC },
    });
    for (const bad of ["", "initial", R2.toUpperCase(), `${R2} `, `${R2}:x`, null, 5, {}]) {
      expect(await t.replenish(bad as string)).toEqual({ status: "invalid", reason: "request-id" });
    }
    expect(await t.replenish(R2, "x")).toEqual({ status: "invalid", reason: "player-id" });
    expect(await t.wallet.replenish({ ...extra, authorityEpoch: 0n })).toEqual({
      status: "invalid",
      reason: "epoch",
    });
    expect(t.grants()).toHaveLength(2);
  });

  it("a stale epoch credits nothing", async () => {
    const t = setup();
    await t.initial();
    await t.drainTo(0n);
    t.store.currentEpoch = 2n;
    const stale = { playerId: P1, requestId: R1, authorityEpoch: 1n };
    expect(await t.wallet.replenish(stale)).toEqual({ status: "stale-epoch" });
    expect(await t.balance()).toBe(0n);
  });
});

describe("concurrency and lost answers", () => {
  it("one request sent 8 times: one credit, 7 replays; 8 different requests: one credit, 7 refusals", async () => {
    for (const [ids, others] of [
      [Array.from({ length: 8 }, () => R1), "replayed"],
      [Array.from({ length: 8 }, (_, i) => id(0xd0 + i)), "not-eligible"],
    ] as const) {
      const t = setup();
      await t.initial();
      await t.drainTo(0n);
      const rs = await Promise.all(ids.map((r) => t.replenish(r)));
      expect(statuses(rs)).toEqual([...Array<string>(7).fill(others), "ok"].sort());
      expect(await t.balance()).toBe(REPLENISHMENT_MINOR);
      t.healthy();
    }
  });

  it("against a stake or a settlement: never credited while a bet is open", async () => {
    for (const replenishFirst of [true, false]) {
      const t = setup();
      await t.initial();
      await t.drainTo(999n);
      const run = [() => t.replenish(), () => t.stake(500n).then((x) => x.r)];
      const rs = await Promise.all((replenishFirst ? run : run.reverse()).map((f) => f()));
      expect(rs.some((r) => r.status === "ok")).toBe(true);
      t.healthy(); // finds a replenishment committed after an open stake
    }
  });

  it("every fault: a retry of the same request credits exactly once in total", async () => {
    for (const [fault, applied, retry] of [
      ["unavailable-before", "no", "ok"],
      ["unavailable-before-commit", "no", "ok"],
      ["indeterminate-lost", "unknown", "ok"],
      ["indeterminate-committed", "unknown", "replayed"],
    ] as const) {
      const t = setup();
      await t.initial();
      await t.drainTo(0n);
      t.store.faults.push(fault);
      expect(await t.replenish(), fault).toMatchObject({ status: "unavailable", applied });
      expect((await t.replenish()).status, fault).toBe(retry);
      expect(await t.balance(), fault).toBe(REPLENISHMENT_MINOR);
      t.healthy();

      const u = setup();
      u.store.faults.push(fault);
      expect(await u.initial(), fault).toMatchObject({ status: "unavailable", applied });
      expect((await u.initial()).status, fault).toBe(retry);
      expect(await u.balance(), fault).toBe(INITIAL_GRANT_MINOR);
    }
  });

  it("the oracle refuses an ineligible replenishment even when the wallet's rules are bypassed", async () => {
    const t = setup();
    await t.initial();
    const command = { playerId: P1, requestId: R1, currency: AQC, amountMinor: 50_000n };
    await expect(
      t.store.transact(async (s) => {
        await s.lockPlayerAccount(P1, AQC);
        return s.append({
          kind: "grant",
          key: replenishKey(P1, R1),
          digest: digestOf({ kind: "replenish", ...command }),
          playerId: P1,
          currency: AQC,
          betId: null,
          roundNumber: null,
          authorityEpoch: 1n,
          amountMinor: 50_000n,
          stakeMinor: null,
          entries: grantEntries(P1, AQC, 50_000n),
        });
      }),
    ).rejects.toMatchObject({ failure: "rejected" });
    expect(await t.balance()).toBe(INITIAL_GRANT_MINOR);
  });
});

describe("migration 0012 (static: the migration's text, NOT database evidence)", () => {
  const raw = readFileSync(
    fileURLToPath(new URL("../../migrations/0012_p8_9_economy.sql", import.meta.url)),
  );
  const sql = raw.toString("utf8").replace(/--.*$/gm, "");
  const body = /CREATE FUNCTION ledger_grant_rules[\s\S]*?\nEND \$\$;/.exec(sql)![0];

  it("carries economy.ts's numbers, each where it decides", () => {
    expect(raw.includes(0x0d)).toBe(false);
    expect(sql).toContain(`VALUES ('${AQC}', ${AQC_EXPONENT}, true)`);
    expect(body).toContain(
      `NEW.currency = '${AQC}' AND NEW.amount_minor IS DISTINCT FROM ${INITIAL_GRANT_MINOR} `,
    );
    expect(body).toContain(
      `NEW.currency IS DISTINCT FROM '${AQC}' OR NEW.amount_minor IS DISTINCT FROM ${REPLENISHMENT_MINOR} `,
    );
    expect(body).toContain(`account.balance_minor >= ${REPLENISHMENT_BALANCE_BELOW_MINOR} `);
    expect(body).toContain(`now() < latest + interval '${REPLENISHMENT_COOLDOWN_MS / HOUR} hours'`);
    // No other amount, and every refusal is AQ043.
    expect(body.match(/\b\d{3,}\b/g)).toEqual(["100000", "50000", "1000"]);
    expect(body.match(/RAISE EXCEPTION/g)).toHaveLength(7);
    expect(body.match(/ERRCODE = 'AQ043'/g)).toHaveLength(7);
  });

  it("rewrites no row, widens nothing: one currency inserted, one function granted to the two slots", () => {
    expect(sql.match(/^INSERT\s+INTO\s+\w+/gm)).toEqual(["INSERT INTO ledger_currencies"]);
    expect(sql).not.toMatch(/\bDELETE\s+FROM\b|\bTRUNCATE\b|SECURITY\s+DEFINER|\bDISABLE\b/i);
    expect(sql.match(/\bUPDATE\b/g)).toHaveLength(1); // the account's FOR UPDATE
    expect(sql).toMatch(/\bFOR UPDATE\b/);
    expect(sql.match(/\bDROP\b/g)).toHaveLength(1); // 0006's key CHECK, replaced
    expect(sql.match(/^GRANT [^;]*;/gm)).toEqual([
      "GRANT EXECUTE ON FUNCTION ledger_grant_rules() TO aquadive_app, aquadive_app_b;",
    ]);
  });
});
