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
// Every harness connects as a least-privilege Authority login (a superuser is refused): A and C as slot
// a (aquadive_app), B and D as slot b (aquadive_app_b), so each takeover above also changes the login
// the lease is bound to (P8-9 Holder-Binding, migration 0011).
//
// Startup refusals (P8-9 O-9, D-O9-4 and D-O9-3; Holder-Binding HB-2), twice: with a FAKE `pg` driver under the REAL compiled
// harness (runs without PostgreSQL: order and cleanup only, NOT database evidence), and on
// PostgreSQL (lease row and migrations unchanged). P8-9 O-6 (privilege drift) likewise with the FAKE
// driver: when the policy is checked, what it prevents, and the exit codes; the PostgreSQL cases are in
// privilege-drift.test.ts.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readMigrations } from "../../src/persistence/migrate";
import {
  CATALOG_STAMP_SQL,
  expectedEntries,
  POLICY_ISOLATION_SQL,
  POLICY_MIGRATIONS_SQL,
  POLICY_SQL,
  type PolicyQuery,
} from "../../src/persistence/privilege-policy";
import {
  ADVISORY_ALLOWED,
  ADVISORY_CHECK_SQL,
  ADVISORY_FUNCTIONS,
  AUTHORITY_SLOTS_SQL,
  CLUSTER_ISOLATION_SQL,
  ISOLATION_CHECK_SQL,
  prepareSchema,
  ROLES,
} from "../../src/persistence/roles";
import { RECORDS_STATEMENTS } from "../../src/persistence/verification-records";
import { PgLedgerStore } from "../../src/persistence/ledger-store";
import { AquaCoinWallet } from "../../src/settlement/internal-ledger-wallet";
import { SERVER, buildServer } from "../helpers/engine-build";
import { connect } from "../helpers/client";
import { waitFor } from "../helpers/server";
import { addPlayers, releaseLease, setLease } from "../helpers/pg-ledger";
import {
  describePg,
  describePgExclusive,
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
  const args = ["--port", "0", "--chain", chain, "--dist", dist, "--debug-commands", "1"];
  return startProgram(name, RUNNER, [...args, ...TIMING, ...(options.args ?? [])], options.env);
}

