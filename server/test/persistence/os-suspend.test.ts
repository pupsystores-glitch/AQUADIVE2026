// OD-18.10 (Decision 2), PRACTICAL suspend/resume: the operating system freezes a REAL harness
// process (dev/authority-pg-dev.cjs) — every thread, timers and socket handling included —
// on a REAL PostgreSQL, while a spectator is connected. PLAY MONEY ONLY; loopback only.
// Skipped (not passed) without AQUADIVE_PG_TEST_URL.
//
//   Windows: NtSuspendProcess / NtResumeProcess (ntdll) from a one-shot PowerShell helper.
//   POSIX:   SIGSTOP / SIGCONT.
//
//   1. Control: a short freeze (below the stall tolerance) is survived; no takeover; publication
//      continues after the resume.
//   2. A freeze past the TTL: standby B takes over (epoch 2) while A is frozen. When A resumes it
//      publishes NOTHING (the spectator receives no frame emitted after the freeze), self-fences
//      (exit 5), and every epoch-1 write is ordered before B's acquisition.
//
// The independent verifier (dev/ledger-verifier-dev.cjs) runs beside both and is never frozen: without
// it no Authority opens a round (P8-9 D-6), and B needs its evidence for epoch 2.
//
// What this does NOT cover (an infrastructure assumption, server README §24.2): a hypervisor pause that
// freezes the guest's clocks together with the process. Here the OS clocks keep running.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SERVER, buildServer } from "../helpers/engine-build";
import { connect } from "../helpers/client";
import { waitFor } from "../helpers/server";
import { describePg, freshDatabase, PG_URL, sleep, type TestDatabase } from "../helpers/pg";

const RUNNER = join(SERVER, "dev", "authority-pg-dev.cjs");
const TIMING = ["--ttl-ms", "3000", "--renew-ms", "500", "--fence-ms", "2000", "--poll-ms", "200"];

/* eslint-disable @typescript-eslint/no-explicit-any */
type Line = any;

let tmp = "";
let dist = "";
let db: TestDatabase;
let probe: Pool;
const procs: ChildProcess[] = [];

