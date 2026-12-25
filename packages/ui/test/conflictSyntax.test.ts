// Run from packages/ui with: pnpm exec tsx --test test/conflictSyntax.test.ts
// Syntax-aware conflict analysis (specs/merge-conflicts.md) on a real conflicted file: a real Git
// merge, the Host's conflict reader, and real Tree-sitter parses with the bundled grammars.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { TreeSitterEngine } from "@/file-editor/codemirror/treeSitterEngine.js";
import { bundledGrammarSources } from "@/file-editor/codemirror/treeSitterGrammarSources.js";
import { outlineSyntax } from "@/file-editor/codemirror/treeSitterSyntaxOutline.js";
import { parseTreeSitterRequest, parseTreeSitterResponse } from "@/file-editor/codemirror/treeSitterProtocol.js";
import { buildConflictSyntaxTexts, classifyConflictSyntax, previewResolution } from "@/GitPane/conflictSyntax.js";
import { createGitService } from "../../services/src/git/gitService.js";
import {
  commitFiles,
  git,
  initRepo,
  makeTempDir,
  useFixtureGitEnvironment,
} from "../../services/test/fixtures/gitRepoFixture.js";

const require = createRequire(import.meta.url);
const file = (name: string, path: string) => join(dirname(require.resolve(`${name}/package.json`)), path);
const bytes = async (name: string, path: string) => new Uint8Array(await readFile(file(name, path)));

async function createEngine(): Promise<TreeSitterEngine> {
  const load = (name: string, path: string) => () => bytes(name, path);
  const query = (name: string, path: string) => readFile(file(name, path), "utf8");
  return TreeSitterEngine.create(
    bundledGrammarSources(
      {
        javascript: load("tree-sitter-javascript", "tree-sitter-javascript.wasm"),
        typescript: load("tree-sitter-typescript", "tree-sitter-typescript.wasm"),
        tsx: load("tree-sitter-typescript", "tree-sitter-tsx.wasm"),
        html: load("tree-sitter-html", "tree-sitter-html.wasm"),
        css: load("tree-sitter-css", "tree-sitter-css.wasm"),
        json: load("tree-sitter-json", "tree-sitter-json.wasm"),
        python: load("tree-sitter-python", "tree-sitter-python.wasm"),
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

const MIDDLE = [
  "export function farewell(name) {",
  "  const text = 'Bye ' + name;",
  "  console.log(text);",
  "  return text;",
  "}",
  "",
  "export const VERSION = 1;",
  "",
].join("\n");

test("a real merge conflict is classified by declaration and each resolution is parsed", async () => {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-conflict-syntax-");
  try {
    const repo = await initRepo(`${temp.path}/repo`);
    await git(repo, "config", "merge.conflictStyle", "diff3");
    const base = `export function greet(name) {\n  return "Hello " + name;\n}\n\n${MIDDLE}`;
    await commitFiles(repo, "base", { "src/greet.js": base });
    await git(repo, "switch", "-q", "-c", "incoming");
    await commitFiles(repo, "incoming", {
      "src/greet.js": `export async function greet(name) {\n  return "Hello " + (await name);\n}\n\n${MIDDLE}\nexport function whisper(name) {\n  return name.toLowerCase();\n}\n`,
    });
    await git(repo, "switch", "-q", "main");
    await commitFiles(repo, "current", {
      "src/greet.js": `export function greet(name, mark) {\n  return "Hello " + name + mark;\n}\n\n${MIDDLE}\nexport function shout(name) {\n  return name.toUpperCase();\n}\n`,
    });
    await assert.rejects(git(repo, "merge", "-q", "incoming"));

    const conflict = await createGitService().getConflictFile({ workspacePath: repo, path: "src/greet.js" });
    assert.equal(conflict.kind, "text");
    assert.equal(conflict.hunks.length, 2);
    assert.ok(conflict.hunks.every((hunk) => hunk.base !== null));

    const engine = await createEngine();
    const texts = buildConflictSyntaxTexts(conflict.content!, conflict.hunks);
    // The worker protocol accepts exactly this request.
    const request = parseTreeSitterRequest({ type: "analyze", docId: "conflict-1", languageId: "javascript", texts });
    assert.ok(request && request.type === "analyze");
    const results = [];
    for (const entry of request.texts) results.push({ id: entry.id, ...(await outlineSyntax(engine, "javascript", entry.text, entry.ranges)) });
    const response = parseTreeSitterResponse({ type: "analysis", docId: "conflict-1", results });
    assert.ok(response && response.type === "analysis");

    const [first, second] = classifyConflictSyntax(conflict.hunks, response.results);
    // Both sides rewrote the same function: a true syntactic conflict.
    assert.equal(first!.kind, "same-declaration");
    assert.match(first!.summary, /Both sides change function greet/u);
    const firstBoth = first!.candidates.find((entry) => entry.candidate === "both")!;
    assert.ok(firstBoth.addedErrors > 0, "keeping both headers does not parse");
    assert.equal(first!.candidates.find((entry) => entry.candidate === "theirs")!.addedErrors, 0);
    assert.equal(first!.candidates.find((entry) => entry.candidate === "ours")!.addedErrors, 0);

    // Each side added a different function at the end: Accept both keeps both and parses.
    assert.equal(second!.kind, "different-declarations");
    assert.deepEqual(second!.current.map((entry) => entry.path), ["function shout"]);
    assert.deepEqual(second!.incoming.map((entry) => entry.path), ["function whisper"]);
    assert.equal(second!.candidates.find((entry) => entry.candidate === "both")!.addedErrors, 0);
    assert.match(second!.summary, /Accept both keeps both and parses/u);

    // The preview shows the resolved lines in context without writing anything.
    const preview = previewResolution(conflict.content!, conflict.hunks, second!.index, "both");
    assert.ok(preview);
    const resolved = preview.lines.slice(preview.resolvedFrom, preview.resolvedTo + 1).join("\n");
    assert.match(resolved, /function shout[\s\S]*function whisper/u);
    assert.equal(await readFile(join(repo, "src/greet.js"), "utf8"), conflict.content);
  } finally {
    restore();
    await temp.cleanup();
  }
});

test("syntax outline reports errors and innermost declarations for Python and JSON", async () => {
  const engine = await createEngine();
  const python = "class Greeter:\n    def greet(self):\n        return 1\n\n    def bad(self:\n        pass\n";
  const outline = await outlineSyntax(engine, "python", python, [[2, 2]]);
  assert.ok(outline.errorCount > 0);
  assert.deepEqual(outline.ranges[0]!.map((entry) => entry.path), ["class Greeter › function greet"]);
  const json = '{\n  "name": "orvlet",\n  "version": 2\n}\n';
  const jsonOutline = await outlineSyntax(engine, "json", json, [[2, 2]]);
  assert.equal(jsonOutline.errorCount, 0);
  assert.deepEqual(jsonOutline.ranges[0]!.map((entry) => entry.path), ['key "version"']);
});
