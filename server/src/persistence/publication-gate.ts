// Publication gate at the output boundary (P8-7 final safety closure, owner directive OD-18.10,
// Decision 2). PLAY MONEY ONLY; LOOPBACK DEVELOPMENT ONLY.
//
// Every frame of authoritative game state on its way to a socket passes this gate. A frame is
// handed to its socket ONLY after an ownership proof that was SENT AFTER the frame was queued:
//
//   1. `wrap(listener)` returns the listener the broadcaster calls; it only QUEUES the frame
//      (nothing reaches a socket from there);
//   2. the pump takes the queue's current tail, then sends ONE confirmation to PostgreSQL
//      (LeaseKeeper.confirm: an UPDATE of the lease row that matches only this holder, this epoch
//      and an unexpired lease, and bumps `renewals`);
//   3. when the confirmation's reply arrives, in ONE synchronous turn (no await): the gate checks
//      that the reply matched, that the lease is still held before both local deadlines
//      (monotonic and wall, and the two clocks advanced alike; LeaseKeeper.canPublish), that the
//      reply came back within `fenceAfterMs` of the send on the local monotonic clock, and then
//      hands every frame up to that tail to its listener, re-checking canPublish() before each.
//
// Anything else REVOKES the gate for good (fail closed): a refused or failed confirmation
// (ambiguous ownership, database unavailable), a lost lease (deadline passed, clock discontinuity,
// database fence), a reply slower than fenceAfterMs, a queue the database cannot keep up with, or
// `revoke()` from the caller. Revoking drops every queued frame unsent, calls `onRevoked` once
// (the caller destroys its sockets there, discarding bytes still buffered in the process) and then
// ends the lease locally (LeaseKeeper.revoke). `close()` is the PLANNED end (drain): it drops
// nothing that was confirmed, stops accepting frames and leaves the lease alone, so that the
// holder can still release it — after publishing has stopped.
//
// Linearization point. The publication authority of frame f is the COMMIT of its confirmation
// C(f) in PostgreSQL. A standby takes over only (a) after the lease was released by this holder,
// which happens after the gate is closed, or (b) after it has seen the SAME (epoch, renewals) for
// ttlMs on its own monotonic clock — C(f) changes `renewals`, so every takeover lies more than
// ttlMs (standby clock) after C(f). f is written in the turn that processes C(f)'s reply, and only
// if that reply arrived within fenceAfterMs (< ttlMs) of the send on this holder's monotonic
// clock. A frame can therefore reach a socket after a takeover only if this process is frozen for
// more than ttlMs − fenceAfterMs inside that one synchronous turn AND its monotonic and wall
// clocks were frozen with it (otherwise canPublish() refuses the next frame and the next turn).
// That residual — a hypervisor pause that also stops the guest's clocks, landing inside one
// synchronous turn — cannot be closed inside the process; it is an infrastructure assumption
// (server README §24.2).
//
// Openings (P8-9 D-6; README §43.10). A round is PUBLISHED when the first frame with its
// `round.betting` is handed to a listener. That is decided once per round, for all listeners, in the
// turn that hands it over: after the confirmation the gate checks the lease and asks `mayPublish()`,
// both synchronous, and nothing is awaited between the answers and the hand-over. All frames of one
// broadcast are queued in one turn and the pump starts after it, so one turn also delivers them all.
// While the opening waits, `mayPublish()` is asked in every turn of the event loop as well: evidence
// that went and came back meanwhile has still withdrawn it.
//
// A withdrawn opening is final, and so is the end of openings for this gate. From then on nothing with
// a sequence number from that opening on leaves, whatever is queued now or later, `join` frames
// included: such a frame carries only the events before the opening (the previous round's end and its
// disclosures) and the state between the two rounds. A published round plays on, whatever the evidence
// says later. `witness` must be subscribed as well: it queues openings, and nothing else, for nobody,
// so that a round is decided also while nobody watches.
//
// Apart from a withdrawal the gate never changes a frame; it never changes the order or the listener
// set (the M1 spectator broadcaster and route stay byte-for-byte unchanged). It adds one database round
// trip of latency per batch.

