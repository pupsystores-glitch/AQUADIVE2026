// Protocol v1 → spectator replica adapter (P8-6). PLAY MONEY ONLY; LOOPBACK DEVELOPMENT ONLY.
//
// Takes the decoded public messages and snapshots of protocol v1 and feeds the existing, unchanged
// SpectatorReplica (OD-10) with the frames it already accepts. Two things are kept strictly apart:
//
// - `view()` is the AUTHORITATIVE state: copies of what the server published, nothing else. Boost
//   level and depth are not published and say so (S-2); an ending this client did not receive is
//   "unknown", never a crash.
// - The frames given to `emit` drive the PICTURE only. Nothing computed here or in the replica
//   flows back into `view()`.
//
// Completed rounds (P8-6 FIX1). `history` is the server's list: replaced from `welcome` and
// `sync.snapshot`, and extended by each accepted `round.ended`. It follows the messages, not the
// picture, so a hidden tab or a late join misses nothing. It is never derived from the replica.
//
// Joining (P8-6 phase 2; S-2 amended for `boostTicks`). A snapshot that lists the published boosts
// says everything the replica needs: it gets the round's opening and the boosts it does not have
// yet, each at its own tick, and integrates the dive from its start. The picture is then exact from
// the first frame. Nothing is replayed as an event: what lies before the first drawn tick is
// computed, not played. Without the list the round stays approximate, as before.
//
// Boosts are counted per tick: two goldfish can be collected on one tick, and each counts. A
// repeated message cannot look like a second boost, because the connection refuses a repeated
// sequence number before it gets here; a repeated snapshot states totals, so it adds nothing.
//
// Ticks. v1 counts ticks from each dive's start; the replica needs one running count. The client
// chooses its own origin ("epoch"): dive tick d of a round is `diveAt + d`. The server leaves no gap
// between rounds, so a round whose predecessor's end is known opens exactly on that end. If the
// predecessor's end was missed there is no such tick, and the replica would have to report some
// outcome for it: a new epoch starts instead (a resync frame at tick −1 resets the replica), and
// no outcome is reported at all. Ticks never run backwards across epochs.
//
// Silent phases. Outside the dive v1 sends no regular message, but the replica draws nothing past
// the last tick it was given. `pump()` therefore gives it ticks from the clock, but never beyond the
// tick BEFORE the next transition the server has not published (`#cap`). While diving the cap is the
// last published sample: nothing is extrapolated.
//
// Clock. `offset = tick − 0.06 × local ms`, the largest of the recent samples (the least delayed
// message). Server times are used only as the difference of two times in the same message.

import {
  MAX_BOOST_TICKS,
  MAX_BOOSTS_PER_TICK,
  MAX_RECENT_RESULTS,
  type PublicServerMessage,
  type PublicSnapshotV1,
  type RecentResultV1,
} from "@/protocol";
import {
  BETTING_TICKS,
  BONUS_PICK_TICKS,
  CHEST_RESULT_TICKS,
  CRASH_BANNER_TICKS,
  IMPACT_TO_BONUS_TICKS,
  PLAYOUT_DELAY_TICKS,
} from "./spectate-replica";
import type { SpectateFrame, WireEvent, WireRound } from "./spectate-wire";

const TICKS_PER_MS = 60 / 1000;
/** Silence tolerated while diving, and past the expected end of any other phase. */
export const SILENCE_MS = 2000;
/** Clock samples kept (5 s of `round.sync`). */
const CLOCK_WINDOW = 50;
/** A sample this far behind the estimate means the estimate is wrong, not that it is late. */
const CLOCK_JUMP_TICKS = 60;
/** The same round's dive start may differ by this much between two messages; more: another run. */
const DIVE_START_TOLERANCE_MS = 1000;
/** `boosts` of a round whose boosts are not all known: equals no count, so it stays approximate. */
const UNKNOWN_BOOSTS = -1;

