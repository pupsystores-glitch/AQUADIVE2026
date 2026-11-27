// E0 Classic preservation baseline: golden replays of the Classic V1 round (TEST ONLY).
//
// Fixed development seeds (the golden chain, test/classic-golden-runner.ts), fixed player scripts
// and fixed 60 Hz ticks on a fresh, unchanged GameEngine. Every case checks its own scenario —
// event sequence with ticks and payloads, engine snapshots at the milestones, outcomes — and the
// complete record against the pins derived at HEAD 5c972d4 (test/classic-golden-pins.ts).
//
// Scenarios: ordinary crash · instant crash (1.00×) · sea-floor jackpot · three-chest selection ·
// default chest · goldfish boost · Dual Bet · manual cashout · snapshot/restore. Wallet settlement
// invariants are in src/ui/classic-golden.wallet.test.ts (the wallet may not import fairness).
//
// Classic economics, crash distribution, jackpot frequency, chest payouts and goldfish behavior
// are observed here, never changed. Nothing here is connected to a server, network or wallet.
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  BOOST_DECAY_PER_SECOND,
  BOOST_GAIN_PER_GOLDFISH,
  BOOST_MULTIPLIER_BONUS,
  BONUS_PICK_WINDOW_MS,
  CHEST_RESULT_TO_IDLE_MS,
  CRASH_BANNER_MS,
  GameEngine,
  SHIP_IMPACT_TO_CHESTS_MS,
  SNAPSHOT_SCHEMA_VERSION,
  type EngineEventMap,
  type EngineSnapshot,
} from "@/engine";
import { referenceHashProvider } from "@/fairness/test/sha256-reference";
import { nodeHashProvider as p } from "@/fairness/test/node-provider";
import { CHAIN_MAX_DEPTH } from "@/shared/world";
import { SeededRound } from "./index";
import { CLASSIC_GOLDEN_PINS } from "./test/classic-golden-pins";
import {
  GOLDEN_CASES,
  GOLDEN_CHAIN_LENGTH,
  continueGoldenRound,
  goldenHash,
  runGoldenRound,
  type GoldenEvent,
  type GoldenResult,
  type GoldenScript,
} from "./test/classic-golden-runner";
import { DEV_PHRASES, buildDevChain } from "./test/dev-chain";

