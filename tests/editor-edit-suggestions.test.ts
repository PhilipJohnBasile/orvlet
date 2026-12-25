// Run with: pnpm exec tsx --test tests/editor-edit-suggestions.test.ts
// The pure helpers of edit suggestions (specs/edit-suggestions.md): request validation, the chat
// prompt, parsing the model's answer and the line diff the editor previews.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildEditSuggestionPrompt,
  diffEditRegion,
  EDIT_REGION_END,
  EDIT_REGION_START,
  editRegionAround,
  editSuggestionRequestSchema,
  parseEditSuggestion,
} from "../packages/shared/src/editorEditSuggestions.js";
import { CHAT_COMPLETION_CURSOR } from "../packages/shared/src/inlineCompletions.js";

const base = {
  requestId: "edit-1",
  workspacePath: "/tmp/project",
  path: "/tmp/project/user.ts",
  fileName: "user.ts",
  languageId: "ts",
  before: "import { db } from './db';\n",
  region: "function getUser(id) {\n  return db.find(id);\n}\n",
  after: "export {};\n",
  cursor: 12,
  recentEdits: [{ before: "function fetchUser(id) {", after: "function getUser(id) {" }],
};

describe("edit suggestion requests", () => {
  it("accepts a valid request and refuses paths, a cursor outside the region and oversized parts", () => {
    assert.equal(editSuggestionRequestSchema.safeParse(base).success, true);
    assert.equal(editSuggestionRequestSchema.safeParse({ ...base, fileName: "src/user.ts" }).success, false);
    assert.equal(editSuggestionRequestSchema.safeParse({ ...base, cursor: base.region.length + 1 }).success, false);
    assert.equal(editSuggestionRequestSchema.safeParse({ ...base, region: "" }).success, false);
    assert.equal(editSuggestionRequestSchema.safeParse({ ...base, region: "x".repeat(3001) }).success, false);
    assert.equal(editSuggestionRequestSchema.safeParse({ ...base, before: "x".repeat(4001) }).success, false);
    assert.equal(editSuggestionRequestSchema.safeParse({ ...base, recentEdits: Array(6).fill({ before: "", after: "" }) }).success, false);
    assert.equal(editSuggestionRequestSchema.safeParse({ ...base, extra: 1 }).success, false);
  });

  it("the prompt marks the editable region and the cursor, lists recent edits and has no path", () => {
    const prompt = buildEditSuggestionPrompt(base);
    assert.ok(prompt.includes(`${EDIT_REGION_START}function get${CHAT_COMPLETION_CURSOR}User(id) {\n  return db.find(id);\n}\n${EDIT_REGION_END}export {};`));
    assert.ok(prompt.startsWith("You are a code editing engine."));
    assert.ok(prompt.includes("<before>\nfunction fetchUser(id) {\n</before>\n<after>\nfunction getUser(id) {\n</after>"));
    assert.ok(prompt.includes("File: user.ts (ts)"));
    assert.ok(!prompt.includes("/tmp/project"));
    assert.ok(buildEditSuggestionPrompt({ ...base, recentEdits: [] }).includes("no recent edits"));
  });
});

describe("parsing an edit suggestion", () => {
  const region = "const a = fetchUser(1);\nconst b = fetchUser(2);\n";
  it("takes the text between the markers without fences or the cursor marker", () => {
    const answer = `Sure:\n\`\`\`ts\n${EDIT_REGION_START}const a = getUser(1);\nconst b = get${CHAT_COMPLETION_CURSOR}User(2);\n${EDIT_REGION_END}\n\`\`\``;
    assert.equal(parseEditSuggestion(answer, region), "const a = getUser(1);\nconst b = getUser(2);\n");
  });
  it("a missing end marker takes the rest; no markers take the whole answer; line endings normalized", () => {
    assert.equal(parseEditSuggestion(`${EDIT_REGION_START}const a = getUser(1);\nconst b = getUser(2);`, region), "const a = getUser(1);\nconst b = getUser(2);\n");
    assert.equal(parseEditSuggestion("const a = getUser(1);\r\nconst b = fetchUser(2);\r\n", region), "const a = getUser(1);\nconst b = fetchUser(2);\n");
  });
  it("an unchanged, runaway or region-losing answer is no suggestion", () => {
    assert.equal(parseEditSuggestion(`${EDIT_REGION_START}${region}${EDIT_REGION_END}`, region), null);
    assert.equal(parseEditSuggestion("x".repeat(region.length * 3 + 2_001), region), null);
    const long = "a();\nb();\nc();\nd();\ne();\n";
    assert.equal(parseEditSuggestion("a();\n", long), null, "deleting most of the region and adding nothing is refused");
    assert.equal(parseEditSuggestion("a();\nb();\nc();\nd();\n", long), "a();\nb();\nc();\nd();\n", "deleting one line is allowed");
  });
});

describe("the previewed line diff", () => {
  it("finds replacements, deletions and additions with common lines trimmed", () => {
    assert.deepEqual(diffEditRegion("a\nb\nc\n", "a\nB\nc\n"), [{ oldLine: 1, removed: ["b"], added: ["B"] }]);
    assert.deepEqual(diffEditRegion("a\nb\nc\nd\n", "a\nd\n"), [{ oldLine: 1, removed: ["b", "c"], added: [] }]);
    assert.deepEqual(diffEditRegion("a\nc\n", "a\nb\nc\n"), [{ oldLine: 1, removed: [], added: ["b"] }]);
    assert.deepEqual(diffEditRegion("a\nb\nc\nd\ne\n", "A\nb\nc\nd\nE\n"), [
      { oldLine: 0, removed: ["a"], added: ["A"] },
      { oldLine: 4, removed: ["e"], added: ["E"] },
    ]);
    assert.deepEqual(diffEditRegion("same\n", "same\n"), []);
  });
});

describe("the region around the cursor", () => {
  it("takes 5 lines above and 10 below the cursor's line, cut at line boundaries", () => {
    const lines = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`);
    const text = `${lines.join("\n")}\n`;
    const cursor = text.indexOf("line 20") + 3;
    const around = editRegionAround(text, cursor);
    assert.equal(around.region, `${lines.slice(14, 30).join("\n")}\n`);
    assert.equal(around.before, `${lines.slice(0, 14).join("\n")}\n`);
    assert.equal(around.after, `${lines.slice(30).join("\n")}\n`);
    assert.equal(text.slice(around.regionFrom, around.regionTo), around.region);
    assert.equal(around.region.slice(0, around.cursor), `${lines.slice(14, 19).join("\n")}\nlin`);
  });
  it("works at the start and end of a file without a trailing newline", () => {
    const around = editRegionAround("one\ntwo", 2);
    assert.equal(around.region, "one\ntwo");
    assert.equal(around.before, "");
    assert.equal(around.after, "");
    assert.equal(around.cursor, 2);
  });
});
