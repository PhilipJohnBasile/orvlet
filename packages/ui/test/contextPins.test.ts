// Row 1169: composer context pins. Pure model, send-time re-resolution and the real Tree-sitter
// boundary that makes a pinned declaration's bounds follow the edit.
// Run from packages/ui with: TSX_TSCONFIG_PATH=./tsconfig.json pnpm exec tsx --test test/contextPins.test.ts
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { TreeSitterEngine } from "@/file-editor/codemirror/treeSitterEngine.js";
import { bundledGrammarSources } from "@/file-editor/codemirror/treeSitterGrammarSources.js";
import { resolveSymbolAt, resolveSymbolByName } from "@/file-editor/codemirror/treeSitterSyntaxOutline.js";
import {
  CONTEXT_PIN_MAX,
  appendPinnedContext,
  contextPinDiagnosticsMention,
  contextPinLabel,
  contextPinStorageKey,
  parseContextPin,
  readContextPins,
  sanitizeContextPins,
  writeContextPins,
  type ContextPin,
} from "@/composer-pins/contextPins.js";
import { resolvePinnedContext } from "@/composer-pins/resolvePinnedContext.js";

const require = createRequire(import.meta.url);
const WS = "/var/folders/t/workspace/project";

function storage(): Pick<Storage, "getItem" | "setItem"> {
  const values = new Map<string, string>();
  return { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => void values.set(key, value) };
}

const symbolPin = (overrides: Partial<Extract<ContextPin, { kind: "symbol" }>> = {}): ContextPin => ({
  id: "pin-symbol",
  kind: "symbol",
  path: `${WS}/src/greet.ts`,
  name: "greet",
  declarationKind: "function",
  fromLine: 1,
  toLine: 3,
  ...overrides,
});

test("a pin is validated, keyed per workspace and deduplicated by its target", () => {
  const pins = sanitizeContextPins(
    [
      symbolPin(),
      symbolPin({ id: "pin-symbol-2" }),
      { id: "pin-outside", kind: "symbol", path: "/etc/passwd", name: "x", declarationKind: "function", fromLine: 1, toLine: 2 },
      { id: "pin-diag", kind: "diagnostics" },
      { id: "pin-diag-2", kind: "diagnostics" },
      { id: "pin-bad", kind: "testLog", command: 4, output: "" },
      null,
    ],
    WS,
  );
  assert.deepEqual(
    pins.map((pin) => contextPinLabel(pin)),
    ["function greet", "Diagnostics"],
  );
  assert.equal(
    parseContextPin({ id: "pin-bad-range", kind: "symbol", path: `${WS}/a.ts`, name: "a", fromLine: 5, toLine: 2 }, WS),
    null,
    "a reversed range is refused",
  );
  assert.equal(contextPinStorageKey(WS), `orvlet-context-pins:v1:${WS}`);
});

test("pins round-trip through storage, capped", () => {
  const store = storage();
  const many = Array.from({ length: CONTEXT_PIN_MAX + 5 }, (_, index) =>
    symbolPin({ id: `pin-${index}`, name: `symbol${index}`, fromLine: index + 1, toLine: index + 1 }),
  );
  writeContextPins(store, WS, WS, many);
  const read = readContextPins(store, WS, WS);
  assert.equal(read.length, CONTEXT_PIN_MAX);
  assert.equal(read[0]!.kind, "symbol");
  assert.deepEqual(readContextPins(store, "/var/folders/t/workspace/other", WS), [], "another workspace has no pins");
  assert.deepEqual(readContextPins({ getItem: () => "{not json" }, WS, WS), []);
});

test("a missing or outside-workspace pin is dropped instead of reaching the prompt", () => {
  assert.equal(parseContextPin({ id: "p", kind: "symbol", path: `${WS}/../x.ts`, name: "x", fromLine: 1, toLine: 1 }, WS), null);
  assert.equal(parseContextPin({ id: "p", kind: "diagnostics", path: "/etc" }, WS), null);
  assert.equal(contextPinDiagnosticsMention({ id: "p", kind: "diagnostics", path: `${WS}/src/a.ts` }, WS), "@diagnostics:src/a.ts");
  assert.equal(contextPinDiagnosticsMention({ id: "p", kind: "diagnostics" }, WS), "@diagnostics");
});

