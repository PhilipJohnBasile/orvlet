// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/deferred-tool-activation.test.ts
// Deferred tools for models that take tool_addition (specs/anthropic-5x-compatibility.md "Deferred
// tools"): a real AgentRuntime whose tool search is active declares every deferrable tool with
// deferLoading, the tool list stays the same when one is loaded, a load becomes one history entry,
// and other models never see those entries.
import assert from "node:assert/strict";
import test from "node:test";
import { formatToolAdditionMarker, InMemorySessionEventStore, TOOL_SEARCH_TOOL_NAME, type Model, type SessionId } from "@orvlet/contracts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import { getRuntimeLoadedDeferredToolNames, markRuntimeDeferredToolsLoaded } from "../src/runtime/helpers/tool-search.ts";
import { toolAdditionEntryToAdd } from "../src/runtime/helpers/tool-additions.ts";
import { buildRuntimeProviderRequestMessages } from "../src/runtime/helpers/runtime-provider-request-messages.ts";
import type { ToolEntry } from "../src/tool/types.ts";

const OBJECT_SCHEMA = { type: "object", properties: {}, additionalProperties: true } as const;

function mcpTool(name: string): ToolEntry {
  return {
    capability: name,
    metadata: { name, description: `Tool ${name}.`, readOnly: true, destructive: false, concurrentSafe: true, sideEffectScope: "none", riskLevel: "low", needsApproval: false },
    inputSchema: OBJECT_SCHEMA,
    handler: async () => ({ ok: true }),
  } as unknown as ToolEntry;
}

function model(deferredToolActivation: boolean): Model {
  return {
    providerId: "fixture",
    modelId: "fixture-model",
    properties: { contextWindow: 32_768, inputFormat: { supportsImage: false }, supportsMidConversationSystem: true },
    optionSpecs: { maxOutputTokens: { max: 4096 } },
    ...(deferredToolActivation ? { deferredToolActivation: true } : {}),
  } as unknown as Model;
}

test("every deferrable tool is declared with deferLoading and loading one leaves the list unchanged", async (t) => {
  const runtime = new AgentRuntime("deferred-session" as SessionId, { mcp: { enabled: false }, promptProfile: "full" } as never, {
    eventStore: new InMemorySessionEventStore(),
    modelFactory: () => {
      throw new Error("No model request is needed");
    },
  });
  t.after(() => runtime.beginShutdown());
  const internal = runtime as unknown as AgentRuntimeInternal;
  for (let index = 0; index < 40; index += 1) internal.registry.register(mcpTool(`mcp__filler__tool_${index}`));
  internal.cachedTools = null;

  const activating = model(true);
  const before = internal.getTools(activating);
  assert.ok(before.some((tool) => tool.name === TOOL_SEARCH_TOOL_NAME), "tool search is active");
  const deferred = before.filter((tool) => tool.name.startsWith("mcp__"));
  assert.equal(deferred.length, 40, "all deferrable tools are declared");
  assert.ok(deferred.every((tool) => tool.deferLoading === true));

  markRuntimeDeferredToolsLoaded(internal, ["mcp__filler__tool_7"]);
  const after = internal.getTools(activating);
  assert.deepEqual(after, before, "loading a tool does not change the tool list");
  assert.deepEqual(getRuntimeLoadedDeferredToolNames(internal), ["mcp__filler__tool_7"]);

  // Another model still gets the loaded tool appended, without deferLoading.
  const plain = internal.getTools(model(false));
  assert.ok(plain.some((tool) => tool.name === "mcp__filler__tool_7" && tool.deferLoading === undefined));
  assert.equal(plain.filter((tool) => tool.name.startsWith("mcp__")).length, 1);
});

test("a load becomes one history entry, added again only when the history lost it", () => {
  const user = { message: { role: "user" as const, content: "Create an issue" }, metadata: { source: "real_user" as const } };
  const addition = toolAdditionEntryToAdd([user] as never, ["mcp__jira__create_issue"]);
  assert.deepEqual(addition, { message: { role: "system", content: formatToolAdditionMarker(["mcp__jira__create_issue"]) } });
  assert.equal(toolAdditionEntryToAdd([user, addition!] as never, ["mcp__jira__create_issue"]), undefined, "already added");
  const next = toolAdditionEntryToAdd([user, addition!] as never, ["mcp__jira__create_issue", "mcp__jira__search"]);
  assert.deepEqual(next, { message: { role: "system", content: formatToolAdditionMarker(["mcp__jira__search"]) } }, "only the new load");
  assert.ok(toolAdditionEntryToAdd([user] as never, ["mcp__jira__create_issue"]), "after compaction removed it");
  assert.equal(toolAdditionEntryToAdd([user] as never, []), undefined);
});

test("tool-addition entries reach only models that take them", () => {
  const entries = [
    { message: { role: "user", content: "Create an issue" }, metadata: { source: "real_user" } },
    { message: { role: "system", content: formatToolAdditionMarker(["mcp__jira__create_issue"]) } },
  ] as never;
  const runtime = { config: {} } as never;
  const kept = buildRuntimeProviderRequestMessages(runtime, { entries, model: model(true) }).messages;
  assert.equal(kept.filter((message) => message.role === "system").length, 1);
  const dropped = buildRuntimeProviderRequestMessages(runtime, { entries, model: model(false) }).messages;
  assert.equal(dropped.filter((message) => message.role === "system").length, 0);
  assert.doesNotMatch(JSON.stringify(dropped), /orvlet-tool-addition/);
});
