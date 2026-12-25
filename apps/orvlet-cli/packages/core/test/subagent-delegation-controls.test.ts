// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/subagent-delegation-controls.test.ts
// specs/subagent-delegation-controls.md: delegation mode (row 1787), runaway caps (row 1788) and
// nested subagents with a depth limit (row 1838), through a real AgentRuntime with a scripted model.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  InMemorySessionEventStore,
  SessionEventType,
  type Model,
  type ModelRequest,
  type ModelTextResult,
  type SessionEvent,
  type SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import type { AgentRuntimeConfig } from "../src/runtime/types.ts";
import {
  SubagentBudget,
  applyDelegationMode,
  effectiveDelegationMode,
  mayStartSubagents,
  resolveSubagentCaps,
  resolveSubagentMaxDepth,
} from "../src/subagent/delegation.ts";

const AGENT_NAMES = new Set(["Agent", "Task"]);

interface Harness {
  runtime: AgentRuntime;
  requests: ModelRequest[];
  events: SessionEvent[];
  /** Level -> whether the Agent tool was offered in that level's first request. */
  offered: Map<number, boolean>;
  agentResults: string[];
}

function levelOf(request: ModelRequest): number {
  const text = JSON.stringify(request.messages);
  const match = /\[\[L(\d)\]\]/u.exec(text);
  return match ? Number(match[1]) : 0;
}

/**
 * Level n calls Agent once with the prompt `[[L(n+1)]]` when the Agent tool is offered to it, then
 * answers. `spawnsPerLevel` lets a level start several subagents in one step.
 */
async function harness(
  t: TestContext,
  subagents: NonNullable<AgentRuntimeConfig["subagents"]>,
  options: { spawnsPerLevel?: number; webSearches?: number } = {},
): Promise<Harness> {
  const temporary = await mkdtemp(join(tmpdir(), "orvlet-delegation-"));
  const workspace = await realpath(temporary);
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const requests: ModelRequest[] = [];
  const events: SessionEvent[] = [];
  const offered = new Map<number, boolean>();
  const agentResults: string[] = [];
  const spawns = options.spawnsPerLevel ?? 1;
  function respond(request: ModelRequest): ModelTextResult {
    requests.push(structuredClone({ messages: request.messages, tools: request.tools }));
    const level = levelOf(request);
    const serialized = JSON.stringify(request.messages);
    const agentOffered = (request.tools ?? []).some((tool) => AGENT_NAMES.has(tool.name));
    if (!offered.has(level)) offered.set(level, agentOffered);
    const hasResult = serialized.includes('"tool-result"') || serialized.includes("tool_result") || serialized.includes("agentId:") || serialized.includes("Subagent limit reached");
    if (hasResult) {
      for (const match of serialized.matchAll(/Subagent limit reached[^"\\]*/gu)) agentResults.push(match[0]);
      return { text: `done L${level}`, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 3 } };
    }
    if (agentOffered) {
      return {
        text: "",
        finishReason: "tool_calls",
        usage: { inputTokens: 10, outputTokens: 3 },
        toolCalls: Array.from({ length: spawns }, (_, index) => ({
          id: `agent-${level}-${index}`,
          name: "Agent",
          input: { description: `Level ${level + 1}`, prompt: `[[L${level + 1}]] work`, subagent_type: "general-purpose" },
        })),
      };
    }
    return { text: `no-agent L${level}`, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 3 } };
  }
  const model = {
    providerId: "fixture",
    modelId: "delegation",
    options: {},
    promptProfile: "full",
    properties: {
      contextWindow: 131072,
      supportsToolCall: true,
      supportsMidConversationSystem: true,
      inputFormat: { supportsImage: false },
      outputFormat: {},
    },
    optionSpecs: { maxOutputTokens: { max: 2048 }, reasoningLevel: { values: ["default"] } },
    bind() {
      return this;
    },
    async generateText(request: ModelRequest) {
      return respond(request);
    },
    async *streamText(request: ModelRequest) {
      const result = respond(request);
      for (const toolCall of result.toolCalls ?? []) {
        yield { type: "tool_input_start", id: toolCall.id, toolName: toolCall.name };
        yield { type: "tool_input_delta", id: toolCall.id, delta: JSON.stringify(toolCall.input) };
        yield { type: "tool_input_end", id: toolCall.id };
        yield { type: "tool_call", toolCall };
      }
      if (result.text) yield { type: "text_delta", text: result.text };
      yield { type: "finish", finishReason: result.finishReason, usage: result.usage };
    },
  } as unknown as Model;
  const runtime = new AgentRuntime(
    `delegation-${Math.random().toString(36).slice(2)}` as SessionId,
    {
      mcp: { enabled: false },
      workingDirectory: workspace,
      promptProfile: "full",
      modelSelection: { providerId: "fixture", modelId: "delegation" },
      modelStreaming: "off",
      streamingToolExecution: "off",
      mode: "full",
      subagents: { enabled: true, maxTurns: 20, ...subagents },
    },
    {
      eventStore: new InMemorySessionEventStore(),
      eventSink: {
        onSessionEvent: async (event) => {
          events.push(event);
        },
      },
      modelFactory: () => model,
      fileSystemPort: new NodeFileSystemAdapter(),
      permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "fixture" }) },
    },
  );
  t.after(() => runtime.beginShutdown());
  return { runtime, requests, events, offered, agentResults };
}