/** The public messages that describe a round (the connection passes on no other). */
export type RoundMessage = Extract<
  PublicServerMessage,
  {
    t:
      | "round.betting"
      | "round.dive"
      | "round.sync"
      | "round.boost"
      | "round.crashed"
      | "round.impact"
      | "round.bonus"
      | "round.chests"
      | "round.ended";
  }
>;

const PHASES = ["betting", "diving", "crashed", "impact", "bonus", "reveal", "ended"] as const;
type Phase = (typeof PHASES)[number];
const rank = (p: Phase): number => PHASES.indexOf(p);

/** A round's published ending, or the plain statement that this client did not receive it. */
export interface RoundResult {
  readonly roundId: string;
  readonly roundNumber: string;
  readonly outcome: "crash" | "jackpot" | "unknown";
  /** Dive tick and multiplier exactly as published; null when unknown. */
  readonly tick: number | null;
  readonly multiplier: string | null;
  readonly chests: readonly [string, string, string] | null;
}

/** What the server has published, copied. Multipliers keep their wire text. */
export interface ServerView {
  /** `none`: the server has no live round, or none has been received yet. */
  readonly phase: Phase | "none";
  readonly roundId: string | null;
  readonly roundNumber: string | null;
  readonly chainIndex: string | null;
  /** The last published sample of the dive. */
  readonly sample: { readonly tick: number; readonly multiplier: string } | null;
  /** The live round's ending, once published. */
  readonly result: RoundResult | null;
  readonly previous: RoundResult | null;
  /** The server publishes neither level: never derived and never filled in (S-2). */
  readonly boost: "unavailable";
  readonly depth: "unavailable";
}

/** A completed round as the server published it. */
export interface CompletedRound {
  readonly roundId: string;
  readonly roundNumber: string;
  readonly outcome: "crash" | "jackpot";
  /** The wire text, unchanged. */
  readonly multiplier: string;
}

/** The server's completed rounds, newest first. `get` returns the same array until it changes. */
export interface RoundHistory {
  get(): readonly CompletedRound[];
  subscribe(listener: () => void): () => void;
}

export interface SnapshotInfo {
  /** The first state of a new connection. */
  readonly fresh: boolean;
  /** No message was missed before it. */
  readonly contiguous: boolean;
  /** The server's completed rounds; absent: it did not say. */
  readonly recentResults?: readonly RecentResultV1[];
}

interface Round {
  readonly id: string;
  readonly number: number;
  readonly numberText: string;
  readonly chainText: string;
  /** Epoch ticks. */
  readonly openedAt: number;
  readonly diveAt: number;
  phase: Phase;
  /** Server wall time of the dive's start, as far as stated. */
  diveMs: number | null;
  sample: { readonly tick: number; readonly multiplier: string } | null;
  /** Boosts received, per epoch tick, in order. */
  readonly boosts: Map<number, number>;
  /** Every boost of the dive so far was received. */
  complete: boolean;
  exit: {
    readonly kind: "crash" | "floor";
    readonly tick: number;
    readonly multiplier: string;
  } | null;
  chests: readonly [string, string, string] | null;
}

export type EmitFrame = (frame: SpectateFrame, atMs: number, resync: boolean) => void;

const ticksOf = (ms: number): number => Math.round(ms * TICKS_PER_MS);
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const sameTriple = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

export class V1Timeline {
  readonly #emit: EmitFrame;
  #round: Round | null = null;
  /** False: the server said it has no live round (the picture keeps its last tick). */
  #live = false;
  #previous: RoundResult | null = null;
  #samples: number[] = [];
  #clockReset = false;
  /** The last tick given to the replica. */
  #fed: number | null = null;
  #lastAt = 0;
  #completed: readonly CompletedRound[] = Object.freeze([]);
  readonly #historyListeners = new Set<() => void>();
  readonly history: RoundHistory = {
    get: () => this.#completed,
    subscribe: (listener) => {
      this.#historyListeners.add(listener);
      return () => void this.#historyListeners.delete(listener);
    },
  };

