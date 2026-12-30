// The fenced, persisting round source (P8-7). PLAY MONEY ONLY; LOCAL DEVELOPMENT ONLY.
//
// Sits between the Authority relay and the unchanged development spectator broadcaster
// (gateway/spectate/broadcaster.ts, which accepts any `SpectateSource`), so that:
//
// - nothing is published unless this process holds the lease: every read is gated by the lease's
//   monotonic publish gate before and after it awaits (lease.ts, G4);
// - authoritative facts are durable BEFORE they are published: each event batch is written in a
//   fenced transaction first and returned to the broadcaster only after it committed. A stale
//   authority's batch is refused by the database, so it throws, and the broadcaster fails closed;
// - ended rounds' reveals are fetched from the Authority (it releases them after the round's end,
//   P8-4b-3) and stored; the database accepts them only for ended rounds.
//
// Openings (P8-9 D-6; README §43). The scheduler opens a round by itself, on the previous round's end
// tick. That opening counts for nobody until it is stored and shown here, and it is neither unless
// `mayOpen()` says null: asked synchronously right before it is sent to the database, and again, with
// no I/O in between, right before the snapshot that shows it is handed to the broadcaster. The
// database applies its own rules in the same transaction (migration 0014). To be able to refuse,
// `snapshot()` reads and stores everything a snapshot shows before it returns it.
//
// Refused, by either: final for this source. `onRefused` is called at once (the caller drains). The
// broadcaster gets the state between the two rounds: the previous round's end is shown, the refused
// round never. The round becomes `interrupted` in the database (RoundStore.refuseOpening). The
// scheduler knows nothing of it and would play on, so it is stopped (`stop()`), but only once the
// reveals of the rounds that did end are stored: a stop cancels a pending one. Its remaining events
// are read and only move the chain's cursor, its halt is stored as usual.
// Handed to the broadcaster is not yet sent: the frame waits in the publication gate for the lease's
// confirmation. With a gate (`publication()`) the opening is therefore checked there a last time, in the
// turn that sends it (publication-gate.ts). Until the gate has decided, this source reads nothing more:
// it repeats the last snapshot, so nothing further of that round is stored or shown. If the gate
// withdraws the opening, the same follows as above: `onRefused`, `interrupted`, reveals, stop.
//
// An opening whose COMMIT got no answer is not a refusal: it throws, nothing is shown, and the next
// Authority's recovery interrupts the round if it was stored.
//
// `gateFrames` adds the last, synchronous check right before each frame reaches a socket: a
// listener wrapper that drops the frame unless `canPublish()` (a frame built before a pause is not
// sent after it). It decides on the local clocks only; since OD-18.10 the development harness uses
// the stronger publication-gate.ts instead (a database ownership proof sent after each frame was
// queued). This module never imports the Authority (structural types only).

import type { SpectateSource } from "../gateway/spectate/broadcaster";
import { PersistenceError } from "./db";
import type { LeaseKeeper } from "./lease";
import type { GateOpenings } from "./publication-gate";
import type { EndedRound, RefusedOpening, RoundStore } from "./round-store";

/** The Authority relay's reads this source needs (AuthorityRelay has exactly these). */
export interface AuthorityReads extends SpectateSource {
  reveal(round: number): Promise<{
    readonly round: number;
    readonly status: string;
    readonly record: Readonly<Record<string, unknown>> | null;
  }>;
  /** The immediate stop of the scheduler: only after a refused opening. */
  stop(): Promise<unknown>;
}

export interface FencedSourceStats {
  readonly batches: number;
  readonly eventsPersisted: number;
  readonly revealsStored: number;
  readonly revealsLost: number;
  readonly pendingReveals: number;
}

/** Why, and which, round was not opened. `stored`: its opening was committed, but never sent. */
export interface OpeningRefusal {
  readonly chainRound: number;
  readonly reason: string;
  readonly stored: boolean;
}

export interface FencedSourceOptions {
  /**
   * Null, or a fixed word why no round may open now. Synchronous, no query. Required: there is no
   * way to open rounds without it.
   */
  readonly mayOpen: () => string | null;
  /** Called once, synchronously, before anything else is done about a refusal. */
  readonly onRefused?: (refusal: OpeningRefusal) => void;
}

type PublicEvent = Readonly<Record<string, unknown>>;
type Snapshot = { readonly snapshot: PublicEvent };
/** Batches read for one snapshot; more means the source is faster than the database. */
const MAX_READS = 16;