const spawned = (events: SessionEvent[]) =>
  events.filter((event) => event.type === SessionEventType.SubagentSpawned).map((event) => event.payload as { depth?: number });

test("nesting: subagents start subagents up to the default depth of 3", { timeout: 60_000 }, async (t) => {
  const current = await harness(t, {});
  await current.runtime.executeTurn("[[L0]] start");
  assert.deepEqual([...current.offered.entries()].sort(), [[0, true], [1, true], [2, true], [3, false]], "levels 0-2 may delegate, level 3 may not");
});

test("nesting: maxDepth 1 turns nesting off", { timeout: 60_000 }, async (t) => {
  const current = await harness(t, { maxDepth: 1 });
  await current.runtime.executeTurn("[[L0]] start");
  assert.deepEqual([...current.offered.entries()].sort(), [[0, true], [1, false]]);
});

test("nesting: the spawned event of a nested subagent records its depth", { timeout: 60_000 }, async (t) => {
  const current = await harness(t, { maxDepth: 2 });
  await current.runtime.executeTurn("[[L0]] start");
  assert.deepEqual([...current.offered.entries()].sort(), [[0, true], [1, true], [2, false]]);
  // The root task's own session records its direct child; the child's session records the grandchild.
  assert.ok(spawned(current.events).some((payload) => payload.depth === 1));
});

test("the subagent tools (Agent, TeamDispatch, CsvFanout) are offered together and leave together", { timeout: 60_000 }, async (t) => {
  const on = await harness(t, { maxDepth: 1 });
  await on.runtime.executeTurn("[[L0]] start");
  const offeredOn = on.requests[0]!.tools!.map((tool) => tool.name);
  assert.ok(offeredOn.includes("Agent"), "Agent is offered by default");
  // TeamDispatch and CsvFanout are specialised families that tool search may defer (deferred-tools.ts); they are then reached through ToolSearch.
  for (const name of ["TeamDispatch", "CsvFanout"]) {
    assert.ok(offeredOn.includes(name) || offeredOn.includes("ToolSearch"), `${name} is offered or reachable through ToolSearch by default`);
  }
  const off = await harness(t, { delegation: "off" });
  await off.runtime.executeTurn("[[L0]] start");
  const offeredOff = off.requests[0]!.tools!.map((tool) => tool.name);
  for (const name of ["Agent", "TeamDispatch", "CsvFanout"]) assert.equal(offeredOff.includes(name), false, `${name} is not offered when delegation is off`);
});

test("delegation off: the Agent tool is not offered and its absence is in the request", { timeout: 60_000 }, async (t) => {
  const current = await harness(t, { delegation: "off" });
  const result = await current.runtime.executeTurn("[[L0]] start");
  assert.equal(current.offered.get(0), false);
  assert.equal(result.response, "no-agent L0");
});

