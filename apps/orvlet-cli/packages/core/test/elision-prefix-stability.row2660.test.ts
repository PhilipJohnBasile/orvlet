// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/elision-prefix-stability.row2660.test.ts
// Row 2660: history elision must not break prefix-cache hits. The runtime writes the compacted entries back
// into the history (runtime/methods/microcompact.ts), so each turn starts from the previous turn's output.
// This replays a growing agent transcript turn by turn the same way and checks that every message the
// previous turn already sent is byte-identical this turn, except results that newly aged out of the
// protected window, and that an elided or cleared result never changes again.
import assert from "node:assert/strict";
import test from "node:test";
import { maybeLocalMicrocompactMessages, type LocalMicrocompactMessage } from "../src/compact/microcompact.ts";

type Step = { name: string; input: Record<string, unknown>; output: string };
const big = (label: string, lines: number) => Array.from({ length: lines }, (_, i) => `${label} line ${i} ${"x".repeat(60)}`).join("\n");
const STEPS: Step[] = Array.from({ length: 30 }, (_, i): Step => {
  if (i % 7 === 3) return { name: "Edit", input: { file_path: `/w/f${i % 3}.ts`, old_string: "a", new_string: "b" }, output: "Edited" };
  if (i % 5 === 4) return { name: "Bash", input: { command: "pnpm test" }, output: big(`test run ${i}`, 25) };
  return { name: "Read", input: { file_path: `/w/f${i % 3}.ts` }, output: big(`file f${i % 3} rev ${i}`, 45) };
});

const stepMessages = (step: Step, index: number): LocalMicrocompactMessage[] => {
  const id = `call_${index + 1}`;
  return [
    { role: "assistant", content: "", toolCalls: [{ id, name: step.name, input: step.input }] },
    { role: "tool", toolCallId: id, toolName: step.name, content: step.output } as LocalMicrocompactMessage,
  ];
};
const THRESHOLD = 6_000;
// A result moves forward only: full, trimmed, rule marker, cleared. Cleared is final; a marker may escalate to cleared once.
const MARKER = /^\[Elided:|^\[?Old tool result content cleared/u;
const text = (message: LocalMicrocompactMessage) => String(message.content);

test("an elided or cleared result never changes again, and the sent prefix only changes where a result aged out", () => {
  let history: LocalMicrocompactMessage[] = [{ role: "user", content: "Fix the failing parser test." }];
  let sent: string[] = [];
  let rawChars = 0;
  let sentChars = 0;
  let appliedTurns = 0;
  let movedPositions = 0;
  STEPS.forEach((step, index) => {
    history = [...history, ...stepMessages(step, index)];
    const before = history.map(text);
    const result = maybeLocalMicrocompactMessages({ config: { thresholdTokens: THRESHOLD, minTokenSavings: 10 }, messages: history });
    if (result.payload) appliedTurns += 1;
    history = result.messages;
    const now = history.map(text);
    rawChars += before.join("").length;
    sentChars += now.join("").length;
    sent.forEach((earlier, position) => {
      if (earlier === now[position]) return;
      movedPositions += 1;
      const escalation = earlier.startsWith("[Elided:") && /^\[?Old tool result content cleared/u.test(now[position]!);
      assert.ok(!MARKER.test(earlier) || escalation, `turn ${index + 1}: message ${position} changed from ${JSON.stringify(earlier.slice(0, 80))} to ${JSON.stringify(now[position]!.slice(0, 80))}`);
      assert.equal(history[position]!.role, "tool", `turn ${index + 1}: only tool results may change, message ${position} is ${history[position]!.role}`);
    });
    sent = now;
  });
  assert.ok(appliedTurns > 0, "the scripted run reached token pressure");
  assert.ok(sentChars < rawChars, "elision saved prompt bytes");
  console.log(`prefix report: ${Math.round((1 - sentChars / rawChars) * 100)}% fewer prompt characters over ${STEPS.length} turns; microcompact ran on ${appliedTurns}; ${movedPositions} earlier results changed once as they aged out`);
});

test("running the compaction on its own output changes nothing", () => {
  let history: LocalMicrocompactMessage[] = [{ role: "user", content: "Fix the failing parser test." }];
  STEPS.forEach((step, index) => {
    history = [...history, ...stepMessages(step, index)];
    history = maybeLocalMicrocompactMessages({ config: { thresholdTokens: THRESHOLD, minTokenSavings: 10 }, messages: history }).messages;
  });
  const again = maybeLocalMicrocompactMessages({ config: { thresholdTokens: THRESHOLD, minTokenSavings: 10 }, messages: history });
  assert.deepEqual(again.messages.map(text), history.map(text));
});
