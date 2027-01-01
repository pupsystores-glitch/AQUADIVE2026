// R-10 (P8-9 entry gate): session revocation fails closed for privileged commands.
//
//   A  SessionBindings: bounded verification freshness on both clocks, what refreshes it and what
//      never does (failed, pending, overdue, late, stopped, unrelated), overlap and recovery.
//   B  The gateway's enforcement point (GatewayConnection.onPrivilegedCommand → authorizePrivileged)
//      with a REAL SessionBindings behind a test-double socket: answers unchanged (no new
//      permission), the guard's decisions, the redemption stamp, the rate limit still first.
//   C  The running app (real HTTP + WebSocket on loopback, in-memory store): outage, hang, recovery,
//      spectators, shutdown while a sweep is pending.
//
// No database: the in-memory store is NOT PostgreSQL evidence (test/helpers/memory-identity-store).
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { FastifyBaseLogger } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLOSE } from "../../src/gateway/close-codes";
import { GatewayConnection, type GatewayIdentity } from "../../src/gateway/connection";
import {
  isPrivilegedRequest,
  PRIVILEGE,
  REFUSALS,
  REFUSALS_AUTHENTICATED,
} from "../../src/gateway/request-policy";
import { SOCKET_OPEN, type GatewaySocket } from "../../src/gateway/socket";
import {
  DEFAULT_VERIFICATION_FRESHNESS_MS,
  SESSION_REVOKED_CLOSE,
  SessionBindings,
  SweepOverdueError,
  type LiveSessions,
} from "../../src/identity/bindings";
import type { AuthenticateOutcome, SessionRecord } from "../../src/identity/port";
import type { TestClient } from "../helpers/client";
import { clientFrame, helloFrame } from "../helpers/client";
import {
  decoded,
  openSession,
  req,
  sendResume,
  startIdentityApp,
  type Frame,
  type IdentityApp,
  withCookie,
} from "../helpers/identity-app";
import { MemoryIdentityStore } from "../helpers/memory-identity-store";
import { waitFor } from "../helpers/server";

const F = DEFAULT_VERIFICATION_FRESHNESS_MS;
const ROUND = "4b7c1e0d9a2f5836c1d4e7f0a3b6c9d2e5f8011427394a5b6c7d8e9fa0b1c2d3";
const MONEY = [
  ["bet.place", { roundId: ROUND, slot: 0, amountMinor: "100", currency: "AQC" }],
  ["bet.cashout", { roundId: ROUND, slot: 0 }],
  ["bonus.pick", { roundId: ROUND, chestId: 1 }],
] as const;
const OUTAGE_DETAIL = "connect ECONNREFUSED 10.9.8.7:5432 user=aquadive_app password=hunter2";

/** Manual monotonic and wall clocks; `advance` moves both (an ordinary passage of time). */
function clocks() {
  const c = { mono: 10_000, wall: 1_765_000_000_000 };
  return {
    c,
    now: () => c.mono,
    wallNow: () => c.wall,
    advance(ms: number) {
      c.mono += ms;
      c.wall += ms;
    },
  };
}

/** A store whose sweep queries the test answers (or fails) by hand. */
function manualStore(liveIds: Set<string>) {
  const queries: {
    ids: string[];
    answer(extra?: string[]): void;
    fail(error: unknown): void;
  }[] = [];
  const live: LiveSessions = (ids) =>
    new Promise((resolve, reject) => {
      queries.push({
        ids: [...ids],
        answer: (extra = []) => resolve(new Set([...ids.filter((i) => liveIds.has(i)), ...extra])),
        fail: reject,
      });
    });
  return { live, queries };
}

const conn = () => ({ closeForIdentity: vi.fn() });
const flush = () => new Promise((r) => setImmediate(r));

afterEach(() => {
  vi.useRealTimers();
});

