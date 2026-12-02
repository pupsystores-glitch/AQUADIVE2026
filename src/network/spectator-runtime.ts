// Spectator runtime (OD-18.7): the network counterpart of the engine + EngineDriver pair that the
// Classic session drives. PLAY MONEY ONLY; LOOPBACK DEVELOPMENT ONLY.
//
// It owns one SpectateConnection and one SpectatorReplica, and runs its own rAF loop with the same
// sink contract as EngineDriver (frame(RenderState, RenderTime), then sync(EnginePublicState)), so
// the session attaches the existing SceneRenderer, round store and audio host unchanged. The
// server is authoritative: the runtime accepts no command (spectator mode, no bets).
//
// The connection starts on the first attach (never at import: SSR-safe) and keeps running across
// detaches; `stop()` ends it.

import type { EngineDriverSink, EngineEventMap, EnginePublicState, EventBus } from "@/engine";
import {
  SpectateConnection,
  type ConnectionCounters,
  type ConnectionStatus,
  type SocketLike,
} from "./spectate-connection";
import { SpectatorReplica, type ReplicaDiagnostics } from "./spectate-replica";

export interface SpectatorStatus {
  readonly connection: ConnectionStatus;
  readonly counters: ConnectionCounters;
  readonly replica: ReplicaDiagnostics;
}

export interface SpectatorRuntimeOptions {
  readonly url: string;
  /** Test seams. */
  readonly createSocket?: (url: string) => SocketLike;
  readonly now?: () => number;
}

export class SpectatorRuntime {
  readonly replica = new SpectatorReplica();
  readonly #connection: SpectateConnection;
  readonly #now: () => number;
  readonly #listeners = new Set<() => void>();
  #sink: EngineDriverSink | null = null;
  #raf: number | null = null;
  #lastTs: number | null = null;
  #started = false;
  #statusVersion = 0;
  #lastNotify = 0;

  constructor(options: SpectatorRuntimeOptions) {
    this.#now = options.now ?? (() => performance.now());
    this.#connection = new SpectateConnection({
      url: options.url,
      createSocket: options.createSocket,
      now: this.#now,
      onFrame: (frame, at, resync) => this.replica.ingest(frame, at, resync),
      onStatus: () => this.#notify(),
    });
  }

  get events(): EventBus<EngineEventMap> {
    return this.replica.events;
  }

  getPublicState(): EnginePublicState {
    return this.replica.getPublicState();
  }

  /** Spectator mode: the server decides everything; no command is accepted. */
  submit(): void {}

  status(): SpectatorStatus {
    return {
      connection: this.#connection.status,
      counters: this.#connection.counters,
      replica: this.replica.diagnostics(),
    };
  }

  /** Status listeners (the dev badge): notified on connection changes and ~4 times a second. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  get statusVersion(): number {
    return this.#statusVersion;
  }

  attach(sink: EngineDriverSink): void {
    this.#sink = sink;
    if (!this.#started) {
      this.#started = true;
      this.#connection.start();
    }
    if (this.#raf === null) {
      this.#lastTs = null;
      this.#raf = requestAnimationFrame(this.#frame);
    }
  }

  detach(): void {
    this.#sink = null;
    this.#lastTs = null;
    if (this.#raf !== null) {
      cancelAnimationFrame(this.#raf);
      this.#raf = null;
    }
  }

  stop(): void {
    this.detach();
    this.#connection.stop();
  }

  /** One frame: advance the replica to the server clock, then the sink (EngineDriver order). */
  readonly #frame = (ts: number): void => {
    const last = this.#lastTs ?? ts;
    this.#lastTs = ts;
    this.replica.advance((ts - last) / 1000, this.#now());
    const sink = this.#sink;
    if (sink !== null) {
      sink.frame(this.replica.getRenderState(), this.replica.getRenderTime());
      sink.sync?.(this.replica.getPublicState());
    }
    if (ts - this.#lastNotify > 250) {
      this.#lastNotify = ts;
      this.#notify();
    }
    this.#raf = requestAnimationFrame(this.#frame);
  };

  #notify(): void {
    this.#statusVersion += 1;
    for (const l of [...this.#listeners]) {
      try {
        l();
      } catch {
        // presentation only
      }
    }
  }
}
