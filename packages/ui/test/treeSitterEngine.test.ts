// Run from packages/ui with: pnpm exec tsx --test test/treeSitterEngine.test.ts
// The file editor's Tree-sitter worker engine (specs/file-editor.md, "Syntax highlighting") with the
// real bundled grammar WASMs and upstream queries.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { TreeSitterEngine } from "@/file-editor/codemirror/treeSitterEngine.js";
import { bundledGrammarSources } from "@/file-editor/codemirror/treeSitterGrammarSources.js";
import { CAPTURE_NAMES, captureStyleIndex, NO_STYLE, treeSitterLanguageForFileName, type TreeSitterLanguageId } from "@/file-editor/codemirror/treeSitterLanguages.js";
import { parseTreeSitterRequest, parseTreeSitterResponse } from "@/file-editor/codemirror/treeSitterProtocol.js";

const require = createRequire(import.meta.url);
const packageDir = (name: string) => dirname(require.resolve(`${name}/package.json`));
const file = (name: string, path: string) => join(packageDir(name), path);
const bytes = async (name: string, path: string) => new Uint8Array(await readFile(file(name, path)));
const text = (name: string, path: string) => readFile(file(name, path), "utf8");

const WASM: Record<TreeSitterLanguageId, [string, string]> = {
  javascript: ["tree-sitter-javascript", "tree-sitter-javascript.wasm"],
  typescript: ["tree-sitter-typescript", "tree-sitter-typescript.wasm"],
  tsx: ["tree-sitter-typescript", "tree-sitter-tsx.wasm"],
  html: ["tree-sitter-html", "tree-sitter-html.wasm"],
  css: ["tree-sitter-css", "tree-sitter-css.wasm"],
  json: ["tree-sitter-json", "tree-sitter-json.wasm"],
  python: ["tree-sitter-python", "tree-sitter-python.wasm"],
};

async function createEngine(): Promise<TreeSitterEngine> {
  const wasm = Object.fromEntries(
    Object.entries(WASM).map(([id, [name, path]]) => [id, () => bytes(name, path)]),
  ) as Record<TreeSitterLanguageId, () => Promise<Uint8Array>>;
  const sources = bundledGrammarSources(wasm, {
    javascriptHighlights: await text("tree-sitter-javascript", "queries/highlights.scm"),
    javascriptJsxHighlights: await text("tree-sitter-javascript", "queries/highlights-jsx.scm"),
    javascriptParamsHighlights: await text("tree-sitter-javascript", "queries/highlights-params.scm"),
    javascriptInjections: await text("tree-sitter-javascript", "queries/injections.scm"),
    typescriptHighlights: await text("tree-sitter-typescript", "queries/highlights.scm"),
    htmlHighlights: await text("tree-sitter-html", "queries/highlights.scm"),
    htmlInjections: await text("tree-sitter-html", "queries/injections.scm"),
    cssHighlights: await text("tree-sitter-css", "queries/highlights.scm"),
    jsonHighlights: await text("tree-sitter-json", "queries/highlights.scm"),
    pythonHighlights: await text("tree-sitter-python", "queries/highlights.scm"),
  });
  return TreeSitterEngine.create(sources);
}

const enginePromise = createEngine();

/** Spans as `text → capture name` for readable assertions. */
function describe(source: string, spans: Uint32Array): Array<[string, string]> {
  const result: Array<[string, string]> = [];
  for (let index = 0; index < spans.length; index += 3) {
    result.push([source.slice(spans[index]!, spans[index + 1]!), CAPTURE_NAMES[spans[index + 2]!]!]);
  }
  return result;
}

function styleOf(source: string, spans: Uint32Array, needle: string): string[] {
  return describe(source, spans)
    .filter(([span]) => span === needle)
    .map(([, name]) => name);
}

async function highlight(languageId: TreeSitterLanguageId, source: string, docId = languageId) {
  const engine = await enginePromise;
  await engine.open(docId, languageId, source, 1);
  const spans = await engine.highlight(docId, 0, source.length);
  return { engine, spans };
}

test("every bundled grammar loads, compiles its queries and has no embedded JavaScript", async () => {
  const engine = await enginePromise;
  for (const [id, [name, path]] of Object.entries(WASM) as Array<[TreeSitterLanguageId, [string, string]]>) {
    const grammar = await engine.grammar(id);
    assert.ok(grammar.highlights.captureNames.length > 0, `${id} has highlight captures`);
    assert.ok(grammar.folds, `${id} has a fold query`);
    // web-tree-sitter evaluates JavaScript only for EM_ASM / EM_JS code in a grammar; the CSP blocks eval.
    const exports = WebAssembly.Module.exports(new WebAssembly.Module(await bytes(name, path))).map((entry) => entry.name);
    assert.deepEqual(exports.filter((entry) => /em_asm|em_js/iu.test(entry)), [], `${id} embeds no JavaScript`);
  }
});

