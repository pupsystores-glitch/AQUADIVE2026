// TEST ONLY (OD-18.7): plays one Classic round on a fresh, unmodified GameEngine exactly as the
// server's round runner does (advance(1/60), one tick per call, no participant) and turns the
// PUBLIC facts of that round into the spectate.update v0 frames the server would send, one frame
// per tick. The engine's own per-tick values are kept as the oracle the replica is compared with.

import {
  GameEngine,
  type BonusChest,
  type EngineEventMap,
  type Rng,
  type RoundAuthority,
} from "@/engine";

export const ROUND_ID_1 = "a1".repeat(32);
export const ROUND_ID_2 = "b2".repeat(32);

/** A small deterministic world stream (mulberry32). */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  return {
    next() {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
  };
}

export interface TickRecord {
  readonly tick: number;
  readonly state: GameEngine["state"];
  readonly multiplier: number;
  readonly worldY: number;
  readonly boost: number;
}

export interface EngineRound {
  readonly outcome: "crash" | "floor";
  readonly exit: number;
  readonly crashAt: number;
  readonly jackpot: number | null;
  readonly chests: readonly [number, number, number];
  readonly boosts: readonly number[];
  readonly ticks: readonly TickRecord[];
  readonly events: readonly { tick: number; name: keyof EngineEventMap; payload: unknown }[];
}

const CHESTS: [BonusChest, BonusChest, BonusChest] = [
  { id: 0, multiplier: 1.5, opened: false },
  { id: 1, multiplier: 4.25, opened: false },
  { id: 2, multiplier: 12, opened: false },
];

/** Plays round 1 to its exit (+ `extra` ticks) and records everything per tick. */
export function playEngineRound(crashAt: number, worldSeed: number, extra = 160): EngineRound {
  const authority: RoundAuthority = {
    sampleCrashPoint: () => crashAt,
    sampleJackpot: () => 25.5,
    rollBonusChests: () => CHESTS.map((c) => ({ ...c })) as typeof CHESTS,
  };
  const engine = new GameEngine({ authority, worldRng: seededRng(worldSeed) });
  const names: (keyof EngineEventMap)[] = [
    "bettingOpened",
    "diveStarted",
    "crashed",
    "shipImpact",
    "chestsRevealed",
    "roundEnded",
    "stateChanged",
  ];
  let tick = 0;
  const events: EngineRound["events"][number][] = [];
  for (const name of names)
    engine.events.on(name, (payload) => events.push({ tick, name, payload }));
  const ticks: TickRecord[] = [];
  const consumed = new Set<number>();
  const boosts: number[] = [];
  let exit = -1;
  let outcome: "crash" | "floor" = "crash";
  for (let guard = 0; guard < 5000; guard++) {
    tick += 1;
    engine.advance(1 / 60);
    if (engine.tickCount !== tick) throw new Error("tick mismatch");
    const rs = engine.getRenderState();
    const ps = engine.getPublicState();
    for (const c of engine.snapshot().world.creatures) {
      if (c.consumed && !consumed.has(c.id)) {
        consumed.add(c.id);
        boosts.push(tick);
      }
    }
    ticks.push({
      tick,
      state: engine.state,
      multiplier: ps.multiplier,
      worldY: rs.worldY,
      boost: rs.boost,
    });
    if (exit < 0 && (engine.state === "crashed" || engine.state === "impact")) {
      exit = tick;
      outcome = engine.state === "crashed" ? "crash" : "floor";
    }
    if (exit > 0 && tick >= exit + extra) break;
  }
  if (exit < 0) throw new Error("round did not exit");
  return {
    outcome,
    exit,
    crashAt,
    jackpot: outcome === "floor" ? 25.5 : null,
    chests: [1.5, 4.25, 12],
    boosts,
    ticks,
    events,
  };
}

const BETTING = 300;
const CRASH_BANNER = 144;
const IMPACT_TO_BONUS = 84;
const PICK = 360;
const RESULT = 132;

/** The round's end tick by the server timeline (scheduler/timeline.ts). */
export function endTick(r: EngineRound): number {
  return r.outcome === "crash" ? r.exit + CRASH_BANNER : r.exit + IMPACT_TO_BONUS + PICK + RESULT;
}

