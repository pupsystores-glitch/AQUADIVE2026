// P8-9 O-6: the privilege monitor on fake clocks and a scripted database (NOT database evidence).
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  authorityAction,
  PRIVILEGE_DRIFT_EXIT_CODE,
  PRIVILEGE_MONITOR_DEFAULTS,
  PrivilegeMonitor,
  type PrivilegeEvent,
  type PrivilegeMonitorOptions,
} from "../../src/persistence/privilege-monitor";
import {
  POLICY_BEGIN,
  PRIVILEGE_REASONS,
  type PrivilegeFinding,
  type PrivilegeReason,
} from "../../src/persistence/privilege-policy";

type Db = { query(text: string): Promise<unknown> };
type Check = (found: PrivilegeFinding[], db: Db) => Promise<void> | void;
// The policy itself is tested in privilege-policy.test.ts; here each run is scripted.
const script = vi.hoisted(() => ({ next: [] as unknown[], always: undefined as unknown, runs: 0 }));
vi.mock("../../src/persistence/privilege-policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/persistence/privilege-policy")>()),
  checkPrivilegePolicy: async (db: Db, _runtime: unknown, found: PrivilegeFinding[]) => {
    script.runs += 1;
    await ((script.next.shift() ?? script.always) as Check)(found, db);
  },
}));

const pass: Check = () => undefined;
const drift =
  (...reasons: PrivilegeReason[]): Check =>
  (found) =>
    void found.push(...reasons.map((reason) => ({ reason, role: null })));
const fail =
  (code?: string): Check =>
  () => {
    throw Object.assign(new Error("driver text with a secret"), { code });
  };
const hang: Check = () => new Promise(() => undefined);
/** Finds `reason`, then does what `then` does. */
const driftThen =
  (reason: PrivilegeReason, then: Check): Check =>
  (found, db) => {
    found.push({ reason, role: null });
    return then(found, db);
  };
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

class FakeClient extends EventEmitter {
  readonly queries: string[] = [];
  readonly released: boolean[] = [];
  query = async (text: string) => {
    this.queries.push(text);
    return { rows: [], rowCount: 0 };
  };
  release = (destroy?: boolean) => {
    if (this.released.length > 0) throw new Error("released twice");
    this.released.push(destroy === true);
  };
}
class FakePool {
  readonly clients: FakeClient[] = [];
  gate: Promise<void> | null = null;
  error: Error | null = null;
  async connect() {
    if (this.gate) await this.gate;
    if (this.error) throw this.error;
    const c = new FakeClient();
    this.clients.push(c);
    return c;
  }
}

let mono = 0;
let wall = 0;
let pool: FakePool;
let monitors: PrivilegeMonitor[] = [];
const unhandled: unknown[] = [];
const onUnhandled = (e: unknown) => unhandled.push(e);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  mono = 1_000;
  wall = 1_700_000_000_000;
  script.next = [];
  script.always = pass;
  script.runs = 0;
  pool = new FakePool();
  process.on("unhandledRejection", onUnhandled);
});
afterEach(async () => {
  for (const m of monitors) m.stop();
  monitors = [];
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0); // no timer outlives its monitor
  vi.useRealTimers();
  await new Promise((r) => setImmediate(r));
  process.off("unhandledRejection", onUnhandled);
  expect(unhandled.splice(0)).toEqual([]);
});

function monitor(options: PrivilegeMonitorOptions = {}) {
  const m = new PrivilegeMonitor(
    pool as never,
    { role: "app", migrations: [] },
    { now: () => mono, wallNow: () => wall, ...options },
  );
  const events: PrivilegeEvent[] = [];
  m.subscribe((e) => events.push(e));
  monitors.push(m);
  return { m, events, types: () => events.map((e) => e.type) };
}
/** Time passes on both clocks, in steps of 50 ms (timers run in step with the clocks). */
async function advance(ms: number) {
  for (let left = ms; left > 0; left -= 50) {
    const step = Math.min(50, left);
    mono += step;
    wall += step;
    await vi.advanceTimersByTimeAsync(step);
  }
}
const flush = () => vi.advanceTimersByTimeAsync(0);

