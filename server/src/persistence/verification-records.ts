// The independent records of the ledger verification (P8-9 Correction B-1; migration 0013, README
// §39.10). PLAY MONEY ONLY; LOCAL DEVELOPMENT ONLY.
//
// Three programs, three logins, one part each:
//   the verifier   PgVerificationRecorder, as aquadive_verifier: records that a check BEGAN, and what
//                  it found. It cannot clear a discrepancy.
//   the Authority  readAdmissionRecords(), as aquadive_app(_b): only reads (verification-admission.ts).
//   the owner      openDiscrepancies() and clearDiscrepancy(), as aquadive_recovery, by hand
//                  (dev/ledger-recovery-dev.cjs). It cannot record a check.
// The database stamps times and logins and enforces the rules (SQLSTATEs AQ050 … AQ052); nothing here
// has to be trusted for them. No statement here changes or deletes a row, and none names audit_log:
// its old `reconciliation.*` rows are history.
//
// This file knows nothing of the ledger. Records hold positions, counts, hash chains, codes and
// currencies: no player and no amount.
//
// Unconfirmed history (README §39.11). A finding made while the verifier held a history that no full
// check had confirmed yet carries that history (withHistory()): one more item of its `findings`, so it is
// written in the same INSERT and covered by the same fingerprint. Every later full check must find that
// history again, as long as the discrepancy is not cleared (basis().open).
//
// Older builds. A record without such an item (also every imported one) sets no condition: nothing is
// known. A verifier older than this ignores the item, so its clean check proves nothing about it. The
// runs of this one can be told apart by their instance (newInstance()), and clearDiscrepancy() accepts
// no other run for a discrepancy with a history. That rule is this program's, NOT the database's: an
// older recovery tool does not have it.

import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { PersistenceError, sqlState } from "./db";

/** Exit code of a process that ends because no new round may open, or because it found why. */
export const RECONCILIATION_STOP_EXIT_CODE = 9;

export type RunKind = "full" | "incremental";

/** The history a consistent check has verified (integers as decimal text). */
export interface RecordedPoint {
  readonly position: string;
  readonly transactions: string;
  readonly chain: string;
}

export interface RecordedFinding {
  readonly code: string;
  readonly currency: string | null;
  readonly count: bigint;
  readonly samples: readonly bigint[];
}

export type RunResult =
  | ({ readonly outcome: "consistent" } & RecordedPoint)
  | {
      readonly outcome: "discrepancy";
      readonly fingerprint: string;
      readonly findings: readonly RecordedFinding[];
    }
  /** `reason`: a fixed word or a SQLSTATE. */
  | { readonly outcome: "incomplete"; readonly reason: string };

/** Not a finding: the history a finding was made beside. `samples`: position, transactions, then the
 * chain in eight words of 32 bits (migration 0013 admits only integers below 10^19 there). */
const HISTORY_ITEM = "unconfirmed-history";
const SMALL = /^(0|[1-9][0-9]{0,18})$/;

/** `findings` with the history they were made beside. */
export function withHistory(
  findings: readonly RecordedFinding[],
  { position, transactions, chain }: RecordedPoint,
): readonly RecordedFinding[] {
  const words = [0, 8, 16, 24, 32, 40, 48, 56].map((i) => `0x${chain.slice(i, i + 8)}`);
  const samples = [position, transactions, ...words].map(BigInt);
  return [...findings, { code: HISTORY_ITEM, currency: null, count: 1n, samples }];
}

const jsonOf = (findings: readonly RecordedFinding[]) =>
  findings.map((f) => ({
    code: f.code,
    currency: f.currency,
    count: f.count.toString(),
    samples: f.samples.map(String),
  }));

