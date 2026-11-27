// E0 Classic preservation baseline: wallet settlement invariants over golden Classic rounds
// (TEST ONLY). PLAY MONEY ONLY.
//
// A real game session (createGameSession: GameEngine + wallet + notifications), driven only
// through session.submit and fixed 60 Hz ticks. The outcomes are scripted to the seeded golden
// rounds of src/seeded-round/classic-golden.test.ts (crash points of j = 43, 7, 50; the jackpot
// and chests of j = 36 and j = 1). This file may not import src/fairness or src/seeded-round
// (their isolation tests), so a scripted RoundAuthority replays those values; sea-floor rounds
// use the 200× crash cap so that the dive reaches the floor whatever the world stream.
//
// After EVERY tick: the balance equals an independent integer-cent ledger (stakes debited at
// betPlaced; cashouts ⌊stake¢ × m⌋ on m's exact binary value; jackpot and chest totals exact on
// their two-decimal values, each slot rounded down on its own stake), per-slot I8 (the engine's
// participant bet equals the wallet's locked bet), no refusal, no negative balance. The final
// wallet state is pinned (derived at HEAD 5c972d4 and checked against the ledger).
import { beforeAll, describe, expect, it } from "vitest";
import {
  type BetSlot,
  type BonusChest,
  type EngineEventMap,
  type RoundAuthority,
  type Rng,
} from "@/engine";
import { DEFAULT_BALANCE } from "@/game/constants";
import { createGameSession } from "./session";
import type { WalletRefusal } from "./store/wallet-store";
import { floorCentsBinary } from "./test/money-oracle";

const TICK = 1 / 60;

/** mulberry32 — the deterministic world stream used by the session money tests. */
const mulberry = (seed: number): Rng => {
  let a = seed >>> 0;
  return {
    next: () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
  };
};

interface GoldenWalletRound {
  readonly label: string;
  readonly crashAt: number;
  readonly jackpot?: number;
  readonly chests?: readonly [number, number, number];
  readonly bets: readonly { readonly slot: BetSlot; readonly amount: number }[];
  readonly cashOuts?: readonly { readonly slot: BetSlot; readonly atMultiplier: number }[];
  /** Chest picked 30 ticks after the reveal; omitted = the engine's default chest (0). */
  readonly pick?: 0 | 1 | 2;
}

/** The seeded golden outcomes (src/seeded-round/test/classic-golden-pins.ts), as constants. */
const J43_CRASH = 3.2188396969350297;
const J50_CRASH = 3.3504535671773628;
const J36 = { jackpot: 144.28, chests: [1.72, 46.89, 3.45] as const };
const J1 = { jackpot: 97.5, chests: [3.86, 5.28, 9.88] as const };

const ROUNDS: readonly GoldenWalletRound[] = [
  { label: "ordinary crash, bet lost", crashAt: J43_CRASH, bets: [{ slot: 0, amount: 10 }] },
  { label: "instant crash, bet lost", crashAt: 1, bets: [{ slot: 0, amount: 10 }] },
  {
    label: "manual cashout at 2×",
    crashAt: J50_CRASH,
    bets: [{ slot: 0, amount: 10 }],
    cashOuts: [{ slot: 0, atMultiplier: 2 }],
  },
  {
    label: "sea-floor jackpot, chest 1 picked",
    crashAt: 200,
    ...J36,
    bets: [{ slot: 0, amount: 10 }],
    pick: 1,
  },
  {
    label: "sea-floor jackpot, default chest",
    crashAt: 200,
    ...J36,
    bets: [{ slot: 0, amount: 10 }],
  },
  { label: "spectator sea-floor round", crashAt: 200, ...J36, bets: [] },
  {
    label: "Dual Bet: slot 0 cashes out, slot 1 lost",
    crashAt: J50_CRASH,
    bets: [
      { slot: 0, amount: 10 },
      { slot: 1, amount: 25 },
    ],
    cashOuts: [{ slot: 0, atMultiplier: 1.5 }],
  },
  {
    label: "Dual Bet: slot 0 cashes out, slot 1 takes jackpot and chest 2",
    crashAt: 200,
    ...J1,
    bets: [
      { slot: 0, amount: 10 },
      { slot: 1, amount: 25 },
    ],
    cashOuts: [{ slot: 0, atMultiplier: 2 }],
    pick: 2,
  },
  {
    label: "instant crash with a cashout queued at dive start (pinned: paid at 1.00×)",
    crashAt: 1,
    bets: [{ slot: 0, amount: 10 }],
    cashOuts: [{ slot: 0, atMultiplier: 1 }],
  },
];

