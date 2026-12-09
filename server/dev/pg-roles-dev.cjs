#!/usr/bin/env node
// AQUADIVE P8-7 (OD-18.9): bootstraps the least-privilege PostgreSQL roles and prepares one
// database for them. PLAY MONEY ONLY; LOOPBACK DEVELOPMENT ONLY. Administrator tool: the Authority
// never runs it and never holds the administrator URL.
//
//   1. creates or updates aquadive_migrator / aquadive_app / aquadive_reader / aquadive_identity /
//      aquadive_auditor (persistence/roles.ts) with the passwords given in the environment (never
//      argv, never printed). AQUADIVE_PG_ADMIN_URL must be a SUPERUSER (P8-9 D-6: no automatic
//      role membership; roles.ts refuses any other administrator before it changes anything);
//   2. creates the database if --create 1 and it does not exist;
//   3. makes aquadive_migrator its owner and the owner of its `public` schema; PUBLIC loses
//      CONNECT, TEMPORARY and CREATE; the five roles get CONNECT.
// Then apply the migrations as aquadive_migrator (dev/authority-pg-dev.cjs --migrate 1 with
// AQUADIVE_MIGRATION_DATABASE_URL); migrations 0003 and 0009 grant the table privileges.
// aquadive_identity and aquadive_auditor are NOT used by any runtime yet (P8-9 Stage A).
//
// Usage (from server/, after `npm run build`):
//   AQUADIVE_PG_ADMIN_URL=postgres://<admin>:…@127.0.0.1:55432/postgres \
//   AQUADIVE_MIGRATOR_DB_PASSWORD=… AQUADIVE_APP_DB_PASSWORD=… AQUADIVE_READER_DB_PASSWORD=… \
//   AQUADIVE_IDENTITY_DB_PASSWORD=… AQUADIVE_AUDITOR_DB_PASSWORD=… \
//   node dev/pg-roles-dev.cjs --database aquadive [--create 1] [--dist <build>]
// Keep the server's `log_statement` at `none` while running it (passwords travel in DDL).
"use strict";

const { join, resolve } = require("node:path");

function fail(msg) {
  process.stderr.write(`${JSON.stringify({ level: "fatal", msg })}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const a = { database: null, create: false, dist: join(__dirname, "..", "dist") };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined) fail(`missing value for ${flag}`);
    if (flag === "--database") {
      if (!/^[a-z][a-z0-9_]{0,62}$/.test(value)) fail("bad --database");
      a.database = value;
    } else if (flag === "--create") a.create = value === "1" ? true : fail("bad --create");
    else if (flag === "--dist") a.dist = resolve(value);
    else fail(`unknown argument ${flag}`);
  }
  if (a.database === null) fail("--database is required");
  return a;
}

async function main() {
  if (process.env.NODE_ENV === "production") fail("refused: NODE_ENV=production");
  const args = parseArgs(process.argv.slice(2));
  const adminUrl = process.env.AQUADIVE_PG_ADMIN_URL;
  if (!adminUrl) fail("AQUADIVE_PG_ADMIN_URL is not set");
  const passwords = {
    migrator: process.env.AQUADIVE_MIGRATOR_DB_PASSWORD,
    app: process.env.AQUADIVE_APP_DB_PASSWORD,
    reader: process.env.AQUADIVE_READER_DB_PASSWORD,
    identity: process.env.AQUADIVE_IDENTITY_DB_PASSWORD,
    auditor: process.env.AQUADIVE_AUDITOR_DB_PASSWORD,
  };
  const src = join(args.dist, "server", "src", "persistence");
  const { checkDatabaseUrl } = require(join(src, "db.js"));
  const { bootstrapRoles, prepareDatabase, prepareSchema, ROLES } = require(join(src, "roles.js"));
  const { Client } = require("pg");
  checkDatabaseUrl(adminUrl);

  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await bootstrapRoles(admin, passwords);
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [
      args.database,
    ]);
    if (exists.rowCount === 0) {
      if (!args.create) fail(`database ${args.database} does not exist (use --create 1)`);
      await admin.query(`CREATE DATABASE ${args.database}`);
    }
    await prepareDatabase(admin, args.database);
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