/** The history in `findings` as they are on record; null: there is none. */
export function historyIn(findings: unknown): RecordedPoint | "malformed" | null {
  if (!Array.isArray(findings)) return "malformed";
  const items = findings as (Partial<Record<string, unknown>> | null)[];
  if (!items.every((f) => typeof f?.code === "string" && Array.isArray(f.samples))) {
    return "malformed";
  }
  const own = items.filter((f) => f!.code === HISTORY_ITEM);
  if (own.length === 0) return null;
  const samples = own[0]!.samples as unknown[];
  if (own.length > 1 || items.length === 1 || samples.length !== 10) return "malformed";
  if (!samples.every((s): s is string => typeof s === "string" && SMALL.test(s))) {
    return "malformed";
  }
  const [position, transactions, ...words] = samples as [string, string, ...string[]];
  const chain = words.map((w) => BigInt(w).toString(16).padStart(8, "0")).join("");
  if (!HEX64.test(chain) || BigInt(position) > MAX_INT64) return "malformed";
  if (BigInt(transactions) > BigInt(position)) return "malformed"; // each has a seq of its own
  const point = { position, transactions, chain };
  // Exactly what withHistory() writes, or it is not its.
  const [item] = jsonOf(withHistory([], point));
  const { code, currency, count } = own[0]!;
  const same = code === item!.code && currency === item!.currency && count === item!.count;
  return same && samples.every((s, i) => s === item!.samples[i]) ? point : "malformed";
}

/** A discrepancy without a clearance. */
export interface OpenRecord {
  readonly fingerprint: string;
  /** As on record; not examined yet. */
  readonly findings: unknown;
  /** Imported from the audit log (V-6): its fingerprint proves nothing. */
  readonly imported: boolean;
}

/** What a full check needs to know before it reads the ledger. */
export interface Basis {
  /**
   * When migration 0012 (the economy's rules) was applied, in microseconds since 1970, as the migrator
   * recorded it. null: unknown, and then nothing is verified.
   */
  readonly economySinceUs: bigint | null;
  /** The newest consistent position on record, of any instance and epoch; null: none. */
  readonly trusted: RecordedPoint | null;
  /** Every discrepancy without a clearance, of any instance and epoch. */
  readonly open: readonly OpenRecord[];
}

/** What reconciliation-monitor.ts needs of the records. Every method may reject. */
export interface VerificationRecorder {
  /** The current authority epoch (0: there was never an Authority). */
  epoch(): Promise<bigint>;
  basis(): Promise<Basis>;
  /** Records the beginning of a check in `epoch`; the id of the run. */
  begin(kind: RunKind, epoch: bigint): Promise<string>;
  /**
   * Records its end. Resolves only if exactly this result is on record, also when an earlier attempt
   * wrote it and its answer was lost. A run that has another result: rejects with 23505.
   */
  finish(run: string, result: RunResult): Promise<void>;
}

type Queryable = Pick<Pool, "query">;
type Row = Record<string, unknown>;

const EPOCH = "SELECT epoch::text AS epoch FROM authority_lease WHERE game = 'aquadive'";
const ECONOMY = `SELECT (extract(epoch FROM applied_at) * 1000000)::bigint::text AS since_us
  FROM schema_migrations WHERE version = '0012_p8_9_economy'`;
const TRUSTED = `SELECT ledger_position::text AS position, transactions::text AS transactions, chain
  FROM verification_results WHERE outcome = 'consistent'
 ORDER BY ledger_position DESC, id DESC LIMIT 1`;
const UNCLEARED = `SELECT x.fingerprint, x.findings, x.legacy_record IS NOT NULL AS imported
  FROM verification_results x
 WHERE x.outcome = 'discrepancy'
   AND NOT EXISTS (SELECT 1 FROM verification_clearances c WHERE c.result_id = x.id)
 ORDER BY x.id`;
const BEGIN_RUN = `INSERT INTO verification_runs (instance, kind, authority_epoch)
 VALUES ($1::uuid, $2, $3::bigint) RETURNING id::text AS id`;
const FINISH_RUN = `INSERT INTO verification_results
        (run_id, outcome, ledger_position, transactions, chain, fingerprint, findings, reason)
 VALUES ($1::bigint, $2, $3::bigint, $4::bigint, $5, $6, $7::jsonb, $8)`;
/** Whether the run has exactly this result. */
const RECORDED = `SELECT 1 FROM verification_results
  WHERE run_id = $1::bigint
    AND (outcome, ledger_position, transactions, chain, fingerprint, findings, reason)
        IS NOT DISTINCT FROM ($2::text, $3::bigint, $4::bigint, $5::text, $6::text, $7::jsonb, $8::text)`;

