// Isolated Authority Host (Stage 1) source boundaries. PLAY MONEY ONLY; offline only.
//
// - src/authority/ holds exactly its four modules; protocol.ts imports nothing (pure).
// - The trusted side (authority-main.ts, host.ts) imports only the scheduler, the integrity and
//   protected-file lists, the fairness crypto and node:net / node:path.
// - The application side (launcher.ts) imports only node:child_process, node:crypto, node:path
//   and the protocol: never the scheduler, source, controller, worker, round or fairness code.
// - Nothing in the startup, HTTP routes, gateway, operations code or the frontend reaches it.
// - No dynamic code, no module loading by name, no network listener, no file write; one process
//   spawn (the launcher's), with an explicit environment, no shell, and the fixed entry.
// - No reply carries the scheduler's internal residency diagnostics.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SERVER = fileURLToPath(new URL("../..", import.meta.url));
const SRC = join(SERVER, "src");
const DIR = join(SRC, "authority");
const REPO_SRC = resolve(SERVER, "..", "src");
const own = (m: string) => join(DIR, `${m}.ts`);

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === "node_modules" ? [] : walk(p);
    return /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
const specifiers = (file: string) =>
  [
    ...readFileSync(file, "utf8").matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g),
  ].map((m) => m[1]!);
const resolveImport = (from: string, spec: string): string | null => {
  const target = resolve(dirname(from), spec);
  for (const c of [target, `${target}.ts`, join(target, "index.ts")]) {
    if (c.endsWith(".ts") && existsSync(c)) return c;
  }
  return null;
};
const closure = (entry: string): Set<string> => {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of specifiers(file)) {
      if (!spec.startsWith(".")) continue;
      const t = resolveImport(file, spec);
      if (t !== null && t.startsWith(SRC + sep)) queue.push(t);
    }
  }
  return seen;
};
const code = (file: string) =>
  readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
const rel = (f: string) => relative(SERVER, f).split(sep).join("/");

// R-1b requires each new immutable handoff to remain protected independently, even when a
// later parser also copies or freezes the same data. Exercise the runtime values in the
// protocol and lookup tests, and check these individual sites for the removal matrix.
const revealFreezes: Record<string, string[]> = {
  "authority/launcher": [
    "VECTOR_SALTS = Object.freeze(",
    "this.#chain = Object.freeze({ ...chain })",
    "Object.freeze(record);",
    "return Object.freeze(lookup);",
  ],
  "authority/protocol": [
    'reveal: Object.freeze(["round"])',
    'reveal: Object.freeze(["round", "status", "record"])',
    "command: Object.freeze({ id, op, round: o.round })",
    "REVEAL_STATUSES: readonly string[] = Object.freeze(",
    "REVEAL_RECORD_KEYS: readonly string[] = Object.freeze(",
  ],
  "prep/controller": ["pending.resolve( Object.freeze({ chainIndex: message.chainIndex,"],
  "prep/protocol": [
    "REVEAL_FAILURE_CODES = Object.freeze(",
    'Object.freeze({ type: "reveal-next" })',
    "Object.freeze({ ...v }) as unknown as RevealedMessage",
    "Object.freeze({ ...v }) as unknown as RevealFailedMessage",
  ],
  "scheduler/core": [
    "REVEAL_LOOKUP_STATUSES: readonly RevealLookupStatus[] = Object.freeze(",
    "return Object.freeze({ round, status, record })",
    "p.record = Object.freeze(",
    'Object.freeze({ type: "reveal", roundNumber: n })',
  ],
  "scheduler/source": ["const input: RevealInput = Object.freeze("],
};

it.each(Object.entries(revealFreezes))("preserves the reveal freezes in %s", (file, sites) => {
  const src = code(join(SRC, file + ".ts")).replace(/\s+/g, " ");
  for (const site of sites) expect(src, file).toContain(site);
});

