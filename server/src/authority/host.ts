// The offline Isolated Authority Host (Stage 1). PLAY MONEY ONLY; OFFLINE DEVELOPMENT ONLY. Runs
// ONLY inside the Authority child process (authority-main.ts), never in the application process.
// Not connected to the server's startup, HTTP routes or WebSocket gateway; no betting, cashout,
// wallet, settlement or persistence.
//
// The host owns, inside the Authority process:
//
// - the one GlobalRoundScheduler and its PrepWorkerRoundSource (P8-4b-2, unchanged): the
//   preparation worker thread, the controller's verification, the sealed scripts, the disclosure
//   cursor and the chain all live here, and nothing of them is ever sent;
// - the clock. `monotonic`: the real monotonic clock (process.hrtime), polled by the host's own
//   loop every POLL_INTERVAL_MS and before snapshot, events and stop. Reveal reads the last poll.
//   `replay` (TEST ONLY; public vector chain
//   and test mode only): a SimulatedClock the host itself advances one tick (+1 ns) per poll and
//   normally waits for requested scripts before advancing. A held reveal takes priority until
//   its public release tick. The public vectors A / B keep their pinned event-log digests.
//   No command reads, sets or advances either clock.
//
// Commands (protocol.ts) run strictly one at a time, in arrival order. A reply carries only what
// the scheduler's public API exposes at the current tick: the public snapshot, the public events
// (each with tick ≤ the current tick), the public event-log digest and the chain's public id.
// The scheduler's internal residency diagnostics are used only by the replay pacing, never sent.
//
// P8-4b-3 (owner decisions RV-1 … RV-16; offline development only): `reveal` is a read-only
// lookup of the scheduler's public reveal state (scheduler.reveal); it never makes the worker do
// anything — the scheduler itself asks the worker when a round ends. A round beyond the chain is
// rejected (`invalid-round`). After a graceful halt, both clocks keep driving the scheduler until
// the last ended round's release tick has passed (`releasePending`). Replay waits for the reveal
// answer, then yields for commands at release regardless of the next preparation's progress.
//
// Fail closed (`fail`): a malformed frame, a channel failure (the application closed the pipe or
// died), a bound exceeded or an unexpected error halts the scheduler at once (owner stop: the
// active round is interrupted), terminates the worker — its in-memory chain is gone — and exits
// the process with a fixed code. Nothing is retried, restarted or resumed.
//
// OD-18.10 (IPC v4): `drain` hands the scheduler its planned drain at the tick just polled
// (scheduler.ts `drain`); unlike `stop` the clock keeps driving the scheduler until the active
// round has ended and its release tick has passed. Idempotent.
//
// P8-4 PERF closure (IPC v3; PERF-2: tick lag measured inside the Authority process): the
// read-only `diagnostics` op answers ONLY once the scheduler is halted with no release pending
// (otherwise `not-halted`; SD-9), with the scheduler's post-halt figures (scheduler.ts
// `perfDiagnostics`), the lateness of this host's own poll timer (the event-loop delay seen by
// the real-clock loop), and the Authority process's CPU time, memory (current, peak RSS from the
// OS, peak RSS / heap sampled every PEAK_SAMPLE_POLLS polls) and event-loop utilization. Nothing
// here changes what the scheduler does or when; the bookkeeping never throws into the loop.

import { GlobalRoundScheduler as SchedulerExport } from "../scheduler/scheduler";
import { LatencyHistogram as LatencyHistogramExport } from "../scheduler/lag-guard";
import { PrepWorkerRoundSource as SourceExport } from "../scheduler/source";
import {
  SimulatedClock as SimulatedClockExport,
  createMonotonicClock as createMonotonicClockExport,
  type MonotonicClock,
} from "../scheduler/clock";
import { SchedulerError as SchedulerErrorExport } from "../scheduler/events";
import * as protocol from "./protocol";
import type { AuthorityCommand, FatalCode, RejectionCode, StartArguments } from "./protocol";