const DECIMAL = /^[0-9]{1,19}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_INT64 = 2n ** 63n - 1n;
const isDecimal = (v: unknown): v is string => typeof v === "string" && DECIMAL.test(v);
const malformed = () => new PersistenceError("records-malformed", "unexpected verification record");

/**
 * Names one start of a verifier that compares the history of every open discrepancy: a UUID of version
 * 8. Builds before that used version 4.
 */
function newInstance(): string {
  const id = randomUUID();
  return `${id.slice(0, 14)}8${id.slice(15)}`;
}
const comparesHistory = (instance: string) => instance[14] === "8";

/** The verifier's side. `pool` must connect as aquadive_verifier. */
export class PgVerificationRecorder implements VerificationRecorder {
  constructor(
    private readonly pool: Queryable,
    /** Names this start of the verifier; nothing is taken over from an earlier one. */
    readonly instance: string = newInstance(),
  ) {}

  async epoch(): Promise<bigint> {
    const { rows } = await this.pool.query(EPOCH);
    const epoch = (rows[0] as Row | undefined)?.epoch;
    if (rows.length !== 1 || !isDecimal(epoch)) throw malformed();
    return BigInt(epoch);
  }

  async basis(): Promise<Basis> {
    const since = ((await this.pool.query(ECONOMY)).rows[0] as Row | undefined)?.since_us;
    const point = (await this.pool.query(TRUSTED)).rows[0] as Row | undefined;
    let trusted: RecordedPoint | null = null;
    if (point !== undefined) {
      const { position, transactions, chain } = point;
      // Its absence would drop a condition: a record that cannot be read is a failure instead.
      if (!isDecimal(position) || !isDecimal(transactions)) throw malformed();
      if (typeof chain !== "string" || !HEX64.test(chain)) throw malformed();
      trusted = { position, transactions, chain };
    }
    const open = ((await this.pool.query(UNCLEARED)).rows as Row[]).map((r) => {
      const { fingerprint, findings, imported } = r;
      if (typeof fingerprint !== "string" || typeof imported !== "boolean") throw malformed();
      return { fingerprint, findings, imported };
    });
    return { economySinceUs: isDecimal(since) ? BigInt(since) : null, trusted, open };
  }

  async begin(kind: RunKind, epoch: bigint): Promise<string> {
    const r = await this.pool.query(BEGIN_RUN, [this.instance, kind, epoch.toString()]);
    const id = (r.rows[0] as Row | undefined)?.id;
    if (!isDecimal(id)) throw malformed();
    return id;
  }

  async finish(run: string, result: RunResult): Promise<void> {
    const point = result.outcome === "consistent" ? result : null;
    const found = result.outcome === "discrepancy" ? result : null;
    const values = [
      run,
      result.outcome,
      point?.position ?? null,
      point?.transactions ?? null,
      point?.chain ?? null,
      found?.fingerprint ?? null,
      found === null ? null : JSON.stringify(jsonOf(found.findings)),
      result.outcome === "incomplete" ? result.reason : null,
    ];
    try {
      await this.pool.query(FINISH_RUN, values);
    } catch (error) {
      if (sqlState(error) !== "23505") throw error;
      if ((await this.pool.query(RECORDED, values)).rows.length !== 1) throw error;
    }
  }
}

// ── The Authority's side ──────────────────────────────────────────────────────────────────────────

export interface AdmissionRun {
  readonly run: string;
  readonly instance: string;
  /** Since it began, by the database's clock, when the query was answered. */
  readonly ageMs: number;
  /** null: it has no result (yet). */
  readonly outcome: RunResult["outcome"] | null;
}

/** What is on record for one epoch. */
export interface AdmissionRecords {
  /** A discrepancy without a clearance, in ANY epoch. */
  readonly discrepancyOpen: boolean;
  /** The newest two of the epoch, newest first. */
  readonly full: readonly AdmissionRun[];
  readonly incremental: readonly AdmissionRun[];
}