test("every send re-resolves the declaration's bounds, the test log and the diagnostics references", async () => {
  const pins: ContextPin[] = [
    symbolPin(),
    { id: "pin-test", kind: "testLog", command: "pnpm test", output: "old output" },
    { id: "pin-diag", kind: "diagnostics" },
  ];
  let source = "// moved down\nfunction greet() {\n  return 'hi';\n}\n";
  const resolved = await resolvePinnedContext(WS, pins, {
    readFile: async () => source,
    resolveSymbol: async ({ name }) =>
      name === "greet"
        ? { kind: "function", name, path: "", fromRow: 1, toRow: 3, from: 14, to: 44, code: "function greet() {\n  return 'hi';\n}" }
        : null,
    latestTestOutput: (command) => (command === "pnpm test" ? { output: "fresh output" } : null),
  });
  assert.match(resolved.body, /src\/greet\.ts:2-4 — function greet/u);
  assert.match(resolved.body, /fresh output/u);
  assert.doesNotMatch(resolved.body, /old output/u);
  assert.deepEqual(resolved.diagnosticsMentions, ["@diagnostics"]);
  assert.deepEqual(resolved.warnings, []);

  source = "// the declaration is gone\n";
  const gone = await resolvePinnedContext(WS, pins.slice(0, 2), {
    readFile: async () => source,
    resolveSymbol: async () => null,
    latestTestOutput: () => null,
  });
  assert.match(gone.body, /not found in the current text; last bounds 1-3/u);
  assert.match(gone.body, /old output/u, "the pinned test output is the fallback when no run is known");
  assert.equal(gone.warnings.length, 2);
});

test("the pinned context is appended below the user's text and omitted when empty", () => {
  assert.equal(appendPinnedContext("do it  \n", "### x"), "do it\n\n---\nPinned context (re-resolved when this message was sent):\n\n### x");
  assert.equal(appendPinnedContext("do it", "   "), "do it");
});

async function createEngine(): Promise<TreeSitterEngine> {
  const file = (name: string, path: string) => join(dirname(require.resolve(`${name}/package.json`)), path);
  const bytes = async (name: string, path: string) => new Uint8Array(await readFile(file(name, path)));
  const query = (name: string, path: string) => readFile(file(name, path), "utf8");
  return TreeSitterEngine.create(
    bundledGrammarSources(
      {
        javascript: () => bytes("tree-sitter-javascript", "tree-sitter-javascript.wasm"),
        typescript: () => bytes("tree-sitter-typescript", "tree-sitter-typescript.wasm"),
        tsx: () => bytes("tree-sitter-typescript", "tree-sitter-tsx.wasm"),
        html: () => bytes("tree-sitter-html", "tree-sitter-html.wasm"),
        css: () => bytes("tree-sitter-css", "tree-sitter-css.wasm"),
        json: () => bytes("tree-sitter-json", "tree-sitter-json.wasm"),
        python: () => bytes("tree-sitter-python", "tree-sitter-python.wasm"),
      },
      {
        javascriptHighlights: await query("tree-sitter-javascript", "queries/highlights.scm"),
        javascriptJsxHighlights: await query("tree-sitter-javascript", "queries/highlights-jsx.scm"),
        javascriptParamsHighlights: await query("tree-sitter-javascript", "queries/highlights-params.scm"),
        javascriptInjections: await query("tree-sitter-javascript", "queries/injections.scm"),
        typescriptHighlights: await query("tree-sitter-typescript", "queries/highlights.scm"),
        htmlHighlights: await query("tree-sitter-html", "queries/highlights.scm"),
        htmlInjections: await query("tree-sitter-html", "queries/injections.scm"),
        cssHighlights: await query("tree-sitter-css", "queries/highlights.scm"),
        jsonHighlights: await query("tree-sitter-json", "queries/highlights.scm"),
        pythonHighlights: await query("tree-sitter-python", "queries/highlights.scm"),
      },
    ),
  );
}

test("the AST boundary is the innermost declaration and follows the declaration after an edit", async () => {
  const engine = await createEngine();
  try {
    const before = "export const x = 1;\nexport function greet(name) {\n  return `hi ${name}`;\n}\n";
    const at = await resolveSymbolAt(engine, "typescript", before, 1);
    assert.equal(at?.name, "greet");
    assert.equal(at?.kind, "function");
    assert.equal(at?.fromRow, 1);
    assert.equal(at?.toRow, 3);
    assert.equal(at?.code, "function greet(name) {\n  return `hi ${name}`;\n}");

    const moved = `// a new header\n// another line\n\nexport const x = 1;\nexport function greet(name) {\n  return \`hi \${name}\`;\n}\n`;
    const after = await resolveSymbolByName(engine, "typescript", moved, "greet", at!.fromRow + 1);
    assert.equal(after?.fromRow, 4, "the declaration's bounds moved with the edit");
    assert.equal(after?.toRow, 6);
    assert.equal((await resolveSymbolByName(engine, "typescript", moved, "absent", 1)), null);
  } finally {
    // The engine holds no view or document here; the test process ends with the test.
  }
});
