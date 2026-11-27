// TEST AND QA ONLY: the Classic golden-replay runner (E0 Classic preservation baseline).
// Not a production API. It changes no engine, seeded-round, fairness or rendering code.
//
// It plays ONE complete Classic round on a FRESH GameEngine from the public `@/engine` barrel,
// with a SeededRound's dependencies (fixed development seed), in fixed 60 Hz ticks
// (advance(1/60) consumes exactly one tick; checked on every call), from tick 0 of the betting
// window to the tick that opens the NEXT round's betting window (`bettingOpened`, round 2). It
// stops there: one more betting window would make the engine draw the next round's crash point,
// which the round's single crash stream does not allow.
//
// The script is a list of player commands submitted at fixed points. A command submitted
// "after tick t" is applied by the engine at tick t + 1 (D4: commands apply at the next tick
// boundary). The runner only observes the engine: every event (with the tick it was dispatched
// on), a per-tick trace, engine snapshots at milestones and on request, and the round's draw
// counts. It duplicates none of the engine's logic. Any error propagates; the round is disposed.
//
// The returned record is the full AUTHORITY view of a DEVELOPMENT round (public, non-secret
// chain), so it may be pinned in tests.

import {
  GameEngine,
  type BetSlot,
  type EngineCommand,
  type EngineEventMap,
  type EngineSnapshot,
  type EngineStateName,
} from "@/engine";
import { bytesToHex, sha256, type FairnessHashProvider } from "@/fairness";
import { SeededRound } from "../index";

/** One fixed simulation tick; the same double as the engine's internal TICK_SECONDS (1 / 60). */
export const GOLDEN_TICK = 1 / 60;
/** Safety bound only: a full Classic round ends within ≈ 2,600 ticks. */
const MAX_TICKS = 6_000;

/** Every event of the engine's §12 event map, in declaration order. */
export const GOLDEN_EVENT_NAMES = [
  "bettingOpened",
  "betPlaced",
  "commandRejected",
  "diveStarted",
  "cashedOut",
  "crashed",
  "shipImpact",
  "chestsRevealed",
  "chestPicked",
  "roundEnded",
  "stateChanged",
  "engineError",
] as const satisfies readonly (keyof EngineEventMap)[];

/** Events that mark a milestone tick (see GoldenMilestones). */
const MILESTONE_EVENTS: ReadonlySet<string> = new Set([
  "diveStarted",
  "crashed",
  "shipImpact",
  "chestsRevealed",
  "chestPicked",
  "bettingOpened",
]);

export interface GoldenScript {
  /** Bets submitted before the first tick (applied at tick 1, in the betting window). */
  readonly bets?: readonly { readonly slot: BetSlot; readonly amount: number }[];
  /**
   * Manual cashouts: submitted after the first diving tick whose public multiplier is at least
   * `atMultiplier` (so the engine cashes out at the next tick, at the multiplier it then reads).
   */
  readonly cashOuts?: readonly { readonly slot: BetSlot; readonly atMultiplier: number }[];
  /** A chest pick submitted `afterTicks` ticks after the `chestsRevealed` tick; omit = no pick. */
  readonly pick?: { readonly chestId: 0 | 1 | 2; readonly afterTicks: number };
  /** Extra commands submitted after a fixed tick (0 = before the first tick). */
  readonly commands?: readonly { readonly afterTick: number; readonly command: EngineCommand }[];
  /** Ticks after which a full engine snapshot is captured (in addition to the milestones). */
  readonly snapshotTicks?: readonly number[];
}

export interface GoldenEvent {
  readonly tick: number;
  readonly name: keyof EngineEventMap;
  readonly payload: unknown;
}

export interface GoldenMilestones {
  /** The tick whose entry action took the crash decision (betting → diving). */
  readonly diveStart: number;
  /** The tick that entered `crashed` (crash) or `impact` (sea floor). */
  readonly terminal: number;
  /** Sea floor only: the tick that entered `bonus` and revealed the chests. */
  readonly reveal: number | null;
  /** Sea floor only: the tick of `chestPicked` (manual or the engine's default chest). */
  readonly pick: number | null;
  /** The tick of `roundEnded` + `bettingOpened` (round 2). */
  readonly end: number;
}

