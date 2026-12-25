import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { projectTaskPendingContents, readTaskPendingContents } from "../src/v4/taskPendingRead.js";
import type { V4ConversationContextValue } from "../src/v4/V4ConversationContext.js";
function snapshot() {
  return { sessionId: "target", rows: { window: [{ rowId: 1, kind: "userInput", turnId: "public" }, { rowId: 2, kind: "userInput", turnId: "private", privateShell: true }] }, pendingInteractions: [
    { anchorRowId: 1, payload: { kind: "permission", toolName: "Bash", summary: "Run the verification command", detail: { command: "pnpm test" } } },
    { anchorRowId: 1, payload: { kind: "userInput", prompt: "Which branch should receive this change?", questions: [{ question: "Choose a branch", options: [{ label: "Main", value: "main" }] }], answerDrafts: { one: ["PRIVATE_DRAFT"] } } },
  ] } as unknown as ConversationSnapshot;
}
test("reads actual approval action and question choices without drafts or mutation", () => {
  const input = snapshot(); const before = JSON.stringify(input); const result = projectTaskPendingContents(input);
  assert.equal(result.total, 2); assert.match(result.requests[0]!.detailsJson!, /pnpm test/);
  assert.match(result.requests[1]!.message, /Which branch/); assert.match(result.requests[1]!.detailsJson!, /Main/);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_DRAFT|allowOnce|response/);
  assert.equal(JSON.stringify(input), before);
});
test("sensitive/private/missing-public-anchor content stays redacted and truncation is explicit", () => {
  const input = snapshot(); const original = input.pendingInteractions[0]!;
  input.pendingInteractions = [ { ...original, anchorRowId: 2 }, { ...original, anchorRowId: 999 }, { ...input.pendingInteractions[1]!, payload: { ...input.pendingInteractions[1]!.payload, sensitive: true } } as never ];
  const result = projectTaskPendingContents(input);
  assert.ok(result.requests.every((entry) => entry.redacted)); assert.doesNotMatch(JSON.stringify(result), /pnpm test|Which branch/);
  input.pendingInteractions = [{ ...original, payload: { ...original.payload, summary: "x".repeat(8001) } } as never];
  assert.equal(projectTaskPendingContents(input).requests[0]!.truncated, true);
});
test("live owner lease is released and empty is genuine only after a live snapshot", async () => {
  let released = 0; const input = snapshot();input.pendingInteractions = [];
  const layer = { acquire: (id: string) => { assert.equal(id, "target");return { store: { getState: () => ({ status: "live", snapshot: input }) }, release: () => released++ }; } } as unknown as V4ConversationContextValue["layer"];
  assert.deepEqual(await readTaskPendingContents(layer, "target"), { taskId: "target", total: 0, requests: [] });
  assert.equal(released, 1);
});
test("the whole serialized projection fits the model budget even with escaped multibyte details", () => {
  const input = snapshot();const first = input.pendingInteractions[0]!;
  input.pendingInteractions = Array.from({ length: 20 }, () => ({ ...first, payload: { ...first.payload, summary: "🪴".repeat(5000), detail: { command: '"\\'.repeat(12000) } } } as never));
  const result = projectTaskPendingContents(input);
  assert.ok(new TextEncoder().encode(JSON.stringify(result)).length <= 12_000);
  assert.equal(result.total, 20);assert.ok(result.requests.some((entry) => entry.truncated));
});
