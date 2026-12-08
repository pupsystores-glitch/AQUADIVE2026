// P8-8 OD-18.18 N-1 (R-10): a failing revocation sweep is never silent. Every failed sweep is
// counted and logged with the error's name only; the timer survives the failure (and a failing
// report); the first successful sweep afterwards closes whatever ended meanwhile.
//
// Closing bound connections after repeated failures is NOT decided: the "stays open while sweeps
// fail" expectations below pin today's behaviour and change when that decision is made. R-10 makes
// PRIVILEGED commands fail closed instead (no fresh verification → refused; the socket stays
// open): revocation-fail-closed.test.ts.
//
// No database: the in-memory store (test/helpers) with its liveSessions query made to throw.
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionBindings, SESSION_REVOKED_CLOSE } from "../../src/identity/bindings";
import { IdentityService, type IdentityLog } from "../../src/identity/service";
import type { TestClient } from "../helpers/client";
import {
  closedWithin,
  decoded,
  openSession,
  sendResume,
  startIdentityApp,
  type IdentityApp,
} from "../helpers/identity-app";
import { MemoryIdentityStore } from "../helpers/memory-identity-store";
import { waitFor } from "../helpers/server";

/** A driver error whose message carries details that must never reach a log line. */
const OUTAGE_DETAIL = "connect ECONNREFUSED 10.9.8.7:5432 user=aquadive_app password=hunter2";
const outage = () => new Error(OUTAGE_DETAIL);

const conn = () => ({ closeForIdentity: vi.fn() });

