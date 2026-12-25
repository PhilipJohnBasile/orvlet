import { ANSWER_CARD_TOOL_CORE_DESCRIPTION, ANSWER_CARD_TOOL_CORE_INPUT_SCHEMA } from "../packages/shared/src/answer-card-tool.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { ContextBuilder } from "../apps/orvlet-cli/packages/core/src/context/builder.ts";
import type { ContextBuilderConfig } from "../apps/orvlet-cli/packages/core/src/context/types.ts";
import { estimateTokens } from "../apps/orvlet-cli/packages/core/src/context/utils.ts";
import { registerBuiltInTools } from "../apps/orvlet-cli/packages/core/src/tool/handlers/index.ts";
import { projectToolModelContract } from "../apps/orvlet-cli/packages/core/src/tool/model-contract.ts";
import {
  COMPACT_ANSWER_CARD_ALL_TYPES_MIN_CONTEXT_WINDOW,
  COMPACT_ANSWER_CARD_MIN_CONTEXT_WINDOW,
  COMPACT_INTEGRATION_DESCRIPTION_MAX_CHARS,
  COMPACT_PROFILE_TOOL_NAMES,
  compactToolContract,
  isCompactIntegrationTool,
  MINIMAL_PARAMETER_DESCRIPTION_MAX_CHARS,
  MINIMAL_PROFILE_TOOL_NAMES,
  MINIMAL_TOOL_DESCRIPTION_MAX_CHARS,
  minimalToolContract,
  selectPromptProfileTools,
} from "../apps/orvlet-cli/packages/core/src/tool/prompt-profile-tools.ts";
import { orderProviderVisibleToolContracts } from "../apps/orvlet-cli/packages/core/src/tool/provider-visible-order.ts";
import { ToolRegistryImpl } from "../apps/orvlet-cli/packages/core/src/tool/registry.ts";
import { resolveRuntimePromptProfile } from "../apps/orvlet-cli/packages/core/src/runtime/helpers/prompt-profile.ts";
import {
  ModelPropertiesConfig,
  manualModelConfigSchema,
  resolvePromptProfile,
} from "../packages/provider/src/index.ts";
import { modelConfigDataSchema } from "../packages/shared/src/model-config.ts";

const COMPACT_TOKEN_BUDGET = 8_400;
const MINIMAL_TOKEN_BUDGET = 3_000;

function envInfo(statusLines = 60) {
  return {
    cwd: "/Users/someone/projects/app",
    platform: "darwin",
    shell: "zsh",
    osVersion: "darwin 27.0.0 arm64",
    nodeVersion: "v26.12.0",
    isGitRepository: true,
    gitBranch: "feature/long-branch-name",
    gitMainBranch: "main",
    gitUser: "Someone",
    gitStatus: "dirty" as const,
    gitStatusLines: Array.from(
      { length: statusLines },
      (_, index) => ` M src/module-${index}/file.ts`,
    ),
    recentCommits: Array.from({ length: 10 }, (_, index) => `abc${index}def fix: change ${index}`),
  };
}

function contextConfig(overrides: Partial<ContextBuilderConfig> = {}): ContextBuilderConfig {
  return {
    workingDirectory: "/Users/someone/projects/app",
    envInfo: envInfo(),
    presentationSurface: "orvlet_desktop",
    currentDate: "2026-09-25",
    memoryRoot: "/Users/someone/.orvlet/cli/memories/projects/app/memory",
    skills: {
      skills: [
        { name: "review", description: "Review a change", path: "/skills/review/SKILL.md" },
      ] as never,
      diagnostics: [],
      totalDiscovered: 1,
    },
    ...overrides,
  };
}

/** Every built-in tool, projected and ordered the way the runtime sends them. */
function providerVisibleBuiltInTools() {
  const registry = new ToolRegistryImpl();
  registerBuiltInTools(registry, {
    includeAgent: true,
    includeSkill: true,
    includeDynamicWorkflow: true,
    // RunCode is registered wherever a separate Node runtime can start; it needs Full.
    includeRunCode: true,
    silentDuplicateWarnings: true,
    // The Debug tool is registered when an adapter is detected; the budget must hold with it.
    debug: {} as never,
    // Every desktop main task offers AnswerCard (specs/intelligent-answers.md).
    includeAnswerCard: true,
  } as never);
  const contracts = registry
    .toContracts()
    .map((contract) => projectToolModelContract(contract, registry.get(contract.name), {}));
  return orderProviderVisibleToolContracts(contracts);
}

/** The JSON a Chat Completions request carries for these tools. */
function providerToolJson(tools: ReturnType<typeof providerVisibleBuiltInTools>): string {
  return JSON.stringify(
    tools.map((tool) => ({
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
    })),
  );
}

function systemText(config: ContextBuilderConfig): string {
  const result = new ContextBuilder(config).build();
  return result.systemMessages.map((message) => String(message.content)).join("");
}

