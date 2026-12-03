// IPC contract of the offline Isolated Authority Host (Stage 1). PLAY MONEY ONLY; OFFLINE
// DEVELOPMENT ONLY. Pure: no I/O, no Node built-in, no import. Used by the Authority (the trusted
// child process: authority-main.ts, host.ts) and by the development launcher / relay in the
// untrusted application process (launcher.ts). Not connected to the server's startup, HTTP routes
// or WebSocket gateway.
//
// Transport. Two one-way anonymous pipes inherited by the Authority: file descriptor 3 carries
// commands to it, file descriptor 4 its replies (no Node IPC channel, no socket, no port; one
// direction per pipe, because a Windows pipe inherited as a file descriptor holds a write while
// a read on the same handle is pending). Each frame is a 4-byte unsigned big-endian length L followed by L
// bytes of UTF-8 JSON. A frame toward the Authority is at most MAX_COMMAND_BYTES; a frame from it
// at most MAX_REPLY_BYTES. A decoder never buffers more than one frame's bound.
//
// Strictness. A frame's text must be the CANONICAL JSON of its object: `JSON.stringify(parsed)`
// equals the text exactly, so whitespace, duplicate keys, escaped look-alikes or reordered keys
// are refused; every object has exactly its fixed keys, in a fixed order (absent values are
// `null`, never a missing key).
//
// Commands (application → Authority): { v: 4, id, op, …arguments of op, in ARGUMENT_KEYS order }
//
//   start     mode, chain, clock, chainLength, vectorSalt, eventCapacity   (once per Authority)
//   snapshot  —                                  the public snapshot at the current tick
//   events    after, limit                       events with seq > after, oldest first (≤ limit)
//   reveal    round                              P8-4b-3: round's reveal status (read-only)
//   stop      —                                  owner stop (immediate halt)
//   drain     —                                  OD-18.10: planned drain (graceful halt)
//   shutdown  —                                  stop, close the worker, exit
//   diagnostics section                          P8-4 PERF: post-halt performance figures (read-only)
//
// `id` is a safe integer 1 … MAX_COMMAND_ID and must increase with every command. There is no
// command that carries a script, a seal, a seed, a salt, an outcome, a clock reading, a path or
// code, and no command that returns anything the scheduler's public API does not already expose
// at the current tick (snapshot, events, digest, the chain's public id, released reveals).
//
// Replies (Authority → application), keys in this order:
//
//   { v: 4, type: "ready" }                                    once, after the Authority's checks
//   { v: 4, type: "result", re: id, result: {…} }              per op, see RESULT_KEYS
//   { v: 4, type: "rejected", re: id, code, reason }           a refused command (no state change)
//   { v: 4, type: "fatal", code }                              the Authority fails closed and exits
//
// Version 2 (P8-4b-3, owner decisions RV-1 … RV-16; offline development only) adds the `reveal`
// op; relay and Authority move in lockstep (one manifest), and any version-1 frame is a malformed
// frame (`frame-invalid-version`, fatal) in both directions. `reveal` is a READ: it never makes
// the worker do anything (the Authority itself asks the worker after a round's end; core.ts). Its
// result { round, status, record } carries a record only once released (status `revealed`):
//
//   { schema: "aquadive.authority.reveal", version: 1, chainId, chainLength, fv, round,
//     chainIndex, seed, previousLink, salt }
//
// `status` is one of not-ended / pending / revealed / expired / unavailable, computed from public
// tick state only (a held and a merely requested round both read `not-ended`). A round outside
// 1 … chainLength is rejected (`invalid-round`). A record is validated strictly here, separately
// from the event and snapshot schemas (whose fields admit any 64-hex value).
//
// Version 3 (P8-4 PERF closure, PERF-2 / PERF-3; offline development only) adds the read-only
// `diagnostics` op; any version-1 or version-2 frame is now fatal (`frame-invalid-version`).
// `diagnostics` is answered ONLY once the scheduler is halted with no release pending (SD-9:
// no timing figure leaves the Authority while a round's outcome could still be hidden); before
// that it is rejected (`not-halted`). It carries only aggregate numbers — counts, exact min / max
// / sum, conservative percentiles and histogram buckets of the full-run tick lag, the worker
// end-to-end preparation latency of rounds that ENDED, the reveal latency and the host timer's
// lateness, LG-1 counters and the Authority process's CPU, memory and event-loop utilization;
// never a round number, an outcome, a seed, a script or a per-round time. `section` selects one
// part, so every reply stays below MAX_REPLY_BYTES (≤ 2,801 buckets per histogram):
//
//   summary   { state, tick, lag, prep, prepExcluded, reveal, revealFailures, loop, lagGuard,
//               process }                 (lag / prep / reveal / loop: LATENCY_SUMMARY_KEYS)
//   lag | prep | reveal | loop   { layout: "aquadive.latency-histogram.v1", buckets:
//               [[lowerUs, upperUs | null, count], …] }   (non-empty buckets, ascending)
//
// Version 4 (owner directive OD-18.10, Decision 1; offline / loopback development only) adds
// the `drain` op (no arguments; result { state }): the scheduler stops ADMITTING at the tick the
// command is processed, the active round plays to its normal end and its reveal is still
// released, then the scheduler halts gracefully with reason `owner-drained` (scheduler core.ts
// `drain`). It never interrupts a round, carries nothing, returns only the scheduler's public
// state word, and is idempotent: a halting or halted scheduler is left exactly as it is (a second
// drain emits no event). Any version-1, -2 or -3 frame is now fatal (`frame-invalid-version`).
//
// Failure classes. A malformed FRAME (length 0 or over the bound, invalid UTF-8, not canonical
// JSON, wrong envelope, version or id) is fatal: the Authority halts the scheduler, terminates the
// worker and exits — framing can no longer be trusted. A well-formed but invalid COMMAND (unknown
// op, wrong arguments, a non-increasing id, a command the state does not allow) is rejected and
// changes nothing; more than MAX_REJECTED_COMMANDS rejections, or more than MAX_QUEUED_COMMANDS
// commands waiting, are fatal.