/** The golden record of one round. Development chain only: public, non-secret. */
export interface GoldenRecord {
  readonly chainIndex: number;
  readonly outcome: "crash" | "floor";
  readonly crashAt: number;
  readonly jackpot: number | null;
  readonly chests: readonly [number, number, number] | null;
  readonly chosenChestId: 0 | 1 | 2 | null;
  readonly finalMultiplier: number | null;
  readonly milestones: GoldenMilestones;
  /** Participants as the round settled them (snapshot after the tick before `end`). */
  readonly participants: EngineSnapshot["round"]["participants"];
  readonly cashOuts: readonly {
    readonly slot: BetSlot;
    readonly tick: number;
    readonly multiplier: number;
  }[];
  readonly goldfishConsumed: readonly { readonly id: number; readonly tick: number }[];
  readonly maxBoost: number;
  readonly creaturesSpawned: number;
  readonly drawCounts: { crash: number; jackpot: number; chests: number; world: number };
  /** Event names in dispatch order (the full sequence, including stateChanged). */
  readonly eventSequence: readonly string[];
  /** SHA-256 of the canonical JSON of the complete event log (tick, name, payload). */
  readonly eventsSha256: string;
  /** SHA-256 of the per-tick trace [tick, state, multiplier, worldY, boost, creatures]. */
  readonly traceSha256: string;
  /** SHA-256 of the canonical JSON of each milestone snapshot (taken after that tick). */
  readonly snapshotSha256: Readonly<Record<keyof GoldenMilestones, string | null>>;
  /** SHA-256 of the canonical JSON of every field above, in this order. */
  readonly recordSha256: string;
}

export interface GoldenResult {
  readonly record: GoldenRecord;
  readonly events: readonly GoldenEvent[];
  /** Snapshot after each milestone tick (null where the milestone does not apply). */
  readonly milestoneSnapshots: Readonly<Record<keyof GoldenMilestones, EngineSnapshot | null>>;
  /** Snapshot after each requested `snapshotTicks` tick. */
  readonly snapshots: ReadonlyMap<number, EngineSnapshot>;
  /** Per-tick state names (index = tick − 1). */
  readonly states: readonly EngineStateName[];
}

/**
 * The golden development chain: `buildDevChain(provider, GOLDEN_CHAIN_LENGTH)` with the P8-3b
 * development phrases (test/dev-chain.ts). The length is part of the chain's identity (chain id
 * x_0), so it is fixed here. PUBLIC, NON-SECRET.
 */
export const GOLDEN_CHAIN_LENGTH = 64;

/** One golden case: a fixed development round and a fixed player script. */
export interface GoldenCase {
  readonly id: string;
  readonly chainIndex: number;
  readonly script: GoldenScript;
}

/**
 * The golden cases (E0). Each round was selected from the golden chain for its scenario by a
 * scan of rounds 1 … 64 at HEAD 5c972d4 (qa/e0-classic-visual/harness/explore.mjs):
 *   j = 43 ordinary crash at 3.2188× (no goldfish) · j = 7 instant crash (1.00×) ·
 *   j = 36 sea floor without goldfish (jackpot 144.28×, chests 1.72× / 46.89× / 3.45×) ·
 *   j = 6 crash at 3.9557× after three goldfish · j = 50 crash at 3.3505× (no goldfish) ·
 *   j = 1 sea floor after two goldfish (jackpot 97.5×).
 */
export const GOLDEN_CASES: readonly GoldenCase[] = [
  { id: "ordinary-crash", chainIndex: 43, script: { bets: [{ slot: 0, amount: 10 }] } },
  { id: "instant-crash", chainIndex: 7, script: { bets: [{ slot: 0, amount: 10 }] } },
  {
    id: "instant-crash-cashout-attempt",
    chainIndex: 7,
    script: { bets: [{ slot: 0, amount: 10 }], cashOuts: [{ slot: 0, atMultiplier: 1 }] },
  },
  {
    id: "seafloor-pick-0",
    chainIndex: 36,
    script: { bets: [{ slot: 0, amount: 10 }], pick: { chestId: 0, afterTicks: 30 } },
  },
  {
    id: "seafloor-pick-1",
    chainIndex: 36,
    script: { bets: [{ slot: 0, amount: 10 }], pick: { chestId: 1, afterTicks: 30 } },
  },
  {
    id: "seafloor-pick-2",
    chainIndex: 36,
    script: { bets: [{ slot: 0, amount: 10 }], pick: { chestId: 2, afterTicks: 30 } },
  },
  { id: "seafloor-default-chest", chainIndex: 36, script: { bets: [{ slot: 0, amount: 10 }] } },
  { id: "seafloor-spectator", chainIndex: 36, script: {} },
  { id: "goldfish-boost", chainIndex: 6, script: { bets: [{ slot: 0, amount: 10 }] } },
  {
    id: "manual-cashout",
    chainIndex: 50,
    script: { bets: [{ slot: 0, amount: 10 }], cashOuts: [{ slot: 0, atMultiplier: 2 }] },
  },
  {
    id: "dual-bet-crash",
    chainIndex: 50,
    script: {
      bets: [
        { slot: 0, amount: 10 },
        { slot: 1, amount: 25 },
      ],
      cashOuts: [{ slot: 0, atMultiplier: 1.5 }],
    },
  },
  {
    id: "dual-bet-slot1-cashout",
    chainIndex: 50,
    script: {
      bets: [
        { slot: 0, amount: 10 },
        { slot: 1, amount: 25 },
      ],
      cashOuts: [{ slot: 1, atMultiplier: 2 }],
    },
  },
  {
    id: "dual-bet-seafloor",
    chainIndex: 1,
    script: {
      bets: [
        { slot: 0, amount: 10 },
        { slot: 1, amount: 25 },
      ],
      cashOuts: [{ slot: 0, atMultiplier: 2 }],
      pick: { chestId: 2, afterTicks: 45 },
    },
  },
];

