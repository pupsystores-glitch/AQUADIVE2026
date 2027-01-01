// One WebSocket connection's lifecycle (P8-2; docs/09 §8.3, §8.4, §9.1, §9.5).
//
//   awaiting-hello ──hello, version agreed──▶ open ──▶ closing ──▶ closed
//         │                                      │
//         └── timeout, fault, refusal ───────────┴──▶ closing
//
// Every inbound frame, in this order:
//   1. rate limit (token bucket; before any decoding)      → error rate-limited, close 4008
//   2. text frames only                                    → error malformed, close 1003
//   3. `decodeClientFrame` (size, UTF-8, nesting ≤ 6, JSON, prototype keys,
//      version, strict envelope and payload; never throws)  → error <code>, close 4001 / 1009 / 1008
//   4. before the handshake: only `hello`                  → close 1008
//      `hello`: `negotiateProtocol`, then `welcome`        → or error protocol-unsupported, close 4001
//   5. after the handshake: a second `hello`               → error malformed, close 1008
//      `auth.resume` with an identity service (P8-8)       → see "Authentication" below
//      any other request: refused before processing        → error <REFUSALS>, connection stays open
//
// Authentication (P8-8; docs/09 §8.4, §9.3, §9.4). Only when the gateway has an identity service;
// without one `auth.resume` is refused with `server-busy` exactly as in P8-2.
//   - The ticket is redeemed exactly once (IdentityService.redeemTicket: shape check, per-address
//     failure limit, single-use consumption and session liveness in ONE database statement).
//   - ok      → bind the connection to the session (refused if this process revoked it meanwhile)
//               → `auth.ok { playerId }`. No wallet state exists before P8-9: `player` is never
//               sent, and nothing is invented in its place.
//   - refused → error auth-failed, close 4003. One answer for unknown, reused, expired, revoked,
//               disabled and malformed tickets (no oracle).
//   - limited → error rate-limited, close 4008.
//   - fault or no answer within AUTH_REDEEM_TIMEOUT_MS → error internal, close 1011 (the ticket
//               may or may not have been consumed: indeterminate, the client fetches a new one).
//   - A second `auth.resume` (while one is pending, or once authenticated) → error malformed,
//     close 1008, and its ticket is NOT looked up: a connection never changes identity.
//   - A redemption that completes after the connection began closing binds nothing.
//   - The identity comes only from the redeemed ticket; no client field can name a player.
// An authenticated connection whose session is revoked, expires, idles out or whose player is
// disabled is closed by identity/bindings.ts: error auth-expired, close 4003 (same process: at
// once; another process: within one sweep interval + one query, < 1 s).
// Tickets are never logged.
//
// Privileged commands (R-10; request-policy.ts PRIVILEGE: bet.place, bet.cashout, bonus.pick and,
// later, wallet operations). `onPrivilegedCommand` is the ONE entry point for them, and it runs
// `authorizePrivileged()` first. The guard answers ok only for an open, authenticated connection
// whose binding identity/bindings.ts reports "eligible" at that instant: the sweep is running and
// the session was verified live by the store within the freshness bound (the ticket redemption
// counts, stamped before it was sent). The connection's cached `identity` alone never authorizes
// anything. No privileged handler exists before P8-9 / P8-10, so every such command is still
// refused exactly as before (anonymous: auth-required; authenticated: server-busy); an
// authenticated refusal because the session is not verified is logged with its reason. A future
// handler belongs where `onPrivilegedCommand` says, and nowhere else.
//
// Public rounds (P8-5; loopback development only, off unless the gateway has a round source). The
// `welcome` carries the live round's snapshot and the connection joins the stream in the same
// synchronous turn, so nothing falls between them. `sync.request` is answered from the same state
// (sync.ts). Every frame, public or not, is numbered by the one `seq` of the connection. A reader
// with more than MAX_UNSENT_BYTES waiting is closed with 1013; if the source fails, 1011. Without a
// source `sync.request` is refused and no round frame exists, exactly as in P8-2.
//
// Frames over the size limit never reach step 1: `ws` (maxPayload) closes
// them with 1009 itself. Frame contents are never logged; a decode failure's
// `detail` (a schema path and issue kind, never input values) is.