/** One statement, so one snapshot. At least one row per kind, or the answer is malformed. */
const ADMISSION = `SELECT k.kind, d.open, r.run, r.instance, r.age_ms, r.outcome
  FROM (VALUES ('full'), ('incremental')) AS k (kind)
 CROSS JOIN (SELECT EXISTS (
         SELECT 1 FROM verification_results x
          WHERE x.outcome = 'discrepancy'
            AND NOT EXISTS (SELECT 1 FROM verification_clearances c WHERE c.result_id = x.id)
       ) AS open) d
  LEFT JOIN LATERAL (
         SELECT v.id, v.id::text AS run, v.instance::text AS instance,
                ceil(extract(epoch FROM clock_timestamp() - v.began_at) * 1000)::bigint::text AS age_ms,
                (SELECT s.outcome FROM verification_results s WHERE s.run_id = v.id) AS outcome
           FROM verification_runs v
          WHERE v.authority_epoch = $1::bigint AND v.kind = k.kind
          ORDER BY v.id DESC LIMIT 2) r ON true
 ORDER BY k.kind, r.id DESC`;
const OUTCOMES: readonly unknown[] = ["consistent", "discrepancy", "incomplete", null];
/** 30 years: enough for any real age, exact as a number. */
const AGE = /^[0-9]{1,12}$/;

/** Reads what the admission rules need. Rejects on anything it does not understand (fail closed). */
export async function readAdmissionRecords(
  pool: Queryable,
  epoch: bigint,
): Promise<AdmissionRecords> {
  const rows = (await pool.query(ADMISSION, [epoch.toString()])).rows as Row[];
  const open = rows[0]?.open;
  if (typeof open !== "boolean" || rows.some((r) => r.open !== open)) throw malformed();
  const runs = (kind: RunKind): AdmissionRun[] => {
    const own = rows.filter((r) => r.kind === kind);
    if (own.length === 1 && own[0]!.run === null) return []; // none in this epoch
    if (own.length === 0 || own.length > 2) throw malformed();
    return own.map(({ run, instance, age_ms: age, outcome }) => {
      // A negative age (the database's clock went back) proves no age at all.
      if (!isDecimal(run) || typeof instance !== "string" || instance === "") throw malformed();
      if (typeof age !== "string" || !AGE.test(age) || !OUTCOMES.includes(outcome)) {
        throw malformed();
      }
      return { run, instance, ageMs: Number(age), outcome: outcome as AdmissionRun["outcome"] };
    });
  };
  const records = { discrepancyOpen: open, full: runs("full"), incremental: runs("incremental") };
  for (const [a, b] of [records.full, records.incremental]) {
    if (a !== undefined && b !== undefined && BigInt(a.run) <= BigInt(b.run)) throw malformed();
  }
  return records;
}

// ── The owner's side ──────────────────────────────────────────────────────────────────────────────

export interface OpenDiscrepancy {
  /** The id of its record. */
  readonly result: string;
  readonly fingerprint: string;
  /** The audit_log id it was imported from (migration 0013), or null. */
  readonly importedFrom: string | null;
  readonly recordedAt: string;
  readonly findings: unknown;
}

/** What a clearance may rest on: the newest full run that has a result. */
export interface NewestFull {
  readonly run: string;
  readonly outcome: string;
  readonly beganAt: string;
}

const OPEN = `SELECT x.id::text AS result, x.fingerprint, x.legacy_record::text AS imported,
       x.recorded_at::text AS recorded_at, x.findings
  FROM verification_results x
 WHERE x.outcome = 'discrepancy'
   AND NOT EXISTS (SELECT 1 FROM verification_clearances c WHERE c.result_id = x.id)
 ORDER BY x.id`;
const NEWEST_FULL = `SELECT v.id::text AS run, r.outcome, v.began_at::text AS began_at
  FROM verification_runs v JOIN verification_results r ON r.run_id = v.id
 WHERE v.kind = 'full' ORDER BY v.id DESC LIMIT 1`;
/** The findings of a discrepancy, and the run its clearance would rest on, as far as they exist. */
const CLEARANCE_BASIS = `SELECT x.findings, v.instance::text AS instance, r.outcome,
       r.ledger_position::text AS position, r.transactions::text AS transactions, r.chain
  FROM verification_results x
  LEFT JOIN verification_runs v ON v.id = $2::bigint
  LEFT JOIN verification_results r ON r.run_id = v.id
 WHERE x.id = $1::bigint AND x.outcome = 'discrepancy'`;
const CLEAR = `INSERT INTO verification_clearances (result_id, fingerprint, clean_run_id, approval)
 VALUES ($1::bigint, $2, $3::bigint, $4) RETURNING id::text AS id`;

