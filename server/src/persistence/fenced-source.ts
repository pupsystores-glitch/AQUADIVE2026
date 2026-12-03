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
// `gateFrames` adds the last, synchronous check right before each frame reaches a socket: a
// listener wrapper that drops the frame unless `canPublish()` (a frame built before a pause is not
// sent after it). It decides on the local clocks only; since OD-18.10 the development harness uses
// the stronger publication-gate.ts instead (a database ownership proof sent after each frame was
// queued). This module never imports the Authority (structural types only).

import type { SpectateSource } from "../gateway/spectate/broadcaster";
import type { LeaseKeeper } from "./lease";
import type { EndedRound, RoundStore } from "./round-store";

/** The Authority relay's reads this source needs (AuthorityRelay has exactly these). */
export interface AuthorityReads extends SpectateSource {
  reveal(round: number): Promise<{
    readonly round: number;
    readonly status: string;
    readonly record: Readonly<Record<string, unknown>> | null;
  }>;
}

export interface FencedSourceStats {
  readonly batches: number;
  readonly eventsPersisted: number;
  readonly revealsStored: number;
  readonly revealsLost: number;
  readonly pendingReveals: number;
}

export class FencedRoundSource implements SpectateSource {
  readonly #source: AuthorityReads;
  readonly #store: RoundStore;
  readonly #lease: LeaseKeeper;
  readonly #chainId: string;
  readonly #pending: EndedRound[] = [];
  #batches = 0;
  #events = 0;
  #revealed = 0;
  #lost = 0;

  constructor(source: AuthorityReads, store: RoundStore, lease: LeaseKeeper, chainId: string) {
    this.#source = source;
    this.#store = store;
    this.#lease = lease;
    this.#chainId = chainId;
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

  async snapshot(): Promise<{ readonly snapshot: Readonly<Record<string, unknown>> }> {
    this.#lease.assertPublish();
    const s = await this.#source.snapshot();
    // Reveals are released some ticks after a round's end, often while no new event arrives: ask
    // for a pending one at every poll.
    await this.#pumpReveal();
    this.#lease.assertPublish();
    return s;
  }

  async events(limit?: number): Promise<{
    readonly events: readonly Readonly<Record<string, unknown>>[];
    readonly more: boolean;
  }> {
    this.#lease.assertPublish();
    const batch = await this.#source.events(limit);
    const result = await this.#store.ingest(this.#chainId, batch.events);
    this.#batches += 1;
    this.#events += result.applied;
    this.#pending.push(...result.ended);
    await this.#pumpReveal();
    this.#lease.assertPublish();
    return batch;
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