function startProgram(
  name: string,
  program: string,
  args: string[],
  env?: Record<string, string>,
): Harness {
  const proc = spawn(process.execPath, [program, ...args], {
    cwd: SERVER,
    env: {
      ...process.env,
      NODE_ENV: "test",
      NODE_PATH: join(SERVER, "node_modules"),
      ...(env ?? { AQUADIVE_DATABASE_URL: db.roleUrl("app") }),
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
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

/**
 * The independent verifier for the Authorities on `own` (P8-9 D-6: without one, none opens a round). It
 * follows every new epoch.
 */
const startVerifier = (name: string, own: TestDatabase) =>
  startProgram(
    name,
    join(SERVER, "dev", "ledger-verifier-dev.cjs"),
    ["--dist", dist, "--stop-on-stdin-end", "1"],
    {
      AQUADIVE_AUDITOR_DATABASE_URL: own.roleUrl("auditor"),
      AQUADIVE_VERIFIER_DATABASE_URL: own.roleUrl("verifier"),
    },
  );

/**
 * `h` ready to open rounds, with a verifier that runs only until then: its evidence holds for 180
 * seconds, and the test may then change the database without a second program reacting to it.
 */
async function readyWith(h: Harness, own: TestDatabase, ms = 90_000): Promise<Line> {
  const verifier = startVerifier("verifier", own);
  const ready = await h.next((l) => l.ready, ms);
  verifier.proc.stdin!.end();
  expect(await verifier.exited).toBe(0);
  return ready;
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
      const slotB = {
        args: ["--slot", "b"],
        env: { AQUADIVE_DATABASE_URL: db.roleUrl("appB") },
      };
      startVerifier("verifier", db); // for all four, whose epochs it follows
      const A = start("A", "vectors-A");
      const readyA = await A.next((l) => l.ready, 90_000);
      expect(readyA).toMatchObject({ role: "authority", epoch: "1", recovery: { interrupted: 0 } });
      const B = start("B", "random", slotB);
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
      const D = start("D", "random", slotB);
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
      // Every audit row carries the login of its epoch's holder, stamped by the database.
      const logins = await rows(
        `SELECT write_epoch::text AS e, array_agg(DISTINCT db_login) AS logins FROM audit_log
          GROUP BY write_epoch ORDER BY write_epoch`,
      );
      expect(logins).toEqual([
        { e: "1", logins: [ROLES.app] },
        { e: "2", logins: [ROLES.appB] },
        { e: "3", logins: [ROLES.app] },
        { e: "4", logins: [ROLES.appB] },
      ]);
      expect(standbyD.port).toBeGreaterThan(0);

      D.proc.stdin!.end();
      D.proc.kill();
      process.stdout.write(
        `${JSON.stringify({ p87e2e: { takeoverMs: Math.round(takeoverMs), recoveryMs: Math.round(recoveryMs), drainMs: Math.round(exitedC - drainingAt), handoverMs: Math.round(handoverMs), drain: drained.drained, framesDuringPause, aRounds, bAuthorityAlive } })}\n`,
      );
    }, 300_000);
  },
);

describePg("P8-9 O-6: privilege drift under a running Authority (its own database)", () => {
  let own: TestDatabase;
  let admin: Pool;
  beforeAll(async () => {
    own = await freshDatabase();
    admin = own.pool({ max: 2 });
  }, 60_000);
  afterAll(async () => {
    await own?.drop();
  });
  const a = () => ({ env: { AQUADIVE_DATABASE_URL: own.roleUrl("app") } });
  const b = () => ({
    args: ["--slot", "b"],
    env: { AQUADIVE_DATABASE_URL: own.roleUrl("appB") },
  });
  const openRound = (chainId: string) =>
    until(async () => {
      const r = await admin.query(
        "SELECT 1 FROM rounds WHERE chain_id = $1 AND state IN ('betting', 'diving')",
        [chainId],
      );
      return r.rows.length > 0;
    }, 60_000);
  const actions = async (epoch: string, action: string) =>
    (
      await admin.query("SELECT detail FROM audit_log WHERE write_epoch = $1 AND action = $2", [
        epoch,
        action,
      ])
    ).rows;

  /** The lease row and how much is on record: unchanged by a refused start. */
  const ownership = async (): Promise<Line[]> =>
    (
      await admin.query(
        `SELECT (SELECT to_jsonb(l) FROM authority_lease l) AS lease,
                (SELECT count(*)::int FROM audit_log) AS audited,
                (SELECT count(*)::int FROM rounds WHERE state = 'interrupted') AS interrupted`,
      )
    ).rows;

  it("stop: the holder ends at once without release, the standby refuses too; a restart is refused until the grant is gone, then takes over", async () => {
    const holder = start("stop-a", "random", a());
    const ready = await readyWith(holder, own);
    const standby = start("stop-b", "random", b());
    const { holder: standbyId } = await standby.next((l) => l.standby);
    await openRound(ready.chainId);
    await admin.query("GRANT DELETE ON rounds TO aquadive_app, aquadive_app_b"); // both slots alike
    let before: Line[];
    try {
      expect(await Promise.all([holder.exited, standby.exited])).toEqual([8, 8]);
      for (const h of [holder, standby]) {
        // Final at the first finding: never suspected first, never cleared.
        expect(h.lines.filter((l) => l.privileges).map((l) => l.privileges)).toEqual(["drift"]);
      }
      expect(standby.lines.some((l) => l.ready)).toBe(false);
      await waitFor(() => !alive(ready.authorityPid), 10_000);
      before = await ownership();
      const refused = start("stop-refused", "random", a());
      // By the check that runs first, assertLeastPrivilege: no DELETE for the runtime role. (Drift
      // that only the policy sees is refused as `privileges`: the disabled trigger below.)
      expect(await refusalOf(refused)).toEqual({ stage: "role", detail: "privileged-role" });
      expect(await ownership()).toEqual(before); // refused before the lease or any recovery
    } finally {
      await admin.query("REVOKE DELETE ON rounds FROM aquadive_app, aquadive_app_b");
    }
    await admin.query("ALTER TABLE rounds DISABLE TRIGGER rounds_fence");
    try {
      const refused = start("stop-refused-policy", "random", a());
      expect(await refusalOf(refused)).toEqual({
        stage: "privileges",
        detail: "trigger-integrity",
      });
      expect(await ownership()).toEqual(before);
    } finally {
      await admin.query("ALTER TABLE rounds ENABLE TRIGGER rounds_fence");
    }
    const next = start("stop-next", "random", b());
    const taken = await readyWith(next, own); // through the check after acquisition

    // Who owned the lease since, from the audit log. The standby may legitimately have taken the
    // expired lease before its own next check found the drift; its check after the acquisition then
    // ended it. Nobody else, and no epoch without an owner.
    const acquired = (
      await admin.query(
        `SELECT write_epoch::text AS epoch, actor, db_login, detail FROM audit_log
          WHERE action = 'authority.acquired' AND write_epoch >= $1 ORDER BY write_epoch, id`,
        [ready.epoch],
      )
    ).rows;
    const between = acquired.some((r) => r.actor === standbyId);
    const owners = [
      [ready.holder, ROLES.app],
      ...(between ? [[standbyId, ROLES.appB]] : []),
      [taken.holder, ROLES.appB],
    ];
    expect(acquired.map((r) => [r.actor, r.db_login])).toEqual(owners);
    expect(acquired.map((r) => r.epoch)).toEqual(
      owners.map((_, i) => String(BigInt(ready.epoch) + BigInt(i))),
    );
    expect(taken.epoch).toBe(acquired.at(-1)!.epoch);
    for (let i = 1; i < acquired.length; i += 1) {
      expect(acquired[i]!.detail).toMatchObject({
        previousHolder: acquired[i - 1]!.actor,
        previousEpoch: acquired[i - 1]!.epoch,
        takeover: "observed-stale", // never released: each waited for a full TTL
      });
      expect(await actions(acquired[i - 1]!.epoch, "authority.released")).toEqual([]);
    }
    if (between) {
      // It wrote its acquisition and nothing else: no recovery, no chain, no round, no reveal.
      const written = await admin.query(
        `SELECT (SELECT array_agg(action) FROM audit_log WHERE write_epoch = $1) AS audited,
                (SELECT count(*)::int FROM seed_chains WHERE write_epoch = $1) AS chains,
                (SELECT count(*)::int FROM rounds WHERE write_epoch = $1) AS rounds,
                (SELECT count(*)::int FROM round_reveals WHERE write_epoch = $1) AS reveals`,
        [acquired[1]!.epoch],
      );
      expect(written.rows[0]).toEqual({
        audited: ["authority.acquired"],
        chains: 0,
        rounds: 0,
        reveals: 0,
      });
    }
    expect((await ownership())[0].lease).toMatchObject({
      holder: taken.holder,
      holder_login: ROLES.appB,
    });
    next.proc.stdin!.write("stop\n");
    expect(await next.exited).toBe(7);
  }, 240_000);

  it("drain: the open round completes and is revealed, the lease is released, exit 8", async () => {
    const holder = start("drain-a", "random", a());
    const ready = await readyWith(holder, own);
    await openRound(ready.chainId);
    await admin.query("GRANT SELECT ON players TO aquadive_reader");
    try {
      const { drained } = await holder.next((l) => l.drained, 120_000);
      expect(drained).toMatchObject({ outcome: "completed", haltDurable: true, interrupted: [] });
      expect(await holder.exited).toBe(8);
      expect((await actions(ready.epoch, "authority.released"))[0].detail).toMatchObject({
        planned: true,
        drain: "completed",
      });
    } finally {
      await admin.query("REVOKE SELECT ON players FROM aquadive_reader");
    }
  }, 240_000);

  it("O-6 FIX1: stop drift that appears during a drain is never followed by a release", async () => {
    const holder = start("drain-stop", "random", a());
    const ready = await readyWith(holder, own);
    await openRound(ready.chainId);
    holder.proc.stdin!.write("drain\n");
    await holder.next((l) => l.draining);
    await admin.query("ALTER TABLE rounds DISABLE TRIGGER rounds_fence");
    try {
      // Found by a periodic check during the drain, or by the one before the release.
      expect(await holder.exited).toBe(8);
      expect(holder.lines.filter((l) => l.privileges)).toMatchObject([
        { privileges: "drift", response: "stop" },
      ]);
      expect(await actions(ready.epoch, "authority.released")).toEqual([]);
      const lease = await admin.query(
        "SELECT holder, expires_at = '-infinity' AS released FROM authority_lease",
      );
      expect(lease.rows).toEqual([{ holder: ready.holder, released: false }]);
      await waitFor(() => !alive(ready.authorityPid), 10_000);
    } finally {
      await admin.query("ALTER TABLE rounds ENABLE TRIGGER rounds_fence");
    }
  }, 240_000);
});

// Checkpoint 2 (first run in Stage B); with the independent verifier and the recovery tool of Correction
// B-1: three programs, three sets of credentials (prepared in its Stage A, NOT RUN there).
describePg("ledger verification under a running Authority (its own database)", () => {
  const systemId = process.env.AQUADIVE_PG_EXPECT_SYSTEM_ID ?? "";
  it.skipIf(!/^[0-9]{1,20}$/.test(systemId))(
    "a discrepancy: the open round completes, none opens after it, exit 9; a restart plays only once it is cleared",
    async () => {
      const own = await freshDatabase();
      try {
        const admin = own.pool({ max: 2 });
        const server = await admin.query(
          "SELECT system_identifier::text AS id, current_database() AS name FROM pg_control_system()",
        );
        expect(server.rows).toEqual([{ id: systemId, name: own.name }]);
        const [player] = await addPlayers(admin, 1);
        await setLease(admin, 1n);
        const granted = await new AquaCoinWallet(
          new PgLedgerStore(own.rolePool("app", { max: 1 })),
        ).grantInitial({ playerId: player!, authorityEpoch: 1n });
        expect(granted.status).toBe("ok");
        await releaseLease(admin);
        const change = async (delta: number) => {
          const c = await admin.connect();
          try {
            await c.query("BEGIN");
            await c.query("SET LOCAL session_replication_role = replica");
            await c.query(
              "UPDATE ledger_accounts SET balance_minor = balance_minor + $1::bigint WHERE owner_kind = 'player'",
              [delta],
            );
            await c.query("COMMIT");
          } finally {
            c.release();
          }
        };
        const launch = (name: string) =>
          start(name, "random", {
            env: { AQUADIVE_DATABASE_URL: own.roleUrl("app") },
          });
        const verifier = (name: string) => startVerifier(name, own);
        const recovery = async (args: string[]) => {
          const tool = join(SERVER, "dev", "ledger-recovery-dev.cjs");
          const p = startProgram("recovery", tool, ["--dist", dist, ...args], {
            AQUADIVE_RECOVERY_DATABASE_URL: own.roleUrl("recovery"),
          });
          return { code: await p.exited, lines: p.lines };
        };
        const list = async () => {
          const { code, lines } = await recovery(["--list", "1"]);
          expect(code).toBe(0);
          return {
            open: lines.filter((l) => l.open).map((l) => l.open as string),
            newestFull: lines.at(-1).newestFull,
          };
        };
        const clear = (name: string, run: string) =>
          recovery(["--clear", name, "--evidence-run", run, "--approval", "TEST-APPROVAL-1"]);

        const first = verifier("verifier-a");
        const holder = launch("reconcile-a");
        const ready = await holder.next((l) => l.ready, 90_000);
        await until(async () => {
          const r = await admin.query(
            "SELECT 1 FROM rounds WHERE chain_id = $1 AND state IN ('betting', 'diving')",
            [ready.chainId],
          );
          return r.rows.length > 0;
        }, 60_000);
        await change(1);
        const found = await first.next((l) => l.verification === "discrepancy", 90_000);
        expect(await first.exited).toBe(9); // on record, then it ends itself
        await holder.next((l) => l.reconciliation === "stop" && l.reason === "discrepancy");
        const { drained } = await holder.next((l) => l.drained, 120_000);
        expect(drained).toMatchObject({ outcome: "completed", interrupted: [] });
        expect(await holder.exited).toBe(9);
        const after = await admin.query(
          `SELECT (SELECT count(*)::int FROM rounds WHERE state IN ('betting', 'diving')) AS open,
                  (SELECT count(*)::int FROM rounds WHERE state = 'interrupted'
                      AND opened_tick IS NOT NULL) AS interrupted,
                  (SELECT count(*)::int FROM rounds WHERE state = 'interrupted'
                      AND opened_tick IS NULL) AS withdrawn,
                  (SELECT count(*)::int FROM audit_log WHERE action = 'authority.released'
                      AND write_epoch = $1) AS released`,
          [ready.epoch],
        );
        // A round that was admitted when the drain began, but never opened, is withdrawn.
        const withdrawn = (drained as { notOpened: number[] }).notOpened.length;
        expect(after.rows[0]).toMatchObject({ open: 0, interrupted: 0, withdrawn, released: 1 });

        // The finding is still there: a new verifier records it again, and nothing can be cleared.
        const one = await list();
        expect(one.open).toHaveLength(1);
        expect(one.open[0]).toMatch(new RegExp(`^[0-9]+:${found.fingerprint}$`));
        await setLease(admin, BigInt(ready.epoch) + 1n);
        expect(await verifier("verifier-b").exited).toBe(9);
        const two = await list();
        expect([two.open.length, two.newestFull.outcome]).toEqual([2, "discrepancy"]);
        expect(await clear(two.open[0]!, two.newestFull.run)).toMatchObject({
          code: 9,
          lines: [{ clearance: "refused", reason: "rule" }],
        });
        // Repaired and verified again, but not cleared: no round.
        await change(-1);
        const third = verifier("verifier-c");
        await third.next((l) => l.verification === "consistent" && l.check === "full");
        await releaseLease(admin);
        const refused = launch("reconcile-refused");
        expect(await refused.exited).toBe(9);
        expect(refused.lines.some((l) => l.ready)).toBe(false);
        // Each record by itself, on the newest full run that is finished.
        for (const name of two.open) {
          let cleared: number | null = 9;
          await until(async () => {
            const { newestFull } = await list(); // the verifier may have begun a new epoch meanwhile
            ({ code: cleared } = await clear(name, newestFull.run));
            return cleared === 0;
          }, 30_000);
        }
        expect((await list()).open).toEqual([]);
        const next = launch("reconcile-next");
        await next.next((l) => l.ready, 90_000);
        next.proc.stdin!.write("drain\n");
        expect(await next.exited).toBe(0);
        third.proc.stdin!.end();
        expect(await third.exited).toBe(0);
      } finally {
        await own.drop();
      }
    },
    420_000,
  );
});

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

/**
 * Stands in for `pg`: scripted answers; records every query, listen() and pool end, in order. A
 * privilege check (O-6) is recorded as one "policy" line; `plan.runs` scripts them in order (the last
 * entry repeats): "ok", an entry of `plan.drifts`, "error", "hang" (its queries never answer), or
 * "changing" (A10: another catalog at each observation; the repeat takes the next entry).
 */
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
  : text === plan.isolationSql ? "isolation"
  : text === plan.slotsSql ? "slots"
  : text === plan.admissionSql ? "admission"
  : text.includes("AS schema_create") ? "role"
  : text.includes("has_table_privilege") ? "tables"
  : text.startsWith("SELECT version, sha256 FROM schema_migrations") ? "migrations"
  : text === "SELECT session_user::text AS login" ? "login"
  : text.includes("FOR UPDATE") ? "lease-read"
  : text.includes("SET holder = $2") ? "lease-acquire"
  : text.includes("SET expires_at = now()") ? "lease-renew"
  : text.includes("FOR KEY SHARE") ? "fenced"
  : "other";
let policyRuns = 0;
let observations = 0;
const policy = (mode, text) => {
  if (mode === "error" && text.startsWith("SELECT")) {
    throw Object.assign(new Error("driver text"), { code: "57014" });
  }
  if (mode === "hang") return new Promise(() => {});
  let rows = plan.drifts[mode]?.[text] ?? plan.policy[text] ?? [];
  if (mode === "changing" && text === plan.stampSql) {
    const digit = String((observations += 1) % 10);
    rows = rows.map((r) => ({ entry: r.entry.replace(/0{64}$/, digit.repeat(64)) }));
  }
  return { rows, rowCount: rows.length };
};
class Pool {
  constructor(config) {
    this.app = config.application_name;
  }
  on() {}
  async query(text) {
    const name = nameOf(text);
    log(this.app + " " + name);
    const answer = plan.answers[this.app + " " + name] ?? plan.answers[name];
    if (name === "fenced" && plan.answers.fence) {
      return [{ rows: [], rowCount: 0 }, { rows: [{}], rowCount: 1 }]; // BEGIN; the lease is held
    }
    if (answer === undefined) return { rows: [], rowCount: 0 };
    if (answer.error) throw Object.assign(new Error(answer.error.message), answer.error);
    return { rows: answer, rowCount: answer.length };
  }
  async connect() {
    log(this.app + " connect");
    let mode = null; // the privilege check in progress on this connection
    let closing = null; // its mode, while only its second observation is missing
    const query = async (text) => {
      if (text.startsWith("BEGIN ISOLATION")) {
        mode = closing;
        if (mode === null) {
          mode = plan.runs[Math.min(policyRuns++, plan.runs.length - 1)];
          log(this.app + " policy");
        }
      }
      if (mode === null) return this.query(text);
      const answer = policy(mode, text);
      if (text === "ROLLBACK") {
        closing = closing === null ? mode : null;
        mode = null;
      }
      return answer;
    };
    return { query, release() {}, on() {}, off() {}, removeListener() {} };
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
      execute: role === ROLES.migrator && signature === ADVISORY_ALLOWED.signature,
      grant_option: false,
      ...patch,
    }));
  const HOME = {
    database_id: "16400",
    designated: true,
    connectable: true,
    template: false,
    migrator_owned: true,
    public_connect: false,
    reachable: true,
  };
  /** `postgres` as PostgreSQL creates it. */
  const OPEN = {
    ...HOME,
    database_id: "5",
    designated: false,
    migrator_owned: false,
    public_connect: true,
  };
  const CLOSED = { ...OPEN, public_connect: false, reachable: false };
  const plain = { role: ROLES.app, elevated: false, owns: 0, schema_create: false };
  const slotRow = (role: string, patch: Record<string, unknown> = {}) => ({
    role,
    login: true,
    inherits: false,
    elevated: false,
    memberships: "0",
    owned: "0",
    grant_options: "0",
    privileges: "CONNECT database\nUPDATE public.authority_lease.holder_login",
    ...patch,
  });
  const GOOD: Record<string, unknown> = {
    role: [{ ...plain, db_create: false }],
    tables: [],
    advisory: catalog(ROLES.app),
    "aquadive-migrate advisory": catalog(ROLES.migrator),
    isolation: [HOME, CLOSED],
    migrations: files,
    slots: [slotRow(ROLES.app), slotRow(ROLES.appB)],
  };
  // O-6: the answers of a database that matches the policy, and of two that do not.
  const entries = expectedEntries({ role: "app", migrations: files });
  const entryRows = (list: readonly string[]) => list.map((entry) => ({ entry }));
  const stampRows = [...CATALOG_STAMP_SQL.matchAll(/SELECT '(\w+) '/g)].map(([, catalog]) => ({
    entry: `${catalog} 1 ${"0".repeat(64)}`,
  }));
  const policyOf = (role: string) => ({
    [CATALOG_STAMP_SQL]: stampRows,
    ...Object.fromEntries(
      (Object.keys(POLICY_SQL) as PolicyQuery[]).map((k) => [POLICY_SQL[k], entryRows(entries[k])]),
    ),
    [POLICY_SQL.session]: entryRows([`session ${role} ${role}`, "replication origin"]),
    [POLICY_ISOLATION_SQL]: Object.values(ROLES).flatMap((name) =>
      [HOME, CLOSED].map((d) => ({ ...d, role: name })),
    ),
    [ADVISORY_CHECK_SQL]: catalog(role),
    [POLICY_MIGRATIONS_SQL]: entryRows(files.map((m) => `migration ${m.version} ${m.sha256}`)),
  });
  const drifts = {
    stop: {
      [POLICY_SQL.access]: entryRows([
        ...entries.access,
        ...[ROLES.app, ROLES.appB].map((r) => `grant ${r} DELETE table public.rounds`),
      ]),
    },
    drain: {
      [POLICY_SQL.access]: entryRows([
        ...entries.access,
        `grant ${ROLES.reader} SELECT table public.players`,
      ]),
    },
  };
  const failing = (code?: string) => ({ error: { message: `driver ${SECRET}`, code } });
  let runs = 0;

  function run(
    answers: Record<string, unknown>,
    args: string[] = [],
    login: string = ROLES.app,
    policyRuns: string[] = ["ok"],
    env: Record<string, string> = {},
  ) {
    const modules = join(tmp, "fake-modules");
    mkdirSync(join(modules, "pg"), { recursive: true });
    writeFileSync(join(modules, "pg", "index.js"), FAKE_PG);
    const log = join(tmp, `fake-${(runs += 1)}.log`);
    const harness = start(`fake-${runs}`, "random", {
      args,
      env: {
        NODE_PATH: [modules, join(SERVER, "node_modules")].join(delimiter),
        AQUADIVE_DATABASE_URL: url(login),
        // B-1: only a migrating harness may hold it at all.
        ...(args.includes("--migrate")
          ? { AQUADIVE_MIGRATION_DATABASE_URL: url(ROLES.migrator) }
          : {}),
        ...env,
        AQD_FAKE_PG: JSON.stringify({
          log,
          advisorySql: ADVISORY_CHECK_SQL,
          isolationSql: ISOLATION_CHECK_SQL,
          slotsSql: AUTHORITY_SLOTS_SQL,
          admissionSql: RECORDS_STATEMENTS.admission,
          stampSql: CATALOG_STAMP_SQL,
          policy: policyOf(login),
          drifts,
          runs: policyRuns,
          answers: { ...GOOD, ...answers },
        }),
      },
    });
    const events = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
    return { harness, events };
  }

  const LEAST = ["aquadive-data role", "aquadive-data tables"];
  const ADVISORY = ["aquadive-lease advisory", "aquadive-data advisory"];
  const ISOLATION = ["aquadive-lease isolation", "aquadive-data isolation"];
  const TO_MIGRATIONS = [...LEAST, ...ADVISORY, ...ISOLATION, "aquadive-data migrations"];
  const CHECKS = [...TO_MIGRATIONS, "aquadive-data slots"];
  const POLICY = ["aquadive-data connect", "aquadive-data policy"];
  const ENDED = ["aquadive-lease end", "aquadive-data end"];

  it("checks the role, both pools' advisory privileges and database isolation, the migrations, both login slots and the privilege policy; only then listens, probes and asks for the lease", async () => {
    const { harness, events } = run({});
    await harness.next((l) => l.standby, 15_000);
    await waitFor(
      () => events().includes("aquadive-lease connect") || events().length > 12,
      10_000,
    );
    harness.proc.kill();
    await harness.exited;
    const seen = events();
    expect(seen.slice(0, 12)).toEqual([...CHECKS, ...POLICY, "listen", "aquadive-data migrations"]);
    expect(seen.slice(12).some((e) => e.startsWith("aquadive-lease "))).toBe(true);
  }, 40_000);

  it("--migrate 1: the migrator is verified on the migration pool before migrate() opens a transaction", async () => {
    const { harness, events } = run({}, ["--migrate", "1"]);
    await harness.next((l) => l.standby, 15_000);
    harness.proc.kill();
    await harness.exited;
    const seen = events();
    expect(seen.slice(0, 3)).toEqual([
      "aquadive-migrate advisory",
      "aquadive-migrate isolation",
      "aquadive-migrate connect",
    ]);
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
      "the app grant of the former policy, seen on the data pool only",
      {
        "aquadive-data advisory": catalog(ROLES.app).map((r) =>
          r.signature === ADVISORY_ALLOWED.signature ? { ...r, execute: true } : r,
        ),
      },
      { stage: "role", detail: "advisory-excess" },
      [...LEAST, ...ADVISORY],
    ],
    [
      "an empty catalog result",
      { advisory: [] },
      { stage: "role", detail: "advisory-inventory" },
      [...LEAST, ADVISORY[0]!],
    ],
    [
      "a cluster that is not isolated",
      { isolation: [HOME, OPEN] },
      { stage: "role", detail: "foreign-database" },
      [...LEAST, ...ADVISORY, ISOLATION[0]!],
    ],
    [
      "an open database, seen on the data pool only",
      { "aquadive-data isolation": [HOME, OPEN] },
      { stage: "role", detail: "foreign-database" },
      [...LEAST, ...ADVISORY, ...ISOLATION],
    ],
    [
      "a designated database that is open to PUBLIC",
      { isolation: [{ ...HOME, public_connect: true }] },
      { stage: "role", detail: "designated-database" },
      [...LEAST, ...ADVISORY, ISOLATION[0]!],
    ],
    [
      "an empty database inventory",
      { isolation: [] },
      { stage: "role", detail: "database-inventory" },
      [...LEAST, ...ADVISORY, ISOLATION[0]!],
    ],
    [
      "a failing isolation check",
      { isolation: failing("57014") },
      { stage: "database", detail: "57014" },
      [...LEAST, ...ADVISORY, ISOLATION[0]!],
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
      TO_MIGRATIONS,
    ],
    [
      "a changed migration",
      { migrations: files.map((f) => ({ ...f, sha256: "0".repeat(64) })) },
      { stage: "migrations", detail: "changed" },
      TO_MIGRATIONS,
    ],
    [
      "a database that was never migrated",
      { migrations: failing("42P01") },
      { stage: "migrations", detail: "missing" },
      TO_MIGRATIONS,
    ],
    [
      "login slots with different privileges",
      { slots: [slotRow(ROLES.app), slotRow(ROLES.appB, { privileges: "CONNECT database" })] },
      { stage: "role", detail: "slot-privileges" },
      CHECKS,
    ],
    [
      "a login slot that is missing",
      { slots: [slotRow(ROLES.app)] },
      { stage: "role", detail: "slot-inventory" },
      CHECKS,
    ],
    [
      "a login slot with a role membership",
      { slots: [slotRow(ROLES.app), slotRow(ROLES.appB, { memberships: "1" })] },
      { stage: "role", detail: "slot-roles" },
      CHECKS,
    ],
    [
      "a failing slot check",
      { slots: failing("57014") },
      { stage: "database", detail: "57014" },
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

  it("--slot b expects aquadive_app_b, and only it; any other value is refused before connecting", async () => {
    const asB = {
      role: [{ ...plain, role: ROLES.appB, db_create: false }],
      advisory: catalog(ROLES.appB),
    };
    const b = run(asB, ["--slot", "b"], ROLES.appB);
    await b.harness.next((l) => l.standby, 15_000);
    b.harness.proc.kill();
    await b.harness.exited;
    expect(b.events().slice(0, CHECKS.length)).toEqual(CHECKS);
    // The other slot's login, in both directions.
    for (const wrong of [run({}, ["--slot", "b"]), run(asB, [], ROLES.appB)]) {
      expect(await refusalOf(wrong.harness)).toEqual({ stage: "role", detail: "unexpected-role" });
      expect(wrong.events()).toEqual([...LEAST, ADVISORY[0]!, ...ENDED]);
    }
    const bad = run({}, ["--slot", "c"]);
    expect(await bad.harness.exited).toBe(2);
    expect(bad.events()).toEqual([]);
  }, 60_000);

  it.each<[string, unknown, Line]>([
    [
      "an unhardened database",
      catalog(ROLES.migrator, { public_execute: true }),
      { stage: "role", detail: "advisory-excess" },
    ],
    ["another role", catalog(ROLES.app), { stage: "role", detail: "unexpected-role" }],
    [
      "a missing migration-lock grant",
      catalog(ROLES.migrator, { execute: false }),
      { stage: "role", detail: "advisory-missing" },
    ],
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

  it.each<[string, unknown, Line]>([
    ["a cluster that is not isolated", [HOME, OPEN], { stage: "role", detail: "foreign-database" }],
    ["a failing isolation check", failing("57014"), { stage: "database", detail: "57014" }],
  ])(
    "--migrate 1 refuses %s after the advisory check: migrate() never runs",
    async (_name, answer, want) => {
      const { harness, events } = run({ "aquadive-migrate isolation": answer }, ["--migrate", "1"]);
      expect(await refusalOf(harness)).toEqual(want);
      expect(events()).toEqual([
        "aquadive-migrate advisory",
        "aquadive-migrate isolation",
        "aquadive-migrate end",
      ]);
      expect(harness.stderr()).not.toContain(SECRET);
    },
    30_000,
  );

  // ── Correction B-1: the credentials of the others, and the signal ──

  it("refuses every credential of another program, by name only, before it connects", async () => {
    const urls = ["IDENTITY", "AUDITOR", "VERIFIER", "RECOVERY", "MIGRATION"].map(
      (r) => `AQUADIVE_${r}_DATABASE_URL`,
    );
    const names = [...urls, "AQUADIVE_PG_ADMIN_URL", "AQUADIVE_RECOVERY_DB_PASSWORD"];
    const refusedWith = async (env: Record<string, string>, args: string[]) => {
      const { harness, events } = run({}, args, ROLES.app, ["ok"], env);
      const refusal = await refusalOf(harness);
      expect(events()).toEqual([]);
      expect(harness.stderr()).not.toContain(SECRET);
      return refusal;
    };
    await Promise.all(
      names.map(async (name) =>
        expect(await refusedWith({ [name]: url("x") }, [])).toEqual({
          stage: "credentials",
          detail: name,
        }),
      ),
    );
    // A migrating one may hold the migrator's, and nothing else.
    const recovery = { AQUADIVE_RECOVERY_DATABASE_URL: url("x") };
    expect(await refusedWith(recovery, ["--migrate", "1"])).toMatchObject({
      detail: "AQUADIVE_RECOVERY_DATABASE_URL",
    });
  }, 60_000);

  it("has no option to clear, approve or steer a verification, or to run without it (D-6)", async () => {
    for (const args of [
      ["--reconcile", "0"],
      ["--reconcile", "1"],
      ["--clear-discrepancy", `7:${"a".repeat(64)}`],
      ["--approval", "X-1"],
    ]) {
      const { harness, events } = run({}, args);
      expect(await harness.exited).toBe(2);
      expect([harness.lines, events()]).toEqual([[], []]);
      expect(harness.stderr()).toContain(args.at(-2));
    }
  }, 60_000);

  const HOLDS = {
    login: [{ login: ROLES.app }],
    "lease-read": [{ holder: null, epoch: "0", renewals: "0", released: true }],
    "lease-acquire": [{ epoch: "1", db_ms: "0" }],
    "lease-renew": [{ db_ms: "0" }],
    fence: true, // recovery runs, and finds nothing to recover
  };
  const none = (kind: string, open = false) => ({
    ...{ kind, open },
    ...{ run: null, instance: null, age_ms: null, outcome: null },
  });
  it.each<[string, unknown, string]>([
    ["no verifier ever ran in this epoch", [none("full"), none("incremental")], "not-verified"],
    ["the records cannot be read", failing("42501"), "records-unavailable"],
    ["the answer is not understood", [], "records-unavailable"],
  ])(
    "D-6, always: %s: it holds the lease and waits; it launches nothing and opens no round",
    async (_name, admission, reason) => {
      const { harness, events } = run({ ...HOLDS, admission });
      await harness.next((l) => l.reconciliation === "stop" && l.reason === reason, 20_000);
      await waitFor(() => events().filter((e) => e.endsWith(" admission")).length >= 3, 10_000);
      expect(harness.lines.some((l) => l.ready || l.reconciliation === "allowed")).toBe(false);
      expect(events()).toContain("aquadive-lease lease-acquire");
      expect(harness.proc.exitCode).toBeNull();
      harness.proc.kill();
      await harness.exited;
    },
    40_000,
  );

  it("an open discrepancy on record: exit 9, never ready", async () => {
    const { harness, events } = run({
      ...HOLDS,
      admission: [none("full", true), none("incremental", true)],
    });
    expect(await harness.exited).toBe(9);
    expect(harness.lines.some((l) => l.ready)).toBe(false);
    expect(harness.lines.filter((l) => l.reconciliation).at(-1)).toMatchObject({
      reconciliation: "stop",
      reason: "discrepancy",
    });
    expect(events().filter((e) => e.endsWith(" admission"))).toHaveLength(1);
  }, 40_000);

  // ── O-6: privilege drift ──────────────────────────────────────────────────────────────────────

  const RELEASED = {
    login: [{ login: ROLES.app }],
    "lease-read": [{ holder: null, epoch: "0", renewals: "0", released: true }],
    "lease-acquire": [{ epoch: "1", db_ms: "0" }],
    "lease-renew": [{ db_ms: "0" }],
  };
  /** Held by another process and never renewed: it could be taken after a full TTL. */
  const HELD = {
    ...RELEASED,
    "lease-read": [{ holder: "another", epoch: "4", renewals: "7", released: false }],
  };
  const count = (events: string[], line: string) => events.filter((e) => e === line).length;
  const privileges = (h: Harness) => h.lines.filter((l) => l.privileges).map((l) => l.privileges);

  it("O-6: drift or a failing check at startup refuses the start: no listen, no lease query", async () => {
    const cases: [string, Line, string[]][] = [
      ["stop", { stage: "privileges", detail: "privilege-excess" }, POLICY], // final at once
      ["drain", { stage: "privileges", detail: "read-excess" }, [...POLICY, ...POLICY]], // read once more
      ["error", { stage: "database", detail: "57014" }, POLICY],
      // A10: one repeat on the same connection, no more.
      ["changing", { stage: "database", detail: "inconsistent" }, [...POLICY, POLICY[1]!]],
    ];
    await Promise.all(
      cases.map(async ([mode, want, reads]) => {
        const { harness, events } = run(RELEASED, [], ROLES.app, [mode]);
        expect(await refusalOf(harness)).toEqual(want);
        expect(events()).toEqual([...CHECKS, ...reads, ...ENDED]);
        expect(harness.stderr()).not.toContain(SECRET);
      }),
    );
  }, 60_000);

  it("O-6: after the acquisition a fresh check precedes every protected write; if it does not pass, none is sent and the lease is not released", async () => {
    const cases: [string[], number][] = [
      [["ok", "stop"], 8],
      [["ok", "drain"], 8], // nothing is published yet: there is nothing to drain
      [["ok", "drain", "error"], 8], // the confirmation fails: the finding stands
      [["ok", "error"], 3],
      [["ok", "changing"], 3], // A10: also changed during the repeat
      [["ok", "changing", "stop"], 8], // the repeat finds the change
      [["ok", "changing", "ok"], 1], // established by the repeat
      [["ok", "stop", "ok"], 8], // never read again: a later pass cannot clear it
      [["ok", "drain", "ok"], 1], // cleared: recovery starts (and fails on this fake database)
      [["ok"], 1],
    ];
    await Promise.all(
      cases.map(async ([runs, code]) => {
        const { harness, events } = run(RELEASED, [], ROLES.app, runs);
        expect([runs, await harness.exited]).toEqual([runs, code]);
        const seen = events();
        const acquired = seen.indexOf("aquadive-lease lease-acquire");
        const check = seen.indexOf("aquadive-data policy", acquired);
        const write = seen.indexOf("aquadive-data fenced");
        expect(acquired).toBeGreaterThan(0);
        expect(check).toBeGreaterThan(acquired);
        if (code === 1) expect(write).toBeGreaterThan(seen.lastIndexOf("aquadive-data policy"));
        else expect(write).toBe(-1); // neither recovery nor release
        expect(harness.lines.some((l) => l.ready)).toBe(false);
        expect(JSON.stringify(harness.lines) + harness.stderr()).not.toMatch(
          /public\.rounds|SELECT |postgres:|driver text/,
        );
      }),
    );
  }, 90_000);

  it("O-6 FIX1: a planned end releases the lease only after a fresh check; stop drift or no answer: no release", async () => {
    // The check after the acquisition hangs, so the process holds the lease and has published nothing.
    const cases: [string[], number, number][] = [
      [["ok", "hang", "ok"], 0, 1],
      [["ok", "hang", "stop"], 8, 0],
      [["ok", "hang", "error"], 3, 0],
      [["ok", "hang", "changing"], 3, 0], // A10
      [["ok", "hang", "changing", "ok"], 0, 1],
      [["ok", "hang", "drain"], 8, 1], // confirmed, but the hand-over stays safe
    ];
    await Promise.all(
      cases.map(async ([runs, code, releases]) => {
        const { harness, events } = run(RELEASED, [], ROLES.app, runs);
        await waitFor(() => count(events(), "aquadive-data policy") === 2, 20_000);
        harness.proc.stdin!.write("drain\n");
        expect([runs, await harness.exited]).toEqual([runs, code]);
        const seen = events();
        // The only fenced transaction is the release (which this fake database cannot complete).
        expect([runs, count(seen, "aquadive-data fenced")]).toEqual([runs, releases]);
        if (releases > 0) {
          expect(seen.indexOf("aquadive-data fenced")).toBeGreaterThan(
            seen.lastIndexOf("aquadive-data policy"),
          );
        }
        expect(harness.lines.some((l) => l.ready)).toBe(false);
      }),
    );
  }, 60_000);

  it("O-6: a standby exits with 8 on confirmed drift, keeps standing by through a failed check, and never takes the lease on the way", async () => {
    // A TTL of 60 s: the other holder's lease cannot be taken during this test.
    const patient = ["--ttl-ms", "60000"];
    const drifted = run(HELD, patient, ROLES.app, ["ok", "drain"]);
    const unavailable = run(HELD, patient, ROLES.app, ["ok", "error", "ok"]);
    const { port } = await unavailable.harness.next((l) => l.standby, 20_000);
    await until(async () => (await getJson(port, "/health/ready"))[0] === 200, 5_000);
    expect(await drifted.harness.exited).toBe(8);
    expect(privileges(drifted.harness)).toEqual(["suspect", "drift"]);
    expect(drifted.harness.lines.at(-1)).toMatchObject({
      response: "drain",
      findings: [{ reason: "read-excess", role: "reader" }],
    });
    await unavailable.harness.next((l) => l.privileges === "unavailable", 20_000);
    expect((await getJson(port, "/health/ready"))[0]).toBe(200); // the evidence still counts
    const [, lease] = await getJson(port, "/dev/lease");
    expect(lease.privileges).toMatchObject({ state: "verified", unavailable: 1 });
    const metrics = await (await fetch(`http://127.0.0.1:${port}/dev/metrics`)).text();
    expect(metrics).toContain('aquadive_privilege_state{state="verified"} 1');
    unavailable.harness.proc.kill();
    await unavailable.harness.exited;
    for (const { events } of [drifted, unavailable]) {
      expect(count(events(), "aquadive-lease lease-read")).toBeGreaterThan(1);
      expect(count(events(), "aquadive-lease lease-acquire")).toBe(0);
    }
  }, 60_000);
});

/** Stands in for `pg` under dev/pg-roles-dev.cjs: a scripted administrator that logs every query. */
const FAKE_ADMIN_PG = `"use strict";
const { appendFileSync } = require("node:fs");
const plan = JSON.parse(process.env.AQD_FAKE_PG);
const asked = {};
class Client {
  on() {}
  async connect() {
    if (plan.refuse) throw Object.assign(new Error(plan.refuse), { code: "28P01" });
  }
  escapeLiteral(s) {
    return "'" + s + "'";
  }
  async query(text) {
    const name = plan.names[text] ?? text;
    appendFileSync(plan.log, name.replace(/PASSWORD .*/, "PASSWORD") + "\\n");
    if (/SELECT rolsuper/.test(text)) return { rows: [{ rolsuper: true }], rowCount: 1 };
    const list = plan.answers[name];
    if (!list) return { rows: [], rowCount: 0 };
    asked[name] = (asked[name] ?? 0) + 1;
    const rows = list[Math.min(asked[name], list.length) - 1];
    return { rows, rowCount: rows.length };
  }
  async end() {
    appendFileSync(plan.log, "end\\n");
  }
}
module.exports = { Client };
`;

describe("dev/pg-roles-dev.cjs --isolate 1 (FAKE pg driver: NOT database evidence)", () => {
  const SECRET = `canary-${Math.random().toString(36).slice(2)}-pw`;
  const LOGINS = Object.values(ROLES);
  const FOREIGN = "somebody_elses";
  const row = (database_id: string, name: string, patch: Record<string, unknown> = {}) => ({
    database_id,
    name,
    connectable: true,
    template: false,
    migrator_owned: false,
    public_connect: true,
    acl: null,
    ...patch,
  });
  const databases = [
    row("4", "template0", { connectable: false, template: true }),
    row("5", "postgres"),
    row("16400", "aquadive", { migrator_owned: true, public_connect: false }),
  ];
  const GOOD: Record<string, unknown[]> = {
    administrator: [[{ administrator: true }]],
    databases: [databases],
    logins: [
      LOGINS.map((name) => ({
        name,
        login: true,
        inherits: false,
        elevated: false,
        memberships: "0",
      })),
    ],
    grants: [[{ database_id: "5", is_public: true, grantee: null, grantable: false }], []],
    reach: [
      LOGINS.flatMap((role) =>
        databases.map((d) => ({
          database_id: d.database_id,
          role,
          reachable: d.name === "aquadive",
        })),
      ),
    ],
  };
  const names = Object.fromEntries(Object.entries(CLUSTER_ISOLATION_SQL).map(([k, v]) => [v, k]));
  let runs = 0;

  function run(
    args: string[],
    plan: { answers?: Record<string, unknown[]>; refuse?: string } = {},
    env: Record<string, string> = {},
  ) {
    const modules = join(tmp, "fake-admin-modules");
    mkdirSync(join(modules, "pg"), { recursive: true });
    writeFileSync(join(modules, "pg", "index.js"), FAKE_ADMIN_PG);
    // The tool resolves "pg" from server/node_modules first: run a copy outside server/.
    const tool = join(tmp, "pg-roles-dev.cjs");
    copyFileSync(join(SERVER, "dev", "pg-roles-dev.cjs"), tool);
    const log = join(tmp, `admin-${(runs += 1)}.log`);
    const r = spawnSync(process.execPath, [tool, "--dist", dist, ...args], {
      cwd: tmp,
      encoding: "utf8",
      timeout: 20_000,
      env: {
        PATH: process.env.PATH ?? "",
        SystemRoot: process.env.SystemRoot ?? "",
        NODE_PATH: modules,
        AQUADIVE_PG_ADMIN_URL: `postgres://root:${SECRET}@127.0.0.1:1/postgres`,
        AQD_FAKE_PG: JSON.stringify({ log, names, ...plan, answers: { ...GOOD, ...plan.answers } }),
        ...env,
      },
    });
    expect(r.stdout + r.stderr).not.toContain(SECRET);
    const events = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, events };
  }
  const isolateArgs = (record: string) => [
    ...["--isolate", "1", "--database", "aquadive"],
    ...["--acl-record", record],
  ];

  it("isolates, with the restore record on disk; a second run never overwrites it and changes nothing", () => {
    const record = join(tmp, "acl-1.json");
    const first = run(isolateArgs(record));
    expect([first.status, first.stderr]).toEqual([0, ""]);
    expect(JSON.parse(first.stdout)).toEqual({
      ok: true,
      isolated: true,
      database: "aquadive",
      lateSessions: 0,
    });
    expect(first.events).toContain("COMMIT");
    expect(first.events.at(-1)).toBe("end");
    expect(first.events.some((e) => /ROLE|OWNER|SCHEMA|CREATE/.test(e))).toBe(false);
    const saved = readFileSync(record, "utf8");
    expect(JSON.parse(saved)).toEqual({
      designated: "aquadive",
      databases: [
        {
          name: "postgres",
          aclBefore: null,
          restore: ["GRANT CONNECT ON DATABASE postgres TO PUBLIC;"],
        },
      ],
    });

    const second = run(isolateArgs(record));
    expect(second.status).toBe(1);
    expect(JSON.parse(second.stderr)).toMatchObject({ error: "EEXIST" });
    expect(second.events).not.toContain("COMMIT");
    expect(second.events.slice(-2)).toEqual(["ROLLBACK", "end"]);
    expect(readFileSync(record, "utf8")).toBe(saved);
  }, 60_000);

  it("a refusal exits 2 with a fixed reason and numbers only; no record is written", () => {
    const record = join(tmp, "acl-2.json");
    const r = run(isolateArgs(record), {
      answers: { databases: [[...databases, row("9", FOREIGN)]] },
    });
    expect([r.status, r.stdout]).toEqual([2, ""]);
    expect(JSON.parse(r.stderr)).toEqual({
      level: "fatal",
      msg: "isolation refused, nothing changed",
      detail: "isolation-unexpected-database",
      counts: { databases: 1 },
    });
    expect(r.events.slice(-2)).toEqual(["ROLLBACK", "end"]);
    expect(existsSync(record)).toBe(false);
  }, 30_000);

  it("sessions opened during the change exit 3; a failed login exits 1 without driver text", () => {
    const late = run(isolateArgs(join(tmp, "acl-3.json")), {
      answers: { sessions: [[], [], [{ role: ROLES.app, sessions: "1" }]] },
    });
    expect(late.status).toBe(3);
    expect(JSON.parse(late.stdout)).toMatchObject({ ok: false, isolated: true, lateSessions: 1 });
    const failed = run(isolateArgs(join(tmp, "acl-4.json")), { refuse: `driver ${SECRET}` });
    expect(failed.status).toBe(1);
    expect(JSON.parse(failed.stderr)).toMatchObject({ error: "28P01" });
  }, 60_000);

  it("ordinary preparation never isolates; incomplete or mixed options are refused before connecting", () => {
    const passwords = Object.fromEntries(
      Object.keys(ROLES).map((k) => [
        `AQUADIVE_${k.replace(/[A-Z]/g, "_$&").toUpperCase()}_DB_PASSWORD`, // appB: APP_B
        `${SECRET}-${k}`,
      ]),
    );
    const r = run(["--database", "aquadive", "--create", "1"], {}, passwords);
    expect(r.status).toBe(0);
    expect(r.events).toContain("CREATE DATABASE aquadive ALLOW_CONNECTIONS false");
    expect(r.events.some((e) => /REVOKE CONNECT|^lock$/.test(e))).toBe(false);
    // The two Authority slots with one password: refused, nothing sent (HB-2).
    const same = run(
      ["--database", "aquadive", "--create", "1"],
      {},
      {
        ...passwords,
        AQUADIVE_APP_B_DB_PASSWORD: `${SECRET}-app`,
      },
    );
    expect([same.status, same.events]).toEqual([1, ["end"]]);
    // Nor may the recovery or the verifier login share one with anybody (B-1).
    for (const key of ["RECOVERY", "VERIFIER"]) {
      const shared = run(
        ["--database", "aquadive", "--create", "1"],
        {},
        { ...passwords, [`AQUADIVE_${key}_DB_PASSWORD`]: `${SECRET}-app` },
      );
      expect([key, shared.status, shared.events]).toEqual([key, 1, ["end"]]);
    }
    for (const args of [
      ["--isolate", "1", "--database", "aquadive"],
      [...isolateArgs("x.json"), "--create", "1"],
      ["--database", "aquadive", "--acl-record", "x.json"],
      ["--database", "aquadive", "--also-isolate", "other"],
      ["--isolate", "yes", "--database", "aquadive"],
    ]) {
      const refused = run(args);
      expect([args, refused.status, refused.events]).toEqual([args, 2, []]);
    }
  }, 60_000);
});

describePgExclusive(
  "authority harness on a cluster with an open database (D-O9-3; private cluster, already isolated, run alone)",
  () => {
    it("--migrate 1 and the authority both refuse; nothing is migrated, listens or takes the lease", async () => {
      const bare = await freshDatabase({ migrate: false });
      const ready = await freshDatabase();
      const owner = ready.pool({ max: 1 });
      const foreign = `aqd_t_open_${Date.now().toString(36)}`;
      const refused = { stage: "role", detail: "foreign-database" };
      try {
        await owner.query(`CREATE DATABASE ${foreign}`); // PostgreSQL's default: PUBLIC may connect
        const migrating = start("migrate-foreign", "random", {
          args: ["--migrate", "1"],
          env: {
            AQUADIVE_DATABASE_URL: bare.roleUrl("app"),
            AQUADIVE_MIGRATION_DATABASE_URL: bare.roleUrl("migrator"),
          },
        });
        expect(await refusalOf(migrating)).toEqual(refused);
        const tables = await bare
          .pool({ max: 1 })
          .query("SELECT 1 FROM pg_class WHERE relnamespace = 'public'::regnamespace");
        expect(tables.rows).toEqual([]);

        const app = { AQUADIVE_DATABASE_URL: ready.roleUrl("app") };
        const lease = async () => (await owner.query("SELECT * FROM authority_lease")).rows;
        const before = await lease();
        const h = start("foreign", "random", { env: app });
        expect(await refusalOf(h)).toEqual(refused);
        expect(h.stderr()).not.toContain(foreign);
        expect(await lease()).toEqual(before);

        await owner.query(`DROP DATABASE ${foreign}`);
        const again = start("isolated", "random", { env: app });
        expect(await readyWith(again, ready)).toMatchObject({ role: "authority" });
        again.proc.kill("SIGKILL");
        await again.exited;
      } finally {
        await owner.query(`DROP DATABASE IF EXISTS ${foreign}`);
        await ready.drop();
        await bare.drop();
      }
    }, 120_000);
  },
);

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

  it("refuses a wrong role or slot, an unhardened database, asymmetric slots and one that is behind; the lease row and the audit log are unchanged", async () => {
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
      const wrongSlot = start("wrong-slot", "random", {
        args: ["--slot", "b"],
        env: app,
      });
      expect(await refusalOf(wrongSlot)).toEqual({ stage: "role", detail: "unexpected-role" });

      // The other slot lost one grant: this slot refuses too (HB-2).
      await owner.query(`REVOKE INSERT ON audit_log FROM ${ROLES.appB}`);
      expect(await refusalOf(start("asymmetric", "random", { env: app }))).toEqual({
        stage: "role",
        detail: "slot-privileges",
      });
      await owner.query(`GRANT INSERT ON audit_log TO ${ROLES.appB}`);

      // PostgreSQL's default, and a database hardened under the former policy (app keeps the lock).
      const former = `GRANT EXECUTE ON FUNCTION pg_catalog.${ADVISORY_ALLOWED.signature} TO ${ROLES.app}`;
      for (const [name, ddl] of [
        ["unhardened", UNHARDEN],
        ["former-policy", former],
      ] as const) {
        await owner.query(ddl);
        const h = start(name, "random", { env: app });
        expect([name, await refusalOf(h)]).toEqual([
          name,
          { stage: "role", detail: "advisory-excess" },
        ]);
        await harden(owner);
      }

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
      expect(await readyWith(h, own)).toMatchObject({ role: "authority", epoch: "1" });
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
      await h.next((l) => l.standby); // migrated: a verifier refuses an older schema
      await readyWith(h, own);
      h.proc.kill("SIGKILL");
      await h.exited;
      expect(await relations()).toBeGreaterThan(0);
    } finally {
      await own.drop();
    }
  }, 120_000);
});
