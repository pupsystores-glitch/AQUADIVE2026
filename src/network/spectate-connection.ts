// Spectator WebSocket client (OD-18.7). PLAY MONEY ONLY; LOOPBACK DEVELOPMENT ONLY.
//
// Connects to the development spectator channel (server/src/gateway/spectate/route.ts) and hands
// every valid frame to `onFrame`. The channel is send-only on the server: this client never sends
// anything (the server closes any socket that does).
//
// - Loopback only: the URL must be ws://127.0.0.1, ws://localhost or ws://[::1] with an explicit
//   port and the fixed path; anything else is refused at construction (owner directive OD-18.7).
// - Every frame goes through the strict decoder (spectate-wire.ts). A malformed frame, a gap or a
//   regression in the event sequence, a join frame mid-stream, a server tick going backwards or
//   two seconds without a frame (the server sends 10 a second) drops the socket and reconnects.
// - The first frame of every connection is a resynchronization (`resync: true`): the consumer
//   rebuilds from its state (the server sends its latest state as a `join` frame on connect).
// - Reconnect: exponential backoff 0.5 s → 8 s with jitter (docs/09 §13.1), reset by the first
//   valid frame of a connection. `stop()` ends it for good.

import { decodeFrame, type SpectateFrame } from "./spectate-wire";

const URL_RULE = /^ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):([1-9][0-9]{0,4})\/dev\/spectate\/ws$/;
export const BACKOFF_MIN_MS = 500;
export const BACKOFF_MAX_MS = 8000;
export const STALE_MS = 2000;
/** Client close code for a refused frame or sequence (application range 4000–4999). */
export const CLOSE_PROTOCOL = 4400;
export const CLOSE_STALE = 4408;

/** The part of the browser WebSocket the client uses. */
export interface SocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  close(code?: number, reason?: string): void;
}

export type ConnectionStatus = "idle" | "connecting" | "live" | "reconnecting" | "stopped";

export interface ConnectionCounters {
  readonly connects: number;
  readonly frames: number;
  readonly refused: number;
  readonly sequenceErrors: number;
  readonly stale: number;
  readonly lastRefusal: string | null;
}

export interface SpectateConnectionOptions {
  readonly url: string;
  readonly onFrame: (frame: SpectateFrame, receivedAtMs: number, resync: boolean) => void;
  readonly onStatus?: (status: ConnectionStatus) => void;
  /** Test seams. Defaults: the browser WebSocket, performance.now, timers, Math.random. */
  readonly createSocket?: (url: string) => SocketLike;
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly random?: () => number;
}

/** True iff `url` is an allowed loopback spectator URL. */
export function isLoopbackSpectateUrl(url: string): boolean {
  const m = URL_RULE.exec(url);
  return m !== null && Number(m[2]) <= 65535;
}

export class SpectateConnection {
  readonly #o: Required<Omit<SpectateConnectionOptions, "onStatus">> &
    Pick<SpectateConnectionOptions, "onStatus">;
  #socket: SocketLike | null = null;
  #status: ConnectionStatus = "idle";
  #attempt = 0;
  #retryTimer: unknown = null;
  #staleTimer: unknown = null;
  /** Per connection: the next expected event sequence and the last server tick. */
  #synced = false;
  #lastSeq = 0;
  #lastTick = -1;
  #counters = { connects: 0, frames: 0, refused: 0, sequenceErrors: 0, stale: 0 };
  #lastRefusal: string | null = null;

