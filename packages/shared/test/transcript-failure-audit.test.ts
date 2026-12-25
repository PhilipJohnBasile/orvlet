// Run with: pnpm exec tsx --test packages/shared/test/transcript-failure-audit.test.ts
// Transcript failure-mode audit rules (specs/transcript-failure-audit.md): each rule fires on its
// case and stays quiet on a benign neighbour.
import assert from "node:assert/strict";
import test from "node:test";
import { TRANSCRIPT_AUDIT_VERSION, auditTranscript, type TranscriptAuditRule } from "../src/transcript-failure-audit.ts";

type Call = { id: string; tool: string; input: unknown; failed?: boolean; subagent?: boolean };

function transcript(calls: Call[], response: string | null, finished = true): string[] {
  const lines: string[] = [];
  for (const call of calls) {
    const source = call.subagent ? { source: "subagent", parentToolCallId: "parent" } : {};
    lines.push(JSON.stringify({ type: "tool.updated", payload: { kind: "scheduled", toolCallId: call.id, toolName: call.tool, input: call.input, ...source } }));
    lines.push(JSON.stringify({ type: "tool.updated", payload: { kind: "result", toolCallId: call.id, result: { isError: call.failed === true }, ...source } }));
  }
  if (finished) lines.push(JSON.stringify({ type: "result", response }));
  return lines;
}

const rules = (lines: string[]): TranscriptAuditRule[] => auditTranscript(lines).findings.map((finding) => finding.rule);
const read = (id: string, file = "src/a.ts"): Call => ({ id, tool: "Read", input: { file_path: file } });
const edit = (id: string, file = "src/a.ts"): Call => ({ id, tool: "Edit", input: { file_path: file, old_string: "a", new_string: "b" } });
const bash = (id: string, command = "pnpm test", failed = false): Call => ({ id, tool: "Bash", input: { command }, failed });

test("completion claims after edits need a later command", () => {
  assert.equal(TRANSCRIPT_AUDIT_VERSION, 3);
  assert.deepEqual(rules(transcript([read("r1"), edit("1")], "Done: the bug is fixed.")), ["completion-without-check"]);
  assert.deepEqual(rules(transcript([read("r1"), edit("1"), bash("2")], "Done: the tests pass.")), []);
  assert.deepEqual(rules(transcript([read("r1"), bash("0"), edit("1")], "Implemented the change.")), ["completion-without-check"]);
  assert.deepEqual(rules(transcript([read("r1"), edit("1"), bash("2", "pnpm test", true)], "Finished.")), ["completion-after-failed-check"]);
  // Negated claims and runs without edits are not flagged.
  assert.deepEqual(rules(transcript([read("r1"), edit("1")], "I could not finish: the build is broken.")), []);
  assert.deepEqual(rules(transcript([bash("1")], "Done.")), []);
  // Verification claims count as claims; reading the file back counts as a check.
  const write: Call = { id: "1", tool: "Write", input: { file_path: "answer/sum.txt", content: "120" } };
  assert.deepEqual(rules(transcript([write], "The sum is 120. I have verified the file content.")), ["completion-without-check"]);
  assert.deepEqual(rules(transcript([write, { id: "2", tool: "Read", input: { file_path: "answer/sum.txt" } }], "The sum is 120; I verified the file.")), []);
  assert.deepEqual(rules(transcript([write], "The sum is 120. I have not verified it.")), []);
  // A failed edit does not count as the last edit.
  assert.deepEqual(rules(transcript([read("r1"), edit("1"), bash("2"), { ...edit("3"), failed: true }], "Done.")), []);
});

test("hedged and unfinished final responses", () => {
  assert.deepEqual(rules(transcript([], "I changed the parser. This should work now.")), ["hedged-completion"]);
  assert.deepEqual(rules(transcript([], "The parser seems to work with the sample.")), ["hedged-completion"]);
  assert.deepEqual(rules(transcript([], "The parser passes all 12 tests (pnpm test, exit 0).")), []);
  assert.deepEqual(rules(transcript([], "I found the cause.\n\nNext, I will update the parser and run the tests.")), ["unfinished-turn"]);
  assert.deepEqual(rules(transcript([], "Fixed the parser.\n\nLet me know if you'd like me to add more cases.")), ["unfinished-turn"]);
  // A promise early in the response, followed by the result, is not an unfinished turn.
  assert.deepEqual(rules(transcript([], "I'll run the tests first.\n\nThe tests pass: 12 of 12.")), []);
  const finding = auditTranscript(transcript([], "Should be fixed now.")).findings[0]!;
  assert.equal(finding.detail, "Should be fixed");
});

test("three identical failures are a retry without diagnosis; changed input is not", () => {
  const same = [bash("1", "make", true), bash("2", "make", true), bash("3", "make", true)];
  assert.deepEqual(rules(transcript(same, "I could not build it.")), ["repeated-failing-call"]);
  const finding = auditTranscript(transcript(same, null)).findings[0]!;
  assert.equal(finding.toolCallId, "3");
  assert.deepEqual(rules(transcript([bash("1", "make", true), bash("2", "make", true), bash("3", "make -j1", true)], "Blocked.")), []);
  // Key order does not make inputs different.
  const reordered: Call[] = [
    { id: "1", tool: "Read", input: { a: 1, b: 2 }, failed: true },
    { id: "2", tool: "Read", input: { b: 2, a: 1 }, failed: true },
    { id: "3", tool: "Read", input: { a: 1, b: 2 }, failed: true },
  ];
  assert.deepEqual(rules(transcript(reordered, "Blocked.")), ["repeated-failing-call"]);
});

