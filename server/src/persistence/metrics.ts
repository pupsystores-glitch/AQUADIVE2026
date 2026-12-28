// Operational metrics of the persisting authority (P8-7 hardening, OD-18.9). PLAY MONEY ONLY.
//
// Prometheus text exposition (format 0.0.4) of numbers only: lease state, epoch and remaining
// self-fence time, renewal / fenced-transaction counters and latencies, database-clock jumps,
// readiness, persistence progress, the drain state and the privilege checks (P8-9 O-6). Label values come from closed sets; there
// is no holder id, host name, connection string, password, query text, seed or round secret.
// Served only by the loopback development harness (dev/authority-pg-dev.cjs, /dev/metrics).

import type { DrainState } from "./drain";
import type { FencedSourceStats } from "./fenced-source";
import type { LeaseState, LeaseStats, LostReason } from "./lease";
import { PRIVILEGE_STATES, type PrivilegeStats } from "./privilege-monitor";
import type { ReadinessDetail } from "./readiness";

export interface MetricsInput {
  readonly lease: LeaseStats;
  readonly readiness?: ReadinessDetail;
  readonly source?: FencedSourceStats;
  readonly drain?: DrainState;
  readonly privileges?: PrivilegeStats;
}

const LEASE_STATES: readonly LeaseState[] = ["idle", "held", "lost", "released"];
const LOST: readonly LostReason[] = [
  "renew-refused",
  "renew-timeout",
  "fenced",
  "deadline-passed",
  "clock-discontinuity",
  "publication-unconfirmed",
  "privilege-drift",
];
const READY = ["ready", "standby", "not-ready"] as const;
const DRAIN: readonly DrainState[] = ["idle", "waiting", "stopping", "done"];