describe("schedule and evidence", () => {
  it("has the provisional timing of O6-4 and the exit code of O6-6", () => {
    expect(PRIVILEGE_MONITOR_DEFAULTS).toMatchObject({
      intervalMs: 10_000,
      statementTimeoutMs: 2_000,
      deadlineMs: 5_000,
      maxAgeMs: 30_000,
    });
    expect(PRIVILEGE_DRIFT_EXIT_CODE).toBe(8);
  });

  it("not fresh before the first pass; then one run every 10 s, start to start", async () => {
    const { m, events } = monitor();
    expect([m.fresh(), m.stats().state]).toEqual([false, "unverified"]);
    expect(await m.start()).toEqual({ status: "pass" });
    expect([m.fresh(), m.stats().state]).toEqual([true, "verified"]);
    expect(pool.clients[0]!.queries).toEqual([POLICY_BEGIN(2_000), "ROLLBACK"]);
    expect(pool.clients[0]!.released).toEqual([false]); // returned to the pool
    expect(pool.clients[0]!.listenerCount("error")).toBe(0);
    await advance(9_900);
    expect(script.runs).toBe(1);
    await advance(350);
    expect(script.runs).toBe(2);
    await advance(50_000);
    expect(script.runs).toBeGreaterThanOrEqual(6);
    expect(script.runs).toBeLessThanOrEqual(7);
    expect(events).toEqual([]);
    await expect(m.start()).rejects.toThrow("already started");
  });

  it("evidence counts from the START of the run", async () => {
    const { m } = monitor();
    script.next = [() => void ((mono += 4_000), (wall += 4_000))];
    await m.start();
    expect(m.stats().ageMs).toBe(4_000);
  });

  it("failed runs never refresh the evidence: it expires after 30 s, once; a pass recovers", async () => {
    const { m, events, types } = monitor();
    await m.start();
    script.always = fail("57014");
    await advance(30_000);
    expect(m.fresh()).toBe(true);
    await advance(50);
    expect([m.fresh(), m.stats().state]).toEqual([false, "expired"]);
    await advance(30_000);
    expect(types().filter((t) => t === "stale")).toHaveLength(1);
    expect(events[0]).toEqual({ type: "unavailable", detail: "57014" });
    script.always = pass;
    await advance(10_300);
    expect([m.fresh(), types().at(-1)]).toEqual([true, "recovered"]);
    script.always = fail();
    await advance(30_300);
    expect(types().filter((t) => t === "stale")).toHaveLength(2); // the next expiry is told again
    expect(events.at(-2)).toEqual({ type: "unavailable", detail: "query-failed" });
    expect(m.stats().response).toBeNull(); // unavailability is never drift
  });

  it("a new connection alone does not refresh the evidence", async () => {
    const { m } = monitor();
    await m.start();
    script.always = hang;
    await advance(30_050);
    expect(pool.clients.length).toBeGreaterThan(1);
    expect(m.fresh()).toBe(false);
  });

  it("a failed start starts no periodic check", async () => {
    script.next = [fail("28P01")];
    const { m } = monitor();
    expect(await m.start()).toEqual({ status: "unavailable", detail: "28P01" });
    await advance(20_000);
    expect(script.runs).toBe(1);
  });

  it("refuses timing that cannot work", () => {
    for (const bad of [
      { intervalMs: 0 },
      { deadlineMs: 10_001 },
      { maxAgeMs: 10_000 },
      { intervalMs: 1.5 },
    ]) {
      expect(() => monitor(bad)).toThrow(RangeError);
    }
  });
});

