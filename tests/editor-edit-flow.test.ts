// Run with: pnpm exec tsx --test tests/editor-edit-flow.test.ts
// The pure helpers of cross-file edit tracking and next steps (specs/editor-edit-flow.md): unified
// diffs, request validation, the prompt, parsing the model's answer and the message for the agent.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  boundEditFlowFiles,
  buildContinueEditsMessage,
  buildEditFlowPrompt,
  editFlowRequestSchema,
  EDIT_FLOW_MAX_TOTAL_DIFF_CHARS,
  editFlowResultSchema,
  parseEditFlow,
  renderFileEditDiff,
} from "../packages/shared/src/editorEditFlow.js";

const BEFORE = ["import a from 'a';", "", "export function fetchUser(id) {", "  return db.get(id);", "}", "", "export const x = 1;", "export const y = 2;", "export const z = 3;", ""].join("\n");

describe("renderFileEditDiff", () => {
  it("writes a unified diff with headers and two lines of context", () => {
    const after = BEFORE.replace("fetchUser(id)", "loadUser(id)");
    assert.equal(
      renderFileEditDiff("src/api.ts", BEFORE, after),
      [
        "--- a/src/api.ts",
        "+++ b/src/api.ts",
        "@@ -1,5 +1,5 @@",
        " import a from 'a';",
        " ",
        "-export function fetchUser(id) {",
        "+export function loadUser(id) {",
        "   return db.get(id);",
        " }",
      ].join("\n"),
    );
  });
  it("separate hunks get separate headers with shifted new line numbers; unchanged is empty", () => {
    const after = BEFORE.replace("import a from 'a';\n", "import a from 'a';\nimport b from 'b';\n").replace("export const z = 3;", "export const z = 4;");
    const diff = renderFileEditDiff("src/api.ts", BEFORE, after);
    const headers = diff.split("\n").filter((line) => line.startsWith("@@"));
    assert.deepEqual(headers, ["@@ -1,3 +1,4 @@", "@@ -7,4 +8,4 @@"]);
    assert.ok(diff.includes("+import b from 'b';"));
    assert.ok(diff.includes("-export const z = 3;\n+export const z = 4;"));
    assert.equal(renderFileEditDiff("a.ts", "same\n", "same\r\n"), "");
  });
  it("cuts long diffs at a line and says so; the total limit leaves later files out", () => {
    const long = renderFileEditDiff("big.ts", "", Array.from({ length: 500 }, (_, index) => `line ${index}`).join("\n"), 300);
    assert.ok(long.length <= 300);
    assert.ok(long.endsWith("\n… (diff shortened)"));
    const files = Array.from({ length: 6 }, (_, index) => ({ path: `f${index}.ts`, diff: "x".repeat(4_000) }));
    const kept = boundEditFlowFiles(files);
    assert.equal(kept.length, 4);
    assert.ok(kept.reduce((sum, file) => sum + file.diff.length, 0) <= EDIT_FLOW_MAX_TOTAL_DIFF_CHARS);
  });
});

