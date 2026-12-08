// P8-8: GatewayConnection authentication paths on a test-double socket (no network): redemption
// timeout, a synchronously throwing identity, late answers, the bind refusal, revocation closing,
// the constructor guard, and the refusal tables. The real-socket scenarios are ws-auth.test.ts.
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { CLOSE } from "../../src/gateway/close-codes";
import { GatewayConnection, type GatewayIdentity } from "../../src/gateway/connection";
import { REFUSALS, REFUSALS_AUTHENTICATED } from "../../src/gateway/request-policy";
import { SOCKET_OPEN, type GatewaySocket } from "../../src/gateway/socket";
import { SESSION_REVOKED_CLOSE } from "../../src/identity/bindings";
import type { AuthenticateOutcome, SessionRecord } from "../../src/identity/port";
import { errorCodeSpec } from "../../src/protocol";
import { clientFrame, helloFrame } from "../helpers/client";
import type { Frame } from "../helpers/identity-app";
import { waitFor } from "../helpers/server";

class FakeSocket extends EventEmitter implements GatewaySocket {
  readyState = SOCKET_OPEN;
  readonly sent: Frame[] = [];
  closedWith: { code: number; reason: string } | null = null;
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Frame);
  }
  close(code: number, reason: string): void {
    this.closedWith = { code, reason };
    this.readyState = 2;
    setImmediate(() => this.emit("close", code));
  }
  terminate(): void {
    this.readyState = 3;
    this.emit("close", 1006);
  }
  ping(): void {}
  frame(text: string): void {
    this.emit("message", Buffer.from(text), false);
  }
}

const SESSION: SessionRecord = {
  sessionId: randomUUID(),
  playerId: "0193f6a2-7c1e-7d40-be5f-708192031425",
  tenantId: "default",
  kind: "guest",
  expiresAt: new Date(Date.now() + 60_000),
};
const TICKET = "A".repeat(43);
const noop = () => undefined;
const SILENT = {
  level: "silent",
  info: noop,
  debug: noop,
  warn: noop,
  error: noop,
  fatal: noop,
  trace: noop,
  silent: noop,
  child: () => SILENT,
} as unknown as FastifyBaseLogger;

function harness(identity: Partial<GatewayIdentity>, authTimeoutMs?: number) {
  const socket = new FakeSocket();
  const calls = { bind: 0, unbind: 0 };
  const full: GatewayIdentity = {
    redeemTicket: identity.redeemTicket ?? (async () => ({ kind: "ok", session: SESSION })),
    stamp: identity.stamp ?? (() => ({ seq: 1, mono: 0, wall: 0 })),
    bind: (s, c, v) => {
      calls.bind++;
      return identity.bind ? identity.bind(s, c, v) : true;
    },
    unbind: () => {
      calls.unbind++;
    },
    eligibility: identity.eligibility ?? (() => "eligible"),
  };
  const connection = new GatewayConnection({
    socket,
    connectionId: randomUUID(),
    log: SILENT,
    limits: {
      helloTimeoutMs: 10_000,
      messageRatePerSecond: 100,
      messageBurst: 100,
      heartbeatIntervalMs: 60_000,
      tickHz: 60,
    },
    onClosed: () => undefined,
    identity: full,
    address: "127.0.0.1",
    authTimeoutMs,
  });
  connection.start();
  socket.frame(helloFrame());
  return { socket, connection, calls };
}

const resume = (socket: FakeSocket) => {
  const f = clientFrame("auth.resume", { ticket: TICKET });
  socket.frame(f);
  return JSON.parse(f).id as string;
};