import { encodeUpdate, type SpectateState, type SpectateUpdate } from "../gateway/spectate/frames";
import type { LostReason } from "./lease";

/** The parts of LeaseKeeper the gate uses (structural, so tests can drive races precisely). */
export interface GateLease {
  readonly fenceAfterMs: number;
  readonly state: string;
  canPublish(): boolean;
  confirm(): Promise<boolean>;
  revoke(reason?: LostReason): void;
}

/** A round's `round.betting`, as a frame carries it. */
export interface GateOpening {
  /** The scheduler's round number within the chain, and the event's sequence and tick. */
  readonly chainRound: number;
  readonly seq: number;
  readonly tick: number;
}

/** Whose openings they are (FencedRoundSource.publication). All synchronous. */
export interface GateOpenings {
  /** Null, or a fixed word why no round may be published now. No query. */
  mayPublish(): string | null;
  published(chainRound: number): void;
  /** Called at once and only once: this opening will never be sent. */
  withheld(opening: GateOpening, reason: string): void;
}

export type GateState = "open" | "closed" | "revoked";

export type RevokeReason =
  | "confirm-refused"
  | "confirm-failed"
  | "confirm-late"
  | "queue-overflow"
  | "lease-lost"
  /** Not a frame of the broadcaster, a round without its opening, or two undecided ones. */
  | "frame-unexpected"
  | "caller";

export interface PublicationGateOptions {
  /** Monotonic clock in ms (default performance.now). */
  readonly now?: () => number;
  /** Most frames queued; more revokes the gate (default 4,096). */
  readonly maxQueued?: number;
  /** Called once, synchronously, when the gate is revoked (before the lease is ended). */
  readonly onRevoked?: (reason: RevokeReason) => void;
}

export interface GateStats {
  readonly state: GateState;
  readonly revokeReason: RevokeReason | null;
  readonly confirmations: number;
  readonly delivered: number;
  readonly dropped: number;
  readonly queued: number;
  /** The last round whose opening was handed over (0: none), and the one that never will be. */
  readonly published: number;
  readonly withheld: number | null;
}

type Listener = (frame: string) => void;

interface Entry {
  readonly seq: number;
  readonly listener: Listener;
  readonly frame: string;
}

/** What the gate reads of a frame. */
interface Shown {
  readonly update: SpectateUpdate;
  readonly openings: readonly GateOpening[];
  /** The highest round it shows (0: none). */
  readonly round: number;
}

const count = (v: unknown): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new Error("frame");
  return v;
};
function read(frame: string): Shown {
  const update = JSON.parse(frame) as SpectateUpdate;
  count(update.state.lastSeq);
  const openings = update.events
    .filter((ev) => ev.type === "round.betting")
    .map(({ round, seq, tick }) => ({
      ...{ chainRound: count(round), seq: count(seq), tick: count(tick) },
    }));
  const shown = update.state.round === null ? 0 : count(update.state.round.number);
  return { update, openings, round: Math.max(shown, ...openings.map((o) => o.chainRound)) };
}

export class PublicationGate {
  readonly #lease: GateLease;
  readonly #openings: GateOpenings;
  readonly #now: () => number;
  readonly #maxQueued: number;
  readonly #onRevoked: ((reason: RevokeReason) => void) | undefined;
  #state: GateState = "open";
  #reason: RevokeReason | null = null;
  readonly #queue: Entry[] = [];
  #seq = 0;
  #pumping: Promise<void> | null = null;
  #confirmations = 0;
  #delivered = 0;
  #dropped = 0;
  #published = 0;
  /** The opening queued and not decided yet. */
  #waiting: GateOpening | null = null;
  /** After a withdrawal: the opening, and the state before it. Final. */
  #cut: { readonly opening: GateOpening; readonly state: SpectateState } | null = null;
  /** The last frame read (every listener gets the same one). */
  #last: { readonly frame: string; readonly shown: Shown } | null = null;