describe("deadline and late completion", () => {
  it("a hung run ends after 5 s: its connection is destroyed, the next run uses another one", async () => {
    const late = deferred();
    const { m, events } = monitor();
    await m.start();
    script.next = [() => late.promise];
    await advance(10_100);
    expect(pool.clients).toHaveLength(2);
    await advance(4_800);
    expect(pool.clients[1]!.released).toEqual([]);
    await advance(300);
    expect(pool.clients[1]!.released).toEqual([true]);
    expect(events).toEqual([{ type: "unavailable", detail: "deadline" }]);
    const age = m.stats().ageMs!;
    late.resolve(); // completes after its deadline
    await flush();
    expect(m.stats()).toMatchObject({ ageMs: age, passes: 1 });
    pool.clients[1]!.emit("error", new Error("late socket error")); // has a listener: no crash
    await advance(5_200);
    expect(pool.clients).toHaveLength(3);
    expect(m.stats().passes).toBe(2);
  });

  it("a hung connect ends too; the connection that arrives late is destroyed unused", async () => {
    const gate = deferred();
    pool.gate = gate.promise;
    const { m } = monitor();
    const started = m.start();
    await advance(5_000);
    expect(await started).toEqual({ status: "unavailable", detail: "deadline" });
    gate.resolve();
    await flush();
    expect(pool.clients[0]!.queries).toEqual([]);
    expect(pool.clients[0]!.released).toEqual([true]);
    expect(m.fresh()).toBe(false);
  });

  it("a run that took too long by either clock is no evidence, even if the timer was late", async () => {
    script.next = [() => void ((mono += 5_001), (wall += 5_001))];
    const { m } = monitor();
    expect(await m.start()).toEqual({ status: "unavailable", detail: "deadline" });
    expect(m.fresh()).toBe(false);
  });

  it("a failed query destroys the connection (its transaction may still be open)", async () => {
    script.next = [fail("57014")];
    await monitor().m.start();
    expect(pool.clients[0]!.released).toEqual([true]);
  });

  it("a refused connection is unavailable, with a value-free detail", async () => {
    pool.error = Object.assign(new Error("connect postgres://user:secret@host"), {
      code: "ECONNREFUSED",
    });
    const { m, events } = monitor();
    expect(await m.start()).toEqual({ status: "unavailable", detail: "query-failed" });
    expect(JSON.stringify([events, m.stats()])).not.toMatch(/secret|postgres/);
  });
});

describe("clocks", () => {
  it.each([
    ["wall clock steps forward", 0, 5_000],
    ["wall clock steps back", 0, -5_000],
    ["host suspend: only the wall clock advances", 0, 600_000],
    ["only the monotonic clock advances", 5_000, 0],
    ["monotonic clock goes back", -5_000, -5_000],
  ])("%s: the evidence is discarded at once and renewed only by a new run", async (_n, dm, dw) => {
    const { m, types } = monitor();
    await m.start();
    mono += dm;
    wall += dw;
    expect(m.fresh()).toBe(false); // synchronously, before any timer runs
    expect(m.fresh()).toBe(false); // and it stays so
    await advance(250);
    expect(script.runs).toBe(2); // at once, not at the next interval
    expect(m.fresh()).toBe(true);
    expect(types()).toEqual([]);
  });

  it("if the run after a discontinuity does not pass, the evidence is reported stale", async () => {
    const { m, types } = monitor();
    await m.start();
    script.always = fail("57014");
    wall += 5_000;
    await advance(250);
    expect(types()).toEqual(["unavailable", "stale"]);
    expect(m.fresh()).toBe(false);
  });

  it("both clocks jump together (a stalled process): the evidence expires by age", async () => {
    const { m, types } = monitor();
    await m.start();
    mono += 31_000;
    wall += 31_000;
    expect(m.fresh()).toBe(false);
    await advance(250);
    expect(types()).toEqual(["stale", "recovered"]);
  });

  it("a run that saw a discontinuity cannot pass, whatever it answers", async () => {
    script.next = [() => void (wall += 3_600_000)];
    const { m } = monitor();
    expect(await m.start()).toEqual({ status: "unavailable", detail: "clock" });
    expect(m.fresh()).toBe(false);
  });

  it("steps below the threshold do not accumulate into younger evidence", async () => {
    const { m } = monitor();
    await m.start();
    script.always = fail();
    for (let i = 0; i < 61; i += 1) {
      wall -= 400; // the wall clock keeps slipping back
      await advance(500);
    }
    expect(m.fresh()).toBe(false); // the monotonic clock says 30.5 s
  });
});