const utf8 = (s: string) => new TextEncoder().encode(s);
export const goldenHash = (provider: FairnessHashProvider, value: unknown): string =>
  bytesToHex(sha256(provider, utf8(JSON.stringify(value))));
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** Plays one golden round with a fresh `round` and disposes it (success or failure). */
export function runGoldenRound(
  provider: FairnessHashProvider,
  round: SeededRound,
  script: GoldenScript = {},
): GoldenResult {
  try {
    return play(provider, round, script);
  } finally {
    round.dispose();
  }
}

export interface GoldenContinuation {
  /** Events dispatched after the restore, with their ticks. */
  readonly events: readonly GoldenEvent[];
  /** Snapshot after every tick played after the restore, keyed by tick. */
  readonly snapshots: ReadonlyMap<number, EngineSnapshot>;
}

/**
 * Restores `snapshot` into a FRESH GameEngine over a fresh `round` and plays it, with the same
 * pick rule as `runGoldenRound` (`revealTick` = the original round's reveal tick, when the
 * snapshot precedes it), until the tick that dispatches `bettingOpened`. Disposes the round.
 */
export function continueGoldenRound(
  round: SeededRound,
  snapshot: EngineSnapshot,
  options: { readonly pick?: GoldenScript["pick"]; readonly revealTick?: number | null } = {},
): GoldenContinuation {
  try {
    const engine = new GameEngine(round.deps);
    const events: GoldenEvent[] = [];
    for (const name of GOLDEN_EVENT_NAMES) {
      engine.events.on(name, (payload: unknown) =>
        events.push({ tick: engine.tickCount, name, payload: copy(payload) }),
      );
    }
    engine.restore(copy(snapshot));
    const snapshots = new Map<number, EngineSnapshot>();
    for (;;) {
      const before = engine.tickCount;
      engine.advance(GOLDEN_TICK);
      const tick = engine.tickCount;
      if (tick !== before + 1) throw new Error(`golden runner: advance consumed ${tick - before}`);
      snapshots.set(tick, engine.snapshot());
      if (events.some((e) => e.name === "bettingOpened")) break;
      if (tick - snapshot.tickCount >= MAX_TICKS) throw new Error("golden runner: no round end");
      const reveal =
        events.find((e) => e.name === "chestsRevealed")?.tick ?? options.revealTick ?? null;
      if (options.pick && reveal !== null && tick === reveal + options.pick.afterTicks) {
        engine.submit({ type: "pickChest", chestId: options.pick.chestId });
      }
    }
    return { events, snapshots };
  } finally {
    round.dispose();
  }
}

