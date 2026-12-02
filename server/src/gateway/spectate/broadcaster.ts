// Development spectator broadcaster (P8-5 increment, OD-18.6). PLAY MONEY ONLY; LOOPBACK
// DEVELOPMENT ONLY.
//
// Polls ONE public round source (structurally the Authority relay's public reads: `snapshot()` and
// `events()`; this module never imports the Authority) at a fixed cadence and sends every
// subscriber the same frame:
//
// - each poll takes the public snapshot first, then reads events until the relay's cursor has
//   reached the snapshot's `lastSeq`; the frame carries exactly the events up to that sequence
//   (later ones wait for the next frame), so a frame's events and state always agree;
// - one frame per poll, whatever the round does (docs/09 §11.5: the cadence carries no
//   information about the crash); polls never overlap (a slow poll makes the next slot join the
//   one in flight, never queue another);
// - a new subscriber immediately receives the latest state as a `join` frame (mid-round join and
//   reconnect, docs/09 §13.2) and then the shared stream;
// - fail closed: a source error or a refused frame stops the broadcaster for good (`failed`),
//   calls `onFailure` once and sends nothing more. Nothing is retried.

import {
  buildEvent,
  buildState,
  encodeUpdate,
  SpectateFrameError,
  type SpectateEvent,
  type SpectateState,
} from "./frames";

/** The public reads the broadcaster needs (the Authority relay has exactly these). */
export interface SpectateSource {
  snapshot(): Promise<{ readonly snapshot: Readonly<Record<string, unknown>> }>;
  events(limit?: number): Promise<{
    readonly events: readonly Readonly<Record<string, unknown>>[];
    readonly more: boolean;
  }>;
}

export type SpectateListener = (frame: string) => void;
export type BroadcasterState = "idle" | "running" | "stopped" | "failed";

export interface BroadcasterOptions {
  /** Poll period (default 100 ms = 10 Hz, the docs/09 §8.6 `round.sync` default). */
  readonly intervalMs?: number;
  /** Event reads per poll before the poll gives up waiting for the snapshot's sequence. */
  readonly maxReadsPerPoll?: number;
  readonly onFailure?: (reason: string) => void;
}

export const DEFAULT_INTERVAL_MS = 100;
const MIN_INTERVAL_MS = 20;
const EVENT_LIMIT = 256;
const DEFAULT_MAX_READS = 16;

export class SpectateBroadcaster {
  readonly #source: SpectateSource;
  readonly #intervalMs: number;
  readonly #maxReads: number;
  readonly #onFailure: ((reason: string) => void) | undefined;
  readonly #listeners = new Set<SpectateListener>();
  #state: BroadcasterState = "idle";
  #timer: ReturnType<typeof setInterval> | null = null;
  #inflight: Promise<void> | null = null;
  #latest: SpectateState | null = null;
  /** Events read past the last snapshot's sequence, held for the next frame. */
  #held: SpectateEvent[] = [];
  #lastSeq = 0;
  #frames = 0;

  constructor(source: SpectateSource, options: BroadcasterOptions = {}) {
    const interval = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    if (!Number.isSafeInteger(interval) || interval < MIN_INTERVAL_MS) {
      throw new RangeError("intervalMs");
    }
    this.#source = source;
    this.#intervalMs = interval;
    this.#maxReads = options.maxReadsPerPoll ?? DEFAULT_MAX_READS;
    this.#onFailure = options.onFailure;
  }

  get state(): BroadcasterState {
    return this.#state;
  }

  /** Frames broadcast so far. */
  get frames(): number {
    return this.#frames;
  }

  get subscribers(): number {
    return this.#listeners.size;
  }

  /** The latest public state broadcast (null before the first frame). */
  get latest(): SpectateState | null {
    return this.#latest;
  }

  start(): void {
    if (this.#state !== "idle") throw new Error(`broadcaster ${this.#state}`);
    this.#state = "running";
    this.#timer = setInterval(() => void this.poll(), this.#intervalMs);
    void this.poll();
  }

  /** Stops for good; subscribers stay registered but receive nothing more. */
  stop(): void {
    if (this.#state === "running" || this.#state === "idle") this.#state = "stopped";
    this.#clearTimer();
  }

  /** Adds a listener; it first receives the latest state as a `join` frame. */
  subscribe(listener: SpectateListener): () => void {
    this.#listeners.add(listener);
    if (this.#latest !== null && this.#state === "running") {
      listener(encodeUpdate([], this.#latest, true));
    }
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** One poll (the timer calls it; tests may too); joins a poll in flight. Never throws. */
  poll(): Promise<void> {
    if (this.#state !== "running") return Promise.resolve();
    if (this.#inflight === null) {
      this.#inflight = this.#pollOnce().finally(() => {
        this.#inflight = null;
      });
    }
    return this.#inflight;
  }

  async #pollOnce(): Promise<void> {
    try {
      const { snapshot } = await this.#source.snapshot();
      const state = buildState(snapshot);
      const events = await this.#eventsUpTo(state.lastSeq);
      if (this.#state !== "running") return;
      if (events === null) return this.#fail("events-behind-snapshot");
      const frame = encodeUpdate(events, state, false);
      this.#latest = state;
      this.#frames += 1;
      for (const listener of [...this.#listeners]) {
        try {
          listener(frame);
        } catch {
          this.#listeners.delete(listener);
        }
      }
    } catch (error) {
      this.#fail(error instanceof SpectateFrameError ? error.reason : "source-failed");
    }
  }

  /** The events with seq ≤ `lastSeq` not yet sent, in order (null if the source fell behind). */
  async #eventsUpTo(lastSeq: number): Promise<SpectateEvent[] | null> {
    if (lastSeq < this.#lastSeq) throw new SpectateFrameError("snapshot-behind");
    let reads = 0;
    while (this.#highest() < lastSeq) {
      if (reads++ >= this.#maxReads) return null;
      const batch = await this.#source.events(EVENT_LIMIT);
      for (const raw of batch.events) {
        const event = buildEvent(raw);
        if (event.seq !== this.#highest() + 1) throw new SpectateFrameError("event-sequence");
        this.#held.push(event);
      }
      if (batch.events.length === 0 && !batch.more) break;
    }
    if (this.#highest() < lastSeq) return null;
    const out = this.#held.filter((e) => e.seq <= lastSeq);
    this.#held = this.#held.filter((e) => e.seq > lastSeq);
    this.#lastSeq = lastSeq;
    return out;
  }

  #highest(): number {
    return this.#held.length > 0 ? this.#held[this.#held.length - 1]!.seq : this.#lastSeq;
  }

  #fail(reason: string): void {
    if (this.#state !== "running") return;
    this.#state = "failed";
    this.#clearTimer();
    this.#onFailure?.(reason);
  }

  #clearTimer(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }
}