describe("R-10 A: SessionBindings verification freshness", () => {
  function setup(liveIds = new Set(["s"]), extra: { onSweepError?: (e: unknown) => void } = {}) {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const clk = clocks();
    const store = manualStore(liveIds);
    const b = new SessionBindings(store.live, {
      now: clk.now,
      wallNow: clk.wallNow,
      sweepIntervalMs: 500,
      ...extra,
    });
    return { clk, store, b };
  }

  it("T1 new binding: eligible with its redemption stamp; unverified, unbound and stopped are not", () => {
    const { clk, b } = setup();
    const c = conn();
    expect(b.bind("s", c, b.stamp())).toBe(true);
    expect(b.eligibility("s", c)).toBe("not-running"); // never started: fail closed
    b.start();
    expect(b.eligibility("s", c)).toBe("eligible");
    expect(b.eligibility("s", conn())).toBe("not-bound"); // another connection
    expect(b.eligibility("other", c)).toBe("not-bound");
    const plain = conn();
    b.bind("u", plain); // bound without a verification: stale until a sweep verifies it
    expect(b.eligibility("u", plain)).toBe("stale");
    clk.advance(F);
    expect(b.eligibility("s", c)).toBe("eligible"); // exactly at the bound
    clk.advance(1);
    expect(b.eligibility("s", c)).toBe("stale");
    b.stop();
  });

  it("T2 a successful sweep refreshes covered live sessions with the stamp taken BEFORE the query", async () => {
    const { clk, store, b } = setup();
    const c = conn();
    b.bind("s", c, b.stamp());
    b.start();
    clk.advance(F + 1);
    expect(b.eligibility("s", c)).toBe("stale");
    const sweep = b.sweep(); // started now
    clk.advance(800); // the query takes 800 ms
    store.queries[0]!.answer();
    expect(await sweep).toBe(0);
    expect(b.eligibility("s", c)).toBe("eligible");
    clk.advance(F - 800); // F since the query was SENT
    expect(b.eligibility("s", c)).toBe("eligible");
    clk.advance(1);
    expect(b.eligibility("s", c)).toBe("stale");
    b.stop();
  });

  it("T3 a failed sweep refreshes nothing, is counted, and the session goes stale; T6 recovery re-verifies", async () => {
    const { clk, store, b } = setup();
    const c = conn();
    b.bind("s", c, b.stamp());
    b.start();
    clk.advance(F / 2);
    const failed = b.sweep();
    store.queries[0]!.fail(new Error(OUTAGE_DETAIL));
    await expect(failed).rejects.toThrow(OUTAGE_DETAIL);
    expect(b.sweepFailures).toBe(1);
    expect(c.closeForIdentity).not.toHaveBeenCalled(); // socket semantics unchanged
    clk.advance(F / 2 + 1); // F + 1 since the redemption
    expect(b.eligibility("s", c)).toBe("stale");

    const ok = b.sweep(); // the database is back
    store.queries[1]!.answer();
    await ok;
    expect(b.eligibility("s", c)).toBe("eligible");
    expect(b.sweepFailures).toBe(1);
    b.stop();
  });

  it("T4 a hung sweep: no second query, reported overdue once, stale; its late answer cannot revive it", async () => {
    const reported: unknown[] = [];
    const { clk, store, b } = setup(new Set(["s"]), { onSweepError: (e) => reported.push(e) });
    const c = conn();
    b.bind("s", c, b.stamp());
    b.start();
    await vi.advanceTimersByTimeAsync(500); // tick 1: the query is sent, never answered
    expect(store.queries).toHaveLength(1);
    for (let i = 0; i < 8; i++) {
      clk.advance(500);
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(store.queries).toHaveLength(1); // overlapping sweeps never accumulate
    expect(b.overdueSweeps).toBe(1);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toBeInstanceOf(SweepOverdueError);
    expect((reported[0] as Error).name).toBe("SweepOverdueError");
    expect(b.sweepFailures).toBe(0); // pending is not failed
    expect(b.eligibility("s", c)).toBe("stale");

    store.queries[0]!.answer(); // 4 s late: its stamp is 4 s old
    await flush();
    expect(b.eligibility("s", c)).toBe("stale");
    await vi.advanceTimersByTimeAsync(500); // the next tick sweeps again
    expect(store.queries).toHaveLength(2);
    store.queries[1]!.answer();
    await flush();
    expect(b.eligibility("s", c)).toBe("eligible");
    b.stop();
  });

  it("T5 time: monotonic advance, a suspended host (wall moves, monotonic stands) and wall steps all fail closed", async () => {
    const { clk, store, b } = setup();
    const c = conn();
    const reverify = async () => {
      const p = b.sweep();
      store.queries.at(-1)!.answer();
      await p;
      expect(b.eligibility("s", c)).toBe("eligible");
    };
    b.bind("s", c, b.stamp());
    b.start();

    clk.c.mono += F + 1; // monotonic only (wall clock slewed slow)
    expect(b.eligibility("s", c)).toBe("stale");
    await reverify();

    clk.c.wall += 60 * 60_000; // suspended for an hour: CLOCK_MONOTONIC did not move
    expect(b.eligibility("s", c)).toBe("stale");
    await reverify();

    clk.c.wall -= 60 * 60_000; // wall clock stepped back an hour
    expect(b.eligibility("s", c)).toBe("stale");
    await reverify();

    clk.c.wall -= 1; // even a 1 ms backward step is not trusted
    expect(b.eligibility("s", c)).toBe("stale");
    b.stop();
  });

  it("T7 revoked or ended sessions stay ineligible; a revoked session is not bound again", async () => {
    const live = new Set(["a", "b"]);
    const { store, b } = setup(live);
    const [ca, cb] = [conn(), conn()];
    b.bind("a", ca, b.stamp());
    b.bind("b", cb, b.stamp());
    b.start();
    expect(b.revoke("a")).toBe(1);
    expect(ca.closeForIdentity).toHaveBeenCalledWith(SESSION_REVOKED_CLOSE, "session revoked");
    expect(b.eligibility("a", ca)).toBe("not-bound");
    expect(b.bind("a", ca, b.stamp())).toBe(false);
    expect(b.eligibility("a", ca)).toBe("not-bound");

    live.delete("b"); // expired / revoked by another process
    const p = b.sweep();
    store.queries[0]!.answer();
    expect(await p).toBe(1);
    expect(cb.closeForIdentity).toHaveBeenCalledWith(SESSION_REVOKED_CLOSE, "session ended");
    expect(b.eligibility("b", cb)).toBe("not-bound");
    b.stop();
  });

  it("T8 delayed / out-of-order answers: a revoked, replaced or uncovered session is never refreshed", async () => {
    const { clk, store, b } = setup(new Set(["r", "x", "late", "u"]));
    const [cr, cx1, cx2, cl, cu] = [conn(), conn(), conn(), conn(), conn()];
    b.bind("r", cr, b.stamp());
    b.bind("x", cx1, b.stamp());
    b.start();
    clk.advance(F + 1); // both stale
    const p = b.sweep(); // covers r and x
    b.revoke("r"); // revoked here while the query is in flight
    b.unbind("x", cx1); // x's only connection closed ...
    b.bind("x", cx2); // ... and a new one bound without a verification (a new binding)
    b.bind("late", cl); // bound after the sweep started: not covered
    store.queries[0]!.answer(["late", "u"]); // the answer even names sessions it was not asked about
    await p;
    expect(b.eligibility("r", cr)).toBe("not-bound");
    expect(b.bind("r", cr)).toBe(false);
    expect(b.eligibility("x", cx2)).toBe("stale");
    expect(b.eligibility("late", cl)).toBe("stale");
    b.bind("u", cu);
    expect(b.eligibility("u", cu)).toBe("stale");

    // A newer verification is never moved back by an older one that answers later.
    const older = b.stamp();
    clk.advance(1000);
    b.bind("u", cu, b.stamp());
    b.bind("u", cu, older);
    clk.advance(F - 500);
    expect(b.eligibility("u", cu)).toBe("eligible");
    b.stop();
  });

  it("T9 stop() while a sweep is pending: not eligible, the answer is discarded, restart needs a new verification", async () => {
    const { store, b } = setup(new Set(["s", "gone"]));
    const [c, g] = [conn(), conn()];
    b.bind("s", c, b.stamp());
    b.bind("gone", g, b.stamp());
    b.start();
    const p = b.sweep();
    b.stop();
    expect(b.eligibility("s", c)).toBe("not-running");
    store.queries[0]!.answer(); // says s live and "gone" dead: both ignored after the stop
    expect(await p).toBe(0);
    expect(g.closeForIdentity).not.toHaveBeenCalled();

    b.start();
    expect(b.eligibility("s", c)).toBe("stale"); // the stop forgot every verification
    const again = b.sweep();
    store.queries[1]!.answer();
    await again;
    expect(b.eligibility("s", c)).toBe("eligible");
    b.stop();
  });

  it("T9b a query still pending at stop() blocks a second one after restart until it settles", async () => {
    const { store, b } = setup();
    const c = conn();
    b.bind("s", c, b.stamp());
    b.start();
    const first = b.sweep();
    b.stop();
    b.start();
    expect(await b.sweep()).toBe(0); // no second query while the first is in flight
    expect(store.queries).toHaveLength(1);
    store.queries[0]!.answer();
    await first;
    const second = b.sweep();
    expect(store.queries).toHaveLength(2);
    store.queries[1]!.answer();
    await second;
    expect(b.eligibility("s", c)).toBe("eligible");
    b.stop();
  });

  it("the freshness bound is validated: at least two sweep intervals, at most 30 s, an integer", () => {
    const mk = (verificationFreshnessMs: number, sweepIntervalMs = 500) =>
      new SessionBindings(async () => new Set(), { verificationFreshnessMs, sweepIntervalMs });
    expect(() => mk(999)).toThrow(RangeError);
    expect(() => mk(1000)).not.toThrow();
    expect(() => mk(30_001)).toThrow(RangeError);
    expect(() => mk(1500.5)).toThrow(RangeError);
    expect(() => mk(Number.NaN)).toThrow(RangeError);
    expect(F).toBe(2000);
  });
});

// ---------------------------------------------------------------------------------------------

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

interface LogLine {
  level: string;
  fields: Record<string, unknown>;
  msg: string;
}

function captureLog() {
  const lines: LogLine[] = [];
  const at =
    (level: string) =>
    (a: unknown, b?: string): void => {
      if (typeof a === "string") lines.push({ level, fields: {}, msg: a });
      else lines.push({ level, fields: a as Record<string, unknown>, msg: b ?? "" });
    };
  const log = {
    level: "debug",
    info: at("info"),
    debug: at("debug"),
    warn: at("warn"),
    error: at("error"),
    fatal: at("fatal"),
    trace: at("trace"),
    silent: () => undefined,
    child: () => log,
  };
  return { log: log as unknown as FastifyBaseLogger, lines };
}

const SESSION: SessionRecord = Object.freeze({
  sessionId: randomUUID(),
  playerId: "0193f6a2-7c1e-7d40-be5f-708192031425",
  tenantId: "default",
  kind: "guest",
  expiresAt: new Date(Date.now() + 60_000),
});
const TICKET = "A".repeat(43);

describe("R-10 B: the gateway enforcement point (real SessionBindings, test-double socket)", () => {
  function wired(
    opts: {
      redeem?: (clk: ReturnType<typeof clocks>) => Promise<AuthenticateOutcome>;
      eligibility?: GatewayIdentity["eligibility"];
      burst?: number;
    } = {},
  ) {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const clk = clocks();
    const store = manualStore(new Set([SESSION.sessionId]));
    const bindings = new SessionBindings(store.live, { now: clk.now, wallNow: clk.wallNow });
    const eligibilityCalls = { n: 0 };
    const identity: GatewayIdentity = {
      redeemTicket: () =>
        opts.redeem ? opts.redeem(clk) : Promise.resolve({ kind: "ok", session: SESSION }),
      stamp: () => bindings.stamp(),
      bind: (s, c, v) => bindings.bind(s, c, v),
      unbind: (s, c) => bindings.unbind(s, c),
      eligibility: (s, c) => {
        eligibilityCalls.n++;
        return opts.eligibility ? opts.eligibility(s, c) : bindings.eligibility(s, c);
      },
    };
    const socket = new FakeSocket();
    const { log, lines } = captureLog();
    const connection = new GatewayConnection({
      socket,
      connectionId: randomUUID(),
      log,
      limits: {
        helloTimeoutMs: 10_000,
        messageRatePerSecond: 0.001,
        messageBurst: opts.burst ?? 100,
        heartbeatIntervalMs: 60_000,
        tickHz: 60,
      },
      onClosed: () => undefined,
      identity,
      address: "127.0.0.1",
    });
    connection.start();
    socket.frame(helloFrame());
    bindings.start();
    return { clk, store, bindings, socket, connection, lines, eligibilityCalls };
  }

  const authenticate = async (h: ReturnType<typeof wired>) => {
    h.socket.frame(clientFrame("auth.resume", { ticket: TICKET }));
    await waitFor(() => h.socket.sent.some((f) => f.t === "auth.ok"));
  };

  /** Send every money command; their answer codes, in order. */
  const money = (h: ReturnType<typeof wired>) => {
    const before = h.socket.sent.length;
    const ids = MONEY.map(([t, p]) => {
      const f = clientFrame(t, p);
      h.socket.frame(f);
      return JSON.parse(f).id as string;
    });
    const answers = h.socket.sent.slice(before);
    expect(answers.map((a) => a.re)).toEqual(ids);
    expect(answers.every((a) => a.t === "error")).toBe(true);
    return answers.map((a) => a.p.code);
  };

  const notVerified = (lines: LogLine[]) =>
    lines.filter((l) => l.msg === "privileged command refused: session not verified");

  it("T1/T11 authenticated and verified: the guard answers ok with the player, the commands stay disabled", async () => {
    const h = wired();
    await authenticate(h);
    const d = h.connection.authorizePrivileged();
    expect(d).toEqual({ ok: true, player: h.connection.identity });
    expect(money(h)).toEqual(["server-busy", "server-busy", "server-busy"]);
    expect(h.eligibilityCalls.n).toBe(4); // the guard ran for each command
    expect(notVerified(h.lines)).toEqual([]);
    expect(
      h.lines.filter((l) => l.msg === "privileged command refused: not available"),
    ).toHaveLength(3);
    expect(h.socket.closedWith).toBeNull();
    h.bindings.stop();
  });

  it("T5/T11 stale verification: refused with today's answer (server-busy), logged with its reason; socket stays open", async () => {
    const h = wired();
    await authenticate(h);
    h.clk.advance(F + 1);
    expect(h.connection.authorizePrivileged()).toEqual({ ok: false, reason: "stale" });
    expect(money(h)).toEqual(["server-busy", "server-busy", "server-busy"]);
    expect(notVerified(h.lines).map((l) => l.fields)).toEqual(
      MONEY.map(([type]) => ({ type, reason: "stale" })),
    );
    expect(notVerified(h.lines).every((l) => l.level === "info")).toBe(true);
    expect(h.socket.closedWith).toBeNull();
    expect(h.connection.authState).toBe("authenticated");
    expect(h.connection.identity).toBeDefined(); // the cached identity alone authorizes nothing

    // Unprivileged requests never consult the guard.
    const calls = h.eligibilityCalls.n;
    h.socket.frame(clientFrame("sync.request", {}));
    h.socket.frame(clientFrame("ping", { clientTs: 1 }));
    expect(h.socket.sent.slice(-2).map((f) => f.p.code)).toEqual(["server-busy", "server-busy"]);
    expect(h.eligibilityCalls.n).toBe(calls);

    // T6: a successful sweep makes it eligible again.
    const p = h.bindings.sweep();
    h.store.queries[0]!.answer();
    await p;
    expect(h.connection.authorizePrivileged().ok).toBe(true);
    h.bindings.stop();
  });

  it("the redemption stamp is taken BEFORE the ticket is sent: a slow redemption binds a stale session", async () => {
    const h = wired({
      redeem: async (clk) => {
        clk.advance(F + 100); // the statement answered 2.1 s after it was sent
        return { kind: "ok", session: SESSION };
      },
    });
    await authenticate(h);
    expect(h.connection.authState).toBe("authenticated");
    expect(h.connection.authorizePrivileged()).toEqual({ ok: false, reason: "stale" });
    h.bindings.stop();
  });

  it("T9 stopped service: not-running; an eligibility check that throws is a refusal", async () => {
    const h = wired();
    await authenticate(h);
    h.bindings.stop();
    expect(h.connection.authorizePrivileged()).toEqual({ ok: false, reason: "not-running" });
    expect(money(h)).toEqual(["server-busy", "server-busy", "server-busy"]);

    const t = wired({
      eligibility: () => {
        throw new Error("indeterminate");
      },
    });
    await authenticate(t);
    expect(t.connection.authorizePrivileged()).toEqual({ ok: false, reason: "stale" });
    expect(money(t)).toEqual(["server-busy", "server-busy", "server-busy"]);
    expect(t.socket.closedWith).toBeNull();
    t.bindings.stop();
  });

  it("T7 revoked: closed 4003 as before, and the guard refuses afterwards", async () => {
    const h = wired();
    await authenticate(h);
    h.bindings.revoke(SESSION.sessionId);
    expect(h.socket.sent.at(-1)).toMatchObject({ t: "error", p: { code: "auth-expired" } });
    expect(h.socket.closedWith).toEqual({ code: CLOSE.AUTH_FAILED, reason: "session revoked" });
    expect(h.connection.authorizePrivileged()).toEqual({ ok: false, reason: "closed" });
    h.bindings.stop();
  });

  it("T10 anonymous and pending connections: auth-required as before, the guard says anonymous", async () => {
    const h = wired();
    expect(h.connection.authorizePrivileged()).toEqual({ ok: false, reason: "anonymous" });
    expect(money(h)).toEqual(["auth-required", "auth-required", "auth-required"]);
    expect(notVerified(h.lines)).toEqual([]);

    let answer!: (o: AuthenticateOutcome) => void;
    const p = wired({ redeem: () => new Promise((r) => (answer = r)) });
    p.socket.frame(clientFrame("auth.resume", { ticket: TICKET }));
    expect(p.connection.authState).toBe("pending");
    expect(p.connection.authorizePrivileged()).toEqual({ ok: false, reason: "anonymous" });
    expect(money(p)).toEqual(["auth-required", "auth-required", "auth-required"]);
    answer({ kind: "refused" });
    h.bindings.stop();
    p.bindings.stop();
  });

  it("T12 the rate limit still runs before the guard (4008), unchanged", async () => {
    const h = wired({ burst: 4 }); // hello + auth.resume + 2 commands fit
    await authenticate(h);
    const [t, p] = MONEY[0];
    h.socket.frame(clientFrame(t, p));
    h.socket.frame(clientFrame(t, p));
    expect(h.eligibilityCalls.n).toBe(2);
    h.socket.frame(clientFrame(t, p));
    expect(h.socket.sent.at(-1)).toMatchObject({ t: "error", p: { code: "rate-limited" } });
    expect(h.socket.closedWith?.code).toBe(CLOSE.RATE_LIMITED);
    expect(h.eligibilityCalls.n).toBe(2);
    h.bindings.stop();
  });

  it("T11 the privilege table: exactly the money/bonus commands, exhaustive, answers unchanged", () => {
    expect(Object.keys(PRIVILEGE).sort()).toEqual(Object.keys(REFUSALS_AUTHENTICATED).sort());
    const privileged = Object.entries(PRIVILEGE)
      .filter(([, v]) => v === "privileged")
      .map(([k]) => k)
      .sort();
    expect(privileged).toEqual(["bet.cashout", "bet.place", "bonus.pick"]);
    for (const t of ["hello", "auth.resume", "sync.request", "ping"] as const) {
      expect(isPrivilegedRequest(t)).toBe(false);
    }
    for (const [t] of MONEY) {
      expect(isPrivilegedRequest(t)).toBe(true);
      expect(REFUSALS[t]).toBe("auth-required");
      expect(REFUSALS_AUTHENTICATED[t]).toBe("server-busy");
    }
  });
});

// ---------------------------------------------------------------------------------------------

describe("R-10 C: in the running app (real HTTP + WebSocket on loopback, in-memory store)", () => {
  let app: IdentityApp | undefined;
  let clients: TestClient[] = [];
  afterEach(async () => {
    for (const c of clients) c.close();
    await app?.close();
    app = undefined;
    clients = [];
  });

  const FAST = { bindings: { sweepIntervalMs: 50, verificationFreshnessMs: 300 } };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  function flakyStore() {
    const store = new MemoryIdentityStore();
    const real = store.liveSessions.bind(store);
    const ctl = { mode: "up" as "up" | "down" | "hang", queries: 0 };
    store.liveSessions = (ids, idle) => {
      ctl.queries++;
      if (ctl.mode === "down") return Promise.reject(new Error(OUTAGE_DETAIL));
      if (ctl.mode === "hang") return new Promise<never>(() => undefined);
      return real(ids, idle);
    };
    return { store, ctl };
  }

  async function authenticated(a: IdentityApp) {
    const g = await a.guest();
    const ticket = await a.ticket(g.token);
    const client = await openSession(a);
    clients.push(client);
    sendResume(client, ticket);
    expect(decoded(await client.next()).t).toBe("auth.ok");
    return { client, g, ticket };
  }

  async function moneyCodes(client: TestClient) {
    const codes: unknown[] = [];
    for (const [t, p] of MONEY) {
      client.send(clientFrame(t, p));
      codes.push(decoded(await client.next()).p.code);
    }
    return codes;
  }

  const lines = (a: IdentityApp, msg: string) =>
    a.logs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => typeof l.msg === "string" && l.msg.startsWith(msg));

  it("T3/T6/T10 outage → stale (server-busy, logged, socket open) → recovery → verified; spectators unchanged", async () => {
    const { store, ctl } = flakyStore();
    app = await startIdentityApp(store, FAST);
    const { client, g, ticket } = await authenticated(app);
    const spectator = await openSession(app);
    clients.push(spectator);

    expect(await moneyCodes(client)).toEqual(["server-busy", "server-busy", "server-busy"]);
    expect(lines(app, "privileged command refused: not available")).toHaveLength(3);
    expect(lines(app, "privileged command refused: session not verified")).toHaveLength(0);

    ctl.mode = "down";
    await waitFor(() => app!.identity.bindings.sweepFailures >= 2, 3000);
    await sleep(400); // past the 300 ms freshness bound
    expect(await moneyCodes(client)).toEqual(["server-busy", "server-busy", "server-busy"]);
    const stale = lines(app, "privileged command refused: session not verified");
    expect(stale.map((l) => [l.type, l.reason, l.level])).toEqual(
      MONEY.map(([t]) => [t, "stale", 30]),
    );
    expect(client.socket.readyState).toBe(WebSocket.OPEN); // no socket is closed for it
    expect(app.gateway.authenticatedCount()).toBe(1);
    expect(await moneyCodes(spectator)).toEqual([
      "auth-required",
      "auth-required",
      "auth-required",
    ]);

    ctl.mode = "up";
    const failures = app.identity.bindings.sweepFailures;
    await sleep(250); // several 50 ms sweeps succeed
    expect(app.identity.bindings.sweepFailures - failures).toBeLessThanOrEqual(1);
    expect(await moneyCodes(client)).toEqual(["server-busy", "server-busy", "server-busy"]);
    expect(lines(app, "privileged command refused: session not verified")).toHaveLength(3);
    expect(lines(app, "privileged command refused: not available")).toHaveLength(6);

    const all = app.logs.join("\n");
    expect(all).not.toMatch(/hunter2|ECONNREFUSED|10\.9\.8\.7|aquadive_app/);
    expect(all).not.toContain(g.token);
    expect(all).not.toContain(ticket);
  });

  it("T4/T9 hung sweep: one query, one overdue line, stale; app.close() with it pending completes", async () => {
    const { store, ctl } = flakyStore();
    app = await startIdentityApp(store, FAST);
    const { client } = await authenticated(app);
    const queries = ctl.queries;
    ctl.mode = "hang";
    await waitFor(() => app!.identity.bindings.overdueSweeps === 1, 3000);
    await sleep(300);
    expect(ctl.queries - queries).toBe(1); // no sweep piled up behind the hung one
    expect(app.identity.bindings.overdueSweeps).toBe(1);
    expect(app.identity.bindings.sweepFailures).toBe(0);
    const overdue = lines(app, "identity session sweep overdue");
    expect(overdue).toHaveLength(1);
    expect(overdue[0]).toMatchObject({ level: 50, errName: "SweepOverdueError", overdueSweeps: 1 });
    expect(lines(app, "identity session sweep failed")).toHaveLength(0);
    expect(await moneyCodes(client)).toEqual(["server-busy", "server-busy", "server-busy"]);
    expect(lines(app, "privileged command refused: session not verified")).toHaveLength(3);
    expect(client.socket.readyState).toBe(WebSocket.OPEN);

    const t0 = performance.now();
    await app.close(); // stops the sweep with the query still pending; sockets 1001
    app = undefined;
    expect(performance.now() - t0).toBeLessThan(3000);
  });

  it("T7 revoked by another process: the sweep still closes 4003 (< 1 s); a revoked session never authenticates again", async () => {
    const { store } = flakyStore();
    app = await startIdentityApp(store, FAST);
    const { client, g } = await authenticated(app);
    store.revokeElsewhere(store.sessionOf(g.playerId));
    expect(decoded(await client.next())).toMatchObject({ t: "error", p: { code: "auth-expired" } });
    const closed = await client.closed;
    expect(closed).toMatchObject({ code: SESSION_REVOKED_CLOSE });
    await waitFor(() => app!.gateway.authenticatedCount() === 0);
    expect((await req(app.port, "POST", "/ws-ticket", withCookie(g.token))).status).toBe(401);
  });
});
