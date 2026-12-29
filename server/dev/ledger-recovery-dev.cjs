#!/usr/bin/env node
// AQUADIVE development tool: the owner's clearance of ONE recorded discrepancy (P8-9 Economy,
// Checkpoint 2, Correction B-1; owner decisions R-3, D-3; README §39.10).
// PLAY MONEY ONLY; LOOPBACK DEVELOPMENT ONLY. Run by hand, never by another program: only it holds the
// credential of aquadive_recovery, and it refuses to start (exit 2) beside any other credential.
//
//   --list 1    shows the open discrepancies and the newest full result. Changes nothing.
//   --clear <result>:<fingerprint> --evidence-run <run> --approval <reference>
//               clears that one discrepancy. The DATABASE decides (migration 0013): the fingerprint
//               must be the recorded one; <run> must be a consistent full run of the independent
//               verifier that began after the discrepancy was recorded, with no later full result and
//               no later discrepancy; lost or rewritten history can never be cleared. There is no
//               override and no way to clear more than one. The approval names a document or ticket.
//
// Before: stop every Authority, investigate, repair only with approval, restart the verifier and wait
// for its full check. Afterwards the next start of an Authority is a new epoch and needs new checks.
// Exit 0: listed or cleared; 9: refused, nothing changed; 2: not started; 1: failed, check with --list 1.
//
// Usage (from server/, after `npm run build`):
//   AQUADIVE_RECOVERY_DATABASE_URL=postgres://aquadive_recovery:…@127.0.0.1:55432/aquadive \
//   node dev/ledger-recovery-dev.cjs --list 1 [--dist <build>]
"use strict";

const { join, resolve } = require("node:path");

const line = (stream, o) => stream.write(`${JSON.stringify(o)}\n`);
function refuse(stage, detail) {
  line(process.stderr, { level: "fatal", msg: "startup refused", stage, detail });
  process.exit(2);
}

function parseArgs(argv) {
  const a = {
    dist: join(__dirname, "..", "dist"),
    list: false,
    clear: null,
    evidenceRun: null,
    approval: null,
  };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined) refuse("arguments", `missing value for ${flag}`);
    if (flag === "--dist") a.dist = resolve(value);
    else if (flag === "--list" && value === "1") a.list = true;
    else if (flag === "--clear" && a.clear === null) {
      const m = /^([1-9][0-9]{0,18}):([0-9a-f]{64})$/.exec(value);
      if (!m) refuse("arguments", "--clear <result>:<fingerprint>");
      a.clear = { result: m[1], fingerprint: m[2] };
    } else if (flag === "--evidence-run" && /^[1-9][0-9]{0,18}$/.test(value)) a.evidenceRun = value;
    else if (flag === "--approval" && /^[A-Za-z0-9][A-Za-z0-9._:-]{2,63}$/.test(value)) {
      a.approval = value;
    } else refuse("arguments", flag);
  }
  const named = [a.clear, a.evidenceRun, a.approval].filter((x) => x !== null).length;
  if (a.list ? named !== 0 : named !== 3) {
    refuse("arguments", "either --list 1, or --clear with --evidence-run and --approval");
  }
  return a;
}

async function main() {
  if (process.env.NODE_ENV === "production") refuse("environment", "NODE_ENV=production");
  const args = parseArgs(process.argv.slice(2));
  const p = (m) => require(join(args.dist, "server", "src", ...m.split("/")));
  const { failureDetail, migrationState, serverMigrationsDir } = p("identity-runtime.js");
  const { checkDatabaseUrl, createPool } = p("persistence/db.js");
  const { readMigrations } = p("persistence/migrate.js");
  const {
    AdvisoryPrivilegeError,
    DatabaseIsolationError,
    forbiddenCredentials,
    verifyAdvisoryPrivileges,
    verifyDatabaseIsolation,
  } = p("persistence/roles.js");
  const { PrivilegeMonitor } = p("persistence/privilege-monitor.js");
  const { clearDiscrepancy, openDiscrepancies, RECONCILIATION_STOP_EXIT_CODE } = p(
    "persistence/verification-records.js",
  );

  const foreign = forbiddenCredentials(process.env, "recovery"); // names only, never a value
  if (foreign.length > 0) refuse("credentials", foreign.join(" "));
  const url = process.env.AQUADIVE_RECOVERY_DATABASE_URL;
  if (!url) refuse("credentials", "AQUADIVE_RECOVERY_DATABASE_URL is not set");
  try {
    checkDatabaseUrl(url);
  } catch (error) {
    refuse("credentials", error?.code ?? "url");
  }

  const expected = readMigrations(serverMigrationsDir(__dirname));
  const pool = createPool(url, { max: 1, applicationName: "aquadive-recovery" });
  const refused = async (stage, detail) => {
    await pool.end().catch(() => undefined);
    refuse(stage, detail);
  };
  try {
    await verifyAdvisoryPrivileges(pool, "recovery");
    await verifyDatabaseIsolation(pool);
    const applied = (await pool.query("SELECT version, sha256 FROM schema_migrations")).rows;
    const schema = migrationState(expected, applied);
    if (schema !== "current") return await refused("migrations", schema);
  } catch (error) {
    const role = error instanceof AdvisoryPrivilegeError || error instanceof DatabaseIsolationError;
    return refused(role ? "role" : "database", role ? error.detail : failureDetail(error));
  }
  // The whole privilege policy, once.
  const monitor = new PrivilegeMonitor(pool, { role: "recovery", migrations: expected });
  const privileges = await monitor.verifyNow();
  monitor.stop();
  if (privileges.status === "drift") {
    return refused("privileges", privileges.drift.findings[0].reason);
  }
  if (privileges.status !== "pass") return refused("database", privileges.detail);

  try {
    if (args.list) {
      const { open, newestFull } = await openDiscrepancies(pool);
      for (const d of open) line(process.stdout, { open: `${d.result}:${d.fingerprint}`, ...d });
      line(process.stdout, { openDiscrepancies: open.length, newestFull });
      return;
    }
    const r = await clearDiscrepancy(pool, {
      ...args.clear,
      cleanRun: args.evidenceRun,
      approval: args.approval,
    });
    line(process.stdout, { clearance: r.status, ...(r.reason ? { reason: r.reason } : {}) });
    if (r.status !== "cleared") process.exitCode = RECONCILIATION_STOP_EXIT_CODE;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

main().catch((error) => {
  line(process.stderr, {
    level: "fatal",
    msg: "failed: check with --list 1",
    error: error?.code ?? error?.name ?? "unknown",
  });
  process.exit(1);
});
