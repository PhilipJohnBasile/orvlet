// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/ai-handoff-selection.row3178.test.ts
// specs/multi-ai-chat.md (row 3178): the budgeted selection handed to an AI that takes over a task.
import assert from "node:assert/strict";
import test from "node:test";
import type { MessageWithParts } from "@orvlet/contracts";
import {
  AI_HANDOFF_DEFAULT_CHARS,
  AI_HANDOFF_MAX_CHARS,
  AI_HANDOFF_MIN_CHARS,
  clampAiHandoffChars,
  selectAiHandoff,
} from "../src/runtime/methods/ai-handoff-selection.ts";

function msg(id: string, role: "user" | "assistant", text: string, extra: Record<string, unknown> = {}, parts: unknown[] = []): MessageWithParts {
  return {
    info: { id, role, sessionID: "t", time: { created: 1 }, ...extra },
    parts: [{ id: `${id}-p`, type: "text", text, messageID: id, sessionID: "t" }, ...parts],
  } as unknown as MessageWithParts;
}
const tool = (name: string, state: Record<string, unknown>) => ({ id: `tool-${name}`, type: "tool", tool: name, callID: "c", messageID: "m", sessionID: "t", state });

test("the cap is a setting with a documented default and clamp", () => {
  assert.equal(clampAiHandoffChars(undefined), AI_HANDOFF_DEFAULT_CHARS);
  assert.equal(clampAiHandoffChars("many"), AI_HANDOFF_DEFAULT_CHARS);
  assert.equal(clampAiHandoffChars(10), AI_HANDOFF_MIN_CHARS);
  assert.equal(clampAiHandoffChars(10 ** 9), AI_HANDOFF_MAX_CHARS);
  assert.equal(clampAiHandoffChars(20_000.9), 20_000);
});

test("the original request is pinned, recent whole turns fill the rest, nothing is cut mid-message", () => {
  const original = "ORIGINAL: build the importer for the customer CSV files.";
  const history = [msg("m1", "user", original)];
  for (let i = 2; i < 40; i += 1) history.push(msg(`m${i}`, i % 2 ? "user" : "assistant", `turn ${i} ${"x".repeat(300)}`));
  const out = selectAiHandoff(history, { budgetChars: 2_500 });
  assert.ok(out.text?.includes(original), "the original request survives");
  assert.ok(out.text?.includes("turn 39"), "the newest turn is kept");
  assert.ok(!out.text?.includes("turn 5 "), "old middle turns are left out");
  assert.equal(out.record.strategy, "selection");
  assert.ok(out.record.omittedCount > 0 && out.record.includedMessageIds[0] === "m1");
  assert.ok(out.record.includedMessageIds.length + out.record.omittedCount === history.length);
  assert.match(out.text!, /left out whole/u);
  // Chronological, and no included message is truncated.
  for (const id of out.record.includedMessageIds) {
    const source = history.find((m) => m.info.id === id)!;
    assert.ok(out.text!.includes((source.parts[0] as { text: string }).text), `${id} is whole`);
  }
  assert.ok(out.text!.length <= 2_500 + 400, "within the budget (plus the header and note)");
});

test("command outcomes and the partial work of a failed turn ride with their messages", () => {
  const history = [
    msg("m1", "user", "Fix the build."),
    msg("m2", "assistant", "Trying the fix.", {}, [
      tool("bash", { status: "completed", input: { command: "pnpm build" }, metadata: { exit: 1 } }),
      tool("read", { status: "completed", input: { path: "a" } }),
    ]),
    msg("m3", "assistant", "Half done: renamed the module.", { error: { name: "ProviderError" } }, [
      tool("bash", { status: "error", input: { command: "pnpm test" }, error: "Command timed out" }),
    ]),
    msg("m4", "user", "Continue."),
  ];
  const out = selectAiHandoff(history, {});
  assert.match(out.text!, /\[command exit 1\] pnpm build/u);
  assert.match(out.text!, /\[command failed: Command timed out\] pnpm test/u);
  assert.doesNotMatch(out.text!, /\bread\b/u, "other tool calls are not carried");
  assert.match(out.text!, /Half done: renamed the module\.[\s\S]*this turn did not finish/u);
  assert.equal(out.record.commandOutcomes, 2);
  assert.equal(out.record.failedTurns, 1);
});