/** The store's sweep query fails while `down` is true (other methods unchanged). */
function flakyStore() {
  const store = new MemoryIdentityStore();
  const real = store.liveSessions.bind(store);
  const ctl = { down: false, queries: 0 };
  store.liveSessions = async (ids, idle) => {
    ctl.queries++;
    if (ctl.down) throw outage();
    return real(ids, idle);
  };
  return { store, ctl };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("N-1 SessionBindings: a failed sweep is counted and closes nothing", () => {
  it("a direct sweep rejects with the store error, counts it, closes nothing; recovery closes", async () => {
    let down = true;
    const live = new Set(["s1"]);
    const b = new SessionBindings(async (ids) => {
      if (down) throw outage();
      return new Set(ids.filter((i) => live.has(i)));
    });
    const [c1, c2] = [conn(), conn()];
    b.bind("s1", c1);
    b.bind("s2", c2);
    expect(b.sweepFailures).toBe(0);
    await expect(b.sweep()).rejects.toThrow(OUTAGE_DETAIL);
    await expect(b.sweep()).rejects.toThrow(OUTAGE_DETAIL);
    expect(b.sweepFailures).toBe(2);
    expect(b.connectionCount).toBe(2);
    expect(c1.closeForIdentity).not.toHaveBeenCalled();
    expect(c2.closeForIdentity).not.toHaveBeenCalled();

    down = false;
    expect(await b.sweep()).toBe(1); // s2 ended meanwhile
    expect(c2.closeForIdentity).toHaveBeenCalledWith(SESSION_REVOKED_CLOSE, "session ended");
    expect(c1.closeForIdentity).not.toHaveBeenCalled();
    expect(b.sweepFailures).toBe(2); // a successful sweep is not a failure
  });

  it("a store that throws synchronously is counted too, and the next sweep is not blocked", async () => {
    let calls = 0;
    const b = new SessionBindings((): Promise<ReadonlySet<string>> => {
      calls++;
      throw outage();
    });
    b.bind("s", conn());
    await expect(b.sweep()).rejects.toThrow();
    await expect(b.sweep()).rejects.toThrow(); // `sweeping` was reset: the query ran again
    expect(calls).toBe(2);
    expect(b.sweepFailures).toBe(2);
  });

  it("no bound connection: no query, nothing counted", async () => {
    const live = vi.fn(async () => {
      throw outage();
    });
    const b = new SessionBindings(live);
    expect(await b.sweep()).toBe(0);
    expect(live).not.toHaveBeenCalled();
    expect(b.sweepFailures).toBe(0);
  });

  it("timer: every failure is reported, the timer survives a throwing report, recovery closes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      let down = true;
      const live = new Set<string>();
      const reported: unknown[] = [];
      const b = new SessionBindings(
        async (ids) => {
          if (down) throw outage();
          return new Set(ids.filter((i) => live.has(i)));
        },
        {
          sweepIntervalMs: 100,
          onSweepError: (e) => {
            reported.push(e);
            throw new Error("the report itself fails");
          },
        },
      );
      const c = conn();
      b.bind("s", c);
      b.start();
      await vi.advanceTimersByTimeAsync(350); // 3 ticks
      expect(b.sweepFailures).toBe(3);
      expect(reported).toHaveLength(3);
      expect(reported.every((e) => e instanceof Error && e.message === OUTAGE_DETAIL)).toBe(true);
      expect(c.closeForIdentity).not.toHaveBeenCalled();

      down = false; // the database is back; "s" ended meanwhile
      await vi.advanceTimersByTimeAsync(100);
      expect(c.closeForIdentity).toHaveBeenCalledWith(SESSION_REVOKED_CLOSE, "session ended");
      expect(b.sweepFailures).toBe(3);
      expect(reported).toHaveLength(3);
      b.stop();

      await new Promise((r) => setTimeout(r, 20)); // let any unhandled rejection surface
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("N-1 IdentityService: sweep failures are logged by name only", () => {
  const logSpy = () => {
    const lines: { fields: Record<string, unknown>; msg: string }[] = [];
    const log: IdentityLog = { error: (fields, msg) => lines.push({ fields, msg }) };
    return { log, lines };
  };

  it("each failure → one error line { errName, sweepFailures }; the caller's hook still runs", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { store, ctl } = flakyStore();
    const hook = vi.fn();
    const svc = new IdentityService(store, {
      bindings: { sweepIntervalMs: 100, onSweepError: hook },
    });
    const { log, lines } = logSpy();
    svc.bindings.bind("any-session", conn());
    ctl.down = true;
    svc.start(log);
    await vi.advanceTimersByTimeAsync(250); // 2 ticks
    svc.stop();
    expect(lines).toEqual([
      {
        fields: { errName: "Error", sweepFailures: 1 },
        msg: "identity session sweep failed: bound connections not re-checked",
      },
      {
        fields: { errName: "Error", sweepFailures: 2 },
        msg: "identity session sweep failed: bound connections not re-checked",
      },
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/hunter2|ECONNREFUSED|10\.9\.8\.7|aquadive_app/);
    expect(hook).toHaveBeenCalledTimes(2);
    expect(hook.mock.calls[0]![0]).toBeInstanceOf(Error);
    expect(svc.bindings.sweepFailures).toBe(2);
  });

  it("a non-Error rejection is named by its type; without a logger failures are still counted", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const store = new MemoryIdentityStore();
    store.liveSessions = () => Promise.reject("postgres://u:hunter2@h/db");
    const named = new IdentityService(store, { bindings: { sweepIntervalMs: 100 } });
    const { log, lines } = logSpy();
    named.bindings.bind("s", conn());
    named.start(log);
    await vi.advanceTimersByTimeAsync(150);
    named.stop();
    expect(lines.map((l) => l.fields)).toEqual([{ errName: "string", sweepFailures: 1 }]);
    expect(JSON.stringify(lines)).not.toContain("hunter2");

    const quiet = new IdentityService(store, { bindings: { sweepIntervalMs: 100 } });
    quiet.bindings.bind("s", conn());
    quiet.start(); // no logger attached
    await vi.advanceTimersByTimeAsync(250);
    quiet.stop();
    expect(quiet.bindings.sweepFailures).toBe(2);
  });
});

describe("N-1 in the app: a store outage during the sweep (real HTTP + WebSocket on loopback)", () => {
  let app: IdentityApp | undefined;
  let client: TestClient | undefined;
  afterEach(async () => {
    client?.close();
    await app?.close();
    app = client = undefined;
  });

  it("logged and counted while down (socket of an ended session stays open); 4003 < 1 s after recovery", async () => {
    const { store, ctl } = flakyStore();
    app = await startIdentityApp(store);
    const g = await app.guest();
    const ticket = await app.ticket(g.token);
    client = await openSession(app);
    sendResume(client, ticket);
    expect(decoded(await client.next()).t).toBe("auth.ok");

    ctl.down = true;
    store.revokeElsewhere(store.sessionOf(g.playerId)); // ended by "another process"
    const queriesBefore = ctl.queries;
    await waitFor(() => app!.identity.bindings.sweepFailures >= 2, 3000);
    expect(ctl.queries - queriesBefore).toBeGreaterThanOrEqual(2);
    // No socket-closing threshold is decided, so the socket is still open (R-10 refuses only
    // privileged commands meanwhile: revocation-fail-closed.test.ts).
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
    expect(app.gateway.authenticatedCount()).toBe(1);

    const lines = app.logs
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter(
        (l) => typeof l.msg === "string" && l.msg.startsWith("identity session sweep failed"),
      );
    expect(lines.length).toBeGreaterThanOrEqual(2);
    for (const [i, l] of lines.entries()) {
      expect(l).toMatchObject({ level: 50, errName: "Error", sweepFailures: i + 1 });
    }
    expect(app.logs.join("\n")).not.toMatch(/hunter2|ECONNREFUSED|10\.9\.8\.7/);

    const failuresAtRecovery = app.identity.bindings.sweepFailures;
    const t0 = performance.now();
    ctl.down = false;
    const expired = decoded(await client.next());
    expect(expired).toMatchObject({ t: "error", p: { code: "auth-expired" } });
    const closed = await closedWithin(client, 1000);
    const ms = performance.now() - t0;
    expect(closed).toMatchObject({ code: SESSION_REVOKED_CLOSE });
    expect(ms).toBeLessThan(1000);
    // At most one sweep was already in flight when the store came back.
    expect(app.identity.bindings.sweepFailures - failuresAtRecovery).toBeLessThanOrEqual(1);
    await waitFor(() => app!.gateway.authenticatedCount() === 0);
  });
});
