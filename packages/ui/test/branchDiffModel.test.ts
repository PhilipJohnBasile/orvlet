// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/branchDiffModel.test.ts
// Branch diff (specs/conversation-branch-diff.md): entries from persisted messages, the alignment
// of two branches and the rendered body.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { OrvletMessageWithParts } from "@orvlet/shared";
import { diffBranches, transcriptEntries, type TranscriptEntry } from "../src/v4/branchDiffModel.js";
import { BranchDiffBody } from "../src/v4/BranchDiffDialog.js";

let counter = 0;
function message(role: "user" | "assistant", parts: Array<Record<string, unknown>>, info: Record<string, unknown> = {}): OrvletMessageWithParts {
  counter += 1;
  return {
    info: { messageId: `m${counter}`, sessionId: "s", role, time: { created: counter }, agent: "a", ...(role === "assistant" ? { parentMessageId: "p" } : {}), ...info },
    parts: parts.map((part, index) => ({ partId: `p${counter}-${index}`, sessionId: "s", messageId: `m${counter}`, ...part })),
  } as unknown as OrvletMessageWithParts;
}

test("entries keep visible prompts, answers and tool lines only", () => {
  const entries = transcriptEntries([
    message("user", [{ type: "text", text: "fork notice" }], { synthetic: true, visibility: "model-only" }),
    message("user", [{ type: "text", text: "  Fix the bug  " }]),
    message("assistant", [
      { type: "reasoning", text: "thinking" },
      { type: "tool", callId: "c", tool: "Read", state: { status: "completed", input: {}, output: "x", title: "", metadata: {}, time: { start: 1, end: 2 } } },
      { type: "text", text: "Done." },
      { type: "text", text: "ignored", ignored: true },
    ]),
    message("assistant", [{ type: "text", text: "Branch created" }], { semantics: { uiVisibility: "hidden" } }),
  ]);
  assert.deepEqual(entries, [
    { role: "user", text: "Fix the bug" },
    { role: "assistant", text: "Done." },
    { role: "tool", text: "Tool Read: completed" },
  ]);
});

const e = (role: TranscriptEntry["role"], text: string): TranscriptEntry => ({ role, text });

test("the alignment collapses the shared prefix and pairs divergent runs", () => {
  const left = [e("user", "A"), e("assistant", "a"), e("user", "B"), e("assistant", "b"), e("user", "C"), e("assistant", "c")];
  const right = [e("user", "A"), e("assistant", "a"), e("user", "B2"), e("user", "C"), e("assistant", "c"), e("user", "D")];
  const diff = diffBranches(left, right);
  assert.deepEqual(diff.sharedPrefix.map((entry) => entry.text), ["A", "a"]);
  assert.deepEqual(
    diff.rows.map((row) => (row.kind === "shared" ? `=${row.entry.text}` : `${row.left?.text ?? "-"}|${row.right?.text ?? "-"}`)),
    ["B|B2", "b|-", "=C", "=c", "-|D"],
  );
  assert.deepEqual([diff.shared, diff.leftOnly, diff.rightOnly], [4, 2, 2]);
  const identical = diffBranches(left, left);
  assert.equal(identical.rows.length, 0);
  assert.equal(identical.sharedPrefix.length, 6);
});

test("the body shows the summary, the fork point line and both columns", () => {
  const diff = diffBranches([e("user", "A"), e("assistant", "old")], [e("user", "A"), e("assistant", "new")]);
  const html = renderToStaticMarkup(createElement(BranchDiffBody, { diff, leftTitle: "Main", rightTitle: "Try B" }));
  assert.match(html, /1 shared entry · 1 only in “Main” · 1 only in “Try B”/);
  assert.match(html, /1 shared entry \(up to the fork point\)/);
  assert.match(html, /data-branch-row="changed"[\s\S]*old[\s\S]*new/);
  assert.match(renderToStaticMarkup(createElement(BranchDiffBody, { diff: diffBranches([e("user", "A")], [e("user", "A")]), leftTitle: "x", rightTitle: "y" })), /same conversation/);
});

test("a long common start and end are matched without a table; a huge differing middle is not aligned", () => {
  const entry = (text: string): TranscriptEntry => ({ role: "assistant", text });
  const shared = Array.from({ length: 3000 }, (_, index) => entry(`shared ${index}`));
  const small = diffBranches([...shared, entry("left"), ...shared], [...shared, entry("right"), ...shared]);
  assert.equal(small.aligned, true);
  assert.equal(small.shared, 6000);
  assert.equal(small.sharedPrefix.length, 3000);
  assert.deepEqual(small.rows[0], { kind: "changed", left: entry("left"), right: entry("right") });

  const left = Array.from({ length: 2000 }, (_, index) => entry(`left ${index}`));
  const right = Array.from({ length: 2000 }, (_, index) => entry(`right ${index}`));
  const started = performance.now();
  const huge = diffBranches([entry("start"), ...left], [entry("start"), ...right]);
  assert.ok(performance.now() - started < 1000, "no 4-million-cell table is built");
  assert.equal(huge.aligned, false);
  assert.equal(huge.leftOnly, 2000);
  assert.equal(huge.rightOnly, 2000);
  assert.equal(huge.sharedPrefix.length, 1);
  const markup = renderToStaticMarkup(createElement(BranchDiffBody, { diff: huge, leftTitle: "L", rightTitle: "R" }));
  assert.match(markup, /too many entries to match them up/);
});
