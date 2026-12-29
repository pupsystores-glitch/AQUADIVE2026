#!/usr/bin/env node
// AQUADIVE development ledger verifier (P8-9 Economy, Checkpoint 2, Correction B-1; README §39.10).
// PLAY MONEY ONLY; LOOPBACK DEVELOPMENT ONLY.
//
// A program of its own: start and stop it yourself, beside the Authority. The Authority does not
// launch, signal or configure it, and there is no socket, pipe, file or request between them. It learns
// of a new Authority only by reading the lease's epoch, every second.
//
//   1. refuses to start (exit 2) with a credential of another program in its environment, unless both
//      logins are exactly what they should be (persistence/roles.ts, privilege-policy.ts), or unless
//      the migrations are current. Then nothing was read of the ledger and nothing written;
//   2. a new instance id: nothing is taken over from an earlier start, except that the ledger must
//      still contain the newest history on record;
//   3. for every new epoch (none: it waits) a full check from the first transaction, then an incremental
//      one, then incremental every 60 seconds and full every 12 hours (reconciliation-monitor.ts). The
//      ledger is read as aquadive_auditor, which can write nothing. Each check is recorded when it
//      begins and when it ends as aquadive_verifier, which can read no ledger and clear nothing;
//   4. a discrepancy ends it (exit 9) once it is on record. DO NOT restart it in a loop: a finding that
//      is still there is recorded again at every start, and each record needs its own clearance
//      (dev/ledger-recovery-dev.cjs);
//   5. privilege drift ends it with exit 8, no privilege check for 30 seconds with exit 3.
//
// It takes no command: stdin is not read, except for its end with --stop-on-stdin-end 1.
// LIMIT: under one operating-system account another process can read its environment or end it. That is
// accepted for isolated local development only (owner decision D-4).
//
// Usage (from server/, after `npm run build`):
//   AQUADIVE_AUDITOR_DATABASE_URL=postgres://aquadive_auditor:…@127.0.0.1:55432/aquadive \
//   AQUADIVE_VERIFIER_DATABASE_URL=postgres://aquadive_verifier:…@127.0.0.1:55432/aquadive \
//   node dev/ledger-verifier-dev.cjs [--dist <build>] [--stop-on-stdin-end 1]
"use strict";

const { join, resolve } = require("node:path");

const line = (stream, o) => stream.write(`${JSON.stringify(o)}\n`);
const out = (o) => line(process.stdout, o);
function refuse(stage, detail) {
  line(process.stderr, { level: "fatal", msg: "startup refused", stage, detail });
  process.exit(2);
}