import type { FastifyBaseLogger } from "fastify";
import {
  decodeClientFrame,
  encodePublicServerFrame,
  encodeServerFrame,
  errorCodeSpec,
  type ClientMessage,
  type DecodeErrorCode,
  type ErrorCodeFor,
  type PublicServerMessageInput,
  type SessionServerMessageInput,
} from "../protocol";
import type { PublicRounds, PublicRoundSubscriber } from "./broadcast";
import { CLOSE, CLOSE_HANDSHAKE_TIMEOUT_MS, type CloseCode } from "./close-codes";
import type { BoundConnection, Eligibility, VerificationStamp } from "../identity/bindings";
import type { AuthenticateOutcome, PlayerContext } from "../identity/port";
import { answerHello } from "./handshake";
import { monotonicNow, TokenBucket, type MonotonicClock } from "./rate-limit";
import { isPrivilegedRequest, REFUSALS, REFUSALS_AUTHENTICATED } from "./request-policy";
import type { DistributiveOmit, PublicMessageDraft } from "./snapshot-builder";
import { SOCKET_OPEN, type GatewaySocket } from "./socket";
import { answerSync, withSnapshot } from "./sync";

export type ConnectionPhase = "awaiting-hello" | "open" | "closing" | "closed";

/** Authentication state of an open connection (P8-8). */
export type AuthState = "anonymous" | "pending" | "authenticated";

/** What a connection needs from identity (IdentityService + its SessionBindings). */
export interface GatewayIdentity {
  redeemTicket(ticket: string, address: string): Promise<AuthenticateOutcome>;
  /** R-10: the verification clocks now; taken before the redemption is sent. */
  stamp(): VerificationStamp;
  /**
   * False when the session was revoked in this process meanwhile (then nothing is bound).
   * `verifiedAt`: the stamp taken before the redemption that proved the session live.
   */
  bind(sessionId: string, connection: BoundConnection, verifiedAt: VerificationStamp): boolean;
  unbind(sessionId: string, connection: BoundConnection): void;
  /** R-10: may this bound connection run a privileged command now (bindings.ts)? */
  eligibility(sessionId: string, connection: BoundConnection): Eligibility;
}

/** The R-10 guard's answer (`GatewayConnection.authorizePrivileged`). */
export type PrivilegeDecision =
  | { readonly ok: true; readonly player: PlayerContext }
  | {
      readonly ok: false;
      /** `closed`: not open; `anonymous`: no authenticated session; else bindings.ts. */
      readonly reason: "closed" | "anonymous" | Exclude<Eligibility, "eligible">;
    };

/** Upper bound on one ticket redemption (a hung store must not leave the request unanswered). */
export const AUTH_REDEEM_TIMEOUT_MS = 5000;

/** Most bytes a connection may leave unread before the round stream gives it up. */
export const MAX_UNSENT_BYTES = 1_048_576;

export interface ConnectionLimits {
  readonly helloTimeoutMs: number;
  readonly messageRatePerSecond: number;
  readonly messageBurst: number;
  readonly heartbeatIntervalMs: number;
  readonly tickHz: number;
}

export interface ConnectionOptions {
  readonly socket: GatewaySocket;
  readonly connectionId: string;
  readonly log: FastifyBaseLogger;
  readonly limits: ConnectionLimits;
  /** Called once, when the socket has closed. */
  readonly onClosed: (connection: GatewayConnection) => void;
  readonly wallClockMs?: () => number;
  readonly monotonic?: MonotonicClock;
  /** P8-8: serve `auth.resume`. Absent: refused with `server-busy` (P8-2 behaviour). */
  readonly identity?: GatewayIdentity;
  /** The remote address (identity's per-address failure limit). Required with `identity`. */
  readonly address?: string;
  /** Override of AUTH_REDEEM_TIMEOUT_MS (tests). */
  readonly authTimeoutMs?: number;
  /** P8-5: the public round stream. Absent: no round frames, `sync.request` refused. */
  readonly rounds?: PublicRounds;
}