const chain = buildDevChain(p, GOLDEN_CHAIN_LENGTH);
const ticks = (ms: number) => Math.round((ms / 1000) * 60);
const freshRound = (j: number) => SeededRound.create(p, chain.input(j));
const caseById = (id: string) => {
  const c = GOLDEN_CASES.find((x) => x.id === id);
  if (!c) throw new Error(`no golden case ${id}`);
  return c;
};
const run = (id: string, extra: Partial<GoldenScript> = {}): GoldenResult => {
  const c = caseById(id);
  return runGoldenRound(p, freshRound(c.chainIndex), { ...c.script, ...extra });
};
/** The event log as [tick, name, payload] triples (stable to compare and read). */
const log = (events: readonly GoldenEvent[]) => events.map((e) => [e.tick, e.name, e.payload]);
const pin = (id: string) => CLASSIC_GOLDEN_PINS[id];
const must = <T>(x: T | null | undefined): T => {
  if (x === null || x === undefined) throw new Error("missing value");
  return x;
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("golden pins (derived at HEAD 5c972d4, independently verified)", () => {
  it("the golden cases are exactly the pinned ones", () => {
    expect(GOLDEN_CASES.map((c) => c.id).sort()).toEqual(Object.keys(CLASSIC_GOLDEN_PINS).sort());
    expect(new Set(GOLDEN_CASES.map((c) => c.id)).size).toBe(GOLDEN_CASES.length);
  });

  it("the golden chain is the P8-3b development chain at length 64", () => {
    expect(chain.length).toBe(64);
    // The hash-chain structure, recomputed with the independent reference SHA-256 (not the
    // node:crypto provider that built the chain): x_64 = SHA-256(the public development seed
    // phrase), x_(j-1) = SHA-256(x_j), and the chain id handed to every round is x_0.
    const refHex = (bytes: Uint8Array) =>
      Buffer.from(referenceHashProvider.sha256(bytes)).toString("hex");
    expect(chain.linkHex(64)).toBe(refHex(Buffer.from(DEV_PHRASES.seed, "ascii")));
    for (let j = 64; j >= 1; j--) {
      expect(chain.linkHex(j - 1), `link ${j - 1}`).toBe(
        refHex(Buffer.from(chain.linkHex(j), "hex")),
      );
    }
    expect(Buffer.from(chain.chainId).toString("hex")).toBe(chain.linkHex(0));
  });

  it.each(GOLDEN_CASES.map((c) => [c.id] as const))("%s reproduces its pinned record", (id) => {
    const { record } = run(id);
    const want = pin(id);
    expect(record.chainIndex).toBe(caseById(id).chainIndex);
    expect({
      outcome: record.outcome,
      crashAt: record.crashAt,
      jackpot: record.jackpot,
      chests: record.chests,
      chosenChestId: record.chosenChestId,
      finalMultiplier: record.finalMultiplier,
      milestones: record.milestones,
      drawCounts: record.drawCounts,
    }).toEqual({
      outcome: want.outcome,
      crashAt: want.crashAt,
      jackpot: want.jackpot,
      chests: want.chests,
      chosenChestId: want.chosenChestId,
      finalMultiplier: want.finalMultiplier,
      milestones: want.milestones,
      drawCounts: want.drawCounts,
    });
    expect(record.eventsSha256, "event log").toBe(want.eventsSha256);
    expect(record.traceSha256, "per-tick trace").toBe(want.traceSha256);
    expect(record.recordSha256, "complete record").toBe(want.recordSha256);
  });

  it("the record hash agrees between node:crypto and the pure-TS reference SHA-256", () => {
    for (const c of GOLDEN_CASES) {
      const { recordSha256, ...body } = run(c.id).record;
      expect(goldenHash(referenceHashProvider, body), c.id).toBe(recordSha256);
    }
  });

  it("replays are deterministic: identical records, events and snapshots, in any order", () => {
    const forward = GOLDEN_CASES.map((c) => run(c.id));
    const reversed = [...GOLDEN_CASES].reverse().map((c) => run(c.id));
    reversed.reverse();
    for (let i = 0; i < forward.length; i++) {
      expect(reversed[i].record).toEqual(forward[i].record);
      expect(reversed[i].events).toEqual(forward[i].events);
      expect(reversed[i].milestoneSnapshots).toEqual(forward[i].milestoneSnapshots);
    }
  });

  it("the seeded golden path never calls Math.random", () => {
    const spy = vi.spyOn(Math, "random");
    for (const c of GOLDEN_CASES) run(c.id);
    expect(spy).not.toHaveBeenCalled();
  });

  it("every round ends at the next betting window with no rejection and no engine error", () => {
    for (const c of GOLDEN_CASES) {
      const { events, milestoneSnapshots } = run(c.id);
      const names = events.map((e) => e.name);
      expect(names, c.id).not.toContain("commandRejected");
      expect(names, c.id).not.toContain("engineError");
      expect(names.slice(-3), c.id).toEqual(["roundEnded", "stateChanged", "bettingOpened"]);
      const end = must(milestoneSnapshots.end);
      expect(end.round.state).toBe("betting");
      expect(end.round.roundId).toBe(2);
      expect(end.round.participants).toEqual([null, null]);
      expect(end.round.countdownTicks).toBe(300);
      expect(end.schemaVersion).toBe(SNAPSHOT_SCHEMA_VERSION);
    }
  });
});

describe("1. ordinary crash (j = 43, 3.2188×, bet 10, no cashout)", () => {
  const { record, events, milestoneSnapshots } = run("ordinary-crash", {
    snapshotTicks: [1125],
  });
  const crashAt = pin("ordinary-crash").crashAt;

  it("event sequence, ticks and payloads", () => {
    expect(log(events)).toEqual([
      [1, "betPlaced", { roundId: 1, slot: 0, amount: 10 }],
      [300, "stateChanged", { roundId: 1, from: "betting", to: "diving" }],
      [300, "diveStarted", { roundId: 1 }],
      [1126, "stateChanged", { roundId: 1, from: "diving", to: "crashed" }],
      [1126, "crashed", { roundId: 1, multiplier: crashAt }],
      [1126 + ticks(CRASH_BANNER_MS), "roundEnded", { roundId: 1, outcome: "crashed" }],
      [1270, "stateChanged", { roundId: 2, from: "crashed", to: "betting" }],
      [1270, "bettingOpened", { roundId: 2 }],
    ]);
  });

  it("snapshots: the multiplier stays below the crash point, then locks at it; the bet is lost", () => {
    const before = must(run("ordinary-crash", { snapshotTicks: [1125] }).snapshots.get(1125));
    expect(before.round.state).toBe("diving");
    expect(before.world.multiplier).toBeLessThan(crashAt);
    const terminal = must(milestoneSnapshots.terminal);
    expect(terminal.round.state).toBe("crashed");
    expect(terminal.round.crashAt).toBe(crashAt);
    expect(terminal.world.multiplier).toBe(crashAt);
    expect(terminal.world.worldY).toBeLessThan(CHAIN_MAX_DEPTH);
    expect(terminal.round.participants[0]).toEqual({
      betAmount: 10,
      cashedOut: false,
      cashedOutAt: null,
      bonusEligible: false,
    });
    expect(record.goldfishConsumed).toEqual([]);
    expect(record.maxBoost).toBe(0);
  });
});

describe("2. instant crash (j = 7, 1.00×)", () => {
  it("the chain snaps on the first diving tick; one crash draw; no world draw", () => {
    const { record, events, milestoneSnapshots } = run("instant-crash");
    expect(record.crashAt).toBe(1);
    expect(record.drawCounts).toEqual({ crash: 1, jackpot: 0, chests: 0, world: 0 });
    expect(record.creaturesSpawned).toBe(0);
    expect(log(events)).toEqual([
      [1, "betPlaced", { roundId: 1, slot: 0, amount: 10 }],
      [300, "stateChanged", { roundId: 1, from: "betting", to: "diving" }],
      [300, "diveStarted", { roundId: 1 }],
      [301, "stateChanged", { roundId: 1, from: "diving", to: "crashed" }],
      [301, "crashed", { roundId: 1, multiplier: 1 }],
      [445, "roundEnded", { roundId: 1, outcome: "crashed" }],
      [445, "stateChanged", { roundId: 2, from: "crashed", to: "betting" }],
      [445, "bettingOpened", { roundId: 2 }],
    ]);
    const terminal = must(milestoneSnapshots.terminal);
    expect(terminal.world).toMatchObject({ worldY: 0, multiplier: 1, boost: 0, creatures: [] });
    expect(terminal.round.participants[0]?.cashedOut).toBe(false);
  });

  it("PINNED EXISTING BEHAVIOR: a cashout queued at dive start is applied at 1.00× before the snap", () => {
    // The cashout command submitted after tick 300 is drained at tick 301 BEFORE that tick's
    // state-machine step, which then crashes. Classic V1 behavior at HEAD; recorded, not changed.
    const { record, events } = run("instant-crash-cashout-attempt");
    expect(log(events).slice(2, 6)).toEqual([
      [300, "diveStarted", { roundId: 1 }],
      [301, "cashedOut", { roundId: 1, slot: 0, multiplier: 1 }],
      [301, "stateChanged", { roundId: 1, from: "diving", to: "crashed" }],
      [301, "crashed", { roundId: 1, multiplier: 1 }],
    ]);
    expect(record.participants[0]).toEqual({
      betAmount: 10,
      cashedOut: true,
      cashedOutAt: 1,
      bonusEligible: false,
    });
  });
});

describe("3. sea-floor jackpot (j = 36, no goldfish)", () => {
  const P = pin("seafloor-default-chest");
  const jackpot = must(P.jackpot);
  const chests = must(P.chests);

  it("impact locks the jackpot, auto-cashes the bet and makes it bonus-eligible", () => {
    const terminal = P.milestones.terminal;
    const { events, milestoneSnapshots, snapshots, record } = run("seafloor-default-chest", {
      snapshotTicks: [terminal - 1],
    });
    expect(jackpot).toBe(144.28);
    expect(chests).toEqual([1.72, 46.89, 3.45]);
    expect(record.drawCounts).toEqual({ crash: 2, jackpot: 2, chests: 6, world: 819 });
    const before = must(snapshots.get(terminal - 1));
    expect(before.round.state).toBe("diving");
    expect(before.world.worldY).toBeLessThan(CHAIN_MAX_DEPTH);
    expect(before.world.multiplier).toBeLessThan(record.crashAt); // the chain never snapped
    const impact = must(milestoneSnapshots.terminal);
    expect(impact.round.state).toBe("impact");
    expect(impact.world.worldY).toBeGreaterThanOrEqual(CHAIN_MAX_DEPTH);
    expect(impact.world.multiplier).toBe(jackpot);
    expect(impact.round.impactAt).toBeCloseTo(terminal / 60, 9);
    expect(impact.round.participants[0]).toEqual({
      betAmount: 10,
      cashedOut: true,
      cashedOutAt: jackpot,
      bonusEligible: true,
    });
    expect(impact.round.chests).toBeNull(); // chests are drawn only when the bonus opens
    expect(log(events).slice(3, 7)).toEqual([
      [terminal, "stateChanged", { roundId: 1, from: "diving", to: "impact" }],
      [terminal, "shipImpact", { roundId: 1, jackpotMultiplier: jackpot }],
      [
        terminal + ticks(SHIP_IMPACT_TO_CHESTS_MS),
        "stateChanged",
        { roundId: 1, from: "impact", to: "bonus" },
      ],
      [
        terminal + ticks(SHIP_IMPACT_TO_CHESTS_MS),
        "chestsRevealed",
        {
          roundId: 1,
          chests: chests.map((m, id) => ({ id, multiplier: m, opened: false })),
        },
      ],
    ]);
    expect(P.milestones.reveal).toBe(terminal + ticks(SHIP_IMPACT_TO_CHESTS_MS));
    const reveal = must(milestoneSnapshots.reveal);
    expect(reveal.round.state).toBe("bonus");
    expect(reveal.round.timerTicks).toBe(ticks(BONUS_PICK_WINDOW_MS));
  });

  it("a spectator round (no bet) reveals the same chests and ends without a pick", () => {
    const { record, events } = run("seafloor-spectator");
    expect(record.jackpot).toBe(jackpot);
    expect(record.chests).toEqual(chests);
    expect(events.map((e) => e.name)).not.toContain("chestPicked");
    expect(record.milestones.end).toBe(
      must(record.milestones.reveal) + ticks(CHEST_RESULT_TO_IDLE_MS),
    );
    expect(events.find((e) => e.name === "roundEnded")?.payload).toEqual({
      roundId: 1,
      outcome: "jackpot",
    });
  });
});

describe("4. three-chest selection (j = 36, pick 0 / 1 / 2, 30 ticks after the reveal)", () => {
  const picks = ([0, 1, 2] as const).map((id) => ({ id, result: run(`seafloor-pick-${id}`) }));
  const P = pin("seafloor-pick-0");
  const jackpot = must(P.jackpot);
  const chests = must(P.chests);

  it("each pick pays jackpot × chosen chest, rounded to cents, and ends 2.2 s later", () => {
    // A manual pick is applied in the tick's command drain, before that tick's step, so the
    // 132-tick result timer already counts down on the pick tick (end = pick + 131); the
    // default pick is applied inside the step and ends at pick + 132. Classic V1 at HEAD.
    const expected = [248.16, 6765.29, 497.77]; // 144.28 × 1.72 / 46.89 / 3.45 (independent)
    for (const { id, result } of picks) {
      const pickTick = must(P.milestones.reveal) + 30 + 1;
      expect(result.record.milestones.pick).toBe(pickTick);
      const picked = result.events.find((e) => e.name === "chestPicked");
      expect(picked).toEqual({
        tick: pickTick,
        name: "chestPicked",
        payload: {
          roundId: 1,
          chestId: id,
          chestMultiplier: chests[id],
          finalMultiplier: expected[id],
        },
      });
      expect(+(jackpot * chests[id]).toFixed(2)).toBe(expected[id]);
      const pickSnap = must(result.milestoneSnapshots.pick);
      expect(pickSnap.round.chosenChestId).toBe(id);
      expect(pickSnap.world.multiplier).toBe(expected[id]);
      expect(result.record.milestones.end).toBe(pickTick + ticks(CHEST_RESULT_TO_IDLE_MS) - 1);
    }
  });

  it("the choice changes nothing before the pick: same events, chests and draws", () => {
    const [a, b, c] = picks.map((x) => x.result);
    const pickTick = must(a.record.milestones.pick);
    const beforePick = (r: GoldenResult) => r.events.filter((e) => e.tick < pickTick);
    expect(beforePick(b)).toEqual(beforePick(a));
    expect(beforePick(c)).toEqual(beforePick(a));
    expect(b.record.drawCounts).toEqual(a.record.drawCounts);
    expect(c.record.drawCounts).toEqual(a.record.drawCounts);
    expect(b.milestoneSnapshots.reveal).toEqual(a.milestoneSnapshots.reveal);
  });
});

describe("5. default chest (j = 36, no pick)", () => {
  it("the engine applies chest 0 when the 6 s pick window expires", () => {
    const { record, events, milestoneSnapshots } = run("seafloor-default-chest");
    const reveal = must(record.milestones.reveal);
    expect(record.milestones.pick).toBe(reveal + ticks(BONUS_PICK_WINDOW_MS));
    expect(events.find((e) => e.name === "chestPicked")).toEqual({
      tick: reveal + 360,
      name: "chestPicked",
      payload: { roundId: 1, chestId: 0, chestMultiplier: 1.72, finalMultiplier: 248.16 },
    });
    expect(must(milestoneSnapshots.pick).round.chosenChestId).toBe(0);
    expect(record.milestones.end).toBe(reveal + 360 + ticks(CHEST_RESULT_TO_IDLE_MS));
    // Same settlement as a manual pick of chest 0; only the timing differs.
    const manual = run("seafloor-pick-0").record;
    expect(record.finalMultiplier).toBe(manual.finalMultiplier);
    expect(record.participants).toEqual(manual.participants);
  });
});

describe("6. goldfish boost (j = 6, three goldfish, crash at 3.9557×)", () => {
  const P = pin("goldfish-boost");
  const consumed = run("goldfish-boost").record.goldfishConsumed;
  const around = consumed.flatMap((g) => [g.tick - 1, g.tick, g.tick + 1]);
  const boosted = run("goldfish-boost", { snapshotTicks: around });
  // j = 43 has no goldfish and the same dive start (tick 300), so it is the unboosted baseline.
  const base = run("ordinary-crash", { snapshotTicks: around.filter((t) => t < 1126) });

  it("the consumed goldfish are pinned (id, tick)", () => {
    expect(consumed).toEqual([
      { id: 27, tick: 746 },
      { id: 52, tick: 1050 },
      { id: 73, tick: 1261 },
    ]);
    expect(boosted.record.maxBoost).toBe(BOOST_GAIN_PER_GOLDFISH);
    for (const g of consumed) {
      const snap = must(boosted.snapshots.get(g.tick));
      const fish = snap.world.creatures.find((c) => c.id === g.id);
      expect(fish).toMatchObject({ kind: "goldfish", consumed: true });
      const prev = must(boosted.snapshots.get(g.tick - 1));
      expect(prev.world.creatures.find((c) => c.id === g.id)?.consumed).toBeUndefined();
    }
  });

  it("a goldfish raises the boost by 0.8 (capped at 1), which then decays at 0.6 / s", () => {
    for (const g of consumed) {
      const prev = must(boosted.snapshots.get(g.tick - 1)).world.boost;
      const at = must(boosted.snapshots.get(g.tick)).world.boost;
      const decayed = Math.max(0, prev - BOOST_DECAY_PER_SECOND / 60);
      expect(at).toBeCloseTo(Math.min(1, decayed + BOOST_GAIN_PER_GOLDFISH), 12);
      if (g.tick + 1 < P.milestones.terminal) {
        const next = must(boosted.snapshots.get(g.tick + 1)).world.boost;
        expect(next).toBeCloseTo(at - BOOST_DECAY_PER_SECOND / 60, 12);
      }
    }
  });

  it("an active boost adds 0.4 × boost to the multiplier and speeds the descent", () => {
    for (const g of consumed.filter((x) => x.tick + 1 < 1126)) {
      const t = g.tick + 1;
      const b = must(boosted.snapshots.get(t)).world;
      const u = must(base.snapshots.get(t)).world;
      expect(u.boost).toBe(0);
      expect(b.multiplier - u.multiplier).toBeCloseTo(b.boost * BOOST_MULTIPLIER_BONUS, 9);
      expect(b.worldY).toBeGreaterThan(u.worldY);
    }
  });

  it("PINNED EXISTING BEHAVIOR: the third goldfish's bump reaches the crash point on the next tick", () => {
    expect(P.milestones.terminal).toBe(1262);
    expect(consumed[2].tick + 1).toBe(P.milestones.terminal);
    expect(boosted.events.find((e) => e.name === "crashed")?.payload).toEqual({
      roundId: 1,
      multiplier: P.crashAt,
    });
  });
});

describe("7. Dual Bet", () => {
  it("crash round (j = 50): slot 0 cashes out at 1.5×, slot 1 (25) rides to the crash", () => {
    const { record, events } = run("dual-bet-crash");
    expect(log(events).slice(0, 5)).toEqual([
      [1, "betPlaced", { roundId: 1, slot: 0, amount: 10 }],
      [1, "betPlaced", { roundId: 1, slot: 1, amount: 25 }],
      [300, "stateChanged", { roundId: 1, from: "betting", to: "diving" }],
      [300, "diveStarted", { roundId: 1 }],
      [588, "cashedOut", { roundId: 1, slot: 0, multiplier: 1.5016782760081568 }],
    ]);
    expect(record.participants).toEqual([
      { betAmount: 10, cashedOut: true, cashedOutAt: 1.5016782760081568, bonusEligible: false },
      { betAmount: 25, cashedOut: false, cashedOutAt: null, bonusEligible: false },
    ]);
    // A cashout does not change the round: same crash tick and multiplier as the single bet.
    const single = run("manual-cashout").record;
    expect(record.milestones.terminal).toBe(single.milestones.terminal);
    expect(record.crashAt).toBe(single.crashAt);
    expect(record.traceSha256).toBe(single.traceSha256);
  });

  it("sea-floor round (j = 1): slot 0 cashes out at 2×, slot 1 takes the jackpot and the pick", () => {
    const { record, events } = run("dual-bet-seafloor");
    expect(record.jackpot).toBe(97.5);
    expect(record.chests).toEqual([3.86, 5.28, 9.88]);
    expect(record.cashOuts).toEqual([{ slot: 0, tick: 791, multiplier: 2.0020400119186563 }]);
    expect(record.participants).toEqual([
      { betAmount: 10, cashedOut: true, cashedOutAt: 2.0020400119186563, bonusEligible: false },
      { betAmount: 25, cashedOut: true, cashedOutAt: 97.5, bonusEligible: true },
    ]);
    const picks = events.filter((e) => e.name === "chestPicked");
    expect(picks).toHaveLength(1); // one pick per round, for every eligible slot
    expect(picks[0].payload).toEqual({
      roundId: 1,
      chestId: 2,
      chestMultiplier: 9.88,
      finalMultiplier: 963.3,
    });
    expect(record.goldfishConsumed).toEqual([
      { id: 60, tick: 1186 },
      { id: 85, tick: 1426 },
    ]);
  });

  it("crash round (j = 50): slot 1 cashes out alone; slot 0 rides to the crash", () => {
    const { record, events } = run("dual-bet-slot1-cashout");
    expect(events.filter((e) => e.name === "cashedOut")).toEqual([
      {
        tick: 791,
        name: "cashedOut",
        payload: { roundId: 1, slot: 1, multiplier: 2.0020400119186563 },
      },
    ]);
    expect(record.participants).toEqual([
      { betAmount: 10, cashedOut: false, cashedOutAt: null, bonusEligible: false },
      { betAmount: 25, cashedOut: true, cashedOutAt: 2.0020400119186563, bonusEligible: false },
    ]);
    // Per-slot independence: slot 1's cashout is the same tick and multiplier as a slot-0 one.
    const slot0 = run("manual-cashout").record.cashOuts[0];
    expect({ tick: slot0.tick, multiplier: slot0.multiplier }).toEqual({
      tick: record.cashOuts[0].tick,
      multiplier: record.cashOuts[0].multiplier,
    });
  });
});

describe("8. manual cashout (j = 50, cash out at 2×)", () => {
  it("cashes out at the multiplier of the tick before, below the crash point; the round continues", () => {
    const { record, events, snapshots } = run("manual-cashout", { snapshotTicks: [789, 790] });
    expect(must(snapshots.get(789)).world.multiplier).toBeLessThan(2);
    const seen = must(snapshots.get(790)).world.multiplier;
    expect(seen).toBeGreaterThanOrEqual(2);
    const cashed = events.find((e) => e.name === "cashedOut");
    expect(cashed).toEqual({
      tick: 791,
      name: "cashedOut",
      payload: { roundId: 1, slot: 0, multiplier: seen },
    });
    expect(seen).toBe(2.0020400119186563);
    expect(seen).toBeLessThan(record.crashAt);
    expect(record.participants[0]).toEqual({
      betAmount: 10,
      cashedOut: true,
      cashedOutAt: seen,
      bonusEligible: false,
    });
    expect(events.map((e) => e.name)).toEqual([
      "betPlaced",
      "stateChanged",
      "diveStarted",
      "cashedOut",
      "stateChanged",
      "crashed",
      "roundEnded",
      "stateChanged",
      "bettingOpened",
    ]);
  });
});

describe("9. snapshot / restore", () => {
  const id = "seafloor-pick-1";
  const c = caseById(id);
  const P = pin(id);
  const allTicks = Array.from({ length: P.milestones.end }, (_, i) => i + 1);
  const original = run(id, { snapshotTicks: allTicks });
  const tail = (events: readonly GoldenEvent[], after: number) =>
    events.filter((e) => e.tick > after);

  /**
   * Restores the original's snapshot after tick `at` into a fresh engine over a fresh round of
   * the same seed. The seeded authority enforces decision order (crash → jackpot → chests), so
   * the fresh round first takes, itself, every decision the snapshot already holds — a replica
   * authority — and those must reproduce the snapshot's values.
   */
  const restoreCase = (at: number) => {
    const snap = must(original.snapshots.get(at));
    const round = freshRound(c.chainIndex);
    if (at >= P.milestones.diveStart) {
      expect(round.authority.sampleCrashPoint()).toBe(snap.round.crashAt);
    }
    if (at >= P.milestones.terminal) {
      expect(round.authority.sampleJackpot()).toBe(snap.round.jackpotMultiplier);
    }
    if (at >= must(P.milestones.reveal)) {
      const chests = round.authority.rollBonusChests();
      expect(chests).toEqual(snap.round.chests);
    }
    const replayed = round.secretDrawCounts();
    const cont = continueGoldenRound(round, snap, {
      pick: c.script.pick,
      revealTick: at >= must(P.milestones.reveal) ? P.milestones.reveal : null,
    });
    return { snap, round, cont, replayed };
  };

  it.each([
    ["betting window", 150],
    ["impact", P.milestones.terminal + 10],
    ["bonus, before the pick", must(P.milestones.reveal) + 10],
    ["bonus, after the pick", must(P.milestones.pick) + 10],
  ])(
    "restored in the %s into a fresh engine over a fresh round, the round replays exactly",
    (_, at) => {
      const { snap, round, cont } = restoreCase(at);
      expect(snap.tickCount).toBe(at);
      expect(log(cont.events)).toEqual(log(tail(original.events, at)));
      for (const [t, s] of cont.snapshots)
        expect(s, `tick ${t}`).toEqual(original.snapshots.get(t));
      expect(cont.snapshots.size).toBe(P.milestones.end - at);
      // In total the fresh round consumed exactly the original's outcome draws; the world stream
      // is consumed only when the restore precedes the dive (EngineSnapshot holds no position).
      const draws = round.secretDrawCounts();
      const world = at < P.milestones.diveStart ? P.drawCounts.world : 0;
      expect(draws).toEqual({ ...P.drawCounts, world });
    },
  );

  it("mid-dive restore keeps the snapshot's crash point: the engine never asks for it again", () => {
    const at = 900;
    const { snap, round, cont, replayed } = restoreCase(at);
    expect(snap.round.state).toBe("diving");
    expect(round.secretDrawCounts().crash).toBe(replayed.crash);
    const terminal = cont.events.find((e) => e.name === "shipImpact" || e.name === "crashed");
    expect(terminal).toBeDefined();
    // The restored engine continues from the snapshot's state (not from the round's start).
    const first = must(cont.snapshots.get(at + 1));
    expect(first.round.crashAt).toBe(snap.round.crashAt);
    expect(first.round.diveStartedAt).toBe(snap.round.diveStartedAt);
    expect(first.world.worldY).toBeGreaterThan(snap.world.worldY);
    expect(first.world.nextCreatureId).toBeGreaterThanOrEqual(snap.world.nextCreatureId);
  });

  it("a snapshot is plain JSON data: a JSON round trip restores the identical state", () => {
    const round = freshRound(c.chainIndex);
    onTestFinished(() => round.dispose());
    const engine = new GameEngine(round.deps);
    const snap = must(original.snapshots.get(must(P.milestones.reveal) + 5));
    const roundTrip = JSON.parse(JSON.stringify(snap)) as EngineSnapshot;
    expect(roundTrip).toEqual(snap);
    engine.restore(roundTrip);
    expect(engine.snapshot()).toEqual(snap);
    expect(engine.getPublicState()).toMatchObject({
      phase: "bonus",
      roundId: 1,
      multiplier: P.jackpot,
      chosenChestId: null,
    });
  });

  it("a snapshot of another schema version is refused and leaves the engine untouched", () => {
    const round = freshRound(c.chainIndex);
    onTestFinished(() => round.dispose());
    const engine = new GameEngine(round.deps);
    const errors: EngineEventMap["engineError"][] = [];
    engine.events.on("engineError", (e) => errors.push(e));
    const before = engine.snapshot();
    const otherVersion = SNAPSHOT_SCHEMA_VERSION + 1;
    const bad = {
      ...must(original.snapshots.get(P.milestones.terminal)),
      schemaVersion: otherVersion,
    };
    engine.restore(bad);
    engine.advance(1 / 60);
    expect(errors).toEqual([
      { roundId: 1, code: "snapshot-schema-mismatch", detail: { schemaVersion: otherVersion } },
    ]);
    expect(engine.snapshot().round.state).toBe("betting");
    expect(engine.snapshot().tickCount).toBe(before.tickCount + 1);
  });
});