test("auto resolves to compact for local endpoints and small windows, full otherwise", () => {
  assert.equal(
    resolvePromptProfile({ baseUrl: "http://127.0.0.1:11434/v1", contextWindow: 262_144 }),
    "compact",
  );
  assert.equal(resolvePromptProfile({ baseUrl: "http://192.168.1.20:8080/v1" }), "compact");
  assert.equal(resolvePromptProfile({ baseUrl: "http://studio.local:1234/v1" }), "compact");
  assert.equal(
    resolvePromptProfile({ baseUrl: "https://api.example.com/v1", contextWindow: 32_768 }),
    "compact",
  );
  assert.equal(
    resolvePromptProfile({ baseUrl: "https://api.example.com/v1", contextWindow: 16_384 }),
    "compact",
  );
  assert.equal(
    resolvePromptProfile({ baseUrl: "https://api.example.com/v1", contextWindow: 40_960 }),
    "compact",
    "a 40K cloud window cannot hold the full prompt",
  );
  assert.equal(
    resolvePromptProfile({ baseUrl: "https://api.example.com/v1", contextWindow: 65_536 }),
    "full",
  );
  assert.equal(
    resolvePromptProfile({ baseUrl: "https://api.example.com/v1", contextWindow: 200_000 }),
    "full",
  );
  assert.equal(
    resolvePromptProfile({ preference: "auto", baseUrl: "https://api.example.com/v1" }),
    "full",
  );
  assert.equal(resolvePromptProfile({ baseUrl: "not a url" }), "full");
});

test("auto resolves to minimal for context windows of 8K tokens or less, wherever the model runs", () => {
  // Apple's on-device model: loopback endpoint, 8,192-token window.
  assert.equal(
    resolvePromptProfile({ baseUrl: "http://127.0.0.1:18090/v1", contextWindow: 8_192 }),
    "minimal",
  );
  assert.equal(
    resolvePromptProfile({ baseUrl: "https://api.example.com/v1", contextWindow: 4_096 }),
    "minimal",
  );
  assert.equal(
    resolvePromptProfile({ baseUrl: "http://127.0.0.1:11434/v1", contextWindow: 8_193 }),
    "compact",
  );
  // An explicit Compact or Full is the way to give such a model the other tools.
  assert.equal(
    resolvePromptProfile({ preference: "compact", baseUrl: "http://127.0.0.1:18090/v1", contextWindow: 8_192 }),
    "compact",
  );
  // Minimal is never a stored preference.
  assert.equal(
    modelConfigDataSchema.safeParse({ properties: { promptProfile: "minimal" } }).success,
    false,
  );
});

test("an explicit prompt size wins over auto, except Full in a window too small to hold it", () => {
  assert.equal(
    resolvePromptProfile({ preference: "full", baseUrl: "http://127.0.0.1:8080/v1", contextWindow: 131_072 }),
    "full",
  );
  assert.equal(resolvePromptProfile({ preference: "full", baseUrl: "http://127.0.0.1:8080/v1" }), "full", "an unknown window keeps Full");
  // Row 1471: Full measured 41,130 tokens against Qwen3-8B's 40,960-token window and every request was refused.
  assert.equal(
    resolvePromptProfile({ preference: "full", baseUrl: "http://127.0.0.1:8080/v1", contextWindow: 40_960 }),
    "compact",
  );
  assert.equal(
    resolvePromptProfile({ preference: "full", baseUrl: "https://api.example.com/v1", contextWindow: 65_535 }),
    "compact",
  );
  assert.equal(
    resolvePromptProfile({ preference: "full", baseUrl: "https://api.example.com/v1", contextWindow: 65_536 }),
    "full",
  );
  assert.equal(
    resolvePromptProfile({ preference: "full", baseUrl: "http://127.0.0.1:8080/v1", contextWindow: 8192 }),
    "minimal",
  );
  assert.equal(
    resolvePromptProfile({
      preference: "compact",
      baseUrl: "https://api.example.com/v1",
      contextWindow: 1_000_000,
    }),
    "compact",
  );
});

test("the prompt size preference is stored in model configuration and overlays like other properties", () => {
  assert.equal(
    modelConfigDataSchema.safeParse({ properties: { promptProfile: "compact" } }).success,
    true,
  );
  assert.equal(
    modelConfigDataSchema.safeParse({ properties: { promptProfile: "tiny" } }).success,
    false,
  );
  // Files written before the field existed still parse.
  assert.equal(
    modelConfigDataSchema.safeParse({ properties: { contextWindow: 8192 } }).success,
    true,
  );
  const base = new ModelPropertiesConfig({ contextWindow: 8192, promptProfile: "full" });
  assert.equal(base.overlay(new ModelPropertiesConfig({})).toJSON().promptProfile, "full");
  assert.equal(
    base.overlay(new ModelPropertiesConfig({ promptProfile: "compact" })).toJSON().promptProfile,
    "compact",
  );
  // Clearing the preference returns to auto, which is the absent value.
  assert.equal(
    "promptProfile" in base.overlay(new ModelPropertiesConfig({ promptProfile: null })).toJSON(),
    false,
  );
  const manual = manualModelConfigSchema.safeParse({
    enabled: true,
    properties: {
      contextWindow: 8192,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: true,
      promptProfile: "compact",
      inputFormat: { supportsImage: false, supportsVideo: false, supportsPdf: false },
    },
    optionSpecs: {
      reasoningLevel: { values: ["default"], map: "{}" },
      maxOutputTokens: { max: 4096 },
    },
  });
  assert.equal(manual.success, true, JSON.stringify(manual.error?.issues));
});