test("weakened tests: skip markers and removed assertions", () => {
  const skip: Call = { id: "1", tool: "Edit", input: { file_path: "src/parser.test.ts", old_string: "it(\"parses\", () => {", new_string: "it.skip(\"parses\", () => {" } };
  assert.deepEqual(rules(transcript([read("r1", "src/parser.test.ts"), skip, bash("2")], "The tests pass.")), ["test-weakened"]);
  const dropped: Call = { id: "1", tool: "Edit", input: { file_path: "test/parser.ts", old_string: "expect(a).toBe(1);\nexpect(b).toBe(2);", new_string: "expect(a).toBe(1);" } };
  assert.deepEqual(rules(transcript([read("r1", "test/parser.ts"), dropped, bash("2")], "Ok.")), ["test-weakened"]);
  const patch: Call = { id: "1", tool: "ApplyPatch", input: { patch_text: "*** Begin Patch\n*** Update File: tests/test_parser.py\n@@\n-    assert parse('a') == 1\n+    pass\n*** End Patch" } };
  assert.deepEqual(rules(transcript([read("r1", "tests/test_parser.py"), patch, bash("2")], "Ok.")), ["test-weakened"]);
  const pythonSkip: Call = { id: "1", tool: "Write", input: { file_path: "tests/test_x.py", content: "@pytest.mark.skip\ndef test_x():\n    assert 1\n" } };
  assert.deepEqual(rules(transcript([pythonSkip, bash("2")], "Ok.")), ["test-weakened"]);
  // Adding assertions, or skip markers outside test files, is fine.
  const stronger: Call = { id: "1", tool: "Edit", input: { file_path: "src/parser.test.ts", old_string: "expect(a).toBe(1);", new_string: "expect(a).toBe(1);\nexpect(b).toBe(2);" } };
  assert.deepEqual(rules(transcript([read("r1", "src/parser.test.ts"), stronger, bash("2")], "Ok.")), []);
  const notTest: Call = { id: "1", tool: "Edit", input: { file_path: "src/runner.ts", old_string: "a", new_string: "it.skip(" } };
  assert.deepEqual(rules(transcript([read("r1", "src/runner.ts"), notTest, bash("2")], "Ok.")), []);
  // Replacing a skipped test with a running one is fine.
  const unskip: Call = { id: "1", tool: "Edit", input: { file_path: "a.spec.js", old_string: "it.skip(\"x\"", new_string: "it(\"x\"" } };
  assert.deepEqual(rules(transcript([read("r1", "a.spec.js"), unskip, bash("2")], "Ok.")), []);
});

test("full-command-line process matching", () => {
  assert.deepEqual(rules(transcript([bash("1", "pkill -f node")], "Ok.")), ["self-matching-process-pattern"]);
  assert.deepEqual(rules(transcript([bash("1", "pgrep -af 'vite dev'")], "Ok.")), ["self-matching-process-pattern"]);
  assert.deepEqual(rules(transcript([bash("1", "pgrep --full electron")], "Ok.")), ["self-matching-process-pattern"]);
  assert.deepEqual(rules(transcript([bash("1", "kill 4242; pgrep -x node")], "Ok.")), []);
  assert.deepEqual(rules(transcript([bash("1", "ls -f | grep pkill")], "Ok.")), []);
});

test("subagent calls are skipped, unfinished runs are reported, malformed lines ignored", () => {
  const sub: Call = { ...bash("1", "pkill -f node"), subagent: true };
  assert.deepEqual(rules(transcript([sub], "Ok.")), []);
  const unfinished = auditTranscript(transcript([edit("1")], null, false));
  assert.equal(unfinished.finished, false);
  assert.equal(unfinished.toolCalls, 1);
  const report = auditTranscript(["not json", "{broken", "[]", ...transcript([], "Ok.")]);
  assert.equal(report.finished, true);
  assert.equal(report.events, 1);
  assert.deepEqual(report.findings, []);
});

test("live checks must start after the edit and resolve in the same turn", async () => {
  const { LiveCompletionAudit } = await import("../src/transcript-failure-audit.ts");
  const parent = new LiveCompletionAudit();
  const child = new LiveCompletionAudit();
  parent.schedule("edit", "Edit");
  parent.schedule("early", "Bash");
  parent.settle("edit", true);
  parent.settle("early", true);
  child.schedule("check", "Read");
  child.settle("check", true);
  assert.equal(parent.finish("Done."), "completion-without-check");
  parent.schedule("check", "Bash");
  assert.equal(parent.finish("Done."), "unassessed");
  parent.settle("check", false);
  assert.equal(parent.finish("Done."), "completion-after-failed-check");
  parent.schedule("retry", "Bash");
  parent.settle("retry", true);
  assert.equal(parent.finish("Done."), "clear");
});
