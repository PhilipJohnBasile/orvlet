// Pure protocol counterexamples: IDs, not prompt text or array order, define children.
import assert from "node:assert/strict";
import test from "node:test";
import { extractToolCallChildUpdates } from "../src/external-agent/acp-subagent.ts";
import { codexItemToChildStates } from "../src/external-agent/codex-subagent.ts";
import { externalAgentChildRecordSchema } from "@orvlet/shared/external-agent-children";
import { mapSessionUpdate } from "../src/external-agent/acp-update-mapper.ts";

test("reordered batch results join exact IDs; anonymous records never get invented IDs", () => {
  const updates = extractToolCallChildUpdates({ id: "batch", title: "Task", kind: "other", status: "completed", content: [], locations: [], rawInput: { children: [{ id: "a", prompt: "same" }, { id: "b", prompt: "same" }, { prompt: "anonymous" }] }, rawOutput: { results: [{ childId: "b", result: "B", status: "completed" }, { childId: "a", result: "A", status: "completed" }] } }, {}, new Map());
  assert.deepEqual(updates?.map((c) => [c.rawChildId, c.result]), [["a", "A"], ["b", "B"]]);
});

test("Codex launch completion is not child completion; opaque IDs and per-child prompt retained", () => {
  const children = codexItemToChildStates({ id: "launch", type: "collabAgentToolCall", status: "completed", receiverThreadIds: ["child-a", "child-b"], agentsStates: { "child-a": { prompt: "A" }, "child-b": { prompt: "B" } } });
  assert.deepEqual(children?.map((c) => [c.id, c.status, c.prompt]), [["child-a", "in_progress", "A"], ["child-b", "in_progress", "B"]]);
  const exact = codexItemToChildStates({ id: "launch", type: "collabAgentToolCall", receiverThreadId: " native-exact " });
  assert.equal(exact?.[0]?.nativeSessionId, " native-exact ");
});

test("bounded schema rejects invalid status and oversized IDs rather than aliasing them", () => {
  const record = { externalChild: true, childId: "c", rawChildId: "c", sourceKind: "task_tool", provenance: { agentId: "fake", agentTitle: "Fake" }, status: "running", steps: [] };
  assert.equal(externalAgentChildRecordSchema.safeParse(record).success, true);
  assert.equal(externalAgentChildRecordSchema.safeParse({ ...record, rawChildId: "a".repeat(201) }).success, false);
  assert.equal(externalAgentChildRecordSchema.safeParse({ ...record, status: "made-up" }).success, false);
});

test("separate prompt handlers do not share terminal child state", () => {
  const tools = new Map();
  const run = (result: string) => {
    const updates: any[] = [];
    const handlers = { onUpdate: (u: unknown) => updates.push(u), onNotice() {}, requestPermission: async () => "reject" as const };
    mapSessionUpdate({ sessionUpdate: "subagent_update", childId: "same-native-id", status: "completed", result }, tools, handlers, "Fake");
    return updates[0].child.result;
  };
  assert.equal(run("first"), "first");
  assert.equal(run("second"), "second");
});
