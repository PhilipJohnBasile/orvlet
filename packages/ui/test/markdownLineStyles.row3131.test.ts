import assert from "node:assert/strict";
import test from "node:test";
import { classifyMarkdownLines, setFenceLanguage } from "../src/prompt-editor/markdownLineStyles.js";

test("row 3131: lines are classified as headings, quotes, lists, tasks, rules and fenced code", () => {
  const text = ["# Title", "> quote", "- item", "1. one", "- [ ] todo", "- [x] done", "---", "```ts", "- not a list", "```", "plain"].join("\n");
  assert.deepEqual(classifyMarkdownLines(text).map((r) => r.kind), ["heading", "quote", "bullet", "numbered", "task", "task-done", "rule", "fence", "code", "fence", "paragraph"]);
  assert.equal(classifyMarkdownLines(text)[0]!.level, 1);
  assert.equal(classifyMarkdownLines(text)[7]!.language, "ts");
});

test("row 3131: an unclosed fence keeps the rest as code; a longer closing fence closes", () => {
  assert.deepEqual(classifyMarkdownLines("```\na\nb").map((r) => r.kind), ["fence", "code", "code"]);
  assert.deepEqual(classifyMarkdownLines("```\na\n````\nb").map((r) => r.kind), ["fence", "code", "fence", "paragraph"]);
});

test("row 3131: the language picker rewrites only the opening fence", () => {
  const text = "intro\n```\ncode\n```";
  const edit = setFenceLanguage(text, 1, "bash");
  assert.ok(edit);
  assert.equal(text.slice(0, edit.start) + edit.insert + text.slice(edit.end), "intro\n```bash\ncode\n```");
  assert.equal(setFenceLanguage(text, 2, "bash"), null);
  assert.equal(setFenceLanguage(text, 1, "ba sh"), null);
  const changed = "```ts\nx\n```";
  const next = setFenceLanguage(changed, 0, "")!;
  assert.equal(changed.slice(0, next.start) + next.insert + changed.slice(next.end), "```\nx\n```");
});