// Bound once, as this module loads.
const GlobalRoundScheduler = SchedulerExport;
type GlobalRoundScheduler = SchedulerExport;
const PrepWorkerRoundSource = SourceExport;
type PrepWorkerRoundSource = SourceExport;
const SimulatedClock = SimulatedClockExport;
const createMonotonicClock = createMonotonicClockExport;
const SchedulerError = SchedulerErrorExport;
const LatencyHistogram = LatencyHistogramExport;
const {
  AUTHORITY_EXIT,
  FrameDecoder,
  MAX_COMMAND_BYTES,
  MAX_OUTBOUND_BUFFER_BYTES,
  MAX_QUEUED_COMMANDS,
  MAX_REJECTED_COMMANDS,
  encodeFatal,
  encodeReady,
  encodeRejected,
  encodeResult,
  isFrameError,
  parseCommand,
} = protocol;
const hrtime = process.hrtime.bigint;
const cpuUsage = process.cpuUsage;
const memoryUsage = process.memoryUsage;
const resourceUsage = process.resourceUsage;
const uptime = process.uptime;
const eventLoopUtilization = performance.eventLoopUtilization.bind(performance);
const setTimeoutBound = setTimeout;
const clearTimeoutBound = clearTimeout;
const setImmediateBound = setImmediate;

/** Real-clock poll interval of the host's loop (ms; timer granularity varies by platform). */
export const POLL_INTERVAL_MS = 4;
const POLL_INTERVAL_NS = BigInt(POLL_INTERVAL_MS) * 1_000_000n;
/** P8-4 PERF closure: real-clock polls between two peak memory samples. */
const PEAK_SAMPLE_POLLS = 256;
/** Replay: ticks processed per macrotask before commands are served again. */
const REPLAY_SLICE_TICKS = 600;
/** Replay: real time a requested script may take before the pacing moves on (ns). */
const REPLAY_DELIVERY_LIMIT_NS = 30_000_000_000n;
const NS_PER_TICK = 1_000_000_000n / 60n;
/** Bound on the graceful close at shutdown / fail closed (ms). */
const CLOSE_LIMIT_MS = 5_000;
/** Time given to the last frame before the process exits (ms). */
const EXIT_FLUSH_MS = 100;

/** The pipe to the application (the Authority's file descriptor 3). */
export interface HostChannel {
  write(frame: Uint8Array): void;
  /** Bytes written but not yet taken by the pipe. */
  pending(): number;
  end(): void;
}

export type HostExit = (code: number) => void;

const turn = (): Promise<void> => new Promise((r) => setImmediateBound(r));
const reasonOf = (e: unknown): string | null =>
  e instanceof SchedulerError ? (e.reason ?? e.code) : null;

export class AuthorityHost {
  readonly #channel: HostChannel;
  readonly #exit: HostExit;
  readonly #decoder = new FrameDecoder(MAX_COMMAND_BYTES);
  readonly #queue: AuthorityCommand[] = [];
  #draining = false;
  #lastId = 0;
  #rejections = 0;
  #started = false;
  #scheduler: GlobalRoundScheduler | null = null;
  #source: PrepWorkerRoundSource | null = null;
  #clockMode: StartArguments["clock"] | null = null;
  #replayClock: SimulatedClockExport | null = null;
  #loop: ReturnType<typeof setTimeout> | null = null;
  #ended = false;
  /** P8-4 PERF closure: lateness of the real-clock poll timer, polls, sampled peaks. */
  readonly #loopLateness = new LatencyHistogram();
  #polls = 0;
  #peakRss = 0;
  #peakHeapUsed = 0;

  constructor(channel: HostChannel, exit: HostExit) {
    this.#channel = channel;
    this.#exit = exit;
    Object.freeze(this);
  }

  /** Sends `ready` (the Authority's checks passed). */
  ready(): void {
    this.#send(encodeReady());
  }