test("compact offers the core tools and enabled integrations, in the full profile's order", () => {
  const tools = providerVisibleBuiltInTools();
  const compact = selectPromptProfileTools(tools, { profile: "compact", planEnabled: false });
  const names = compact.map((tool) => tool.name);
  assert.ok(names.length > 0);
  for (const name of names)
    assert.ok(COMPACT_PROFILE_TOOL_NAMES.has(name) || isCompactIntegrationTool(name), name);
  for (const required of ["Bash", "Edit", "Read", "WebFetch", "Write"])
    assert.ok(names.includes(required), required);
  assert.deepEqual(
    names,
    tools
      .map((tool) => tool.name)
      .filter((name) => COMPACT_PROFILE_TOOL_NAMES.has(name) || isCompactIntegrationTool(name)),
  );
  const planned = selectPromptProfileTools(tools, { profile: "compact", planEnabled: true });
  assert.ok(planned.some((tool) => tool.name === "ExitPlanMode"));
  assert.ok(
    !names.includes("ExitPlanMode"),
    "plan approval is offered only while plan mode is enabled",
  );
  // Full keeps every tool; ApplyPatch only for models trained on the patch format
  // (specs/patch-and-structural-edit-tools.md), HashlineEdit only for models set to hashline edits
  // (specs/hashline-edits.md).
  const withoutPatch = tools.filter((tool) => tool.name !== "ApplyPatch" && tool.name !== "HashlineEdit").length;
  assert.ok(tools.some((tool) => tool.name === "HashlineEdit"));
  assert.ok(tools.some((tool) => tool.name === "ApplyPatch"));
  assert.equal(
    selectPromptProfileTools(tools, { profile: "full", planEnabled: false }).length,
    withoutPatch,
  );
  assert.equal(
    selectPromptProfileTools(tools, { profile: undefined, planEnabled: false }).length,
    withoutPatch,
  );
  assert.equal(
    selectPromptProfileTools(tools, { profile: "full", planEnabled: false, offerApplyPatch: true }).length,
    tools.length - 1,
  );
  assert.equal(
    selectPromptProfileTools(tools, { profile: "full", planEnabled: false, offerApplyPatch: true, offerHashlineEdit: true }).length,
    tools.length,
  );
  // Compact keeps Bash's schema and drops only the example list from its parameter help.
  const bash = compact.find((tool) => tool.name === "Bash")!;
  const fullBash = tools.find((tool) => tool.name === "Bash")!;
  assert.deepEqual(
    Object.keys(bash.inputSchema.properties as object),
    Object.keys(fullBash.inputSchema.properties as object),
  );
  assert.ok(JSON.stringify(bash).length < JSON.stringify(fullBash).length);
});

test("compact keeps the tools the user turned on: MCP servers, Browser Use and Computer Use", () => {
  const schema = { type: "object", properties: {} } as const;
  const longDescription = `Searches the user's notes. ${"It supports many filters. ".repeat(60)}`;
  const tools = [
    { name: "Read", description: "Read a file", inputSchema: schema },
    { name: "Agent", description: "Start a subagent", inputSchema: schema },
    { name: "mcp__notes__search", description: longDescription, inputSchema: schema },
    { name: "mcp__node_repl__js", description: longDescription, inputSchema: schema },
    { name: "mcp__apple_data__calendar_list_events", description: "List events", inputSchema: schema },
    { name: "computer_use_click", description: "Click", inputSchema: schema },
    { name: "AccountRead", description: "Read a project account", inputSchema: schema },
    { name: "AccountWrite", description: "Write with explicit approval", inputSchema: schema },
  ];
  const compact = selectPromptProfileTools(tools, { profile: "compact", planEnabled: false });
  assert.deepEqual(
    compact.map((tool) => tool.name),
    ["Read", "mcp__notes__search", "mcp__node_repl__js", "mcp__apple_data__calendar_list_events", "computer_use_click", "AccountRead", "AccountWrite"],
  );
  const notes = compact.find((tool) => tool.name === "mcp__notes__search")!;
  assert.ok(notes.description!.length <= COMPACT_INTEGRATION_DESCRIPTION_MAX_CHARS + 1);
  assert.ok(notes.description!.startsWith("Searches the user's notes."));
  assert.equal(notes.inputSchema, schema);
  // Browser Use's description is its API reference and is kept whole.
  assert.equal(compact.find((tool) => tool.name === "mcp__node_repl__js")!.description, longDescription);
});

