// E0 Classic preservation baseline: the Classic / Endless mode import boundary (TEST ONLY).
//
// Reserved Endless module roots (empty at E0; nothing is implemented there):
//   src/endless/ · server/src/endless/ · server/engine-endless/
//
// Rules, checked over src/, server/src/, server/engine/, server/engine-endless/, server/test/
// and server/scripts/ with the TypeScript parser (comments and strings never count):
//   B1  An Endless module never reaches a Classic-specific implementation — directly, through an
//       alias (`@/…`), a relative path, a `.js`-style specifier, a barrel, a re-export, a dynamic
//       `import()`, `require()`, an `import("…").T` type, a `vi.mock()` or a
//       `new URL("…", import.meta.url)` worker/asset reference — and not transitively through
//       any other module (a non-Endless shim that re-exports Classic code is followed).
//       Classic-specific: src/engine/domain/outcomes.ts, src/engine/state-machine.ts,
//       src/engine/simulation.ts (outcomes, state machine, simulation), src/seeded-round/**,
//       server/engine/** (the Classic engine bundle and its sealed seeded-round runner) and
//       server/src/round/** (the Classic RoundScript). Type-only imports count as well. Since the
//       `@/engine` barrel re-exports the state machine and the simulation, it is Classic too.
//   B2  No module outside the Endless roots imports an Endless module (Classic never depends on
//       Endless), by any of the forms above. Paths are compared case-insensitively.
//   B3  An Endless module uses no import()/require() whose target is not a literal (unverifiable).
//   B4  Non-literal loaders in production code (outside tests and probes) are exactly the pinned
//       set, so a new opaque loader cannot reach Endless unseen.
// E0 introduces no shared API: what Endless may import is decided in a later, owner-approved
// milestone, which must amend this test explicitly.
//
// Every rule has violation fixtures (virtual files analysed with the real repository). Fixture
// sources are assembled by helper functions, so no import statement appears in this file's text
// (the repository's text-scanning isolation tests read it too).
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCAN_ROOTS = [
  "src",
  "server/src",
  "server/engine",
  "server/engine-endless",
  "server/test",
  "server/scripts",
];
const SOURCE_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SKIP_DIRS = new Set(["node_modules", "dist", ".output", ".vite", ".tanstack"]);

export const ENDLESS_ROOTS = ["src/endless/", "server/src/endless/", "server/engine-endless/"];
const CLASSIC_FILES = [
  "src/engine/domain/outcomes.ts",
  "src/engine/state-machine.ts",
  "src/engine/simulation.ts",
];
const CLASSIC_DIRS = ["src/seeded-round/", "server/engine/", "server/src/round/"];

/** B4: the production non-literal loaders at E0 (repo-relative path → count). */
const PINNED_OPAQUE_PRODUCTION: Readonly<Record<string, number>> = {
  // require(path) and require.resolve(path) of the fixed engine bundle location
  "server/src/round/engine-runtime.ts": 2,
};

const lower = (p: string) => p.toLowerCase();
const isEndless = (rel: string) => ENDLESS_ROOTS.some((r) => lower(rel).startsWith(r));
const isClassicSpecific = (rel: string) =>
  CLASSIC_FILES.includes(lower(rel)) || CLASSIC_DIRS.some((d) => lower(rel).startsWith(d));
const isTestOrProbe = (rel: string) =>
  /\.test\.[cm]?[jt]sx?$/.test(rel) ||
  rel.startsWith("server/test/") ||
  /(^|\/)test\//.test(rel) ||
  /-probe\.[cm]?js$/.test(rel);

type EdgeKind =
  | "import"
  | "import type"
  | "export from"
  | "import()"
  | "require()"
  | "import = require()"
  | "import(…) type"
  | "vi.mock()"
  | "new URL()";
interface Edge {
  readonly kind: EdgeKind;
  readonly spec: string;
  readonly line: number;
}
interface Parsed {
  readonly edges: readonly Edge[];
  /** Non-literal import()/require() calls (B3, B4). */
  readonly opaque: readonly { readonly kind: EdgeKind; readonly line: number }[];
}