export function renderMetrics(input: MetricsInput): string {
  const out: string[] = [];
  const metric = (name: string, type: "gauge" | "counter", help: string) => {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
  };
  const v = (x: number | null | undefined) =>
    x === null || x === undefined || !Number.isFinite(x) ? "NaN" : String(x);
  const l = input.lease;

  metric("aquadive_lease_state", "gauge", "Authority lease state (one-hot).");
  for (const s of LEASE_STATES)
    out.push(`aquadive_lease_state{state="${s}"} ${l.state === s ? 1 : 0}`);
  metric("aquadive_lease_lost", "gauge", "Why the lease was lost (one-hot; all 0 unless lost).");
  for (const r of LOST)
    out.push(`aquadive_lease_lost{reason="${r}"} ${l.lostReason === r ? 1 : 0}`);
  metric(
    "aquadive_lease_epoch",
    "gauge",
    "Fencing epoch of this process (NaN before acquisition).",
  );
  out.push(`aquadive_lease_epoch ${l.epoch === null ? "NaN" : l.epoch}`);
  metric("aquadive_lease_remaining_ms", "gauge", "Time left before the local self-fence deadline.");
  out.push(`aquadive_lease_remaining_ms ${l.remainingMs}`);
  metric("aquadive_lease_acquire_attempts_total", "counter", "Lease acquisition attempts.");
  out.push(`aquadive_lease_acquire_attempts_total ${l.acquireAttempts}`);
  metric("aquadive_lease_renew_total", "counter", "Lease renewals by result.");
  out.push(`aquadive_lease_renew_total{result="ok"} ${l.renew.ok}`);
  out.push(`aquadive_lease_renew_total{result="refused"} ${l.renew.refused}`);
  out.push(`aquadive_lease_renew_total{result="failed"} ${l.renew.failed}`);
  metric("aquadive_lease_renew_latency_ms", "gauge", "Renewal round-trip latency (recent window).");
  out.push(`aquadive_lease_renew_latency_ms{quantile="0.5"} ${v(l.renew.latencyMs.p50)}`);
  out.push(`aquadive_lease_renew_latency_ms{quantile="0.99"} ${v(l.renew.latencyMs.p99)}`);
  out.push(`aquadive_lease_renew_latency_ms{quantile="1"} ${v(l.renew.latencyMs.max)}`);
  metric("aquadive_fenced_tx_total", "counter", "Fenced transactions by result.");
  out.push(`aquadive_fenced_tx_total{result="ok"} ${l.fenced.ok}`);
  out.push(`aquadive_fenced_tx_total{result="refused"} ${l.fenced.refused}`);
  out.push(`aquadive_fenced_tx_total{result="failed"} ${l.fenced.failed}`);
  metric("aquadive_fenced_tx_latency_ms", "gauge", "Fenced transaction latency incl. COMMIT.");
  out.push(`aquadive_fenced_tx_latency_ms{quantile="0.5"} ${v(l.fenced.latencyMs.p50)}`);
  out.push(`aquadive_fenced_tx_latency_ms{quantile="0.99"} ${v(l.fenced.latencyMs.p99)}`);
  out.push(`aquadive_fenced_tx_latency_ms{quantile="1"} ${v(l.fenced.latencyMs.max)}`);
  metric(
    "aquadive_publication_confirm_total",
    "counter",
    "Publication proofs (OD-18.10) by result.",
  );
  out.push(`aquadive_publication_confirm_total{result="ok"} ${l.confirm.ok}`);
  out.push(`aquadive_publication_confirm_total{result="refused"} ${l.confirm.refused}`);
  out.push(`aquadive_publication_confirm_total{result="failed"} ${l.confirm.failed}`);
  metric("aquadive_publication_confirm_latency_ms", "gauge", "Publication proof round trip.");
  out.push(`aquadive_publication_confirm_latency_ms{quantile="0.5"} ${v(l.confirm.latencyMs.p50)}`);
  out.push(
    `aquadive_publication_confirm_latency_ms{quantile="0.99"} ${v(l.confirm.latencyMs.p99)}`,
  );
  out.push(`aquadive_publication_confirm_latency_ms{quantile="1"} ${v(l.confirm.latencyMs.max)}`);
  metric("aquadive_db_clock_jumps_total", "counter", "Database clock steps seen between renewals.");
  out.push(`aquadive_db_clock_jumps_total ${l.dbClock.jumps}`);

  if (input.readiness !== undefined) {
    const r = input.readiness;
    metric("aquadive_readiness", "gauge", "Readiness status (one-hot).");
    for (const s of READY) out.push(`aquadive_readiness{status="${s}"} ${r.status === s ? 1 : 0}`);
    metric("aquadive_db_reachable", "gauge", "Last database check succeeded.");
    out.push(`aquadive_db_reachable ${r.database === "ok" ? 1 : 0}`);
    metric("aquadive_migrations_current", "gauge", "Applied migrations equal the expected files.");
    out.push(`aquadive_migrations_current ${r.migrations === "current" ? 1 : 0}`);
    metric("aquadive_readiness_check_failures_total", "counter", "Failed readiness checks.");
    out.push(`aquadive_readiness_check_failures_total ${r.failures}`);
  }
  if (input.source !== undefined) {
    const s = input.source;
    metric("aquadive_events_persisted_total", "counter", "Scheduler events made durable.");
    out.push(`aquadive_events_persisted_total ${s.eventsPersisted}`);
    metric("aquadive_reveals_total", "counter", "Reveals by result.");
    out.push(`aquadive_reveals_total{result="stored"} ${s.revealsStored}`);
    out.push(`aquadive_reveals_total{result="lost"} ${s.revealsLost}`);
    metric("aquadive_reveals_pending", "gauge", "Ended rounds whose reveal is awaited.");
    out.push(`aquadive_reveals_pending ${s.pendingReveals}`);
  }
  if (input.drain !== undefined) {
    metric("aquadive_drain_state", "gauge", "Planned drain state (one-hot).");
    for (const s of DRAIN)
      out.push(`aquadive_drain_state{state="${s}"} ${input.drain === s ? 1 : 0}`);
  }
  if (input.privileges !== undefined) {
    const p = input.privileges;
    metric("aquadive_privilege_state", "gauge", "Privilege drift monitor state (one-hot).");
    for (const s of PRIVILEGE_STATES)
      out.push(`aquadive_privilege_state{state="${s}"} ${p.state === s ? 1 : 0}`);
    metric("aquadive_privilege_evidence_age_ms", "gauge", "Age of the last passing check.");
    out.push(`aquadive_privilege_evidence_age_ms ${v(p.ageMs)}`);
    metric("aquadive_privilege_checks_total", "counter", "Privilege checks by result.");
    out.push(`aquadive_privilege_checks_total{result="ok"} ${p.passes}`);
    out.push(`aquadive_privilege_checks_total{result="unavailable"} ${p.unavailable}`);
    out.push(`aquadive_privilege_checks_total{result="suspect"} ${p.suspected}`);
    metric("aquadive_privilege_drift", "gauge", "Confirmed privilege drift by response (one-hot).");
    for (const r of ["stop", "drain"] as const)
      out.push(`aquadive_privilege_drift{response="${r}"} ${p.response === r ? 1 : 0}`);
  }
  return `${out.join("\n")}\n`;
}
