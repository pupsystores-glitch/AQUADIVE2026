#!/usr/bin/env node
// AQUADIVE P8-7 (OD-18.9): bootstraps the least-privilege PostgreSQL roles and prepares one
// database for them. PLAY MONEY ONLY; LOOPBACK DEVELOPMENT ONLY. Administrator tool: the Authority
// never runs it and never holds the administrator URL.
//
//   1. creates or updates aquadive_migrator / aquadive_app / aquadive_app_b / aquadive_reader /
//      aquadive_identity / aquadive_auditor / aquadive_verifier / aquadive_recovery
//      (persistence/roles.ts) with the passwords given in the environment (never argv, never printed). AQUADIVE_PG_ADMIN_URL must be a SUPERUSER (P8-9 D-6: no automatic
//      role membership; roles.ts refuses any other administrator before it changes anything);
//   2. creates the database if --create 1 and it does not exist (closed to every connection until
//      PUBLIC has lost CONNECT);
//   3. makes aquadive_migrator its owner and the owner of its `public` schema; PUBLIC loses
//      CONNECT, TEMPORARY and CREATE; the eight roles get CONNECT.
// Then apply the migrations as aquadive_migrator (dev/authority-pg-dev.cjs --migrate 1 with
// AQUADIVE_MIGRATION_DATABASE_URL); migrations 0003, 0009, 0011 and 0013 grant the
// table privileges.
// aquadive_identity is the identity runtime's role; aquadive_auditor is the ledger reconciler's.
// aquadive_app and aquadive_app_b are the Authority's two login slots (P8-9 Holder-Binding): their
// passwords must differ (refused otherwise). aquadive_verifier writes the ledger verification's records
// (dev/ledger-verifier-dev.cjs) and aquadive_recovery the owner's clearances
// (dev/ledger-recovery-dev.cjs); each needs a password no other role has. Running this again with a new password rotates that
// role's credential; open sessions keep running until their process restarts.
//
// --isolate 1 is a SEPARATE action (P8-9 O-9, D-O9-3): it does none of the steps above and needs no
// role password. On a cluster DEDICATED to AQUADIVE it removes CONNECT on every database but
// --database (persistence/roles.ts `isolateCluster`), which both runtimes require at startup. Stop
// every runtime first. It refuses, changing nothing, if there is a database it does not expect
// (name each one with --also-isolate), another non-superuser login, or a session of the eight roles
// outside --database; it never ends a session. Before it commits it writes the previous privileges,
// with the exact statements that restore them, to --acl-record (a new file; never overwritten).
// Exit 3: isolated, but sessions opened meanwhile must be ended (or could not be checked).
//
// Usage (from server/, after `npm run build`):
//   AQUADIVE_PG_ADMIN_URL=postgres://<admin>:…@127.0.0.1:55432/postgres \
//   AQUADIVE_MIGRATOR_DB_PASSWORD=… AQUADIVE_APP_DB_PASSWORD=… AQUADIVE_APP_B_DB_PASSWORD=… \
//   AQUADIVE_READER_DB_PASSWORD=… AQUADIVE_IDENTITY_DB_PASSWORD=… AQUADIVE_AUDITOR_DB_PASSWORD=… \
//   AQUADIVE_VERIFIER_DB_PASSWORD=… AQUADIVE_RECOVERY_DB_PASSWORD=… \
//   node dev/pg-roles-dev.cjs --database aquadive [--create 1] [--dist <build>]
//   AQUADIVE_PG_ADMIN_URL=… node dev/pg-roles-dev.cjs --isolate 1 --database aquadive
//     --acl-record <new file> [--also-isolate <database>]… [--dist <build>]
// Keep the server's `log_statement` at `none` while running it (passwords travel in DDL).
"use strict";

const { closeSync, fsyncSync, openSync, writeSync } = require("node:fs");
const { join, resolve } = require("node:path");

