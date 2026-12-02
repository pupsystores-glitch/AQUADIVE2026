// P8-5 increment (OD-18.6), compiled run time: two spectators follow the REAL isolated Authority's
// round over loopback. PLAY MONEY ONLY; loopback only.
//
// Builds the server as `npm run build` does into a temporary directory and runs the development
// harness (dev/spectate-dev.cjs) on the public vector chain A with the real monotonic clock. Round 1
// of chain A crashes at 1.4536530041616833 (terminal tick 565: global tick 240 + 565 = 805) and
// round 2 at 1.6369800485860335 (test/independent/vectors-v1.json, computed independently). Checks:
// - both spectators see the same round, the same frames and the independent vectors' crashes;
// - secrecy: no frame discloses a crash point before its `round.crashed`; every dive sample lies
//   below the round's crash point; no seed of the chain and no 64-hex value but a round id appears;
// - a spectator that drops mid-dive reconnects into the current state of the same round;
// - the harness stops cleanly (exit 0) and the Authority process is gone.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FAIRNESS_DEV_VECTORS_V1 } from "../../src/fairness";
import { SERVER, buildServer } from "../helpers/engine-build";
import { connect, type TestClient } from "../helpers/client";
import { waitFor } from "../helpers/server";

const RUNNER = join(SERVER, "dev", "spectate-dev.cjs");
const CRASH = { 1: 1.4536530041616833, 2: 1.6369800485860335 } as Record<number, number>;
const ROUND1_CRASH_TICK = 240 + 565;

/* eslint-disable @typescript-eslint/no-explicit-any */
type Frame = any;

let tmp = "";
let dist = "";
let child: ChildProcess | null = null;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "aqd-spectate-"));
  dist = buildServer(tmp);
}, 300_000);