/** 4 since OD-18.10 (the `drain` op); a version-1, -2 or -3 frame is fatal. */
export const AUTHORITY_PROTOCOL_VERSION = 4;
/** Largest command frame body (bytes). The largest valid command is far below it. */
export const MAX_COMMAND_BYTES = 1024;
/** Largest reply frame body (bytes). */
export const MAX_REPLY_BYTES = 131_072;
/** Most events in one `events` result. */
export const MAX_EVENTS_PER_BATCH = 256;
export const MAX_COMMAND_ID = 2_147_483_647;
/** Commands that may wait (one runs at a time); more is fatal. */
export const MAX_QUEUED_COMMANDS = 8;
/** Rejected commands the Authority tolerates over its lifetime; one more is fatal. */
export const MAX_REJECTED_COMMANDS = 8;
/** Bytes the Authority lets queue on the pipe toward the application; more is fatal. */
export const MAX_OUTBOUND_BUFFER_BYTES = 1_048_576;

/** Compiled locations (in the build) of the Authority's modules: all protected (integrity.ts). */
export const AUTHORITY_ENTRY_LOCATION = "server/src/authority/authority-main.js";
export const AUTHORITY_PROTECTED_FILES = Object.freeze([
  AUTHORITY_ENTRY_LOCATION,
  "server/src/authority/host.js",
  "server/src/authority/launcher.js",
  "server/src/authority/protocol.js",
] as const);

/** Process exit codes of the Authority (no other information leaves a failed Authority). */
export const AUTHORITY_EXIT = Object.freeze({
  /** Owner shutdown. */
  ok: 0,
  /** Launched without the fixed hardening (flags, environment, permission model, channel). */
  selfCheck: 64,
  /** The build does not match the trusted integrity manifest. */
  integrity: 65,
  /** The pipe to the application closed or failed (parent disconnect). */
  channel: 66,
  /** A malformed frame. */
  protocol: 67,
  /** Queue, rejection or backpressure bound exceeded. */
  limits: 68,
  /** An unexpected error inside the Authority. */
  internal: 70,
} as const);

/**
 * The Authority's Node flags, fixed (launcher and Authority compute the same list; the Authority
 * refuses to run with any other `process.execArgv`):
 *
 * - `--permission` (Node permission model): no child process, no file write, no native addon,
 *   no WASI, no inspector (it cannot be opened from inside); reads only below `packageRoot` (the
 *   build and the trusted manifest beside it);
 * - `--allow-worker`: the one preparation worker (fixed compiled entry, no eval);
 * - `--disable-sigusr1`: no inspector activation from outside (`process._debugProcess`);
 * - `--disallow-code-generation-from-strings`: no eval / new Function;
 * - `--no-addons`.
 */
export function authorityNodeFlags(packageRoot: string): readonly string[] {
  if (typeof packageRoot !== "string" || packageRoot.length === 0 || /[\0\r\n]/.test(packageRoot)) {
    throw new AuthorityError("invalid-argument", "invalid-root");
  }
  return Object.freeze([
    "--permission",
    `--allow-fs-read=${packageRoot}`,
    "--allow-worker",
    "--disable-sigusr1",
    "--disallow-code-generation-from-strings",
    "--no-addons",
  ]);
}

/**
 * The Authority's environment rule: NODE_ENV ("development" or "test") and nothing else that Node
 * reads — no NODE_OPTIONS, NODE_PATH, NODE_DEBUG, NODE_EXTRA_CA_CERTS, NODE_V8_COVERAGE, … (any
 * name starting with NODE_, case-insensitive). The operating system's own variables (Windows adds
 * SYSTEMROOT, PATH, … to every child) are not Node configuration and are allowed.
 */
export function isAuthorityEnvironment(env: Readonly<Record<string, string | undefined>>): boolean {
  const nodeEnv = env.NODE_ENV;
  if (nodeEnv !== "development" && nodeEnv !== "test") return false;
  for (const key of Object.keys(env)) {
    if (/^node_/i.test(key) && key !== "NODE_ENV") return false;
  }
  return true;
}