test(`the compact system prompt and tool schemas stay within ${COMPACT_TOKEN_BUDGET} tokens`, () => {
  const tools = providerVisibleBuiltInTools();
  const compactTools = selectPromptProfileTools(tools, { profile: "compact", planEnabled: true });
  const compactNames = compactTools.map((tool) => tool.name);
  assert.ok(compactNames.includes("Debug"), "Compact keeps Debug when an adapter is available");
  assert.ok(compactNames.includes("Grep"), "Compact keeps in-process content search");
  assert.ok(
    compactNames.includes("ExitPlanMode"),
    "Compact keeps plan approval while plan mode is enabled",
  );
  const compactExitPlanMode = compactTools.find((tool) => tool.name === "ExitPlanMode")!;
  const fullExitPlanMode = tools.find((tool) => tool.name === "ExitPlanMode")!;
  assert.deepEqual(compactExitPlanMode.inputSchema, fullExitPlanMode.inputSchema);
  assert.match(compactExitPlanMode.description!, /only in plan mode/i);
  assert.match(compactExitPlanMode.description!, /coding task/i);
  assert.match(
    compactExitPlanMode.description!,
    /complete plan as a Markdown checklist/i,
  );
  assert.match(
    compactExitPlanMode.description!,
    /user reviews and edits it before approving/i,
  );
  assert.match(
    compactExitPlanMode.description!,
    /requests user approval; it does not grant approval/i,
  );
  assert.match(compactExitPlanMode.description!, /research-only tasks/i);
  assert.match(compactExitPlanMode.description!, /asking the user before presenting the plan/i);
  assert.match(compactExitPlanMode.description!, /available question tool when offered/i);
  assert.doesNotMatch(compactExitPlanMode.description!, /AskUserQuestion/);
  assert.equal(compactTools.some((tool) => tool.name === "AskUserQuestion"), false);
  const fullSelectedExitPlanMode = selectPromptProfileTools(tools, {
    profile: "full",
    planEnabled: true,
  }).find((tool) => tool.name === "ExitPlanMode")!;
  assert.equal(fullSelectedExitPlanMode.description, fullExitPlanMode.description);
  assert.deepEqual(fullSelectedExitPlanMode.inputSchema, fullExitPlanMode.inputSchema);
  const compactSystem = systemText(
    contextConfig({ promptProfile: "compact", guidanceToolNames: compactNames }),
  );
  assert.match(compactSystem, /return the verified value alone/u);
  const compactTokens =
    estimateTokens(compactSystem) + estimateTokens(providerToolJson(compactTools));
  assert.ok(
    compactTokens <= COMPACT_TOKEN_BUDGET,
    `compact prompt is ${compactTokens} estimated tokens`,
  );

  const fullSystem = systemText(
    contextConfig({ guidanceToolNames: tools.map((tool) => tool.name) }),
  );
  const fullTokens = estimateTokens(fullSystem) + estimateTokens(providerToolJson(tools));
  assert.ok(fullTokens > compactTokens * 3, `full ${fullTokens} vs compact ${compactTokens}`);
});

test(`the minimal system prompt and tool schemas stay within ${MINIMAL_TOKEN_BUDGET} tokens`, () => {
  const tools = providerVisibleBuiltInTools();
  const minimalTools = selectPromptProfileTools(tools, { profile: "minimal", planEnabled: true });
  const minimalNames = minimalTools.map((tool) => tool.name);
  const minimalSystem = systemText(
    contextConfig({ promptProfile: "minimal", guidanceToolNames: minimalNames }),
  );
  assert.match(minimalSystem, /return the verified value alone/u);
  const minimalTokens =
    estimateTokens(minimalSystem) + estimateTokens(providerToolJson(minimalTools));
  assert.ok(
    minimalTokens <= MINIMAL_TOKEN_BUDGET,
    `minimal prompt is ${minimalTokens} estimated tokens`,
  );
  // Minimal keeps the compact rules.
  assert.match(minimalSystem, /Decline requests for malware/);
  assert.match(minimalSystem, /A denied call means the user declined it/);
});

test("minimal offers only the file and shell core with short descriptions and unchanged schemas", () => {
  const schema = { type: "object", properties: {} } as const;
  const integrations = [
    { name: "mcp__notes__search", description: "Search notes", inputSchema: schema },
    { name: "mcp__node_repl__js", description: "Browser Use", inputSchema: schema },
    { name: "computer_use_click", description: "Click", inputSchema: schema },
  ];
  const tools = [...providerVisibleBuiltInTools(), ...integrations];
  const minimal = selectPromptProfileTools(tools, { profile: "minimal", planEnabled: false });
  const names = minimal.map((tool) => tool.name);
  assert.deepEqual(
    names,
    tools.map((tool) => tool.name).filter((name) => MINIMAL_PROFILE_TOOL_NAMES.has(name)),
  );
  for (const required of ["Bash", "Edit", "Read", "Write"]) assert.ok(names.includes(required), required);
  for (const absent of ["Debug", "SearchSessions", "TodoWrite", "WebFetch", "WebSearch", "Agent", "mcp__notes__search", "mcp__node_repl__js", "computer_use_click"])
    assert.ok(!names.includes(absent), absent);
  assert.ok(
    selectPromptProfileTools(tools, { profile: "minimal", planEnabled: true }).some(
      (tool) => tool.name === "ExitPlanMode",
    ),
  );
  for (const tool of minimal) {
    const full = tools.find((candidate) => candidate.name === tool.name)!;
    assert.ok(tool.description!.length <= MINIMAL_TOOL_DESCRIPTION_MAX_CHARS + 1, tool.name);
    const properties = tool.inputSchema.properties as Record<string, { description?: string; type?: unknown }>;
    const fullProperties = full.inputSchema.properties as Record<string, { type?: unknown }>;
    assert.deepEqual(Object.keys(properties), Object.keys(fullProperties), tool.name);
    assert.deepEqual(tool.inputSchema.required, full.inputSchema.required, tool.name);
    for (const [key, property] of Object.entries(properties)) {
      assert.deepEqual(property.type, fullProperties[key]!.type, `${tool.name}.${key}`);
      if (property.description !== undefined)
        assert.ok(property.description.length <= MINIMAL_PARAMETER_DESCRIPTION_MAX_CHARS + 1, `${tool.name}.${key}`);
    }
  }
});