  /** Bytes from the application. A malformed frame fails closed. */
  receive(chunk: Uint8Array): void {
    if (this.#ended) return;
    let bodies: Uint8Array[];
    try {
      bodies = this.#decoder.push(chunk);
    } catch (error) {
      const code = isFrameError(error) && error.code === "frame-empty" ? "frame-empty" : null;
      return this.fail(code ?? "frame-too-large", AUTHORITY_EXIT.protocol);
    }
    for (const body of bodies) {
      if (this.#ended) return;
      let parsed;
      try {
        parsed = parseCommand(body);
      } catch {
        return this.fail("frame-invalid", AUTHORITY_EXIT.protocol);
      }
      if (!parsed.ok) {
        if (parsed.id > this.#lastId) this.#lastId = parsed.id;
        this.#reject(parsed.id, parsed.code);
        continue;
      }
      if (parsed.command.id <= this.#lastId) {
        this.#reject(parsed.command.id, "id-not-increasing");
        continue;
      }
      this.#lastId = parsed.command.id;
      if (this.#queue.length >= MAX_QUEUED_COMMANDS) {
        return this.fail("queue-overflow", AUTHORITY_EXIT.limits);
      }
      this.#queue.push(parsed.command);
    }
    if (!this.#draining) void this.#drain();
  }

  /** The pipe closed or failed (the application exited, crashed or disconnected). */
  channelLost(): void {
    this.fail(null, AUTHORITY_EXIT.channel);
  }

  /**
   * Fails closed: halts the scheduler at once, discards the worker and its chain, sends `fatal`
   * (if the pipe is still usable) and exits with `exitCode`. Idempotent.
   */
  fail(code: FatalCode | null, exitCode: number): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#stopLoop();
    this.#queue.length = 0;
    try {
      this.#scheduler?.stop();
    } catch {
      // halted already (or failed closed itself)
    }
    if (code !== null) {
      try {
        this.#channel.write(encodeFatal(code));
      } catch {
        // the pipe is gone
      }
    }
    this.#finish(exitCode, EXIT_FLUSH_MS);
  }

  // ---- Commands -------------------------------------------------------------------------------

  async #drain(): Promise<void> {
    this.#draining = true;
    try {
      while (this.#queue.length > 0 && !this.#ended) {
        const command = this.#queue.shift()!;
        await this.#handle(command);
      }
    } catch {
      this.fail("internal-error", AUTHORITY_EXIT.internal);
    } finally {
      this.#draining = false;
    }
  }

  async #handle(c: AuthorityCommand): Promise<void> {
    if (c.op === "start") return this.#start(c);
    if (c.op === "shutdown") return this.#shutdown(c.id);
    const s = this.#scheduler;
    if (s === null) return this.#reject(c.id, "not-started");
    // P8-4 PERF closure: read-only, never polls; answered only after the halt (SD-9).
    if (c.op === "diagnostics") {
      if (s.state !== "halted" || s.releasePending) return this.#reject(c.id, "not-halted");
      return this.#result(c.id, "diagnostics", {
        section: c.section,
        data: this.#diagnostics(s, c.section),
      });
    }
    // RV-11: lookup reads the last processed tick. Polling here could request worker work.
    if (c.op === "reveal") {
      if (c.round > s.chain.chainLength) return this.#reject(c.id, "invalid-round");
      const r = s.reveal(c.round);
      return this.#result(c.id, "reveal", { round: r.round, status: r.status, record: r.record });
    }
    if (this.#clockMode === "monotonic") this.#poll();
    if (c.op === "snapshot") {
      return this.#result(c.id, "snapshot", { snapshot: s.snapshot(), digest: s.digest });
    }
    if (c.op === "stop") {
      try {
        s.stop();
      } catch {
        // failed closed: halted
      }
      this.#stopLoop();
      return this.#result(c.id, "stop", { state: s.state });
    }
    // OD-18.10 (IPC v4): planned drain at the tick just polled. The clock loop keeps running (the
    // active round must finish and its reveal be released: #driven). Idempotent.
    if (c.op === "drain") {
      try {
        s.drain();
      } catch {
        // failed closed: halted
      }
      return this.#result(c.id, "drain", { state: s.state });
    }
    if (c.op !== "events") return this.#reject(c.id, "unknown-op");
    const snap = s.snapshot();
    if (c.after > snap.lastSeq) return this.#reject(c.id, "invalid-cursor");
    const retained = s.events(c.after);
    if (c.after < snap.lastSeq && (retained.length === 0 || retained[0]!.seq !== c.after + 1)) {
      return this.#reject(c.id, "events-unavailable"); // dropped from the bounded log
    }
    let n = Math.min(c.limit, retained.length);
    for (;;) {
      const batch = retained.slice(0, n);
      const frame = encodeResult(c.id, "events", {
        tick: snap.tick,
        lastSeq: snap.lastSeq,
        events: batch,
        more: n < retained.length,
      });
      if (frame !== null) return this.#send(frame);
      n = Math.max(1, Math.floor(n / 2));
    }
  }