function scriptKind(rel: string): ts.ScriptKind {
  if (rel.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (rel.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(rel)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

const literalText = (node: ts.Node | undefined): string | null =>
  node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;

const MOCK_CALLS = new Set(["mock", "doMock", "unmock", "doUnmock", "importActual", "importMock"]);

const parseCache = new Map<string, { text: string; parsed: Parsed }>();

export function parseModuleEdges(rel: string, text: string): Parsed {
  const hit = parseCache.get(rel);
  if (hit && hit.text === text) return hit.parsed;
  const parsed = parseUncached(rel, text);
  parseCache.set(rel, { text, parsed });
  return parsed;
}

function parseUncached(rel: string, text: string): Parsed {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKind(rel));
  const edges: Edge[] = [];
  const opaque: { kind: EdgeKind; line: number }[] = [];
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const add = (kind: EdgeKind, spec: string, n: ts.Node) =>
    edges.push({ kind, spec, line: lineOf(n) });
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const spec = literalText(node.moduleSpecifier);
      const typeOnly = node.importClause?.isTypeOnly === true;
      if (spec !== null) add(typeOnly ? "import type" : "import", spec, node);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const spec = literalText(node.moduleSpecifier);
      if (spec !== null) add("export from", spec, node);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      const spec = literalText(node.moduleReference.expression);
      if (spec !== null) add("import = require()", spec, node);
    } else if (ts.isImportTypeNode(node)) {
      const arg = node.argument;
      if (ts.isLiteralTypeNode(arg)) {
        const spec = literalText(arg.literal);
        if (spec !== null) add("import(…) type", spec, node);
      }
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const first = node.arguments[0];
      let kind: EdgeKind | null = null;
      if (callee.kind === ts.SyntaxKind.ImportKeyword) kind = "import()";
      else if (ts.isIdentifier(callee) && callee.text === "require") kind = "require()";
      else if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === "require" &&
        callee.name.text === "resolve"
      ) {
        kind = "require()";
      } else if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        (callee.expression.text === "vi" || callee.expression.text === "jest") &&
        MOCK_CALLS.has(callee.name.text)
      ) {
        const spec = literalText(first);
        if (spec !== null) add("vi.mock()", spec, node);
      }
      if (kind !== null) {
        const spec = literalText(first);
        if (spec !== null) add(kind, spec, node);
        else opaque.push({ kind, line: lineOf(node) });
      }
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "URL" &&
      node.arguments?.length === 2 &&
      ts.isPropertyAccessExpression(node.arguments[1]) &&
      ts.isMetaProperty(node.arguments[1].expression)
    ) {
      const spec = literalText(node.arguments[0]);
      if (spec !== null) add("new URL()", spec, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { edges, opaque };
}

const REPO_POSIX = REPO.split(sep).join("/");
const RESOLVE_EXT = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const JS_TO_TS: [RegExp, string[]][] = [
  [/\.js$/, [".ts", ".tsx"]],
  [/\.jsx$/, [".tsx"]],
  [/\.mjs$/, [".mts"]],
  [/\.cjs$/, [".cts"]],
];

/**
 * Resolves a specifier the way the toolchains here do (Vite/Vitest `@/*` alias, TypeScript
 * bundler/node10 resolution, Node CommonJS): to a repo-relative file when one exists in `files`,
 * else to the normalized repo-relative target (still classified), or null for a package.
 */
export function resolveSpecifier(
  fromRel: string,
  spec: string,
  files: ReadonlyMap<string, unknown>,
): string | null {
  const bare = spec.replace(/[?#].*$/, "").replace(/\\/g, "/");
  let target: string;
  if (bare.startsWith("@/")) target = `src/${bare.slice(2)}`;
  else if (bare.startsWith("./") || bare.startsWith("../") || bare === "." || bare === "..") {
    target = posix.join(posix.dirname(fromRel), bare);
  } else if (/^(file:\/\/\/)?[a-zA-Z]:\//.test(bare) || bare.startsWith("/")) {
    const abs = bare.replace(/^file:\/\/\//, "");
    if (!lower(abs).startsWith(lower(REPO_POSIX) + "/")) return null;
    target = abs.slice(REPO_POSIX.length + 1);
  } else return null;
  target = posix.normalize(target).replace(/\/$/, "");
  if (target.startsWith("..")) return null;
  const has = (p: string) => files.has(lower(p));
  for (const ext of RESOLVE_EXT) if (has(target + ext)) return target + ext;
  for (const [re, exts] of JS_TO_TS) {
    if (re.test(target))
      for (const e of exts) if (has(target.replace(re, e))) return target.replace(re, e);
  }
  for (const ext of RESOLVE_EXT.slice(1))
    if (has(`${target}/index${ext}`)) return `${target}/index${ext}`;
  return target;
}

function walk(dirRel: string, out: string[]): void {
  let names: string[];
  try {
    names = readdirSync(join(REPO, dirRel));
  } catch {
    return; // a reserved root that does not exist yet
  }
  for (const name of names) {
    if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
    const rel = `${dirRel}/${name}`;
    if (statSync(join(REPO, rel)).isDirectory()) walk(rel, out);
    else if (SOURCE_EXT.test(name)) out.push(rel);
  }
}

/** The repository's modules in scope: lower-cased rel path → { rel, text }. */
function repoModules(): Map<string, { rel: string; text: string }> {
  const rels: string[] = [];
  for (const root of SCAN_ROOTS) walk(root, rels);
  return new Map(
    rels.map((rel) => [lower(rel), { rel, text: readFileSync(join(REPO, rel), "utf8") }]),
  );
}

export interface Violation {
  readonly rule: "B1" | "B2" | "B3" | "B4";
  readonly file: string;
  readonly line: number;
  readonly detail: string;
}

/** Analyses `modules` (lower-cased rel → { rel, text }) against B1–B4. */
export function analyse(modules: ReadonlyMap<string, { rel: string; text: string }>): {
  violations: Violation[];
  endlessModules: string[];
  edgeCount: number;
} {
  const parsed = new Map<string, Parsed & { rel: string }>();
  for (const [key, m] of modules)
    parsed.set(key, { rel: m.rel, ...parseModuleEdges(m.rel, m.text) });
  const violations: Violation[] = [];
  const resolved = new Map<string, { edge: Edge; target: string }[]>();
  let edgeCount = 0;
  for (const [key, p] of parsed) {
    const list: { edge: Edge; target: string }[] = [];
    for (const edge of p.edges) {
      const target = resolveSpecifier(p.rel, edge.spec, modules);
      edgeCount++;
      if (target !== null) list.push({ edge, target });
    }
    resolved.set(key, list);
  }

  const opaqueProduction: Record<string, number> = {};
  for (const [key, p] of parsed) {
    const endless = isEndless(p.rel);
    // B2: Classic (everything outside the Endless roots) never imports Endless.
    if (!endless) {
      for (const { edge, target } of resolved.get(key) ?? []) {
        if (isEndless(target)) {
          violations.push({
            rule: "B2",
            file: p.rel,
            line: edge.line,
            detail: `${edge.kind} "${edge.spec}" → ${target}`,
          });
        }
      }
      if (!isTestOrProbe(p.rel) && p.opaque.length > 0) opaqueProduction[p.rel] = p.opaque.length;
      continue;
    }
    // B3: no unverifiable loader inside Endless.
    for (const o of p.opaque) {
      violations.push({ rule: "B3", file: p.rel, line: o.line, detail: `non-literal ${o.kind}` });
    }
    // B1: breadth-first over everything the Endless module reaches.
    // One violation per Classic-specific target (the shortest chain to it).
    const seen = new Set<string>([key]);
    const reported = new Set<string>();
    const queue: { key: string; chain: string[] }[] = [{ key, chain: [p.rel] }];
    while (queue.length > 0) {
      const { key: at, chain } = queue.shift()!;
      for (const { edge, target } of resolved.get(at) ?? []) {
        const path = [...chain, `${edge.kind} "${edge.spec}" → ${target}`];
        if (isClassicSpecific(target)) {
          if (reported.has(lower(target))) continue;
          reported.add(lower(target));
          violations.push({
            rule: "B1",
            file: p.rel,
            line: chain.length === 1 ? edge.line : 0,
            detail: path.join(" ⇒ "),
          });
          continue;
        }
        const next = lower(target);
        if (modules.has(next) && !seen.has(next)) {
          seen.add(next);
          queue.push({ key: next, chain: path });
        }
      }
    }
  }
  // B4: production non-literal loaders are exactly the pinned set.
  for (const [file, n] of Object.entries(opaqueProduction)) {
    if (PINNED_OPAQUE_PRODUCTION[file] !== n) {
      violations.push({
        rule: "B4",
        file,
        line: 0,
        detail: `${n} non-literal loader(s), pinned ${PINNED_OPAQUE_PRODUCTION[file] ?? 0}`,
      });
    }
  }
  for (const file of Object.keys(PINNED_OPAQUE_PRODUCTION)) {
    if (!(file in opaqueProduction) && modules.has(lower(file))) {
      violations.push({ rule: "B4", file, line: 0, detail: "pinned non-literal loader is gone" });
    }
  }
  const endlessModules = [...parsed.values()].filter((p) => isEndless(p.rel)).map((p) => p.rel);
  return { violations, endlessModules, edgeCount };
}

// ---- fixtures: source text assembled from parts (no import statement in this file's text) ----
const q = (s: string) => JSON.stringify(s);
const IMPORT = (spec: string, what = "{ x }") => `import ${what} from ${q(spec)};\n`;
const IMPORT_TYPE = (spec: string) => `import type { T } from ${q(spec)};\n`;
const SIDE_EFFECT = (spec: string) => `import ${q(spec)};\n`;
const EXPORT_STAR = (spec: string) => `export * from ${q(spec)};\n`;
const EXPORT_AS = (spec: string) => `export { DiveSimulation as Sim } from ${q(spec)};\n`;
const DYNAMIC = (spec: string) => `export const load = () => import(${q(spec)});\n`;
const DYNAMIC_TEMPLATE = (spec: string) => `export const load = () => import(\`${spec}\`);\n`;
const REQUIRE = (spec: string) => `const m = require(${q(spec)});\nmodule.exports = m;\n`;
const TYPE_QUERY = (spec: string) => `export type T = import(${q(spec)}).X;\n`;
const MOCK = (spec: string) => `vi.mock(${q(spec)});\n`;
const WORKER = (spec: string) => `new Worker(new URL(${q(spec)}, import.meta.url));\n`;
const SEEDED = ["seeded", "round"].join("-");

const withFixtures = (fixtures: Record<string, string>) => {
  const modules = new Map(base);
  for (const [rel, text] of Object.entries(fixtures)) modules.set(lower(rel), { rel, text });
  return analyse(modules);
};
/** The distinct "rule file" pairs reported for the fixtures, sorted. */
const rulesFor = (fixtures: Record<string, string>) =>
  [...new Set(withFixtures(fixtures).violations.map((v) => `${v.rule} ${v.file}`))].sort();

const base = repoModules();

describe("E0 mode boundary: the real repository", () => {
  const result = analyse(base);

  it("scans the whole scope (sanity: the module graph is not empty)", () => {
    expect(base.size).toBeGreaterThan(300);
    expect(result.edgeCount).toBeGreaterThan(1000);
    // The Classic-specific files exist where the rules expect them.
    for (const f of CLASSIC_FILES) expect(base.has(f), f).toBe(true);
  });

  it("has no violation of B1–B4", () => {
    expect(result.violations).toEqual([]);
  });

  it("the reserved Endless roots hold no module yet (E0 implements no Endless code)", () => {
    expect(result.endlessModules).toEqual([]);
  });

  it("the parser finds the real Classic edges (positive control)", () => {
    const sm = must(base.get("src/engine/game-engine.ts"));
    const edges = parseModuleEdges(sm.rel, sm.text).edges.map((e) =>
      resolveSpecifier(sm.rel, e.spec, base),
    );
    expect(edges).toContain("src/engine/state-machine.ts");
    expect(edges).toContain("src/engine/simulation.ts");
    expect(edges).toContain("src/shared/world.ts");
  });
});

function must<T>(x: T | undefined): T {
  if (x === undefined) throw new Error("missing");
  return x;
}

describe("E0 mode boundary: violation fixtures (each must be detected)", () => {
  it.each([
    ["alias import", "src/endless/a.ts", IMPORT("@/engine/simulation")],
    ["relative import", "src/endless/a.ts", SIDE_EFFECT("../engine/state-machine")],
    ["type-only import", "src/endless/a.ts", IMPORT_TYPE("@/engine/domain/outcomes")],
    [
      "`.js` specifier from the server",
      "server/src/endless/a.ts",
      IMPORT("../../../src/engine/simulation.js"),
    ],
    ["re-export *", "src/endless/a.ts", EXPORT_STAR("@/engine/state-machine")],
    ["renamed re-export", "src/endless/a.ts", EXPORT_AS("@/engine/simulation")],
    ["dynamic import()", "src/endless/a.ts", DYNAMIC("@/engine/simulation")],
    ["template-literal import()", "src/endless/a.ts", DYNAMIC_TEMPLATE("@/engine/domain/outcomes")],
    [
      "require() from the Endless bundle",
      "server/engine-endless/a.cjs",
      REQUIRE("../../src/engine/state-machine"),
    ],
    ["import(…) type query", "src/endless/a.ts", TYPE_QUERY("@/engine/simulation")],
    ["vi.mock() in an Endless test", "src/endless/a.test.ts", MOCK("@/engine/simulation")],
    ["worker URL", "src/endless/a.ts", WORKER("../engine/simulation.ts")],
    ["the @/engine barrel (re-exports the state machine)", "src/endless/a.ts", IMPORT("@/engine")],
    ["the seeded-round barrel", "src/endless/a.ts", IMPORT(`@/${SEEDED}`)],
    ["a seeded-round module", "src/endless/a.ts", IMPORT(`@/${SEEDED}/seeded-round`)],
    [
      "the Classic engine bundle source",
      "server/engine-endless/a.ts",
      IMPORT("../engine/round-runner"),
    ],
    ["the Classic RoundScript", "server/src/endless/a.ts", IMPORT("../round/round-script")],
    ["mixed-case path", "src/endless/a.ts", IMPORT("@/Engine/Simulation")],
    [
      "path traversal through the Endless root",
      "src/endless/a.ts",
      IMPORT("@/endless/../engine/simulation"),
    ],
    [
      "absolute repository path",
      "src/endless/a.ts",
      IMPORT(`${REPO_POSIX}/src/engine/simulation.ts`),
    ],
  ])("B1 %s", (_, file, text) => {
    expect(rulesFor({ [file]: text })).toEqual([`B1 ${file}`]);
  });

  it("B1 through the @/engine barrel names each Classic-specific module it reaches", () => {
    const targets = withFixtures({ "src/endless/a.ts": IMPORT("@/engine") })
      .violations.map((v) => v.detail.split(" → ").pop())
      .sort();
    expect(targets).toEqual([
      "src/engine/domain/outcomes.ts",
      "src/engine/simulation.ts",
      "src/engine/state-machine.ts",
    ]);
  });

  it("B1 is transitive: a non-Endless shim that re-exports Classic code is followed", () => {
    const result = withFixtures({
      "src/lib/e0-shim.ts": EXPORT_STAR("@/engine/simulation"),
      "src/endless/a.ts": IMPORT("@/lib/e0-shim"),
    });
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toMatchObject({ rule: "B1", file: "src/endless/a.ts" });
    expect(result.violations[0].detail).toContain("src/lib/e0-shim.ts");
    expect(result.violations[0].detail).toContain("src/engine/simulation.ts");
  });

  it("B1 is transitive through another Endless module and through two shims", () => {
    expect(
      rulesFor({
        "src/lib/e0-shim-a.ts": EXPORT_STAR("./e0-shim-b"),
        "src/lib/e0-shim-b.ts": IMPORT("../engine/state-machine"),
        "src/endless/a.ts": IMPORT("./b"),
        "src/endless/b.ts": IMPORT("@/lib/e0-shim-a"),
      }).sort(),
    ).toEqual(["B1 src/endless/a.ts", "B1 src/endless/b.ts"]);
  });

  it.each([
    ["alias import", "src/ui/e0-x.ts", IMPORT("@/endless/core")],
    ["relative import", "src/engine/e0-x.ts", IMPORT("../endless/core")],
    ["type-only import", "src/rendering/e0-x.ts", IMPORT_TYPE("@/endless/types")],
    ["re-export", "src/shared/e0-x.ts", EXPORT_STAR("@/endless/core")],
    ["dynamic import()", "server/src/e0-x.ts", DYNAMIC("./endless/core")],
    ["require()", "server/engine/e0-x.cjs", REQUIRE("../engine-endless/entry")],
    ["import(…) type query", "src/ui/e0-x.ts", TYPE_QUERY("@/endless/core")],
    ["vi.mock() in a Classic test", "src/ui/e0-x.test.ts", MOCK("@/endless/core")],
    ["worker URL", "src/ui/e0-x.ts", WORKER("../endless/worker.ts")],
    ["mixed-case path", "src/ui/e0-x.ts", IMPORT("@/Endless/Core")],
    ["path traversal", "src/ui/e0-x.ts", IMPORT("@/engine/../endless/core")],
    ["server test", "server/test/e0-x.test.ts", IMPORT("../src/endless/core")],
  ])("B2 Classic importing Endless: %s", (_, file, text) => {
    expect(rulesFor({ [file]: text, "src/endless/core.ts": "export const x = 1;\n" })).toEqual([
      `B2 ${file}`,
    ]);
  });

  it("B3 an Endless module may not use a non-literal import() or require()", () => {
    expect(
      rulesFor({
        "src/endless/a.ts": "export const load = (name: string) => import(name);\n",
        "server/engine-endless/b.cjs": "module.exports = (p) => require(p);\n",
      }).sort(),
    ).toEqual(["B3 server/engine-endless/b.cjs", "B3 src/endless/a.ts"]);
  });

  it("B4 a new non-literal loader in Classic production code is reported", () => {
    expect(
      rulesFor({ "src/ui/e0-loader.ts": "export const load = (n: string) => import(n);\n" }),
    ).toEqual(["B4 src/ui/e0-loader.ts"]);
    // Tests and probes may load compiled build outputs by computed path.
    expect(
      rulesFor({ "src/ui/e0-loader.test.ts": "export const load = (n: string) => import(n);\n" }),
    ).toEqual([]);
  });

  it("no false positive: comments, strings and permitted imports are not violations", () => {
    const text = [
      `// ${IMPORT("@/engine/simulation").trim()}`,
      `/* ${EXPORT_STAR("@/engine/state-machine").trim()} */`,
      `export const s = ${q(IMPORT("@/engine/simulation").trim())};`,
      IMPORT("@/shared/world", "{ CHAIN_MAX_DEPTH }"),
      IMPORT("./util"),
      IMPORT("zod", "{ z }"),
      SIDE_EFFECT("node:fs"),
    ].join("\n");
    expect(rulesFor({ "src/endless/a.ts": text, "src/endless/util.ts": "export {};\n" })).toEqual(
      [],
    );
  });
});
