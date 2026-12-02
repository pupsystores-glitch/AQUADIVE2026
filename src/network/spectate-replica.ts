// Spectator round replica (OD-18.7, E-X8 option "client-side replica"). PLAY MONEY ONLY; LOOPBACK
// DEVELOPMENT ONLY.
//
// Rebuilds, for any authoritative server tick, the exact projections the Classic engine would
// show (RenderState, RenderTime, EnginePublicState and the engine's event sequence), from PUBLIC
// facts only: the round's opening and dive ticks, each goldfish boost at its own tick, the crash
// point / jackpot at the exit tick, the bonus and chest facts. It decides nothing: no crash point,
// outcome, seed or timing is chosen here; every transition happens at a tick the server
// disclosed, and nothing is shown for a tick the server has not reached yet.
//
// The protected engine is NOT modified and NOT run: the replica re-applies the engine's own pure
// domain functions (`multiplierAt`, `descentSpeed`, read-only imports) and tuning constants (the
// public barrel) in the engine's diving pipeline order (simulation.ts tick(): boost decay →
// multiplier → crash check → descent → collision → floor check). A test runs the real GameEngine
// next to the replica and requires identical multiplier, boost and depth on every tick.
//
// What the replica deliberately does NOT have (owner decision OD-5, world disclosure): creatures.
// The server keeps no world stream public, so no sea life is drawn in spectator mode and a boost
// appears without its goldfish. The anchor depth is derived (not disclosed): it is a function of
// public facts up to the current tick only, so it reveals nothing about a later tick.
//
// Mid-dive join: boosts before the join are not known (only their count). The replica then
// rebuilds the boost level from each server multiplier sample ((sample − curve) / bonus factor)
// and marks the round `exact: false`; the depth may lag, and is clamped below the sea floor until
// the server discloses the impact.

import {
  BETTING_WINDOW_SECONDS,
  BONUS_PICK_WINDOW_MS,
  BOOST_DECAY_PER_SECOND,
  BOOST_GAIN_PER_GOLDFISH,
  BOOST_MULTIPLIER_BONUS,
  BOOST_SPEED_FACTOR,
  CHEST_RESULT_TO_IDLE_MS,
  CRASH_BANNER_MS,
  EventBus,
  MAX_TICK_SECONDS,
  SHIP_IMPACT_TO_CHESTS_MS,
  type BonusChest,
  type EngineEventMap,
  type EnginePublicState,
  type EngineStateName,
} from "@/engine";
// Read-only reuse of the engine's pure curve and kinematics (no engine file is changed). Outside
// the engine barrel by necessity: the barrel does not export them (docs/06 §4); see the OD-18.7
// report for the alternative (two barrel exports = an engine change that needs authorization).
import { descentSpeed } from "@/engine/domain/descent";
import { multiplierAt } from "@/engine/domain/multiplier";
import type { RenderState, RenderTime } from "@/rendering/render-state";
import { CHAIN_MAX_DEPTH } from "@/shared/world";
import type { SpectateFrame, WireEvent, WireRound } from "./spectate-wire";

/** The engine's fixed tick (the same double as src/engine/clock.ts TICK_SECONDS). */
export const TICK = 1 / 60;
/** The engine's whole-tick quantization (state-machine.ts `ticksFor`). */
const ticksFor = (ms: number): number => Math.round(ms / 1000 / TICK);
export const BETTING_TICKS = ticksFor(BETTING_WINDOW_SECONDS * 1000);
export const IMPACT_TO_BONUS_TICKS = ticksFor(SHIP_IMPACT_TO_CHESTS_MS);
export const CRASH_BANNER_TICKS = ticksFor(CRASH_BANNER_MS);
export const BONUS_PICK_TICKS = ticksFor(BONUS_PICK_WINDOW_MS);
export const CHEST_RESULT_TICKS = ticksFor(CHEST_RESULT_TO_IDLE_MS);