  async #start(c: AuthorityCommand & { readonly op: "start" }): Promise<void> {
    if (this.#started) return this.#reject(c.id, "already-started");
    if (c.clock === "replay" && (c.mode !== "test" || c.chain !== "public-test-vectors")) {
      return this.#reject(c.id, "refused", "replay-test-vectors-only");
    }
    this.#started = true; // one chain per Authority: a failed start is never retried
    let source: PrepWorkerRoundSource;
    try {
      source = await PrepWorkerRoundSource.start({
        mode: c.mode,
        chain: c.chain,
        ...(c.chainLength === null ? {} : { chainLength: c.chainLength }),
        ...(c.vectorSalt === null ? {} : { vectorSalt: c.vectorSalt }),
      });
    } catch (error) {
      return this.#reject(c.id, "start-failed", reasonOf(error) ?? "source-failed");
    }
    if (this.#ended) {
      void source.terminate();
      return;
    }
    this.#source = source;
    let clock: MonotonicClock;
    if (c.clock === "replay") {
      this.#replayClock = new SimulatedClock(5_000_000_000n);
      clock = this.#replayClock;
    } else {
      clock = createMonotonicClock();
    }
    let scheduler: GlobalRoundScheduler;
    try {
      scheduler = GlobalRoundScheduler.create({
        clock,
        source,
        ...(c.eventCapacity === null ? {} : { eventCapacity: c.eventCapacity }),
      });
      scheduler.start();
    } catch (error) {
      void source.terminate();
      return this.#reject(c.id, "start-failed", reasonOf(error) ?? "scheduler-failed");
    }
    this.#scheduler = scheduler;
    this.#clockMode = c.clock;
    this.#result(c.id, "start", { state: scheduler.state, chain: scheduler.chain });
    if (c.clock === "replay") void this.#replay();
    else this.#schedule();
  }