describe("the first stop finding (O-6 FIX1)", () => {
  const CRITICAL = (Object.keys(PRIVILEGE_REASONS) as PrivilegeReason[]).filter(
    (r) => PRIVILEGE_REASONS[r] === "stop",
  );
  it.each(CRITICAL)("%s: final at once, no second run, no suspicion", async (reason) => {
    const { m, events } = monitor();
    await m.start();
    script.next = [drift(reason)]; // every later run would pass
    await advance(10_100);
    expect(events).toEqual([
      {
        type: "drift",
        drift: { response: "stop", confirmation: "immediate", findings: [{ reason, role: null }] },
      },
    ]);
    expect([m.fresh(), m.stats().state, m.stats().response]).toEqual([false, "drift", "stop"]);
    await advance(60_000);
    expect(script.runs).toBe(2); // the startup check and the one that found it
    expect(await m.verifyNow()).toMatchObject({ status: "drift" });
    expect(await m.verifyHandover()).toBe(false);
    expect([script.runs, m.fresh()]).toEqual([2, false]);
  });

  it("it does not wait for the rest of its run: no further query is sent, the connection is destroyed", async () => {
    const { m, types } = monitor();
    await m.start();
    script.next = [
      async (found: PrivilegeFinding[], db: Db) => {
        await db.query("first");
        found.push({ reason: "trigger-integrity", role: null });
        await db.query("second"); // would hang on a blocked catalog
        throw new Error("not reached");
      },
    ];
    const before = mono;
    const asked = m.verifyNow();
    await flush(); // no time passes
    expect(await asked).toMatchObject({ status: "drift", drift: { response: "stop" } });
    expect(mono).toBe(before);
    expect(pool.clients[1]!.queries).toEqual([POLICY_BEGIN(2_000), "first"]);
    expect(pool.clients[1]!.released).toEqual([true]);
    expect(types()).toEqual(["drift"]);
  });

  it("a finding of the last query does not wait for the ROLLBACK", async () => {
    script.next = [drift("privilege-excess")];
    const { m } = monitor();
    expect(await m.start()).toMatchObject({ status: "drift" });
    expect(pool.clients[0]!.queries).toEqual([POLICY_BEGIN(2_000)]);
    expect(pool.clients[0]!.released).toEqual([true]);
  });

  it("listeners are told with protected admission already closed, before any other task runs", async () => {
    const { m } = monitor();
    await m.start();
    const seen: unknown[] = [];
    m.subscribe((e) => seen.push([e.type, m.fresh(), m.stats().response]));
    script.next = [drift("privilege-excess")];
    await advance(10_100);
    expect(seen).toEqual([["drift", false, "stop"]]);
  });

  it("found by the second run of a lesser suspicion, it does not wait for that run either", async () => {
    const { m, types } = monitor();
    await m.start();
    script.next = [
      drift("settings"),
      async (found: PrivilegeFinding[], db: Db) => {
        found.push({ reason: "ownership", role: null });
        await db.query("never sent");
      },
    ];
    await advance(10_100);
    expect(types()).toEqual(["suspect", "drift"]);
    expect(m.stats().response).toBe("stop");
    expect(pool.clients[2]!.queries).toEqual([POLICY_BEGIN(2_000)]);
  });
});