test("JavaScript highlighting uses the upstream captures with the later pattern winning", async () => {
  const source = "import fs from 'fs';\nfunction greet(name) {\n  // say hi\n  return console.log(`hi ${name}`, 42, true);\n}\n";
  const { spans } = await highlight("javascript", source);
  assert.deepEqual(styleOf(source, spans, "function"), ["keyword"]);
  assert.deepEqual(styleOf(source, spans, "greet"), ["function"]);
  assert.deepEqual(styleOf(source, spans, "// say hi"), ["comment"]);
  assert.deepEqual(styleOf(source, spans, "'fs'"), ["string"]);
  assert.deepEqual(styleOf(source, spans, "42"), ["number"]);
  assert.deepEqual(styleOf(source, spans, "true"), ["constant.builtin"]);
  assert.deepEqual(styleOf(source, spans, "log"), ["function.method"]);
  assert.deepEqual(styleOf(source, spans, "console"), ["variable.builtin"]);
  // Spans are sorted by position.
  for (let index = 3; index < spans.length; index += 3) assert.ok(spans[index]! >= spans[index - 3]!);
});

test("TypeScript, CSS, JSON and Python highlight real code", async () => {
  const ts = "interface Point { x: number }\nconst p: Point = { x: 1 };\n";
  const tsSpans = (await highlight("typescript", ts)).spans;
  assert.deepEqual(styleOf(ts, tsSpans, "interface"), ["keyword"]);
  assert.ok(styleOf(ts, tsSpans, "number").includes("type.builtin"));

  const css = ".card { color: #ff0000; margin: 4px; }\n";
  const cssSpans = (await highlight("css", css)).spans;
  assert.deepEqual(styleOf(css, cssSpans, "card"), ["property"]);
  assert.deepEqual(styleOf(css, cssSpans, "color"), ["property"]);
  assert.deepEqual(styleOf(css, cssSpans, "px"), ["type"]);

  const json = '{ "name": "orvlet", "count": 3, "ok": null }';
  const jsonSpans = (await highlight("json", json)).spans;
  assert.deepEqual(styleOf(json, jsonSpans, '"name"'), ["string.special.key"]);
  assert.deepEqual(styleOf(json, jsonSpans, '"orvlet"'), ["string"]);
  assert.deepEqual(styleOf(json, jsonSpans, "null"), ["constant.builtin"]);

  const python = "def add(a, b):\n    return a + b\n";
  const pySpans = (await highlight("python", python)).spans;
  assert.deepEqual(styleOf(python, pySpans, "def"), ["keyword"]);
  assert.deepEqual(styleOf(python, pySpans, "add"), ["function"]);
});

test("HTML injects JavaScript into <script> and CSS into <style>", async () => {
  const html = "<html><style>body { color: red; }</style><script>const answer = 42;</script></html>";
  const { spans } = await highlight("html", html);
  assert.deepEqual(styleOf(html, spans, "html"), ["tag", "tag"]);
  assert.deepEqual(styleOf(html, spans, "body"), ["tag"], "CSS tag selector inside <style>");
  assert.deepEqual(styleOf(html, spans, "color"), ["property"], "CSS property inside <style>");
  assert.deepEqual(styleOf(html, spans, "const"), ["keyword"], "JavaScript keyword inside <script>");
  assert.deepEqual(styleOf(html, spans, "42"), ["number"], "JavaScript number inside <script>");
});

test("tagged JavaScript templates inject HTML and CSS", async () => {
  const source = "const view = html`<div class=\"a\">x</div>`;\nconst style = css`p { margin: 0; }`;\n";
  const { spans } = await highlight("javascript", source, "templates");
  assert.ok(styleOf(source, spans, "div").includes("tag"));
  assert.ok(styleOf(source, spans, "margin").includes("property"));
});

test("incremental edits give the same spans as a fresh parse, and a lost edit asks for a resync", async () => {
  const engine = await enginePromise;
  const before = "let a = 1;\nlet b = 2;\n";
  await engine.open("incremental", "javascript", before, 1);
  // Replace "1" with "'one'" and append a function; changes are ascending in the old document.
  const changes: Array<[number, number, string]> = [
    [8, 9, "'one'"],
    [before.length, before.length, "function f() {}\n"],
  ];
  let after = before;
  for (const [from, to, insert] of [...changes].reverse()) after = after.slice(0, from) + insert + after.slice(to);
  assert.equal(await engine.edit("incremental", 2, 1, changes, after.length), "ok");
  const incremental = await engine.highlight("incremental", 0, after.length);
  await engine.open("fresh", "javascript", after, 1);
  const fresh = await engine.highlight("fresh", 0, after.length);
  assert.deepEqual([...incremental], [...fresh]);
  assert.deepEqual(styleOf(after, incremental, "'one'"), ["string"]);
  assert.equal(await engine.edit("incremental", 3, 2, [[0, 0, "x"]], after.length), "resync", "length mismatch");
  assert.equal(await engine.edit("incremental", 4, 1, [[0, 0, "x"]], after.length + 1), "resync", "stale base version");
});

