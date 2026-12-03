// Bounded latency windows for the persistence layer's operational metrics (P8-7, OD-18.9).
// PLAY MONEY ONLY. Numbers only: no query text, value, holder or connection detail is kept.

export interface LatencySummary {
  readonly count: number;
  readonly p50: number | null;
  readonly p99: number | null;
  readonly max: number | null;
}

/** The last `capacity` samples (ms) and the total count; nearest-rank percentiles. */
export class LatencyWindow {
  readonly #samples: number[] = [];
  readonly #capacity: number;
  #next = 0;
  #count = 0;

  constructor(capacity = 2_048) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError("capacity");
    this.#capacity = capacity;
  }

  add(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    if (this.#samples.length < this.#capacity) this.#samples.push(ms);
    else this.#samples[this.#next] = ms;
    this.#next = (this.#next + 1) % this.#capacity;
    this.#count += 1;
  }

  summary(): LatencySummary {
    const n = this.#samples.length;
    if (n === 0) return Object.freeze({ count: this.#count, p50: null, p99: null, max: null });
    const s = [...this.#samples].sort((a, b) => a - b);
    const rank = (q: number) => s[Math.min(n - 1, Math.max(0, Math.ceil(q * n) - 1))]!;
    const r = (v: number) => Math.round(v * 1000) / 1000;
    return Object.freeze({
      count: this.#count,
      p50: r(rank(0.5)),
      p99: r(rank(0.99)),
      max: r(s[n - 1]!),
    });
  }
}