describe("verifyHandover: the check before a planned release", () => {
  it.each([
    ["a pass", [pass], true],
    ["a confirmed drain finding", [drift("read-excess"), drift("read-excess")], true],
    ["a stop finding", [drift("trigger-integrity")], false],
    ["a stop finding after a lesser one", [drift("settings"), drift("ownership")], false],
    ["a failing check", [fail("57014")], false],
    ["a check that hangs", [hang], false],
    [
      "a drain finding in checks that fail",
      [driftThen("settings", fail()), driftThen("settings", fail())],
      false,
    ],
  ] as [string, Check[], boolean][])("%s", async (_name, checks, release) => {
    const { m } = monitor();
    await m.start();
    script.next = [...checks];
    const asked = m.verifyHandover();
    await advance(5_100);
    expect(await asked).toBe(release);
    expect(script.runs).toBe(1 + checks.length);
  });

  it("begins after the call, and really checks again after a drain verdict", async () => {
    const { m } = monitor();
    await m.start();
    script.next = [drift("read-excess"), drift("read-excess")];
    await advance(10_100);
    expect(m.stats().response).toBe("drain");
    const running = deferred();
    script.next = [() => running.promise, drift("privilege-excess")];
    const earlier = m.verifyHandover(); // begins the first
    await flush();
    const asked = m.verifyHandover(); // must not share it
    running.resolve();
    expect([await earlier, await asked]).toEqual([true, false]);
    expect(m.stats().response).toBe("stop");
  });

  it("a stopped monitor releases nothing, also if it is stopped during the check", async () => {
    const { m } = monitor();
    await m.start();
    const late = deferred();
    script.next = [() => late.promise];
    const asked = m.verifyHandover();
    await flush();
    m.stop();
    late.resolve();
    expect(await asked).toBe(false);
    expect(await m.verifyHandover()).toBe(false);
  });
});

describe("confirmation (findings that only mean drain)", () => {
  it("one deviation, then a pass: cleared; meanwhile the evidence did not count", async () => {
    const { m, events, types } = monitor();
    await m.start();
    const second = deferred();
    script.next = [drift("read-excess"), () => second.promise];
    await advance(10_050);
    expect(script.runs).toBe(3); // at once
    expect([m.fresh(), m.stats().state]).toEqual([false, "suspect"]);
    second.resolve();
    await flush();
    expect(types()).toEqual(["suspect", "cleared"]);
    expect(events[0]).toEqual({
      type: "suspect",
      findings: [{ reason: "read-excess", role: null }],
    });
    expect([m.fresh(), m.stats().cleared]).toEqual([true, 1]);
  });

  it("no second cycle starts during a confirmation, and verifyNow waits for it", async () => {
    const { m } = monitor();
    await m.start();
    const second = deferred();
    script.next = [drift("settings"), () => second.promise];
    await advance(10_050);
    const asked = m.verifyNow();
    await advance(4_000);
    expect(script.runs).toBe(3);
    second.resolve();
    expect(await asked).toEqual({ status: "pass" });
    expect(script.runs).toBe(4); // its own run, begun after the call
  });

  it.each([
    ["refuses too", drift("read-excess"), "refused"],
    ["fails", fail("57014"), "unavailable"],
    ["hangs", hang, "unavailable"],
    ["finds something, then fails", driftThen("read-excess", fail()), "refused"],
  ] as [string, Check, string][])(
    "drift is confirmed if the second run %s; it is final",
    async (_name, second, confirmation) => {
      const { m, events } = monitor();
      await m.start();
      script.next = [drift("read-excess"), second];
      await advance(16_000);
      expect(events.at(-1)).toEqual({
        type: "drift",
        drift: {
          response: "drain",
          confirmation,
          findings: [{ reason: "read-excess", role: null }],
        },
      });
      await advance(60_000); // the database is correct again
      expect([m.fresh(), m.stats().state, m.stats().response]).toEqual([false, "drift", "drain"]);
      expect(await m.verifyNow()).toMatchObject({ status: "drift" });
    },
  );

  it("a finding survives the failure or hang of its own run", async () => {
    script.next = [driftThen("settings", hang), driftThen("settings", fail())];
    const { m } = monitor();
    const started = m.start();
    await advance(5_100);
    expect(await started).toMatchObject({ status: "drift", drift: { confirmation: "refused" } });
  });

  it("different findings in the two runs are still drift: the worse response counts", async () => {
    script.next = [drift("settings"), drift("ownership", "ownership")];
    expect(await monitor().m.start()).toEqual({
      status: "drift",
      drift: {
        response: "stop",
        confirmation: "refused",
        findings: [
          { reason: "ownership", role: null },
          { reason: "settings", role: null },
        ],
      },
    });
  });

  it("after a drain verdict: never fresh again; checks go on and may raise it to stop, once", async () => {
    const { m, types } = monitor();
    await m.start();
    script.next = [drift("privilege-missing"), drift("privilege-missing")];
    await advance(10_100);
    expect(m.stats()).toMatchObject({ state: "drift", response: "drain" });
    await advance(10_000); // a pass: changes nothing
    expect([m.fresh(), m.stats().response]).toEqual([false, "drain"]);
    script.always = fail();
    await advance(30_000); // nor does unavailability: no stale event, no recovery
    script.always = drift("privilege-excess");
    await advance(30_000);
    expect(m.stats()).toMatchObject({ state: "drift", response: "stop" });
    expect(types().filter((t) => t === "drift")).toHaveLength(2);
    expect(types()).not.toContain("stale");
    expect(types()).not.toContain("recovered");
  });

  it("drift at startup starts no periodic check", async () => {
    script.next = [drift("settings"), drift("settings")];
    const { m } = monitor();
    expect(await m.start()).toMatchObject({ status: "drift" });
    await advance(20_000);
    expect(script.runs).toBe(2);
  });
});