test("fold ranges start at the end of the first line and keep the closing bracket visible", async () => {
  const engine = await enginePromise;
  const source = "function f() {\n  return [\n    1,\n  ];\n}\n";
  await engine.open("folds", "javascript", source, 1);
  const folds = await engine.folds("folds");
  const pairs: Array<[number, number]> = [];
  for (let index = 0; index < folds.length; index += 2) pairs.push([folds[index]!, folds[index + 1]!]);
  assert.deepEqual(pairs, [
    [source.indexOf("\n"), source.lastIndexOf("}")],
    [source.indexOf("\n", source.indexOf("[")), source.indexOf("];")],
  ]);
  const python = "def f():\n    x = 1\n    return x\n";
  await engine.open("pyfolds", "python", python, 1);
  const pyFolds = await engine.folds("pyfolds");
  assert.deepEqual([...pyFolds], [python.indexOf("\n"), python.length - 1]);
});

test("capture names resolve to their longest listed parent", () => {
  assert.equal(CAPTURE_NAMES[captureStyleIndex("function.method.call")], "function.method");
  assert.equal(CAPTURE_NAMES[captureStyleIndex("keyword.return")], "keyword.return");
  assert.equal(CAPTURE_NAMES[captureStyleIndex("keyword.coroutine")], "keyword");
  assert.equal(captureStyleIndex("_name"), NO_STYLE);
  assert.equal(captureStyleIndex("nonsense"), NO_STYLE);
  assert.equal(treeSitterLanguageForFileName("/a/b/App.tsx"), "tsx");
  assert.equal(treeSitterLanguageForFileName("index.HTML"), "html");
  assert.equal(treeSitterLanguageForFileName("Makefile"), null);
  assert.equal(treeSitterLanguageForFileName("notes.md"), null);
});

test("protocol validators reject malformed messages in both directions", () => {
  assert.equal(parseTreeSitterRequest({ type: "open", docId: "d", languageId: "cobol", text: "", version: 0 }), null);
  assert.equal(parseTreeSitterRequest({ type: "edit", docId: "d", version: 2, baseVersion: 1, changes: [[5, 3, ""]], length: 1 }), null);
  assert.equal(parseTreeSitterRequest({ type: "edit", docId: "d", version: 2, baseVersion: 1, changes: [[4, 6, ""], [1, 2, ""]], length: 1 }), null);
  assert.equal(parseTreeSitterRequest({ type: "highlight", docId: "d", version: 1, from: 9, to: 3 }), null);
  assert.equal(parseTreeSitterRequest({ type: "eval", code: "1" }), null);
  assert.deepEqual(parseTreeSitterRequest({ type: "close", docId: "d" }), { type: "close", docId: "d" });
  assert.equal(parseTreeSitterResponse({ type: "highlights", docId: "d", version: 1, from: 0, to: 1, spans: [0, 1, 2] }), null);
  assert.equal(parseTreeSitterResponse({ type: "highlights", docId: "d", version: 1, from: 0, to: 1, spans: new Uint32Array(4) }), null);
  assert.ok(parseTreeSitterResponse({ type: "folds", docId: "d", version: 1, ranges: new Uint32Array(2) }));
  assert.equal(parseTreeSitterResponse({ type: "failed", message: 3 }), null);
});

test("listDocumentSymbols extracts hierarchical declarations from real TypeScript and Python ASTs", async () => {
  const { listDocumentSymbols } = await import("../src/file-editor/codemirror/treeSitterSyntaxOutline.js");
  const engine = await enginePromise;
  const ts = [
    "interface User { id: string }",
    "class Store {",
    "  getUser(id: string) {",
    "    return id;",
    "  }",
    "}",
    "export function boot() {}",
  ].join("\n");
  const tsSymbols = await listDocumentSymbols(engine, "typescript", ts);
  assert.deepEqual(tsSymbols, [
    { kind: "interface", name: "User", line: 1, column: 1 },
    { kind: "class", name: "Store", line: 2, column: 1 },
    { kind: "method", name: "getUser", container: "class Store", line: 3, column: 3 },
    { kind: "function", name: "boot", line: 7, column: 8 },
  ]);

  const py = "class Worker:\n    def run(self):\n        return 1\n";
  const pySymbols = await listDocumentSymbols(engine, "python", py);
  assert.deepEqual(pySymbols, [
    { kind: "class", name: "Worker", line: 1, column: 1 },
    { kind: "function", name: "run", container: "class Worker", line: 2, column: 5 },
  ]);
});