test("delegation on request: the Agent tool is offered and its description says to wait for the user", { timeout: 60_000 }, async (t) => {
  const current = await harness(t, { delegation: "on_request", maxDepth: 1 });
  await current.runtime.executeTurn("[[L0]] start");
  assert.equal(current.offered.get(0), true);
  const agentTool = current.requests[0]!.tools!.find((tool) => AGENT_NAMES.has(tool.name))!;
  assert.match(agentTool.description ?? "", /only when the user explicitly asks/u);
});

test("delegation proactive (default): the description invites delegating", { timeout: 60_000 }, async (t) => {
  const current = await harness(t, { delegation: "proactive", maxDepth: 1 });
  await current.runtime.executeTurn("[[L0]] start");
  const agentTool = current.requests[0]!.tools!.find((tool) => AGENT_NAMES.has(tool.name))!;
  assert.match(agentTool.description ?? "", /proactive/u);
});

test("a turn's own delegation mode wins over the task's, and the next turn uses the task's again", { timeout: 60_000 }, async (t) => {
  const current = await harness(t, { delegation: "proactive", maxDepth: 1 });
  await current.runtime.executeTurn("[[L0]] first", undefined, { subagentDelegation: "off" });
  assert.equal(current.offered.get(0), false, "the turn setting hid the tool");
  const before = current.requests.length;
  current.offered.clear();
  await current.runtime.executeTurn("[[L0]] second");
  assert.equal(current.offered.get(0), true, "the task setting applies again");
  assert.ok(current.requests.length > before);
});

test("setSubagentDelegation changes the live task", { timeout: 60_000 }, async (t) => {
  const current = await harness(t, { maxDepth: 1 });
  assert.equal(current.runtime.getSubagentDelegation(), "proactive");
  current.runtime.setSubagentDelegation("off");
  await current.runtime.executeTurn("[[L0]] start");
  assert.equal(current.offered.get(0), false);
  assert.equal(current.runtime.getSubagentDelegation(), "off");
});

test("caps: total subagent spawns stop a runaway and the refusal is shown; clearing the task resets", { timeout: 60_000 }, async (t) => {
  const current = await harness(t, { maxDepth: 1, caps: { maxSpawns: 2 } }, { spawnsPerLevel: 3 });
  await current.runtime.executeTurn("[[L0]] start");
  const limits = current.runtime.getSubagentLimits();
  assert.equal(limits.spawns, 2, "two subagents started");
  assert.ok(current.agentResults.some((text) => text.includes("limit 2")), `a refusal naming the limit reached the model: ${current.agentResults.join("|")}`);
  current.runtime.resetSubagentLimits();
  assert.equal(current.runtime.getSubagentLimits().spawns, 0, "clearing the task resets the count");
});

test("caps: concurrently running subagents are limited", () => {
  const budget = new SubagentBudget({ maxConcurrent: 2, maxSpawns: 10 });
  const first = budget.admitSubagent();
  const second = budget.admitSubagent();
  assert.ok(first.ok && second.ok);
  const third = budget.admitSubagent();
  assert.ok(!third.ok && third.refusal.kind === "concurrent");
  assert.match(!third.ok ? third.refusal.message : "", /2 subagents are already running/u);
  if (first.ok) first.admission.release();
  assert.ok(budget.admitSubagent().ok, "a finished subagent frees a slot");
  assert.equal(budget.snapshot().spawns, 3, "refused launches are not counted");
});

test("caps: a tracked subagent holds its slot until its task is terminal", () => {
  let status: "running" | "completed" = "running";
  const registry = { get: () => ({ status }) } as never;
  const budget = new SubagentBudget({ maxConcurrent: 1 });
  const first = budget.admitSubagent();
  assert.ok(first.ok);
  if (first.ok) first.admission.track("agent_1", registry);
  assert.ok(!budget.admitSubagent().ok);
  status = "completed";
  assert.ok(budget.admitSubagent().ok);
});

test("caps: web searches are limited per task and reset on clear; the refusal notifies", () => {
  const refusals: string[] = [];
  const budget = new SubagentBudget({ maxWebSearches: 2 }, (refusal) => refusals.push(refusal.kind));
  assert.equal(budget.admitWebSearch(), undefined);
  assert.equal(budget.admitWebSearch(), undefined);
  const refused = budget.admitWebSearch();
  assert.equal(refused?.kind, "webSearches");
  assert.match(refused?.message ?? "", /Web search limit reached: .* \(limit 2\)/u);
  assert.deepEqual(refusals, ["webSearches"]);
  budget.reset();
  assert.equal(budget.admitWebSearch(), undefined);
});