/** A RoundAuthority that answers each round with the scripted golden outcome. */
function scriptedAuthority(rounds: readonly GoldenWalletRound[]): RoundAuthority {
  let r = -1;
  const current = () => {
    const round = rounds[r];
    if (!round) throw new Error("scripted authority: no round");
    return round;
  };
  return {
    sampleCrashPoint: () => {
      r++;
      return current().crashAt;
    },
    sampleJackpot: () => {
      const j = current().jackpot;
      if (j === undefined) throw new Error(`no jackpot scripted for ${current().label}`);
      return j;
    },
    rollBonusChests: () => {
      const c = current().chests;
      if (!c) throw new Error(`no chests scripted for ${current().label}`);
      return c.map((multiplier, id) => ({ id, multiplier, opened: false })) as [
        BonusChest,
        BonusChest,
        BonusChest,
      ];
    },
  };
}

const cents = (amount: number) => BigInt(Math.round(amount * 100));
/** ⌊stake¢ × m⌋ for a multiplier with at most two decimals, in exact integers. */
const decimalPay = (stakeCents: bigint, m: number) => (stakeCents * cents(m)) / 100n;

interface RoundSummary {
  label: string;
  outcome: "crashed" | "jackpot";
  balanceAfter: number;
  deltaCents: number;
}