function play(
  provider: FairnessHashProvider,
  round: SeededRound,
  script: GoldenScript,
): GoldenResult {
  const engine = new GameEngine(round.deps);
  const events: GoldenEvent[] = [];
  for (const name of GOLDEN_EVENT_NAMES) {
    engine.events.on(name, (payload: unknown) =>
      events.push({ tick: engine.tickCount, name, payload: copy(payload) }),
    );
  }

  const at = (name: keyof EngineEventMap) => events.find((e) => e.name === name)?.tick ?? null;
  const commandsAfter = (t: number) =>
    (script.commands ?? []).filter((c) => c.afterTick === t).map((c) => c.command);
  const pendingCashOuts = [...(script.cashOuts ?? [])];
  const snapshotTicks = new Set(script.snapshotTicks ?? []);
  const snapshots = new Map<number, EngineSnapshot>();
  const states: EngineStateName[] = [];
  const trace: [number, EngineStateName, number, number, number, number][] = [];
  const consumed = new Map<number, number>();
  let maxBoost = 0;
  let previous: EngineSnapshot = engine.snapshot();
  let preEnd: EngineSnapshot | null = null;
  const milestoneTicks = new Map<number, EngineSnapshot>();

  for (const bet of script.bets ?? []) engine.submit({ type: "placeBet", ...bet });
  for (const command of commandsAfter(0)) engine.submit(command);

  for (;;) {
    const before = engine.tickCount;
    engine.advance(GOLDEN_TICK);
    const tick = engine.tickCount;
    if (tick !== before + 1)
      throw new Error(`golden runner: advance consumed ${tick - before} ticks`);

    const pub = engine.getPublicState();
    const render = engine.getRenderState();
    states.push(engine.state);
    trace.push([
      tick,
      engine.state,
      pub.multiplier,
      render.worldY,
      pub.boost,
      render.creatures.length,
    ]);
    maxBoost = Math.max(maxBoost, pub.boost);
    for (const c of render.creatures) {
      const cr = c as { id?: number; consumed?: boolean };
      if (cr.consumed && typeof cr.id === "number" && !consumed.has(cr.id))
        consumed.set(cr.id, tick);
    }
    const snap = engine.snapshot();
    if (events.some((e) => e.tick === tick && MILESTONE_EVENTS.has(e.name))) {
      milestoneTicks.set(tick, snap);
    }
    if (snapshotTicks.has(tick)) snapshots.set(tick, snap);

    const ended = events.some((e) => e.name === "bettingOpened");
    if (ended) {
      preEnd = previous;
      break;
    }
    previous = snap;
    if (tick >= MAX_TICKS) throw new Error("golden runner: the round did not end");

    // Player commands for the next tick.
    if (engine.state === "diving") {
      for (let i = pendingCashOuts.length - 1; i >= 0; i--) {
        if (pub.multiplier >= pendingCashOuts[i].atMultiplier) {
          engine.submit({ type: "cashOut", slot: pendingCashOuts[i].slot });
          pendingCashOuts.splice(i, 1);
        }
      }
    }
    const reveal = at("chestsRevealed");
    if (script.pick && reveal !== null && tick === reveal + script.pick.afterTicks) {
      engine.submit({ type: "pickChest", chestId: script.pick.chestId });
    }
    for (const command of commandsAfter(tick)) engine.submit(command);
  }

  const counts = round.secretDrawCounts();
  const diveStart = at("diveStarted");
  const end = at("bettingOpened");
  const crashedTick = at("crashed");
  const impactTick = at("shipImpact");
  const terminal = crashedTick ?? impactTick;
  if (diveStart === null || end === null || terminal === null || preEnd === null) {
    throw new Error("golden runner: a milestone is missing");
  }
  const milestones: GoldenMilestones = {
    diveStart,
    terminal,
    reveal: at("chestsRevealed"),
    pick: at("chestPicked"),
    end,
  };
  const milestoneSnapshots = {} as Record<keyof GoldenMilestones, EngineSnapshot | null>;
  const snapshotSha256 = {} as Record<keyof GoldenMilestones, string | null>;
  for (const key of Object.keys(milestones) as (keyof GoldenMilestones)[]) {
    const t = milestones[key];
    const s = t === null ? null : (milestoneTicks.get(t) ?? null);
    milestoneSnapshots[key] = s;
    snapshotSha256[key] = s === null ? null : goldenHash(provider, s);
  }

  const revealed = events.find((e) => e.name === "chestsRevealed")?.payload as
    EngineEventMap["chestsRevealed"] | undefined;
  const picked = events.find((e) => e.name === "chestPicked")?.payload as
    EngineEventMap["chestPicked"] | undefined;
  const impact = events.find((e) => e.name === "shipImpact")?.payload as
    EngineEventMap["shipImpact"] | undefined;
  const finalSnap = milestoneSnapshots.end as EngineSnapshot;

  const body = {
    chainIndex: round.chainIndex,
    outcome: crashedTick !== null ? ("crash" as const) : ("floor" as const),
    crashAt: preEnd.round.crashAt,
    jackpot: impact?.jackpotMultiplier ?? null,
    chests: revealed
      ? ([
          revealed.chests[0].multiplier,
          revealed.chests[1].multiplier,
          revealed.chests[2].multiplier,
        ] as const)
      : null,
    chosenChestId: picked?.chestId ?? null,
    finalMultiplier: picked?.finalMultiplier ?? null,
    milestones,
    participants: preEnd.round.participants,
    cashOuts: events
      .filter((e) => e.name === "cashedOut")
      .map((e) => {
        const p = e.payload as EngineEventMap["cashedOut"];
        return { slot: p.slot, tick: e.tick, multiplier: p.multiplier };
      }),
    goldfishConsumed: [...consumed.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([id, tick]) => ({ id, tick })),
    maxBoost,
    creaturesSpawned: finalSnap.world.nextCreatureId - 1,
    drawCounts: {
      crash: counts.crash,
      jackpot: counts.jackpot,
      chests: counts.chests,
      world: counts.world,
    },
    eventSequence: events.map((e) => e.name),
    eventsSha256: goldenHash(provider, events),
    traceSha256: goldenHash(provider, trace),
    snapshotSha256,
  };
  const record: GoldenRecord = { ...body, recordSha256: goldenHash(provider, body) };
  return { record, events, milestoneSnapshots, snapshots, states };
}