test("limits resolve to defaults and ignore invalid values", () => {
  assert.deepEqual(resolveSubagentCaps(undefined), { maxConcurrent: 8, maxSpawns: 50, maxWebSearches: 100 });
  assert.deepEqual(resolveSubagentCaps({ maxConcurrent: 0, maxSpawns: 1.5, maxWebSearches: -1 }), { maxConcurrent: 8, maxSpawns: 50, maxWebSearches: 100 });
  assert.equal(resolveSubagentMaxDepth(undefined), 3);
  assert.equal(resolveSubagentMaxDepth(1), 1);
  assert.equal(resolveSubagentMaxDepth(99), 8);
  assert.equal(mayStartSubagents(0, 1), true);
  assert.equal(mayStartSubagents(1, 1), false);
});

test("applyDelegationMode hides every subagent-starting tool when off", () => {
  const tools = [{ name: "Agent" }, { name: "Task" }, { name: "TeamDispatch" }, { name: "CsvFanout" }, { name: "Read" }];
  assert.deepEqual(applyDelegationMode(tools, "off").map((tool) => tool.name), ["Read"]);
  assert.equal(applyDelegationMode(tools, "proactive").length, 5);
  assert.equal(effectiveDelegationMode(undefined, undefined), "proactive");
  assert.equal(effectiveDelegationMode("off", "proactive"), "off");
});

// Row 2476: a pinned subagent effort wins over a profile's own, reaches nested subagents and is applied only when offered.
import { applyProfileEffort, requestedSubagentEffort } from "../src/subagent/effort.ts";
import { childSubagentsConfig } from "../src/runtime/methods/subagent.ts";

test("nested subagents keep per-run circuit limits and the shared task budget", () => {
  const limits = { maxTurns: 2, maxTokens: 30, maxWallClockMs: 1_500, repeatedFailureLimit: 2, failureWindow: 6 };
  const child = childSubagentsConfig({ config: { subagents: { circuitBreaker: limits, maxDepth: 3 } } as never });
  const grandchild = childSubagentsConfig({ config: { subagents: child } as never });
  assert.equal(child.enabled, true);
  assert.equal(grandchild.nestingDepth, 2);
  assert.deepEqual(child.circuitBreaker, limits);
  assert.deepEqual(grandchild.circuitBreaker, limits);
  assert.equal(grandchild.budget, child.budget);
  const leaf = childSubagentsConfig({ config: { subagents: grandchild } as never });
  assert.equal(leaf.enabled, false);
  assert.deepEqual(leaf.circuitBreaker, limits);
  assert.equal(childSubagentsConfig({ config: {} as never }).circuitBreaker, undefined);
});

test("pinned subagent effort: wins over the profile, applies only when the model offers it, and is inherited by nested subagents", () => {
  assert.equal(requestedSubagentEffort("low", "high"), "low");
  assert.equal(requestedSubagentEffort(undefined, "high"), "high");
  assert.equal(requestedSubagentEffort("  ", "high"), "high");
  assert.equal(requestedSubagentEffort(undefined, undefined), undefined);
  const selection = { providerId: "p", modelId: "m", options: {} } as never;
  const catalog = [{ providerId: "p", modelId: "m", reasoningLevels: ["low", "high"] }];
  const pinned = applyProfileEffort(selection, requestedSubagentEffort("low", "high"), catalog);
  assert.equal(pinned.applied, true);
  assert.equal((pinned.selection as { options: { reasoningLevel?: string } }).options.reasoningLevel, "low");
  const notOffered = applyProfileEffort(selection, requestedSubagentEffort("max", undefined), catalog);
  assert.equal(notOffered.applied, false);
  assert.equal(notOffered.reason, "level-not-offered");
  const child = childSubagentsConfig({ config: { subagents: { effort: "low", maxDepth: 3 } } as never });
  assert.equal(child.effort, "low");
  const unpinned = childSubagentsConfig({ config: { subagents: { maxDepth: 3 } } as never });
  assert.equal("effort" in unpinned, false);
});