/** Presentation delay behind the estimated server tick (one 10 Hz frame + jitter margin). */
export const PLAYOUT_DELAY_TICKS = 9;
/** A fact older than this when it is rendered (a catch-up after a hidden tab) emits no event. */
export const STALE_EVENT_TICKS = 30;
/** Clock samples kept for the min-latency filter (5 s at 10 Hz). */
const CLOCK_WINDOW = 50;
/** Relative tolerance of a server multiplier sample against the replica (platform Math.exp). */
export const SAMPLE_TOLERANCE = 1e-9;

type Exit =
  | { readonly kind: "crash"; readonly tick: number; readonly crashAt: number }
  | { readonly kind: "floor"; readonly tick: number; readonly jackpot: number };

/** One server round's public timeline (global ticks). */
interface Timeline {
  readonly number: number;
  roundId: string;
  chainIndex: number | null;
  readonly openedAt: number;
  readonly diveAt: number;
  /** Global ticks of the boosts known (events); `exact` iff every boost of the dive is here. */
  readonly boostTicks: Set<number>;
  exact: boolean;
  exit: Exit | null;
  bonusAt: number | null;
  chestsAt: number | null;
  chests: readonly [number, number, number] | null;
  endAt: number | null;
  outcome: "crash" | "floor" | null;
  /** Server multiplier samples while diving (global tick → value). */
  readonly samples: Map<number, number>;
}

/** The diving integrator of the round being rendered (engine DiveSimulation state). */
interface Dive {
  readonly round: number;
  tick: number;
  worldY: number;
  boost: number;
  multiplier: number;
}

export interface ReplicaDiagnostics {
  readonly roundNumber: number | null;
  readonly roundId: string | null;
  readonly chainIndex: number | null;
  readonly exact: boolean;
  readonly renderedTick: number | null;
  readonly serverTick: number | null;
  readonly samplesChecked: number;
  readonly maxSampleError: number;
  readonly divergences: number;
  readonly scheduler: string | null;
  /** Full resets (another server run seen on a reconnect). */
  readonly resets: number;
}

export class SpectatorReplica {
  readonly events = new EventBus<EngineEventMap>();

  #timelines = new Map<number, Timeline>();
  #latestTick: number | null = null;
  #schedulerState: string | null = null;
  /** Clock: (server tick − wall ms × 0.06) per frame; the max is the min-latency estimate. */
  #offsets: number[] = [];
  #rendered: number | null = null;
  #current: Timeline | null = null;
  #dive: Dive | null = null;
  /** Last depth/multiplier/boost shown — kept across the betting window, as the engine does. */
  #worldY = 0;
  #boost = 0;
  #multiplier = 1;
  #lastFrameDt = 0;
  #samplesChecked = 0;
  #maxSampleError = 0;
  #divergences = 0;
  #resets = 0;