describe("edit flow requests and answers", () => {
  const request = { requestId: "f1", workspacePath: "/p", files: [{ path: "src/a.ts", diff: "--- a/src/a.ts" }], dependents: [] };
  it("validates relative paths, counts and sizes", () => {
    assert.equal(editFlowRequestSchema.safeParse(request).success, true);
    assert.equal(editFlowRequestSchema.safeParse({ ...request, files: [{ path: "/etc/hosts", diff: "x" }] }).success, false);
    assert.equal(editFlowRequestSchema.safeParse({ ...request, files: [{ path: "a/../../b", diff: "x" }] }).success, false);
    assert.equal(editFlowRequestSchema.safeParse({ ...request, files: [{ path: "config/.env.production", diff: "x" }] }).success, false, "secret files are refused");
    assert.equal(editFlowRequestSchema.safeParse({ ...request, dependents: [{ path: ".ssh/id_ed25519", line: 1, symbol: "x" }] }).success, false);
    assert.equal(editFlowRequestSchema.safeParse({ ...request, files: Array(11).fill({ path: "a.ts", diff: "x" }) }).success, false);
    assert.equal(editFlowRequestSchema.safeParse({ ...request, files: [{ path: "a.ts", diff: "x".repeat(4_001) }] }).success, false);
  });
  it("the prompt carries the diffs and the dependents and asks for JSON", () => {
    const prompt = buildEditFlowPrompt({ files: [{ path: "src/a.ts", diff: "-old\n+new" }], dependents: [{ path: "src/b.ts", line: 4, symbol: "old" }] });
    assert.ok(prompt.includes("<edits>\n-old\n+new\n</edits>"));
    assert.ok(prompt.includes("- src/b.ts:4 uses old"));
    assert.ok(prompt.includes('{"intent":'));
    assert.ok(prompt.includes('"kind": "edit|test|build"'));
    assert.match(prompt, /multiline preview/);
  });
  it("parses the first JSON object, trims to the limits and drops unsafe paths", () => {
    const parsed = parseEditFlow(
      'Here you go: {"intent": "  Rename  fetchUser ", "steps": ["Update callers", {"title": "Add a test", "path": "./test/a.test.ts", "detail": "cover it", "kind": "test", "preview": "test(\\n)"}, {"title": "x", "path": "../../etc", "kind": "other", "preview": "  "}, {"title": ""}]} trailing {"not": "this"}',
    );
    assert.deepEqual(parsed, {
      intent: "Rename fetchUser",
      steps: [{ title: "Update callers" }, { title: "Add a test", detail: "cover it", path: "test/a.test.ts", kind: "test", preview: "test(\n)" }, { title: "x" }],
    });
    assert.equal(parseEditFlow('{"intent": "x", "steps": []}'), null);
    assert.equal(parseEditFlow("no json"), null);
    assert.equal(parseEditFlow('{"steps": ["a"]}'), null);
    const many = parseEditFlow(JSON.stringify({ intent: "i", steps: Array.from({ length: 9 }, (_, index) => `step ${index}`) }));
    assert.equal(many?.steps.length, 6);
    assert.equal(parseEditFlow('{"intent": "brace } inside", "steps": ["ok"]}')?.intent, "brace } inside");
    assert.equal(parseEditFlow(JSON.stringify({ intent: "preview", steps: [{ title: "Edit", preview: "x".repeat(2_500) }] }))?.steps[0]?.preview?.length, 2_000);
    assert.equal(parseEditFlow(JSON.stringify({ intent: "preview", steps: [{ title: "Edit", preview: "  const next = true;\n" }] }))?.steps[0]?.preview, "  const next = true;");
    const manyLines = Array.from({ length: 70 }, (_, index) => "line " + index).join("\n");
    assert.equal(parseEditFlow(JSON.stringify({ intent: "preview", steps: [{ title: "Test", kind: "test", preview: manyLines }] }))?.steps[0]?.preview?.split("\n").length, 60);
    const invalidOptional = parseEditFlow(JSON.stringify({ intent: "compatibility", steps: [{ title: "Old", kind: "other", preview: "  " }] }));
    assert.deepEqual(invalidOptional?.steps, [{ title: "Old" }]);
    assert.equal(editFlowResultSchema.safeParse({
      status: "ok", intent: "x", steps: [{ title: "Edit", kind: "edit", preview: "line 1\nline 2" }],
      providerId: "local", modelId: "model", latencyMs: 0,
    }).success, true);
  });
  it("the message for the agent has the intent, numbered steps and the diffs", () => {
    const message = buildContinueEditsMessage({
      intent: "Renaming fetchUser",
      steps: [{ title: "Update b.ts", path: "src/b.ts" }, { title: "Run tests", detail: "pnpm test" }],
      files: [{ diff: "--- a/src/a.ts\n+++ b/src/a.ts" }],
    });
    assert.equal(
      message,
      [
        "Continue the change I started by hand across these files.",
        "",
        "What I am doing: Renaming fetchUser",
        "",
        "Remaining steps:",
        "1. Update b.ts (src/b.ts)",
        "2. Run tests — pnpm test",
        "",
        "My edits so far:",
        "```diff",
        "--- a/src/a.ts\n+++ b/src/a.ts",
        "```",
      ].join("\n"),
    );
  });
});
