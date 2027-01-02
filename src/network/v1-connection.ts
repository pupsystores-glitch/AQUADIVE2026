// Protocol v1 spectator WebSocket client (P8-6). PLAY MONEY ONLY; LOOPBACK DEVELOPMENT ONLY. The
// protocol is a DRAFT; this client is not a release of it (S-3).
//
// - The URL must be exactly ws://127.0.0.1:<port>/ws.
// - Only `hello` and `sync.request` are ever sent, through one method (`#transmit`).
// - Every frame goes through the protocol's own decoder. A malformed frame, and every message about
//   bets, wallets, accounts or a player, closes the connection. Unknown types are skipped but keep
//   their place in the sequence.
// - Sequence: `seq` starts at 1 and rises by 1. After a gap, a duplicate or a message that
//   contradicts the known round, no further message is applied; ONE `sync.request` is sent and the
//   stream continues from its snapshot. Without an answer in 2 s, with an older snapshot, or when
//   this happens a third time within 10 s, the connection is replaced. So it is when the server
//   answers that it has no live round: that answer says nothing about the completed rounds that may
//   have been missed, and only the next `welcome` does.
// - Silence: how long the server may be silent depends on the phase (`consumer.dueAt`, 2 s beyond
//   it). Then the server is asked once; no answer replaces the connection. Without a live round it
//   is asked every 10 s, because nothing else would show that it is gone.
// - Reconnect: the v0 client's backoff, 0.5 s → 8 s with jitter, reset by the first round message.
// - A socket that was replaced can change nothing: its handlers are removed and every callback
//   checks that its socket is still the current one.

import {
  classifySeq,
  decodeServerFrame,
  encodeClientFrame,
  SUPPORTED_PROTOCOL,
  type ClientMessageInput,
  type PublicSnapshotV1,
  type ServerMessage,
} from "@/protocol";
import {
  BACKOFF_MAX_MS,
  BACKOFF_MIN_MS,
  CLOSE_PROTOCOL,
  CLOSE_STALE,
  type ConnectionCounters,
  type ConnectionStatus,
  type SocketLike,
} from "./spectate-connection";
import type { RoundMessage, SnapshotInfo } from "./v1-timeline";

const URL_RULE = /^ws:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/ws$/;
/** The server must open, welcome, and answer a `sync.request` within this time. */
export const ANSWER_MS = 2000;
/** How often a server without a live round is asked for one. */
export const PROBE_MS = 10_000;
/** More recoveries than this within the window replace the connection. */
export const MAX_RESYNCS = 2;
export const RESYNC_WINDOW_MS = 10_000;
/** The tick rate every tick constant of the client is made for. */
const TICK_HZ = 60;

export interface V1SocketLike extends SocketLike {
  send(data: string): void;
}

/** The only messages this client can send. */
type Outgoing = Extract<ClientMessageInput, { t: "hello" | "sync.request" }>;

export interface V1Consumer {
  /** The next message of the round; returns why it does not fit, or null. */
  message(m: RoundMessage, at: number): string | null;
  /** A full state (null: the server has no live round); returns the refusal, or null. */
  snapshot(s: PublicSnapshotV1 | null, at: number, info: SnapshotInfo): string | null;
  /** When the next message must have come at the latest; null: nothing is expected. */
  dueAt(): number | null;
}

export interface V1ConnectionCounters extends ConnectionCounters {
  /** `sync.request`s sent after a gap, a contradiction or silence. */
  readonly resyncs: number;
}

export interface V1ConnectionOptions {
  readonly url: string;
  readonly consumer: V1Consumer;
  readonly onStatus?: (status: ConnectionStatus) => void;
  /** Test seams. */
  readonly createSocket?: (url: string) => V1SocketLike;
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly random?: () => number;
  readonly newId?: () => string;
}

/** True iff `url` is the allowed loopback protocol v1 address. */
export function isLoopbackV1Url(url: string): boolean {
  const m = URL_RULE.exec(url);
  return m !== null && Number(m[1]) <= 65535;
}