describe("stop and listeners", () => {
  it("stop() abandons the run, destroys its connection, and nothing late revives the monitor", async () => {
    const late = deferred();
    const { m, events } = monitor();
    await m.start();
    script.next = [() => late.promise];
    const asked = m.verifyNow();
    await flush();
    m.stop();
    m.stop();
    expect(await asked).toEqual({ status: "unavailable", detail: "stopped" });
    expect(pool.clients[1]!.released).toEqual([true]);
    late.resolve();
    await advance(60_000);
    expect([m.fresh(), m.stats().state, m.stats().passes]).toEqual([false, "stopped", 1]);
    expect(script.runs).toBe(2);
    expect(events).toEqual([]);
    expect(await m.verifyNow()).toEqual({ status: "unavailable", detail: "stopped" });
  });

  it("a listener that stops the monitor on suspicion prevents the confirmation run", async () => {
    const { m } = monitor();
    m.subscribe((e) => void (e.type === "suspect" && m.stop()));
    script.next = [drift("settings")];
    expect(await m.start()).toEqual({ status: "unavailable", detail: "stopped" });
    expect(script.runs).toBe(1);
  });

  it("a throwing listener ends nothing; a late subscriber is told a confirmed drift at once", async () => {
    const { m, types } = monitor();
    m.subscribe(() => {
      throw new Error("listener");
    });
    await m.start();
    script.next = [drift("settings"), drift("settings")];
    await advance(10_100);
    expect(types()).toEqual(["suspect", "drift"]);
    const late: string[] = [];
    const off = m.subscribe((e) => late.push(e.type));
    expect(late).toEqual(["drift"]);
    off();
  });
});

describe("authorityAction (O6-5)", () => {
  const event = (response: "stop" | "drain"): PrivilegeEvent => ({
    type: "drift",
    drift: { response, findings: [], confirmation: "refused" },
  });
  const PUBLISHING = { held: true, publishing: true };
  const ACQUIRED = { held: true, publishing: false };
  const STANDBY = { held: false, publishing: false };
  const LOST = { held: false, publishing: true };
  it.each([
    ["stop drift", event("stop"), "stop", "stop", "stop", "stop"],
    ["drain drift", event("drain"), "drain", "stop", "stop", "stop"],
    ["stale", { type: "stale" }, "drain", "stop", "none", "none"],
    ["unavailable", { type: "unavailable", detail: "x" }, "none", "none", "none", "none"],
    ["suspect", { type: "suspect", findings: [] }, "none", "none", "none", "none"],
    ["cleared", { type: "cleared" }, "none", "none", "none", "none"],
    ["recovered", { type: "recovered" }, "none", "none", "none", "none"],
  ] as [string, PrivilegeEvent, string, string, string, string][])(
    "%s",
    (_name, e, publishing, acquired, standby, lost) => {
      expect(
        [PUBLISHING, ACQUIRED, STANDBY, LOST].map((authority) => authorityAction(e, authority)),
      ).toEqual([publishing, acquired, standby, lost]);
    },
  );
});
