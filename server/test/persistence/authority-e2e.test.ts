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
//
// Startup refusals (P8-9 O-9, D-O9-4), twice: with a FAKE `pg` driver under the REAL compiled
// harness (runs without PostgreSQL: order and cleanup only, NOT database evidence), and on
// PostgreSQL (lease row and migrations unchanged).
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readMigrations } from "../../src/persistence/migrate";
import {
  ADVISORY_ALLOWED,
  ADVISORY_CHECK_SQL,
  ADVISORY_FUNCTIONS,
  prepareSchema,
  ROLES,
} from "../../src/persistence/roles";
import { SERVER, buildServer } from "../helpers/engine-build";
import { connect } from "../helpers/client";
import { waitFor } from "../helpers/server";
import {
  describePg,
  freshDatabase,
  MIGRATIONS,
  PG_URL,
  sleep,
  type TestDatabase,
} from "../helpers/pg";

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
  tmp = mkdtempSync(join(tmpdir(), "aqd-p87-"));
  dist = buildServer(tmp);
  if (!PG_URL) return;
  db = await freshDatabase();
  probe = db.pool({ max: 2 });
}, 300_000);

afterAll(async () => {
  for (const p of procs) p.kill();
  await sleep(500);
  await db?.drop();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

function start(
  name: string,
  chain: "vectors-A" | "random" = "random",
  options: { args?: string[]; env?: Record<string, string> } = {},
): Harness {
  const proc = spawn(
    process.execPath,
    [
      RUNNER,
      ...["--port", "0", "--chain", chain, "--dist", dist, "--debug-commands", "1"],
      ...TIMING,
      ...(options.args ?? []),
    ],
    {
      cwd: SERVER,
      env: {
        ...process.env,
        NODE_ENV: "test",
        NODE_PATH: join(SERVER, "node_modules"),
        ...(options.env ?? { AQUADIVE_DATABASE_URL: db.roleUrl("app") }),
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

// ── Startup refusals (D-O9-4) ─────────────────────────────────────────────────────────────────────

/** A refused start: exit 2, nothing on stdout (never standby), one fixed line on stderr. */
async function refusalOf(h: Harness): Promise<Line> {
  expect(await h.exited).toBe(2);
  expect(h.lines).toEqual([]);
  const { level, msg, ...rest } = JSON.parse(h.stderr()); // exactly one JSON line
  expect({ level, msg }).toEqual({ level: "fatal", msg: "startup refused" });
  return rest;
}

/** Stands in for `pg`: scripted answers; records every query, listen() and pool end, in order. */
const FAKE_PG = `"use strict";
const { appendFileSync } = require("node:fs");
const net = require("node:net");
const plan = JSON.parse(process.env.AQD_FAKE_PG);
const log = (line) => appendFileSync(plan.log, line + "\\n");
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  log("listen");
  return listen.apply(this, args);
};
const nameOf = (text) =>
  text === plan.advisorySql ? "advisory"
  : text.includes("AS schema_create") ? "role"
  : text.includes("has_table_privilege") ? "tables"
  : text.startsWith("SELECT version, sha256 FROM schema_migrations") ? "migrations"
  : "other";
class Pool {
  constructor(config) {
    this.app = config.application_name;
  }
  on() {}
  async query(text) {
    const name = nameOf(text);
    log(this.app + " " + name);
    const answer = plan.answers[this.app + " " + name] ?? plan.answers[name];
    if (answer === undefined) return { rows: [], rowCount: 0 };
    if (answer.error) throw Object.assign(new Error(answer.error.message), answer.error);
    return { rows: answer, rowCount: answer.length };
  }
  async connect() {
    log(this.app + " connect");
    return { query: (text) => this.query(text), release() {}, on() {}, removeListener() {} };
  }
  async end() {
    log(this.app + " end");
  }
}
module.exports = { Pool };
`;

describe("authority harness startup order (FAKE pg driver: NOT database evidence)", () => {
  const SECRET = `canary-${Math.random().toString(36).slice(2)}-pw`;
  const url = (role: string) => `postgres://${role}:${SECRET}@127.0.0.1:1/aquadive`;
  const files = readMigrations(MIGRATIONS).map(({ version, sha256 }) => ({ version, sha256 }));
  const catalog = (role: string, patch: Record<string, unknown> = {}) =>
    ADVISORY_FUNCTIONS.map((signature) => ({
      session_role: role,
      current_role: role,
      elevated: false,
      inherits: false,
      memberships: "0",
      signature,
      built_in: true,
      public_execute: false,
      execute: signature === ADVISORY_ALLOWED.signature,
      grant_option: false,
      ...patch,
    }));
  const plain = { role: ROLES.app, elevated: false, owns: 0, schema_create: false };
  const GOOD: Record<string, unknown> = {
    role: [{ ...plain, db_create: false }],
    tables: [],
    advisory: catalog(ROLES.app),
    "aquadive-migrate advisory": catalog(ROLES.migrator),
    migrations: files,
  };
  const failing = (code?: string) => ({ error: { message: `driver ${SECRET}`, code } });
  let runs = 0;

  function run(answers: Record<string, unknown>, args: string[] = []) {
    const modules = join(tmp, "fake-modules");
    mkdirSync(join(modules, "pg"), { recursive: true });
    writeFileSync(join(modules, "pg", "index.js"), FAKE_PG);
    const log = join(tmp, `fake-${(runs += 1)}.log`);
    const harness = start(`fake-${runs}`, "random", {
      args,
      env: {
        NODE_PATH: [modules, join(SERVER, "node_modules")].join(delimiter),
        AQUADIVE_DATABASE_URL: url(ROLES.app),
        AQUADIVE_MIGRATION_DATABASE_URL: url(ROLES.migrator),
        AQD_FAKE_PG: JSON.stringify({
          log,
          advisorySql: ADVISORY_CHECK_SQL,
          answers: { ...GOOD, ...answers },
        }),
      },
    });
    const events = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
    return { harness, events };
  }

  const LEAST = ["aquadive-data role", "aquadive-data tables"];
  const ADVISORY = ["aquadive-lease advisory", "aquadive-data advisory"];
  const CHECKS = [...LEAST, ...ADVISORY, "aquadive-data migrations"];
  const ENDED = ["aquadive-lease end", "aquadive-data end"];

  it("checks the role, both pools' advisory privileges and the migrations; only then listens, probes and asks for the lease", async () => {
    const { harness, events } = run({});
    await harness.next((l) => l.standby, 15_000);
    await waitFor(() => events().includes("aquadive-lease connect") || events().length > 8, 10_000);
    harness.proc.kill();
    await harness.exited;
    const seen = events();
    expect(seen.slice(0, 7)).toEqual([...CHECKS, "listen", "aquadive-data migrations"]);
    expect(seen.slice(7).some((e) => e.startsWith("aquadive-lease "))).toBe(true);
  }, 40_000);

  it("--migrate 1: the migrator is verified on the migration pool before migrate() opens a transaction", async () => {
    const { harness, events } = run({}, ["--migrate", "1"]);
    await harness.next((l) => l.standby, 15_000);
    harness.proc.kill();
    await harness.exited;
    const seen = events();
    expect(seen.slice(0, 2)).toEqual(["aquadive-migrate advisory", "aquadive-migrate connect"]);
    const ended = seen.indexOf("aquadive-migrate end");
    expect(seen.slice(ended + 1, ended + 1 + CHECKS.length)).toEqual(CHECKS);
  }, 40_000);

  it.each<[string, Record<string, unknown>, Line, string[]]>([
    [
      "a privileged role",
      { role: [{ ...plain, elevated: true, db_create: false }] },
      { stage: "role", detail: "privileged-role" },
      LEAST,
    ],
    [
      "another low-privilege role",
      { advisory: catalog(ROLES.identity, { execute: false }) },
      { stage: "role", detail: "unexpected-role" },
      [...LEAST, ADVISORY[0]!],
    ],
    [
      "a database that is not hardened",
      { advisory: catalog(ROLES.app, { public_execute: true, execute: true }) },
      { stage: "role", detail: "advisory-excess" },
      [...LEAST, ADVISORY[0]!],
    ],
    [
      "a missing grant, seen on the data pool only",
      { "aquadive-data advisory": catalog(ROLES.app, { execute: false }) },
      { stage: "role", detail: "advisory-missing" },
      [...LEAST, ...ADVISORY],
    ],
    [
      "an empty catalog result",
      { advisory: [] },
      { stage: "role", detail: "advisory-inventory" },
      [...LEAST, ADVISORY[0]!],
    ],
    [
      "a failing check (SQLSTATE only)",
      { advisory: failing("57014") },
      { stage: "database", detail: "57014" },
      [...LEAST, ADVISORY[0]!],
    ],
    [
      "a failing check without a code",
      { role: failing() },
      { stage: "database", detail: "Error" },
      LEAST.slice(0, 1),
    ],
    [
      "a database that is behind",
      { migrations: files.slice(0, -1) },
      { stage: "migrations", detail: "behind" },
      CHECKS,
    ],
    [
      "a changed migration",
      { migrations: files.map((f) => ({ ...f, sha256: "0".repeat(64) })) },
      { stage: "migrations", detail: "changed" },
      CHECKS,
    ],
    [
      "a database that was never migrated",
      { migrations: failing("42P01") },
      { stage: "migrations", detail: "missing" },
      CHECKS,
    ],
  ])(
    "refuses %s: both pools ended, no listen, no lease query, no secret",
    async (_name, answers, want, asked) => {
      const { harness, events } = run(answers);
      expect(await refusalOf(harness)).toEqual(want);
      expect(events()).toEqual([...asked, ...ENDED]);
      expect(harness.stderr()).not.toContain(SECRET);
    },
    30_000,
  );

  it.each<[string, unknown, Line]>([
    [
      "an unhardened database",
      catalog(ROLES.migrator, { public_execute: true }),
      { stage: "role", detail: "advisory-excess" },
    ],
    ["another role", catalog(ROLES.app), { stage: "role", detail: "unexpected-role" }],
    ["a failing check", failing("28P01"), { stage: "database", detail: "28P01" }],
  ])(
    "--migrate 1 refuses %s: migrate() never runs and nothing else is opened",
    async (_name, answer, want) => {
      const { harness, events } = run({ "aquadive-migrate advisory": answer }, ["--migrate", "1"]);
      expect(await refusalOf(harness)).toEqual(want);
      expect(events()).toEqual(["aquadive-migrate advisory", "aquadive-migrate end"]);
      expect(harness.stderr()).not.toContain(SECRET);
    },
    30_000,
  );
});

describePg("authority harness startup refusals on PostgreSQL (D-O9-4)", () => {
  const every = ADVISORY_FUNCTIONS.map((f) => `pg_catalog.${f}`).join(", ");
  const UNHARDEN = `GRANT EXECUTE ON FUNCTION ${every} TO PUBLIC`; // PostgreSQL's default
  async function harden(pool: Pool) {
    const c = await pool.connect();
    try {
      await prepareSchema(c);
    } finally {
      c.release();
    }
  }

  it("refuses a wrong role, an unhardened database and one that is behind; the lease row and the audit log are unchanged", async () => {
    const own = await freshDatabase();
    try {
      const owner = own.pool({ max: 1 });
      const app = { AQUADIVE_DATABASE_URL: own.roleUrl("app") };
      const state = async () =>
        (
          await owner.query(
            `SELECT (SELECT jsonb_agg(to_jsonb(l)) FROM authority_lease l) AS lease,
                    (SELECT count(*)::int FROM audit_log) AS audited`,
          )
        ).rows;
      const before = await state();
      for (const [role, detail] of [
        ["identity", "unexpected-role"],
        ["auditor", "unexpected-role"],
        ["migrator", "privileged-role"],
      ] as const) {
        const h = start(`as-${role}`, "random", {
          env: { AQUADIVE_DATABASE_URL: own.roleUrl(role) },
        });
        expect([role, await refusalOf(h)]).toEqual([role, { stage: "role", detail }]);
      }

      await owner.query(UNHARDEN);
      expect(await refusalOf(start("unhardened", "random", { env: app }))).toEqual({
        stage: "role",
        detail: "advisory-excess",
      });
      await harden(owner);

      const last = readMigrations(MIGRATIONS).at(-1)!;
      await owner.query("DELETE FROM schema_migrations WHERE version = $1", [last.version]);
      expect(await refusalOf(start("behind", "random", { env: app }))).toEqual({
        stage: "migrations",
        detail: "behind",
      });
      expect(await state()).toEqual(before);

      await owner.query("INSERT INTO schema_migrations (version, sha256) VALUES ($1, $2)", [
        last.version,
        last.sha256,
      ]);
      const h = start("restored", "random", { env: app });
      expect(await h.next((l) => l.ready)).toMatchObject({ role: "authority", epoch: "1" });
      h.proc.kill("SIGKILL");
      await h.exited;
    } finally {
      await own.drop();
    }
  }, 120_000);

  it("--migrate 1 applies nothing on an unhardened database, and migrates once it is hardened", async () => {
    const own = await freshDatabase({ migrate: false });
    try {
      const owner = own.pool({ max: 1 });
      const options = {
        args: ["--migrate", "1"],
        env: {
          AQUADIVE_DATABASE_URL: own.roleUrl("app"),
          AQUADIVE_MIGRATION_DATABASE_URL: own.roleUrl("migrator"),
        },
      };
      const relations = async () =>
        (
          await owner.query(
            "SELECT count(*)::int AS n FROM pg_class WHERE relnamespace = 'public'::regnamespace",
          )
        ).rows[0].n as number;
      await owner.query(UNHARDEN);
      expect(await refusalOf(start("migrate-open", "random", options))).toEqual({
        stage: "role",
        detail: "advisory-excess",
      });
      expect(await relations()).toBe(0);
      await harden(owner);
      const h = start("migrate-hardened", "random", options);
      await h.next((l) => l.ready);
      h.proc.kill("SIGKILL");
      await h.exited;
      expect(await relations()).toBeGreaterThan(0);
    } finally {
      await own.drop();
    }
  }, 120_000);
});