const ROUND_TYPES: ReadonlySet<string> = new Set<RoundMessage["t"]>([
  "round.betting",
  "round.dive",
  "round.sync",
  "round.boost",
  "round.crashed",
  "round.impact",
  "round.bonus",
  "round.chests",
  "round.ended",
]);
const isRoundMessage = (m: ServerMessage): m is RoundMessage => ROUND_TYPES.has(m.t);

/** Bets, wallets, accounts and identities, known types and unknown ones alike. */
const PROHIBITED = /^(auth|bet|wallet|feed|account|ledger|payment|player|bonus\.pick)/;

interface Pending {
  readonly id: string;
  /** Messages were missed or skipped: only the snapshot restores the state. */
  lossy: boolean;
}

export class V1Connection {
  readonly #o: Required<Omit<V1ConnectionOptions, "onStatus">> &
    Pick<V1ConnectionOptions, "onStatus">;
  #socket: V1SocketLike | null = null;
  #status: ConnectionStatus = "idle";
  #attempt = 0;
  #retryTimer: unknown = null;
  #watchTimer: unknown = null;
  /** Per connection. */
  #helloId = "";
  #welcomed = false;
  #lastSeq: number | null = null;
  #pending: Pending | null = null;
  #recoveries: number[] = [];
  #counters = { connects: 0, frames: 0, refused: 0, sequenceErrors: 0, stale: 0, resyncs: 0 };
  #lastRefusal: string | null = null;

