#!/usr/bin/env node
// AQUADIVE development authority with PostgreSQL persistence and a fenced lease (P8-7, OD-18.8;
// hardening OD-18.9: clock-independent takeover, planned drain, least-privilege roles, readiness
// and metrics).
// PLAY MONEY ONLY; LOOPBACK DEVELOPMENT ONLY. A development harness like dev/spectate-dev.cjs (the
// server's startup, main.ts / app.ts, still never reaches the Authority or the database).
//
// Run two of these against the same database: exactly one is the authority, the other a standby.
// Give each its own slot (--slot a, --slot b): the database binds the lease to the holder's login
// (migration 0011), so the standby's login cannot write, grant, renew or release for the holder. Two
// processes of ONE slot share a login: only holder id and epoch tell them apart (persistence/lease.ts).
//
//   1. connect as the least-privilege login of this process's slot (AQUADIVE_DATABASE_URL =
//      aquadive_app, or aquadive_app_b with --slot b; loopback only; a superuser, owner or role with delete / truncate / DDL rights is REFUSED, exit 2);
//      optionally apply migrations first as aquadive_migrator (--migrate 1 with
//      AQUADIVE_MIGRATION_DATABASE_URL); roles: dev/pg-roles-dev.cjs. Also REFUSED, exit 2, before
//      anything listens or the lease is touched (P8-9 O-9, D-O9-4): any role but the slot's own, a
//      database whose advisory-lock functions are not hardened exactly (persistence/roles.ts
//      `verifyAdvisoryPrivileges`; --migrate 1 checks aquadive_migrator the same way before it
//      migrates), a cluster where the role can connect to a database that is not AQUADIVE's
//      (D-O9-3, `verifyDatabaseIsolation`, again for both roles; isolate it with
//      dev/pg-roles-dev.cjs --isolate 1), migrations that are not current, and login slots a and b that
//      are not configured alike (P8-9 HB-2, `verifyAuthoritySlots`), or a database that differs
//      from the exact privilege policy of all eight roles (P8-9 O-6, persistence/privilege-policy.ts).
//      A refusal prints a fixed stage and detail;
//   2. STANDBY: listen (GET /health/ready → 200 {"status":"standby"}), poll the lease every
//      --poll-ms until acquired (prints {"standby":true,…} once). A lease that was not released is
//      taken only after it was seen unchanged for a full TTL (persistence/lease.ts), and only while
//      the last passing privilege check is recent enough (O-6, persistence/privilege-monitor.ts);
//   3. a fresh privilege check, begun after the acquisition, BEFORE anything is written; if it does
//      not pass, the process ends and the lease expires. Then recovery: rounds of earlier epochs that
//      are not terminal → `interrupted`; missing reveals of ended rounds → `lost`; earlier chains
//      retired (persistence/round-store.ts; OD-11 stays open);
//   4. launch THE isolated Authority (src/authority/launcher.ts, unchanged), start its scheduler,
//      record its public chain commitment durably;
//   5. publish through the fenced source: each event batch is written in a fenced transaction
//      BEFORE the unchanged spectator broadcaster sends it, and every frame passes the
//      PUBLICATION GATE (persistence/publication-gate.ts, OD-18.10): it is queued and reaches its
//      socket only after a database ownership proof SENT AFTER it was queued has matched, within
//      the local deadlines;
//   6. lease lost (renewal refused, local deadline passed, clock discontinuity, database fence,
//      unconfirmed publication) → SELF-FENCE: the gate is revoked (queued frames dropped), every
//      spectator socket is DESTROYED at once (bytes still buffered in this process are
//      discarded, no close frame), the Authority is killed, exit 5. Never resumes;
//   7. planned stop (SIGINT / SIGTERM, stdin end with --stop-on-stdin-end 1, or the debug command
//      `drain`) → DRAIN (persistence/drain.ts, docs/09 §21.5; OD-18.10): readiness `draining`,
//      the Authority's protected `drain` (IPC v4) stops admission — the open round completes, no
//      round opens after it, its reveal is stored — then, once the halt is durable, publishing
//      stops (gate closed), spectators are closed (1001), the Authority shuts down and the lease is
//      RELEASED (the standby takes over at once). Bounded by --drain-max-ms: past it the drain
//      fails closed (immediate stop, exit 6). Repeated drain requests are idempotent; the debug
//      command `stop` is the explicit immediate stop (no release: the lease expires; exit 7).
//
//   8. privilege drift (O-6), checked every 10 s: drift ends the process with exit 8. The FIRST
//      finding that puts ownership, fencing or persistence in doubt ends it at once (as 6, without
//      release), a drain in progress included; it is not read a second time. Any other finding is read
//      once more and, if confirmed, goes through the planned drain of 7. No check has passed for 30 s →
//      drain, exit 3. Every planned hand-over (7) ends with a fresh check right before the release:
//      if it finds such drift (exit 8) or cannot be completed (exit 3 instead of 0), the lease is not
//      released and expires. Between checks drift is not seen. Nothing is repaired; do not restart
//      after exit 8 before the database is corrected.
//
//   9. ledger verification (P8-9 Economy, Checkpoint 2, Correction B-1; D-6: ALWAYS, there is no
//      switch to run without it): this process verifies NOTHING itself. It reads the records of the
//      independent verifier (dev/ledger-verifier-dev.cjs, a program of its own that you start
//      separately) with its own login, every second (persistence/verification-admission.ts), and cannot write them. After the
//      acquisition it waits, as the lease holder, until that verifier has verified the whole ledger
//      in the NEW epoch: without a verifier it waits for ever and opens no round. Once a new round is
//      no longer allowed, the planned drain of 7 follows: the open round completes, none opens after
//      it, the lease is released, exit 9. Not a betting integration (P8-10). A discrepancy is cleared
//      with dev/ledger-recovery-dev.cjs;
//
//  10. every opening (P8-9 D-6, migration 0014, persistence/fenced-source.ts) needs, at that moment, a
//      current privilege check (8; none while a check is being repeated) and the signal of 9, asked
//      synchronously before it is stored and before it is shown; and the database's own yes. Otherwise
//      the round is not opened: the round before it has ended durably, the refused one becomes
//      `interrupted` and is never shown, no other one opens, and the planned drain of 7 follows
//      (exit 3 for the privilege check, 9 for the verification or the database).
//
// Credentials (B-1): with a credential of the auditor, the verifier, the recovery role, the
// administrator or another role in its environment it refuses to start (exit 2). The migrator's is
// accepted only with --migrate 1, and dropped once the migrations are applied.
//
//   http://127.0.0.1:<port>/dev/spectate        spectator HUD (as spectate-dev.cjs)
//   ws://127.0.0.1:<port>/dev/spectate/ws       send-only public frames
//   http://127.0.0.1:<port>/dev/rounds          durable public round history with reveals (JSON)
//   http://127.0.0.1:<port>/dev/lease           lease state, readiness detail, persistence stats
//   http://127.0.0.1:<port>/dev/metrics         Prometheus text metrics (no secret, no holder id)
//   http://127.0.0.1:<port>/health/ready        ready | standby (200), not-ready | draining (503)
//
// Usage (from server/, after `npm run build`):
//   AQUADIVE_DATABASE_URL=postgres://aquadive_app:…@127.0.0.1:55432/aquadive node dev/authority-pg-dev.cjs
//     [--slot a|b] [--port 8796] [--chain random|vectors-A|vectors-B] [--dist <build>] [--migrate 1]
//     [--ttl-ms 5000 --renew-ms 1000 --fence-ms 3000 --poll-ms 1000] [--stop-on-stdin-end 1]
//     [--drain-max-ms 45000 --drain-halt-ms 5000]
//     [--debug-commands 1] [--allow-origin http://127.0.0.1:<vite port>]…
//
// --debug-commands 1 (tests): stdin lines `pause <ms>` block this process's event loop for <ms>
// (Atomics.wait: a stand-in for a GC stall), to show that a paused authority never publishes after
// waking up; `drain` starts the planned drain (Windows cannot deliver SIGINT to a child); `stop`
// stops at once. Stdin end then still stops the harness. (A real SIGSTOP / NtSuspendProcess is
// exercised from outside by the OD-18.10 suspend evidence scripts.)
// The database URL is read from the environment only (never argv: no password in process lists).
"use strict";

