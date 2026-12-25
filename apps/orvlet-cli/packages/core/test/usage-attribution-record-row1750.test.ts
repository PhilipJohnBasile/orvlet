// Row 1750: the runtime writes skill, plugin and MCP server attribution next to tool usage.
import assert from "node:assert/strict";
import test from "node:test";
import { recordToolUsageFromResult } from "../src/runtime/methods/turn-tool-usage.js";

function runtime(extra: Record<string, unknown> = {}) {
  const attributions: Array<Record<string, unknown>> = [];
  const tools: Array<Record<string, unknown>> = [];
  const rt = {
    sessionId: "s1",
    config: {},
    registry: { get: () => undefined },
    sessionStore: {
      recordModelUsage: async () => {}, upsertTurnUsage: async () => {}, pruneUsage: async () => {},
      upsertToolUsage: async (r: Record<string, unknown>) => { tools.push(r); },
      recordUsageAttribution: async (r: Record<string, unknown>) => { attributions.push(r); },
    },
    ...extra,
  };
  return { rt: rt as never, attributions, tools };
}
const result = (toolName: string) => ({
  toolCallId: "call-1", toolName, success: true, output: "ok", durationMs: 5,
  startedAt: new Date(1_000), completedAt: new Date(1_005),
}) as never;
const trace = { turnId: "turn-1", traceId: "trace-1" } as never;

test("a Skill call records the skill and its plugin", async () => {
  const { rt, attributions, tools } = runtime();
  await recordToolUsageFromResult(rt, result("Skill"), trace, { skill: "acme:review" });
  assert.equal(tools.length, 1);
  assert.deepEqual(attributions.map((a) => [a.kind, a.name, a.turnID, a.sessionID]), [
    ["skill", "acme:review", "turn-1", "s1"],
    ["plugin", "acme", "turn-1", "s1"],
  ]);
});

test("an MCP tool call records its server; other tools record nothing", async () => {
  const { rt, attributions } = runtime();
  await recordToolUsageFromResult(rt, result("mcp__github__list_prs"), trace, {});
  await recordToolUsageFromResult(rt, result("Read"), trace, {});
  assert.deepEqual(attributions.map((a) => [a.kind, a.name]), [["mcp", "github"]]);
});

test("temporary chats record nothing and a failing store does not fail the call", async () => {
  const temp = runtime({ config: { ephemeral: true } });
  await recordToolUsageFromResult(temp.rt, result("Skill"), trace, { skill: "x" });
  assert.equal(temp.attributions.length, 0);
  const failing = runtime();
  (failing.rt as { sessionStore: { recordUsageAttribution: unknown } }).sessionStore.recordUsageAttribution = async () => {
    throw new Error("disk full");
  };
  await assert.doesNotReject(recordToolUsageFromResult(failing.rt, result("Skill"), trace, { skill: "x" }));
});
