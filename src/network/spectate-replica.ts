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
// What the replica deliberately does NOT have (owner decision OD-5, world disclosure): the server's
// creatures. It keeps no world stream public. v0 draws no sea life; protocol v1 draws decoration
// made from public data (below). The anchor depth is derived (not disclosed): it is a function of
// public facts up to the current tick only, so it reveals nothing about a later tick.
//
// Mid-dive join: boosts before the join are not known (only their count). The replica then
// rebuilds the boost level from each server multiplier sample ((sample − curve) / bonus factor)
// and marks the round `exact: false`; the depth may lag, and is clamped below the sea floor until
// the server discloses the impact.
//
// Shared picture (P8-6 phase 1, protocol v1 only). The running tick count starts when this client
// connects, so it cannot be the animation clock: two clients would sway differently at the same
// moment. In protocol v1 the clock is therefore `visualOffset(roundId)` + the ticks since the round
// opened, the chain breaks at the published crash tick, and betting always shows 1.00× without
// boost. The clock jumps where a round opens, on the cut to the surface view. v0 keeps its clock
// (the server's own tick) and, like the local engine, the last values through the betting window.
//
// Sea life (P8-6 phase 3, protocol v1 only). The dive shows the round's decorative creatures
// (cosmetic-world.ts), made once per round, and a goldfish for each boost at the boost's own tick and
// depth. The pickups are made while the dive is integrated, so a client that joins later has the
// same ones: a flight under way continues, a finished one is not seen again. They are for the
// renderer only and never read here. The renderer moves everything by the shared clock.
//
// Short effects (P8-6 phase 4, protocol v1 only). The fade of a betting opening and the jackpot burst
// are given to the renderer by the ticks since the published event, with the burst's random numbers
// made from the round id. A client that joins during one sees the rest of it; after it, nothing.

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
import type { RenderCreature, RenderState, RenderTime } from "@/rendering/render-state";
import { CHAIN_MAX_DEPTH } from "@/shared/world";
import { burstSeed, cosmeticWorld, pickupFish, pickupGrowth } from "./cosmetic-world";
import type { SpectateFrame, WireEvent, WireRound } from "./spectate-wire";

/** The engine's fixed tick (the same double as src/engine/clock.ts TICK_SECONDS). */
export const TICK = 1 / 60;
/** `state.state` of the frames made from protocol v1 (v1-timeline.ts). */
const PROTOCOL_V1 = "protocol-v1";
/** Range of a round's first visual tick: under an hour, and above the ticks drawn before round 1. */
const VISUAL_OFFSET_MIN = 600;
const VISUAL_OFFSET_RANGE = 215_400;

/**
 * The animation tick at which a round opens: the same for every client, different from round to
 * round (FNV-1a of the public round id). It only picks a starting phase; it says nothing of the
 * round's outcome.
 */
export function visualOffset(roundId: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < roundId.length; i++) {
    h = Math.imul(h ^ roundId.charCodeAt(i), 0x01000193);
  }
  return VISUAL_OFFSET_MIN + ((h >>> 0) % VISUAL_OFFSET_RANGE);
}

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
  /** Boosts known (events) per global tick; `exact` iff every boost of the dive is here. */
  readonly boostTicks: Map<number, number>;
  /** Their number: several goldfish can be collected on one tick, and each is a boost. */
  boosts: number;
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
  /** What the renderer gets: the decoration, then the goldfish of every boost so far. */
  readonly creatures: RenderCreature[];
  readonly pickups: Pickup[];
}

