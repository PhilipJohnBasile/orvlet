import assert from "node:assert/strict";
import test from "node:test";
import type { MessageWithParts } from "@orvlet/contracts";
import { buildBriefInput, readBriefInput, validateBriefText } from "../src/runtime/turn-briefs/input.ts";
import { turnBriefSchema } from "@orvlet/shared/turn-briefs";

const messages = [
  { info: { id: "u1", role: "user", anchor: { turnId: "t1" }, time: { created: 1 } }, parts: [{ type: "text", text: "Fix the error." }] },
  { info: { id: "a1", role: "assistant", anchor: { turnId: "t1" }, providerId: "chosen", modelId: "model", time: { created: 2, completed: 3 } }, parts: [
    { type: "text", text: "Fixed the parser. Checks passed." },
    { type: "reasoning", text: "PRIVATE_REASONING" },
    { type: "file", url: "PRIVATE_FILE" },
    { type: "tool", tool: "Bash", state: { status: "completed", input: { command: "PRIVATE_ARGUMENT" }, output: "PRIVATE_OUTPUT" } },
  ] },
] as unknown as MessageWithParts[];

test("bounded brief input includes visible outcomes, excludes reasoning and raw tool data, and keeps the recorded model", () => {
  const input = buildBriefInput(messages, { providerId: "other", modelId: "fallback" } as never);
  assert.deepEqual(input.selection, { providerId: "chosen", modelId: "model" });
  assert.equal(input.modelSource, "recorded");
  assert.match(input.prompt, /Tool Bash: completed/u);
  assert.doesNotMatch(input.prompt, /PRIVATE_/u);
  assert.equal(input.inputTruncated, false);
  const huge = structuredClone(messages);
  (huge[0]!.parts[0] as { text: string }).text = "x".repeat(40_000);
  const bounded = buildBriefInput(huge);
  assert.ok(bounded.prompt.length <= 12_000);
  assert.match(bounded.prompt, /Fixed the parser. Checks passed./u);
  assert.equal(bounded.inputTruncated, true);
});

test("empty, multiline, overlong, truncated and tool-call outputs are rejected", () => {
  assert.equal(validateBriefText(" Fixed the parser. ", "stop"), "Fixed the parser.");
  for (const [text, reason, count] of [["", "stop", 0], ["a\nb", "stop", 0], ["x".repeat(241), "stop", 0], ["Finished", "length", 0], ["Finished", "stop", 1]] as const) {
    assert.throws(() => validateBriefText(text, reason, count));
  }
  assert.equal(turnBriefSchema.safeParse({ version: 1 }).success, false);
});

test("history selection refuses missing branch anchors and unfinished turns", async () => {
  const runtime = { sessionId: "s", sessionStore: { getSession: async () => null, messages: async () => messages }, getSessionModelSelection: () => undefined } as never;
  assert.equal((await readBriefInput(runtime, ["u1", "a1"])).startMessageId, "u1");
  await assert.rejects(readBriefInput(runtime, ["cut", "a1"]), /active branch/u);
  const unfinished = structuredClone(messages);
  delete (unfinished[1]!.info.time as { completed?: number }).completed;
  const running = { ...runtime as object, sessionStore: { getSession: async () => null, messages: async () => unfinished } } as never;
  await assert.rejects(readBriefInput(running, ["u1", "a1"]), /not finished/u);
});