test("synthetic, model-only and summary rows never ride along; reasoning and attachments are named as not carried", () => {
  const history = [msg("m1", "user", "Hello"), msg("m2", "assistant", "hidden", { synthetic: true }), msg("m3", "assistant", "summary", { summary: true }), msg("m4", "assistant", "visible")];
  const out = selectAiHandoff(history, {});
  assert.doesNotMatch(out.text!, /hidden|summary/u);
  assert.ok(out.record.excluded.some((line) => /reasoning/u.test(line)) && out.record.excluded.some((line) => /attachments/u.test(line)));
});

test("a target window too small for a useful handoff starts fresh and says why; a roomy one caps the budget", () => {
  const history = [msg("m1", "user", "Plan the migration."), msg("m2", "assistant", "OK.")];
  const tiny = selectAiHandoff(history, { targetContextTokens: 500, newMessageChars: 900 });
  assert.equal(tiny.text, undefined);
  assert.deepEqual([tiny.record.strategy, tiny.record.reason, tiny.record.includedMessageIds.length], ["none", "window-too-small", 0]);
  const roomy = selectAiHandoff(history, { targetContextTokens: 4_000, newMessageChars: 100, budgetChars: 100_000 });
  assert.equal(roomy.record.strategy, "selection");
  assert.ok(roomy.record.budgetChars <= 4_000 * 3 * 0.5 - 100, "the budget leaves room for the user's new message");
  assert.equal(selectAiHandoff([], {}).record.reason, "nothing-to-carry");
});

test("a request longer than the budget is left out whole, never cut", () => {
  const long = "L".repeat(5_000);
  const out = selectAiHandoff([msg("m1", "user", long), msg("m2", "assistant", "short answer")], { budgetChars: 2_000 });
  assert.ok(!out.text!.includes("LLLL"), "no part of the over-long message");
  assert.ok(out.text!.includes("short answer"));
  assert.equal(out.record.omittedCount, 1);
});

import { aiHandoffNoticeText } from "@orvlet/shared/ai-participants";
import { handoffNoticeOf } from "../src/runtime/methods/ai-handoff-selection.js";

test("handoff notice states what was carried and what stayed behind (row 3178)", () => {
  const text = aiHandoffNoticeText(
    handoffNoticeOf({ version: 1, strategy: "selection", includedMessageIds: ["a", "b"], omittedCount: 3, budgetChars: 2000, excluded: [], commandOutcomes: 1, failedTurns: 0 }),
  );
  assert.equal(text, "Carried 2 earlier messages, 1 command outcome; 3 older messages left out.");
  const withTool = aiHandoffNoticeText(
    handoffNoticeOf({ version: 1, strategy: "selection", includedMessageIds: ["a"], omittedCount: 2, budgetChars: 2000, excluded: [], commandOutcomes: 0, failedTurns: 0, readTool: true }),
  );
  assert.match(withTool, /the AI can read them with its read_transcript tool/u);
});

test("handoff notice says so when the new AI starts fresh (row 3178)", () => {
  assert.match(
    aiHandoffNoticeText(handoffNoticeOf({ version: 1, strategy: "none", includedMessageIds: [], omittedCount: 0, budgetChars: 2000, excluded: [], reason: "window-too-small", commandOutcomes: 0, failedTurns: 0 })),
    /Started fresh/u,
  );
});

test("the read hint is worded only when the read tool is offered, and the omitted messages are returned whole", () => {
  const history = [msg("m1", "user", "ORIGINAL request")];
  for (let i = 2; i < 30; i += 1) history.push(msg(`m${i}`, i % 2 ? "user" : "assistant", `turn ${i} ${"x".repeat(300)}`));
  const without = selectAiHandoff(history, { budgetChars: 2_500, taskId: "task-1" });
  assert.doesNotMatch(without.text!, /read_transcript/u);
  assert.match(without.text!, /Ask the user if you need them/u);
  const withTool = selectAiHandoff(history, { budgetChars: 2_500, taskId: "task-1", readTool: true });
  assert.match(withTool.text!, /your read_transcript tool \(task_id task-1\)/u);
  assert.equal(withTool.omittedLines?.length, withTool.record.omittedCount);
  assert.ok(withTool.omittedLines?.[0]?.includes("turn 2 "));
});