type EncodeResult = ReturnType<typeof encodeServerFrame>;
type ErrorFrameCode = ErrorCodeFor<"error">;

const DECODE_FAILURE_CLOSE: Readonly<Record<DecodeErrorCode, CloseCode>> = {
  "protocol-unsupported": CLOSE.PROTOCOL_UNSUPPORTED,
  "frame-too-large": CLOSE.TOO_BIG,
  malformed: CLOSE.POLICY,
  "unknown-type": CLOSE.POLICY,
};

export class GatewayConnection implements BoundConnection, PublicRoundSubscriber {
  private phase: ConnectionPhase = "awaiting-hello";
  private auth: AuthState = "anonymous";
  private player: PlayerContext | undefined;
  private boundSessionId: string | undefined;
  private authTimer: NodeJS.Timeout | undefined;
  private leaveRounds: (() => void) | undefined;
  private seq = 0;
  private alive = true;
  private helloTimer: NodeJS.Timeout | undefined;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private closeTimer: NodeJS.Timeout | undefined;
  private readonly bucket: TokenBucket;
  private readonly socket: GatewaySocket;
  private readonly log: FastifyBaseLogger;
  private readonly wallClockMs: () => number;

  constructor(private readonly options: ConnectionOptions) {
    this.socket = options.socket;
    this.log = options.log;
    this.wallClockMs = options.wallClockMs ?? Date.now;
    if (options.identity !== undefined && !options.address) {
      throw new Error("an identity-enabled connection needs its remote address");
    }
    this.bucket = new TokenBucket(
      options.limits.messageRatePerSecond,
      options.limits.messageBurst,
      options.monotonic ?? monotonicNow,
    );
  }

  get id(): string {
    return this.options.connectionId;
  }

  get state(): ConnectionPhase {
    return this.phase;
  }

  get authState(): AuthState {
    return this.auth;
  }

  /** The authenticated player, or undefined (identity only: no balance, no limits). */
  get identity(): PlayerContext | undefined {
    return this.player;
  }

  /**
   * R-10 guard: every privileged command (request-policy.ts PRIVILEGE) must call this first and
   * run only on `ok`, using the player it returns. Evaluated afresh on every call.
   */
  authorizePrivileged(): PrivilegeDecision {
    if (this.phase !== "open" || this.socket.readyState !== SOCKET_OPEN) {
      return { ok: false, reason: "closed" };
    }
    const identity = this.options.identity;
    const sessionId = this.boundSessionId;
    const player = this.player;
    if (
      identity === undefined ||
      this.auth !== "authenticated" ||
      sessionId === undefined ||
      player === undefined
    ) {
      return { ok: false, reason: "anonymous" };
    }
    let eligibility: Eligibility;
    try {
      eligibility = identity.eligibility(sessionId, this);
    } catch {
      eligibility = "stale"; // an indeterminate answer is a refusal
    }
    return eligibility === "eligible" ? { ok: true, player } : { ok: false, reason: eligibility };
  }

  /** identity/bindings.ts: the bound session was revoked, expired or idled out. */
  closeForIdentity(code: number, reason: string): void {
    this.guard(() => {
      if (this.phase === "closing" || this.phase === "closed") return;
      this.log.info({ closeCode: code }, "session ended: closing authenticated connection");
      this.sendError("auth-expired");
      this.close(CLOSE.AUTH_FAILED, reason);
    });
  }

  /** P8-5: the public messages of one approved frame, in order. */
  deliver(messages: readonly PublicMessageDraft[]): void {
    this.guard(() => {
      if (this.phase !== "open") return;
      // `ws` counts the bytes not yet handed to the system; a test double may not.
      const { bufferedAmount = 0 } = this.socket as { readonly bufferedAmount?: number };
      if (bufferedAmount > MAX_UNSENT_BYTES) {
        this.close(CLOSE.TRY_AGAIN_LATER, "too slow");
        return;
      }
      for (const message of messages) if (!this.sendPublic(message)) return;
    });
  }