test("compact and minimal shorten nested schema descriptions without changing schema shapes (row 1732)", () => {
  const long = "First sentence stays. Second sentence explains at length why this option exists and when a caller would ever choose it over the default behavior.";
  const tool = {
    name: "Debug",
    description: "Synthetic tool with nested schema prose.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["launch", "stop"], description: long },
        options: {
          type: "object",
          description: long,
          properties: { verbose: { type: "boolean", description: long } },
          required: ["verbose"],
        },
        items: { type: "array", items: { type: "object", properties: { path: { type: "string", description: long } } } },
      },
    },
  } as never;
  type Schema = {
    required?: string[];
    properties: Record<string, { description?: string; enum?: unknown; properties?: Record<string, { description?: string }>; items?: { properties?: Record<string, { description?: string }> } }>;
  };
  for (const project of [compactToolContract, minimalToolContract] as const) {
    const projected = project(tool) as unknown as { inputSchema: Schema };
    const properties = projected.inputSchema.properties;
    assert.deepEqual(Object.keys(properties), ["action", "options", "items"]);
    assert.deepEqual(projected.inputSchema.required, ["action"]);
    assert.deepEqual(properties.action!.enum, ["launch", "stop"]);
    // A top-level property keeps a (shortened) description; nested ones are dropped where the
    // profile drops them (Debug in Compact, everything in Minimal) or shortened where kept.
    assert.ok(properties.action!.description !== undefined && properties.action!.description.length < long.length);
    assert.equal(properties.options!.properties!.verbose!.description, undefined);
    assert.equal(properties.items!.items!.properties!.path!.description, undefined);
  }
  // A tool without a nested-drop rule keeps shortened nested descriptions in Compact.
  const kept = compactToolContract({ ...(tool as object), name: "OtherTool" } as never) as unknown as { inputSchema: Schema };
  const nested = kept.inputSchema.properties.options!.properties!.verbose!.description;
  assert.ok(nested !== undefined && nested.length < long.length && nested.startsWith("First sentence stays."));

  // Minimal keeps less git context than Compact (windows of 8K tokens or less).
  const statusLines = (text: string) => text.split(" M src/module-").length - 1;
  const minimalText = systemText(contextConfig({ promptProfile: "minimal", guidanceToolNames: ["Read"] }));
  const compactText = systemText(contextConfig({ promptProfile: "compact", guidanceToolNames: ["Read"] }));
  assert.ok(statusLines(minimalText) <= 5, `minimal git status lines: ${statusLines(minimalText)}`);
  assert.ok(statusLines(compactText) > statusLines(minimalText), "compact keeps more git status than minimal");
});

test("compact and minimal tell the model to name a missing tool instead of claiming its action", () => {
  // Compact offers no Agent tool. Asked for subagents, Qwen3-8B on Compact answered that "the three
  // subagents have been launched" without calling any tool (row 1120 receipt).
  for (const profile of ["compact", "minimal"] as const) {
    const text = systemText(contextConfig({ promptProfile: profile, guidanceToolNames: ["Read"] }));
    assert.match(text, /Never claim an action you did not take/, profile);
    assert.match(text, /imitate it with another tool \(an echo is not a subagent\)/, profile);
    assert.match(text, /Subagents, workflows and skills are not available here; if a request needs one, say so/, profile);
  }
});