  constructor(emit: EmitFrame) {
    this.#emit = emit;
  }

  // ---- Authoritative state -----------------------------------------------------------------------

  view(): ServerView {
    const r = this.#live ? this.#round : null;
    return Object.freeze({
      phase: r?.phase ?? "none",
      roundId: r?.id ?? null,
      roundNumber: r?.numberText ?? null,
      chainIndex: r?.chainText ?? null,
      sample: r?.sample ?? null,
      result: r !== null && r.exit !== null ? resultOf(r) : null,
      previous: this.#previous,
      boost: "unavailable",
      depth: "unavailable",
    });
  }

  /** Local time by which the next message must have come; null: no live round, nothing is due. */
  dueAt(): number | null {
    const r = this.#round;
    if (!this.#live || r === null) return null;
    if (r.phase === "diving") return this.#lastAt + SILENCE_MS;
    return this.#timeOf(this.#cap(r) + 1) + SILENCE_MS;
  }

  // ---- Messages ----------------------------------------------------------------------------------

  /** Applies the next message. Returns why it contradicts the known state, or null (applied). */
  message(m: RoundMessage, at: number): string | null {
    const refused = m.t === "round.betting" ? this.#betting(m, at) : this.#step(m, at);
    if (refused === null) this.#lastAt = at;
    return refused;
  }

  #betting(m: Extract<RoundMessage, { t: "round.betting" }>, at: number): string | null {
    const number = roundNumber(m.p.roundNumber);
    if (number === null) return "round-number";
    if (ticksOf(m.p.bettingMs) !== BETTING_TICKS) return "betting-window";
    const old = this.#live ? this.#round : null;
    if (old !== null && (old.phase !== "ended" || number <= old.number)) return "round-order";
    const r = this.#enter(m.p.roundId, number, m.p.roundNumber, m.p.commitment.chainIndex);
    r.diveMs = Number(m.p.closesAtServerMs);
    this.#clock(r.diveAt - ticksLeft(r.diveMs, Number(m.ts), BETTING_TICKS), at);
    this.#feed(this.#silentTick(r.openedAt, at), { events: [opening(r)] });
    return null;
  }