  async #shutdown(id: number): Promise<void> {
    this.#stopLoop();
    try {
      this.#scheduler?.stop();
    } catch {
      // halted
    }
    this.#result(id, "shutdown", { state: "closed" });
    this.#ended = true;
    this.#queue.length = 0;
    this.#finish(AUTHORITY_EXIT.ok, EXIT_FLUSH_MS);
  }

  // ---- Clocks ---------------------------------------------------------------------------------

  /** The scheduler still needs its clock (running, or a release pending after the halt). */
  static #driven(s: GlobalRoundScheduler): boolean {
    return s.state !== "halted" || s.releasePending;
  }

  /** One poll of the real clock (a failure has already failed the scheduler closed). */
  #poll(): void {
    const s = this.#scheduler;
    if (s === null || !AuthorityHost.#driven(s)) return;
    try {
      s.poll();
    } catch {
      // the scheduler failed closed (halted); its log shows why
    }
  }

  #schedule(): void {
    if (this.#ended) return;
    const armed = hrtime();
    this.#loop = setTimeoutBound(() => {
      this.#loop = null;
      this.#observeLoop(armed);
      this.#poll();
      if (this.#scheduler !== null && AuthorityHost.#driven(this.#scheduler)) this.#schedule();
    }, POLL_INTERVAL_MS);
  }

  /** P8-4 PERF closure: the timer's lateness past POLL_INTERVAL_MS; periodic peak sampling. */
  #observeLoop(armed: bigint): void {
    try {
      const late = hrtime() - armed - POLL_INTERVAL_NS;
      this.#loopLateness.record(late > 0n ? late : 0n);
      this.#polls += 1;
      if (this.#polls % PEAK_SAMPLE_POLLS === 1) this.#samplePeaks();
    } catch {
      // diagnostic bookkeeping only
    }
  }

  #samplePeaks(): {
    rss: number;
    heapTotal: number;
    heapUsed: number;
    external: number;
    arrayBuffers: number;
  } {
    const m = memoryUsage();
    if (m.rss > this.#peakRss) this.#peakRss = m.rss;
    if (m.heapUsed > this.#peakHeapUsed) this.#peakHeapUsed = m.heapUsed;
    return m;
  }

  /** P8-4 PERF closure: one `diagnostics` section (aggregate numbers only; see protocol.ts). */
  #diagnostics(s: GlobalRoundScheduler, section: protocol.DiagnosticsSection): unknown {
    const d = s.perfDiagnostics();
    const histogram = (buckets: unknown) => ({ layout: protocol.HISTOGRAM_LAYOUT, buckets });
    if (section === "lag") return histogram(d.lagBuckets);
    if (section === "prep") return histogram(d.prepBuckets);
    if (section === "reveal") return histogram(d.revealBuckets);
    if (section === "loop") return histogram(this.#loopLateness.buckets());
    const m = this.#samplePeaks();
    const cpu = cpuUsage();
    const elu = eventLoopUtilization();
    const whole = (v: number) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
    return {
      state: s.state,
      tick: s.snapshot().tick,
      lag: d.lag,
      prep: d.prep,
      prepExcluded: d.prepExcluded,
      reveal: d.reveal,
      revealFailures: d.revealFailures,
      loop: this.#loopLateness.summary(),
      lagGuard: d.lagGuard,
      process: {
        uptimeMs: Math.max(0, uptime() * 1000),
        cpuUserUs: whole(cpu.user),
        cpuSystemUs: whole(cpu.system),
        rssBytes: whole(m.rss),
        heapTotalBytes: whole(m.heapTotal),
        heapUsedBytes: whole(m.heapUsed),
        externalBytes: whole(m.external),
        arrayBuffersBytes: whole(m.arrayBuffers),
        maxRssKiB: whole(resourceUsage().maxRSS),
        peakRssBytes: whole(this.#peakRss),
        peakHeapUsedBytes: whole(this.#peakHeapUsed),
        eluIdleMs: Math.max(0, elu.idle),
        eluActiveMs: Math.max(0, elu.active),
        eluUtilization: Math.max(0, elu.utilization),
        polls: this.#polls,
      },
    };
  }

  #stopLoop(): void {
    if (this.#loop !== null) clearTimeoutBound(this.#loop);
    this.#loop = null;
  }

  /** TEST-ONLY deterministic pacing of the public vector chain (see the file comment). */
  async #replay(): Promise<void> {
    const s = this.#scheduler!;
    const clock = this.#replayClock!;
    let waitingSince: bigint | null = null;
    // Outside a held reveal's release window, keep the existing bounded delivery wait.
    const awaiting = () =>
      (s.state !== "halted" && s.residency().next === "requested") ||
      s.revealResidency() === "requested";
    while (!this.#ended && AuthorityHost.#driven(s)) {
      const releasing = s.revealResidency() === "held";
      if (!releasing && awaiting()) {
        const now = hrtime();
        waitingSince ??= now;
        if (now - waitingSince < REPLAY_DELIVERY_LIMIT_NS) {
          await turn();
          continue;
        }
      }
      // Once a reveal has exhausted its real-time wait, drive it to its tick deadline.
      if (s.revealResidency() !== "requested") waitingSince = null;
      for (let i = 0; i < REPLAY_SLICE_TICKS && AuthorityHost.#driven(s); i++) {
        clock.advanceNs(NS_PER_TICK + 1n);
        try {
          s.poll();
        } catch {
          break; // failed closed: halted
        }
        // Serve commands at the release tick in both the fast and slow preparation cases.
        // The next script's admission deadline (E + 240) is still ahead when pacing resumes.
        if (releasing ? !s.releasePending : awaiting()) break;
      }
      await turn();
    }
  }

  // ---- Output ---------------------------------------------------------------------------------

  #send(frame: Uint8Array): void {
    if (this.#ended && !this.#closing) return;
    if (this.#channel.pending() > MAX_OUTBOUND_BUFFER_BYTES) {
      return this.fail("backpressure", AUTHORITY_EXIT.limits);
    }
    try {
      this.#channel.write(frame);
    } catch {
      this.fail(null, AUTHORITY_EXIT.channel);
    }
  }

  #closing = false;

  #result(id: number, op: protocol.AuthorityOp, result: Record<string, unknown>): void {
    const frame = encodeResult(id, op, result);
    if (frame === null) return this.fail("internal-error", AUTHORITY_EXIT.internal);
    this.#send(frame);
  }

  #reject(id: number, code: RejectionCode, reason: string | null = null): void {
    this.#rejections += 1;
    if (this.#rejections > MAX_REJECTED_COMMANDS) {
      return this.fail("too-many-rejections", AUTHORITY_EXIT.limits);
    }
    this.#send(encodeRejected(id, code, reason));
  }

  /** Closes the scheduler (bounded), ends the pipe and exits. */
  #finish(exitCode: number, flushMs: number): void {
    this.#closing = true;
    const exit = () => this.#exit(exitCode);
    const hard = setTimeoutBound(exit, CLOSE_LIMIT_MS);
    const done = () => {
      clearTimeoutBound(hard);
      try {
        this.#channel.end();
      } catch {
        // gone
      }
      setTimeoutBound(exit, flushMs);
    };
    const s = this.#scheduler;
    const closing = s !== null ? s.close() : (this.#source?.terminate() ?? Promise.resolve());
    closing.then(done, done);
  }
}

Object.freeze(AuthorityHost);
Object.freeze(AuthorityHost.prototype);
if (typeof module === "object" && module !== null) Object.freeze(module.exports);
