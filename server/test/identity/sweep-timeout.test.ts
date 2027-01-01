// R-10 D2: the client-side timeout of the revocation sweep query (PgIdentityStore.liveSessions).
//
// The REAL driver path runs here (pg@8.23.1 Pool + Client from persistence/db.ts `createPool`, the
// real PgIdentityStore and a real SessionBindings) against a FAKE PostgreSQL server: a loopback TCP
// server that speaks just enough of the v3 wire protocol (startup, extended query, simple query,
// terminate) and answers, fails, hangs or answers late on command. It shows what the driver and
// the pool do with a timed-out query: the promise rejects, the connection is destroyed (the server
// sees the socket close), the pool slot is freed, and a late answer reaches no one.
//
// NOT PostgreSQL evidence: the fake runs no SQL and has no statement_timeout, lock_timeout or
// backend lifecycle. What a real server does with the orphaned statement is NOT RUN here.
import { createServer, type AddressInfo, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_REVOKED_CLOSE, SessionBindings } from "../../src/identity/bindings";
import { IDENTITY_POOL, identityRuntime } from "../../src/identity-runtime";
import { createPool } from "../../src/persistence/db";
import {
  LIVE_SESSIONS_QUERY_TIMEOUT_MS,
  PgIdentityStore,
} from "../../src/persistence/identity-store";
import { clientFrame } from "../helpers/client";
import type { TestClient } from "../helpers/client";
import {
  decoded,
  openSession,
  sendResume,
  startIdentityApp,
  type IdentityApp,
} from "../helpers/identity-app";
import { MemoryIdentityStore } from "../helpers/memory-identity-store";
import { waitFor } from "../helpers/server";

// ---------------------------------------------------------------------------------------------
// A fake PostgreSQL server (protocol 3.0, trust authentication, text results).

type Mode =
  | { readonly kind: "answer"; readonly delayMs?: number }
  | { readonly kind: "error"; readonly code: string }
  | { readonly kind: "hang" };

const ANSWER: Mode = { kind: "answer" };
const HANG: Mode = { kind: "hang" };
const late = (delayMs: number): Mode => ({ kind: "answer", delayMs });

interface Conn {
  buf: Buffer;
  started: boolean;
  closed: boolean;
  pending: boolean;
  /** A query on this connection was left unanswered (hang) or answered too late. */
  stalled: boolean;
  ids: string[];
}

const int16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeInt16BE(n);
  return b;
};
const int32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const cstr = (s: string) => Buffer.from(`${s}\0`, "utf8");
const msg = (type: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(type, "ascii"), int32(body.length + 4), body]);
};
const READY = msg("Z", Buffer.from("I"));

/** `{"a","b"}` (pg's array text format, utils.arrayString) → ["a", "b"]. */
function arrayParam(text: string): string[] {
  const inner = text.replace(/^\{|\}$/g, "");
  return inner === "" ? [] : inner.split(",").map((s) => s.replace(/^"|"$/g, ""));
}

/** The first parameter of a Bind message, as text (null for NULL or no parameter). */
function firstBindParam(body: Buffer): string | null {
  let o = body.indexOf(0) + 1; // portal
  o = body.indexOf(0, o) + 1; // statement
  const formats = body.readInt16BE(o);
  o += 2 + 2 * formats;
  if (body.readInt16BE(o) === 0) return null;
  o += 2;
  const len = body.readInt32BE(o);
  return len < 0 ? null : body.subarray(o + 4, o + 4 + len).toString("utf8");
}

