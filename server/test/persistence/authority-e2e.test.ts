// P8-7, compiled run time: competing REAL Authority processes (dev/authority-pg-dev.cjs) on one
// REAL PostgreSQL. PLAY MONEY ONLY; loopback only. Skipped (not passed) without AQUADIVE_PG_TEST_URL.
//
//   A starts as authority (public vectors-A chain), B waits as standby (B and C use random chains:
//   a chain commitment already on record is refused, `chain-reused`).
//   1. Rounds persist; round 1 (crash 1.4536530041616833, test/independent/vectors-v1.json) ends and
//      its reveal is stored only after its end.
//   2. PAUSE: A's event loop is blocked past the lease TTL. B takes over (new epoch, recovery). A
//      wakes up, publishes NOTHING more, and self-fences (exit 5). The database holds no write of A
//      after B's acquisition.
//   3. KILL: B is hard-killed (SIGKILL; TerminateProcess on Windows). C takes over after expiry and
//      recovers B's in-flight round as `interrupted` — never as completed, never revealed.
//   4. DRAIN (OD-18.10, IPC v4 `drain`): C is asked to stop (debug command `drain`, sent twice): the
//      Authority admits no further round, its open round completes and is revealed, NO opened round
//      is interrupted (at most one admitted, never-opened round is withdrawn as `not-opened`), the
//      lease is RELEASED and standby D takes over at once (no TTL wait) with nothing to recover;
//      every epoch-3 write precedes D's acquisition (no overlap).
// Every harness connects as the least-privilege runtime role aquadive_app (a superuser is refused).
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SERVER, buildServer } from "../helpers/engine-build";
import { connect } from "../helpers/client";
import { waitFor } from "../helpers/server";
import { describePg, freshDatabase, PG_URL, sleep, type TestDatabase } from "../helpers/pg";

const RUNNER = join(SERVER, "dev", "authority-pg-dev.cjs");
// Wider than the unit tests: the harness has measured startup event-loop stalls of 0.4 – 0.8 s
// (Authority launch); stall tolerance = fence − renew = 1.5 s. Defaults: 5 s / 1 s / 3 s (2 s).
const TIMING = ["--ttl-ms", "3000", "--renew-ms", "500", "--fence-ms", "2000", "--poll-ms", "200"];

/* eslint-disable @typescript-eslint/no-explicit-any */
type Line = any;

interface Harness {
  proc: ChildProcess;
  lines: Line[];
  stderr: () => string;
  exited: Promise<number | null>;
  next(pred: (l: Line) => boolean, ms?: number): Promise<Line>;
}

let tmp = "";
let dist = "";
let db: TestDatabase;
let probe: Pool;
const procs: ChildProcess[] = [];

beforeAll(async () => {
  if (!PG_URL) return;
  tmp = mkdtempSync(join(tmpdir(), "aqd-p87-"));
  dist = buildServer(tmp);
  db = await freshDatabase();
  probe = db.pool({ max: 2 });
}, 300_000);