function fail(msg) {
  process.stderr.write(`${JSON.stringify({ level: "fatal", msg })}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const a = {
    database: null,
    create: false,
    isolate: false,
    alsoIsolate: [],
    aclRecord: null,
    dist: join(__dirname, "..", "dist"),
  };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined) fail(`missing value for ${flag}`);
    if (flag === "--database" || flag === "--also-isolate") {
      if (!/^[a-z][a-z0-9_]{0,62}$/.test(value)) fail(`bad ${flag}`);
      if (flag === "--database") a.database = value;
      else a.alsoIsolate.push(value);
    } else if (flag === "--create") a.create = value === "1" ? true : fail("bad --create");
    else if (flag === "--isolate") a.isolate = value === "1" ? true : fail("bad --isolate");
    else if (flag === "--acl-record") a.aclRecord = resolve(value);
    else if (flag === "--dist") a.dist = resolve(value);
    else fail(`unknown argument ${flag}`);
  }
  if (a.database === null) fail("--database is required");
  if (a.isolate) {
    if (a.create) fail("--isolate 1 and --create 1 are separate actions");
    if (a.aclRecord === null) fail("--isolate 1 needs --acl-record <new file>");
  } else if (a.aclRecord !== null || a.alsoIsolate.length > 0) {
    fail("--acl-record and --also-isolate need --isolate 1");
  }
  return a;
}

/** --isolate 1 (see the file comment). */
async function isolate(args, adminUrl, { ClusterIsolationError, isolateCluster }, Client) {
  const admin = new Client({ connectionString: adminUrl });
  admin.on("error", () => undefined); // a lost connection fails the next query
  let result;
  try {
    await admin.connect();
    result = await isolateCluster(admin, {
      designated: args.database,
      alsoIsolate: args.alsoIsolate,
      onRecord(record) {
        const fd = openSync(args.aclRecord, "wx"); // never overwrites an earlier record
        try {
          writeSync(fd, `${JSON.stringify(record, null, 2)}\n`);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      },
    });
  } catch (error) {
    if (!(error instanceof ClusterIsolationError)) {
      // Rolled back, unless the connection was lost during the COMMIT itself: then it is unknown.
      process.stderr.write(
        `${JSON.stringify({ level: "fatal", msg: "isolation failed, check the privileges", error: error?.code ?? error?.name ?? "unknown" })}\n`,
      );
      process.exitCode = 1;
      return;
    }
    process.stderr.write(
      `${JSON.stringify({ level: "fatal", msg: "isolation refused, nothing changed", detail: error.code, counts: error.counts })}\n`,
    );
    process.exitCode = 2;
    return;
  } finally {
    await admin.end().catch(() => undefined);
  }
  const { lateSessions } = result;
  process.stdout.write(
    `${JSON.stringify({ ok: lateSessions === 0, isolated: true, database: args.database, lateSessions })}\n`,
  );
  if (lateSessions !== 0) process.exitCode = 3;
}

async function main() {
  if (process.env.NODE_ENV === "production") fail("refused: NODE_ENV=production");
  const args = parseArgs(process.argv.slice(2));
  const adminUrl = process.env.AQUADIVE_PG_ADMIN_URL;
  if (!adminUrl) fail("AQUADIVE_PG_ADMIN_URL is not set");
  const src = join(args.dist, "server", "src", "persistence");
  const { checkDatabaseUrl } = require(join(src, "db.js"));
  const roles = require(join(src, "roles.js"));
  const { Client } = require("pg");
  checkDatabaseUrl(adminUrl);
  if (args.isolate) return isolate(args, adminUrl, roles, Client);

  const { bootstrapRoles, createPreparedDatabase, prepareDatabase, prepareSchema, ROLES } = roles;
  const passwords = {
    migrator: process.env.AQUADIVE_MIGRATOR_DB_PASSWORD,
    app: process.env.AQUADIVE_APP_DB_PASSWORD,
    appB: process.env.AQUADIVE_APP_B_DB_PASSWORD,
    reader: process.env.AQUADIVE_READER_DB_PASSWORD,
    identity: process.env.AQUADIVE_IDENTITY_DB_PASSWORD,
    auditor: process.env.AQUADIVE_AUDITOR_DB_PASSWORD,
    verifier: process.env.AQUADIVE_VERIFIER_DB_PASSWORD,
    recovery: process.env.AQUADIVE_RECOVERY_DB_PASSWORD,
  };

  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await bootstrapRoles(admin, passwords);
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [
      args.database,
    ]);
    if (exists.rowCount === 0) {
      if (!args.create) fail(`database ${args.database} does not exist (use --create 1)`);
      await createPreparedDatabase(admin, args.database);
    } else {
      await prepareDatabase(admin, args.database);
    }
  } finally {
    await admin.end();
  }
  const u = new URL(adminUrl);
  u.pathname = `/${args.database}`;
  const inDb = new Client({ connectionString: u.toString() });
  await inDb.connect();
  try {
    await prepareSchema(inDb);
  } finally {
    await inDb.end();
  }
  process.stdout.write(
    `${JSON.stringify({ ok: true, database: args.database, roles: Object.values(ROLES) })}\n`,
  );
}

main().catch((error) => {
  process.stderr.write(
    `${JSON.stringify({ level: "fatal", msg: "role bootstrap failed", error: error?.code ?? error?.name ?? "unknown" })}\n`,
  );
  process.exit(1);
});
