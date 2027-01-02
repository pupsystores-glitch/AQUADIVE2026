// The protocol v1 public round stream (P8-5; docs/09 §8.6, §11.5, §12, §13). PLAY MONEY ONLY;
// LOOPBACK DEVELOPMENT ONLY: nothing in the server's startup creates one (server.ts states the
// restrictions), and OD-5, Stage 2 and SD-9 stay open.
//
// `accept` is a LISTENER BEHIND THE PUBLICATION GATE: give `gate.wrap(stream.accept)` to the
// spectator broadcaster. It sees exactly the frames the gate hands over, so a withdrawn opening
// never reaches it. It reads nothing else: no Authority, no database, no ledger.
//
//   approved frame ──▶ checked again (frames.ts) ──▶ events → v1 messages, state → `round.sync`
//                                                └─▶ LiveRound (snapshot-builder.ts)
//
// Rules
// - One frame is applied in one synchronous turn: checked completely, then the state is replaced,
//   then every connection gets the frame's messages. A snapshot can only be taken between two
//   frames, so it is exactly the state after the messages its connection has already been sent,
//   and the next message continues from it. Nothing is lost or repeated in a phase change.
// - `round.sync` is sent once per approved frame while the round is diving, and for no other
//   reason. Frames come at the broadcaster's fixed cadence whatever the round does, so the rhythm
//   says nothing about the crash. A crash is sent with the frame that carries it, never earlier.
// - An older frame changes nothing (`stale`). A gap, a contradiction between events and state, or
//   a frame that cannot be read ends the stream for good (`failed`): no guess, no retry.
// - `round.admitted` precedes its opening, so it is never sent; its chain index is kept until then.
// - The snapshot also lists the live round's published boosts (P8-6), by dive tick, one entry per
//   boost: two goldfish on one tick are the same tick twice. A stream that started after a boost
//   does not know its tick, and the protocol has limits: then there is no list, rather than one
//   with a hole. The list goes with its round.
// - Not sent, because it is not published or not decided: the seed (V-2), boost and depth (V-3),
//   the creature id (V-4), creatures (OD-5), and the end of a round that is interrupted (v1 has no
//   message for it; OD-11). After an interruption there is simply no live round.
// - Completed rounds (P8-6): the last `RESULTS_KEPT` rounds whose `round.ended` was published here,
//   newest first, with the values of that message. A round enters in the same step as its
//   `round.ended`, once, and never otherwise: a live, withdrawn or interrupted round has none. In
//   memory only: a new process starts with an empty list.
//
// Server times are derived from the tick in the frame and this process's clock when it arrived.
// They are late by the delivery delay (milliseconds) and are for display only; ticks are exact.

import { SERVER_TICK_HZ } from "../config";
import type { SessionServerMessageInput } from "../protocol";
import { buildEvent, buildState, type SpectateEvent, type SpectateState } from "./spectate/frames";
import {
  buildPublicSnapshot,
  wireChests,
  wireCommitment,
  wireMultiplier,
  type ChainCommitment,
  type LiveRound,
  type PublicMessageDraft,
  type PublicSnapshotDraft,
} from "./snapshot-builder";

/** One connection, as the stream sees it. */
export interface PublicRoundSubscriber {
  /** The messages of one frame, in order. */
  deliver(messages: readonly PublicMessageDraft[]): void;
  /** The stream has failed: nothing more will come. */
  roundSourceLost(): void;
}

export type RecentResultDraft = NonNullable<
  Extract<SessionServerMessageInput, { t: "sync.snapshot" }>["p"]["recentResults"]
>[number];

/** What a connection needs of the stream. */
export interface PublicRounds {
  /** The live round as published so far; null when there is none to report. */
  snapshot(): PublicSnapshotDraft | null;
  /** The latest completed rounds, newest first; they are there without a live round too. */
  recentResults(): RecentResultDraft[];
  subscribe(subscriber: PublicRoundSubscriber): () => void;
}

export type PublicRoundStreamState = "open" | "closed" | "failed";

export interface PublicRoundStreamOptions {
  readonly commitment: ChainCommitment;
  readonly wallClockMs?: () => number;
  /** Called once if the stream fails, after its connections were told. */
  readonly onFailure?: (reason: string) => void;
}

/** The protocol's `MAX_RECENT_RESULTS` (a test compares them; the encoder refuses a longer list). */
export const RESULTS_KEPT = 12;

/** The protocol's `MAX_BOOST_TICKS` (compared by a test too): no dive can have more. */
export const BOOSTS_KEPT = 149;
/** The protocol's `MAX_BOOSTS_PER_TICK` (compared too): no tick can have more. */
export const BOOSTS_PER_TICK = 3;
/** Every dive starts here: known with `round.dive`, before the first `round.sync`. */
const DIVE_START = Object.freeze({ tick: 0, multiplier: 1 });

