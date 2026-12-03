// Process readiness (P8-2; docs/09 §23.4; P8-7 OD-18.9 persistence gate).
//
// "Ready" means the process accepts new WebSocket connections. Without a gate (the server's own
// startup, main.ts / app.ts) that is all it says. A process with persistence (the development
// authority harness) installs a gate that reports the database, migrations and authority lease
// (docs/09 §23.4: "DB reachable, lease state known, migrations current; the standby reports
// ready-but-not-authority"): `standby` is healthy but not ready for connections. Once shutdown
// begins the process is draining: readiness turns false and stays false, and the gateway refuses
// new connections.

export type ReadinessStatus = "ready" | "standby" | "not-ready" | "draining";
export type ReadinessGate = () => "ready" | "standby" | "not-ready";

export class Readiness {
  private draining = false;
  private gate: ReadinessGate | null = null;

  /** True only while the status is `ready` (accepts new connections). */
  get ready(): boolean {
    return this.status === "ready";
  }

  get status(): ReadinessStatus {
    if (this.draining) return "draining";
    if (this.gate === null) return "ready";
    try {
      const s = this.gate();
      return s === "ready" || s === "standby" ? s : "not-ready";
    } catch {
      return "not-ready"; // fail closed
    }
  }

  /** Installs the gate once (a second gate is refused: nothing may loosen readiness later). */
  setGate(gate: ReadinessGate): void {
    if (this.gate !== null) throw new Error("readiness gate already set");
    this.gate = gate;
  }

  /** Enter the draining state (idempotent, irreversible). */
  markDraining(): void {
    this.draining = true;
  }
}