test("compact keeps the safety, permission, confirmation and reporting rules", () => {
  const compact = systemText(
    contextConfig({ promptProfile: "compact", guidanceToolNames: ["Read"] }),
  );
  assert.match(compact, /Decline requests for malware/);
  assert.match(compact, /A denied call means the user declined it/);
  assert.match(compact, /Confirm before hard-to-reverse or outward-facing actions/);
  assert.match(compact, /Look at a target before deleting or overwriting it/);
  assert.match(compact, /Report outcomes faithfully/);
  assert.match(compact, /\/Users\/someone\/\.orvlet\/cli\/memories\/projects\/app\/memory\//);
  assert.doesNotMatch(compact, /::code-comment/);
  // Git status is capped.
  assert.match(compact, /src\/module-19\/file\.ts/);
  assert.doesNotMatch(compact, /src\/module-20\/file\.ts/);
  assert.match(compact, /\.\.\. \(40 more\)/);
  // The skills listing is not attached without the Skill tool.
  const result = new ContextBuilder(
    contextConfig({ promptProfile: "compact", guidanceToolNames: ["Read"] }),
  ).build();
  assert.equal(
    result.metaUserAttachments.some((attachment) => attachment.source === "skills_listing"),
    false,
  );
});

test("the prompt prefix is byte-stable across turns and dates", () => {
  for (const promptProfile of ["compact", "full"] as const) {
    const first = new ContextBuilder(
      contextConfig({ promptProfile, currentDate: "2026-09-25" }),
    ).build();
    const second = new ContextBuilder(
      contextConfig({ promptProfile, currentDate: "2026-09-26" }),
    ).build();
    const gitBlock = first.systemMessages.find((message) => String(message.content).includes("gitStatus:"));
    assert.ok(gitBlock);
    assert.equal(gitBlock.cacheControl, undefined);
    assert.ok(first.systemMessages.some((message) => message.cacheControl));
    assert.deepEqual(second.systemMessages, first.systemMessages, promptProfile);
    const system = first.systemMessages.map((message) => String(message.content)).join("");
    assert.doesNotMatch(
      system,
      /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/,
      "no timestamps in the system prompt",
    );
    assert.doesNotMatch(
      system,
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      "no random ids",
    );
    assert.doesNotMatch(system, /2026-09-2[56]/, "the date follows the system prompt");
  }
  const tools = providerVisibleBuiltInTools();
  assert.equal(
    providerToolJson(selectPromptProfileTools(tools, { profile: "compact", planEnabled: false })),
    providerToolJson(
      selectPromptProfileTools(providerVisibleBuiltInTools(), {
        profile: "compact",
        planEnabled: false,
      }),
    ),
  );
});

test("subagents, workflow actors and custom prompts keep their configured prompt and tools", () => {
  const model = { promptProfile: "compact" } as never;
  assert.equal(resolveRuntimePromptProfile({ config: {} } as never, model), "compact");
  assert.equal(resolveRuntimePromptProfile({ config: {} } as never, undefined), undefined);
  assert.equal(
    resolveRuntimePromptProfile(
      { config: { subagentContext: { agentPrompt: "x" } } } as never,
      model,
    ),
    undefined,
  );
  assert.equal(
    resolveRuntimePromptProfile({ config: { workflowActor: {} } } as never, model),
    undefined,
  );
  assert.equal(
    resolveRuntimePromptProfile({ config: { systemPrompt: "Custom" } } as never, model),
    undefined,
  );
  assert.equal(
    resolveRuntimePromptProfile({ config: { taskType: "workflow_child" } } as never, model),
    undefined,
  );
  const custom = systemText(
    contextConfig({ promptProfile: "compact", customSystemPrompt: "Custom body" }),
  );
  assert.match(custom, /Custom body/);
});

test("Compact never offers the desktop-only chapter and suggestion tools; Full does", () => {
  // specs/session-chapters.md, specs/suggested-tasks.md: these tools stay out of the 8K budget.
  const registry = new ToolRegistryImpl();
  registerBuiltInTools(registry, {
    includeAgent: true,
    includeSkill: true,
    includeSessionChapters: true,
    includeSuggestedTasks: true,
    silentDuplicateWarnings: true,
  } as never);
  const tools = orderProviderVisibleToolContracts(
    registry
      .toContracts()
      .map((contract) => projectToolModelContract(contract, registry.get(contract.name), {})),
  );
  const desktopOnly = ["MarkChapter", "SuggestTask", "DismissSuggestedTask"];
  const full = selectPromptProfileTools(tools, { profile: "full", planEnabled: true }).map(
    (tool) => tool.name,
  );
  for (const name of desktopOnly) assert.ok(full.includes(name), name);
  const compact = selectPromptProfileTools(tools, { profile: "compact", planEnabled: true }).map(
    (tool) => tool.name,
  );
  for (const name of desktopOnly) {
    assert.ok(!compact.includes(name), name);
    assert.ok(!COMPACT_PROFILE_TOOL_NAMES.has(name), name);
  }
});

test("RunCode needs Full; extension tools stay in Compact but not in Minimal", () => {
  const tools = providerVisibleBuiltInTools();
  assert.ok(tools.some((tool) => tool.name === "RunCode"), "Full offers RunCode");
  const extensionTool = {
    name: "ext__notes__search",
    description: "Search notes.",
    inputSchema: { type: "object", properties: {} },
  };
  const withExtension = [...tools, extensionTool] as typeof tools;
  const compact = selectPromptProfileTools(withExtension, { profile: "compact", planEnabled: false });
  assert.equal(compact.some((tool) => tool.name === "RunCode"), false);
  assert.equal(compact.some((tool) => tool.name === "ext__notes__search"), true);
  assert.equal(isCompactIntegrationTool("ext__notes__search"), true);
  const minimal = selectPromptProfileTools(withExtension, { profile: "minimal", planEnabled: false });
  assert.equal(minimal.some((tool) => tool.name === "RunCode"), false);
  assert.equal(minimal.some((tool) => tool.name === "ext__notes__search"), false);
});

test("compact keeps MemoryRetain when project memory is on, and its Memory section names it (row 566)", async (t) => {
  const { memoryToolEntries } = await import("../apps/orvlet-cli/packages/core/src/tool/handlers/memory-tools.ts");
  const registry = new ToolRegistryImpl();
  for (const entry of memoryToolEntries) registry.register(entry);
  const memoryTools = registry
    .toContracts()
    .map((contract) => projectToolModelContract(contract, registry.get(contract.name), {}));
  const tools = orderProviderVisibleToolContracts([...providerVisibleBuiltInTools(), ...memoryTools]);
  const compactTools = selectPromptProfileTools(tools, { profile: "compact", planEnabled: true });
  const compactNames = compactTools.map((tool) => tool.name);
  assert.ok(compactNames.includes("MemoryRetain"), compactNames.join(", "));
  for (const name of ["MemoryRecall", "MemoryReflect", "MemoryEdit"]) assert.ok(!compactNames.includes(name), `${name} stays Full-only`);
  assert.ok(!MINIMAL_PROFILE_TOOL_NAMES.has("MemoryRetain"));

  const withTools = systemText(contextConfig({ promptProfile: "compact", guidanceToolNames: compactNames }));
  assert.match(withTools, /save it in the same turn with MemoryRetain/u);
  assert.doesNotMatch(withTools, /write one Markdown file per fact/u);
  // Without the tools (memory tools not registered) the Write/Edit instruction stays.
  const withoutTools = systemText(
    contextConfig({ promptProfile: "compact", guidanceToolNames: compactNames.filter((name) => !name.startsWith("Memory")) }),
  );
  assert.match(withoutTools, /write one Markdown file per fact/u);

  // The memory tools cost tokens only while memory is on; record the measured total (MemoryRetain
  // plus the InspectImage contract measured 9,281 on 2026-10-18).
  const tokens = estimateTokens(withTools) + estimateTokens(providerToolJson(compactTools));
  t.diagnostic(`compact prompt with memory tools: ${tokens} estimated tokens`);
  assert.ok(tokens <= COMPACT_TOKEN_BUDGET + 900, `compact prompt with memory tools is ${tokens} estimated tokens`);
});

test("compact keeps Canvas, Whiteboard, Chart and ImageSearch, with a flattened Whiteboard schema the handler still validates (row 1732)", async () => {
  const tools = providerVisibleBuiltInTools();
  const compact = selectPromptProfileTools(tools, { profile: "compact", planEnabled: true });
  for (const name of ["Canvas", "Whiteboard", "Chart", "ImageSearch"]) {
    assert.ok(compact.some((tool) => tool.name === name), name);
  }
  const whiteboard = compact.find((tool) => tool.name === "Whiteboard")!;
  const fullWhiteboard = tools.find((tool) => tool.name === "Whiteboard")!;
  // Full sends the same flattened schema now (the Full-seed budget); both stay under half the
  // generated per-kind union in the contracts package.
  assert.deepEqual(whiteboard.inputSchema, fullWhiteboard.inputSchema);
  assert.deepEqual(whiteboard.description, fullWhiteboard.description);
  for (const kind of ["rect", "ellipse", "diamond", "frame", "line", "arrow", "text", "note"]) {
    assert.match(whiteboard.description!, new RegExp(kind), kind);
  }
  // A call shaped by the flattened schema is accepted by the handler's own validation.
  const { WhiteboardInputJsonSchema, WhiteboardInputSchema } = await import("../apps/orvlet-cli/packages/contracts/src/tools/whiteboard.ts");
  assert.ok(JSON.stringify(whiteboard.inputSchema).length < JSON.stringify(WhiteboardInputJsonSchema).length / 2);
  const call = {
    action: "apply",
    board: "ideas",
    operations: [
      { op: "addShape", shape: { id: "s1", kind: "rect", x: 10, y: 20, width: 100, height: 50, stroke: "#fff", strokeWidth: 2 } },
      { op: "addShape", shape: { id: "s2", kind: "text", x: 10, y: 90, size: 16, fill: "#ffffff", text: "Hi" } },
    ],
  };
  assert.equal(WhiteboardInputSchema.safeParse(call).success, true);
  // Compact schemas carry no $schema marker or numeric limits; names and required fields stay.
  const bash = compact.find((tool) => tool.name === "Bash")!;
  assert.doesNotMatch(JSON.stringify(bash.inputSchema), /\$schema|maxLength/);
  assert.deepEqual(bash.inputSchema.required, tools.find((tool) => tool.name === "Bash")!.inputSchema.required);
});

test("a whole-tool-set step hand-sizes the specialised families' advertised schemas; names, enums and required fields stay", async () => {
  // specs/provider-neutral-models.md, "Prompt size" (the Full-seed bullet): derived from the
  // generated schemas, so fields cannot drift; runtime schemas stay authoritative.
  const tools = providerVisibleBuiltInTools();
  const full = selectPromptProfileTools(tools, { profile: "full", planEnabled: false });
  const before = tools.find((tool) => tool.name === "security_finding")!;
  const after = full.find((tool) => tool.name === "security_finding")!;
  assert.ok(before && after);
  assert.ok(JSON.stringify(after.inputSchema).length < JSON.stringify(before.inputSchema).length / 2);
  assert.doesNotMatch(JSON.stringify(after.inputSchema), /"description":|maxLength|minimum/u);
  assert.deepEqual(
    Object.keys((after.inputSchema as { properties: object }).properties).sort(),
    Object.keys((before.inputSchema as { properties: object }).properties).sort(),
  );
  assert.deepEqual(after.inputSchema.required, before.inputSchema.required);
  assert.equal(after.description, before.description, "tool descriptions stay whole");
  // Tools outside the specialised families are sent unchanged.
  assert.deepEqual(
    full.find((tool) => tool.name === "Bash")?.inputSchema,
    tools.find((tool) => tool.name === "Bash")?.inputSchema,
  );
  // A call shaped by the hand-sized schema passes the handler's own runtime validation.
  const { SecurityFindingInputSchema } = await import(
    "../apps/orvlet-cli/packages/contracts/src/tools/security-validation.ts"
  );
  const required = (after.inputSchema.required ?? []) as string[];
  const properties = (after.inputSchema as { properties: Record<string, { type?: string; enum?: unknown[] }> }).properties;
  const call: Record<string, unknown> = {};
  for (const name of required) {
    const property = properties[name]!;
    call[name] = property.enum ? property.enum[0] : property.type === "integer" || property.type === "number" ? 1 : property.type === "array" ? [] : property.type === "boolean" ? true : property.type === "object" ? {} : "x";
  }
  assert.equal(SecurityFindingInputSchema.safeParse(call).success, true, JSON.stringify(call));
});

test("AnswerCard is registered only for the desktop, offered by Full and by Compact from a 32K window (every type from 64K), never Minimal", () => {
  // specs/intelligent-answers.md, "Constrained card generation".
  const names = (includeAnswerCard: boolean) => {
    const registry = new ToolRegistryImpl();
    registerBuiltInTools(registry, { includeAnswerCard, silentDuplicateWarnings: true } as never);
    return orderProviderVisibleToolContracts(
      registry.toContracts().map((contract) => projectToolModelContract(contract, registry.get(contract.name), {})),
    );
  };
  assert.equal(names(false).some((tool) => tool.name === "AnswerCard"), false, "terminal sessions have no card renderer");
  const tools = names(true);
  const answerCard = tools.find((tool) => tool.name === "AnswerCard");
  assert.ok(answerCard);
  assert.ok((answerCard.inputSchema as { $defs?: unknown }).$defs, "the card schema is sent whole");
  const offered = (profile: "full" | "compact", contextWindow?: number) =>
    selectPromptProfileTools(tools, { profile, planEnabled: false, ...(contextWindow ? { contextWindow } : {}) }).find((tool) => tool.name === "AnswerCard");
  assert.deepEqual(offered("full")?.inputSchema, answerCard.inputSchema, "Full always offers the whole schema");
  // Compact offers it only from a 32K window, so smaller windows keep the 8,400-token budget; below a
  // 64K window only the core career and whatif types (row 1464), from 64K every type.
  assert.deepEqual(offered("compact", COMPACT_ANSWER_CARD_MIN_CONTEXT_WINDOW)?.inputSchema, ANSWER_CARD_TOOL_CORE_INPUT_SCHEMA);
  assert.equal(offered("compact", COMPACT_ANSWER_CARD_MIN_CONTEXT_WINDOW)?.description, ANSWER_CARD_TOOL_CORE_DESCRIPTION);
  assert.deepEqual(offered("compact", COMPACT_ANSWER_CARD_ALL_TYPES_MIN_CONTEXT_WINDOW - 1)?.inputSchema, ANSWER_CARD_TOOL_CORE_INPUT_SCHEMA);
  assert.deepEqual(offered("compact", COMPACT_ANSWER_CARD_ALL_TYPES_MIN_CONTEXT_WINDOW)?.inputSchema, answerCard.inputSchema);
  // The core schema is a per-type union; the flattened Full schema names its types in one enum.
  const types = (schema: unknown) => {
    const card = (schema as {
      properties: { card: { anyOf?: Array<{ properties: { type: { const: string } } }>; properties?: { type?: { enum?: string[] } } } };
    }).properties.card;
    return card.anyOf ? card.anyOf.map((option) => option.properties.type.const) : (card.properties?.type?.enum ?? []);
  };
  assert.deepEqual(types(answerCard.inputSchema), ["career", "whatif", "places", "diagram", "scene", "board", "form", "tool"]);
  assert.deepEqual(types(ANSWER_CARD_TOOL_CORE_INPUT_SCHEMA), ["career", "whatif"]);
  assert.equal(offered("compact", COMPACT_ANSWER_CARD_MIN_CONTEXT_WINDOW - 1), undefined);
  assert.equal(offered("compact"), undefined, "an unknown window gets no AnswerCard");
  assert.equal(
    selectPromptProfileTools(tools, { profile: "minimal", planEnabled: false }).some((tool) => tool.name === "AnswerCard"),
    false,
  );
});
