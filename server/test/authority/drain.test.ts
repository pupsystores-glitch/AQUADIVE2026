// OD-18.10 (Decision 1): the planned drain through the REAL isolated Authority process (relay â†’
// IPC v4 â†’ host â†’ scheduler), on the compiled build. PLAY MONEY ONLY; offline only.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../helpers/engine-build";

const PROBE = fileURLToPath(new URL("./drain-probe.cjs", import.meta.url));

/* eslint-disable @typescript-eslint/no-explicit-any */
type Report = any;

let tmp = "";
let dist = "";
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "aqd-drain-"));
  dist = buildServer(tmp);
}, 300_000);
afterAll(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

const probe = (scenario: string): Report => {
  const r = spawnSync(process.execPath, [PROBE, dist, scenario], {
    encoding: "utf8",
    timeout: 240_000,
  });
  const report = JSON.parse(r.stdout);
  expect(report.fatal, r.stdout.slice(0, 2000)).toBeUndefined();
  expect(r.status, r.stderr).toBe(0);
  expect(report.counters).toEqual({ unhandled: 0 });
  return report;
};

/** The invariants of a completed drain over a public event log. */
function expectGracefulDrain(r: Report) {
  const ev = r.events as Report[];
  const halting = ev.filter((e) => e.type === "scheduler.halting");
  const halted = ev.filter((e) => e.type === "scheduler.halted");
  expect(halting).toHaveLength(1); // one drain, however often it was sent
  expect(halted).toHaveLength(1);
  expect(halting[0].reason).toBe("owner-drained");
  expect(halted[0]).toMatchObject({ reason: "owner-drained", interruptedRound: null });
  const opened = ev.filter((e) => e.type === "round.betting").map((e) => e.round);
  const ended = ev.filter((e) => e.type === "round.ended");
  // Every round that opened ended normally (none interrupted); nothing opened after the drain.
  expect(ended.map((e) => e.round)).toEqual(opened);
  for (const e of ended) expect(e.reveal).toBe("deferred");
  expect(ev.filter((e) => e.type === "round.betting" && e.seq > halting[0].seq)).toEqual([]);
  if (ended.length > 0) expect(halted[0].tick).toBe(ended.at(-1).tick); // halts on the last end
  // Every ended round revealed (verified by the relay); the next one never.
  for (const x of r.reveals.slice(0, -1))
    expect(x).toMatchObject({ status: "revealed", hasRecord: true });
  expect(r.reveals.at(-1).status).toBe("unavailable");
  expect(r.snapshot).toMatchObject({
    state: "halted",
    round: null,
    halted: { reason: "owner-drained", interruptedRound: null },
  });
  // No duplicate events: strictly consecutive sequence numbers, ticks never decreasing.
  ev.forEach((e, i) => expect(e.seq).toBe(i + 1));
  for (let i = 1; i < ev.length; i++) expect(ev[i].tick).toBeGreaterThanOrEqual(ev[i - 1].tick);
  expect(r.tail).toBe(0);
  expect(r.digest).toBe(r.relayDigest);
  expect(r.diagnostics).toBe("halted");
  expect(r.exit).toEqual({ code: 0, signal: null });
}

describe("planned drain through the real isolated Authority (IPC v4, OD-18.10)", () => {
  it("real monotonic clock: drained mid-dive, round 1 finishes and is revealed; nothing opens after", () => {
    const r = probe("monotonic");
    expect(r.atDrain.state).toBe("running");
    // Round 1 is past betting (a 1.00Ã— round may already have crashed at its first dive tick).
    expect(r.atDrain.round.number).toBe(1);
    expect(["diving", "crashed"]).toContain(r.atDrain.round.phase);
    expect(r.first).toBe("halting");
    expect(r.second).toBe("halting"); // idempotent
    expect(r.third).toBe("halted"); // after the halt: still nothing
    expectGracefulDrain(r);
    expect(r.reveals[0]).toMatchObject({ round: 1, status: "revealed" });
    process.stdout.write(
      `${JSON.stringify({ od1810Drain: { opened: r.events.filter((e: Report) => e.type === "round.betting").length, haltTick: r.snapshot.halted.tick } })}\n`,
    );
  }, 240_000);

  it("replay clock (public vectors A): a drain right after start halts gracefully", () => {
    const r = probe("replay");
    expect(["halting", "halted"]).toContain(r.first);
    expect(["halting", "halted"]).toContain(r.second);
    expect(r.third).toBe("halted");
    expectGracefulDrain(r);
  }, 240_000);

  it("hostile parent: early / malformed drains are rejected without effect; an IPC v3 frame is fatal", () => {
    const r = probe("raw");
    expect(r.ready).toEqual({ v: 4, type: "ready" });
    expect(r.early).toEqual({ v: 4, type: "rejected", re: 1, code: "not-started", reason: null });
    expect(r.withArg).toEqual({
      v: 4,
      type: "rejected",
      re: 2,
      code: "invalid-arguments",
      reason: null,
    });
    expect(r.sameId).toEqual({
      v: 4,
      type: "rejected",
      re: 2,
      code: "id-not-increasing",
      reason: null,
    });
    expect(r.v3Fatal).toEqual({ v: 4, type: "fatal", code: "frame-invalid" });
    expect(r.code).toBe(67);
  }, 120_000);
});