export class FencedRoundSource implements SpectateSource {
  readonly #source: AuthorityReads;
  readonly #store: RoundStore;
  readonly #lease: LeaseKeeper;
  readonly #chainId: string;
  readonly #o: FencedSourceOptions;
  readonly #pending: EndedRound[] = [];
  /** Stored, not yet handed to the broadcaster. */
  #unshown: PublicEvent[] = [];
  /** The last event read from the source, and the last one a returned snapshot covers. */
  #readSeq = 0;
  #shownSeq = 0;
  #refusal: OpeningRefusal | null = null;
  /** After a refusal: the last state that may be shown. */
  #between: Snapshot | null = null;
  #stopSent = false;
  #gated = false;
  /** With a gate: the opening handed over, not decided there yet, and the snapshot to repeat. */
  #undecided: { readonly chainRound: number; readonly held: Snapshot } | null = null;
  #lastSnapshot: Snapshot | null = null;
  /** The withdrawal the gate decided, being stored. */
  #withdrawing: Promise<void> | null = null;
  #batches = 0;
  #events = 0;
  #revealed = 0;
  #lost = 0;

  constructor(
    source: AuthorityReads,
    store: RoundStore,
    lease: LeaseKeeper,
    chainId: string,
    options: FencedSourceOptions,
  ) {
    if (typeof options?.mayOpen !== "function") throw new PersistenceError("no-admission-check");
    this.#source = source;
    this.#store = store;
    this.#lease = lease;
    this.#chainId = chainId;
    this.#o = options;
  }

  get stats(): FencedSourceStats {
    return Object.freeze({
      batches: this.#batches,
      eventsPersisted: this.#events,
      revealsStored: this.#revealed,
      revealsLost: this.#lost,
      pendingReveals: this.#pending.length,
    });
  }

  /** The refused opening, or null. Final. */
  get refusal(): OpeningRefusal | null {
    return this.#refusal;
  }