  #step(m: Exclude<RoundMessage, { t: "round.betting" }>, at: number): string | null {
    const r = this.#round;
    if (!this.#live || r === null || r.id !== m.p.roundId) return "unknown-round";
    const base = { seq: 0, round: r.number };
    switch (m.t) {
      case "round.dive": {
        if (r.phase !== "betting") return "phase-order";
        r.phase = "diving";
        r.diveMs = Number(m.p.startServerMs);
        this.#clock(r.diveAt, at);
        this.#feed(r.diveAt);
        return null;
      }
      case "round.sync": {
        // Boost and depth may be present; they are not read (S-2).
        const { tick, multiplier } = m.p;
        if (r.phase !== "diving") return "phase-order";
        if (r.sample !== null && tick < r.sample.tick) return "tick-regressed";
        if (r.sample?.tick === tick && r.sample.multiplier !== multiplier) return "sample-changed";
        r.sample = Object.freeze({ tick, multiplier });
        this.#clock(r.diveAt + tick, at);
        this.#feed(r.diveAt + tick, { sampled: true });
        return null;
      }
      case "round.boost": {
        if (r.phase !== "diving") return "phase-order";
        // At or before the last sample it would change ticks that are already drawn.
        if (m.p.tick <= (r.sample?.tick ?? 0)) return "tick-regressed";
        const tick = r.diveAt + m.p.tick;
        if (lastBoost(r) > tick) return "tick-regressed";
        const here = r.boosts.get(tick) ?? 0;
        if (here >= MAX_BOOSTS_PER_TICK || boostCount(r) >= MAX_BOOST_TICKS) return "boost-limit";
        r.boosts.set(tick, here + 1);
        // The tick itself is not drawable yet: an impact on the same tick may follow.
        this.#feed(this.#fed!, { events: [{ ...base, type: "round.boost", tick }] });
        return null;
      }
      case "round.crashed":
      case "round.impact": {
        if (r.phase !== "diving") return "phase-order";
        const floor = m.t === "round.impact";
        if (m.p.tick <= (r.sample?.tick ?? 0)) return "tick-regressed";
        const tick = r.diveAt + m.p.tick;
        if (lastBoost(r) > tick) return "tick-regressed";
        const multiplier = floor ? m.p.jackpotMultiplier : m.p.multiplier;
        r.exit = { kind: floor ? "floor" : "crash", tick, multiplier };
        r.phase = floor ? "impact" : "crashed";
        const value = Number(multiplier);
        this.#clock(tick, at);
        this.#feed(tick, {
          events: [
            floor
              ? {
                  ...base,
                  type: "round.impact",
                  tick,
                  jackpot: value,
                  bonusAtTick: tick + IMPACT_TO_BONUS_TICKS,
                }
              : {
                  ...base,
                  type: "round.crashed",
                  tick,
                  crashAt: value,
                  endsAtTick: tick + CRASH_BANNER_TICKS,
                },
          ],
        });
        return null;
      }
      case "round.bonus": {
        if (r.phase !== "impact") return "phase-order";
        if (ticksOf(m.p.pickWindowMs) !== BONUS_PICK_TICKS) return "bonus-window";
        r.phase = "bonus";
        const tick = bonusAt(r);
        this.#clock(tick, at);
        this.#feed(tick, {
          events: [{ ...base, type: "round.bonus", tick, closesAtTick: chestsAt(r) }],
        });
        return null;
      }
      case "round.chests": {
        if (r.phase !== "bonus") return "phase-order";
        r.phase = "reveal";
        r.chests = Object.freeze([...m.p.chests] as [string, string, string]);
        const tick = chestsAt(r);
        this.#clock(tick, at);
        this.#feed(tick, {
          events: [
            {
              ...base,
              type: "round.chests",
              tick,
              chests: numbers(r.chests),
              endsAtTick: endAt(r),
            },
          ],
        });
        return null;
      }
      case "round.ended": {
        const p = m.p;
        const crash = p.outcome === "crash";
        if (r.exit === null || r.phase !== (crash ? "crashed" : "reveal")) return "phase-order";
        const value = crash ? p.crashMultiplier : p.jackpotMultiplier;
        if (
          r.exit.tick !== r.diveAt + p.terminalTick ||
          r.exit.multiplier !== value ||
          (!crash && !sameTriple(r.chests!, p.chests))
        ) {
          return "result-changed";
        }
        r.phase = "ended";
        this.#previous = resultOf(r);
        this.#complete({
          roundId: r.id,
          roundNumber: r.numberText,
          outcome: p.outcome,
          multiplier: value,
        });
        // The ending's own tick is the next opening: it is not drawn before that is published.
        this.#feed(this.#silentTick(this.#fed!, at), {
          events: [
            {
              ...base,
              type: "round.ended",
              tick: endAt(r),
              outcome: crash ? "crash" : "floor",
              reveal: null,
            },
          ],
        });
        return null;
      }
    }
  }

  // ---- Snapshots ---------------------------------------------------------------------------------

  /**
   * Rebuilds from a full snapshot (null: the server has no live round). `fresh`: the first of a new
   * connection, which may reach another run of the server; on the same connection an older state is
   * refused. `contiguous`: no message was missed before it. Returns the refusal, or null (applied).
   *
   * `recentResults` replaces the history, with or without a live round. A server that does not send
   * it: the history stays if nothing was missed, else it is emptied, because it may have a hole.
   */
  snapshot(
    s: PublicSnapshotV1 | null,
    at: number,
    { fresh, contiguous, recentResults }: SnapshotInfo,
  ): string | null {
    const completed = recentResults ?? (contiguous ? this.#completed : []);
    if (!fresh && recentResults !== undefined) {
      const conflict = historyConflict(this.#completed, recentResults);
      if (conflict !== null) return conflict;
    }
    if (s === null) {
      this.#noRound();
      this.#setHistory(completed);
      return null;
    }
    const number = roundNumber(s.roundNumber);
    if (number === null) return "round-number";
    const old = this.#round;
    const same = old !== null && old.id === s.roundId && old.number === number;
    if (old !== null) {
      const conflict = same
        ? contradiction(old, s)
        : number <= old.number
          ? "stale-snapshot"
          : null;
      if (conflict !== null) {
        if (!fresh) return conflict;
        // Another run of the server: its rounds and ticks have nothing to do with the old ones.
        this.#conclude();
        this.#round = null;
      }
    }
    this.#setHistory(completed);
    const kept = same && this.#round !== null;
    const r = kept ? old : this.#enter(s.roundId, number, s.roundNumber, s.commitment.chainIndex);
    this.#live = true;
    const listed = s.dive?.boostTicks;
    const wasComplete = r.complete;
    r.complete =
      listed !== undefined ||
      (kept
        ? r.complete && (contiguous || r.exit !== null || s.phase === "betting")
        : s.phase === "betting");
    const events: WireEvent[] = [];
    if (listed !== undefined) {
      // The replica has drawn this round without all of its boosts: it starts the round again.
      if (kept && !wasComplete) {
        this.#emit(frame(-1, [], null), 0, true);
        r.boosts.clear();
      }
      events.push(opening(r)); // ignored if the replica has the round
      // Totals per tick: only the boosts still missing are added.
      for (const [t, total] of perTick(listed)) {
        const tick = r.diveAt + t;
        for (let n = r.boosts.get(tick) ?? 0; n < total; n++) {
          events.push({ seq: 0, round: r.number, type: "round.boost", tick });
        }
        r.boosts.set(tick, total);
      }
    }

    const serverMs = Number(s.serverTimeMs);
    const clockKnown = this.#samples.length > 0;
    let least = this.#fed ?? r.openedAt;
    r.phase = s.phase;
    if (s.betting !== undefined) {
      r.diveMs = Number(s.betting.closesAtServerMs);
      this.#clock(r.diveAt - ticksLeft(r.diveMs, serverMs, BETTING_TICKS), at);
      least = Math.max(least, r.openedAt);
    }
    if (s.dive !== undefined) {
      r.diveMs = Number(s.dive.startServerMs);
      r.sample = Object.freeze({ tick: s.dive.tick, multiplier: s.dive.multiplier });
      least = Math.max(least, r.diveAt + s.dive.tick);
      if (s.phase === "diving") this.#clock(least, at);
    }
    const ending = s.crash ?? s.impact;
    if (ending !== undefined) {
      const tick = r.diveAt + ending.tick;
      r.exit ??=
        s.crash !== undefined
          ? { kind: "crash", tick, multiplier: s.crash.multiplier }
          : { kind: "floor", tick, multiplier: s.impact!.jackpotMultiplier };
      least = Math.max(least, tick);
    }
    if (s.phase === "crashed" || s.phase === "impact") {
      if (s.dive !== undefined) {
        // How long ago it ended: the dive's age, both times from this message.
        const age = (serverMs - Number(s.dive.startServerMs)) * TICKS_PER_MS;
        this.#clock(clamp(r.diveAt + age, r.exit!.tick, this.#cap(r)), at);
      } else if (!clockKnown) {
        // Not stated. Just long enough that the picture starts on the published ending and not on
        // the dive before it.
        this.#clock(r.exit!.tick + PLAYOUT_DELAY_TICKS, at);
      }
    }
    if (s.bonus !== undefined) {
      const left = ticksLeft(Number(s.bonus.pickClosesAtServerMs), serverMs, BONUS_PICK_TICKS);
      this.#clock(chestsAt(r) - left, at);
      least = Math.max(least, bonusAt(r));
      if (s.bonus.chests !== undefined) {
        r.chests = Object.freeze([...s.bonus.chests] as [string, string, string]);
        least = Math.max(least, chestsAt(r));
      }
    }
    this.#lastAt = at;
    const tick = s.phase === "diving" ? least : this.#silentTick(least, at);
    this.#feed(tick, { events, resync: true, sampled: s.phase === "diving" });
    return null;
  }

  // ---- Completed rounds --------------------------------------------------------------------------

  /** Adds a round whose ending was accepted: once, and only after the newest one known. */
  #complete(round: CompletedRound): void {
    const newest = this.#completed[0];
    if (newest !== undefined && Number(round.roundNumber) <= Number(newest.roundNumber)) return;
    if (this.#completed.some((c) => c.roundId === round.roundId)) return;
    this.#setHistory([round, ...this.#completed].slice(0, MAX_RECENT_RESULTS));
  }

  #setHistory(next: readonly CompletedRound[]): void {
    const old = this.#completed;
    if (next.length === old.length && next.every((c, i) => sameResult(c, old[i]!))) return;
    this.#completed = Object.freeze(next.map((c) => Object.freeze({ ...c })));
    for (const listener of [...this.#historyListeners]) {
      try {
        listener();
      } catch {
        // presentation only
      }
    }
  }

  // ---- Clock and silent phases -------------------------------------------------------------------

  /** Gives the replica the ticks that have passed in a silent phase. Call before drawing. */
  pump(now: number): void {
    const r = this.#round;
    if (!this.#live || r === null || r.phase === "diving" || this.#fed === null) return;
    const tick = this.#silentTick(this.#fed, now);
    if (tick > this.#fed) this.#feed(tick);
  }

  /** The clock's tick, at least `least`, never past the last tick that may be drawn. */
  #silentTick(least: number, now: number): number {
    return Math.max(least, Math.min(Math.floor(this.#tickAt(now)), this.#cap(this.#round!)));
  }

  /** The last tick before the next transition that has not been published. */
  #cap(r: Round): number {
    switch (r.phase) {
      case "betting":
        return r.diveAt - 1;
      case "diving":
        return r.diveAt + (r.sample?.tick ?? 0);
      case "impact":
        return bonusAt(r) - 1;
      case "bonus":
        return chestsAt(r) - 1;
      default:
        return endAt(r) - 1;
    }
  }

  #offset(): number {
    return Math.max(...this.#samples);
  }

  #tickAt(now: number): number {
    return now * TICKS_PER_MS + this.#offset();
  }

  #timeOf(tick: number): number {
    return (tick - this.#offset()) / TICKS_PER_MS;
  }

  #clock(tick: number, at: number): void {
    if (this.#samples.length > 0 && tick < this.#tickAt(at) - CLOCK_JUMP_TICKS) {
      this.#samples = [];
      this.#clockReset = true;
    }
    this.#samples.push(tick - at * TICKS_PER_MS);
    if (this.#samples.length > CLOCK_WINDOW) this.#samples.shift();
  }

  // ---- Rounds and frames -------------------------------------------------------------------------

  /** Makes a new round current, on its predecessor's end if that is known, else in a new epoch. */
  #enter(id: string, number: number, numberText: string, chainText: string): Round {
    const old = this.#round;
    let openedAt: number;
    if (old !== null && old.exit !== null && number === old.number + 1) {
      openedAt = endAt(old);
    } else {
      openedAt = this.#fed === null ? 0 : this.#fed + 1;
      if (this.#fed !== null) this.#emit(frame(-1, [], null), 0, true); // resets the replica
      this.#samples = [];
    }
    this.#conclude();
    this.#live = true;
    return (this.#round = {
      id,
      number,
      numberText,
      chainText,
      openedAt,
      diveAt: openedAt + BETTING_TICKS,
      phase: "betting",
      diveMs: null,
      sample: null,
      boosts: new Map(),
      complete: true,
      exit: null,
      chests: null,
    });
  }

  /** The current round is over for this client: its published ending, or "unknown". */
  #conclude(): void {
    if (this.#round !== null && this.#previous?.roundId !== this.#round.id) {
      this.#previous = resultOf(this.#round);
    }
  }

  #noRound(): void {
    this.#conclude();
    this.#live = false;
  }

  #feed(
    tick: number,
    {
      events = [],
      resync = false,
      sampled = false,
    }: { events?: readonly WireEvent[]; resync?: boolean; sampled?: boolean } = {},
  ): void {
    this.#fed = tick;
    const fresh = resync || this.#clockReset;
    this.#clockReset = false;
    this.#emit(frame(tick, events, wireRound(this.#round!, sampled)), this.#timeOf(tick), fresh);
  }
}