function parseArgs(argv) {
  const a = { dist: join(__dirname, "..", "dist"), stdinStop: false };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined) refuse("arguments", `missing value for ${flag}`);
    if (flag === "--dist") a.dist = resolve(value);
    else if (flag === "--stop-on-stdin-end" && value === "1") a.stdinStop = true;
    else refuse("arguments", flag);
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
  const { PRIVILEGE_DRIFT_EXIT_CODE, PrivilegeMonitor } = p("persistence/privilege-monitor.js");
  const { LedgerVerifier } = p("persistence/ledger-verifier.js");
  const { PgVerificationRecorder, RECONCILIATION_STOP_EXIT_CODE } = p(
    "persistence/verification-records.js",
  );
  const { VerificationService } = p("persistence/reconciliation-monitor.js");

  const foreign = forbiddenCredentials(process.env, "verifier"); // names only, never a value
  if (foreign.length > 0) refuse("credentials", foreign.join(" "));
  const auditorUrl = process.env.AQUADIVE_AUDITOR_DATABASE_URL;
  const verifierUrl = process.env.AQUADIVE_VERIFIER_DATABASE_URL;
  if (!auditorUrl) refuse("credentials", "AQUADIVE_AUDITOR_DATABASE_URL is not set");
  if (!verifierUrl) refuse("credentials", "AQUADIVE_VERIFIER_DATABASE_URL is not set");
  // Records of one database about the ledger of another would be worthless.
  const place = (u) => {
    try {
      const { hostname, port, pathname } = checkDatabaseUrl(u);
      return `${hostname}:${port || "5432"}${pathname}`;
    } catch (error) {
      return refuse("credentials", error?.code ?? "url");
    }
  };
  if (place(auditorUrl) !== place(verifierUrl))
    refuse("credentials", "the two URLs name different databases");

  const expected = readMigrations(serverMigrationsDir(__dirname));
  const ledger = createPool(auditorUrl, { max: 1, applicationName: "aquadive-auditor" });
  // One connection: more are refused by the role's limit.
  const records = createPool(verifierUrl, { max: 1, applicationName: "aquadive-verifier" });
  const endPools = () => Promise.allSettled([ledger.end(), records.end()]);
  const checked = async (check) => {
    try {
      return await check();
    } catch (error) {
      await endPools();
      if (error instanceof AdvisoryPrivilegeError || error instanceof DatabaseIsolationError) {
        refuse("role", error.detail);
      }
      refuse("database", failureDetail(error));
    }
  };
  await checked(async () => {
    await verifyAdvisoryPrivileges(ledger, "auditor");
    await verifyAdvisoryPrivileges(records, "verifier");
    for (const pool of [ledger, records]) await verifyDatabaseIsolation(pool);
  });
  const schema = await checked(async () => {
    const r = await records.query("SELECT version, sha256 FROM schema_migrations");
    return migrationState(expected, r.rows);
  });
  if (schema !== "current") {
    await endPools();
    refuse("migrations", schema);
  }
  const privileges = new PrivilegeMonitor(records, { role: "verifier", migrations: expected });
  const initial = await privileges.start();
  if (initial.status !== "pass") {
    privileges.stop();
    await endPools();
    if (initial.status === "drift") refuse("privileges", initial.drift.findings[0].reason);
    refuse("database", initial.detail);
  }

  const recorder = new PgVerificationRecorder(records);
  const service = new VerificationService(new LedgerVerifier(ledger), recorder);
  let ending = false;
  let found = false;
  let onRecord = false;
  /** `write`: what is under way is finished and recorded first. */
  const end = async (code, reason, write = true) => {
    if (ending) return;
    ending = true;
    if (reason) line(process.stderr, { level: "error", msg: reason });
    const exitCode = () => code || (found ? RECONCILIATION_STOP_EXIT_CODE : 0);
    const hardStop = setTimeout(() => process.exit(exitCode() || 4), 50_000);
    if (write) await service.close();
    privileges.stop();
    if (found && !onRecord) line(process.stderr, { level: "error", msg: "finding not on record" });
    // Not `write`: a query under way may not end; one that starts now is refused.
    await Promise.race([endPools(), new Promise((r) => setTimeout(r, write ? 5_000 : 500))]);
    clearTimeout(hardStop);
    process.exit(exitCode());
  };

  // Codes, currencies, counts and seqs only: no player, no amount.
  service.subscribe(({ type, findings, ...detail }) => {
    if (type === "discrepancy") found = true;
    if (type === "recorded") {
      onRecord = true;
      void end(RECONCILIATION_STOP_EXIT_CODE, "discrepancy on record");
    }
    out({
      verification: type,
      ...detail,
      ...(findings
        ? {
            findings: findings.map((f) => ({
              ...f,
              count: `${f.count}`,
              samples: f.samples.map(String),
            })),
          }
        : {}),
    });
  });
  privileges.subscribe((event) => {
    out({ privileges: event.type, ...(event.drift ? { findings: event.drift.findings } : {}) });
    if (event.type === "drift") {
      // Who can write here is no longer what it should be: nothing more is written after a `stop`.
      void end(PRIVILEGE_DRIFT_EXIT_CODE, "privilege drift", event.drift.response === "drain");
    } else if (event.type === "stale") void end(3, "no current privilege evidence", false);
  });

  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void end(0, null));
  if (args.stdinStop) {
    process.stdin.once("end", () => void end(0, null));
    process.stdin.resume();
  }
  out({ verifier: true, instance: recorder.instance, pid: process.pid });
  service.start();
}

main().catch((error) => {
  line(process.stderr, {
    level: "fatal",
    msg: "startup failed",
    error: error?.code ?? error?.name ?? "unknown",
  });
  process.exit(1);
});