/** Every discrepancy that is not cleared, oldest first, and the newest full result. */
export async function openDiscrepancies(
  pool: Queryable,
): Promise<{ open: OpenDiscrepancy[]; newestFull: NewestFull | null }> {
  const open = (await pool.query(OPEN)).rows as Row[];
  const full = (await pool.query(NEWEST_FULL)).rows[0] as Row | undefined;
  return {
    open: open.map((r) => ({
      result: String(r.result),
      fingerprint: String(r.fingerprint),
      importedFrom: typeof r.imported === "string" ? r.imported : null,
      recordedAt: String(r.recorded_at),
      findings: r.findings,
    })),
    newestFull: full
      ? { run: String(full.run), outcome: String(full.outcome), beganAt: String(full.began_at) }
      : null,
  };
}

export interface Clearance {
  readonly result: string;
  readonly fingerprint: string;
  /** The consistent full run it rests on. */
  readonly cleanRun: string;
  /** Names the owner's approval (a document or ticket, never a person's details). */
  readonly approval: string;
}
export type ClearOutcome =
  | { readonly status: "cleared"; readonly clearance: string }
  | {
      readonly status: "refused";
      /**
       * `rule`: the database's rules (AQ052). `history`: the discrepancy names a history, and that
       * run did not compare it, or it cannot be read.
       */
      readonly reason: "invalid" | "already-cleared" | "rule" | "history";
    };

const ID = /^[1-9][0-9]{0,18}$/;
const APPROVAL = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,63}$/;

/** Whether the clean run has compared the history the discrepancy names, as far as the records tell. */
function historyCompared(basis: Row): boolean {
  const history = historyIn(basis.findings);
  if (history === null) return true;
  if (history === "malformed") return false;
  const { instance, outcome, position, transactions, chain } = basis;
  if (typeof instance !== "string") return true; // no such run: the database refuses it
  if (!comparesHistory(instance)) return false;
  if (outcome !== "consistent") return true; // the same
  if (!isDecimal(position) || !isDecimal(transactions)) return false;
  if (position === history.position) {
    return transactions === history.transactions && chain === history.chain;
  }
  return (
    BigInt(position) > BigInt(history.position) &&
    BigInt(transactions) >= BigInt(history.transactions)
  );
}

/**
 * Clears one discrepancy. Every condition is the database's (migration 0013, V-5), but one: the history
 * a discrepancy names must have been compared (see the file comment). All rows read here are append-only.
 */
export async function clearDiscrepancy(pool: Queryable, c: Clearance): Promise<ClearOutcome> {
  if (!ID.test(c.result) || !HEX64.test(c.fingerprint)) {
    return { status: "refused", reason: "invalid" };
  }
  if (!ID.test(c.cleanRun) || !APPROVAL.test(c.approval)) {
    return { status: "refused", reason: "invalid" };
  }
  const [basis] = (await pool.query(CLEARANCE_BASIS, [c.result, c.cleanRun])).rows as Row[];
  if (basis !== undefined && !historyCompared(basis)) {
    return { status: "refused", reason: "history" };
  }
  try {
    const r = await pool.query(CLEAR, [c.result, c.fingerprint, c.cleanRun, c.approval]);
    const id = (r.rows[0] as Row | undefined)?.id;
    if (!isDecimal(id)) throw malformed();
    return { status: "cleared", clearance: id };
  } catch (error) {
    const state = sqlState(error);
    if (state === "AQ052") return { status: "refused", reason: "rule" };
    if (state === "23505") return { status: "refused", reason: "already-cleared" };
    throw error;
  }
}

/** Every statement text of this file (tests check them all). */
export const RECORDS_STATEMENTS: Readonly<Record<string, string>> = Object.freeze({
  epoch: EPOCH,
  economy: ECONOMY,
  trusted: TRUSTED,
  uncleared: UNCLEARED,
  begin: BEGIN_RUN,
  finish: FINISH_RUN,
  recorded: RECORDED,
  admission: ADMISSION,
  open: OPEN,
  newestFull: NEWEST_FULL,
  clearanceBasis: CLEARANCE_BASIS,
  clear: CLEAR,
});