afterAll(() => {
  child?.kill();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("two spectators follow the real Authority's round (loopback)", () => {
  it("same round, same multiplier, crash, mid-dive reconnect, clean stop", async () => {
    const proc = spawn(
      process.execPath,
      [RUNNER, "--port", "0", "--chain", "vectors-A", "--dist", dist, "--stop-on-stdin-end", "1"],
      {
        cwd: SERVER,
        // The build lives outside server/: resolve its runtime packages from server/node_modules.
        env: { ...process.env, NODE_ENV: "test", NODE_PATH: join(SERVER, "node_modules") },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    child = proc;
    let stderr = "";
    proc.stderr!.on("data", (d) => (stderr += d));
    const exited = new Promise<number | null>((r) => proc.once("exit", (code) => r(code)));
    const ready: Frame = await new Promise((resolve, reject) => {
      let out = "";
      proc.stdout!.on("data", (d) => {
        out += d;
        if (out.includes("\n")) resolve(JSON.parse(out.split("\n")[0]!));
      });
      proc.once("exit", (code) => reject(new Error(`harness exited ${code}: ${stderr}`)));
    });
    expect(ready).toMatchObject({ ready: true, chain: "vectors-A" });
    const origin = `http://127.0.0.1:${ready.port}`;
    const url = `ws://127.0.0.1:${ready.port}/dev/spectate/ws`;
    // The harness itself refuses LAN / public binding: its address is fixed to 127.0.0.1.
    expect(ready.url.startsWith("http://127.0.0.1:")).toBe(true);

    const a = connect(url, { origin });
    const b = connect(url, { origin });
    expect(await a.opened).toBe(true);
    expect(await b.opened).toBe(true);
    const parsed = (c: TestClient): Frame[] => c.messages.map((m) => JSON.parse(m));
    const events = (fs: Frame[]) => fs.flatMap((f) => f.events);
    const sawEvent = (c: TestClient, type: string, round: number) =>
      events(parsed(c)).some((e: Frame) => e.type === type && e.round === round);

    // Round 2's dive: drop spectator A and reconnect it (A2) mid-dive.
    await waitFor(
      () => parsed(a).some((f) => f.state.round?.number === 2 && f.state.round.phase === "diving"),
      60_000,
    );
    a.close();
    await a.closed;
    const a2 = connect(url, { origin });
    expect(await a2.opened).toBe(true);
    await waitFor(() => a2.messages.length > 0, 5_000);
    await waitFor(
      () => sawEvent(b, "round.crashed", 2) && sawEvent(a2, "round.crashed", 2),
      60_000,
    );

    // Clean stop through the harness's own shutdown path.
    proc.stdin!.end();
    expect(await exited).toBe(0);
    child = null;
    await waitFor(() => !alive(ready.authorityPid), 10_000);
    expect(alive(ready.authorityPid)).toBe(false);

    const fa = parsed(a);
    const fa2 = parsed(a2);
    const fb = parsed(b);

    // Same round on both: every non-join frame A received was received byte-identically by B.
    const shared = (c: TestClient) => c.messages.filter((m) => JSON.parse(m).join === false);
    const bSet = new Set(shared(b));
    expect(shared(a).length).toBeGreaterThan(50);
    for (const m of shared(a)) expect(bSet.has(m)).toBe(true);
    for (const m of shared(a2)) expect(bSet.has(m)).toBe(true);

    // The reconnect resumed in the same round, mid-dive, from a state B also received.
    expect(fa2[0].join).toBe(true);
    expect(fa2[0].state.round).toMatchObject({ number: 2, phase: "diving" });
    expect(fb.some((f) => JSON.stringify(f.state) === JSON.stringify(fa2[0].state))).toBe(true);

    // The crashes are the independent vectors' (server-authoritative, chain A).
    const crashed = events(fb).filter((e: Frame) => e.type === "round.crashed");
    expect(crashed.map((e: Frame) => [e.round, e.crashAt])).toEqual([
      [1, CRASH[1]],
      [2, CRASH[2]],
    ]);
    expect(crashed[0].tick).toBe(ROUND1_CRASH_TICK);

    // Multiplier sync: within each dive the samples rise and stay below the crash point; frames
    // come at the broadcast cadence (100 ms) whatever the phase.
    for (const r of [1, 2]) {
      const dive = fb
        .filter((f) => f.state.round?.number === r && f.state.round.phase === "diving")
        .map((f) => f.state.round.multiplier as number);
      expect(dive.length).toBeGreaterThan(5);
      for (let i = 1; i < dive.length; i++) expect(dive[i]).toBeGreaterThanOrEqual(dive[i - 1]!);
      for (const m of dive) expect(m).toBeLessThan(CRASH[r]!);
    }
    const ticks = fb.map((f) => f.state.tick as number);
    const span = (ticks.at(-1)! - ticks[0]!) / 60; // seconds
    expect(fb.length / span).toBeGreaterThan(6);
    expect(fb.length / span).toBeLessThan(12);

    // Secrecy over every frame of every spectator.
    const roundIds = new Set(
      events(fb)
        .filter((e: Frame) => e.type === "round.admitted")
        .map((e: Frame) => e.roundId),
    );
    const seeds = new Set(JSON.stringify(FAIRNESS_DEV_VECTORS_V1).match(/[0-9a-f]{64}/g) ?? []);
    expect(seeds.size).toBeGreaterThan(0);
    for (const c of [a, a2, b]) {
      const crashedRounds = new Set<number>();
      for (const text of c.messages) {
        for (const hex of text.match(/[0-9a-f]{64}/g) ?? []) {
          expect(roundIds.has(hex), "64-hex value that is not a round id").toBe(true);
          expect(seeds.has(hex)).toBe(false);
        }
        const f = JSON.parse(text);
        // Events in a frame are disclosed at or before the frame's tick.
        for (const e of f.events) expect(e.tick).toBeLessThanOrEqual(f.state.tick);
        const r = f.state.round;
        if (r && !crashedRounds.has(r.number) && r.phase !== "crashed") {
          expect(r.crashAt).toBeNull();
          expect(text).not.toContain(String(CRASH[r.number] ?? "none"));
        }
        for (const e of f.events) if (e.type === "round.crashed") crashedRounds.add(e.round);
      }
    }
    expect(stderr).toBe("");
  }, 180_000);
});