const HEX64 = /^[0-9a-f]{64}$/;
const PHASE: Readonly<Record<string, LiveRound["phase"]>> = {
  betting: "betting",
  diving: "diving",
  crashed: "crashed",
  impact: "impact",
  bonus: "bonus",
  chests: "reveal",
};

const check = (ok: boolean, reason: string): void => {
  if (!ok) throw new Error(reason);
};
const num = (v: unknown): number => {
  if (typeof v !== "number") throw new Error("event-value");
  return v;
};

/** An approved frame, rebuilt from the allow-list of frames.ts (anything else throws). */
function readFrame(text: string): { events: SpectateEvent[]; state: SpectateState } {
  const frame = JSON.parse(text) as Record<string, unknown>;
  check(frame.t === "spectate.update" && frame.v === 0 && Array.isArray(frame.events), "frame");
  return {
    events: (frame.events as unknown[]).map(buildEvent),
    state: buildState({
      ...(frame.state as object),
      schema: "aquadive.scheduler.snapshot",
      version: 1,
    }),
  };
}

export class PublicRoundStream implements PublicRounds {
  readonly #chain: ChainCommitment;
  readonly #now: () => number;
  readonly #onFailure: ((reason: string) => void) | undefined;
  readonly #subscribers = new Set<PublicRoundSubscriber>();
  #state: PublicRoundStreamState = "open";
  #round: LiveRound | null = null;
  #results: readonly RecentResultDraft[] = [];
  #admitted: { readonly number: number; readonly chainIndex: number } | null = null;
  /** The last frame applied (null before the first). */
  #last: { readonly seq: number; readonly tick: number } | null = null;
  /** Started inside a round too late to state its facts: wait for the next opening. */
  #waiting = false;
  #stale = 0;

  constructor(options: PublicRoundStreamOptions) {
    const { fv, hash } = options.commitment;
    if (!Number.isSafeInteger(fv) || fv < 1 || typeof hash !== "string" || !HEX64.test(hash)) {
      throw new TypeError("commitment");
    }
    this.#chain = Object.freeze({ fv, hash });
    this.#now = options.wallClockMs ?? Date.now;
    this.#onFailure = options.onFailure;
  }

  get state(): PublicRoundStreamState {
    return this.#state;
  }

  get subscribers(): number {
    return this.#subscribers.size;
  }

  /** Frames that were older than the published state and changed nothing. */
  get stale(): number {
    return this.#stale;
  }