it("uses the controller reveal method and fault getter captured at module load", () => {
  const src = code(join(SRC, "scheduler", "source.ts"));
  expect(src).toContain("const controllerRevealNext = Controller.prototype.revealNext;");
  expect(src).toContain("Reflect.apply(controllerRevealNext, this.#controller, [])");
  expect(src).toMatch(
    /const controllerRevealFault = Object\.getOwnPropertyDescriptor\(\s*Controller\.prototype,\s*"revealProtocolFailed",?\s*\)!\.get!/,
  );
  expect(src).toContain("Reflect.apply(controllerRevealFault, source.#controller, [])");
});

// These checks inspect the protected source as data. They cover individual guard removals
// that a second independent guard could otherwise mask in a black-box disclosure test.
it("the core requests disclosure only at a deferred end, before opening the next round", () => {
  const core = code(join(SRC, "scheduler", "core.ts"));
  expect(core.match(/this\.#scheduleReveal\(/g)).toHaveLength(1);
  expect(core).toMatch(
    /case "ended":[^}]+\{ outcome: fact\.outcome, reveal: a\.reveal \}\);\s*this\.#lastEnded = n;\s*if \(a\.reveal === "deferred"\) this\.#scheduleReveal\(n, g\);/,
  );
  const end = core.indexOf("this.#emitFact(a, g, fact)");
  expect(end).toBeGreaterThan(0);
  expect(core.indexOf("this.#open(g)")).toBeGreaterThan(end);
});

it("release requires the public tick gate and the source verifies both sides of the chain link", () => {
  const core = code(join(SRC, "scheduler", "core.ts"));
  expect(core).toMatch(/if \(p === null \|\| g < p\.releaseTick\) return;/);
  expect(core).toContain("releaseTick: g + REVEAL_RELEASE_TICKS");
  const source = code(join(SRC, "scheduler", "source.ts"));
  expect(source).toMatch(
    /record\.previousLink === this\.#lastLink &&\s*bytesToHex\(sha256\(this\.#hash, hexToBytes\(record\.seed\)\)\) === record\.previousLink/,
  );
});