interface Pickup {
  readonly fish: RenderCreature;
  readonly fullSize: number;
  readonly tick: number;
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
  /** Decorative creatures of the dive shown, and goldfish of its boosts so far (protocol v1). */
  readonly seaLife: { readonly decorative: number; readonly pickups: number } | null;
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
  /** The decoration of the round last shown: made once per round. */
  #sea: { readonly roundId: string; readonly creatures: readonly RenderCreature[] } | null = null;
  /** Last depth/multiplier/boost shown — v0 keeps them across betting, as the engine does. */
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
    const sinceExit = t !== null && t.exit !== null ? (this.#rendered ?? -1) - t.exit.tick : -1;
    const impact =
      t?.exit?.kind === "floor" && sinceExit >= 0
        ? {
            elapsed: sinceExit * TICK,
            ...(this.#shared ? { burstSeed: burstSeed(t.roundId, sinceExit) } : {}),
          }
        : null;
    const state: RenderState = {
      phase: PHASE[p],
      worldY: this.#worldY,
      depthRatio: Math.min(1, this.#worldY / CHAIN_MAX_DEPTH),
      boost: this.#boost,
      creatures: this.#dive?.creatures ?? NO_CREATURES,
      crashed: p === "crashed",
      shipImpact: impact,
    };
    if (!this.#shared) return state;
    if (p === "betting") {
      // The published opening, not the first frame of it that this client happens to draw.
      const since = t === null ? null : { elapsed: (this.#rendered! - t.openedAt) * TICK };
      return { ...state, reset: since };
    }
    if (p !== "crashed") return state;
    // The published crash tick, not the first crashed frame this client happens to draw.
    const startedAt = this.#animTimeAt(t!.exit!.tick);
    return {
      ...state,
      chainSnap: { startedAt, elapsed: this.#animTimeAt(this.#rendered!) - startedAt },
    };
  }

  /**
   * The renderer clock: simulation time as in the engine's getRenderTime (v0), or the shared
   * visual clock of the round (protocol v1).
   */
  getRenderTime(): RenderTime {
    const animTime = this.#rendered === null ? 0 : this.#animTimeAt(this.#rendered);
    return { animTime, frameDt: this.#lastFrameDt };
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
    const d = this.#dive;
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
      seaLife:
        d === null || !this.#shared
          ? null
          : {
              decorative: d.creatures.length - d.pickups.length,
              pickups: d.pickups.length,
            },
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
        t.boostTicks.set(e.tick, (t.boostTicks.get(e.tick) ?? 0) + 1);
        t.boosts += 1;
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
    } else if (resync && t.boosts !== r.boosts) {
      t.exact = false; // a reconnect missed boosts of this round
    }
    if (t.roundId !== r.roundId) {
      // The same round number with another identifier: never mix them; rebuild from the state.
      this.#divergences += 1;
      t.roundId = r.roundId;
      t.exact = false;
    }
    t.chainIndex = r.chainIndex;
    if (t.boosts !== r.boosts && r.phase === "diving") t.exact = false;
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

  /** Protocol v1: what is drawn depends on the round and its tick alone. */
  get #shared(): boolean {
    return this.#schedulerState === PROTOCOL_V1;
  }

  /** The animation clock (s) at `tick` of the round being shown. */
  #animTimeAt(tick: number): number {
    if (!this.#shared) return tick * TICK;
    // Before the first round this client knows (the playout delay): count towards its opening.
    const t = this.#current ?? this.#firstTimeline();
    return t === null ? 0 : (visualOffset(t.roundId) + (tick - t.openedAt)) * TICK;
  }

  #firstTimeline(): Timeline | null {
    let first: Timeline | null = null;
    for (const t of this.#timelines.values()) {
      if (first === null || t.openedAt < first.openedAt) first = t;
    }
    return first;
  }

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
      if (this.#shared) {
        // A client that saw the last dive shows the same betting window as one that did not.
        this.#worldY = 0;
        this.#boost = 0;
        this.#multiplier = 1;
      }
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
      d = {
        ...{ round: t.number, tick: t.diveAt, worldY: 0, boost: 0, multiplier: 1 },
        creatures: this.#shared ? [...this.#seaOf(t.roundId)] : NO_CREATURES,
        pickups: [],
      };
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
      // 3. descent; 4. collision (the disclosed boosts of this tick, one by one as the engine does).
      d.worldY += descentSpeed(m) * (1 + d.boost * BOOST_SPEED_FACTOR) * TICK;
      for (let n = t.boostTicks.get(g) ?? 0; n > 0; n--) {
        d.boost = Math.min(1, d.boost + BOOST_GAIN_PER_GOLDFISH);
        if (this.#shared) addPickup(d, t);
      }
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

  /** The round's decoration; the same array until another round is shown. */
  #seaOf(roundId: string): readonly RenderCreature[] {
    if (this.#sea?.roundId !== roundId) {
      this.#sea = { roundId, creatures: cosmeticWorld(roundId) };
    }
    return this.#sea.creatures;
  }

  #show(d: Dive): void {
    for (const p of d.pickups) p.fish.size = p.fullSize * pickupGrowth(d.tick - p.tick);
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

const NO_CREATURES = Object.freeze([]) as unknown as RenderCreature[];

/** The goldfish of a boost at the dive's tick and depth, beside the tick's earlier ones. */
function addPickup(d: Dive, t: Timeline): void {
  let nth = 0;
  while (d.pickups.at(-1 - nth)?.tick === d.tick) nth += 1;
  const fish = pickupFish(t.roundId, d.tick - t.diveAt, nth, d.worldY);
  d.pickups.push({ fish, fullSize: fish.size, tick: d.tick });
  d.creatures.push(fish);
}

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
    boostTicks: new Map(),
    boosts: 0,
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