  constructor(lease: GateLease, openings: GateOpenings, options: PublicationGateOptions = {}) {
    if (typeof openings?.mayPublish !== "function") throw new TypeError("no-admission-check");
    this.#lease = lease;
    this.#openings = openings;
    this.#now = options.now ?? (() => performance.now());
    const max = options.maxQueued ?? 4096;
    if (!Number.isSafeInteger(max) || max < 1) throw new RangeError("maxQueued");
    this.#maxQueued = max;
    this.#onRevoked = options.onRevoked;
  }

  get state(): GateState {
    return this.#state;
  }

  stats(): GateStats {
    return Object.freeze({
      state: this.#state,
      revokeReason: this.#reason,
      confirmations: this.#confirmations,
      delivered: this.#delivered,
      dropped: this.#dropped,
      queued: this.#queue.length,
      published: this.#published,
      withheld: this.#cut?.opening.chainRound ?? null,
    });
  }

  /** The listener to give the broadcaster in place of `listener`: it only queues. */
  wrap(listener: Listener): Listener {
    return (frame) => this.#offer(listener, frame);
  }

  /** To be subscribed too, before the first frame (see the file comment). Sends nothing. */
  readonly witness: Listener = (frame) => {
    const shown = this.#read(frame);
    if (shown === null || this.#undecided(shown).length > 0) this.#offer(() => undefined, frame);
  };

  /** Fail closed for good: queued frames dropped unsent, sockets destroyed, lease ended. */
  revoke(reason: RevokeReason = "caller"): void {
    if (this.#state === "revoked") return;
    const wasOpen = this.#state === "open";
    this.#state = "revoked";
    this.#reason = reason;
    this.#dropped += this.#queue.length;
    this.#queue.length = 0;
    try {
      this.#onRevoked?.(reason);
    } catch {
      // a failing callback cannot reopen the gate
    }
    // A planned close already handed publishing back; the lease is then the caller's to release.
    if (wasOpen) this.#lease.revoke("publication-unconfirmed");
  }

  /**
   * Planned end (drain): waits — bounded by `waitMs` — until the frames queued so far are
   * confirmed and delivered (or dropped by a revoke), then accepts nothing more. The lease is left
   * as it is. Frames still unconfirmed after the wait are dropped unsent.
   */
  async close(waitMs = 2_000): Promise<void> {
    const t0 = this.#now();
    while (
      this.#state === "open" &&
      (this.#pumping !== null || this.#queue.length > 0) &&
      this.#now() - t0 < waitMs
    ) {
      await (this.#pumping ?? new Promise((r) => setTimeout(r, 1)));
    }
    if (this.#state !== "open") return;
    this.#state = "closed";
    this.#dropped += this.#queue.length;
    this.#queue.length = 0;
  }

  /** Resolves once the pump is idle (tests). */
  async idle(): Promise<void> {
    while (this.#pumping !== null) await this.#pumping;
  }

  #offer(listener: Listener, frame: string): void {
    if (this.#state !== "open") {
      this.#dropped += 1;
      return;
    }
    if (this.#queue.length >= this.#maxQueued) {
      this.#dropped += 1;
      return this.revoke("queue-overflow"); // the database cannot keep up: fail closed
    }
    const shown = this.#read(frame);
    const undecided = shown === null ? [] : this.#undecided(shown);
    // Unreadable; two openings at once (a poll that took longer than a round); or a round whose
    // opening never came by.
    if (
      shown === null ||
      undecided.length > 1 ||
      (this.#waiting !== null && undecided[0] && undecided[0].seq !== this.#waiting.seq) ||
      (this.#cut === null &&
        shown.round > Math.max(this.#published, (undecided[0] ?? this.#waiting)?.chainRound ?? 0))
    ) {
      this.#dropped += 1;
      return this.revoke("frame-unexpected");
    }
    const opening = undecided[0];
    if (opening !== undefined && this.#waiting === null) {
      this.#waiting = opening;
      setImmediate(() => this.#watch(opening));
    }
    this.#queue.push({ seq: ++this.#seq, listener, frame });
    if (this.#pumping === null) {
      // An opening: only after this turn, when it is queued for every listener.
      const pump =
        opening === undefined ? this.#pump() : Promise.resolve().then(() => this.#pump());
      this.#pumping = pump.finally(() => {
        this.#pumping = null;
      });
    }
  }

  /** Null: not a frame of the broadcaster. */
  #read(frame: string): Shown | null {
    if (this.#last?.frame !== frame) {
      try {
        this.#last = { frame, shown: read(frame) };
      } catch {
        return null;
      }
    }
    return this.#last!.shown;
  }

  #undecided(shown: Shown): readonly GateOpening[] {
    if (this.#cut !== null) return [];
    return shown.openings.filter((o) => o.chainRound > this.#published);
  }

  #mayNotPublish(): string | null {
    try {
      return this.#openings.mayPublish();
    } catch {
      return "check-failed";
    }
  }

  /** Once per turn of the event loop while the opening waits: any lapse of the evidence is final. */
  #watch(opening: GateOpening): void {
    if (this.#state !== "open" || this.#waiting !== opening) return;
    const reason = this.#mayNotPublish();
    if (reason !== null) this.#withhold(opening, reason);
    else setImmediate(() => this.#watch(opening));
  }

  #withhold(opening: GateOpening, reason: string): void {
    this.#waiting = null;
    this.#cut = Object.freeze({
      opening,
      state: Object.freeze({
        ...{ state: "running", tick: opening.tick, lastSeq: opening.seq - 1 },
        ...{ lastRound: opening.chainRound - 1, round: null, halting: null, halted: null },
      }),
    });
    try {
      this.#openings.withheld(opening, reason);
    } catch {
      // nothing it does can bring the round back
    }
  }

  /** What may leave of a queued frame, now. Decides the opening if the frame is the first with it. */
  #release(frame: string): string {
    const shown = this.#read(frame)!; // read before, when it was queued
    const opening = this.#undecided(shown)[0];
    if (opening !== undefined) {
      const reason = this.#mayNotPublish();
      if (reason === null) {
        this.#waiting = null;
        this.#published = opening.chainRound;
      } else this.#withhold(opening, reason);
    }
    const cut = this.#cut;
    const { events, state, join } = shown.update;
    if (cut === null || state.lastSeq < cut.opening.seq) return frame;
    return encodeUpdate(
      events.filter((ev) => ev.seq < cut.opening.seq),
      cut.state,
      join,
    );
  }

  async #pump(): Promise<void> {
    while (this.#state === "open" && this.#queue.length > 0) {
      if (!this.#lease.canPublish()) return this.revoke("lease-lost");
      // Every frame up to `upto` was queued BEFORE the confirmation below is sent.
      const upto = this.#queue[this.#queue.length - 1]!.seq;
      const sentAt = this.#now();
      let ok: boolean;
      try {
        ok = await this.#lease.confirm();
      } catch {
        ok = false;
      }
      this.#confirmations += 1;
      // ---- From here to the end of the delivery: ONE synchronous turn (no await). ----
      if (this.#state !== "open") return;
      if (!ok) {
        return this.revoke(this.#lease.state === "held" ? "confirm-failed" : "confirm-refused");
      }
      if (this.#now() - sentAt >= this.#lease.fenceAfterMs) return this.revoke("confirm-late");
      while (this.#queue.length > 0 && this.#queue[0]!.seq <= upto) {
        if (!this.#lease.canPublish()) return this.revoke("lease-lost");
        const published = this.#published;
        const frame = this.#release(this.#queue[0]!.frame);
        if (this.#queue.length === 0) return; // revoked by whoever was told of a withdrawal
        const e = this.#queue.shift()!;
        try {
          e.listener(frame);
          this.#delivered += 1;
        } catch {
          // one failing socket never blocks the others (the route closes it)
        }
        if (this.#published !== published) this.#openings.published(this.#published);
      }
    }
  }
}