// The lookup command can call the public reader and send its result or an argument rejection.
// Check every call in its branch so moving scheduler work into IPC fails even if logs still match.
it("the reveal command can only look up public state and reply", () => {
  const host = code(own("host"));
  const branch = host.match(/if \(c\.op === "reveal"\) \{([\s\S]*?)\n\s*\}/)?.[1];
  expect(branch).toBeDefined();
  expect([...branch!.matchAll(/(?:this\.#|\bs\.)(\w+)\(/g)].map((m) => m[1])).toEqual([
    "reject",
    "reveal",
    "result",
  ]);
  expect(host.indexOf('if (c.op === "reveal")')).toBeLessThan(
    host.indexOf('if (this.#clockMode === "monotonic") this.#poll()'),
  );
});

describe("src/authority/ contents and imports", () => {
  it("holds exactly the four modules", () => {
    expect(readdirSync(DIR).sort()).toEqual([
      "authority-main.ts",
      "host.ts",
      "launcher.ts",
      "protocol.ts",
    ]);
  });

  it("imports only what each side may use", () => {
    const allowed: Record<string, { readonly rel: string[]; readonly node: string[] }> = {
      protocol: { rel: [], node: [] },
      host: {
        rel: [
          join(SRC, "scheduler", "scheduler.ts"),
          join(SRC, "scheduler", "source.ts"),
          join(SRC, "scheduler", "clock.ts"),
          join(SRC, "scheduler", "events.ts"),
          join(SRC, "scheduler", "lag-guard.ts"), // P8-4 PERF closure: the timer-lateness histogram
          own("protocol"),
        ],
        node: [],
      },
      "authority-main": {
        rel: [
          join(SRC, "fairness", "crypto-node.ts"),
          join(SRC, "prep", "protocol.ts"),
          join(SRC, "round", "engine-runtime.ts"),
          join(SRC, "round", "integrity.ts"),
          join(SRC, "scheduler", "source.ts"),
          own("host"),
          own("protocol"),
        ],
        node: ["node:net", "node:path"],
      },
      launcher: {
        rel: [own("protocol")],
        node: ["node:child_process", "node:crypto", "node:path", "node:stream"],
      },
    };
    for (const [m, a] of Object.entries(allowed)) {
      for (const spec of specifiers(own(m))) {
        if (spec.startsWith("."))
          expect(a.rel, `${m}: ${spec}`).toContain(resolveImport(own(m), spec));
        else expect(a.node, `${m}: ${spec}`).toContain(spec);
      }
    }
    expect(specifiers(own("protocol"))).toEqual([]);
  });

  it("the launcher (application side) never reaches any trusted module", () => {
    const reached = closure(own("launcher"));
    expect([...reached].map(rel).sort()).toEqual([
      "src/authority/launcher.ts",
      "src/authority/protocol.ts",
    ]);
    // (Its event-log digest domain string names the scheduler; no module path does.)
    expect(code(own("launcher"))).not.toMatch(
      /\/scheduler\/|\/prep\/|\/round\/|\/fairness|PrepWorker|RoundScript|SealedRound|sealed/,
    );
  });

  it("no dynamic code, no loading by name, no listener, no file write; one fixed spawn", () => {
    for (const m of ["protocol", "host", "authority-main", "launcher"]) {
      const source = code(own(m));
      expect(source, m).not.toMatch(
        /\beval\s*\(|new\s+Function\b|\bimport\s*\(|\brequire\s*\(|createServer|\.listen\(|node:(?:http|https|dgram|fs|cluster|worker_threads|inspector|vm)|\bnew Worker\b|\bfetch\s*\(|WebSocket|fastify|writeFile|appendFile/,
      );
      expect(/\bspawn\s*\(/.test(source), m).toBe(m === "launcher");
      expect(/process\.env/.test(source), m).toBe(m === "launcher" || m === "authority-main");
      expect(/residency\(\)/.test(source), m).toBe(m === "host");
    }
    const launcher = code(own("launcher"));
    expect(launcher.match(/\bspawn\s*\(/g)).toHaveLength(1);
    expect(launcher).toContain('const ENTRY = "authority-main.js";');
    expect(launcher).toContain('stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],');
    expect(launcher).toContain("shell: false,");
    expect(launcher).toContain("env: { ...spec.env },");
    expect(launcher).toContain(
      'env: Object.freeze({ NODE_ENV: nodeEnv === "test" ? "test" : "development" }),',
    );
    // The host's replay pacing is the only use of residency(); no reply is built from it.
    const host = code(own("host"));
    for (const line of host.split("\n").filter((l) => /residency\(\)/.test(l))) {
      expect(line).toMatch(/\.next === "requested"/);
    }
  });
});

describe("nothing reaches the Authority", () => {
  it("the startup, HTTP routes, gateway and operations code never reach src/authority/", () => {
    const entries = [join(SRC, "main.ts"), join(SRC, "app.ts")];
    const reached = new Set(entries.flatMap((e) => [...closure(e)]));
    expect(reached.size).toBeGreaterThan(10);
    for (const file of reached) expect(file.startsWith(DIR + sep), rel(file)).toBe(false);
    for (const file of walk(SRC)) {
      if (file.startsWith(DIR + sep)) continue;
      for (const spec of specifiers(file)) {
        expect(spec, rel(file)).not.toMatch(/(^|\/)authority(\/|$)/);
      }
    }
  });

  it("the frontend (repository src/) never references the Authority", () => {
    for (const file of walk(REPO_SRC)) {
      expect(
        /server\/src\/authority|AuthorityRelay|AuthorityHost/.test(readFileSync(file, "utf8")),
        file,
      ).toBe(false);
    }
  });
});