afterAll(async () => {
  for (const p of procs) p.kill();
  await sleep(500);
  await db?.drop();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

function start(name: string, chain: "vectors-A" | "random" = "random"): Harness {
  const proc = spawn(
    process.execPath,
    [RUNNER, "--port", "0", "--chain", chain, "--dist", dist, "--debug-commands", "1", ...TIMING],
    {
      cwd: SERVER,
      env: {
        ...process.env,
        NODE_ENV: "test",
        NODE_PATH: join(SERVER, "node_modules"),
        AQUADIVE_DATABASE_URL: db.roleUrl("app"),
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  procs.push(proc);
  const lines: Line[] = [];
  let err = "";
  let buf = "";
  proc.stderr!.on("data", (d) => (err += d));
  proc.stdout!.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      lines.push({ ...JSON.parse(buf.slice(0, i)), at: performance.now(), name });
      buf = buf.slice(i + 1);
    }
  });
  const exited = new Promise<number | null>((r) => proc.once("exit", (c) => r(c)));
  return {
    proc,
    lines,
    stderr: () => err,
    exited,
    async next(pred, ms = 60_000) {
      await waitFor(() => lines.some(pred), ms).catch(() => {
        throw new Error(`${name}: no matching line; stderr: ${err}`);
      });
      return lines.find(pred);
    },
  };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function rows(sql: string, values: unknown[] = []) {
  return (await probe.query(sql, values)).rows;
}

async function getJson(port: number, path: string): Promise<[number, Line]> {
  const r = await fetch(`http://127.0.0.1:${port}${path}`);
  return [r.status, await r.json()];
}

describePg(
  "competing real Authorities on one PostgreSQL (fenced lease, persistence, recovery)",
  () => {
    it("one authority; pause → takeover without stale publication; kill → recovery", async () => {
      // ---- A authority, B standby ------------------------------------------------------------
      const A = start("A", "vectors-A");
      const readyA = await A.next((l) => l.ready, 90_000);
      expect(readyA).toMatchObject({ role: "authority", epoch: "1", recovery: { interrupted: 0 } });
      const B = start("B");
      const standbyB = await B.next((l) => l.standby);
      // docs/09 §23.4: the standby is healthy but not the authority.
      expect(await getJson(standbyB.port, "/health/ready")).toEqual([200, { status: "standby" }]);
      expect(await getJson(readyA.port, "/health/ready")).toEqual([200, { status: "ready" }]);
      await sleep(1_500);
      expect(B.lines.some((l) => l.ready)).toBe(false); // exactly one authority

      const origin = `http://127.0.0.1:${readyA.port}`;
      const spectator = connect(`ws://127.0.0.1:${readyA.port}/dev/spectate/ws`, { origin });
      expect(await spectator.opened).toBe(true);

      // ---- 1. Persistence: round 1 ends (vector crash) and its reveal follows the end -------------
      await until(async () => {
        const r = await rows(
          "SELECT reveal_status FROM rounds WHERE chain_id = $1 AND chain_round = 1",
          [readyA.chainId],
        );
        return r[0]?.reveal_status === "revealed";
      }, 90_000);
      const r1 = (
        await rows(
          `SELECT r.state, r.outcome, r.crash_at, r.ended_tick, r.authority_epoch::text AS e, v.seed, v.revealed_at > r.updated_at - interval '1 hour' AS ok
           FROM rounds r JOIN round_reveals v USING (round_number) WHERE r.chain_id = $1 AND r.chain_round = 1`,
          [readyA.chainId],
        )
      )[0];
      expect(r1).toMatchObject({
        state: "ended",
        outcome: "crash",
        crash_at: "1.4536530041616833",
        e: "1",
      });
      const endedAudit = await rows(
        "SELECT action, id FROM audit_log WHERE subject IN (SELECT round_number::text FROM rounds WHERE chain_id = $1 AND chain_round = 1) ORDER BY id",
        [readyA.chainId],
      );
      expect(endedAudit.map((x) => x.action)).toEqual(["round.ended", "round.revealed"]);
      // Every published round.crashed was durable when it was sent (persist-before-publish).
      const published = spectator.messages
        .flatMap((m) => JSON.parse(m).events)
        .filter((e: Line) => e.type === "round.crashed");
      expect(published[0]).toMatchObject({ round: 1, crashAt: 1.4536530041616833 });

      // ---- 2. Pause A past its TTL --------------------------------------------------------------
      A.proc.stdin!.write("pause 7000\n");
      const pausing = await A.next((l) => l.pausing);
      const readyB = await B.next((l) => l.ready, 30_000);
      expect(BigInt(readyB.epoch)).toBe(2n);
      const takeoverMs = readyB.at - pausing.at;
      await sleep(1_000);
      const framesDuringPause = spectator.messages.length;
      expect(await A.exited).toBe(5); // A woke up, found its deadline passed, self-fenced
      expect(A.stderr()).toMatch(/self-fenced/);
      await spectator.closed;
      expect(spectator.messages.length).toBe(framesDuringPause); // nothing published after waking
      await waitFor(() => !alive(readyA.authorityPid), 10_000);

      const acquiredB = (
        await rows(
          "SELECT at FROM audit_log WHERE action = 'authority.acquired' AND write_epoch = 2",
        )
      )[0].at;
      const lateA = await rows(
        "SELECT count(*)::int AS n FROM audit_log WHERE write_epoch = 1 AND at > $1",
        [acquiredB],
      );
      expect(lateA[0].n).toBe(0);
      const lateRounds = await rows(
        "SELECT count(*)::int AS n FROM rounds WHERE write_epoch = 1 AND updated_at > $1",
        [acquiredB],
      );
      expect(lateRounds[0].n).toBe(0);
      // A's rounds are all terminal; the in-flight ones interrupted by B's recovery, none completed by B.
      const aRounds = await rows(
        "SELECT chain_round, state, interrupted_reason, reveal_status FROM rounds WHERE chain_id = $1 ORDER BY chain_round",
        [readyA.chainId],
      );
      for (const r of aRounds) expect(["ended", "interrupted"]).toContain(r.state);
      expect(
        aRounds
          .filter((r) => r.state === "interrupted")
          .every((r) => r.interrupted_reason === "authority-failover"),
      ).toBe(true);
      expect(readyB.recovery.chainsRetired).toBe(1);
      expect(readyB.recovery.interrupted).toBe(
        aRounds.filter((r) => r.state === "interrupted").length,
      );

      // ---- 3. Hard-kill B mid-round; C recovers ---------------------------------------------------
      const C = start("C");
      await C.next((l) => l.standby);
      // Kill B while one of its rounds is open (a random round may crash within a few ticks, so
      // wait for any open round rather than a particular phase).
      await until(
        async () => {
          const r = await rows(
            "SELECT 1 FROM rounds WHERE chain_id = $1 AND state IN ('betting', 'diving')",
            [readyB.chainId],
          );
          return r.length > 0;
        },
        60_000,
        () => B.stderr(),
      );
      // Hard kill on every platform: no cleanup, no release. A plain kill() is SIGTERM on Linux,
      // which the runner treats as a planned stop (drain: the open round completes, lease released).
      B.proc.kill("SIGKILL"); // SIGKILL; TerminateProcess on Windows
      const killedAt = performance.now();
      const readyC = await C.next((l) => l.ready, 30_000);
      const recoveryMs = readyC.at - killedAt;
      expect(BigInt(readyC.epoch)).toBe(3n);
      const bRounds = await rows(
        `SELECT r.state, r.interrupted_reason, r.outcome, r.crash_at, r.reveal_status,
                a.detail ->> 'fromState' AS from_state,
                (SELECT count(*)::int FROM round_reveals v WHERE v.round_number = r.round_number) AS reveals
           FROM rounds r
           LEFT JOIN audit_log a ON a.action = 'recovery.round-interrupted' AND a.subject = r.round_number::text
          WHERE r.chain_id = $1 ORDER BY r.chain_round`,
        [readyB.chainId],
      );
      for (const r of bRounds) expect(["ended", "interrupted"]).toContain(r.state);
      const cut = bRounds.filter((r) => r.state === "interrupted");
      expect(cut.length).toBeGreaterThan(0);
      for (const r of cut) {
        // Never completed, never revealed; a round cut before its crash has no crash point stored.
        expect(r).toMatchObject({
          interrupted_reason: "authority-failover",
          outcome: null,
          reveal_status: null,
          reveals: 0,
        });
        if (["admitted", "betting", "diving"].includes(r.from_state)) expect(r.crash_at).toBeNull();
      }
      await waitFor(() => !alive(readyB.authorityPid), 15_000).catch(() => undefined);
      const bAuthorityAlive = alive(readyB.authorityPid);

      // Invariants over the whole run.
      const reveals = await rows(
        "SELECT r.state FROM round_reveals v JOIN rounds r USING (round_number)",
      );
      expect(reveals.every((r) => r.state === "ended")).toBe(true);
      const epochs = await rows(
        "SELECT write_epoch::text AS e, actor AS holder FROM audit_log WHERE action = 'authority.acquired' ORDER BY id",
      );
      expect(epochs.map((e) => e.e)).toEqual(["1", "2", "3"]);
      expect(new Set(epochs.map((e) => e.holder)).size).toBe(3);
      // A took a never-held lease; B and C took over leases that were never released, each only
      // after seeing them unchanged for a full TTL.
      const kinds = await rows(
        "SELECT detail ->> 'takeover' AS t FROM audit_log WHERE action = 'authority.acquired' ORDER BY id",
      );
      expect(kinds.map((k) => k.t)).toEqual(["released", "observed-stale", "observed-stale"]);

      // ---- 4. Planned drain of C; D takes over at once ---------------------------------------
      const D = start("D");
      const standbyD = await D.next((l) => l.standby);
      await until(
        async () => {
          const r = await rows(
            "SELECT 1 FROM rounds WHERE chain_id = $1 AND state IN ('betting', 'diving')",
            [readyC.chainId],
          );
          return r.length > 0;
        },
        60_000,
        () => C.stderr(),
      );
      const metricsC = await (await fetch(`http://127.0.0.1:${readyC.port}/dev/metrics`)).text();
      expect(metricsC).toContain('aquadive_lease_state{state="held"} 1');
      expect(metricsC).not.toMatch(/postgres:|aquadive_app|password/i);
      expect(metricsC).not.toContain(readyC.holder);
      C.proc.stdin!.write("drain\n");
      const drainingAt = (await C.next((l) => l.draining)).at;
      C.proc.stdin!.write("drain\n"); // repeated: idempotent
      expect((await C.next((l) => l.drainRepeated)).drainRepeated).toBe(true);
      expect((await getJson(readyC.port, "/health/ready"))[0]).toBe(503); // no new spectators
      const drained = await C.next((l) => l.drained, 90_000);
      expect(await C.exited).toBe(0);
      const exitedC = performance.now();
      const readyD = await D.next((l) => l.ready, 30_000);
      const handoverMs = readyD.at - exitedC;
      expect(BigInt(readyD.epoch)).toBe(4n);
      expect(readyD.recovery).toEqual({ interrupted: 0, revealsLost: 0, chainsRetired: 1 });
      expect(drained.drained).toMatchObject({
        outcome: "completed",
        haltDurable: true,
        haltReason: "owner-drained",
        interrupted: [],
        revealsLost: 0,
        revealsPending: 0,
      });
      expect(drained.drained.notOpened.length).toBeLessThanOrEqual(1);
      const cRounds = await rows(
        `SELECT chain_round, state, interrupted_reason, reveal_status FROM rounds
          WHERE chain_id = $1 ORDER BY chain_round`,
        [readyC.chainId],
      );
      const last = drained.drained.lastOpened;
      expect(last).toBeGreaterThan(0);
      for (const r of cRounds) {
        if (r.chain_round <= last) {
          // Every round that opened completed and was revealed: zero newly interrupted rounds.
          expect(r).toMatchObject({ state: "ended", reveal_status: "revealed" });
        } else {
          // Only an admitted, NEVER opened round may be withdrawn (no bet window was shown).
          expect(r).toMatchObject({ state: "interrupted", interrupted_reason: "not-opened" });
        }
      }
      expect(cRounds.filter((r) => r.chain_round > last).length).toBeLessThanOrEqual(1);
      // No overlap: every epoch-3 write is ordered before D's acquisition (identity order).
      const overlap = await rows(
        `SELECT (SELECT max(id) FROM audit_log WHERE write_epoch = 3) AS last3,
                (SELECT min(id) FROM audit_log WHERE write_epoch = 4) AS first4`,
      );
      expect(BigInt(overlap[0].last3)).toBeLessThan(BigInt(overlap[0].first4));
      const late3 = await rows(
        `SELECT count(*)::int AS n FROM rounds WHERE write_epoch = 3 AND updated_at >
           (SELECT at FROM audit_log WHERE action = 'authority.acquired' AND write_epoch = 4)`,
      );
      expect(late3[0].n).toBe(0);
      const released = await rows(
        "SELECT detail FROM audit_log WHERE action = 'authority.released' AND write_epoch = 3",
      );
      expect(released[0].detail).toMatchObject({ planned: true, drain: "completed" });
      const acquiredD = await rows(
        "SELECT detail ->> 'takeover' AS t FROM audit_log WHERE action = 'authority.acquired' AND write_epoch = 4",
      );
      expect(acquiredD[0].t).toBe("released");
      expect(standbyD.port).toBeGreaterThan(0);

      D.proc.stdin!.end();
      D.proc.kill();
      process.stdout.write(
        `${JSON.stringify({ p87e2e: { takeoverMs: Math.round(takeoverMs), recoveryMs: Math.round(recoveryMs), drainMs: Math.round(exitedC - drainingAt), handoverMs: Math.round(handoverMs), drain: drained.drained, framesDuringPause, aRounds, bAuthorityAlive } })}\n`,
      );
    }, 300_000);
  },
);

async function until(
  predicate: () => Promise<boolean>,
  timeoutMs: number,
  context: () => string = () => "",
): Promise<void> {
  const t0 = Date.now();
  while (!(await predicate())) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`condition not reached in time ${context()}`);
    await sleep(100);
  }
}