  constructor(options: V1ConnectionOptions) {
    if (!isLoopbackV1Url(options.url)) throw new Error("protocol v1 URL must be loopback");
    this.#o = {
      url: options.url,
      consumer: options.consumer,
      onStatus: options.onStatus,
      createSocket: options.createSocket ?? ((u) => new WebSocket(u) as unknown as V1SocketLike),
      now: options.now ?? (() => performance.now()),
      setTimer: options.setTimer ?? ((fn, ms) => setTimeout(fn, ms)),
      clearTimer: options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)),
      random: options.random ?? Math.random,
      newId: options.newId ?? (() => crypto.randomUUID()),
    };
  }

  get status(): ConnectionStatus {
    return this.#status;
  }

  get counters(): V1ConnectionCounters {
    return { ...this.#counters, lastRefusal: this.#lastRefusal };
  }

  start(): void {
    if (this.#status !== "idle") return;
    this.#open();
  }

  stop(): void {
    this.#setStatus("stopped");
    this.#clearTimers();
    const s = this.#socket;
    this.#socket = null;
    if (s !== null) shut(s, 1000, "client stop");
  }

  // ---- Connecting --------------------------------------------------------------------------------

  #open(): void {
    if (this.#status === "stopped") return;
    this.#setStatus(this.#counters.connects === 0 ? "connecting" : "reconnecting");
    this.#welcomed = false;
    this.#lastSeq = null;
    this.#pending = null;
    this.#recoveries = [];
    let socket: V1SocketLike;
    try {
      socket = this.#o.createSocket(this.#o.url);
    } catch {
      this.#scheduleRetry();
      return;
    }
    this.#socket = socket;
    this.#counters.connects += 1;
    socket.onopen = () => {
      if (this.#socket !== socket) return;
      this.#expectAnswer(socket, "no-welcome");
      this.#helloId = this.#o.newId();
      this.#transmit(socket, {
        v: 1,
        t: "hello",
        id: this.#helloId,
        p: {
          protocol: { ...SUPPORTED_PROTOCOL },
          client: { build: "spectator-dev", platform: "web" },
        },
      });
    };
    socket.onmessage = (ev) => this.#frame(socket, ev.data);
    socket.onerror = () => {
      // onclose follows
    };
    socket.onclose = () => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      this.#scheduleRetry();
    };
    this.#expectAnswer(socket, "no-welcome");
  }

  /** The only place that writes to a socket. */
  #transmit(socket: V1SocketLike, message: Outgoing): void {
    const encoded = encodeClientFrame(message);
    if (!encoded.ok) return this.#drop(socket, "outgoing-refused");
    try {
      socket.send(encoded.frame);
    } catch {
      this.#drop(socket, "send-failed");
    }
  }

  // ---- Receiving ---------------------------------------------------------------------------------

  #frame(socket: V1SocketLike, data: unknown): void {
    if (this.#socket !== socket || this.#status === "stopped") return;
    const at = this.#o.now();
    if (typeof data !== "string") return this.#drop(socket, "not-text");
    const decoded = decodeServerFrame(data);
    let msg: ServerMessage | null = null;
    let type: string;
    let seq: number;
    if (decoded.ok) {
      msg = decoded.msg;
      ({ t: type, seq } = msg);
    } else if (decoded.ignorable) {
      // An unknown type: the decoder has checked size, nesting, keys and envelope already.
      ({ t: type, seq } = JSON.parse(data) as { t: string; seq: number });
    } else {
      return this.#drop(socket, decoded.code);
    }
    if (PROHIBITED.test(type) || carriesPlayer(msg)) {
      return this.#drop(socket, "prohibited-message");
    }
    this.#counters.frames += 1;

    if (!this.#welcomed) return this.#welcome(socket, msg, seq, at);

    const order = classifySeq(this.#lastSeq, seq);
    if (order === "stale") {
      if (type === "sync.snapshot") return this.#drop(socket, "stale-snapshot");
      this.#counters.sequenceErrors += 1;
      return this.#recover(socket, true, at);
    }
    this.#lastSeq = seq;
    if (order === "gap") {
      this.#counters.sequenceErrors += 1;
      if (this.#pending !== null) this.#pending.lossy = true;
    }

    if (msg?.t === "sync.snapshot" || msg?.t === "error") {
      const pending = this.#pending;
      if (pending === null || msg.re !== pending.id) {
        return this.#drop(socket, msg.t === "error" ? `error-${msg.p.code}` : "unasked-snapshot");
      }
      if (msg.t === "error" && msg.p.code !== "server-busy") {
        return this.#drop(socket, `error-${msg.p.code}`);
      }
      this.#pending = null;
      // `server-busy`: the server lives, but has no live round.
      if (msg.t === "error" && pending.lossy) return this.#drop(socket, "history-unknown");
      const snapshot = msg.t === "error" ? null : msg.p.snapshot;
      const recentResults = msg.t === "error" ? undefined : msg.p.recentResults;
      const info = { fresh: false, contiguous: !pending.lossy, recentResults };
      const refused = this.#o.consumer.snapshot(snapshot, at, info);
      if (refused !== null) return this.#drop(socket, refused);
      return this.#watch(socket);
    }
    if (msg?.t === "welcome" || msg?.t === "pong") {
      return this.#drop(socket, "unexpected-message");
    }
    if (order === "gap") return this.#recover(socket, true, at);
    if (this.#pending?.lossy) return; // covered by the snapshot to come
    if (msg === null || !isRoundMessage(msg)) return; // unknown, notices, creatures (OD-5)
    const refused = this.#o.consumer.message(msg, at);
    if (refused !== null) {
      this.#lastRefusal = refused;
      return this.#recover(socket, true, at);
    }
    this.#attempt = 0;
    if (this.#pending === null) this.#watch(socket);
  }

  #welcome(socket: V1SocketLike, msg: ServerMessage | null, seq: number, at: number): void {
    if (msg?.t !== "welcome" || msg.re !== this.#helloId || classifySeq(null, seq) !== "next") {
      return this.#drop(socket, msg?.t === "error" ? `error-${msg.p.code}` : "no-welcome");
    }
    if (msg.p.protocol !== 1 || msg.p.tickHz !== TICK_HZ) return this.#drop(socket, "tick-rate");
    const info = { fresh: true, contiguous: false, recentResults: msg.p.recentResults };
    const refused = this.#o.consumer.snapshot(msg.p.snapshot ?? null, at, info);
    if (refused !== null) return this.#drop(socket, refused);
    this.#welcomed = true;
    this.#lastSeq = seq;
    this.#setStatus("live");
    this.#watch(socket);
  }

  // ---- Recovery ----------------------------------------------------------------------------------

  /** Asks for the full state, once; `lossy`: nothing is applied until it is here. */
  #recover(socket: V1SocketLike, lossy: boolean, at: number, probe = false): void {
    if (this.#pending !== null) {
      this.#pending.lossy ||= lossy;
      return;
    }
    if (!probe) {
      this.#recoveries = this.#recoveries.filter((t) => t > at - RESYNC_WINDOW_MS);
      if (this.#recoveries.length >= MAX_RESYNCS) return this.#drop(socket, "repeated-resync");
      this.#recoveries.push(at);
      this.#counters.resyncs += 1;
    }
    const id = this.#o.newId();
    this.#pending = { id, lossy };
    this.#expectAnswer(socket, "no-sync-answer");
    this.#transmit(socket, { v: 1, t: "sync.request", id, p: {} });
  }

  #expectAnswer(socket: V1SocketLike, reason: string): void {
    this.#arm(socket, ANSWER_MS, () => {
      this.#counters.stale += 1;
      this.#drop(socket, reason, CLOSE_STALE);
    });
  }

  /** Waits for the next message as long as the phase allows. */
  #watch(socket: V1SocketLike): void {
    const due = this.#o.consumer.dueAt();
    const wait = due === null ? PROBE_MS : Math.max(0, due - this.#o.now());
    this.#arm(socket, wait, () => {
      if (due !== null) this.#counters.stale += 1;
      this.#recover(socket, false, this.#o.now(), due === null);
    });
  }

  #arm(socket: V1SocketLike, ms: number, fn: () => void): void {
    this.#clear(this.#watchTimer);
    this.#watchTimer = this.#o.setTimer(() => {
      if (this.#socket !== socket) return;
      this.#watchTimer = null;
      fn();
    }, ms);
  }

  #drop(socket: V1SocketLike, reason: string, code = CLOSE_PROTOCOL): void {
    if (this.#socket !== socket) return;
    this.#counters.refused += 1;
    this.#lastRefusal = reason;
    this.#socket = null;
    shut(socket, code, reason.slice(0, 64));
    this.#scheduleRetry();
  }

  #scheduleRetry(): void {
    if (this.#status === "stopped") return;
    this.#clearTimers();
    this.#setStatus("reconnecting");
    const cap = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** this.#attempt);
    this.#attempt += 1;
    this.#retryTimer = this.#o.setTimer(
      () => {
        this.#retryTimer = null;
        this.#open();
      },
      cap / 2 + (this.#o.random() * cap) / 2,
    );
  }

  #clearTimers(): void {
    this.#clear(this.#retryTimer);
    this.#clear(this.#watchTimer);
    this.#retryTimer = this.#watchTimer = null;
  }

  #clear(handle: unknown): void {
    if (handle !== null) this.#o.clearTimer(handle);
  }

  #setStatus(status: ConnectionStatus): void {
    if (this.#status === status || this.#status === "stopped") return;
    this.#status = status;
    try {
      this.#o.onStatus?.(status);
    } catch {
      // presentation only
    }
  }
}

/** A player's private state on a connection that never authenticated. */
function carriesPlayer(m: ServerMessage | null): boolean {
  return (m?.t === "welcome" || m?.t === "sync.snapshot") && m.p.player !== undefined;
}

function shut(s: V1SocketLike, code: number, reason: string): void {
  s.onopen = s.onmessage = s.onerror = null;
  s.onclose = null;
  try {
    s.close(code, reason);
  } catch {
    // already closed
  }
}