/** The opening of a round the replica may not have; it takes the round's boosts from there on. */
const opening = (r: Round): WireEvent => ({
  seq: 0,
  tick: r.openedAt,
  type: "round.betting",
  round: r.number,
  roundId: r.id,
  closesAtTick: r.diveAt,
});
/** How many boosts each tick has. */
function perTick(ticks: readonly number[]): Map<number, number> {
  const counts = new Map<number, number>();
  for (const t of ticks) counts.set(t, (counts.get(t) ?? 0) + 1);
  return counts;
}
const boostCount = (r: Round): number => [...r.boosts.values()].reduce((a, n) => a + n, 0);
/** The latest tick with a boost; 0: none (every dive starts after epoch tick 0). */
const lastBoost = (r: Round): number => Math.max(0, ...r.boosts.keys());
const bonusAt = (r: Round): number => r.exit!.tick + IMPACT_TO_BONUS_TICKS;
const chestsAt = (r: Round): number => bonusAt(r) + BONUS_PICK_TICKS;
const endAt = (r: Round): number =>
  r.exit!.kind === "crash" ? r.exit!.tick + CRASH_BANNER_TICKS : chestsAt(r) + CHEST_RESULT_TICKS;

const numbers = (c: readonly [string, string, string]): [number, number, number] => [
  Number(c[0]),
  Number(c[1]),
  Number(c[2]),
];