  /** P8-5: the round stream has failed. */
  roundSourceLost(): void {
    this.guard(() => this.close(CLOSE.INTERNAL, "round source unavailable"));
  }

  /** Attach listeners and start the hello timeout and the heartbeat. */
  start(): void {
    const { helloTimeoutMs, heartbeatIntervalMs } = this.options.limits;
    this.socket.on("message", (data, isBinary) => this.guard(() => this.onFrame(data, isBinary)));
    this.socket.on("pong", () => {
      this.alive = true;
    });
    this.socket.on("close", (code) => this.onSocketClosed(code));
    this.helloTimer = setTimeout(
      () => this.guard(() => this.close(CLOSE.POLICY, "hello timeout")),
      helloTimeoutMs,
    );
    this.heartbeatTimer = setInterval(
      () => this.guard(() => this.heartbeat()),
      heartbeatIntervalMs,
    );
    this.log.debug("connection opened");
  }

  /** Close because the server is shutting down. */
  goAway(): void {
    this.close(CLOSE.GOING_AWAY, "server shutting down");
  }

  /**
   * A socket-level error reported by `ws` (for example an oversized or
   * invalid UTF-8 frame, which `ws` already answers with its own close
   * frame). Only the error code is logged.
   */
  onSocketError(errorCode: string | undefined): void {
    this.log.info({ errorCode }, "socket error");
    if (this.socket.readyState === SOCKET_OPEN) {
      this.close(CLOSE.INTERNAL, "socket error");
    } else {
      this.enterClosing();
    }
  }

  private onFrame(data: Buffer, isBinary: boolean): void {
    if (this.phase === "closing" || this.phase === "closed") return;

    if (!this.bucket.take()) {
      this.sendError("rate-limited");
      this.close(CLOSE.RATE_LIMITED, "rate limited");
      return;
    }
    if (isBinary) {
      this.sendError("malformed");
      this.close(CLOSE.UNSUPPORTED_DATA, "text frames only");
      return;
    }

    const decoded = decodeClientFrame(data);
    if (!decoded.ok) {
      this.log.info({ code: decoded.code, detail: decoded.detail }, "frame rejected");
      this.sendError(decoded.code);
      this.close(DECODE_FAILURE_CLOSE[decoded.code], decoded.code);
      return;
    }

    if (this.phase === "awaiting-hello") this.onFirstMessage(decoded.msg);
    else this.onRequest(decoded.msg);
  }

  private onFirstMessage(msg: ClientMessage): void {
    if (msg.t !== "hello") {
      this.log.info({ type: msg.t }, "first frame is not hello");
      this.close(CLOSE.POLICY, "hello required");
      return;
    }
    clearTimeout(this.helloTimer);
    const answer = answerHello(msg, {
      connectionId: this.options.connectionId,
      nowMs: this.wallClockMs(),
      tickHz: this.options.limits.tickHz,
    });
    if (answer.kind === "unsupported") {
      this.log.info("no common protocol version");
      this.sendError("protocol-unsupported", msg.id);
      this.close(CLOSE.PROTOCOL_UNSUPPORTED, "protocol unsupported");
      return;
    }
    const { rounds } = this.options;
    if (this.send(withSnapshot(answer.welcome, rounds))) {
      this.phase = "open";
      this.leaveRounds = rounds?.subscribe(this);
      this.log.info({ protocol: answer.protocol }, "handshake complete");
    }
  }

  private onRequest(msg: ClientMessage): void {
    if (msg.t === "hello") {
      this.log.info("second hello");
      this.sendError("malformed", msg.id);
      this.close(CLOSE.POLICY, "duplicate hello");
      return;
    }
    if (msg.t === "auth.resume" && this.options.identity !== undefined) {
      this.onAuthResume(msg.id, msg.p.ticket, this.options.identity);
      return;
    }
    if (isPrivilegedRequest(msg.t)) {
      this.onPrivilegedCommand(msg);
      return;
    }
    if (msg.t === "sync.request") {
      const answer = answerSync(msg, this.options.rounds);
      if (answer !== null) {
        this.send(answer);
        return;
      }
    }
    const code =
      this.auth === "authenticated" && msg.t !== "auth.resume"
        ? REFUSALS_AUTHENTICATED[msg.t]
        : REFUSALS[msg.t];
    this.log.debug({ type: msg.t, code }, "request refused");
    this.sendError(code, msg.id);
  }