  /** For the PublicationGate: from now on each opening waits for its decision. */
  publication(): GateOpenings {
    this.#gated = true;
    return {
      mayPublish: () => this.#mayNotOpen(),
      published: (chainRound) => {
        if (this.#undecided?.chainRound === chainRound) this.#undecided = null;
      },
      withheld: ({ chainRound, seq, tick }, reason) => {
        this.#undecided = null;
        const behind = this.#unshown.some((ev) => ev.type === "round.betting");
        const done = this.#refuse({ chainRound, seq, reason }, true, tick).then(() => {
          if (behind) throw new PersistenceError("openings-behind");
        });
        done.catch(() => undefined); // the next poll fails with it
        this.#withdrawing = done;
      },
    };
  }

  async snapshot(): Promise<Snapshot> {
    this.#lease.assertPublish();
    if (this.#undecided !== null) {
      const { held } = this.#undecided;
      await this.#pumpReveal();
      this.#lease.assertPublish();
      if (this.#between === null) return held;
    }
    if (this.#between !== null) await this.#windDown();
    else {
      const s = await this.#source.snapshot();
      const lastSeq = s.snapshot.lastSeq as number;
      for (let i = 0; i < MAX_READS && this.#between === null && this.#readSeq < lastSeq; i++) {
        if (!(await this.#read())) break;
      }
      // Reveals are released some ticks after a round's end, often while no new event arrives: ask
      // for a pending one at every poll.
      await this.#pumpReveal();
      const withdrawal = this.#withdrawal();
      if (withdrawal === null) {
        // From the check in there to the frame nothing waits for I/O, so no answer comes in between.
        this.#lease.assertPublish();
        this.#lastSnapshot = s;
        this.#show(Math.min(lastSeq, this.#readSeq));
        return s;
      }
      await withdrawal;
    }
    this.#lease.assertPublish();
    this.#shownSeq = this.#between!.snapshot.lastSeq as number;
    return this.#between!;
  }

  /** The stored events up to the last snapshot; without a snapshot, the next batch of the source. */
  async events(limit = 256): Promise<{
    readonly events: readonly PublicEvent[];
    readonly more: boolean;
  }> {
    this.#lease.assertPublish();
    const shown = () => this.#unshown.filter((ev) => (ev.seq as number) <= this.#shownSeq).length;
    if (shown() === 0 && this.#between === null && this.#undecided === null) {
      await this.#read(limit);
      await this.#pumpReveal();
      const withdrawal = this.#withdrawal();
      if (withdrawal === null) this.#show(this.#readSeq);
      else {
        await withdrawal;
        this.#shownSeq = this.#between!.snapshot.lastSeq as number;
      }
      this.#lease.assertPublish();
    }
    const events = this.#unshown.splice(0, Math.min(limit, shown()));
    return { events, more: shown() > 0 };
  }

  /** The stored events up to `seq` may be shown; an opening among them now awaits the gate. */
  #show(seq: number): void {
    this.#shownSeq = Math.max(this.#shownSeq, seq);
    if (!this.#gated || this.#lastSnapshot === null) return;
    for (const ev of this.#unshown) {
      if (ev.type !== "round.betting" || (ev.seq as number) > this.#shownSeq) continue;
      this.#undecided = { chainRound: ev.round as number, held: this.#lastSnapshot };
    }
  }

  /** Reads one batch and stores it. False: there was nothing to read. */
  async #read(limit?: number): Promise<boolean> {
    const batch = await this.#source.events(limit);
    const { events } = batch;
    this.#batches += 1;
    if (events.length === 0) return batch.more;
    const result = await this.#store.ingest(this.#chainId, events, { mayOpen: this.#o.mayOpen });
    this.#events += result.applied;
    this.#pending.push(...result.ended);
    this.#readSeq = events[events.length - 1]!.seq as number;
    this.#unshown.push(...events);
    if (result.refused !== null) {
      const opening = events.find((ev) => ev.seq === result.refused!.seq)!;
      await this.#refuse(result.refused, false, opening.tick as number);
    }
    return true;
  }

  /**
   * The check right before a stored opening is shown. Null: all that is stored may be shown. Otherwise
   * an opening was refused, now or before: what to wait for.
   */
  #withdrawal(): Promise<void> | null {
    if (this.#between !== null) return Promise.resolve();
    const openings = this.#unshown.filter((ev) => ev.type === "round.betting");
    const reason = openings.length === 0 ? null : this.#mayNotOpen();
    if (reason === null) return null;
    // Two unshown openings: a poll that took longer than a round. Nothing is shown any more.
    if (openings.length > 1) throw new PersistenceError("openings-behind");
    const { round, seq, tick } = openings[0] as { round: number; seq: number; tick: number };
    return this.#refuse({ chainRound: round, seq, reason }, true, tick);
  }

  #mayNotOpen(): string | null {
    try {
      return this.#o.mayOpen();
    } catch {
      return "check-failed";
    }
  }

  async #refuse(
    { chainRound, seq, reason }: RefusedOpening,
    stored: boolean,
    tick: number,
  ): Promise<void> {
    const rest = this.#unshown.filter((ev) => (ev.seq as number) >= seq);
    this.#unshown = this.#unshown.filter((ev) => (ev.seq as number) < seq);
    this.#refusal = Object.freeze({ chainRound, reason, stored });
    this.#between = Object.freeze({
      snapshot: Object.freeze({
        schema: "aquadive.scheduler.snapshot",
        version: 1,
        state: "running",
        tick,
        // The broadcaster may be past the opening already: the gate cuts what it sends.
        lastSeq: Math.max(seq - 1, this.#shownSeq),
        lastRound: chainRound - 1,
        round: null,
        halting: null,
        halted: null,
      }),
    });
    try {
      this.#o.onRefused?.(this.#refusal);
    } catch {
      // a failing listener must not leave the round open
    }
    await this.#store.refuseOpening(this.#chainId, chainRound, reason);
    if (!stored) await this.#pass(rest);
  }

  /** Records that events of the refused round, and the scheduler's end, went by. */
  async #pass(events: readonly PublicEvent[]): Promise<void> {
    const withheldFrom = this.#refusal!.chainRound;
    const result = await this.#store.ingest(this.#chainId, events, { withheldFrom });
    this.#events += result.applied;
  }

  /** One step after a refusal: the reveals still due, then the scheduler's stop and its halt. */
  async #windDown(): Promise<void> {
    if (this.#withdrawing !== null) await this.#withdrawing;
    await this.#pumpReveal();
    if (this.#pending.length === 0 && !this.#stopSent) {
      this.#stopSent = true;
      await this.#source.stop();
    }
    const { events } = await this.#source.events();
    this.#batches += 1;
    if (events.length > 0) await this.#pass(events);
  }

  /** At most one reveal lookup per batch (the oldest pending round). */
  async #pumpReveal(): Promise<void> {
    const next = this.#pending[0];
    if (next === undefined) return;
    const lookup = await this.#source.reveal(next.chainRound);
    if (lookup.status === "revealed" && lookup.record !== null) {
      await this.#store.recordReveal(this.#chainId, lookup.record);
      this.#pending.shift();
      this.#revealed += 1;
    } else if (lookup.status === "expired" || lookup.status === "unavailable") {
      await this.#store.markRevealLost(this.#chainId, next.chainRound, lookup.status);
      this.#pending.shift();
      this.#lost += 1;
    }
    // `pending` / `not-ended`: not released yet; asked again with the next batch.
  }
}

/** Wraps a frame listener so that each frame is sent only while the lease allows publishing. */
export function gateFrames(
  lease: LeaseKeeper,
  listener: (frame: string) => void,
): (frame: string) => void {
  return (frame) => {
    if (lease.canPublish()) listener(frame);
  };
}