const { join, resolve } = require("node:path");

const HOST = "127.0.0.1";
/** Set once the harness ends itself: its exit code then stands. */
let ending = false;

function fail(msg) {
  process.stderr.write(`${JSON.stringify({ level: "fatal", msg })}\n`);
  process.exit(2);
}
/** A refused startup check: a fixed stage and a value-free detail, exit 2. */
function refuse(stage, detail) {
  process.stderr.write(
    `${JSON.stringify({ level: "fatal", msg: "startup refused", stage, detail })}\n`,
  );
  process.exit(2);
}
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

function parseArgs(argv) {
  const a = {
    slot: "a",
    port: 8796,
    chain: "random",
    dist: join(__dirname, "..", "dist"),
    migrate: false,
    ttlMs: 5000,
    renewMs: 1000,
    fenceMs: 3000,
    pollMs: 1000,
    drainMaxMs: 45000,
    drainHaltMs: 5000,
    stdinStop: false,
    debug: false,
    extraOrigins: [],
  };
  const int = (v, min, max, f) => {
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n < min || n > max) fail(`bad ${f}`);
    return n;
  };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined) fail(`missing value for ${flag}`);
    if (flag === "--port") a.port = int(value, 0, 65535, flag);
    else if (flag === "--slot") a.slot = ["a", "b"].includes(value) ? value : fail("bad --slot");
    else if (flag === "--chain") {
      if (!["random", "vectors-A", "vectors-B"].includes(value)) fail("bad --chain");
      a.chain = value;
    } else if (flag === "--dist") a.dist = resolve(value);
    else if (flag === "--migrate") a.migrate = value === "1" ? true : fail("bad --migrate");
    else if (flag === "--ttl-ms") a.ttlMs = int(value, 300, 60000, flag);
    else if (flag === "--renew-ms") a.renewMs = int(value, 50, 60000, flag);
    else if (flag === "--fence-ms") a.fenceMs = int(value, 100, 60000, flag);
    else if (flag === "--poll-ms") a.pollMs = int(value, 50, 60000, flag);
    else if (flag === "--drain-max-ms") a.drainMaxMs = int(value, 100, 600000, flag);
    else if (flag === "--drain-halt-ms") a.drainHaltMs = int(value, 100, 600000, flag);
    else if (flag === "--stop-on-stdin-end") a.stdinStop = value === "1" ? true : fail("bad flag");
    else if (flag === "--debug-commands") a.debug = value === "1" ? true : fail("bad flag");
    else if (flag === "--allow-origin") {
      if (!/^http:\/\/(127\.0\.0\.1|localhost):([1-9][0-9]{0,4})$/.test(value)) {
        fail("bad --allow-origin (loopback http origin with port only)");
      }
      a.extraOrigins.push(value);
    } else fail(`unknown argument ${flag}`);
  }
  if (!(a.renewMs < a.fenceMs && a.fenceMs < a.ttlMs))
    fail("need --renew-ms < --fence-ms < --ttl-ms");
  return a;
}