function playGoldenSession(rounds: readonly GoldenWalletRound[]) {
  const refusals: WalletRefusal[] = [];
  const session = createGameSession({
    authority: scriptedAuthority(rounds),
    worldRng: mulberry(0xe0c1a55c),
    diagnostics: true,
    walletDiagnosticsLog: (_m, r) => refusals.push(r),
  });
  const { engine, wallet } = session;

  // The independent ledger, from the engine's events (subscribed after the wallet).
  let ledger = cents(DEFAULT_BALANCE);
  const stake: [bigint | null, bigint | null] = [null, null];
  const jackpotPaid: [bigint | null, bigint | null] = [null, null];
  const ledgerLog: string[] = [];
  engine.events.on("betPlaced", (e) => {
    stake[e.slot] = cents(e.amount);
    jackpotPaid[e.slot] = null;
    ledger -= cents(e.amount);
    ledgerLog.push(`bet s${e.slot} -${e.amount}`);
  });
  engine.events.on("cashedOut", (e) => {
    const s = stake[e.slot];
    if (s === null) throw new Error("cashout without stake");
    const pay = floorCentsBinary(s, e.multiplier);
    ledger += pay;
    ledgerLog.push(`cash s${e.slot} +${pay}¢`);
  });
  engine.events.on("shipImpact", (e) => {
    const parts = engine.getPublicState().participants;
    for (const slot of [0, 1] as const) {
      const s = stake[slot];
      // Auto-cashed at the jackpot by the engine = participating and bonus-eligible.
      if (s !== null && parts[slot]?.bonusEligible) {
        const pay = decimalPay(s, e.jackpotMultiplier);
        jackpotPaid[slot] = pay;
        ledger += pay;
        ledgerLog.push(`jackpot s${slot} +${pay}¢`);
      }
    }
  });
  engine.events.on("chestPicked", (e) => {
    for (const slot of [0, 1] as const) {
      const s = stake[slot];
      const paid = jackpotPaid[slot];
      if (s !== null && paid !== null) {
        const delta = decimalPay(s, e.finalMultiplier) - paid;
        ledger += delta;
        ledgerLog.push(`chest s${slot} +${delta}¢`);
      }
    }
  });
  engine.events.on("bettingOpened", () => {
    stake[0] = stake[1] = null;
    jackpotPaid[0] = jackpotPaid[1] = null;
  });

  const summaries: RoundSummary[] = [];
  const outcomes: EngineEventMap["roundEnded"][] = [];
  engine.events.on("roundEnded", (e) => outcomes.push(e));
  let ticks = 0;

  for (const round of rounds) {
    const startCents = cents(wallet.get().balance);
    for (const bet of round.bets) session.submit({ type: "placeBet", ...bet });
    const pending = [...(round.cashOuts ?? [])];
    let revealTick: number | null = null;
    const roundId = engine.getPublicState().roundId;
    for (;;) {
      engine.advance(TICK);
      ticks++;
      const w = wallet.get();
      const pub = engine.getPublicState();
      // Invariants after every tick.
      expect(cents(w.balance), `${round.label} @${ticks}`).toBe(ledger);
      expect(w.balance).toBeGreaterThanOrEqual(0);
      expect(refusals).toEqual([]);
      if (pub.roundId === roundId) {
        for (const slot of [0, 1] as const) {
          const p = pub.participants[slot];
          expect(w.slots[slot].participating, `I8 slot ${slot}`).toBe(p !== null);
          expect(w.slots[slot].roundBet, `I8 slot ${slot}`).toBe(p?.betAmount ?? 0);
        }
      }
      if (pub.roundId !== roundId) break;
      if (ticks > 1_000_000) throw new Error("no round end");
      if (pub.phase === "diving") {
        for (let i = pending.length - 1; i >= 0; i--) {
          if (pub.multiplier >= pending[i].atMultiplier) {
            session.submit({ type: "cashOut", slot: pending[i].slot });
            pending.splice(i, 1);
          }
        }
      }
      if (pub.phase === "bonus" && revealTick === null) revealTick = ticks;
      if (round.pick !== undefined && revealTick !== null && ticks === revealTick + 30) {
        session.submit({ type: "pickChest", chestId: round.pick });
      }
    }
    const w = wallet.get();
    expect(w.slots).toEqual([
      expect.objectContaining({ participating: false, roundBet: 0 }),
      expect.objectContaining({ participating: false, roundBet: 0 }),
    ]);
    summaries.push({
      label: round.label,
      outcome: outcomes[outcomes.length - 1].outcome,
      balanceAfter: w.balance,
      deltaCents: Number(cents(w.balance) - startCents),
    });
  }
  return { session, summaries, ledgerLog, refusals, ledger, ticks };
}

// Pins (derived at HEAD 5c972d4; each delta is also checked against the ledger in play).
const GOLDEN_WALLET_DELTAS: readonly (readonly [string, "crashed" | "jackpot", number])[] = [
  ["ordinary crash, bet lost", "crashed", -1000],
  ["instant crash, bet lost", "crashed", -1000],
  ["manual cashout at 2×", "crashed", 1002],
  ["sea-floor jackpot, chest 1 picked", "jackpot", 6764290],
  ["sea-floor jackpot, default chest", "jackpot", 247160],
  ["spectator sea-floor round", "jackpot", 0],
  ["Dual Bet: slot 0 cashes out, slot 1 lost", "crashed", -1723],
  ["Dual Bet: slot 0 cashes out, slot 1 takes jackpot and chest 2", "jackpot", 2406752],
  ["instant crash with a cashout queued at dive start (pinned: paid at 1.00×)", "crashed", 0],
];
const GOLDEN_WALLET_FINAL = {
  balance: 95154.81,
  lastWin: { amount: 10, mult: 1 },
  history: [
    { mult: 1, crashed: false },
    { mult: 963.3, crashed: false },
    { mult: 97.5, crashed: false },
    { mult: 2.0020400119186594, crashed: false },
    { mult: 3.3504535671773628, crashed: true },
    { mult: 1.7777972424667539, crashed: false },
    { mult: 144.28, crashed: false },
    { mult: 248.16, crashed: false },
    { mult: 144.28, crashed: false },
    { mult: 6765.29, crashed: false },
    { mult: 144.28, crashed: false },
    { mult: 2.002040011918656, crashed: false },
  ],
  ticks: 12287,
};