// ---- Errors -----------------------------------------------------------------------------------

export type AuthorityErrorCode =
  /** A malformed argument of a local call. */
  | "invalid-argument"
  /** The operation is not allowed in the current state. */
  | "invalid-state"
  /** A development-only component was asked to run in production. */
  | "development-only"
  /** A second relay in this process (one Authority per application process, never relaunched). */
  | "duplicate-instance"
  /** The Authority could not be started (`reason`: fixed code). */
  | "startup-failed"
  /** The Authority refused a command (`reason`: its rejection code). */
  | "rejected"
  /** The Authority failed closed (`reason`: its fatal code) or broke the protocol. */
  | "authority-failed"
  /** The Authority process exited or its pipe closed unexpectedly. */
  | "authority-lost"
  /** A frame broke the IPC contract (`reason`: fixed code). */
  | "protocol-violation"
  /** The event stream had a gap, a reordering or a digest mismatch. */
  | "sequence-gap"
  /** A reply did not arrive in time. */
  | "timeout"
  /** The relay was shut down. */
  | "closed";

const REASON = /^[a-z][a-z0-9-]{0,63}$/;

/** Fixed code and at most one fixed kebab-case reason. Never a value, digest, path or text. */
export class AuthorityError extends Error {
  readonly code: AuthorityErrorCode;
  readonly reason: string | null;

  constructor(code: AuthorityErrorCode, reason: unknown = null) {
    const fixed = typeof reason === "string" && REASON.test(reason) ? reason : null;
    super(fixed === null ? code : `${code}: ${fixed}`);
    this.name = "AuthorityError";
    this.code = code;
    this.reason = fixed;
  }
}

/** A frame-level violation (always fatal on the receiving side). */
class FrameError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "FrameError";
    this.code = code;
  }
}

export const isFrameError = (e: unknown): e is { readonly code: string } => e instanceof FrameError;

// ---- Framing ----------------------------------------------------------------------------------

/** One frame: 4-byte big-endian length, then the body. Refuses an empty or oversized body. */
export function encodeFrame(body: Uint8Array, maxBytes: number): Uint8Array {
  if (body.length === 0 || body.length > maxBytes) throw new FrameError("frame-too-large");
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length);
  out.set(body, 4);
  return out;
}

/**
 * Streaming frame decoder. `push` returns the complete bodies in the chunk, in order. A declared
 * length of 0 or above `maxBytes` throws at once (before any of the body is buffered); at most
 * one partial frame (≤ 4 + maxBytes bytes) is kept. Once it has thrown it stays failed.
 */
export class FrameDecoder {
  readonly maxBytes: number;
  #header = new Uint8Array(4);
  #headerFill = 0;
  #body: Uint8Array | null = null;
  #bodyFill = 0;
  #failed = false;

