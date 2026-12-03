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
// The gate never changes a frame, its order or its listener set (the M1 spectator broadcaster and
// route stay byte-for-byte unchanged); it adds one database round trip of latency per batch.

import type { LostReason } from "./lease";

/** The parts of LeaseKeeper the gate uses (structural, so tests can drive races precisely). */
export interface GateLease {
  readonly fenceAfterMs: number;
  readonly state: string;
  canPublish(): boolean;
  confirm(): Promise<boolean>;
  revoke(reason?: LostReason): void;
}

export type GateState = "open" | "closed" | "revoked";

export type RevokeReason =
  | "confirm-refused"
  | "confirm-failed"
  | "confirm-late"
  | "queue-overflow"
  | "lease-lost"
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
}

type Listener = (frame: string) => void;

interface Entry {
  readonly seq: number;
  readonly listener: Listener;
  readonly frame: string;
}

export class PublicationGate {
  readonly #lease: GateLease;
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

  constructor(lease: GateLease, options: PublicationGateOptions = {}) {
    this.#lease = lease;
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
    });
  }

  /** The listener to give the broadcaster in place of `listener`: it only queues. */
  wrap(listener: Listener): Listener {
    return (frame) => this.#offer(listener, frame);
  }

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
    this.#queue.push({ seq: ++this.#seq, listener, frame });
    if (this.#pumping === null) {
      this.#pumping = this.#pump().finally(() => {
        this.#pumping = null;
      });
    }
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
        const e = this.#queue.shift()!;
        try {
          e.listener(e.frame);
          this.#delivered += 1;
        } catch {
          // one failing socket never blocks the others (the route closes it)
        }
      }
    }
  }
}
