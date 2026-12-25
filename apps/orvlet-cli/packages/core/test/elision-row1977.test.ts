// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/elision-row1977.test.ts
// Rule-based elision before clearing (specs/model-context-compaction.md, row 1977), driven by a
// scripted coding-task trajectory (the "fake model" is the fixed list of tool rounds it would issue).
import assert from "node:assert/strict";
import test from "node:test";
import { estimateMessageTokens } from "../src/compact/manual.ts";
import { MICROCOMPACT_CLEARED_TOOL_RESULT_MESSAGE, maybeLocalMicrocompactMessages, type LocalMicrocompactMessage } from "../src/compact/microcompact.ts";

type Step = { name: string; input: Record<string, unknown>; output: string; isError?: boolean };

function transcript(steps: readonly Step[]): LocalMicrocompactMessage[] {
  const messages: LocalMicrocompactMessage[] = [{ role: "user", content: "Fix the failing parser test." }];
  steps.forEach((step, index) => {
    const id = `call_${index + 1}`;
    messages.push({ role: "assistant", content: "", toolCalls: [{ id, name: step.name, input: step.input }] });
    messages.push({ role: "tool", toolCallId: id, toolName: step.name, content: step.output, ...(step.isError ? { isError: true } : {}) } as LocalMicrocompactMessage);
  });
  return messages;
}

const big = (label: string, lines: number) => Array.from({ length: lines }, (_, i) => `${label} line ${i} ${"x".repeat(60)}`).join("\n");
const read = (file: string, output: string): Step => ({ name: "Read", input: { file_path: file }, output });

const SUITE: Step[] = [
  read("/w/parser.ts", big("parser v1", 40)),
  read("/w/util.ts", big("util", 120)),
  { name: "Edit", input: { file_path: "/w/parser.ts", old_string: "a", new_string: "b" }, output: "Edited /w/parser.ts" },
  { name: "Bash", input: { command: "pnpm test" }, output: big("test failure", 30) },
  read("/w/parser.ts", big("parser v2", 40)),
  { name: "Bash", input: { command: "pnpm test" }, output: "ok" },
  read("/w/a.ts", "a"), read("/w/b.ts", "b"), read("/w/c.ts", "c"), read("/w/d.ts", "d"), read("/w/e.ts", "e"),
];

const tokensOf = (messages: LocalMicrocompactMessage[]) => estimateMessageTokens(messages);
const textOf = (message: LocalMicrocompactMessage) => String(message.content);

test("superseded, repeated and trimmed rules fire; latest rounds, user request and pairing are untouched", () => {
  const messages = transcript(SUITE);
  const budget = tokensOf(messages) - 200;
  const result = maybeLocalMicrocompactMessages({ config: { thresholdTokens: budget, minTokenSavings: 10 }, messages });
  assert.equal(result.decision.reason, "applied");
  assert.deepEqual(result.payload?.elision && { ...result.payload.elision, charsSaved: undefined }, { supersededCount: 1, repeatedCount: 1, trimmedCount: 1, charsSaved: undefined });
  assert.match(textOf(result.messages[2]!), /^\[Elided: superseded; \/w\/parser\.ts was changed afterwards \(tool call call_3\)/u);
  assert.match(textOf(result.messages[8]!), /^\[Elided: repeated; .*tool call call_6\)/u);
  const trimmed = textOf(result.messages[4]!);
  assert.match(trimmed, /characters elided; run the call again/u);
  assert.ok(trimmed.startsWith("util line 0") && trimmed.endsWith("x".repeat(60)));
  assert.notEqual(textOf(result.messages[4]!), MICROCOMPACT_CLEARED_TOOL_RESULT_MESSAGE, "elision stopped before clearing");
  assert.equal(result.messages[0]!.content, "Fix the failing parser test.");
  for (const index of [10, 12, 14, 16, 18, 20, 22]) assert.equal(result.messages[index]!.content, messages[index]!.content, "recent rounds intact");
  assert.equal(result.messages.length, messages.length);
  assert.ok(result.payload!.tokensSaved > 0 && result.payload!.postMicrocompactTokenCount < budget);
});

test("deterministic: the same input gives byte-identical output and payload", () => {
  const run = () => maybeLocalMicrocompactMessages({ config: { thresholdTokens: 100, minTokenSavings: 10 }, messages: transcript(SUITE) });
  assert.equal(JSON.stringify(run()), JSON.stringify(run()));
});

test("elision off clears instead, and still over budget after elision falls through to clearing", () => {
  const messages = transcript(SUITE);
  const off = maybeLocalMicrocompactMessages({ config: { thresholdTokens: tokensOf(messages) - 200, minTokenSavings: 10, elision: { enabled: false } }, messages });
  assert.equal(off.payload?.elision, undefined);
  assert.equal(textOf(off.messages[2]!), MICROCOMPACT_CLEARED_TOOL_RESULT_MESSAGE);
  const still = maybeLocalMicrocompactMessages({ config: { thresholdTokens: 10, minTokenSavings: 10 }, messages });
  assert.equal(textOf(still.messages[4]!), MICROCOMPACT_CLEARED_TOOL_RESULT_MESSAGE, "still over budget: clearing runs");
  assert.ok(still.payload?.elision, "and the elision counts are still reported");
});

test("errors, a pending (latest) result and the user instruction are never elided", () => {
  const steps: Step[] = [
    { name: "Bash", input: { command: "build" }, output: big("error trace", 200), isError: true },
    ...Array.from({ length: 5 }, (_, i) => read(`/w/f${i}.ts`, big(`f${i}`, 200))),
  ];
  const messages = transcript(steps);
  const result = maybeLocalMicrocompactMessages({ config: { thresholdTokens: 10, minTokenSavings: 10 }, messages });
  assert.equal(result.messages[2]!.content, messages[2]!.content);
  assert.equal(result.messages.at(-1)!.content, messages.at(-1)!.content, "the latest result stays whole");
  assert.equal(result.messages[0]!.content, messages[0]!.content);
});

test("measured suite: overflow-failure counter and retained results, elision on versus off", () => {
  // Replays the growing transcript; a request over BUDGET would be rejected by the provider.
  const BUDGET = 6_000;
  const replay = (elision: boolean) => {
    let overflows = 0;
    let messages: LocalMicrocompactMessage[] = [];
    let elided = 0;
    for (let n = 1; n <= SUITE.length * 3; n += 1) {
      const steps = Array.from({ length: n }, (_, i) => SUITE[i % SUITE.length]!);
      messages = transcript(steps);
      const result = maybeLocalMicrocompactMessages({ config: { thresholdTokens: Math.floor(BUDGET * 0.9), minTokenSavings: 10, elision: { enabled: elision } }, messages });
      messages = result.messages;
      elided += result.payload?.elision ? result.payload.elision.supersededCount + result.payload.elision.repeatedCount + result.payload.elision.trimmedCount : 0;
      if (tokensOf(messages) > BUDGET) overflows += 1;
    }
    const intact = messages.filter((m) => m.role === "tool" && !textOf(m).startsWith("[")).length;
    return { overflows, intact, elided };
  };
  const on = replay(true);
  const off = replay(false);
  console.log(`row1977 suite: elision on ${JSON.stringify(on)}; off ${JSON.stringify(off)}`);
  assert.ok(on.overflows <= off.overflows, "elision never adds overflow failures");
  assert.ok(on.intact >= off.intact, "elision keeps at least as many results readable");
});