describe("E0 wallet settlement over the golden Classic rounds", () => {
  // Played once in beforeAll, so an invariant failure in play is reported as a test failure.
  let result: ReturnType<typeof playGoldenSession>;
  let session: ReturnType<typeof playGoldenSession>["session"];
  let summaries: RoundSummary[];
  beforeAll(() => {
    result = playGoldenSession(ROUNDS);
    ({ session, summaries } = result);
  });

  it("the balance equals the independent cent ledger after every tick (checked in play)", () => {
    expect(cents(session.wallet.get().balance)).toBe(result.ledger);
    expect(result.refusals).toEqual([]);
    expect(session.wallet.unresolvedClaims()).toEqual([]);
  });

  it("each round settles as Classic V1 does (pinned deltas, derived at HEAD 5c972d4)", () => {
    expect(summaries.map((s) => [s.label, s.outcome, s.deltaCents])).toEqual(
      GOLDEN_WALLET_DELTAS.map(([label, outcome, delta]) => [label, outcome, delta]),
    );
  });

  it("the deltas agree with the payout definition for the scripted multipliers", () => {
    const d = Object.fromEntries(summaries.map((s) => [s.label, s.deltaCents]));
    expect(d["ordinary crash, bet lost"]).toBe(-1000);
    expect(d["instant crash, bet lost"]).toBe(-1000);
    // 10 × 144.28 × 46.89 = 6765.29 → 67,652.90 credited in total, minus the 10.00 stake.
    expect(d["sea-floor jackpot, chest 1 picked"]).toBe(6_765_290 - 1000);
    // Default chest 0: 144.28 × 1.72 = 248.16 → 2,481.60 − 10.00.
    expect(d["sea-floor jackpot, default chest"]).toBe(248_160 - 1000);
    expect(d["spectator sea-floor round"]).toBe(0);
    // Slot 1: 25 × 97.5 × 9.88 = 25 × 963.30 = 24,082.50; slot 0 its own cashout.
    const s7 = d["Dual Bet: slot 0 cashes out, slot 1 takes jackpot and chest 2"];
    // Slot 0 cashed out at ≥ 2× on 10.00, so it added at least 20.00; both stakes (35.00) debited.
    expect(s7).toBeGreaterThanOrEqual(2_408_250 + 2000 - 3500);
    // Pinned existing behavior: a 1.00× cashout returns the stake exactly.
    expect(d["instant crash with a cashout queued at dive start (pinned: paid at 1.00×)"]).toBe(0);
  });

  it("the final wallet state is pinned (balance, last win, history)", () => {
    const w = session.wallet.get();
    expect(w.balance).toBe(GOLDEN_WALLET_FINAL.balance);
    expect(w.lastWin).toEqual(GOLDEN_WALLET_FINAL.lastWin);
    expect(w.history).toEqual(GOLDEN_WALLET_FINAL.history);
    expect(result.ticks).toBe(GOLDEN_WALLET_FINAL.ticks);
  });

  it("replaying the session gives the identical ledger, wallet and history", () => {
    const again = playGoldenSession(ROUNDS);
    expect(again.ledgerLog).toEqual(result.ledgerLog);
    expect(again.session.wallet.get()).toEqual(session.wallet.get());
    expect(again.summaries).toEqual(summaries);
  });
});