  constructor(options: SpectateConnectionOptions) {
    if (!isLoopbackSpectateUrl(options.url)) throw new Error("spectator URL must be loopback");
    this.#o = {
      url: options.url,
      onFrame: options.onFrame,
      onStatus: options.onStatus,
      createSocket: options.createSocket ?? ((u) => new WebSocket(u) as unknown as SocketLike),
      now: options.now ?? (() => performance.now()),
      setTimer: options.setTimer ?? ((fn, ms) => setTimeout(fn, ms)),
      clearTimer: options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)),
      random: options.random ?? Math.random,
    };
  }

  get status(): ConnectionStatus {
    return this.#status;
  }

  get counters(): ConnectionCounters {
    return { ...this.#counters, lastRefusal: this.#lastRefusal };
  }

  start(): void {
    if (this.#status !== "idle") return;
    this.#open();
  }

  stop(): void {
    this.#setStatus("stopped");
    this.#clear(this.#retryTimer);
    this.#clear(this.#staleTimer);
    this.#retryTimer = this.#staleTimer = null;
    const s = this.#socket;
    this.#socket = null;
    if (s !== null) {
      detach(s);
      try {
        s.close(1000, "client stop");
      } catch {
        // already closed
      }
    }
  }

  #open(): void {
    if (this.#status === "stopped") return;
    this.#setStatus(this.#counters.connects === 0 ? "connecting" : "reconnecting");
    this.#synced = false;
    this.#lastSeq = 0;
    this.#lastTick = -1;
    let socket: SocketLike;
    try {
      socket = this.#o.createSocket(this.#o.url);
    } catch {
      this.#scheduleRetry();
      return;
    }
    this.#socket = socket;
    this.#counters.connects += 1;
    socket.onopen = () => this.#armStale();
    socket.onmessage = (ev) => this.#message(socket, ev.data);
    socket.onerror = () => {
      // onclose follows
    };
    socket.onclose = () => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      this.#scheduleRetry();
    };
    this.#armStale();
  }

  #message(socket: SocketLike, data: unknown): void {
    if (this.#socket !== socket || this.#status === "stopped") return;
    const at = this.#o.now();
    const decoded = decodeFrame(data);
    if (!decoded.ok) return this.#drop(socket, decoded.reason, false);
    const frame = decoded.frame;
    const s = frame.state;
    const resync = !this.#synced;
    if (!resync) {
      if (frame.join) return this.#drop(socket, "join-mid-stream", true);
      const first = frame.events[0];
      if (first !== undefined && first.seq !== this.#lastSeq + 1) {
        return this.#drop(socket, "event-gap", true);
      }
      if (first === undefined && s.lastSeq !== this.#lastSeq) {
        return this.#drop(socket, "seq-without-events", true);
      }
      if (s.tick < this.#lastTick) return this.#drop(socket, "tick-regressed", true);
    }
    this.#synced = true;
    this.#lastSeq = s.lastSeq;
    this.#lastTick = s.tick;
    this.#attempt = 0;
    this.#counters.frames += 1;
    if (this.#status !== "live") this.#setStatus("live");
    this.#armStale();
    try {
      this.#o.onFrame(frame, at, resync);
    } catch {
      // The consumer never breaks the connection.
    }
  }

  #drop(socket: SocketLike, reason: string, sequence: boolean): void {
    this.#counters.refused += 1;
    if (sequence) this.#counters.sequenceErrors += 1;
    this.#lastRefusal = reason;
    this.#closeAndRetry(socket, CLOSE_PROTOCOL, reason);
  }

  #closeAndRetry(socket: SocketLike, code: number, reason: string): void {
    if (this.#socket !== socket) return;
    this.#socket = null;
    detach(socket);
    try {
      socket.close(code, reason.slice(0, 64));
    } catch {
      // already closed
    }
    this.#scheduleRetry();
  }

  #armStale(): void {
    this.#clear(this.#staleTimer);
    const socket = this.#socket;
    this.#staleTimer = this.#o.setTimer(() => {
      this.#staleTimer = null;
      if (socket === null || this.#socket !== socket) return;
      this.#counters.stale += 1;
      this.#closeAndRetry(socket, CLOSE_STALE, "stale");
    }, STALE_MS);
  }

  #scheduleRetry(): void {
    if (this.#status === "stopped") return;
    this.#clear(this.#staleTimer);
    this.#staleTimer = null;
    this.#setStatus("reconnecting");
    const cap = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** this.#attempt);
    this.#attempt += 1;
    const delay = cap / 2 + (this.#o.random() * cap) / 2;
    this.#clear(this.#retryTimer);
    this.#retryTimer = this.#o.setTimer(() => {
      this.#retryTimer = null;
      this.#open();
    }, delay);
  }

  #clear(handle: unknown): void {
    if (handle !== null) this.#o.clearTimer(handle);
  }

  #setStatus(status: ConnectionStatus): void {
    if (this.#status === status) return;
    if (this.#status === "stopped") return;
    this.#status = status;
    try {
      this.#o.onStatus?.(status);
    } catch {
      // presentation only
    }
  }
}

function detach(s: SocketLike): void {
  s.onopen = s.onmessage = s.onerror = null;
  s.onclose = null;
}