describe("GatewayConnection authentication (test double)", () => {
  it("success: bound once, auth.ok { playerId } only, identity frozen and readable", async () => {
    const { socket, connection, calls } = harness({});
    const id = resume(socket);
    await waitFor(() => socket.sent.length === 2);
    expect(socket.sent[1]).toMatchObject({
      t: "auth.ok",
      re: id,
      p: { playerId: SESSION.playerId },
    });
    expect(Object.keys(socket.sent[1].p)).toEqual(["playerId"]);
    expect(connection.authState).toBe("authenticated");
    expect(connection.identity).toEqual({
      playerId: SESSION.playerId,
      tenantId: "default",
      kind: "guest",
    });
    expect(Object.isFrozen(connection.identity)).toBe(true);
    expect(calls.bind).toBe(1);
    socket.close(1000, "");
    await waitFor(() => calls.unbind === 1);
  });

  it("no answer within the timeout: error internal + 1011; the late answer binds nothing", async () => {
    let answer!: (o: AuthenticateOutcome) => void;
    const { socket, connection, calls } = harness(
      { redeemTicket: () => new Promise((r) => (answer = r)) },
      30,
    );
    const id = resume(socket);
    await waitFor(() => socket.closedWith !== null);
    expect(socket.sent[1]).toMatchObject({
      t: "error",
      re: id,
      p: { code: "internal", retryable: true },
    });
    expect(socket.closedWith!.code).toBe(CLOSE.INTERNAL);
    answer({ kind: "ok", session: SESSION });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.bind).toBe(0);
    expect(socket.sent).toHaveLength(2);
    expect(connection.identity).toBeUndefined();
  });

  it("an identity that throws synchronously: error internal + 1011", async () => {
    const { socket } = harness({
      redeemTicket: () => {
        throw new Error("boom");
      },
    });
    resume(socket);
    await waitFor(() => socket.closedWith !== null);
    expect(socket.sent[1].p.code).toBe("internal");
    expect(socket.closedWith!.code).toBe(CLOSE.INTERNAL);
  });

  it("bind refused (revoked in this process): auth-failed + 4003, no auth.ok", async () => {
    const { socket, connection } = harness({ bind: () => false });
    resume(socket);
    await waitFor(() => socket.closedWith !== null);
    expect(socket.sent.map((f) => f.t)).toEqual(["welcome", "error"]);
    expect(socket.sent[1].p.code).toBe("auth-failed");
    expect(socket.closedWith!.code).toBe(4003);
    expect(connection.identity).toBeUndefined();
  });

  it.each([
    ["refused", "auth-failed", 4003, { kind: "refused" }],
    ["rate-limited", "rate-limited", 4008, { kind: "rate-limited" }],
  ] as const)("outcome %s → error %s, close %i", async (_n, code, close, outcome) => {
    const { socket, calls } = harness({ redeemTicket: async () => outcome });
    resume(socket);
    await waitFor(() => socket.closedWith !== null);
    expect(socket.sent[1].p.code).toBe(code);
    expect(socket.closedWith!.code).toBe(close);
    expect(calls.bind).toBe(0);
  });

  it("an identity-enabled connection requires its remote address", () => {
    expect(
      () =>
        new GatewayConnection({
          socket: new FakeSocket(),
          connectionId: randomUUID(),
          log: SILENT,
          limits: {
            helloTimeoutMs: 1,
            messageRatePerSecond: 1,
            messageBurst: 1,
            heartbeatIntervalMs: 1,
            tickHz: 60,
          },
          onClosed: () => undefined,
          identity: {
            redeemTicket: async () => ({ kind: "refused" }),
            stamp: () => ({ seq: 1, mono: 0, wall: 0 }),
            bind: () => true,
            unbind: () => undefined,
            eligibility: () => "eligible",
          },
        }),
    ).toThrow(/remote address/);
  });
});

describe("closeForIdentity", () => {
  it("sends auth-expired without re, closes 4003, then ignores further calls", async () => {
    const { socket, connection } = harness({});
    resume(socket);
    await waitFor(() => socket.sent.length === 2);
    connection.closeForIdentity(SESSION_REVOKED_CLOSE, "session revoked");
    expect(socket.sent[2]).toMatchObject({ t: "error", p: { code: "auth-expired" } });
    expect(socket.sent[2].re).toBeUndefined();
    expect(socket.closedWith).toEqual({ code: 4003, reason: "session revoked" });
    connection.closeForIdentity(SESSION_REVOKED_CLOSE, "session revoked");
    expect(socket.sent).toHaveLength(3);
  });
});

describe("close codes and refusal tables (P8-8)", () => {
  it("the gateway's AUTH_FAILED is the bindings' revocation code (docs/09 §8.4: 4003)", () => {
    expect(CLOSE.AUTH_FAILED).toBe(4003);
    expect(SESSION_REVOKED_CLOSE).toBe(CLOSE.AUTH_FAILED);
  });

  it("authenticated refusals: every request except hello / auth.resume, transient codes, never auth-required", () => {
    expect(Object.keys(REFUSALS_AUTHENTICATED).sort()).toEqual(
      Object.keys(REFUSALS)
        .filter((k) => k !== "auth.resume")
        .sort(),
    );
    for (const code of Object.values(REFUSALS_AUTHENTICATED)) {
      expect(code).not.toBe("auth-required");
      expect(errorCodeSpec(code)).toMatchObject({ outcome: "transient", stored: false });
    }
  });

  it("the auth.resume refusal answers are registered for the error carrier with the documented audience", () => {
    expect(errorCodeSpec("auth-failed")).toMatchObject({
      audience: "connection",
      retryable: false,
    });
    expect(errorCodeSpec("auth-expired")).toMatchObject({ audience: "connection" });
    expect(errorCodeSpec("internal")).toMatchObject({ audience: "connection", retryable: true });
  });
});