  snapshot(): PublicSnapshotDraft | null {
    if (this.#round === null) return null;
    return buildPublicSnapshot(this.#round, this.#chain, Math.round(this.#now()));
  }

  recentResults(): RecentResultDraft[] {
    return [...this.#results];
  }

  /** From now on `subscriber` gets every frame's messages. Nothing is replayed (see `snapshot`). */
  subscribe(subscriber: PublicRoundSubscriber): () => void {
    if (this.#state === "open") this.#subscribers.add(subscriber);
    return () => void this.#subscribers.delete(subscriber);
  }

  /** The listener to put behind the publication gate. Never throws. */
  readonly accept = (text: string): void => {
    if (this.#state !== "open") return;
    let messages: readonly PublicMessageDraft[];
    try {
      messages = this.#apply(text);
    } catch {
      this.fail("frame-refused");
      return;
    }
    if (messages.length === 0) return;
    for (const subscriber of [...this.#subscribers]) {
      try {
        subscriber.deliver(messages);
      } catch {
        this.#subscribers.delete(subscriber);
      }
    }
  };

  /** Ends the stream for good (also: the gate was revoked, the source is gone). */
  fail(reason: string): void {
    if (this.#state !== "open") return;
    this.#end("failed");
    for (const subscriber of [...this.#subscribers]) {
      try {
        subscriber.roundSourceLost();
      } catch {
        // one connection never blocks the others
      }
    }
    this.#subscribers.clear();
    this.#onFailure?.(reason);
  }

  /** Planned end; the connections are closed by their server. */
  close(): void {
    if (this.#state !== "open") return;
    this.#end("closed");
    this.#subscribers.clear();
  }

  #end(state: "closed" | "failed"): void {
    this.#state = state;
    this.#round = null;
  }

  /** Applies one frame completely or throws with nothing changed. */
  #apply(text: string): readonly PublicMessageDraft[] {
    const { events, state } = readFrame(text);
    const last = this.#last;
    if (last !== null && (state.lastSeq < last.seq || state.tick < last.tick)) {
      this.#stale += 1;
      return [];
    }
    const now = this.#now();
    const at = (tick: number) =>
      String(Math.round(now + ((tick - state.tick) * 1000) / SERVER_TICK_HZ));

    const messages: PublicMessageDraft[] = [];
    let round = this.#round;
    let results = this.#results;
    let waiting = this.#waiting;
    let admitted = this.#admitted;

    const fromStart = last !== null || state.lastSeq === 0 || events[0]?.seq === 1;
    if (fromStart) {
      let seq = last?.seq ?? 0;
      for (const event of events) {
        if (event.seq <= seq) continue;
        check(event.seq === seq + 1, "event-gap");
        check(event.round === null || event.tick <= state.tick, "event-ahead");
        seq = event.seq;
        if (event.type === "round.admitted") {
          admitted = { number: num(event.round), chainIndex: num(event.chainIndex) };
        } else if (event.type === "round.betting") {
          check(round === null, "round-open");
          round = this.#open(event, admitted, state, at);
          waiting = false;
          messages.push({
            v: 1,
            t: "round.betting",
            p: {
              roundId: round.roundId,
              roundNumber: String(round.number),
              commitment: wireCommitment(this.#chain, round.chainIndex),
              closesAtServerMs: round.closesAtServerMs,
              bettingMs: ms(round.diveStartTick - event.tick),
            },
          });
        } else if (event.type.startsWith("round.") && !(round === null && waiting)) {
          check(round !== null && event.round === round.number, "round-mismatch");
          const { number } = round!;
          round = step(round!, event, at, messages);
          const ended = messages.at(-1);
          if (event.type === "round.ended" && ended?.t === "round.ended") {
            results = [resultOf(number, ended.p), ...results].slice(0, RESULTS_KEPT);
          }
        }
      }
      check(seq === state.lastSeq, "event-gap");
    } else {
      // The first frame is a `join` frame: its state alone says what was published.
      round = state.round === null ? null : adopt(state.round, at);
      waiting = state.round !== null && round === null;
    }

    const shown = state.round;
    if (shown === null) {
      // No live round: between two rounds, or halted (an interrupted round is over).
      check(round === null || state.halted !== null, "round-not-shown");
      round = null;
      waiting = false;
    } else if (!waiting) {
      check(
        round !== null &&
          round.number === shown.number &&
          round.roundId === shown.roundId &&
          round.chainIndex === shown.chainIndex &&
          round.diveStartTick === shown.bettingClosesAtTick &&
          round.phase === PHASE[shown.phase] &&
          (round.boostTicks === null || round.boostTicks.length === shown.boosts),
        "state-mismatch",
      );
      if (shown.phase === "diving") {
        const sample = { tick: state.tick - round!.diveStartTick, multiplier: shown.multiplier! };
        round = { ...round!, sample };
        messages.push({
          v: 1,
          t: "round.sync",
          p: {
            roundId: round.roundId,
            tick: sample.tick,
            multiplier: wireMultiplier(sample.multiplier),
          },
        });
      }
    }

    this.#round = round;
    this.#results = results;
    this.#waiting = waiting;
    this.#admitted = admitted;
    this.#last = { seq: state.lastSeq, tick: state.tick };
    return messages;
  }

  #open(
    event: SpectateEvent,
    admitted: { readonly number: number; readonly chainIndex: number } | null,
    state: SpectateState,
    at: (tick: number) => string,
  ): LiveRound {
    const number = num(event.round);
    const chainIndex =
      admitted?.number === number
        ? admitted.chainIndex
        : state.round?.number === number
          ? state.round.chainIndex
          : null;
    check(chainIndex !== null, "chain-index");
    const diveStartTick = num(event.closesAtTick);
    return {
      number,
      roundId: event.roundId as string,
      chainIndex: chainIndex!,
      phase: "betting",
      diveStartTick,
      closesAtServerMs: at(diveStartTick),
      startServerMs: null,
      sample: null,
      boostTicks: [],
      crash: null,
      impact: null,
      pickClosesAtServerMs: null,
      chests: null,
    };
  }
}

/** A completed round, with the values its `round.ended` carries. */
const resultOf = (
  number: number,
  p: Extract<PublicMessageDraft, { t: "round.ended" }>["p"],
): RecentResultDraft => ({
  roundId: p.roundId,
  roundNumber: String(number),
  outcome: p.outcome,
  multiplier: p.outcome === "crash" ? p.crashMultiplier : p.jackpotMultiplier,
});

/** The live round after one of its events; appends the event's message. Null once it has ended. */
function step(
  r: LiveRound,
  event: SpectateEvent,
  at: (tick: number) => string,
  out: PublicMessageDraft[],
): LiveRound | null {
  const { roundId } = r;
  const tick = event.tick - r.diveStartTick;
  const from = (...phases: LiveRound["phase"][]) => check(phases.includes(r.phase), "phase-order");
  switch (event.type) {
    case "round.dive": {
      from("betting");
      check(tick === 0, "dive-tick");
      const startServerMs = at(event.tick);
      out.push({ v: 1, t: "round.dive", p: { roundId, startServerMs } });
      return { ...r, phase: "diving", startServerMs, sample: DIVE_START };
    }
    case "round.boost": {
      from("diving");
      const ticks = r.boostTicks;
      check(tick > r.sample!.tick && tick >= (ticks?.at(-1) ?? 0), "boost-tick");
      out.push({ v: 1, t: "round.boost", p: { roundId, tick } });
      const listable =
        ticks !== null && ticks.length < BOOSTS_KEPT && ticks.at(-BOOSTS_PER_TICK) !== tick;
      return { ...r, boostTicks: listable ? [...ticks, tick] : null };
    }
    case "round.crashed": {
      from("diving");
      const multiplier = num(event.crashAt);
      const p = { roundId, tick, multiplier: wireMultiplier(multiplier) };
      out.push({ v: 1, t: "round.crashed", p });
      return { ...r, phase: "crashed", crash: { tick, multiplier } };
    }
    case "round.impact": {
      from("diving");
      const jackpot = num(event.jackpot);
      const p = { roundId, tick, jackpotMultiplier: wireMultiplier(jackpot) };
      out.push({ v: 1, t: "round.impact", p });
      return { ...r, phase: "impact", impact: { tick, jackpot } };
    }
    case "round.bonus": {
      from("impact");
      const closesAt = num(event.closesAtTick);
      const pickClosesAtServerMs = at(closesAt);
      const p = { roundId, pickClosesAtServerMs, pickWindowMs: ms(closesAt - event.tick) };
      out.push({ v: 1, t: "round.bonus", p });
      return { ...r, phase: "bonus", pickClosesAtServerMs };
    }
    case "round.chests": {
      from("bonus");
      const chests = event.chests as readonly [number, number, number];
      check(Array.isArray(chests) && chests.length === 3, "chests");
      out.push({ v: 1, t: "round.chests", p: { roundId, chests: wireChests(chests) } });
      return { ...r, phase: "reveal", chests };
    }
    case "round.ended": {
      // `terminalTick` is the dive's last tick (the crash or the impact), as in the protocol's
      // golden frames. No `reveal`: the Authority discloses the seed later (V-2).
      if (event.outcome === "crash") {
        from("crashed");
        const { tick: terminalTick, multiplier } = r.crash!;
        const crashMultiplier = wireMultiplier(multiplier);
        out.push({
          v: 1,
          t: "round.ended",
          p: { roundId, outcome: "crash", terminalTick, crashMultiplier },
        });
      } else {
        from("reveal");
        check(event.outcome === "floor", "outcome");
        const { tick: terminalTick, jackpot } = r.impact!;
        const jackpotMultiplier = wireMultiplier(jackpot);
        const chests = wireChests(r.chests!);
        out.push({
          v: 1,
          t: "round.ended",
          p: { roundId, outcome: "jackpot", terminalTick, jackpotMultiplier, chests },
        });
      }
      return null;
    }
    default:
      throw new Error("event-type");
  }
}

/** The live round from a state alone; null if that does not say everything (bonus, chests). */
function adopt(
  s: NonNullable<SpectateState["round"]>,
  at: (tick: number) => string,
): LiveRound | null {
  const phase = PHASE[s.phase]!;
  if (phase === "bonus" || phase === "reveal") return null; // the impact's tick is not in it
  const tick = s.phaseStartTick - s.bettingClosesAtTick;
  return {
    number: s.number,
    roundId: s.roundId,
    chainIndex: s.chainIndex,
    phase,
    diveStartTick: s.bettingClosesAtTick,
    closesAtServerMs: at(s.bettingClosesAtTick),
    startServerMs: phase === "betting" ? null : at(s.bettingClosesAtTick),
    sample: phase === "betting" ? null : DIVE_START,
    // The state counts the boosts but does not say when they were.
    boostTicks: s.boosts === 0 ? [] : null,
    crash: phase === "crashed" ? { tick, multiplier: num(s.crashAt) } : null,
    impact: phase === "impact" ? { tick, jackpot: num(s.jackpot) } : null,
    pickClosesAtServerMs: null,
    chests: null,
  };
}

const ms = (ticks: number): number => Math.round((ticks * 1000) / SERVER_TICK_HZ);
