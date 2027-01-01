// P8-9 (README §45): two OLDER builds of this server, as they were committed, against a database of
// migration 0014, and the only way back: the backup from before the migration, restored into another
// database. There are no down-migrations. PLAY MONEY ONLY; loopback only.
//
// The builds are made from `git archive` of the two commits in temporary directories, each with its own
// build steps; the working tree is only read. Without git or this history the file fails.
//
// The builds themselves are checked without PostgreSQL. The rest needs the variables of
// helpers/pg-backup.ts (skipped, not passed, without them).
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AQC } from "../../src/ledger/economy";
import { sqlState } from "../../src/persistence/db";
import { migrate, readMigrations } from "../../src/persistence/migrate";
import { buildServer, SERVER } from "../helpers/engine-build";
import { freshDatabase, MIGRATIONS, sleep, type TestDatabase } from "../helpers/pg";
import { addPlayers } from "../helpers/pg-ledger";
import {
  authorityOn,
  backupDirectory,
  contentsOf,
  definitionsOf,
  describeBackup,
  dump,
  restore,
  summaryOf,
  verifyLedger,
} from "../helpers/pg-backup";
import { waitFor } from "../helpers/server";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Line = any;
type Env = Record<string, string>;
const REPO = join(SERVER, "..");
const NEWEST = "0014_p8_9_round_admission";
const OK = expect.objectContaining({ status: "ok" }) as unknown;

/** The commits, and what each build has. */
const OLD = {
  "0013": {
    commit: "3ebb257b991e60677c043e8dbf6bb869b17c77a2",
    last: "0013_p8_9_verification_records",
    tools: ["authority-pg-dev", "ledger-recovery-dev", "ledger-verifier-dev"],
  },
  "0010": {
    commit: "b26ebfe0bef224aa6478b2ae66506934b756e24e",
    last: "0010_p8_9_identity_revoke",
    tools: ["authority-pg-dev"], // from before the verifier, the recovery tool and the two slots
  },
} as const;
type Old = keyof typeof OLD;

const tmp = mkdtempSync(join(tmpdir(), "aqd-compat-"));
const procs: ChildProcess[] = [];
const links: string[] = [];

function step(what: string, file: string, args: string[], cwd: string): string {
  const r = spawnSync(file, args, {
    ...{ cwd, encoding: "utf8", timeout: 180_000, maxBuffer: 1 << 26, windowsHide: true },
  });
  if (r.status !== 0) throw new Error(`${what}: ${r.error?.message ?? ""}${r.stdout}${r.stderr}`);
  return r.stdout;
}
const git = (...args: string[]) => step("git", "git", ["--no-optional-locks", ...args], REPO);