  constructor(maxBytes: number) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16 * 1024 * 1024) {
      throw new AuthorityError("invalid-argument", "invalid-bound");
    }
    this.maxBytes = maxBytes;
  }

  push(chunk: Uint8Array): Uint8Array[] {
    if (this.#failed) throw new FrameError("decoder-failed");
    const out: Uint8Array[] = [];
    let at = 0;
    try {
      while (at < chunk.length) {
        if (this.#body === null) {
          const take = Math.min(4 - this.#headerFill, chunk.length - at);
          this.#header.set(chunk.subarray(at, at + take), this.#headerFill);
          this.#headerFill += take;
          at += take;
          if (this.#headerFill < 4) break;
          const length = new DataView(this.#header.buffer).getUint32(0);
          this.#headerFill = 0;
          if (length === 0) throw new FrameError("frame-empty");
          if (length > this.maxBytes) throw new FrameError("frame-too-large");
          this.#body = new Uint8Array(length);
          this.#bodyFill = 0;
        }
        const body: Uint8Array = this.#body;
        const take = Math.min(body.length - this.#bodyFill, chunk.length - at);
        body.set(chunk.subarray(at, at + take), this.#bodyFill);
        this.#bodyFill += take;
        at += take;
        if (this.#bodyFill === body.length) {
          out.push(body);
          this.#body = null;
        }
      }
    } catch (error) {
      this.#failed = true;
      this.#body = null;
      throw error;
    }
    return out;
  }

  /** Bytes of an incomplete frame currently held. */
  get buffered(): number {
    return this.#body === null ? this.#headerFill : 4 + this.#bodyFill;
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Canonical text → parsed plain object (frame-level checks). */
function parseCanonical(body: Uint8Array): Record<string, unknown> {
  let text: string;
  try {
    text = decoder.decode(body);
  } catch {
    throw new FrameError("frame-invalid-utf8");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new FrameError("frame-invalid-json");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new FrameError("frame-not-object");
  }
  if (JSON.stringify(value) !== text) throw new FrameError("frame-not-canonical");
  return value as Record<string, unknown>;
}

const keysAre = (o: object, keys: readonly string[]): boolean => {
  const own = Object.keys(o);
  return own.length === keys.length && own.every((k, i) => k === keys[i]);
};
const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const HEX64 = /^[0-9a-f]{64}$/;
const SALT_HEX = /^(?:[0-9a-f]{2}){16,64}$/;
const WORD = /^[a-z][a-z0-9.-]{0,63}$/;
/** The largest chain (MAX_PREP_CHAIN_LENGTH), stated here so this contract stays pure. */
const MAX_CHAIN_LENGTH = 65_536;

// ---- Commands ---------------------------------------------------------------------------------

export type AuthorityOp =
  "start" | "snapshot" | "events" | "reveal" | "stop" | "drain" | "shutdown" | "diagnostics";

/** P8-4 PERF closure: the parts of a `diagnostics` answer. */
export type DiagnosticsSection = "summary" | "lag" | "prep" | "reveal" | "loop";
export const DIAGNOSTICS_SECTIONS: readonly DiagnosticsSection[] = Object.freeze([
  "summary",
  "lag",
  "prep",
  "reveal",
  "loop",
]);

export const ARGUMENT_KEYS: Readonly<Record<AuthorityOp, readonly string[]>> = Object.freeze({
  start: Object.freeze(["mode", "chain", "clock", "chainLength", "vectorSalt", "eventCapacity"]),
  snapshot: Object.freeze([]),
  events: Object.freeze(["after", "limit"]),
  reveal: Object.freeze(["round"]),
  stop: Object.freeze([]),
  drain: Object.freeze([]),
  shutdown: Object.freeze([]),
  diagnostics: Object.freeze(["section"]),
});

export interface StartArguments {
  readonly mode: "development" | "test";
  readonly chain: "random" | "public-test-vectors";
  /** `monotonic`: the Authority's real monotonic clock. `replay`: TEST ONLY, see host.ts. */
  readonly clock: "monotonic" | "replay";
  readonly chainLength: number | null;
  readonly vectorSalt: "A" | "B" | null;
  readonly eventCapacity: number | null;
}

export type AuthorityCommand =
  | ({ readonly id: number; readonly op: "start" } & StartArguments)
  | { readonly id: number; readonly op: "snapshot" | "stop" | "drain" | "shutdown" }
  | { readonly id: number; readonly op: "events"; readonly after: number; readonly limit: number }
  | { readonly id: number; readonly op: "reveal"; readonly round: number }
  | { readonly id: number; readonly op: "diagnostics"; readonly section: DiagnosticsSection };

/** A parsed frame: a command, or a well-formed frame whose command is refused (`code`). */
export type ParsedCommand =
  | { readonly ok: true; readonly command: AuthorityCommand }
  | { readonly ok: false; readonly id: number; readonly code: "unknown-op" | "invalid-arguments" };

/** Encodes a command (relay side); refuses anything the Authority would not accept. */
export function encodeCommand(command: AuthorityCommand): Uint8Array {
  const op = command.op;
  const keys = ARGUMENT_KEYS[op];
  if (keys === undefined) throw new AuthorityError("invalid-argument", "unknown-op");
  const o: Record<string, unknown> = { v: AUTHORITY_PROTOCOL_VERSION, id: command.id, op };
  for (const k of keys) o[k] = (command as unknown as Record<string, unknown>)[k];
  const body = encoder.encode(JSON.stringify(o));
  const parsed = parseCommand(body); // the relay sends nothing the Authority would refuse
  if (!parsed.ok) throw new AuthorityError("invalid-argument", parsed.code);
  return encodeFrame(body, MAX_COMMAND_BYTES);
}

/**
 * Parses one command body (Authority side). Throws a frame error (fatal) for a malformed frame;
 * returns `ok: false` for a well-formed frame with an unknown op or invalid arguments.
 */
export function parseCommand(body: Uint8Array): ParsedCommand {
  if (body.length > MAX_COMMAND_BYTES) throw new FrameError("frame-too-large");
  const o = parseCanonical(body);
  const keys = Object.keys(o);
  if (keys[0] !== "v" || keys[1] !== "id" || keys[2] !== "op") {
    throw new FrameError("frame-invalid-envelope");
  }
  if (o.v !== AUTHORITY_PROTOCOL_VERSION) throw new FrameError("frame-invalid-version");
  if (!isInt(o.id, 1, MAX_COMMAND_ID)) throw new FrameError("frame-invalid-id");
  const id = o.id;
  if (typeof o.op !== "string" || !Object.hasOwn(ARGUMENT_KEYS, o.op)) {
    return { ok: false, id, code: "unknown-op" };
  }
  const op = o.op as AuthorityOp;
  if (!keysAre(o, ["v", "id", "op", ...ARGUMENT_KEYS[op]])) {
    return { ok: false, id, code: "invalid-arguments" };
  }
  const bad = { ok: false, id, code: "invalid-arguments" } as const;
  switch (op) {
    case "start": {
      if (o.mode !== "development" && o.mode !== "test") return bad;
      if (o.chain !== "random" && o.chain !== "public-test-vectors") return bad;
      if (o.clock !== "monotonic" && o.clock !== "replay") return bad;
      if (o.chainLength !== null && !isInt(o.chainLength, 1, 65_536)) return bad;
      if (o.vectorSalt !== null && o.vectorSalt !== "A" && o.vectorSalt !== "B") return bad;
      if (o.eventCapacity !== null && !isInt(o.eventCapacity, 16, 65_536)) return bad;
      return {
        ok: true,
        command: Object.freeze({
          id,
          op,
          mode: o.mode,
          chain: o.chain,
          clock: o.clock,
          chainLength: o.chainLength as number | null,
          vectorSalt: o.vectorSalt as "A" | "B" | null,
          eventCapacity: o.eventCapacity as number | null,
        }),
      };
    }
    case "events":
      if (!isInt(o.after, 0, Number.MAX_SAFE_INTEGER)) return bad;
      if (!isInt(o.limit, 1, MAX_EVENTS_PER_BATCH)) return bad;
      return { ok: true, command: Object.freeze({ id, op, after: o.after, limit: o.limit }) };
    case "reveal":
      if (!isInt(o.round, 1, MAX_CHAIN_LENGTH)) return bad;
      return { ok: true, command: Object.freeze({ id, op, round: o.round }) };
    case "diagnostics":
      if (!DIAGNOSTICS_SECTIONS.includes(o.section as DiagnosticsSection)) return bad;
      return {
        ok: true,
        command: Object.freeze({ id, op, section: o.section as DiagnosticsSection }),
      };
    default:
      return { ok: true, command: Object.freeze({ id, op }) };
  }
}

// ---- Replies ----------------------------------------------------------------------------------

export type RejectionCode =
  | "unknown-op"
  | "invalid-arguments"
  | "id-not-increasing"
  | "not-started"
  | "already-started"
  | "refused"
  | "start-failed"
  | "invalid-cursor"
  | "events-unavailable"
  /** P8-4b-3: a reveal round beyond the chain's length. */
  | "invalid-round"
  /** P8-4 PERF closure: `diagnostics` before the scheduler halted (or with a release pending). */
  | "not-halted";

export const REJECTION_CODES: readonly RejectionCode[] = Object.freeze([
  "unknown-op",
  "invalid-arguments",
  "id-not-increasing",
  "not-started",
  "already-started",
  "refused",
  "start-failed",
  "invalid-cursor",
  "events-unavailable",
  "invalid-round",
  "not-halted",
]);

export type FatalCode =
  | "frame-too-large"
  | "frame-empty"
  | "frame-invalid"
  | "queue-overflow"
  | "too-many-rejections"
  | "backpressure"
  | "internal-error";

export const FATAL_CODES: readonly FatalCode[] = Object.freeze([
  "frame-too-large",
  "frame-empty",
  "frame-invalid",
  "queue-overflow",
  "too-many-rejections",
  "backpressure",
  "internal-error",
]);

/** The keys of each op's `result`, in order. */
export const RESULT_KEYS: Readonly<Record<AuthorityOp, readonly string[]>> = Object.freeze({
  start: Object.freeze(["state", "chain"]),
  snapshot: Object.freeze(["snapshot", "digest"]),
  events: Object.freeze(["tick", "lastSeq", "events", "more"]),
  reveal: Object.freeze(["round", "status", "record"]),
  stop: Object.freeze(["state"]),
  drain: Object.freeze(["state"]),
  shutdown: Object.freeze(["state"]),
  diagnostics: Object.freeze(["section", "data"]),
});

/** P8-4 PERF closure: the `diagnostics` shapes (see the file comment), keys in order. */
export const HISTOGRAM_LAYOUT = "aquadive.latency-histogram.v1";
export const HISTOGRAM_MAX_BUCKETS = 2801;
export const LATENCY_SUMMARY_KEYS: readonly string[] = Object.freeze([
  "count",
  "minNs",
  "maxNs",
  "sumNs",
  "p50Us",
  "p95Us",
  "p99Us",
  "p999Us",
  "invalid",
]);
export const DIAGNOSTICS_SUMMARY_KEYS: readonly string[] = Object.freeze([
  "state",
  "tick",
  "lag",
  "prep",
  "prepExcluded",
  "reveal",
  "revealFailures",
  "loop",
  "lagGuard",
  "process",
]);
export const LAG_GUARD_KEYS: readonly string[] = Object.freeze([
  "thresholdMs",
  "breaches",
  "alerts",
  "alertsDropped",
  "alertFailures",
]);
export const PROCESS_KEYS: readonly string[] = Object.freeze([
  "uptimeMs",
  "cpuUserUs",
  "cpuSystemUs",
  "rssBytes",
  "heapTotalBytes",
  "heapUsedBytes",
  "externalBytes",
  "arrayBuffersBytes",
  "maxRssKiB",
  "peakRssBytes",
  "peakHeapUsedBytes",
  "eluIdleMs",
  "eluActiveMs",
  "eluUtilization",
  "polls",
]);

/** P8-4b-3: the reveal statuses (= the scheduler core's; a test keeps them equal). */
export interface ReleasedRecord {
  readonly schema: typeof REVEAL_RECORD_SCHEMA;
  readonly version: 1;
  readonly chainId: string;
  readonly chainLength: number;
  readonly fv: 1;
  readonly round: number;
  readonly chainIndex: number;
  readonly seed: string;
  readonly previousLink: string;
  readonly salt: string;
}
export type AuthorityReveal = { readonly round: number } & (
  | { readonly status: "revealed"; readonly record: ReleasedRecord }
  | { readonly status: "not-ended" | "pending" | "expired" | "unavailable"; readonly record: null }
);
export const REVEAL_STATUSES: readonly string[] = Object.freeze([
  "not-ended",
  "pending",
  "revealed",
  "expired",
  "unavailable",
]);
/** P8-4b-3: a released reveal record's schema name and exact keys, in order. */
export const REVEAL_RECORD_SCHEMA = "aquadive.authority.reveal";
export const REVEAL_RECORD_KEYS: readonly string[] = Object.freeze([
  "schema",
  "version",
  "chainId",
  "chainLength",
  "fv",
  "round",
  "chainIndex",
  "seed",
  "previousLink",
  "salt",
]);

const reply = (o: Record<string, unknown>): Uint8Array =>
  encodeFrame(encoder.encode(JSON.stringify(o)), MAX_REPLY_BYTES);

export const encodeReady = (): Uint8Array =>
  reply({ v: AUTHORITY_PROTOCOL_VERSION, type: "ready" });
export const encodeFatal = (code: FatalCode): Uint8Array =>
  reply({ v: AUTHORITY_PROTOCOL_VERSION, type: "fatal", code });
export const encodeRejected = (re: number, code: RejectionCode, reason: string | null = null) =>
  reply({
    v: AUTHORITY_PROTOCOL_VERSION,
    type: "rejected",
    re,
    code,
    reason: reason !== null && REASON.test(reason) ? reason : null,
  });
/** A result frame, or null if it would exceed MAX_REPLY_BYTES (the caller sends fewer events). */
export function encodeResult(re: number, op: AuthorityOp, result: Record<string, unknown>) {
  const keys = RESULT_KEYS[op];
  const ordered: Record<string, unknown> = {};
  for (const k of keys) ordered[k] = result[k];
  const body = encoder.encode(
    JSON.stringify({ v: AUTHORITY_PROTOCOL_VERSION, type: "result", re, result: ordered }),
  );
  return body.length > MAX_REPLY_BYTES ? null : encodeFrame(body, MAX_REPLY_BYTES);
}

export type AuthorityReply =
  | { readonly type: "ready" }
  | { readonly type: "fatal"; readonly code: FatalCode }
  | {
      readonly type: "rejected";
      readonly re: number;
      readonly code: RejectionCode;
      readonly reason: string | null;
    }
  | { readonly type: "result"; readonly re: number; readonly result: Record<string, unknown> };

/**
 * Parses one reply body (relay side): the envelope, then — for a result — the op's result,
 * strictly (`op` is the command the relay is waiting for). Throws a frame error otherwise.
 */
export function parseReply(body: Uint8Array, op: AuthorityOp | null): AuthorityReply {
  if (body.length > MAX_REPLY_BYTES) throw new FrameError("frame-too-large");
  const o = parseCanonical(body);
  if (o.v !== AUTHORITY_PROTOCOL_VERSION) throw new FrameError("frame-invalid-version");
  switch (o.type) {
    case "ready":
      if (!keysAre(o, ["v", "type"])) break;
      return { type: "ready" };
    case "fatal":
      if (!keysAre(o, ["v", "type", "code"]) || !FATAL_CODES.includes(o.code as FatalCode)) break;
      return { type: "fatal", code: o.code as FatalCode };
    case "rejected":
      if (
        !keysAre(o, ["v", "type", "re", "code", "reason"]) ||
        !isInt(o.re, 1, MAX_COMMAND_ID) ||
        !REJECTION_CODES.includes(o.code as RejectionCode) ||
        !(o.reason === null || (typeof o.reason === "string" && REASON.test(o.reason)))
      ) {
        break;
      }
      return {
        type: "rejected",
        re: o.re,
        code: o.code as RejectionCode,
        reason: o.reason as string | null,
      };
    case "result":
      if (
        op === null ||
        !keysAre(o, ["v", "type", "re", "result"]) ||
        !isInt(o.re, 1, MAX_COMMAND_ID) ||
        !isPlain(o.result) ||
        !keysAre(o.result, RESULT_KEYS[op]) ||
        !validResult(op, o.result)
      ) {
        break;
      }
      return { type: "result", re: o.re, result: o.result };
  }
  throw new FrameError("frame-invalid-reply");
}

const STATES = ["created", "running", "halting", "halted"];

function validResult(op: AuthorityOp, r: Record<string, unknown>): boolean {
  switch (op) {
    case "start": {
      const c = r.chain;
      return (
        STATES.includes(r.state as string) &&
        isPlain(c) &&
        keysAre(c, ["chainId", "chainLength", "fv"]) &&
        typeof c.chainId === "string" &&
        HEX64.test(c.chainId) &&
        isInt(c.chainLength, 1, 65_536) &&
        isInt(c.fv, 1, 255)
      );
    }
    case "snapshot":
      return typeof r.digest === "string" && HEX64.test(r.digest) && isSnapshot(r.snapshot);
    case "events":
      return (
        isInt(r.tick, -1, Number.MAX_SAFE_INTEGER) &&
        isInt(r.lastSeq, 0, Number.MAX_SAFE_INTEGER) &&
        typeof r.more === "boolean" &&
        Array.isArray(r.events) &&
        r.events.length <= MAX_EVENTS_PER_BATCH &&
        r.events.every(isEvent)
      );
    case "reveal":
      return (
        isInt(r.round, 1, MAX_CHAIN_LENGTH) &&
        REVEAL_STATUSES.includes(r.status as string) &&
        (r.status === "revealed"
          ? isRevealRecord(r.record) && (r.record as Record<string, unknown>).round === r.round
          : r.record === null)
      );
    case "stop":
    case "drain":
      return STATES.includes(r.state as string);
    case "shutdown":
      return r.state === "closed";
    case "diagnostics":
      return isDiagnostics(r.section, r.data);
  }
}

const isCount = (v: unknown): boolean => isInt(v, 0, Number.MAX_SAFE_INTEGER);
const FLOAT_KEYS: readonly string[] = ["uptimeMs", "eluIdleMs", "eluActiveMs", "eluUtilization"];

/** P8-4 PERF closure: one latency summary of exactly its shape (LATENCY_SUMMARY_KEYS). */
function isLatencySummary(s: unknown): boolean {
  if (!isPlain(s) || !keysAre(s, LATENCY_SUMMARY_KEYS)) return false;
  if (!isCount(s.count) || !isCount(s.sumNs) || !isCount(s.invalid)) return false;
  const rest = [s.minNs, s.maxNs, s.p50Us, s.p95Us, s.p99Us, s.p999Us];
  return s.count === 0 ? rest.every((v) => v === null) : rest.every(isCount);
}

/** P8-4 PERF closure: a `diagnostics` result of exactly its section's shape. */
export function isDiagnostics(section: unknown, d: unknown): boolean {
  if (!DIAGNOSTICS_SECTIONS.includes(section as DiagnosticsSection) || !isPlain(d)) return false;
  if (section !== "summary") {
    if (!keysAre(d, ["layout", "buckets"]) || d.layout !== HISTOGRAM_LAYOUT) return false;
    const b = d.buckets;
    if (!Array.isArray(b) || b.length > HISTOGRAM_MAX_BUCKETS) return false;
    let last = -1;
    for (const x of b) {
      if (!Array.isArray(x) || x.length !== 3) return false;
      const [lo, hi, n] = x as unknown[];
      if (!isCount(lo) || (lo as number) <= last || !isInt(n, 1, Number.MAX_SAFE_INTEGER)) {
        return false;
      }
      if (!(hi === null || (isCount(hi) && (hi as number) > (lo as number)))) return false;
      last = lo as number;
    }
    return true;
  }
  if (!keysAre(d, DIAGNOSTICS_SUMMARY_KEYS) || d.state !== "halted") return false;
  if (!isInt(d.tick, -1, Number.MAX_SAFE_INTEGER)) return false;
  if (!isCount(d.prepExcluded) || !isCount(d.revealFailures)) return false;
  if (![d.lag, d.prep, d.reveal, d.loop].every(isLatencySummary)) return false;
  const g = d.lagGuard;
  if (!isPlain(g) || !keysAre(g, LAG_GUARD_KEYS) || !LAG_GUARD_KEYS.every((k) => isCount(g[k]))) {
    return false;
  }
  const p = d.process;
  if (!isPlain(p) || !keysAre(p, PROCESS_KEYS)) return false;
  return PROCESS_KEYS.every((k) =>
    FLOAT_KEYS.includes(k)
      ? typeof p[k] === "number" && Number.isFinite(p[k]) && (p[k] as number) >= 0
      : isCount(p[k]),
  );
}

/**
 * P8-4b-3: a released reveal record of exactly its shape (REVEAL_RECORD_KEYS, in order): the
 * schema, version 1, 64-hex chain id / seed / previous link, a 16 … 64-byte hex salt, and
 * round = chainIndex within the chain. Its chain link is checked by the relay (launcher.ts).
 */
export function isRevealRecord(r: unknown): boolean {
  return (
    isPlain(r) &&
    keysAre(r, REVEAL_RECORD_KEYS) &&
    r.schema === REVEAL_RECORD_SCHEMA &&
    r.version === 1 &&
    typeof r.chainId === "string" &&
    HEX64.test(r.chainId) &&
    isInt(r.chainLength, 1, MAX_CHAIN_LENGTH) &&
    r.fv === 1 &&
    isInt(r.round, 1, r.chainLength as number) &&
    r.chainIndex === r.round &&
    typeof r.seed === "string" &&
    HEX64.test(r.seed) &&
    typeof r.previousLink === "string" &&
    HEX64.test(r.previousLink) &&
    typeof r.salt === "string" &&
    SALT_HEX.test(r.salt)
  );
}

// ---- Public event and snapshot shapes (a copy of the scheduler's; a test keeps them equal) ----

/** The ordered type-specific fields of every event type (= scheduler events.ts EVENT_FIELDS). */
export const EVENT_SHAPES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "scheduler.started": Object.freeze(["firstOpeningTick"]),
  "round.admitted": Object.freeze(["roundId", "chainIndex"]),
  "round.betting": Object.freeze(["roundId", "closesAtTick"]),
  "round.dive": Object.freeze([]),
  "round.boost": Object.freeze([]),
  "round.crashed": Object.freeze(["crashAt", "endsAtTick"]),
  "round.impact": Object.freeze(["jackpot", "bonusAtTick"]),
  "round.bonus": Object.freeze(["closesAtTick"]),
  "round.chests": Object.freeze(["chests", "endsAtTick"]),
  "round.ended": Object.freeze(["outcome", "reveal"]),
  "source.failed": Object.freeze(["failure"]),
  "scheduler.halting": Object.freeze(["reason"]),
  "scheduler.halted": Object.freeze(["reason", "interruptedRound"]),
});

const isNum = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);
/** One public field value: null, a finite number, a fixed word or id, or ≤ 3 numbers. */
const isFieldValue = (v: unknown): boolean =>
  v === null ||
  isNum(v) ||
  (typeof v === "string" && (WORD.test(v) || HEX64.test(v))) ||
  (Array.isArray(v) && v.length <= 3 && v.every(isNum));

/** A public scheduler event of exactly its type's shape. */
export function isEvent(e: unknown): boolean {
  if (!isPlain(e) || typeof e.type !== "string" || !Object.hasOwn(EVENT_SHAPES, e.type)) {
    return false;
  }
  const fields = EVENT_SHAPES[e.type]!;
  if (!keysAre(e, ["seq", "tick", "type", "round", ...fields])) return false;
  if (!isInt(e.seq, 1, Number.MAX_SAFE_INTEGER) || !isInt(e.tick, 0, Number.MAX_SAFE_INTEGER)) {
    return false;
  }
  if (e.round !== null && !isInt(e.round, 1, Number.MAX_SAFE_INTEGER)) return false;
  return fields.every((f) =>
    f === "roundId" ? typeof e[f] === "string" && HEX64.test(e[f] as string) : isFieldValue(e[f]),
  );
}

const ROUND_KEYS = [
  "number",
  "roundId",
  "chainIndex",
  "openedAtTick",
  "bettingClosesAtTick",
  "phase",
  "phaseStartTick",
  "phaseEndsAtTick",
  "multiplier",
  "crashAt",
  "jackpot",
  "chests",
  "boosts",
  "reveal",
];

/** The scheduler's public snapshot (schema aquadive.scheduler.snapshot v1), exactly. */
export function isSnapshot(s: unknown): boolean {
  if (
    !isPlain(s) ||
    !keysAre(s, [
      "schema",
      "version",
      "state",
      "tick",
      "lastSeq",
      "lastRound",
      "round",
      "halting",
      "halted",
    ]) ||
    s.schema !== "aquadive.scheduler.snapshot" ||
    s.version !== 1 ||
    !STATES.includes(s.state as string) ||
    !isInt(s.tick, -1, Number.MAX_SAFE_INTEGER) ||
    !isInt(s.lastSeq, 0, Number.MAX_SAFE_INTEGER) ||
    !isInt(s.lastRound, 0, Number.MAX_SAFE_INTEGER)
  ) {
    return false;
  }
  const r = s.round;
  if (r !== null) {
    if (!isPlain(r) || !keysAre(r, ROUND_KEYS)) return false;
    if (typeof r.roundId !== "string" || !HEX64.test(r.roundId)) return false;
    for (const k of ROUND_KEYS) if (k !== "roundId" && !isFieldValue(r[k])) return false;
  }
  const h = s.halting;
  if (h !== null && !(isPlain(h) && keysAre(h, ["reason", "sinceTick"]) && isFieldValue(h.reason)))
    return false;
  const d = s.halted;
  if (
    d !== null &&
    !(isPlain(d) && keysAre(d, ["reason", "tick", "interruptedRound"]) && isFieldValue(d.reason))
  ) {
    return false;
  }
  return true;
}

// Nothing of this module can be replaced once it has loaded.
Object.freeze(AuthorityError);
Object.freeze(AuthorityError.prototype);
Object.freeze(FrameError);
Object.freeze(FrameError.prototype);
Object.freeze(FrameDecoder);
Object.freeze(FrameDecoder.prototype);
if (typeof module === "object" && module !== null) Object.freeze(module.exports);
