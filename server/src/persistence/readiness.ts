// Persistence readiness probe (P8-7 hardening, OD-18.9; docs/09 §23.4). PLAY MONEY ONLY.
//
// A periodic check (default every 1,000 ms) of what docs/09 §23.4 asks of `/health/ready`:
//   database   reachable (a trivial query on the Authority's own pool);
//   migrations exactly the expected files, by version AND checksum (schema_migrations);
//   lease      the keeper's state (no query: the keeper is the source of truth for itself).
// `gate()` is synchronous (ops/readiness.ts) and reads the cached result; a result older than
// `staleMs` (default 3,000) counts as unknown → `not-ready` (a hung check never reads as healthy).
//
//   ready     database ok, migrations current, lease held and publishable;
//   standby   database ok, migrations current, lease not yet acquired (idle);
//   not-ready anything else (unreachable, migrations behind / ahead / changed, lease lost or
//             released, check stale, or no current privilege evidence: P8-9 O-6, only where a
//             privilege monitor is given; also cached, no query).
//
// Nothing here exposes a connection string, password, holder id or query text.

import type { Pool } from "pg";
import type { LeaseKeeper } from "./lease";
import type { MigrationFile } from "./migrate";

export type DbStatus = "unknown" | "ok" | "unreachable";
export type MigrationStatus = "unknown" | "current" | "behind" | "ahead" | "changed";

export interface ReadinessDetail {
  readonly status: "ready" | "standby" | "not-ready";
  readonly database: DbStatus;
  readonly migrations: MigrationStatus;
  readonly lease: string;
  /** P8-9 O-6: privilege evidence is current (null: no privilege monitor). */
  readonly privileges: boolean | null;
  readonly checkAgeMs: number | null;
  readonly checks: number;
  readonly failures: number;
}

export interface PersistenceReadinessOptions {
  readonly intervalMs?: number;
  readonly staleMs?: number;
  readonly now?: () => number;
  /** P8-9 O-6: the privilege monitor; without current evidence the gate is `not-ready`. */
  readonly privileges?: { fresh(): boolean };
}

export class PersistenceReadiness {
  readonly #pool: Pool;
  readonly #lease: LeaseKeeper;
  readonly #expected: readonly Pick<MigrationFile, "version" | "sha256">[];
  readonly #intervalMs: number;
  readonly #staleMs: number;
  readonly #now: () => number;
  readonly #privileges: { fresh(): boolean } | null;
  #db: DbStatus = "unknown";
  #migrations: MigrationStatus = "unknown";
  #checkedAt: number | null = null;
  #checks = 0;
  #failures = 0;
  #timer: ReturnType<typeof setInterval> | null = null;
  #running = false;

  constructor(
    pool: Pool,
    lease: LeaseKeeper,
    expected: readonly Pick<MigrationFile, "version" | "sha256">[],
    options: PersistenceReadinessOptions = {},
  ) {
    this.#pool = pool;
    this.#lease = lease;
    this.#expected = Object.freeze(expected.map((m) => ({ version: m.version, sha256: m.sha256 })));
    this.#intervalMs = options.intervalMs ?? 1_000;
    this.#staleMs = options.staleMs ?? 3_000;
    this.#now = options.now ?? (() => performance.now());
    this.#privileges = options.privileges ?? null;
    if (!(this.#intervalMs > 0 && this.#staleMs > this.#intervalMs)) throw new RangeError("timing");
  }

  /** Checks once now, then periodically. */
  async start(): Promise<void> {
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => void this.check(), this.#intervalMs);
    this.#timer.unref();
    await this.check();
  }

  stop(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** One check (overlapping calls join: a slow database never queues checks). */
  async check(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      const r = await this.#pool.query(
        "SELECT version, sha256 FROM schema_migrations ORDER BY version",
      );
      this.#db = "ok";
      this.#migrations = compare(this.#expected, r.rows as { version: string; sha256: string }[]);
      this.#checkedAt = this.#now();
    } catch {
      this.#db = "unreachable";
      this.#migrations = "unknown";
      this.#failures += 1;
      this.#checkedAt = this.#now();
    } finally {
      this.#checks += 1;
      this.#running = false;
    }
  }

  /** The readiness gate (synchronous; see the file comment). */
  gate(): "ready" | "standby" | "not-ready" {
    if (this.#checkedAt === null || this.#now() - this.#checkedAt > this.#staleMs) {
      return "not-ready";
    }
    if (this.#db !== "ok" || this.#migrations !== "current") return "not-ready";
    if (this.#privileges !== null && !this.#privileges.fresh()) return "not-ready";
    const s = this.#lease.state;
    if (s === "held") return this.#lease.canPublish() ? "ready" : "not-ready";
    if (s === "idle") return "standby";
    return "not-ready";
  }

  detail(): ReadinessDetail {
    return Object.freeze({
      status: this.gate(),
      database: this.#db,
      migrations: this.#migrations,
      lease: this.#lease.state,
      privileges: this.#privileges === null ? null : this.#privileges.fresh(),
      checkAgeMs: this.#checkedAt === null ? null : Math.round(this.#now() - this.#checkedAt),
      checks: this.#checks,
      failures: this.#failures,
    });
  }
}

function compare(
  expected: readonly { version: string; sha256: string }[],
  applied: readonly { version: string; sha256: string }[],
): MigrationStatus {
  const want = new Map(expected.map((m) => [m.version, m.sha256]));
  for (const a of applied) {
    const sha = want.get(a.version);
    if (sha === undefined) return "ahead";
    if (sha !== a.sha256) return "changed";
  }
  return applied.length === expected.length ? "current" : "behind";
}