/** The server's public round view of round 1 at tick `t` (round-relative = global here). */
function roundView(r: EngineRound, t: number) {
  const sample = r.ticks[t - 1];
  const base = {
    number: 1,
    roundId: ROUND_ID_1,
    chainIndex: 0,
    openedAtTick: 0,
    bettingClosesAtTick: BETTING,
    boosts: r.boosts.filter((b) => b <= t).length,
    reveal: null,
  };
  const none = { crashAt: null, jackpot: null, chests: null };
  if (t < BETTING) {
    return {
      ...base,
      ...none,
      phase: "betting",
      phaseStartTick: 0,
      phaseEndsAtTick: BETTING,
      multiplier: null,
    };
  }
  if (t < r.exit) {
    return {
      ...base,
      ...none,
      phase: "diving",
      phaseStartTick: BETTING,
      phaseEndsAtTick: null,
      multiplier: sample!.multiplier,
    };
  }
  if (r.outcome === "crash") {
    return {
      ...base,
      ...none,
      phase: "crashed",
      phaseStartTick: r.exit,
      phaseEndsAtTick: endTick(r),
      multiplier: r.crashAt,
      crashAt: r.crashAt,
    };
  }
  const j = { ...base, ...none, multiplier: r.jackpot, jackpot: r.jackpot };
  const bonusAt = r.exit + IMPACT_TO_BONUS;
  if (t < bonusAt)
    return { ...j, phase: "impact", phaseStartTick: r.exit, phaseEndsAtTick: bonusAt };
  if (t < bonusAt + PICK)
    return { ...j, phase: "bonus", phaseStartTick: bonusAt, phaseEndsAtTick: bonusAt + PICK };
  return {
    ...j,
    phase: "chests",
    phaseStartTick: bonusAt + PICK,
    phaseEndsAtTick: endTick(r),
    chests: r.chests,
  };
}

/** The public events of tick `t` (round 1, then round 2's opening at round 1's end). */
function eventsAt(r: EngineRound, t: number): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const end = endTick(r);
  if (t === 0)
    out.push({
      tick: t,
      type: "round.betting",
      round: 1,
      roundId: ROUND_ID_1,
      closesAtTick: BETTING,
    });
  if (t === BETTING) out.push({ tick: t, type: "round.dive", round: 1 });
  for (const b of r.boosts) if (b === t) out.push({ tick: t, type: "round.boost", round: 1 });
  if (t === r.exit) {
    out.push(
      r.outcome === "crash"
        ? { tick: t, type: "round.crashed", round: 1, crashAt: r.crashAt, endsAtTick: end }
        : {
            tick: t,
            type: "round.impact",
            round: 1,
            jackpot: r.jackpot,
            bonusAtTick: t + IMPACT_TO_BONUS,
          },
    );
  }
  if (r.outcome === "floor" && t === r.exit + IMPACT_TO_BONUS) {
    out.push({ tick: t, type: "round.bonus", round: 1, closesAtTick: t + PICK });
  }
  if (r.outcome === "floor" && t === r.exit + IMPACT_TO_BONUS + PICK) {
    out.push({ tick: t, type: "round.chests", round: 1, chests: r.chests, endsAtTick: end });
  }
  if (t === end) {
    out.push({ tick: t, type: "round.ended", round: 1, outcome: r.outcome, reveal: "deferred" });
    out.push({
      tick: t,
      type: "round.betting",
      round: 2,
      roundId: ROUND_ID_2,
      closesAtTick: t + BETTING,
    });
  }
  return out;
}

/** One frame text per tick 0..last, exactly as the server encodes them. */
export function frameTexts(r: EngineRound, last: number): { tick: number; text: string }[] {
  const out: { tick: number; text: string }[] = [];
  let seq = 0;
  const end = endTick(r);
  for (let t = 0; t <= last; t++) {
    const events = eventsAt(r, t).map((e) => {
      const { tick, type, round, ...rest } = e;
      return { seq: ++seq, tick, type, round, ...rest };
    });
    const round =
      t < end
        ? roundView(r, t)
        : {
            number: 2,
            roundId: ROUND_ID_2,
            chainIndex: 1,
            openedAtTick: end,
            bettingClosesAtTick: end + BETTING,
            phase: "betting",
            phaseStartTick: end,
            phaseEndsAtTick: end + BETTING,
            multiplier: null,
            crashAt: null,
            jackpot: null,
            chests: null,
            boosts: 0,
            reveal: null,
          };
    const state = {
      state: "running",
      tick: t,
      lastSeq: seq,
      lastRound: t < end ? 1 : 2,
      round,
      halting: null,
      halted: null,
    };
    out.push({
      tick: t,
      text: JSON.stringify({ t: "spectate.update", v: 0, join: false, events, state }),
    });
  }
  return out;
}