beforeAll(async () => {
  if (!PG_URL) return;
  tmp = mkdtempSync(join(tmpdir(), "aqd-susp-"));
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

const start = (name: string) =>
  startProgram(
    name,
    RUNNER,
    ["--port", "0", "--chain", "random", "--dist", dist, "--debug-commands", "1", ...TIMING],
    { AQUADIVE_DATABASE_URL: db.roleUrl("app") },
  );

/** The independent verifier of both Authorities (P8-9 D-6). It follows every new epoch. */
const startVerifier = () =>
  startProgram(
    "verifier",
    join(SERVER, "dev", "ledger-verifier-dev.cjs"),
    ["--dist", dist, "--stop-on-stdin-end", "1"],
    {
      AQUADIVE_AUDITOR_DATABASE_URL: db.roleUrl("auditor"),
      AQUADIVE_VERIFIER_DATABASE_URL: db.roleUrl("verifier"),
    },
  );

function startProgram(name: string, program: string, args: string[], env: Record<string, string>) {
  const proc = spawn(process.execPath, [program, ...args], {
    cwd: SERVER,
    env: {
      ...process.env,
      NODE_ENV: "test",
      NODE_PATH: join(SERVER, "node_modules"),
      ...env,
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
      lines.push({ ...JSON.parse(buf.slice(0, i)), at: performance.now() });
      buf = buf.slice(i + 1);
    }
  });
  const exited = new Promise<number | null>((r) => proc.once("exit", (c) => r(c)));
  return {
    proc,
    lines,
    stderr: () => err,
    exited,
    async next(pred: (l: Line) => boolean, ms = 60_000): Promise<Line> {
      await waitFor(() => lines.some(pred), ms).catch(() => {
        throw new Error(`${name}: no matching line; stderr: ${err}`);
      });
      return lines.find(pred);
    },
  };
}

// The owning Process object stays referenced until NtResumeProcess has run: `.Handle` is a raw
// IntPtr, and once its owner is unreachable the GC may finalize the SafeHandle (CloseHandle)
// mid-sleep, so the resume fails with STATUS_INVALID_HANDLE and the harness stays frozen.
// Any non-zero NTSTATUS exits non-zero; the caller resolves only on "resumed 0".
const PS_SUSPEND = `
param([int]$p, [int]$ms)
Add-Type -Name N -Namespace W -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h); [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);'
$proc = Get-Process -Id $p -ErrorAction Stop
$h = $proc.Handle
$s = [W.N]::NtSuspendProcess($h); [Console]::Out.WriteLine("suspended $s"); [Console]::Out.Flush()
if ($s -ne 0) { exit 2 }
try {
  Start-Sleep -Milliseconds $ms
} finally {
  $r = [W.N]::NtResumeProcess($h); [Console]::Out.WriteLine("resumed $r"); [Console]::Out.Flush()
  [GC]::KeepAlive($proc)
  $proc.Dispose()
}
if ($r -ne 0) { exit 3 }
`;

/**
 * Freezes the whole process `pid` for `ms` by the operating system. Resolves with the test-clock
 * times at which the freeze and the resume were reported (each reported AFTER it took effect).
 */
function freeze(pid: number, ms: number): Promise<{ suspendedAt: number; resumedAt: number }> {
  if (process.platform !== "win32") {
    process.kill(pid, "SIGSTOP");
    const suspendedAt = performance.now();
    return sleep(ms).then(() => {
      process.kill(pid, "SIGCONT");
      return { suspendedAt, resumedAt: performance.now() };
    });
  }
  return new Promise((resolve, reject) => {
    const script = join(tmp, "freeze.ps1");
    writeFileSync(script, PS_SUSPEND);
    const ps = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        script,
        String(pid),
        String(ms),
      ],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    let suspendedAt = 0;
    let out = "";
    let err = "";
    ps.stderr.on("data", (d) => (err += d));
    ps.stdout.on("data", (d) => {
      out += d;
      if (!suspendedAt && /suspended 0/.test(out)) suspendedAt = performance.now();
      if (/resumed 0/.test(out)) resolve({ suspendedAt, resumedAt: performance.now() });
    });
    ps.once("exit", (c) => {
      if (!/resumed 0/.test(out)) reject(new Error(`freeze helper failed (${c}): ${out} ${err}`));
    });
  });
}

async function rows(sql: string, values: unknown[] = []) {
  return (await probe.query(sql, values)).rows;
}

describePg("OS-level suspend/resume of a real Authority harness (OD-18.10)", () => {
  it("short freeze survived; freeze past the TTL → takeover, no frame after resume, exit 5", async () => {
    const verifier = startVerifier();
    const A = start("A");
    const readyA = await A.next((l) => l.ready, 90_000);
    expect(readyA).toMatchObject({ role: "authority", epoch: "1" });
    const B = start("B");
    await B.next((l) => l.standby);

    // A spectator on A, with arrival times on the test clock.
    const spectator = connect(`ws://127.0.0.1:${readyA.port}/dev/spectate/ws`, {
      origin: `http://127.0.0.1:${readyA.port}`,
    });
    const arrivals: number[] = [];
    spectator.socket.addEventListener("message", () => arrivals.push(performance.now()));
    expect(await spectator.opened).toBe(true);
    await waitFor(() => arrivals.length >= 5, 30_000);

    // ---- 1. Control: a 400 ms freeze (stall tolerance fence − renew = 1.5 s) ------------------
    const short = await freeze(A.proc.pid!, 400);
    await sleep(2_000);
    expect(arrivals.filter((t) => t > short.resumedAt).length).toBeGreaterThan(0); // still publishing
    expect(B.lines.some((l) => l.ready)).toBe(false); // no takeover
    expect(A.stderr()).not.toMatch(/self-fenced|lost/);

    // ---- 2. A freeze past the TTL --------------------------------------------------------------
    const long = freeze(A.proc.pid!, 9_000);
    const readyB = await B.next((l) => l.ready, 30_000); // while A is frozen
    expect(BigInt(readyB.epoch)).toBe(2n);
    const { suspendedAt, resumedAt } = await long;
    expect(readyB.at).toBeLessThan(resumedAt); // B became authority during the freeze
    expect(await A.exited).toBe(5); // self-fenced on resume
    await spectator.closed;
    // Local delivery of bytes written before the freeze takes milliseconds; a frame arriving
    // more than 250 ms after the freeze was reported can only have been emitted after the resume.
    const afterResume = arrivals.filter((t) => t > suspendedAt + 250);
    expect(afterResume).toEqual([]);

    // DB order: every epoch-1 write precedes B's acquisition (identity order of the audit log).
    const order = await rows(
      `SELECT (SELECT max(id) FROM audit_log WHERE write_epoch = 1) AS last1,
              (SELECT min(id) FROM audit_log WHERE write_epoch = 2) AS first2,
              (SELECT count(*)::int FROM rounds WHERE write_epoch = 1 AND updated_at >
                 (SELECT at FROM audit_log WHERE action = 'authority.acquired' AND write_epoch = 2)) AS late`,
    );
    expect(BigInt(order[0].last1)).toBeLessThan(BigInt(order[0].first2));
    expect(order[0].late).toBe(0);
    process.stdout.write(
      `${JSON.stringify({ od1810Suspend: { platform: process.platform, shortMs: Math.round(short.resumedAt - short.suspendedAt), longMs: Math.round(resumedAt - suspendedAt), takeoverAfterFreezeMs: Math.round(readyB.at - suspendedAt), framesBefore: arrivals.length, framesAfterResume: afterResume.length, stderrA: A.stderr().trim().split("\n").slice(-2) } })}\n`,
    );
    B.proc.stdin!.end();
    B.proc.kill();
    verifier.proc.stdin!.end();
    expect(await verifier.exited).toBe(0); // it ran, unharmed, until the end
  }, 300_000);
});