  /** Applies one decoded frame. `resync` = the first frame of a connection. */
  ingest(frame: SpectateFrame, receivedAtMs: number, resync: boolean): void {
    const s = frame.state;
    if (resync) {
      this.#offsets = [];
      // A new connection whose server is behind what was shown: another server run (restart).
      // Its ticks and round numbers mean something else; forget everything and start over.
      if (this.#latestTick !== null && s.tick < this.#latestTick) this.#reset();
    }
    this.#schedulerState = s.state;
    for (const e of frame.events) this.#applyEvent(e);
    if (s.round !== null) this.#applyRound(s.round, s.tick, resync);
    if (s.tick >= 0) {
      if (this.#latestTick === null || s.tick > this.#latestTick) this.#latestTick = s.tick;
      this.#offsets.push(s.tick - receivedAtMs * 0.06);
      if (this.#offsets.length > CLOCK_WINDOW) this.#offsets.shift();
    }
  }

  /** The estimated server tick at wall time `nowMs` (null before the first frame). */
  serverTickAt(nowMs: number): number | null {
    if (this.#offsets.length === 0) return null;
    return nowMs * 0.06 + Math.max(...this.#offsets);
  }

  /**
   * Moves the presentation to the estimated server tick minus the playout delay, never past the
   * last tick the server has disclosed and never backwards. Emits the engine events of every tick
   * crossed (stale ones excepted) and dispatches them, like one engine advance().
   */
  advance(wallDtSeconds: number, nowMs: number): void {
    this.#lastFrameDt = Math.min(MAX_TICK_SECONDS, Math.max(0, wallDtSeconds));
    const estimate = this.serverTickAt(nowMs);
    if (estimate === null || this.#latestTick === null) return;
    const target = Math.min(Math.floor(estimate) - PLAYOUT_DELAY_TICKS, this.#latestTick);
    if (this.#rendered === null) {
      this.#rendered = target;
      this.#current = this.#timelineAt(target);
      this.#seek(target);
      return;
    }
    while (this.#rendered < target) {
      this.#rendered += 1;
      this.#step(this.#rendered, this.#rendered >= target - STALE_EVENT_TICKS);
    }
    this.events.dispatchQueued();
    this.#prune();
  }

  /** The renderer input of the rendered tick (engine getRenderState). */
  getRenderState(): RenderState {
    const p = this.#phaseAt(this.#rendered);
    const t = this.#current;
    const impact =
      t !== null &&
      t.exit?.kind === "floor" &&
      this.#rendered !== null &&
      this.#rendered >= t.exit.tick
        ? { elapsed: (this.#rendered - t.exit.tick) * TICK }
        : null;
    return {
      phase: PHASE[p],
      worldY: this.#worldY,
      depthRatio: Math.min(1, this.#worldY / CHAIN_MAX_DEPTH),
      boost: this.#boost,
      creatures: NO_CREATURES,
      crashed: p === "crashed",
      shipImpact: impact,
    };
  }

  /** The renderer clock (engine getRenderTime: simulation time = ticks × TICK). */
  getRenderTime(): RenderTime {
    return { animTime: (this.#rendered ?? 0) * TICK, frameDt: this.#lastFrameDt };
  }

  /** The HUD state of the rendered tick (engine getPublicState, spectator: no participant). */
  getPublicState(): EnginePublicState {
    const t = this.#current;
    const p = this.#phaseAt(this.#rendered);
    const countdown =
      p === "betting" && t !== null && this.#rendered !== null
        ? Math.max(0, t.diveAt - this.#rendered) * TICK
        : p === "betting" && t === null
          ? BETTING_WINDOW_SECONDS
          : 0;
    const chests =
      t !== null &&
      t.chests !== null &&
      t.chestsAt !== null &&
      this.#rendered !== null &&
      this.#rendered >= t.chestsAt
        ? toChests(t.chests)
        : null;
    return {
      phase: PHASE[p],
      roundId: t?.number ?? 0,
      countdownSeconds: countdown,
      multiplier: this.#multiplier,
      boost: this.#boost,
      participants: [null, null],
      chests,
      chosenChestId: null,
    };
  }

  diagnostics(): ReplicaDiagnostics {
    const t = this.#current;
    return {
      roundNumber: t?.number ?? null,
      roundId: t?.roundId ?? null,
      chainIndex: t?.chainIndex ?? null,
      exact: t?.exact ?? false,
      renderedTick: this.#rendered,
      serverTick: this.#latestTick,
      samplesChecked: this.#samplesChecked,
      maxSampleError: this.#maxSampleError,
      divergences: this.#divergences,
      scheduler: this.#schedulerState,
      resets: this.#resets,
    };
  }

  // ---- Ingest ----------------------------------------------------------------------------------

  #reset(): void {
    this.#timelines = new Map();
    this.#latestTick = null;
    this.#rendered = null;
    this.#current = null;
    this.#dive = null;
    this.#worldY = 0;
    this.#boost = 0;
    this.#multiplier = 1;
    this.#resets += 1;
  }

  #applyEvent(e: WireEvent): void {
    if (e.round === null) return;
    if (e.type === "round.betting") {
      if (!this.#timelines.has(e.round)) {
        this.#timelines.set(e.round, newTimeline(e.round, e.roundId, e.tick, e.closesAtTick, true));
      }
      return;
    }
    const t = this.#timelines.get(e.round);
    if (t === undefined) return; // a round opened before this connection: the state rebuilds it
    switch (e.type) {
      case "round.admitted":
        break;
      case "round.boost":
        t.boostTicks.add(e.tick);
        break;
      case "round.crashed":
        t.exit = { kind: "crash", tick: e.tick, crashAt: e.crashAt };
        t.endAt = e.endsAtTick;
        break;
      case "round.impact":
        t.exit = { kind: "floor", tick: e.tick, jackpot: e.jackpot };
        t.bonusAt = e.bonusAtTick;
        break;
      case "round.bonus":
        t.bonusAt = e.tick;
        break;
      case "round.chests":
        t.chestsAt = e.tick;
        t.chests = e.chests;
        t.endAt = e.endsAtTick;
        break;
      case "round.ended":
        t.endAt = e.tick;
        t.outcome = e.outcome;
        break;
    }
  }

  /** The state's round section: creates a joined round, fills facts, checks samples. */
  #applyRound(r: WireRound, tick: number, resync: boolean): void {
    let t = this.#timelines.get(r.number);
    if (t === undefined) {
      // Joined mid-round: exact only if nothing of the dive happened before the join.
      t = newTimeline(
        r.number,
        r.roundId,
        r.openedAtTick,
        r.bettingClosesAtTick,
        r.phase === "betting",
      );
      this.#timelines.set(r.number, t);
    } else if (resync && t.boostTicks.size !== r.boosts) {
      t.exact = false; // a reconnect missed boosts of this round
    }
    if (t.roundId !== r.roundId) {
      // The same round number with another identifier: never mix them; rebuild from the state.
      this.#divergences += 1;
      t.roundId = r.roundId;
      t.exact = false;
    }
    t.chainIndex = r.chainIndex;
    if (t.boostTicks.size !== r.boosts && r.phase === "diving") t.exact = false;
    const start = r.phaseStartTick;
    switch (r.phase) {
      case "crashed":
        t.exit ??= { kind: "crash", tick: start, crashAt: r.crashAt! };
        t.endAt ??= r.phaseEndsAtTick;
        break;
      case "impact":
        t.exit ??= { kind: "floor", tick: start, jackpot: r.jackpot! };
        t.bonusAt ??= r.phaseEndsAtTick;
        break;
      case "bonus":
        t.bonusAt ??= start;
        t.exit ??= { kind: "floor", tick: start - IMPACT_TO_BONUS_TICKS, jackpot: r.jackpot! };
        break;
      case "chests":
        t.chestsAt ??= start;
        t.chests ??= r.chests;
        t.endAt ??= r.phaseEndsAtTick;
        t.bonusAt ??= start - BONUS_PICK_TICKS;
        t.exit ??= {
          kind: "floor",
          tick: start - BONUS_PICK_TICKS - IMPACT_TO_BONUS_TICKS,
          jackpot: r.jackpot!,
        };
        break;
      case "diving":
        if (r.multiplier !== null) t.samples.set(tick, r.multiplier);
        break;
    }
  }

  // ---- Presentation ----------------------------------------------------------------------------

  #timelineAt(tick: number): Timeline | null {
    let best: Timeline | null = null;
    for (const t of this.#timelines.values()) {
      if (t.openedAt <= tick && (best === null || t.openedAt > best.openedAt)) best = t;
    }
    return best;
  }

  /** The engine state name of the current round at `tick`. */
  #phaseAt(tick: number | null): EngineStateName {
    const t = this.#current;
    if (t === null || tick === null || tick < t.diveAt) return "betting";
    if (t.exit === null || tick < t.exit.tick) return "diving";
    if (t.exit.kind === "crash") return "crashed";
    if (t.bonusAt === null || tick < t.bonusAt) return "impact";
    return "bonus";
  }

  /** Jump to `tick` without events (first frame, or a resync far away). */
  #seek(tick: number): void {
    const t = this.#current;
    this.#dive = null;
    if (t === null) return;
    if (tick < t.diveAt) return;
    this.#runDiveTo(t, tick, false);
  }

  /** One rendered tick: round boundaries, then the round's transitions at this tick. */
  #step(tick: number, emit: boolean): void {
    const next = this.#timelineAt(tick);
    const prev = this.#current;
    if (next !== prev && next !== null) {
      if (prev !== null && emit) {
        const outcome = prev.outcome ?? (prev.exit?.kind === "floor" ? "floor" : "crash");
        this.events.emit("roundEnded", { roundId: prev.number, outcome: CLIENT_OUTCOME[outcome] });
      }
      const from = this.#phaseAt(tick - 1);
      this.#current = next;
      this.#dive = null;
      if (emit) {
        this.events.emit("stateChanged", { roundId: next.number, from, to: "betting" });
        this.events.emit("bettingOpened", { roundId: next.number });
      }
    }
    const t = this.#current;
    if (t === null) return;
    if (tick === t.diveAt) {
      this.#runDiveTo(t, tick, false);
      if (emit) {
        this.events.emit("stateChanged", { roundId: t.number, from: "betting", to: "diving" });
        this.events.emit("diveStarted", { roundId: t.number });
      }
      return;
    }
    if (tick < t.diveAt) return;
    if (t.exit === null || tick <= t.exit.tick) this.#runDiveTo(t, tick, emit);
    if (t.bonusAt !== null && tick === t.bonusAt && emit) {
      this.events.emit("stateChanged", { roundId: t.number, from: "impact", to: "bonus" });
    }
    if (t.chestsAt !== null && tick === t.chestsAt && t.chests !== null && emit) {
      this.events.emit("chestsRevealed", { roundId: t.number, chests: toChests(t.chests) });
    }
  }

  /** Runs the diving integrator of `t` up to `tick` (engine pipeline order, one tick at a time). */
  #runDiveTo(t: Timeline, tick: number, emit: boolean): void {
    let d = this.#dive;
    if (d === null || d.round !== t.number || d.tick > tick) {
      // entry(diving): the engine's world reset.
      d = { round: t.number, tick: t.diveAt, worldY: 0, boost: 0, multiplier: 1 };
      this.#dive = d;
      this.#show(d);
    }
    while (d.tick < tick) {
      const g = d.tick + 1;
      const r = g - t.openedAt;
      // 1. boost decays; multiplier (curve on the dive-elapsed simulation time + boost bump).
      let m = multiplierAt(r * TICK - BETTING_TICKS * TICK);
      if (d.boost > 0) {
        d.boost = Math.max(0, d.boost - TICK * BOOST_DECAY_PER_SECOND);
        m += d.boost * BOOST_MULTIPLIER_BONUS;
      }
      const sample = t.samples.get(g);
      if (sample !== undefined) m = this.#checkSample(t, d, g, m, sample);
      d.tick = g;
      // 2. crash check — terminal: the engine stops the pipeline (no descent, no collision).
      if (t.exit !== null && t.exit.kind === "crash" && g === t.exit.tick) {
        d.multiplier = t.exit.crashAt;
        this.#show(d);
        if (emit) {
          this.events.emit("stateChanged", { roundId: t.number, from: "diving", to: "crashed" });
          this.events.emit("crashed", { roundId: t.number, multiplier: t.exit.crashAt });
        }
        return;
      }
      d.multiplier = m;
      // 3. descent; 4. collision (a disclosed boost at this tick).
      d.worldY += descentSpeed(m) * (1 + d.boost * BOOST_SPEED_FACTOR) * TICK;
      if (t.boostTicks.has(g)) d.boost = Math.min(1, d.boost + BOOST_GAIN_PER_GOLDFISH);
      // 5. sea floor — only where the server disclosed the impact.
      if (t.exit !== null && t.exit.kind === "floor" && g === t.exit.tick) {
        if (t.exact && d.worldY < CHAIN_MAX_DEPTH) this.#divergences += 1;
        if (!t.exact) d.worldY = Math.max(d.worldY, CHAIN_MAX_DEPTH);
        d.multiplier = t.exit.jackpot;
        this.#show(d);
        if (emit) {
          this.events.emit("stateChanged", { roundId: t.number, from: "diving", to: "impact" });
          this.events.emit("shipImpact", { roundId: t.number, jackpotMultiplier: t.exit.jackpot });
        }
        return;
      }
      if (d.worldY >= CHAIN_MAX_DEPTH) {
        // Still diving by the server's facts: the floor is not ours to call.
        if (t.exact) this.#divergences += 1;
        d.worldY = CHAIN_MAX_DEPTH - 1;
      }
    }
    this.#show(d);
  }

  /** Compares a server sample with the replica's value; an inexact round adopts the server's. */
  #checkSample(t: Timeline, d: Dive, g: number, m: number, sample: number): number {
    const err = Math.abs(sample - m) / sample;
    if (t.exact) {
      this.#samplesChecked += 1;
      if (err > this.#maxSampleError) this.#maxSampleError = err;
      if (err > SAMPLE_TOLERANCE) {
        this.#divergences += 1;
        t.exact = false;
      }
    }
    if (!t.exact) {
      // The boost level that makes the curve equal the server's sample at this tick.
      const base = multiplierAt((g - t.openedAt) * TICK - BETTING_TICKS * TICK);
      d.boost = Math.min(1, Math.max(0, (sample - base) / BOOST_MULTIPLIER_BONUS));
      return sample;
    }
    return m;
  }

  #show(d: Dive): void {
    this.#worldY = d.worldY;
    this.#boost = d.boost;
    this.#multiplier = d.multiplier;
  }

  /** Drops rounds that ended before the rendered tick (keeps the current one). */
  #prune(): void {
    for (const [n, t] of this.#timelines) {
      if (
        t !== this.#current &&
        t.endAt !== null &&
        this.#rendered !== null &&
        t.endAt < this.#rendered
      ) {
        this.#timelines.delete(n);
      }
    }
  }
}

const PHASE: Record<EngineStateName, RenderState["phase"]> = {
  betting: "idle",
  diving: "diving",
  crashed: "crashed",
  impact: "cashed",
  bonus: "bonus",
};

/**
 * The server's outcome names onto the engine's `roundEnded` outcome. Verified against the engine
 * contract (spectate-replica.test.ts): the engine reaches roundEnded "jackpot" only through
 * seaFloor → impact (shipImpact) → bonus, and "crashed" only through the crash check — exactly
 * the server's "floor" and "crash" exits.
 */
const CLIENT_OUTCOME = { crash: "crashed", floor: "jackpot" } as const;

const NO_CREATURES = Object.freeze([]) as unknown as RenderState["creatures"];

function newTimeline(
  number: number,
  roundId: string,
  openedAt: number,
  diveAt: number,
  exact: boolean,
): Timeline {
  return {
    number,
    roundId,
    chainIndex: null,
    openedAt,
    diveAt,
    boostTicks: new Set(),
    exact,
    exit: null,
    bonusAt: null,
    chestsAt: null,
    chests: null,
    endAt: null,
    outcome: null,
    samples: new Map(),
  };
}

function toChests(v: readonly [number, number, number]): [BonusChest, BonusChest, BonusChest] {
  return [
    { id: 0, multiplier: v[0], opened: false },
    { id: 1, multiplier: v[1], opened: false },
    { id: 2, multiplier: v[2], opened: false },
  ];
}