/** Builds a commit as `npm run build` did then; the path of its server directory. */
function buildCommit(old: Old): string {
  const { commit } = OLD[old];
  const root = join(tmp, old);
  mkdirSync(root);
  const paths = ["server", "src", "package.json", "tsconfig.json"];
  git("archive", "--format=tar", "-o", join(root, "commit.tar"), commit, ...paths);
  step("tar", "tar", ["-xf", "commit.tar"], root); // relative: GNU tar takes C: for a host
  const server = join(root, "server");
  // The same dependencies: package-lock.json has not changed since (checked below).
  const modules = join(server, "node_modules");
  symlinkSync(join(SERVER, "node_modules"), modules, "junction");
  links.push(modules);
  const node = (...args: string[]) => step(args[0]!, process.execPath, args, server);
  node(join("node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json");
  node(join("scripts", "build-engine.mjs"));
  node(join("scripts", "engine-integrity.mjs"), "verify"); // against ITS trusted manifest
  return server;
}

const built = {} as Record<Old | "current", string>;
beforeAll(() => {
  built["0013"] = buildCommit("0013");
  built["0010"] = buildCommit("0010");
  // Laid out like the package: the identity runtime looks for its migrations beside its build.
  const now = join(tmp, "current");
  mkdirSync(now);
  built.current = buildServer(now);
  copyFileSync(join(SERVER, "package.json"), join(now, "package.json"));
  cpSync(MIGRATIONS, join(now, "migrations"), { recursive: true });
}, 600_000);
afterAll(async () => {
  const running = procs.filter((p) => p.exitCode === null && p.signalCode === null);
  for (const p of running) p.kill();
  if (running.length > 0) await sleep(500);
  for (const link of links) unlinkSync(link); // the link alone, before anything is removed
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  expect(existsSync(join(SERVER, "node_modules", "typescript", "package.json"))).toBe(true);
}, 60_000);

describe("the older builds (no PostgreSQL)", () => {
  it.each(Object.keys(OLD) as Old[])(
    "%s: the committed one, with its migrations and tools",
    (old) => {
      const { commit, last, tools } = OLD[old];
      expect(git("rev-parse", `${commit}^{commit}`).trim()).toBe(commit);
      git("merge-base", "--is-ancestor", commit, "HEAD");
      const lock = "server/package-lock.json";
      expect(git("rev-parse", `${commit}:${lock}`)).toBe(git("rev-parse", `HEAD:${lock}`));
      // Every migration it knows is, byte for byte, one of today's.
      const own = readMigrations(join(built[old], "migrations"));
      const today = readMigrations(MIGRATIONS);
      expect(own.at(-1)!.version).toBe(last);
      expect(own).toEqual(today.slice(0, own.length));
      expect(today.at(-1)!.version).toBe(NEWEST);
      const dev = readdirSync(join(built[old], "dev"));
      expect(dev.filter((f) => /^(authority|ledger)/.test(f))).toEqual(
        tools.map((t) => `${t}.cjs`),
      );
      expect(existsSync(join(built[old], "dist", "server", "src", "main.js"))).toBe(true);
    },
  );
});

type Program = "authority" | "verifier" | "recovery" | "identity";
const TOOLS = {
  authority: "authority-pg-dev.cjs",
  verifier: "ledger-verifier-dev.cjs",
  recovery: "ledger-recovery-dev.cjs",
} as const;

/** A program of a build with the credentials of `db` that it takes, and nothing else. */
function start(build: Old | "current", program: Program, db: TestDatabase, args: string[] = []) {
  const server = build === "current" ? SERVER : built[build];
  const dist = build === "current" ? built.current : join(server, "dist");
  const slot = args.includes("b") ? "appB" : "app";
  const own: Record<Program, Env> = {
    authority: {
      AQUADIVE_DATABASE_URL: db.roleUrl(slot),
      ...(args.includes("--migrate")
        ? { AQUADIVE_MIGRATION_DATABASE_URL: db.roleUrl("migrator") }
        : {}),
    },
    verifier: {
      AQUADIVE_AUDITOR_DATABASE_URL: db.roleUrl("auditor"),
      AQUADIVE_VERIFIER_DATABASE_URL: db.roleUrl("verifier"),
    },
    recovery: { AQUADIVE_RECOVERY_DATABASE_URL: db.roleUrl("recovery") },
    identity: {
      AQUADIVE_IDENTITY_ENABLED: "true",
      AQUADIVE_IDENTITY_DATABASE_URL: db.roleUrl("identity"),
      AQUADIVE_SERVER_HOST: "127.0.0.1",
      AQUADIVE_SERVER_PORT: "0",
    },
  };
  const fixed: Record<Program, string[]> = {
    authority: [
      ...["--port", "0", "--debug-commands", "1"],
      ...["--ttl-ms", "3000", "--renew-ms", "500", "--fence-ms", "2000", "--poll-ms", "200"],
    ],
    verifier: ["--stop-on-stdin-end", "1"],
    recovery: ["--list", "1"],
    identity: [],
  };
  const command =
    program === "identity"
      ? [join(dist, "server", "src", "main.js")]
      : [join(server, "dev", TOOLS[program]), "--dist", dist];
  const proc = spawn(process.execPath, [...command, ...fixed[program], ...args], {
    cwd: server,
    env: {
      PATH: process.env.PATH ?? "",
      SystemRoot: process.env.SystemRoot ?? "",
      NODE_ENV: program === "identity" ? "development" : "test",
      NODE_PATH: join(SERVER, "node_modules"),
      ...own[program],
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  procs.push(proc);
  const lines: Line[] = [];
  let [err, buf] = ["", ""];
  proc.stderr.on("data", (d) => (err += d));
  proc.stdout.on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
      lines.push(JSON.parse(buf.slice(0, i)));
    }
  });
  const exited = new Promise<number | null>((r) => proc.once("close", (c) => r(c)));
  return {
    proc,
    lines,
    exited,
    async next(pred: (l: Line) => boolean, ms = 60_000): Promise<Line> {
      await waitFor(() => lines.some(pred) || proc.exitCode !== null, ms).catch(() => undefined);
      const line = lines.find(pred);
      if (!line) throw new Error(`${build} ${program}: no such line; stderr: ${err}`);
      return line;
    },
    /** How it ended without having started: its exit code and its one line on stderr. */
    async refusal(): Promise<object> {
      const code = await exited;
      expect(lines).toEqual([]);
      const { level, time: _time, ...said } = JSON.parse(err);
      expect(level).toBe("fatal");
      return { code, ...said };
    },
  };
}

/** What a build of an earlier schema says to a later one, program by program. */
const refused = (stage: string, detail: string) => ({
  code: 2,
  msg: "startup refused",
  stage,
  detail,
});
const REFUSALS = (detail: string) => ({
  tool: refused("migrations", detail),
  identity: { code: 1, msg: "identity startup failed", stage: "migrations", detail },
  migrate: { code: 1, msg: "startup failed", error: "migration-missing" },
});

/** Applies the migrations up to `last` as aquadive_migrator; the SQLSTATE if it fails. */
async function upgrade(db: TestDatabase, last = NEWEST): Promise<readonly string[] | string> {
  const dir = mkdtempSync(join(tmp, "m-"));
  for (const { version } of readMigrations(MIGRATIONS)) {
    if (version <= last)
      copyFileSync(join(MIGRATIONS, `${version}.sql`), join(dir, `${version}.sql`));
  }
  const pool = db.rolePool("migrator", { max: 1 });
  try {
    return (await migrate(pool, dir)).applied;
  } catch (error) {
    return sqlState(error) ?? sqlState((error as Error).cause) ?? (error as Error).message;
  } finally {
    await pool.end();
  }
}

/** A round played by the real processes of a build: Authority and verifier, ended by a drain. */
async function play(build: Old | "current", db: TestDatabase) {
  const admin = db.pool({ max: 1 });
  const verifier = start(build, "verifier", db);
  await verifier.next((l) => l.verifier);
  // Since 0014 the Authority always waits for the verification; before, only when it is told to.
  const flags = build === "0013" ? ["--reconcile", "1"] : [];
  const authority = start(build, "authority", db, flags);
  const { epoch } = await authority.next((l) => l.ready);
  const opened = async () =>
    (
      await admin.query("SELECT 1 FROM rounds WHERE write_epoch = $1 AND opened_tick IS NOT NULL", [
        epoch,
      ])
    ).rows.length;
  for (let i = 0; i < 300 && (await opened()) === 0; i += 1) await sleep(100);
  expect(await opened()).toBeGreaterThan(0);
  authority.proc.stdin.write("drain\n");
  expect(await authority.exited).toBe(0);
  verifier.proc.stdin.end();
  expect(await verifier.exited).toBe(0);
  const { rows } = await admin.query(
    "SELECT array_agg(DISTINCT state) AS states FROM rounds WHERE write_epoch = $1",
    [epoch],
  );
  await admin.end();
  return { epoch: BigInt(epoch as string), states: rows[0]!.states as string[] };
}

describeBackup("older builds and a database of migration 0014", () => {
  const dbs: TestDatabase[] = [];
  let backups: ReturnType<typeof backupDirectory>;
  beforeAll(() => {
    backups = backupDirectory(); // not in the body: that runs for a skipped suite as well
  });
  afterAll(async () => {
    await Promise.all(dbs.map((d) => d.drop()));
    backups?.dispose();
  }, 60_000);
  const fresh = async () => {
    const db = await freshDatabase({ migrate: false });
    dbs.push(db);
    return db;
  };
  /** Each program of `build` ends as `want` says and has changed nothing. */
  async function refuseAll(build: Old | "current", db: TestDatabase, detail: string) {
    const before = await contentsOf(db);
    const want = REFUSALS(detail);
    const tools = build === "0010" ? [] : (["verifier", "recovery"] as const);
    const slots = build === "0010" ? [[]] : [[], ["--slot", "b"]];
    const said: Record<string, object> = {};
    for (const args of slots) {
      const name = ["authority", ...args].join(" ");
      said[name] = await start(build, "authority", db, args).refusal();
      expect([name, said[name]]).toEqual([name, want.tool]);
    }
    for (const tool of tools) {
      said[tool] = await start(build, tool, db).refusal();
      expect([tool, said[tool]]).toEqual([tool, want.tool]);
    }
    said.identity = await start(build, "identity", db).refusal();
    expect(said.identity).toEqual(want.identity);
    if (detail === "ahead") {
      said.migrate = await start(build, "authority", db, ["--migrate", "1"]).refusal();
      expect(said.migrate).toEqual(want.migrate);
    }
    expect(await contentsOf(db)).toEqual(before);
    console.log(`build ${build}: ${JSON.stringify(said)}`);
  }

  it("the programs of both older builds refuse a database of 0014 and change nothing", async () => {
    const db = await fresh();
    expect(await upgrade(db)).toHaveLength(14);
    const [player] = (await addPlayers(db.pool({ max: 1 }), 1)) as [string];
    const a = await authorityOn(db, "app", "current");
    expect(await a.wallet.grantInitial({ playerId: player, authorityEpoch: a.epoch })).toEqual(OK);
    expect(await verifyLedger(db, a.epoch)).toEqual(["consistent full", "consistent incremental"]);
    await a.lease.release();
    await refuseAll("0013", db, "ahead");
    await refuseAll("0010", db, "ahead");
  }, 240_000);

  it("the way back from 0014: the backup from before it, in another database, with the older build", async () => {
    // A database of 0013 that its own build has worked with.
    const original = await fresh();
    expect(await upgrade(original, OLD["0013"].last)).toHaveLength(13);
    const admin = original.pool({ max: 1 });
    const [early, late] = (await addPlayers(admin, 2)) as [string, string];
    const first = await authorityOn(original, "app", "before-0014");
    expect(
      await first.wallet.grantInitial({ playerId: early, authorityEpoch: first.epoch }),
    ).toEqual(OK);
    await first.lease.release();
    const played = await play("0013", original);
    expect(played.epoch).toBe(first.epoch + 1n);
    expect(played.states).toContain("ended");
    const at0013 = await contentsOf(original);
    const definitions = await definitionsOf(original);
    console.log(`0013, before the upgrade: ${summaryOf(at0013)}`);

    // Today's build does not work with it either, before the upgrade.
    await refuseAll("current", original, "behind");
    const backup = backups.file("before-0014");
    await dump(original, backup);

    // An upgrade that fails changes nothing: the older build goes on with the same database.
    await admin.query(
      "CREATE TRIGGER stray BEFORE UPDATE ON rounds FOR EACH ROW EXECUTE FUNCTION append_only()",
    );
    expect(await upgrade(original)).toBe("AQ011");
    await admin.query("DROP TRIGGER stray ON rounds");
    expect(await contentsOf(original)).toEqual(at0013);

    // It succeeds, and the ledger goes on.
    expect(await upgrade(original)).toEqual([NEWEST]);
    const second = await authorityOn(original, "appB", "after-0014");
    expect(
      await second.wallet.grantInitial({ playerId: late, authorityEpoch: second.epoch }),
    ).toEqual(OK);
    await second.lease.release();
    const at0014 = await contentsOf(original);

    // Back: never in place.
    const copy = await fresh();
    await restore(backup, copy);
    const restored = await contentsOf(copy);
    expect(restored).toEqual(at0013);
    expect(await definitionsOf(copy)).toBe(definitions);
    console.log(`0013, restored:           ${summaryOf(restored)}`);

    // The older build works there: identity, verifier, recovery tool, and a round in a new epoch.
    const recovery = start("0013", "recovery", copy);
    expect(await recovery.exited).toBe(0);
    expect(recovery.lines).toEqual([expect.objectContaining({ openDiscrepancies: 0 })]);
    const identity = start("0013", "identity", copy);
    await identity.next((l) => /listening/i.test(String(l.msg)));
    identity.proc.kill(); // Windows has no signal for a clean end
    await identity.exited;
    const again = await play("0013", copy);
    expect(again.epoch).toBe(played.epoch + 1n);
    expect(again.states).toContain("ended");

    // THE LOSS: what was written after the backup is in the original only, which nothing has touched.
    const grants = async (db: TestDatabase) =>
      (
        await db
          .pool({ max: 1 })
          .query("SELECT player_id::text AS p FROM ledger_transactions WHERE currency = $1", [AQC])
      ).rows.map((r) => r.p as string);
    expect((await grants(copy)).sort()).toEqual([early]);
    expect((await grants(original)).sort()).toEqual([early, late].sort());
    expect(await contentsOf(original)).toEqual(at0014);

    // The copy can be upgraded later, as any database of 0013.
    expect(await upgrade(copy)).toEqual([NEWEST]);
    await refuseAll("0013", copy, "ahead");
  }, 480_000);
});