async function main() {
  if (process.env.NODE_ENV === "production") fail("refused: NODE_ENV=production");
  const args = parseArgs(process.argv.slice(2));
  const url = process.env.AQUADIVE_DATABASE_URL;
  if (!url) fail("AQUADIVE_DATABASE_URL is not set");
  const src = join(args.dist, "server", "src");
  const p = (m) => require(join(src, ...m.split("/")));
  const { parseConfig } = p("config.js");
  const { buildApp } = p("app.js");
  const { AuthorityRelay } = p("authority/launcher.js");
  const { SpectateBroadcaster } = p("gateway/spectate/broadcaster.js");
  const { registerSpectateRoutes } = p("gateway/spectate/route.js");
  const { failureDetail, migrationState } = p("identity-runtime.js");
  const { createPool, sqlState } = p("persistence/db.js");
  const { migrate, readMigrations } = p("persistence/migrate.js");
  const { LeaseKeeper, newHolderId } = p("persistence/lease.js");
  const { RoundStore } = p("persistence/round-store.js");
  const { FencedRoundSource } = p("persistence/fenced-source.js");
  const { PublicationGate } = p("persistence/publication-gate.js");
  const { latestRounds } = p("persistence/history.js");
  const {
    AdvisoryPrivilegeError,
    assertLeastPrivilege,
    AUTHORITY_SLOTS,
    AuthoritySlotError,
    DatabaseIsolationError,
    forbiddenCredentials,
    verifyAdvisoryPrivileges,
    verifyAuthoritySlots,
    verifyDatabaseIsolation,
  } = p("persistence/roles.js");
  const { authorityAction, PRIVILEGE_DRIFT_EXIT_CODE, PrivilegeMonitor } = p(
    "persistence/privilege-monitor.js",
  );
  const { RECONCILIATION_STOP_EXIT_CODE, readAdmissionRecords } = p(
    "persistence/verification-records.js",
  );
  const { VerificationAdmission } = p("persistence/verification-admission.js");
  const { PersistenceReadiness } = p("persistence/readiness.js");
  const { renderMetrics } = p("persistence/metrics.js");
  const { DrainController } = p("persistence/drain.js");
  // Names only, never a value.
  const foreign = forbiddenCredentials(
    process.env,
    args.migrate ? "authority-migrating" : "authority",
  );
  if (foreign.length > 0) refuse("credentials", foreign.join(" "));

  const migrations = join(__dirname, "..", "migrations");
  const expected = readMigrations(migrations);
  // Runs a startup check. If it fails: ends `pools`, then refuses the start (never returns).
  const checked = async (pools, check) => {
    try {
      return await check();
    } catch (error) {
      await Promise.allSettled(pools.map((pool) => pool.end()));
      if (
        error instanceof AdvisoryPrivilegeError ||
        error instanceof DatabaseIsolationError ||
        error instanceof AuthoritySlotError
      ) {
        refuse("role", error.detail);
      }
      if (error?.code === "privileged-role") refuse("role", "privileged-role");
      refuse("database", failureDetail(error));
    }
  };
  if (args.migrate) {
    const migUrl = process.env.AQUADIVE_MIGRATION_DATABASE_URL;
    if (!migUrl) fail("--migrate 1 needs AQUADIVE_MIGRATION_DATABASE_URL (aquadive_migrator)");
    const mp = createPool(migUrl, { max: 1, applicationName: "aquadive-migrate" });
    // The same pool (one connection) then runs the migrations.
    await checked([mp], async () => {
      await verifyAdvisoryPrivileges(mp, "migrator");
      await verifyDatabaseIsolation(mp);
    });
    try {
      await migrate(mp, migrations);
    } finally {
      await mp.end().catch(() => undefined);
      delete process.env.AQUADIVE_MIGRATION_DATABASE_URL;
    }
  }

  const holder = newHolderId();
  const leasePool = createPool(url, { max: 2, applicationName: "aquadive-lease" });
  const dataPool = createPool(url, { max: 4, applicationName: "aquadive-data" });
  const pools = [leasePool, dataPool];
  const slotRole = AUTHORITY_SLOTS[args.slot];
  await checked(pools, async () => {
    await assertLeastPrivilege(dataPool);
    for (const pool of pools) await verifyAdvisoryPrivileges(pool, slotRole);
    for (const pool of pools) await verifyDatabaseIsolation(pool);
  });
  const schema = await checked(pools, async () => {
    try {
      const r = await dataPool.query("SELECT version, sha256 FROM schema_migrations");
      return migrationState(expected, r.rows);
    } catch (error) {
      if (sqlState(error) === "42P01") return "missing"; // never migrated
      throw error;
    }
  });
  if (schema !== "current") {
    await Promise.allSettled(pools.map((pool) => pool.end()));
    refuse("migrations", schema);
  }
  // Only a current schema has the second slot's grants (migration 0011).
  await checked(pools, () => verifyAuthoritySlots(dataPool));
  // O-6: the whole policy, on the data pool (the lease pool stays free for renewals).
  const monitor = new PrivilegeMonitor(dataPool, { role: slotRole, migrations: expected });
  const initial = await monitor.start();
  if (initial.status !== "pass") {
    monitor.stop();
    await Promise.allSettled(pools.map((pool) => pool.end()));
    if (initial.status === "drift") refuse("privileges", initial.drift.findings[0].reason);
    refuse("database", initial.detail);
  }

  let relay = null;
  let app = null;
  let readiness = null;
  let broadcaster = null;
  let spectate = null;
  let source = null;
  let gate = null;
  let drain = null;
  let chain = null;
  let draining = false;
  let roundsStopped = false; // the ledger verification allows no new round
  let staleDrain = false; // the drain began because no privilege check passed any more
  // OD-18.10: destroys every spectator socket at once (no close frame; bytes still buffered in
  // this process are discarded, never sent).
  const terminateSockets = () => {
    for (const c of app?.websocketServer?.clients ?? []) {
      try {
        c.terminate();
      } catch {
        // gone
      }
    }
  };
  // `release` null: not a planned hand-over (loss, failure, immediate stop) — the gate is revoked
  // and the lease is left to expire. An object: planned — publishing ends cleanly, then the lease
  // is released with that detail.
  const end = async (code, reason, release = null) => {
    if (ending) return;
    ending = true;
    if (code === 0 && staleDrain) code = 3;
    if (code === 0 && roundsStopped) code = RECONCILIATION_STOP_EXIT_CODE;
    // Confirmed drift is final, whatever ends the process and whenever it is found.
    const exitCode = () => (monitor.stats().state === "drift" ? PRIVILEGE_DRIFT_EXIT_CODE : code);
    const say = (msg) =>
      process.stderr.write(
        `${JSON.stringify({ level: exitCode() === 0 ? "info" : "error", msg })}\n`,
      );
    // While the lease is still to be handed over the checks go on (the subscriber below).
    const handover = release !== null && lease.state === "held";
    if (!handover) monitor.stop();
    admission.stop();
    if (reason) say(reason);
    // Synchronous part first: nothing more is broadcast from here on.
    readiness?.markDraining();
    broadcaster?.stop();
    if (release === null) {
      gate?.revoke("caller");
      terminateSockets();
      // Killed now, not after the gateway has closed: it admits no further round meanwhile.
      void relay?.terminate().catch(() => undefined);
    }
    const hardStop = setTimeout(() => process.exit(exitCode() || 4), 10_000);
    if (release !== null) {
      await gate?.close();
      spectate?.closeAll();
    }
    probe.stop();
    try {
      if (app) await app.close();
    } catch {
      // closing anyway
    }
    try {
      if (relay && release !== null && relay.state === "ready") await relay.shutdown();
      else if (relay) await relay.terminate();
    } catch {
      await relay?.terminate().catch(() => undefined);
    }
    // Planned stop: hand over at once (§21.5), after publishing has stopped. After a loss or an
    // immediate stop there is nothing to release (the lease expires).
    // O-6: only on a check begun now, after the durable halt: drift may have appeared since the last
    // periodic one. A `stop` finding also ends the lease locally, which `release` respects.
    if (handover) {
      if (await monitor.verifyHandover()) {
        await lease.release({ planned: true, ...release }).catch(() => undefined);
      } else {
        code ||= 3;
        say("privilege check before the release did not pass: lease not released");
      }
      monitor.stop();
    }
    lease.close();
    await Promise.all([leasePool.end(), dataPool.end()]).catch(() => undefined);
    clearTimeout(hardStop);
    process.exit(exitCode());
  };

  const lease = new LeaseKeeper(leasePool, dataPool, {
    holder,
    ttlMs: args.ttlMs,
    renewEveryMs: args.renewMs,
    fenceAfterMs: args.fenceMs,
    mayAcquire: () => monitor.fresh(),
    onLost: (why) => {
      gate?.revoke("lease-lost"); // queued frames dropped, sockets destroyed
      void end(5, `self-fenced: ${why}`);
    },
  });
  const probe = new PersistenceReadiness(dataPool, lease, expected, { privileges: monitor });

  // Ledger verification: only what the independent verifier has on record, read as this slot.
  const admission = new VerificationAdmission((of) => readAdmissionRecords(dataPool, of), lease);

  // D-6: why no round may open now, or null. Both answers are synchronous and send no query.
  const mayOpen = () => {
    if (ending) return "ending";
    if (!monitor.fresh()) return "privilege-evidence";
    return admission.mayOpenRound() ? null : "ledger-verification";
  };
  const onRefused = (refusal) => {
    if (!draining) {
      if (refusal.reason === "privilege-evidence") staleDrain = true;
      else roundsStopped = true;
    }
    void planned();
    out({ openingRefused: refusal, holder });
  };
  // An opening that was stored but never sent was withdrawn on purpose: the drain counts it as an
  // interrupted round, but nothing else may have gone wrong.
  const onlyWithdrawn = (report) =>
    source?.refusal?.stored === true &&
    report.outcome === "failed" &&
    report.haltReason !== null &&
    report.revealsLost === 0 &&
    report.revealsPending === 0 &&
    report.interrupted.length === 1 &&
    report.interrupted[0].chainRound === source.refusal.chainRound;

  // Planned stop: drain when this process is the publishing authority, else stop at once.
  // Idempotent: a repeated request during a drain changes nothing (OD-18.10).
  const planned = async () => {
    if (ending) return;
    if (draining) return void out({ drainRepeated: true, holder });
    if (!broadcaster || broadcaster.state !== "running" || !relay || !chain)
      return end(0, null, {});
    if (lease.state !== "held") return end(0, null, {});
    draining = true;
    readiness.markDraining(); // no new spectator; existing ones keep receiving
    const bound = setTimeout(() => process.exit(4), args.drainMaxMs + args.drainHaltMs + 15_000);
    bound.unref();
    drain = new DrainController({
      pool: dataPool,
      lease,
      chainId: chain.chainId,
      authority: relay,
      maxWaitMs: args.drainMaxMs,
      haltWaitMs: args.drainHaltMs,
    });
    out({ draining: true, holder });
    let report;
    try {
      report = await drain.run();
    } catch {
      return end(lease.state === "held" ? 3 : 5, "drain failed");
    }
    out({ drained: report, holder });
    if (report.outcome === "lost" || lease.state !== "held") {
      return end(5, "self-fenced during drain");
    }
    // Release only for a durable halt: then nothing of this chain is open in the database.
    if (!report.haltDurable) return end(6, "drain failed closed: halt not durable");
    return end(report.outcome === "completed" || onlyWithdrawn(report) ? 0 : 6, null, {
      drain: report.outcome,
      lastOpened: report.lastOpened,
    });
  };

  // O-6: fixed words and role categories only (privilege-monitor.ts).
  // Acts first, synchronously, and reports afterwards.
  monitor.subscribe((event) => {
    const { type, drift, ...detail } = event;
    const action = authorityAction(event, {
      held: lease.state === "held",
      publishing: broadcaster?.state === "running",
    });
    if (ending) {
      // A planned end that still holds the lease: nothing is written or released any more.
      if (drift?.response === "stop") lease.revoke("privilege-drift");
    } else if (action === "drain") {
      if (type === "stale" && !draining) staleDrain = true;
      void planned();
    } else if (action === "stop") {
      if (type === "drift") lease.revoke("privilege-drift"); // ends it at once through onLost
      void end(3, type === "drift" ? "privilege drift" : "no current privilege evidence");
    }
    out({
      privileges: type,
      ...detail,
      ...(drift ? { response: drift.response, findings: drift.findings } : {}),
    });
  });

  // Fixed words and SQLSTATEs only (verification-admission.ts). Acts first, then reports.
  admission.subscribe(({ type, ...detail }) => {
    if (type === "stop" && detail.reason !== "stopped" && broadcaster?.state === "running") {
      if (!draining) roundsStopped = true;
      void planned();
    }
    out({ reconciliation: type, ...detail });
  });

  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void planned());
  if (args.stdinStop) {
    process.stdin.once("end", () => void planned());
    process.stdin.resume();
  }
  if (args.debug) {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        const m = /^pause ([0-9]{1,6})$/.exec(line);
        if (m) {
          const ms = Number(m[1]);
          out({ pausing: ms, holder });
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); // the whole loop stops
          out({ resumed: ms, holder });
        } else if (line === "drain") {
          void planned();
        } else if (line === "stop") {
          void end(7, "stop requested: immediate stop, no drain");
        }
      }
    });
    process.stdin.resume();
  }

  // Gateway first, so the standby reports its readiness (docs/09 §23.4).
  const parsed = parseConfig({
    AQUADIVE_SERVER_HOST: HOST,
    AQUADIVE_SERVER_PORT: String(args.port),
    AQUADIVE_LOG_LEVEL: "warn",
  });
  if (!parsed.ok) fail("invalid configuration");
  ({ app, readiness } = await buildApp(parsed.config));
  readiness.setGate(() => probe.gate());
  // The route sees the broadcaster (created once this process is the authority) through a view
  // whose listeners pass the publish gate; the route subscribes only while it is running.
  const view = {
    get state() {
      return broadcaster ? broadcaster.state : "idle";
    },
    subscribe: (listener) => broadcaster.subscribe(gate.wrap(listener)),
    stop: () => broadcaster?.stop(),
  };
  let origins = [];
  spectate = await registerSpectateRoutes(app, {
    broadcaster: view,
    host: HOST,
    origins: () => origins,
    readiness,
    maxConnections: 64,
    maxConnectionsPerIp: 32,
  });
  app.get("/dev/rounds", async () => ({ rounds: await latestRounds(dataPool, 50) }));
  app.get("/dev/lease", async () => ({
    holder,
    state: lease.state,
    epoch: lease.epoch === null ? null : lease.epoch.toString(),
    readiness: probe.detail(),
    lease: lease.stats(),
    privileges: monitor.stats(),
    reconciliation: admission.stats(),
    stats: source ? source.stats : null,
    openingRefused: source ? source.refusal : null,
    gate: gate ? gate.stats() : null,
    drain: drain ? (drain.report ?? drain.state) : null,
  }));
  app.get("/dev/metrics", async (_request, reply) =>
    reply.type("text/plain; version=0.0.4; charset=utf-8").send(
      renderMetrics({
        lease: lease.stats(),
        readiness: probe.detail(),
        ...(source ? { source: source.stats } : {}),
        drain: drain ? drain.state : "idle",
        privileges: monitor.stats(),
      }),
    ),
  );
  await app.listen({ host: HOST, port: parsed.config.port });
  const port = app.server.address().port;
  origins = [`http://${HOST}:${port}`, `http://localhost:${port}`, ...args.extraOrigins];
  await probe.start();

  // 2. Standby until this process holds the lease.
  out({ standby: true, holder, pid: process.pid, port });
  const epoch = await lease.acquire({ pollMs: args.pollMs });
  if (ending) return void lease.close(); // no renewal: it expires
  // 3. O-6: a check begun after the acquisition, before the first protected write. Renewals go on
  // meanwhile (their own pool). Not passed: nothing is written, the lease expires.
  const verified = await monitor.verifyNow();
  if (ending) return;
  if (verified.status !== "pass" || !monitor.fresh()) {
    return end(3, "privilege check after acquisition did not pass");
  }
  // Recovery before anything new is opened.
  const store = new RoundStore(lease);
  const recovery = await store.recover();
  if (ending) return;
  // The ledger is verified, in this epoch and by the independent verifier, before any round can open.
  admission.start();
  const allowed = await admission.settled();
  if (ending) return;
  if (!allowed) {
    const { reason } = admission.stats();
    return end(RECONCILIATION_STOP_EXIT_CODE, `no new round: ${reason}`, {});
  }

  // 4. The Authority and its durable chain commitment.
  const launched = await AuthorityRelay.launch();
  if (ending) return void launched.terminate().catch(() => undefined);
  relay = launched;
  relay
    .exited()
    .then(() => void end(3, "authority exited"))
    .catch(() => undefined);
  // Asked synchronously right before the scheduler, which opens the rounds, is started.
  if (!admission.mayOpenRound()) {
    const { reason } = admission.stats();
    return end(RECONCILIATION_STOP_EXIT_CODE, `no new round: ${reason}`, {});
  }
  const vectors = args.chain !== "random";
  const started = await relay.start({
    mode: process.env.NODE_ENV === "test" ? "test" : "development",
    chain: vectors ? "public-test-vectors" : "random",
    clock: "monotonic",
    chainLength: null,
    vectorSalt: vectors ? args.chain.slice(-1) : null,
    eventCapacity: null,
  });
  chain = started.chain;
  await store.registerChain(chain);

  // 5. Fenced publishing.
  source = new FencedRoundSource(relay, store, lease, chain.chainId, { mayOpen, onRefused });
  gate = new PublicationGate(lease, source.publication(), { onRevoked: () => terminateSockets() });
  broadcaster = new SpectateBroadcaster(source, {
    onFailure: (why) => void end(lease.state === "held" ? 3 : 5, `broadcast stopped: ${why}`),
  });
  broadcaster.subscribe(gate.witness); // every opening is decided, also while nobody watches
  if (!lease.canPublish()) return end(5, `self-fenced: ${lease.lostReason}`);
  broadcaster.start();
  if (!admission.mayOpenRound()) {
    roundsStopped = true; // changed since the scheduler was started
    return void planned();
  }
  out({
    ready: true,
    role: "authority",
    holder,
    epoch: epoch.toString(),
    port,
    url: `http://${HOST}:${port}/dev/spectate`,
    pid: process.pid,
    authorityPid: relay.pid,
    chain: args.chain,
    chainId: chain.chainId,
    recovery: {
      interrupted: recovery.interrupted.length,
      revealsLost: recovery.revealsLost.length,
      chainsRetired: recovery.chainsRetired.length,
    },
  });
}

main().catch((error) => {
  if (ending) return; // e.g. a query of an ended pool: `end` finishes with its own code
  process.stderr.write(
    `${JSON.stringify({ level: "fatal", msg: "startup failed", error: error?.code ?? error?.name ?? "unknown" })}\n`,
  );
  process.exit(1);
});