/** The replica counts rounds in doubles; a number it cannot hold exactly is refused. */
function roundNumber(text: string): number | null {
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

/** Ticks until `deadlineMs`, both times taken from one message of the server. */
const ticksLeft = (deadlineMs: number, serverMs: number, most: number): number =>
  clamp((deadlineMs - serverMs) * TICKS_PER_MS, 0, most);

function resultOf(r: Round): RoundResult {
  return Object.freeze({
    roundId: r.id,
    roundNumber: r.numberText,
    outcome: r.exit === null ? "unknown" : r.exit.kind === "crash" ? "crash" : "jackpot",
    tick: r.exit === null ? null : r.exit.tick - r.diveAt,
    multiplier: r.exit?.multiplier ?? null,
    chests: r.chests,
  });
}

const sameResult = (a: CompletedRound, b: CompletedRound): boolean =>
  a.roundId === b.roundId &&
  a.roundNumber === b.roundNumber &&
  a.outcome === b.outcome &&
  a.multiplier === b.multiplier;

/** Why a list on the same connection cannot follow the one already known, or null. */
function historyConflict(
  known: readonly CompletedRound[],
  next: readonly CompletedRound[],
): string | null {
  const newest = known[0];
  if (newest === undefined) return null;
  if (next[0] === undefined || Number(next[0].roundNumber) < Number(newest.roundNumber)) {
    return "stale-history";
  }
  const changed = next.some((n) =>
    known.some((k) => k.roundNumber === n.roundNumber && !sameResult(k, n)),
  );
  return changed ? "result-changed" : null;
}

/** Why a snapshot of the same round cannot follow what is known of it, or null. */
function contradiction(r: Round, s: PublicSnapshotV1): string | null {
  if (rank(s.phase) < rank(r.phase)) return "stale-snapshot";
  if (s.dive !== undefined && r.sample !== null && s.dive.tick < r.sample.tick) {
    return "stale-snapshot";
  }
  const listed = s.dive?.boostTicks;
  if (listed !== undefined) {
    const totals = perTick(listed);
    for (const [tick, n] of r.boosts) {
      if ((totals.get(tick - r.diveAt) ?? 0) < n) return "boosts-changed";
    }
    // All boosts up to the last sample, or to the ending, were received: a new one comes later.
    const known = r.exit !== null ? Infinity : (r.sample?.tick ?? 0);
    if (r.complete) {
      for (const [t, n] of totals) {
        if (t <= known && (r.boosts.get(r.diveAt + t) ?? 0) < n) return "boosts-changed";
      }
    }
  }
  const start = s.betting?.closesAtServerMs ?? s.dive?.startServerMs;
  if (start !== undefined && r.diveMs !== null) {
    if (Math.abs(Number(start) - r.diveMs) > DIVE_START_TOLERANCE_MS) return "round-restarted";
  }
  const ending = s.crash ?? s.impact;
  if (ending !== undefined) {
    const value = s.crash?.multiplier ?? s.impact!.jackpotMultiplier;
    if (r.exit === null) {
      if (r.sample !== null && ending.tick <= r.sample.tick) return "stale-snapshot";
    } else if (
      r.exit.kind !== (s.crash !== undefined ? "crash" : "floor") ||
      r.exit.tick !== r.diveAt + ending.tick ||
      r.exit.multiplier !== value
    ) {
      return "result-changed";
    }
  }
  const chests = s.bonus?.chests;
  if (chests !== undefined && r.chests !== null && !sameTriple(r.chests, chests)) {
    return "result-changed";
  }
  return null;
}

function frame(tick: number, events: readonly WireEvent[], round: WireRound | null): SpectateFrame {
  return {
    join: false,
    events,
    state: {
      state: "protocol-v1",
      tick,
      lastSeq: 0,
      lastRound: round?.number ?? 0,
      round,
      halting: null,
      halted: null,
    },
  };
}

/** The round as the replica reads it. `sampled`: the frame's tick is the last sample's. */
function wireRound(r: Round, sampled: boolean): WireRound {
  const exit = r.exit;
  const value = exit === null ? null : Number(exit.multiplier);
  const start = {
    betting: () => r.openedAt,
    diving: () => r.diveAt,
    crashed: () => exit!.tick,
    impact: () => exit!.tick,
    bonus: () => bonusAt(r),
    reveal: () => chestsAt(r),
    ended: () => (exit!.kind === "crash" ? exit!.tick : chestsAt(r)),
  }[r.phase]();
  const end = {
    betting: () => r.diveAt,
    diving: () => null,
    crashed: () => endAt(r),
    impact: () => bonusAt(r),
    bonus: () => chestsAt(r),
    reveal: () => endAt(r),
    ended: () => endAt(r),
  }[r.phase]();
  const shown = r.phase === "ended" ? (exit!.kind === "crash" ? "crashed" : "reveal") : r.phase;
  return {
    number: r.number,
    roundId: r.id,
    chainIndex: Number(r.chainText),
    openedAtTick: r.openedAt,
    bettingClosesAtTick: r.diveAt,
    phase: shown === "reveal" ? "chests" : shown,
    phaseStartTick: start,
    phaseEndsAtTick: end,
    multiplier: shown === "diving" ? (sampled ? Number(r.sample!.multiplier) : null) : value,
    crashAt: exit?.kind === "crash" ? value : null,
    jackpot: exit?.kind === "floor" ? value : null,
    chests: r.chests === null ? null : numbers(r.chests),
    boosts: r.complete ? boostCount(r) : UNKNOWN_BOOSTS,
    reveal: null,
  };
}
