// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/capability-selection.test.ts
// Automatic selection of deferred tools and skills per request (specs/provider-neutral-models.md,
// "Automatic selection per request"): the ranking, and a real AgentRuntime whose tool search is
// active loading the selected MCP tool for the step, with the reminder placed next to the user's
// message and the offered-tool gate including the tool.
import assert from "node:assert/strict";
import test from "node:test";
import { InMemorySessionEventStore, type Model, type SessionId } from "@orvlet/contracts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import { resolveOfferedToolNames, getRuntimeDeferredTools } from "../src/runtime/helpers/tool-search.ts";
import { capabilitySelectionEntryToAdd, selectTurnCapabilities } from "../src/runtime/methods/capability-selection.ts";
import type { RegularTurnLoopState } from "../src/runtime/methods/turn-loop-state.ts";
import { buildCapabilitySelectionReminder, rankCapabilities } from "../src/tool/capability-selection.ts";
import type { ToolEntry } from "../src/tool/types.ts";

const OBJECT_SCHEMA = { type: "object", properties: {}, additionalProperties: true } as const;

function mcpTool(name: string, description: string): ToolEntry {
  return {
    capability: description,
    metadata: {
      name,
      description,
      readOnly: true,
      destructive: false,
      concurrentSafe: true,
      sideEffectScope: "none",
      riskLevel: "low",
      needsApproval: false,
    },
    inputSchema: OBJECT_SCHEMA,
    handler: async () => ({ ok: true }),
  } as unknown as ToolEntry;
}

test("ranking needs a name match, weighs names above descriptions and keeps order on ties", () => {
  const tools = [
    { name: "mcp__jira__create_issue", description: "Create a Jira issue in a project." },
    { name: "mcp__github__create_issue", description: "Create a GitHub issue." },
    { name: "mcp__calendar__list_events", description: "List calendar events; mentions issue tracking." },
    { name: "mcp__docs__search", description: "Search documentation pages." },
  ];
  assert.deepEqual(
    rankCapabilities(tools, "Please file a jira issue about the login bug", 3).map((tool) => tool.name),
    ["mcp__jira__create_issue"],
  );
  assert.deepEqual(
    rankCapabilities(tools, "create a github issue for it", 3).map((tool) => tool.name),
    ["mcp__github__create_issue", "mcp__jira__create_issue"],
  );
  assert.deepEqual(
    rankCapabilities([{ name: "write-in-my-style", description: "Draft text in the user's voice." }], "write a parser function", 3),
    [],
    "a lone common word selects nothing",
  );
  assert.deepEqual(rankCapabilities(tools, "what tools do you have?", 3), [], "stop words select nothing");
  assert.deepEqual(rankCapabilities(tools, "tracking", 3), [], "a description match alone is not enough");
  const skills = [{ name: "orvlet-guide:pdf", description: "Create a PDF document." }, { name: "docx", description: "Word files." }];
  assert.deepEqual(rankCapabilities(skills, "Export the report as a PDF document", 3).map((skill) => skill.name), ["orvlet-guide:pdf"]);
  assert.equal(buildCapabilitySelectionReminder({ tools: [], skills: [] }), undefined);
});

test("a real runtime loads the selected deferred tool for the request and offers it", async (t) => {
  const runtime = new AgentRuntime(
    "capability-session" as SessionId,
    { mcp: { enabled: false }, promptProfile: "full" } as never,
    {
      eventStore: new InMemorySessionEventStore(),
      modelFactory: () => {
        throw new Error("No model request is needed");
      },
    },
  );
  t.after(() => runtime.beginShutdown());
  const internal = runtime as unknown as AgentRuntimeInternal;
  for (let index = 0; index < 40; index += 1) {
    internal.registry.register(mcpTool(`mcp__filler__tool_${index}`, `Filler tool number ${index}.`));
  }
  internal.registry.register(mcpTool("mcp__jira__create_issue", "Create a Jira issue in a project."));
  internal.registry.register(mcpTool("mcp__weather__forecast", "Weather forecast for a city."));
  // Skills are offered only where the Skill tool is (a runtime with a skill port registers it).
  if (!internal.registry.get("Skill")) internal.registry.register(mcpTool("Skill", "Load a skill."));
  internal.cachedTools = null;
  internal.skillLoadOutcome = {
    skills: [
      { name: "release-notes", description: "Write release notes from merged changes.", path: "/s/release/SKILL.md" },
      { name: "pdf", description: "Create a PDF document.", path: "/s/pdf/SKILL.md" },
    ],
    diagnostics: [],
    totalDiscovered: 2,
  } as never;
  const model = {
    providerId: "fixture",
    modelId: "fixture-model",
    properties: { contextWindow: 32_768, inputFormat: { supportsImage: false } },
    optionSpecs: { maxOutputTokens: { max: 4096 } },
  } as unknown as Model;

  const before = internal.getTools(model).map((tool) => tool.name);
  assert.ok(before.includes("ToolSearch"), "tool search is active with 42 deferred tools");
  assert.ok(!before.includes("mcp__jira__create_issue"), "the Jira tool is deferred before selection");

  const state = { input: "Create a jira issue and draft the release notes for it.", model } as unknown as RegularTurnLoopState;
  const reminder = await selectTurnCapabilities(internal, state);
  assert.match(reminder, /Tools now loaded and callable directly:\n- mcp__jira__create_issue: Create a Jira issue in a project\./u);
  assert.match(reminder, /Skills that may help[^\n]*\n- release-notes: Write release notes from merged changes\./u);
  // Neither the weather tool nor the pdf skill is selected. (The deferred built-in CreateDocument may
  // be, and its description names PDF files, so the skill is matched by its own line.)
  assert.doesNotMatch(reminder, /weather|^- pdf:/mu);

  const after = internal.getTools(model);
  assert.ok(after.some((tool) => tool.name === "mcp__jira__create_issue"), "its schema is sent from this request on");
  const offered = resolveOfferedToolNames(after, getRuntimeDeferredTools(internal));
  assert.ok(offered.has("mcp__jira__create_issue"));

  const entry = capabilitySelectionEntryToAdd(reminder);
  assert.equal((entry as { metadata: { source: string } }).metadata.source, "capability_selection");
  assert.equal((entry as { content: string }).content, reminder);
  assert.equal(capabilitySelectionEntryToAdd(""), undefined, "nothing selected adds nothing");
  assert.equal((await selectTurnCapabilities(internal, state)).includes("mcp__jira__create_issue"), false, "already loaded");
});
