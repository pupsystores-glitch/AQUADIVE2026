// Spectator runtime (OD-18.7): the network counterpart of the engine + EngineDriver pair that the
// Classic session drives. PLAY MONEY ONLY; LOOPBACK DEVELOPMENT ONLY.
//
// It owns one connection and one SpectatorReplica. `protocol: "v0"` (default) is the development
// channel, whose frames go to the replica as they are. `protocol: "v1"` (P8-6) is the draft protocol
// v1: a V1Timeline turns its messages into the replica's frames and keeps what the server published
// (`status().server`) apart from what is drawn (`status().visual`). It runs its own rAF loop with
// the same sink contract as EngineDriver (frame(RenderState, RenderTime), then sync(EnginePublicState)), so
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
import type { SpectatorProtocol } from "./net-flag";
import { V1Connection, type V1ConnectionCounters, type V1SocketLike } from "./v1-connection";
import { V1Timeline, type RoundHistory, type ServerView } from "./v1-timeline";

/** What is drawn now. Derived by the client for display only; never sent and never a result. */
export interface VisualView {
  readonly phase: EnginePublicState["phase"];
  readonly multiplier: number;
  readonly boost: number;
  readonly depth: number;
  /** False: boosts of this round were missed, or none is drawn yet. */
  readonly exact: boolean;
}

export interface SpectatorStatus {
  readonly protocol: SpectatorProtocol;
  readonly connection: ConnectionStatus;
  readonly counters: ConnectionCounters | V1ConnectionCounters;
  readonly replica: ReplicaDiagnostics;
  /** Protocol v1 only: what the server published, copied. */
  readonly server: ServerView | null;
  readonly visual: VisualView;
}

export interface SpectatorRuntimeOptions {
  readonly url: string;
  readonly protocol?: SpectatorProtocol;
  /** Test seams. A v1 socket must be able to send. */
  readonly createSocket?: (url: string) => SocketLike;
  readonly now?: () => number;
}

export class SpectatorRuntime {
  readonly replica = new SpectatorReplica();
  readonly #connection: SpectateConnection | V1Connection;
  readonly #timeline: V1Timeline | null;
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
    if (options.protocol === "v1") {
      const timeline = new V1Timeline((f, at, resync) => this.replica.ingest(f, at, resync));
      this.#timeline = timeline;
      this.#connection = new V1Connection({
        url: options.url,
        consumer: timeline,
        createSocket: options.createSocket as ((url: string) => V1SocketLike) | undefined,
        now: this.#now,
        onStatus: () => this.#notify(),
      });
      return;
    }
    this.#timeline = null;
    this.#connection = new SpectateConnection({
      url: options.url,
      createSocket: options.createSocket,
      now: this.#now,
      onFrame: (frame, at, resync) => this.replica.ingest(frame, at, resync),
      onStatus: () => this.#notify(),
    });
  }

  /** Protocol v1 only: the server's completed rounds (v0 does not publish them: null). */
  get history(): RoundHistory | null {
    return this.#timeline?.history ?? null;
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
    const replica = this.replica.diagnostics();
    const shown = this.replica.getPublicState();
    return {
      protocol: this.#timeline === null ? "v0" : "v1",
      connection: this.#connection.status,
      counters: this.#connection.counters,
      replica,
      server: this.#timeline?.view() ?? null,
      visual: {
        phase: shown.phase,
        multiplier: shown.multiplier,
        boost: shown.boost,
        depth: this.replica.getRenderState().worldY,
        exact: replica.exact,
      },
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
    const now = this.#now();
    this.#timeline?.pump(now);
    this.replica.advance((ts - last) / 1000, now);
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