  /**
   * R-10 enforcement point: the only path a privileged command takes. The guard runs first; a
   * future handler (P8-9 / P8-10) goes in the `decision.ok` branch and nowhere else. Until then
   * the command is refused with today's answer whatever the guard decides.
   */
  private onPrivilegedCommand(msg: ClientMessage): void {
    if (msg.t === "hello" || msg.t === "auth.resume") return; // not privileged (request-policy)
    const decision = this.authorizePrivileged();
    if (decision.ok) {
      // Eligible, but no handler exists yet: the command stays disabled (server-busy).
      this.log.debug({ type: msg.t }, "privileged command refused: not available");
      this.sendError(REFUSALS_AUTHENTICATED[msg.t], msg.id);
      return;
    }
    if (decision.reason === "anonymous" || this.auth !== "authenticated") {
      this.log.debug({ type: msg.t, code: REFUSALS[msg.t] }, "request refused");
      this.sendError(REFUSALS[msg.t], msg.id);
      return;
    }
    this.log.info(
      { type: msg.t, reason: decision.reason },
      "privileged command refused: session not verified",
    );
    this.sendError(REFUSALS_AUTHENTICATED[msg.t], msg.id);
  }

  private onAuthResume(requestId: string, ticket: string, identity: GatewayIdentity): void {
    if (this.auth !== "anonymous") {
      // Never look up a second ticket: a connection does not change (or stack) identities.
      this.log.info({ auth: this.auth }, "second auth.resume");
      this.sendError("malformed", requestId);
      this.close(CLOSE.POLICY, "duplicate auth.resume");
      return;
    }
    this.auth = "pending";
    let settled = false;
    const settle = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(this.authTimer);
      this.guard(action);
    };
    this.authTimer = setTimeout(
      () =>
        settle(() => {
          this.log.error("ticket redemption timed out");
          this.authFault(requestId);
        }),
      this.options.authTimeoutMs ?? AUTH_REDEEM_TIMEOUT_MS,
    );
    let pending: Promise<AuthenticateOutcome>;
    let verifiedAt: VerificationStamp | undefined;
    try {
      verifiedAt = identity.stamp(); // R-10: before the redemption is sent
      pending = identity.redeemTicket(ticket, this.options.address!);
    } catch (err) {
      pending = Promise.reject(err);
    }
    pending.then(
      (outcome) => settle(() => this.onRedeemed(requestId, outcome, identity, verifiedAt!)),
      (err: unknown) =>
        settle(() => {
          this.log.error(
            { errName: err instanceof Error ? err.name : typeof err },
            "ticket redemption failed",
          );
          this.authFault(requestId);
        }),
    );
  }

  private onRedeemed(
    requestId: string,
    outcome: AuthenticateOutcome,
    identity: GatewayIdentity,
    verifiedAt: VerificationStamp,
  ): void {
    if (this.phase !== "open" || this.socket.readyState !== SOCKET_OPEN) {
      // The connection began closing while the ticket was redeemed (either side: a client's
      // close frame can arrive before the socket's "close" event): bind nothing.
      this.log.info({ outcome: outcome.kind }, "auth.resume completed after close: discarded");
      return;
    }
    if (outcome.kind === "rate-limited") {
      this.log.info("auth.resume refused: rate limited");
      this.auth = "anonymous";
      this.sendError("rate-limited", requestId);
      this.close(CLOSE.RATE_LIMITED, "rate limited");
      return;
    }
    if (outcome.kind !== "ok" || !identity.bind(outcome.session.sessionId, this, verifiedAt)) {
      this.log.info("auth.resume refused");
      this.auth = "anonymous";
      this.sendError("auth-failed", requestId);
      this.close(CLOSE.AUTH_FAILED, "authentication failed");
      return;
    }
    const { sessionId, playerId, tenantId, kind } = outcome.session;
    this.boundSessionId = sessionId;
    this.player = Object.freeze({ playerId, tenantId, kind });
    this.auth = "authenticated";
    // Identity only: no `player` (wallet state does not exist before P8-9).
    if (this.send({ v: 1, t: "auth.ok", re: requestId, p: { playerId } })) {
      this.log.info({ kind }, "connection authenticated");
    }
  }

  /** The redemption failed or did not answer: indeterminate, the connection is closed. */
  private authFault(requestId: string): void {
    if (this.phase !== "open") return;
    this.auth = "anonymous";
    this.sendError("internal", requestId);
    this.close(CLOSE.INTERNAL, "internal error");
  }

  private sendError(code: ErrorFrameCode, re?: string): void {
    const spec = errorCodeSpec(code);
    if (spec === null) throw new Error("unregistered error code");
    const base = { v: 1, t: "error", p: { code, retryable: spec.retryable } } as const;
    this.send(re === undefined ? base : { ...base, re });
  }

  /** Number, stamp, validate and send one frame; false (and the socket closing) if refused. */
  private send(draft: DistributiveOmit<SessionServerMessageInput, "seq" | "ts">): boolean {
    return this.emit((seq, ts) =>
      encodeServerFrame({ ...draft, seq, ts } as SessionServerMessageInput),
    );
  }

  /** The same for a public message; the encoder refuses anything that is not one. */
  private sendPublic(draft: PublicMessageDraft): boolean {
    return this.emit((seq, ts) =>
      encodePublicServerFrame({ ...draft, seq, ts } as PublicServerMessageInput),
    );
  }

  private emit(encode: (seq: number, ts: string) => EncodeResult): boolean {
    if (this.socket.readyState !== SOCKET_OPEN) return false;
    this.seq += 1;
    const encoded = encode(this.seq, String(this.wallClockMs()));
    if (!encoded.ok) {
      this.log.error({ code: encoded.code, detail: encoded.detail }, "outbound frame refused");
      this.close(CLOSE.INTERNAL, "internal error");
      return false;
    }
    this.socket.send(encoded.frame);
    return true;
  }

  private heartbeat(): void {
    if (this.phase === "closing" || this.phase === "closed") return;
    if (!this.alive) {
      this.log.info("heartbeat timeout");
      this.socket.terminate();
      return;
    }
    this.alive = false;
    this.socket.ping();
  }

  private close(code: CloseCode, reason: string): void {
    if (this.phase === "closing" || this.phase === "closed") return;
    this.log.info({ closeCode: code, reason }, "closing connection");
    if (this.socket.readyState === SOCKET_OPEN) this.socket.close(code, reason);
    this.enterClosing();
  }

  /** Stop timers and destroy the socket if the close handshake does not finish in time. */
  private enterClosing(): void {
    if (this.phase === "closing" || this.phase === "closed") return;
    this.phase = "closing";
    this.leaveRounds?.();
    this.stopTimers();
    this.closeTimer = setTimeout(() => this.socket.terminate(), CLOSE_HANDSHAKE_TIMEOUT_MS);
  }

  private onSocketClosed(code: number): void {
    if (this.phase === "closed") return;
    this.phase = "closed";
    this.leaveRounds?.();
    this.stopTimers();
    clearTimeout(this.closeTimer);
    this.releaseIdentity();
    this.log.info({ closeCode: code }, "connection closed");
    this.options.onClosed(this);
  }

  private stopTimers(): void {
    clearTimeout(this.helloTimer);
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.authTimer);
  }

  /** Unbind from the session (idempotent): a closed connection is never closed again by a revocation. */
  private releaseIdentity(): void {
    const sessionId = this.boundSessionId;
    if (sessionId === undefined) return;
    this.boundSessionId = undefined;
    this.options.identity?.unbind(sessionId, this);
  }

  /** Contain any unexpected fault to this connection. */
  private guard(action: () => void): void {
    try {
      action();
    } catch (err) {
      this.log.error({ err }, "connection fault");
      try {
        this.close(CLOSE.INTERNAL, "internal error");
      } catch {
        this.socket.terminate();
      }
    }
  }
}
