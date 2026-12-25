// Tool search, model fallback chains and per-session prompt cache keys
// (specs/provider-neutral-models.md "Tool search", "Model fallback", "Prompt cache keys").
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import test from "node:test";
import {
  describeModelFallbackCause,
  isModelFallbackEligibleFailure,
  runWithModelInvocationContext,
  SessionEventType,
} from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import { getProviderBusinessCodeMapping } from "../apps/orvlet-cli/packages/adapters/src/model/failure-provider-business-codes.ts";
import {
  derivePromptCacheKey,
  llamaCppSlotForKey,
} from "../apps/orvlet-cli/packages/adapters/src/model/prompt-cache-key.ts";
import {
  buildDeferredToolIndex,
  collectLoadedDeferredToolNames,
  indexDescription,
  isDeferrableToolName,
  isSpecialisedBuiltInToolName,
  isToolSearchActive,
  planToolSearch,
  searchDeferredTools,
  toolNameWords,
} from "../apps/orvlet-cli/packages/core/src/tool/deferred-tools.ts";
import {
  createToolSearchToolEntry,
  formatToolSearchModelContent,
} from "../apps/orvlet-cli/packages/core/src/tool/handlers/tool-search.ts";
import { selectPromptProfileTools } from "../apps/orvlet-cli/packages/core/src/tool/prompt-profile-tools.ts";
import {
  applyRuntimeToolSearch,
  getRuntimeDeferredTools,
  resolveOfferedToolNames,
  setRuntimeToolSearchHiddenTools,
} from "../apps/orvlet-cli/packages/core/src/runtime/helpers/tool-search.ts";
import {
  peekModelFallback,
  skipTrippedModel,
  maybeStartOnCanary,
  canaryBucket,
  recordModelCircuitSuccess,
  readFallbackFailure,
  switchToModelFallback,
} from "../apps/orvlet-cli/packages/core/src/runtime/methods/model-fallback.ts";
import {
  CircuitBreakerRegistry,
  setModelCircuitRegistry,
} from "../apps/orvlet-cli/packages/core/src/runtime/methods/model-circuit-breaker.ts";
import {
  ApiKeyAccessConfig,
  manualModelConfigSchema,
  ModelPropertiesConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../packages/provider/src/index.ts";
import { completeProviderApiDataSchema } from "../packages/provider/src/config/provider-data-schema.ts";
import { modelConfigDataSchema } from "../packages/shared/src/model-config.ts";

// ---------------------------------------------------------------------------
// Tool search
// ---------------------------------------------------------------------------

const schema = { type: "object", properties: { query: { type: "string" } } } as const;

function mcpTools(count: number, description = "Does one thing for the fixture server.") {
  return Array.from({ length: count }, (_, index) => ({
    name: `mcp__fixture__tool_${String(index).padStart(2, "0")}`,
    description: `${description} Extra detail that the index leaves out.`,
    inputSchema: schema,
  }));
}

const builtIns = [
  { name: "Read", description: "Read a file.", inputSchema: schema },
  { name: "Bash", description: "Run a command.", inputSchema: schema },
  { name: "computer_use_click", description: "Click.", inputSchema: schema },
  { name: "mcp__node_repl__js", description: "Browser Use.", inputSchema: schema },
];
const toolSearch = { name: "ToolSearch", description: "Loads deferred tools.", inputSchema: schema };

test("only connected MCP and plugin tools are deferrable; built-ins and Browser Use never are", () => {
  assert.equal(isDeferrableToolName("mcp__calendar__list_events"), true);
  assert.equal(isDeferrableToolName("mcp__plugin_notes__search"), true);
  for (const name of ["Read", "Bash", "Agent", "computer_use_click", "mcp__node_repl__js", "ToolSearch"])
    assert.equal(isDeferrableToolName(name), false, name);
});

const SPECIALISED = ["app_create_task", "security_scan", "lsp_hover", "CronCreate", "TeamBoard", "ExportGoogleWorkspace", "CreateDocument", "CreateMotion", "campaign_report", "SaveRoutine", "TerminalStart", "Debug", "IosSimulator", "EngineBuild", "PluginManager"];
const NEVER_DEFERRED = ["Read", "Edit", "Write", "Bash", "Agent", "Skill", "AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "TodoWrite", "WebFetch", "AnswerCard", "UserTerminalRead", "RunCode", "app_draft_feedback_report", "computer_use_click", "mcp__node_repl__js", "ToolSearch"];

test("specialised built-in families are deferrable only where the whole tool set is offered", () => {
  for (const name of SPECIALISED) {
    assert.equal(isSpecialisedBuiltInToolName(name), true, name);
    assert.equal(isDeferrableToolName(name), false, `${name} without the option`);
    assert.equal(isDeferrableToolName(name, { specialisedBuiltIns: true }), true, name);
  }
  for (const name of NEVER_DEFERRED) assert.equal(isDeferrableToolName(name, { specialisedBuiltIns: true }), false, name);
  assert.equal(isDeferrableToolName("mcp__calendar__list_events", { specialisedBuiltIns: false }), true);
});

test("a whole-tool-set step defers the specialised families behind ToolSearch; Compact never does", () => {
  const specialised = SPECIALISED.map((name) => ({ name, description: `${name} does one specialised thing. ${"Long reference text. ".repeat(60)}`, inputSchema: schema }));
  const core = NEVER_DEFERRED.filter((name) => name !== "ToolSearch").map((name) => ({ name, description: `${name}.`, inputSchema: schema }));
  const projected = [...core, ...specialised, toolSearch];
  const selected = projected.filter((tool) => tool.name !== "ToolSearch");
  // Fifteen schemas of about 300 tokens each exceed 10% of a 32K window, so tool search is active.
  const model = { properties: { contextWindow: 32_768 } } as never;
  const runtime = { messageHistory: { borrowReadOnlyRuntimeEntries: () => [] } } as never;
  // Without the option (Compact's list, or before this rule) nothing built-in is deferred.
  const plain = applyRuntimeToolSearch(runtime, selected, projected, model);
  assert.deepEqual(plain.map((tool) => tool.name), selected.map((tool) => tool.name));
  // The whole tool set: core tools, then ToolSearch whose index lists every specialised tool.
  const history: Array<{ message: Record<string, unknown> }> = [];
  const full = { messageHistory: { borrowReadOnlyRuntimeEntries: () => history } } as never;
  const tools = applyRuntimeToolSearch(full, selected, projected, model, undefined, true);
  assert.deepEqual(tools.map((tool) => tool.name), [...core.map((tool) => tool.name), "ToolSearch"]);
  const index = tools.at(-1)!.description!;
  for (const name of SPECIALISED) assert.match(index, new RegExp(`- ${name}: ${name} does one specialised thing\\.`), name);
  assert.deepEqual(getRuntimeDeferredTools(full).map((tool) => tool.name), SPECIALISED);
  // Still callable by exact name: the offered-tool gate allows every deferred tool.
  const offered = resolveOfferedToolNames(tools, getRuntimeDeferredTools(full));
  for (const name of SPECIALISED) assert.equal(offered.has(name), true, name);
  // Calling one loads it for the session, appended after ToolSearch.
  history.push({ message: { role: "assistant", toolCalls: [{ name: "CronCreate" }] } });
  const loaded = applyRuntimeToolSearch(full, selected, projected, model, undefined, true);
  assert.deepEqual(loaded.map((tool) => tool.name).slice(-2), ["ToolSearch", "CronCreate"]);
  // Without ToolSearch on offer (for example an allowlist that omits it), every tool is sent.
  const noSearch = applyRuntimeToolSearch(full, selected, selected, model, undefined, true);
  assert.deepEqual(noSearch.map((tool) => tool.name), selected.map((tool) => tool.name));
});

test("tool search turns on by tool count or schema share relative to the window", () => {
  // Count threshold: max(16, window / 4096).
  assert.equal(isToolSearchActive(mcpTools(16), 32_768), false);
  assert.equal(isToolSearchActive(mcpTools(17), 32_768), true);
  assert.equal(isToolSearchActive(mcpTools(32), 131_072), false);
  assert.equal(isToolSearchActive(mcpTools(33), 131_072), true);
  assert.equal(isToolSearchActive(mcpTools(40), 262_144), false);
  // Schema share: more than 10% of the window.
  const heavy = mcpTools(4, "Heavy. ".repeat(400));
  assert.equal(isToolSearchActive(heavy, 32_768), true);
  assert.equal(isToolSearchActive(heavy, 1_000_000), false);
  assert.equal(isToolSearchActive([], 8_192), false);
  assert.equal(isToolSearchActive(mcpTools(40), undefined), false);
});

test("the index lists every deferred tool by name and first sentence, in tool order", () => {
  const tools = mcpTools(3);
  assert.equal(
    buildDeferredToolIndex(tools),
    [
      "- mcp__fixture__tool_00: Does one thing for the fixture server.",
      "- mcp__fixture__tool_01: Does one thing for the fixture server.",
      "- mcp__fixture__tool_02: Does one thing for the fixture server.",
    ].join("\n"),
  );
  assert.equal(indexDescription(`${"x".repeat(150)}`).length, 100);
  assert.equal(indexDescription("Line one\n  continues. Second."), "Line one continues.");
  assert.equal(indexDescription(undefined), "");
});

test("search matches name words above descriptions and select: loads exact names", () => {
  const tools = [
    { name: "mcp__calendar__list_events", description: "Lists events in a calendar.", inputSchema: schema },
    { name: "mcp__notes__search", description: "Searches notes, including calendar notes.", inputSchema: schema },
    { name: "mcp__mail__sendMessage", description: "Sends an email.", inputSchema: schema },
  ];
  assert.deepEqual(toolNameWords("mcp__mail__sendMessage"), ["mcp", "mail", "send", "message"]);
  assert.deepEqual(
    searchDeferredTools(tools, "calendar").tools.map((tool) => tool.name),
    ["mcp__calendar__list_events", "mcp__notes__search"],
  );
  assert.deepEqual(
    searchDeferredTools(tools, "send message").tools.map((tool) => tool.name),
    ["mcp__mail__sendMessage"],
  );
  assert.deepEqual(searchDeferredTools(tools, "calendar", 1).tools.length, 1);
  const selected = searchDeferredTools(tools, "select:mcp__mail__sendMessage, Read, mcp__notes__search");
  assert.deepEqual(
    selected.tools.map((tool) => tool.name),
    ["mcp__mail__sendMessage", "mcp__notes__search"],
  );
  assert.deepEqual(selected.unknown, ["Read"]);
  assert.deepEqual(searchDeferredTools(tools, "zzz").tools, []);
});

test("the plan sends built-ins, then ToolSearch with the index, then loaded tools in load order", () => {
  const deferred = mcpTools(20);
  const tools = [...builtIns, ...deferred];
  const inactive = planToolSearch({ tools: [...tools, toolSearch], toolSearch, contextWindow: 1_000_000, loadedOrder: [] });
  assert.equal(inactive.active, false);
  assert.deepEqual(inactive.tools.map((tool) => tool.name), tools.map((tool) => tool.name));

  const plan = planToolSearch({
    tools,
    toolSearch,
    contextWindow: 32_768,
    loadedOrder: ["mcp__fixture__tool_07", "mcp__gone__tool", "mcp__fixture__tool_02"],
  });
  assert.equal(plan.active, true);
  assert.deepEqual(plan.tools.map((tool) => tool.name), [
    "Read",
    "Bash",
    "computer_use_click",
    "mcp__node_repl__js",
    "ToolSearch",
    "mcp__fixture__tool_07",
    "mcp__fixture__tool_02",
  ]);
  const description = plan.tools.find((tool) => tool.name === "ToolSearch")!.description!;
  assert.match(description, /^Loads deferred tools\./);
  assert.match(description, /Deferred tools \(20\)/);
  assert.match(description, /- mcp__fixture__tool_19: Does one thing/);
  // Loading more tools changes nothing before the loaded tools: the prefix stays byte-stable.
  const later = planToolSearch({
    tools,
    toolSearch,
    contextWindow: 32_768,
    loadedOrder: ["mcp__fixture__tool_07", "mcp__fixture__tool_02", "mcp__fixture__tool_11"],
  });
  const prefix = JSON.stringify(plan.tools);
  assert.equal(JSON.stringify(later.tools).startsWith(prefix.slice(0, -1)), true);
});

test("loaded tools are read back from ToolSearch results and direct calls", () => {
  const deferrable = new Set(["mcp__a__one", "mcp__a__two", "mcp__a__three"]);
  const content = formatToolSearchModelContent({
    query: "select:mcp__a__two,mcp__a__one",
    tools: [
      { name: "mcp__a__two", description: "Two.", parameters: schema },
      { name: "mcp__a__one", parameters: schema },
    ],
  });
  assert.match(String(content), /^Loaded 2 tools\./);
  assert.match(String(content), /<tool name="mcp__a__two">\{"description":"Two\.","parameters":/);
  const loaded = collectLoadedDeferredToolNames(
    [
      { role: "user", content: '<tool name="mcp__a__three"> in a user message does not count' },
      { role: "tool", toolName: "ToolSearch", content },
      { role: "assistant", content: "", toolCalls: [{ name: "mcp__a__three" }, { name: "Read" }] },
      { role: "tool", toolName: "ToolSearch", content },
    ],
    deferrable,
  );
  assert.deepEqual(loaded, ["mcp__a__two", "mcp__a__one", "mcp__a__three"]);
});

test("the ToolSearch tool searches the runtime's current deferred tools and never runs them", async () => {
  const deferred = mcpTools(3);
  const entry = createToolSearchToolEntry(() => deferred);
  assert.equal(entry.metadata.readOnly, true);
  assert.equal(entry.permission.needsApproval, false);
  const output = await entry.handler({ query: "select:mcp__fixture__tool_01" }, {} as never);
  assert.deepEqual(output, {
    query: "select:mcp__fixture__tool_01",
    tools: [{ name: "mcp__fixture__tool_01", description: deferred[1]!.description, parameters: schema }],
  });
});

test("tools the turn hides are never in ToolSearch's index", () => {
  const runtime = { messageHistory: { borrowReadOnlyRuntimeEntries: () => [] } } as never;
  const projected = [...builtIns, toolSearch, ...mcpTools(24)];
  const selected = projected.filter((tool) => tool.name !== "ToolSearch");
  const model = { properties: { contextWindow: 32_768 } } as never;
  const hiddenName = "mcp__fixture__tool_07";
  applyRuntimeToolSearch(runtime, selected, projected, model);
  assert.ok(getRuntimeDeferredTools(runtime).some((tool) => tool.name === hiddenName));
  setRuntimeToolSearchHiddenTools(runtime, new Set([hiddenName]));
  assert.equal(getRuntimeDeferredTools(runtime).some((tool) => tool.name === hiddenName), false);
  // Any later plan in the turn (context building, compaction) keeps it out as well.
  const tools = applyRuntimeToolSearch(runtime, selected, projected, model);
  assert.equal(tools.some((tool) => tool.name === hiddenName), false);
  assert.equal(getRuntimeDeferredTools(runtime).length, 23);
  assert.equal(getRuntimeDeferredTools(runtime).some((tool) => tool.name === hiddenName), false);
  // The next turn without hidden tools lists it again.
  setRuntimeToolSearchHiddenTools(runtime, null);
  applyRuntimeToolSearch(runtime, selected, projected, model);
  assert.equal(getRuntimeDeferredTools(runtime).length, 24);
});

test("runtime tool search is stable across steps and keeps loaded tools for the session", () => {
  const history: Array<{ kind?: "message"; message: Record<string, unknown> }> = [];
  const runtime = { messageHistory: { borrowReadOnlyRuntimeEntries: () => history } } as never;
  const projected = [...builtIns, toolSearch, ...mcpTools(24)];
  const selected = projected.filter((tool) => tool.name !== "ToolSearch");
  const model = { properties: { contextWindow: 32_768 } } as never;
  const first = applyRuntimeToolSearch(runtime, selected, projected, model);
  const second = applyRuntimeToolSearch(runtime, selected, projected, model);
  assert.equal(JSON.stringify(second), JSON.stringify(first), "byte-stable between steps");
  assert.equal(first.at(-1)!.name, "ToolSearch");
  assert.equal(getRuntimeDeferredTools(runtime).length, 24);

  history.push({
    message: {
      role: "tool",
      toolName: "ToolSearch",
      content: '<tool name="mcp__fixture__tool_05">{}</tool>',
    },
  });
  const loaded = applyRuntimeToolSearch(runtime, selected, projected, model);
  assert.equal(JSON.stringify(loaded).startsWith(JSON.stringify(first).slice(0, -1)), true);
  assert.equal(loaded.at(-1)!.name, "mcp__fixture__tool_05");
  // Compaction removed the result from history; the tool stays loaded in this runtime.
  history.length = 0;
  assert.equal(applyRuntimeToolSearch(runtime, selected, projected, model).at(-1)!.name, "mcp__fixture__tool_05");
  // Without a model (tool-name lookups) nothing changes and ToolSearch is not listed.
  assert.equal(applyRuntimeToolSearch(runtime, projected, projected, undefined).some((tool) => tool.name === "ToolSearch"), false);
  // A large window turns tool search off and every tool is sent as before.
  const wide = applyRuntimeToolSearch(runtime, selected, projected, { properties: { contextWindow: 1_000_000 } } as never);
  assert.deepEqual(wide.map((tool) => tool.name), selected.map((tool) => tool.name));
  assert.equal(getRuntimeDeferredTools(runtime).length, 0);
});

test("Compact keeps ToolSearch whenever tool search is active", () => {
  const runtime = { messageHistory: { borrowReadOnlyRuntimeEntries: () => [] } } as never;
  const projected = [...builtIns, { name: "Agent", description: "Subagent.", inputSchema: schema }, toolSearch, ...mcpTools(20)];
  const compact = selectPromptProfileTools(projected, { profile: "compact", planEnabled: false });
  assert.equal(compact.some((tool) => tool.name === "ToolSearch"), false, "the profile alone drops it");
  const tools = applyRuntimeToolSearch(runtime, compact, projected, { properties: { contextWindow: 16_384 } } as never);
  assert.deepEqual(tools.map((tool) => tool.name), ["Read", "Bash", "computer_use_click", "mcp__node_repl__js", "ToolSearch"]);
});

// ---------------------------------------------------------------------------
// Model fallback
// ---------------------------------------------------------------------------

test("rate-limit and exhausted-quota, retryable overload and server failures fall back", () => {
  for (const reason of ["rate_limited", "provider_overloaded", "server_error"])
    assert.equal(isModelFallbackEligibleFailure({ reason, retryable: true }), true, reason);
  for (const reason of ["auth_failed", "invalid_request", "context_exceeded", "timeout", "network_error", "cancelled", "unknown"]) {
    assert.equal(isModelFallbackEligibleFailure({ reason, retryable: true }), false, reason);
    assert.equal(isModelFallbackEligibleFailure({ reason, retryable: false }), false, reason);
  }
  // insufficient_quota and spend caps: rate_limited but terminal for the same model.
  assert.equal(isModelFallbackEligibleFailure({ reason: "rate_limited", retryable: false }), true);
  assert.equal(isModelFallbackEligibleFailure({ reason: "provider_overloaded", retryable: false }), false);
  assert.equal(isModelFallbackEligibleFailure({ reason: "server_error", retryable: false }), false);
  for (const code of ["insufficient_quota", "organization_spend_limit_exceeded", "credit_balance_exhausted"]) {
    const mapping = getProviderBusinessCodeMapping(code);
    assert.equal(mapping?.retryable, false, code);
    assert.equal(isModelFallbackEligibleFailure(mapping ?? {}), true, code);
  }
  // Apple Foundation Models: its rate limit (also as an SSE error chunk) falls back; a guardrail
  // refusal never does and says what happened.
  assert.equal(isModelFallbackEligibleFailure(getProviderBusinessCodeMapping("rate_limited") ?? {}), true);
  const guardrail = getProviderBusinessCodeMapping("guardrail_violation");
  assert.equal(guardrail?.retryable, false);
  assert.equal(isModelFallbackEligibleFailure(guardrail ?? {}), false);
  assert.match(guardrail?.message ?? "", /declined this request because of its safety guardrails/);
  assert.equal(describeModelFallbackCause({ statusCode: 429, reason: "rate_limited" }), "429");
  assert.equal(describeModelFallbackCause({ reason: "rate_limited" }), "a rate limit");
  assert.equal(describeModelFallbackCause({ reason: "provider_overloaded" }), "an overloaded error");
  assert.equal(describeModelFallbackCause({ reason: "server_error", statusCode: 200 }), "a server error");
});

test("the fallback list is stored per model, at most three distinct models", () => {
  const list = [
    { providerId: "cloud", modelId: "b" },
    { providerId: "local", modelId: "c" },
  ];
  assert.deepEqual(modelConfigDataSchema.parse({ properties: { fallbackModels: list } }).properties?.fallbackModels, list);
  assert.equal(modelConfigDataSchema.safeParse({ properties: { fallbackModels: [...list, list[0]] } }).success, false);
  assert.equal(
    modelConfigDataSchema.safeParse({
      properties: { fallbackModels: [...list, { providerId: "x", modelId: "d" }, { providerId: "x", modelId: "e" }] },
    }).success,
    false,
  );
  assert.ok("fallbackModels" in manualModelConfigSchema.shape.properties.shape);
  const merged = new ModelPropertiesConfig({ fallbackModels: list }).overlay(new ModelPropertiesConfig({}));
  assert.deepEqual(merged.toJSON().fallbackModels, list);
  assert.equal(new ModelPropertiesConfig({ fallbackModels: null }).toJSON().fallbackModels, undefined);
});

function fakeModel(providerId: string, modelId: string, fallbackModels?: unknown[]) {
  return {
    providerId,
    modelId,
    properties: { contextWindow: 32_768, ...(fallbackModels ? { fallbackModels } : {}) },
    optionSpecs: { maxOutputTokens: { max: 1024 }, reasoningLevel: { values: ["default"] } },
    options: {},
    bind() {
      return this;
    },
  };
}

function fallbackRuntime(catalog: Array<{ providerId: string; modelId: string; disabledReason?: string }>) {
  const events: Array<{ type: string; payload: unknown }> = [];
  const logs: string[] = [];
  const runtime = {
    sessionId: "sess_fallback",
    config: {},
    rootTraceContext: {},
    logger: { warn: (_message: string, context: { event: string }) => logs.push(context.event) },
    modelCatalogPort: {
      listModels: () =>
        catalog.map((entry) => ({ ...entry, reasoningLevels: ["low", "high"], current: false })),
    },
    modelFactory: ({ selection }: { selection: { providerId: string; modelId: string; options?: { reasoningLevel?: string } } }) => {
      if (selection.modelId === "broken") throw new Error("cannot build");
      assert.equal(selection.options?.reasoningLevel, "high", "fallback uses the model's default level");
      return fakeModel(selection.providerId, selection.modelId);
    },
    createEvent: (type: string, payload: unknown) => ({ type, payload }),
    appendEvent: async (event: { type: string; payload: unknown }) => {
      events.push(event);
    },
  };
  return { runtime: runtime as never, events, logs };
}

function rateLimited(statusCode = 429) {
  const error = new Error("Provider rate limited the model request.");
  return Object.assign(error, {
    context: { reason: statusCode >= 500 ? "server_error" : "rate_limited", retryable: true, statusCode },
  });
}

test("a turn walks its first model's list, each model once, and announces each switch", async () => {
  const { runtime, events, logs } = fallbackRuntime([
    { providerId: "cloud", modelId: "b" },
    { providerId: "cloud", modelId: "disabled", disabledReason: "no key" },
    { providerId: "local", modelId: "c" },
  ]);
  const state = {
    model: fakeModel("cloud", "a", [
      { providerId: "cloud", modelId: "missing" },
      { providerId: "cloud", modelId: "disabled" },
      { providerId: "cloud", modelId: "b" },
      { providerId: "local", modelId: "c" },
    ]),
    events: [] as unknown[],
    turnRequestState: { entries: [] },
  } as never as Parameters<typeof switchToModelFallback>[1];

  assert.equal(peekModelFallback(runtime, state)?.model.modelId, "b");
  assert.deepEqual(logs, ["model.fallback.skipped", "model.fallback.skipped"]);
  // Authentication and rejected requests never switch.
  const auth = Object.assign(new Error("auth"), { context: { reason: "auth_failed", retryable: false, statusCode: 401 } });
  assert.equal(await switchToModelFallback(runtime, state, { error: auth, traceContext: {} as never }), false);
  assert.equal(state.model.modelId, "a");

  assert.equal(await switchToModelFallback(runtime, state, { error: rateLimited(), traceContext: {} as never }), true);
  assert.equal(state.model.modelId, "b");
  assert.equal(await switchToModelFallback(runtime, state, { error: rateLimited(503), traceContext: {} as never }), true);
  assert.equal(state.model.modelId, "c");
  // The list is exhausted: the next failure ends the turn as before, without looping back.
  assert.equal(await switchToModelFallback(runtime, state, { error: rateLimited(), traceContext: {} as never }), false);
  assert.equal(state.model.modelId, "c");

  assert.deepEqual(
    events.map((event) => event.type),
    [SessionEventType.ModelFallback, SessionEventType.ModelFallback],
  );
  assert.deepEqual(events[0]!.payload, {
    fromModel: { providerId: "cloud", modelId: "a" },
    toModel: { providerId: "cloud", modelId: "b" },
    cause: "429",
    reason: "rate_limited",
    statusCode: 429,
  });
  assert.equal((events[1]!.payload as { cause: string }).cause, "503");
});

test("a model without a fallback list never switches", async () => {
  const { runtime, events } = fallbackRuntime([{ providerId: "cloud", modelId: "b" }]);
  const state = { model: fakeModel("cloud", "a"), events: [], turnRequestState: { entries: [] } } as never;
  assert.equal(peekModelFallback(runtime, state), undefined);
  assert.equal(await switchToModelFallback(runtime, state, { error: rateLimited(), traceContext: {} as never }), false);
  assert.equal(events.length, 0);
});

test("the adapter's failure classification is read from wrapped errors", () => {
  const inner = rateLimited();
  assert.deepEqual(readFallbackFailure({ message: "outer", cause: { error: inner } }), {
    reason: "rate_limited",
    retryable: true,
    statusCode: 429,
  });
  assert.equal(readFallbackFailure(new Error("plain")), undefined);
});

// ---------------------------------------------------------------------------
// Requests against a local fixture server
// ---------------------------------------------------------------------------

interface Captured {
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

async function withChatServer(
  respond: (index: number) => number,
  run: (baseUrl: string, captured: Captured[]) => Promise<void>,
): Promise<void> {
  const captured: Captured[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    captured.push({ headers: request.headers, body });
    const status = respond(captured.length - 1);
    if (status !== 200) {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Too many requests", type: "rate_limit_error" } }));
      return;
    }
    const base = { id: "chatcmpl-fixture", model: "fixture-model", created: 1, object: "chat.completion.chunk" };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n`);
    response.write(
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
    );
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await run(`http://127.0.0.1:${address.port}/v1`, captured);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

function createFixtureModel(
  baseUrl: string,
  options: { promptCacheKey?: "prompt_cache_key" | "mtplx-session-header" | "llama-cpp-slot"; maxAttempts?: number } = {},
) {
  const registry = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({}),
      api: new ProviderApiConfig({
        type: "openai-chat-completions",
        baseUrl,
        ...(options.promptCacheKey ? { promptCacheKey: options.promptCacheKey } : {}),
      }),
    }),
  );
  if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
  const adapter = new AiSdkModelAdapter({
    env: {},
    retry: { maxAttempts: options.maxAttempts ?? 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
  });
  return adapter.createModel({
    providerId: "fixture-provider",
    modelId: "fixture-model",
    providerConfig: registry.config,
    modelConfig: {
      enabled: true,
      properties: {
        contextWindow: 8192,
        requiresMfjsToolSchema: false,
        inputFormat: { supportsText: true },
        outputFormat: { supportsText: true },
        supportsToolCall: false,
        supportsJsonSchemaOutput: false,
        supportsNativeWebSearch: false,
        supportsMidConversationSystem: true,
      },
      optionSpecs: {
        maxOutputTokens: { max: 128, map: "{}" },
        reasoningLevel: { values: ["default"], map: "{}" },
      },
    } as never,
    options: { maxOutputTokens: 64, reasoningLevel: "default" },
  });
}

async function drain(model: ReturnType<typeof createFixtureModel>, context: Record<string, unknown>) {
  await runWithModelInvocationContext(context as never, async () => {
    for await (const _event of model.streamText({ messages: [{ role: "user", content: "Hi" }] } as never)) {
      // Drain the stream.
    }
  });
}

test("a failure with a fallback available is not retried on the same model", { timeout: 20_000 }, async () => {
  await withChatServer(
    () => 429,
    async (baseUrl, captured) => {
      const model = createFixtureModel(baseUrl, { maxAttempts: 3 });
      await assert.rejects(drain(model, { modelFallbackAvailable: true }), (error: unknown) => {
        const failure = readFallbackFailure(error);
        assert.equal(failure?.reason, "rate_limited");
        assert.equal(failure?.statusCode, 429);
        assert.equal(isModelFallbackEligibleFailure(failure ?? {}), true);
        return true;
      });
      assert.equal(captured.length, 1, "no retry on the same model");
      captured.length = 0;
      await assert.rejects(drain(model, {}));
      assert.equal(captured.length, 3, "without a fallback the retries are unchanged");
    },
  );
});

test("prompt cache keys are sent only as the provider's runtime declares", { timeout: 30_000 }, async () => {
  const sessionKey = derivePromptCacheKey("sess_main")!;
  assert.match(sessionKey, /^orvlet-[0-9a-f]{32}$/);
  assert.equal(derivePromptCacheKey("sess_main", "agent_step"), sessionKey);
  assert.equal(derivePromptCacheKey("sess_main", "context_compaction"), sessionKey);
  assert.notEqual(derivePromptCacheKey("sess_main", "session_title_generation"), sessionKey);
  assert.notEqual(derivePromptCacheKey("sess_subagent"), sessionKey);
  assert.equal(derivePromptCacheKey(undefined), undefined);
  assert.equal(llamaCppSlotForKey(sessionKey), llamaCppSlotForKey(sessionKey));

  await withChatServer(
    () => 200,
    async (baseUrl, captured) => {
      const snapshots: Record<string, { body: Record<string, unknown>; header?: string }> = {};
      for (const mode of [undefined, "prompt_cache_key", "mtplx-session-header", "llama-cpp-slot"] as const) {
        captured.length = 0;
        const model = createFixtureModel(baseUrl, mode ? { promptCacheKey: mode } : {});
        await drain(model, { promptCacheScope: "sess_main" });
        await drain(model, { promptCacheScope: "sess_main" });
        assert.equal(captured.length, 2);
        assert.deepEqual(captured[1]!.body, captured[0]!.body, "identical on every request of the session");
        const { messages: _messages, ...rest } = captured[0]!.body;
        const header = captured[0]!.headers["x-mtplx-session-id"];
        snapshots[mode ?? "none"] = { body: rest, ...(typeof header === "string" ? { header } : {}) };
        assert.doesNotMatch(JSON.stringify(captured[0]), /sess_main/, "the session id itself is never sent");
      }
      const base = snapshots.none!.body;
      assert.equal("prompt_cache_key" in base || "id_slot" in base || "cache_prompt" in base, false);
      assert.equal(snapshots.none!.header, undefined);
      assert.deepEqual(snapshots.prompt_cache_key, { body: { ...base, prompt_cache_key: sessionKey } });
      assert.deepEqual(snapshots["mtplx-session-header"], { body: base, header: sessionKey });
      assert.deepEqual(snapshots["llama-cpp-slot"], {
        body: { ...base, id_slot: llamaCppSlotForKey(sessionKey), cache_prompt: true },
      });

      // A subagent (its own session) and a title request of the main session get other keys.
      captured.length = 0;
      const model = createFixtureModel(baseUrl, { promptCacheKey: "prompt_cache_key" });
      await drain(model, { promptCacheScope: "sess_subagent" });
      await drain(model, { promptCacheScope: "sess_main", modelCall: { operation: "session_title_generation" } });
      await drain(model, {});
      assert.equal(captured[0]!.body.prompt_cache_key, derivePromptCacheKey("sess_subagent"));
      assert.equal(
        captured[1]!.body.prompt_cache_key,
        derivePromptCacheKey("sess_main", "session_title_generation"),
      );
      assert.equal("prompt_cache_key" in captured[2]!.body, false, "no session, no key");

      // Parallel subagents of one type share a family key, only where the key names a cache
      // partition (specs/subagent-prompt-cache-sharing.md).
      const family = "sess_main\u0000subagent\u0000orvlet-general-purpose";
      const familyKey = derivePromptCacheKey(family)!;
      const keys: Record<string, unknown[]> = {};
      for (const mode of ["prompt_cache_key", "mtplx-session-header", "llama-cpp-slot"] as const) {
        captured.length = 0;
        const siblingModel = createFixtureModel(baseUrl, { promptCacheKey: mode });
        await drain(siblingModel, { promptCacheScope: "sess_child_a", promptCacheFamilyScope: family });
        await drain(siblingModel, { promptCacheScope: "sess_child_b", promptCacheFamilyScope: family });
        await drain(siblingModel, {
          promptCacheScope: "sess_child_a",
          promptCacheFamilyScope: family,
          modelCall: { operation: "session_title_generation" },
        });
        keys[mode] = captured.map((request) => request.body.prompt_cache_key ?? request.body.id_slot ?? request.headers["x-mtplx-session-id"]);
      }
      assert.deepEqual(keys.prompt_cache_key, [familyKey, familyKey, derivePromptCacheKey("sess_child_a", "session_title_generation")]);
      assert.deepEqual(keys["mtplx-session-header"], [
        derivePromptCacheKey("sess_child_a"),
        derivePromptCacheKey("sess_child_b"),
        derivePromptCacheKey("sess_child_a", "session_title_generation"),
      ]);
      assert.notEqual(keys["llama-cpp-slot"]![0], keys["llama-cpp-slot"]![1], "slots stay per session");
    },
  );
});

test("the builtin catalog declares cache keys only for runtimes that accept them", () => {
  const catalog = JSON.parse(
    readFileSync(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8"),
  ) as {
    config: {
      providerConfigRules: {
        templateRules: Array<{ templateId: string; config: { api?: { promptCacheKey?: string } } }>;
      };
    };
  };
  const declared = Object.fromEntries(
    catalog.config.providerConfigRules.templateRules
      .filter((rule) => rule.config.api?.promptCacheKey)
      .map((rule) => [rule.templateId, rule.config.api!.promptCacheKey]),
  );
  assert.equal(declared["llama-cpp"], "llama-cpp-slot");
  assert.equal(declared.omlx, "prompt_cache_key");
  assert.equal(declared.mtplx, "mtplx-session-header");
  assert.equal(declared.openai, "prompt_cache_key");
  if ("mlx-serve" in declared) assert.equal(declared["mlx-serve"], "prompt_cache_key");
  for (const templateId of ["ollama", "lm-studio", "mlx-lm", "local-openai-compatible", "anthropic", "google-gemini", "mistral"])
    assert.equal(declared[templateId], undefined, templateId);
  assert.equal(
    completeProviderApiDataSchema.safeParse({
      type: "openai-chat-completions",
      baseUrl: "http://127.0.0.1:8080/v1",
      promptCacheKey: "cache_salt",
    }).success,
    false,
  );
});

test("a fast model that fails three times in a row is skipped until its cooldown ends, then recovers (row 2359)", async () => {
  const { runtime, events, logs } = fallbackRuntime([{ providerId: "local", modelId: "deep" }]);
  let clock = 0;
  setModelCircuitRegistry(runtime, new CircuitBreakerRegistry(3, 1000, () => clock));
  const turn = () =>
    ({
      model: fakeModel("local", "fast", [{ providerId: "local", modelId: "deep" }]),
      events: [] as unknown[],
      turnRequestState: { entries: [] },
    }) as never as Parameters<typeof switchToModelFallback>[1];

  // Trip: two failures keep the circuit closed, so the next turn still starts on the fast model.
  for (let failure = 1; failure <= 3; failure += 1) {
    assert.equal(await skipTrippedModel(runtime, turn(), {} as never), false, `failure ${failure - 1}: fast is still tried`);
    assert.equal(await switchToModelFallback(runtime, turn(), { error: rateLimited(503), traceContext: {} as never }), true);
  }
  // Skip: the tripped model is not sent the request; the turn starts on the deep tier and says why.
  const skipped = turn();
  assert.equal(await skipTrippedModel(runtime, skipped, {} as never), true);
  assert.equal(skipped.model.modelId, "deep");
  assert.equal((events.at(-1)!.payload as { reason: string }).reason, "circuit_open");
  assert.ok(logs.includes("model.fallback.circuit"));
  clock = 999;
  assert.equal(await skipTrippedModel(runtime, turn(), {} as never), true, "still open just before the cooldown ends");

  // Recovery: after the cooldown one trial goes to the fast model; its success closes the circuit.
  clock = 1000;
  assert.equal(await skipTrippedModel(runtime, turn(), {} as never), false);
  recordModelCircuitSuccess(runtime, fakeModel("local", "fast"));
  assert.equal(await skipTrippedModel(runtime, turn(), {} as never), false);
  // A failed trial re-opens it for a full window.
  for (let failure = 0; failure < 3; failure += 1) await switchToModelFallback(runtime, turn(), { error: rateLimited(), traceContext: {} as never });
  clock = 1500;
  assert.equal(await skipTrippedModel(runtime, turn(), {} as never), true);
});

test("a canary candidate takes its share of turns and is rolled back after repeated failures (row 2661)", async () => {
  const { runtime, events } = fallbackRuntime([{ providerId: "local", modelId: "candidate" }, { providerId: "local", modelId: "stable-b" }]);
  let clock = 0;
  setModelCircuitRegistry(runtime, new CircuitBreakerRegistry(3, 1000, () => clock));
  const canary = { providerId: "local", modelId: "candidate", percent: 20 };
  const turn = () =>
    ({
      model: { ...fakeModel("local", "stable", [{ providerId: "local", modelId: "stable-b" }]), properties: { contextWindow: 32_768, fallbackModels: [{ providerId: "local", modelId: "stable-b" }], canaryModel: canary } },
      events: [] as unknown[],
      turnRequestState: { entries: [] },
    }) as never as Parameters<typeof switchToModelFallback>[1];

  // The share is deterministic per turn id and close to the configured percent.
  const keys = Array.from({ length: 2000 }, (_, index) => `turn-${index}`);
  const selected = keys.filter((key) => canaryBucket(key) < canary.percent);
  assert.ok(selected.length > 300 && selected.length < 500, `share ${selected.length}/2000`);
  assert.deepEqual(keys.filter((key) => canaryBucket(key) < canary.percent), selected, "same turn ids, same decision");

  const inShare = selected[0]!;
  const outOfShare = keys.find((key) => canaryBucket(key) >= canary.percent)!;
  const stay = turn();
  assert.equal(await maybeStartOnCanary(runtime, stay, outOfShare, {} as never), false);
  assert.equal(stay.model.modelId, "stable");
  const first = turn();
  assert.equal(await maybeStartOnCanary(runtime, first, inShare, {} as never), true);
  assert.equal(first.model.modelId, "candidate");
  assert.equal((events.at(-1)!.payload as { reason: string }).reason, "canary");

  // Three failures of the candidate take it out of use: the same turn id now stays on the stable model.
  for (let failure = 0; failure < 3; failure += 1) {
    const run = failure === 0 ? first : turn();
    if (failure > 0) assert.equal(await maybeStartOnCanary(runtime, run, inShare, {} as never), true, `failure ${failure}: the candidate is still in use`);
    assert.equal(await switchToModelFallback(runtime, run, { error: rateLimited(503), traceContext: {} as never }), true);
    assert.equal(run.model.modelId, "stable-b", "a failing canary falls back along the origin list");
  }
  const afterRollback = turn();
  assert.equal(await maybeStartOnCanary(runtime, afterRollback, inShare, {} as never), false);
  assert.equal(afterRollback.model.modelId, "stable");
  // After the cooldown the candidate is tried again.
  clock = 1000;
  assert.equal(await maybeStartOnCanary(runtime, turn(), inShare, {} as never), true);
});