async function startFakePg() {
  const conns = new Set<Conn>();
  const fake = {
    /** Modes for the next queries, in order; then `mode`. */
    script: [] as Mode[],
    mode: ANSWER as Mode,
    /** Which requested ids the "database" reports live (default: all of them). */
    live: (ids: string[]) => ids,
    opened: 0,
    closedSockets: 0,
    queries: 0,
    maxOpen: 0,
    maxPending: 0,
    /** Answers that were due after the client had already closed the connection. */
    droppedAnswers: 0,
    /** Queries received on a connection that had already stalled (must stay 0). */
    reusedAfterStall: 0,
    terminates: 0,
    get open() {
      return [...conns].filter((c) => !c.closed).length;
    },
    get pending() {
      return [...conns].filter((c) => c.pending && !c.closed).length;
    },
    url: "",
    close: async () => undefined,
  };
  const sockets = new Set<Socket>();

  const server = createServer((socket) => {
    const c: Conn = {
      buf: Buffer.alloc(0),
      started: false,
      closed: false,
      pending: false,
      stalled: false,
      ids: [],
    };
    conns.add(c);
    sockets.add(socket);
    fake.opened++;
    fake.maxOpen = Math.max(fake.maxOpen, fake.open);
    socket.on("error", () => undefined); // ECONNRESET when the client destroys its socket
    socket.on("close", () => {
      c.closed = true;
      fake.closedSockets++;
      sockets.delete(socket);
    });

    const respond = (extended: boolean) => {
      const mode = fake.script.shift() ?? fake.mode;
      fake.queries++;
      if (c.stalled) fake.reusedAfterStall++;
      c.pending = true;
      fake.maxPending = Math.max(fake.maxPending, fake.pending);
      const ids = fake.live(c.ids);
      const reply = () => {
        if (c.closed || socket.destroyed) {
          fake.droppedAnswers++;
          return;
        }
        c.pending = false;
        const pre = extended ? [msg("1"), msg("2")] : [];
        if (mode.kind === "error") {
          socket.write(
            Buffer.concat([
              ...pre,
              msg(
                "E",
                Buffer.from("S"),
                cstr("ERROR"),
                Buffer.from("C"),
                cstr(mode.code),
                Buffer.from("M"),
                cstr("canceling statement due to statement timeout"),
                Buffer.from([0]),
              ),
              READY,
            ]),
          );
          return;
        }
        const field = Buffer.concat([
          cstr("id"),
          int32(0),
          int16(0),
          int32(25),
          int16(-1),
          int32(-1),
          int16(0),
        ]);
        const rows = ids.map((id) => {
          const v = Buffer.from(id, "utf8");
          return msg("D", int16(1), int32(v.length), v);
        });
        socket.write(
          Buffer.concat([
            ...pre,
            msg("T", int16(1), field),
            ...rows,
            msg("C", cstr(`SELECT ${rows.length}`)),
            READY,
          ]),
        );
      };
      if (mode.kind === "hang" || (mode.kind === "answer" && mode.delayMs !== undefined)) {
        c.stalled = mode.kind === "hang" || mode.delayMs! >= TIMEOUT;
      }
      if (mode.kind === "hang") return;
      if (mode.kind === "answer" && mode.delayMs !== undefined) setTimeout(reply, mode.delayMs);
      else reply();
    };

    socket.on("data", (chunk: Buffer) => {
      c.buf = Buffer.concat([c.buf, chunk]);
      for (;;) {
        if (!c.started) {
          if (c.buf.length < 8) return;
          const len = c.buf.readInt32BE(0);
          if (c.buf.length < len) return;
          const code = c.buf.readInt32BE(4);
          c.buf = c.buf.subarray(len);
          if (code === 80877103) {
            socket.write("N"); // SSLRequest: no TLS
            continue;
          }
          c.started = true;
          socket.write(
            Buffer.concat([
              msg("R", int32(0)), // AuthenticationOk
              msg("K", int32(4242), int32(77)), // BackendKeyData
              READY,
            ]),
          );
          continue;
        }
        if (c.buf.length < 5) return;
        const type = String.fromCharCode(c.buf[0]!);
        const total = 1 + c.buf.readInt32BE(1);
        if (c.buf.length < total) return;
        const body = c.buf.subarray(5, total);
        c.buf = c.buf.subarray(total);
        if (type === "B") {
          const p = firstBindParam(body);
          c.ids = p === null ? [] : arrayParam(p);
        } else if (type === "S") respond(true);
        else if (type === "Q") {
          c.ids = [];
          respond(false);
        } else if (type === "X") {
          fake.terminates++;
          socket.end();
        }
        // P (parse), D (describe), E (execute), H (flush): nothing to answer before Sync.
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  fake.url = `postgres://aquadive_app:not-a-secret@127.0.0.1:${port}/aquadive`;
  fake.close = async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return fake;
}

type FakePg = Awaited<ReturnType<typeof startFakePg>>;

// ---------------------------------------------------------------------------------------------

const SID = "0193f6a2-7c1e-7a10-8b2c-4d5e6f708193";
const TIMEOUT = 100; // the store's client-side bound in these tests (default 1,500 ms)
const FRESH = 400;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errText = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

let fake: FakePg | undefined;
let pools: ReturnType<typeof createPool>[] = [];
let toStop: { stop(): void }[] = [];
let unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => void unhandled.push(reason);

beforeEach(async () => {
  unhandled = [];
  process.on("unhandledRejection", onUnhandled);
  fake = await startFakePg();
});

afterEach(async () => {
  for (const s of toStop) s.stop();
  toStop = [];
  for (const p of pools) if (!p.ending) await p.end();
  pools = [];
  // A connection that carried a timed-out query is never used again (destroyed, not pooled).
  expect(fake?.reusedAfterStall ?? 0).toBe(0);
  await fake?.close();
  fake = undefined;
  await sleep(20);
  process.off("unhandledRejection", onUnhandled);
  expect(unhandled).toEqual([]); // property 9: no unhandled rejection in any test
});

function pool() {
  const p = createPool(fake!.url, IDENTITY_POOL);
  pools.push(p);
  return p;
}

/** A real SessionBindings sweeping through the real store and driver; SID bound, unverified. */
function sweeping(timeoutMs = TIMEOUT) {
  const p = pool();
  const store = new PgIdentityStore(p, { liveSessionsTimeoutMs: timeoutMs });
  const errors: unknown[] = [];
  const bindings = new SessionBindings((ids) => store.liveSessions(ids, 3600), {
    sweepIntervalMs: 50,
    verificationFreshnessMs: FRESH,
    onSweepError: (e) => errors.push(e),
  });
  const connection = { closeForIdentity: vi.fn() };
  expect(bindings.bind(SID, connection)).toBe(true);
  bindings.start();
  toStop.push(bindings);
  return { pool: p, store, bindings, connection, errors };
}

describe("R-10 D2: sweep query timeout over the real pg driver (fake wire server; NOT PostgreSQL)", () => {
  it("the bound: default 1,500 ms (provisional), validated, and only on liveSessions", () => {
    expect(LIVE_SESSIONS_QUERY_TIMEOUT_MS).toBe(1_500);
    const p = pool();
    for (const bad of [0, -1, 1.5, 60_001, Number.NaN]) {
      expect(() => new PgIdentityStore(p, { liveSessionsTimeoutMs: bad })).toThrow(RangeError);
    }
    expect(() => new PgIdentityStore(p, { liveSessionsTimeoutMs: 60_000 })).not.toThrow();
    expect(() => new PgIdentityStore(p)).not.toThrow();
  });

  it("answers before the timeout (a slow one too): verified, one connection reused, no failure", async () => {
    fake!.script = [late(TIMEOUT / 2)]; // slow, but inside the bound
    const s = sweeping();
    await waitFor(() => s.bindings.eligibility(SID, s.connection) === "eligible");
    const queries = fake!.queries;
    await waitFor(() => fake!.queries >= queries + 3);
    expect(s.bindings.eligibility(SID, s.connection)).toBe("eligible");
    expect(s.bindings.sweepFailures).toBe(0);
    expect(s.errors).toEqual([]);
    expect(fake!.opened).toBe(1); // the pool reuses its one connection
    expect(s.pool.totalCount).toBe(1);
    expect(s.connection.closeForIdentity).not.toHaveBeenCalled();
  });

  it("the query fails (server error): counted, refreshes nothing, closes nothing", async () => {
    fake!.mode = { kind: "error", code: "57014" };
    const s = sweeping();
    await waitFor(() => s.bindings.sweepFailures >= 3);
    expect(s.bindings.eligibility(SID, s.connection)).toBe("stale");
    expect(s.errors.length).toBe(s.bindings.sweepFailures);
    expect(s.errors.every((e) => (e as { code?: string }).code === "57014")).toBe(true);
    expect(s.bindings.overdueSweeps).toBe(0);
    expect(s.connection.closeForIdentity).not.toHaveBeenCalled();
    expect(fake!.maxPending).toBe(1);
  });

  it("the query never answers: rejected at the bound as a failure, its socket destroyed, then recovery", async () => {
    // Verified first, then the database stops answering.
    const s = sweeping();
    await waitFor(() => s.bindings.eligibility(SID, s.connection) === "eligible");
    fake!.script = [HANG];
    fake!.mode = HANG;
    const failures = s.bindings.sweepFailures;
    const t0 = performance.now();
    await waitFor(() => s.bindings.sweepFailures >= failures + 1, 2000);
    const waited = performance.now() - t0;
    expect(waited).toBeGreaterThanOrEqual(TIMEOUT - 5);
    expect(waited).toBeLessThan(TIMEOUT + 60 + 200); // bound + one 50 ms tick + slack
    expect(errText(s.errors.at(-1))).toBe("Error: Query read timeout");
    await waitFor(() => fake!.closedSockets >= 1); // the client destroyed the hung connection
    expect(fake!.terminates).toBe(0); // destroyed, not a graceful Terminate it would wait on

    // Stale once the last real verification is older than the bound: the timeout proved nothing.
    await sleep(FRESH);
    expect(s.bindings.eligibility(SID, s.connection)).toBe("stale");
    expect(s.connection.closeForIdentity).not.toHaveBeenCalled(); // no socket closed for it

    // Recovery needs a fresh successful query, never on a connection that stalled.
    fake!.script = [];
    fake!.mode = ANSWER;
    await waitFor(() => s.bindings.eligibility(SID, s.connection) === "eligible", 2000);
    expect(fake!.reusedAfterStall).toBe(0);
    expect(s.bindings.overdueSweeps).toBe(0); // settled within the freshness bound
  });

  it("an answer after the timeout reaches no one: never refreshes, never closes", async () => {
    // Unverified session; the first answer (naming it live) comes 3x too late, then errors.
    fake!.script = [late(TIMEOUT * 3)];
    fake!.mode = { kind: "error", code: "57014" };
    const s = sweeping();
    await waitFor(() => fake!.droppedAnswers === 1, 2000);
    expect(s.bindings.eligibility(SID, s.connection)).toBe("stale");
    expect(errText(s.errors[0])).toBe("Error: Query read timeout");
    await sleep(100);
    expect(s.bindings.eligibility(SID, s.connection)).toBe("stale");
    expect(s.connection.closeForIdentity).not.toHaveBeenCalled();
  });

  it("a revoked session never regains eligibility from a stale (late) answer", async () => {
    const s = sweeping();
    await waitFor(() => s.bindings.eligibility(SID, s.connection) === "eligible");
    // A sweep is sent while the session is still live; its answer will come late.
    fake!.script = [late(TIMEOUT * 3)];
    fake!.mode = HANG;
    const q = fake!.queries;
    await waitFor(() => fake!.queries === q + 1);
    expect(s.bindings.revoke(SID)).toBe(1); // revoked here meanwhile
    expect(s.connection.closeForIdentity).toHaveBeenCalledWith(
      SESSION_REVOKED_CLOSE,
      "session revoked",
    );
    await waitFor(() => fake!.droppedAnswers === 1, 2000);
    expect(s.bindings.eligibility(SID, s.connection)).toBe("not-bound");
    const again = { closeForIdentity: vi.fn() };
    expect(s.bindings.bind(SID, again)).toBe(false);
    expect(s.bindings.eligibility(SID, again)).toBe("not-bound");

    // Revoked by ANOTHER process: the store now says "not live". A late answer that still names
    // it live is dropped; the next answered sweep closes it (4003).
    const other = "0193f6a2-7c1e-7a10-8b2c-4d5e6f708194";
    const c2 = { closeForIdentity: vi.fn() };
    fake!.script = [late(TIMEOUT * 3)]; // computed now (live), delivered too late
    fake!.mode = HANG;
    const q2 = fake!.queries;
    expect(s.bindings.bind(other, c2, s.bindings.stamp())).toBe(true);
    await waitFor(() => fake!.queries === q2 + 1);
    fake!.live = (ids) => ids.filter((id) => id !== other); // revoked elsewhere
    fake!.mode = ANSWER;
    await waitFor(() => c2.closeForIdentity.mock.calls.length === 1, 2000);
    await waitFor(() => fake!.droppedAnswers === 2, 2000);
    expect(c2.closeForIdentity).toHaveBeenCalledTimes(1);
    expect(c2.closeForIdentity).toHaveBeenCalledWith(SESSION_REVOKED_CLOSE, "session ended");
    expect(s.bindings.eligibility(other, c2)).toBe("not-bound");
  });

  it("repeated timeouts do not accumulate: one query at a time, each connection destroyed, pool never exhausted", async () => {
    fake!.mode = HANG;
    const s = sweeping();
    await waitFor(() => s.bindings.sweepFailures >= 8, 5000);
    expect(fake!.maxPending).toBe(1); // never two sweep queries in flight
    expect(fake!.maxOpen).toBeLessThanOrEqual(2); // a destroyed socket may still be closing
    expect(s.pool.totalCount).toBeLessThanOrEqual(1);
    expect(s.pool.waitingCount).toBe(0);
    // Every timed-out connection was replaced (one may be open with its query not yet sent).
    expect(fake!.opened - fake!.queries).toBeGreaterThanOrEqual(0);
    expect(fake!.opened - fake!.queries).toBeLessThanOrEqual(1);
    expect(fake!.queries - s.bindings.sweepFailures).toBeLessThanOrEqual(1);
    expect(s.errors.length).toBe(s.bindings.sweepFailures);
    expect(s.errors.every((e) => errText(e) === "Error: Query read timeout")).toBe(true);
    expect(s.bindings.overdueSweeps).toBe(0);
    expect(s.bindings.eligibility(SID, s.connection)).toBe("stale");

    // More statements than the pool has slots (max 4) still get a connection: nothing leaked.
    const other = new PgIdentityStore(s.pool, { liveSessionsTimeoutMs: 2000 });
    fake!.mode = ANSWER;
    const answers = await Promise.all(
      Array.from({ length: IDENTITY_POOL.max + 2 }, () => other.liveSessions([SID], 3600)),
    );
    expect(answers.every((a) => a.has(SID))).toBe(true);
    await waitFor(() => s.bindings.eligibility(SID, s.connection) === "eligible", 2000);
    const failures = s.bindings.sweepFailures;
    await sleep(200);
    expect(s.bindings.sweepFailures).toBe(failures);
    expect(s.pool.totalCount).toBeLessThanOrEqual(IDENTITY_POOL.max);
  });

  it("shutdown with a hung sweep pending: runtime close() completes at the bound; the failure is handled", async () => {
    fake!.mode = HANG;
    const p = pool(); // owned (and ended) by the runtime
    const runtime = identityRuntime(p); // default store bound (1,500 ms) and sweep (500 ms)
    const bindings = runtime.service.bindings;
    const connection = { closeForIdentity: vi.fn() };
    bindings.bind(SID, connection);
    runtime.service.start();
    await waitFor(() => fake!.pending === 1, 2000);
    const t0 = performance.now();
    await runtime.close(); // stop(), then pool.end(): waits for the pending client to be released
    const took = performance.now() - t0;
    expect(took).toBeLessThan(LIVE_SESSIONS_QUERY_TIMEOUT_MS + 500);
    expect(p.ending).toBe(true);
    expect(p.totalCount).toBe(0);
    await waitFor(() => fake!.open === 0);
    expect(bindings.sweepFailures).toBe(1); // the timed-out sweep, counted once
    expect(bindings.eligibility(SID, connection)).toBe("not-running");
    expect(connection.closeForIdentity).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
// The running app: the gateway's privileged-command guard with the sweep going through the real
// driver (the in-memory store serves guests and tickets; liveSessions is PgIdentityStore → fake).

describe("R-10 D2: the running app with the PostgreSQL sweep path (fake wire server; NOT PostgreSQL)", () => {
  let app: IdentityApp | undefined;
  let clients: TestClient[] = [];
  afterEach(async () => {
    for (const c of clients) c.close();
    await app?.close();
    app = undefined;
    clients = [];
  });

  const ROUND = "4b7c1e0d9a2f5836c1d4e7f0a3b6c9d2e5f8011427394a5b6c7d8e9fa0b1c2d3";
  const MONEY = [
    ["bet.place", { roundId: ROUND, slot: 0, amountMinor: "100", currency: "AQC" }],
    ["bet.cashout", { roundId: ROUND, slot: 0 }],
    ["bonus.pick", { roundId: ROUND, chestId: 1 }],
  ] as const;

  async function moneyCodes(client: TestClient) {
    const codes: unknown[] = [];
    for (const [t, p] of MONEY) {
      client.send(clientFrame(t, p));
      codes.push(decoded(await client.next()).p.code);
    }
    return codes;
  }

  const lines = (a: IdentityApp, m: string) =>
    a.logs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => typeof l.msg === "string" && l.msg.startsWith(m));

  it("hung database: sweeps time out → stale → privileged refused (socket open); spectator unchanged; recovery", async () => {
    const store = new MemoryIdentityStore();
    const pg = new PgIdentityStore(pool(), { liveSessionsTimeoutMs: TIMEOUT });
    store.liveSessions = (ids, idle) => pg.liveSessions(ids, idle);
    app = await startIdentityApp(store, {
      bindings: { sweepIntervalMs: 50, verificationFreshnessMs: 300 },
    });
    const g = await app.guest();
    const ticket = await app.ticket(g.token);
    const client = await openSession(app);
    clients.push(client);
    sendResume(client, ticket);
    expect(decoded(await client.next()).t).toBe("auth.ok");
    const spectator = await openSession(app);
    clients.push(spectator);

    await waitFor(() => fake!.queries >= 2); // verified through the driver
    expect(await moneyCodes(client)).toEqual(["server-busy", "server-busy", "server-busy"]);
    expect(lines(app, "privileged command refused: not available")).toHaveLength(3);

    fake!.mode = HANG;
    await waitFor(() => app!.identity.bindings.sweepFailures >= 2, 3000);
    await sleep(350); // past the 300 ms freshness bound
    expect(await moneyCodes(client)).toEqual(["server-busy", "server-busy", "server-busy"]);
    expect(
      lines(app, "privileged command refused: session not verified").map((l) => l.reason),
    ).toEqual(["stale", "stale", "stale"]);
    const failed = lines(app, "identity session sweep failed");
    expect(failed.length).toBeGreaterThanOrEqual(2);
    expect(failed.every((l) => l.errName === "Error")).toBe(true);
    expect(client.socket.readyState).toBe(WebSocket.OPEN); // no socket closed for staleness
    expect(app.gateway.authenticatedCount()).toBe(1);
    expect(await moneyCodes(spectator)).toEqual([
      "auth-required",
      "auth-required",
      "auth-required",
    ]);
    expect(fake!.maxPending).toBe(1);

    fake!.mode = ANSWER;
    const failures = app.identity.bindings.sweepFailures;
    const q = fake!.queries;
    await waitFor(() => fake!.queries >= q + 2, 3000); // answered sweeps after the switch
    await sleep(100);
    expect(app.identity.bindings.sweepFailures - failures).toBeLessThanOrEqual(1);
    expect(await moneyCodes(client)).toEqual(["server-busy", "server-busy", "server-busy"]);
    expect(lines(app, "privileged command refused: session not verified")).toHaveLength(3);
    expect(lines(app, "privileged command refused: not available")).toHaveLength(6);

    const all = app.logs.join("\n");
    expect(all).not.toMatch(/not-a-secret|aquadive_app|Query read timeout/);
    expect(all).not.toContain(g.token);
    expect(all).not.toContain(ticket);
  });
});
