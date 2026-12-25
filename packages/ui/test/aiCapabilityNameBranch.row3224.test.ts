// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/aiCapabilityNameBranch.row3224.test.ts
// Row 3224 (specs/multi-ai-chat.md, "Capabilities, not names"): the composer, the task-options rows
// and the timeline read the AI's capability description and never branch on a provider or agent
// name. This static scan is the guard the spec's "Capability description" section promises: a
// comparison of an agent-identity field against a name literal in these sources fails the suite.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import {
  acpAgentCapabilities,
  aguiAgentCapabilities,
  externalAgentCapabilities,
  orvletModelCapabilities,
} from "@orvlet/shared/ai-participants";

/** Composer, task-options, timeline and runtime turn sources; `composer/` is scanned whole (specs/multi-ai-chat.md, row 3224). */
const SURFACE_FILES = [
  "../src/v4/SessionPane.tsx",
  "../src/v4/ConversationHeader.tsx",
  "../src/v4/ConversationComposer.tsx",
  "../src/v4/ConversationTimeline.tsx",
  "../src/v4/ConversationTurnGroup.tsx",
  "../src/v4/ConversationTurnRow.tsx",
  "../src/v4/TurnAiLabel.tsx",
  "../src/v4/ExternalAgentTaskOptions.tsx",
  "../src/v4/ExternalAgentOptionsBar.tsx",
  "../src/v4/ExternalAgentLoadOptions.tsx",
  "../src/v4/useExternalAgentTaskOptions.ts",
  "../../../apps/orvlet-cli/packages/core/src/runtime/methods/ai-runs.ts",
  "../../../apps/orvlet-cli/packages/core/src/runtime/methods/turn.ts",
  "../../../apps/orvlet-cli/packages/core/src/runtime/methods/turn-command-begin.ts",
  "../../../apps/orvlet-cli/packages/core/src/runtime/methods/external-agent-turn.ts",
  "../../../apps/orvlet-cli/packages/core/src/runtime/methods/switch-external-agent.ts",
  "../../../apps/orvlet-cli/packages/core/src/runtime/methods/external-agent-options.ts",
  "../../../apps/orvlet-cli/packages/core/src/runtime/methods/external-agent-compact.ts",
  "../../../apps/orvlet-cli/packages/core/src/runtime/methods/external-agent-timeline.ts",
];

/** The integrations the row names (specs/multi-ai-chat.md, "Capability description"); a new one is added here. */
const AGENT_NAMES = ["opencode", "claude-code", "claude", "codex", "cursor", "gemini", "grok", "pi", "kiro", "muse", "antigravity", "fx"];
/** Values that pair with a field name in `typeof x === "string"` checks, never an integration id. */
const TYPE_WORDS = new Set(["string", "number", "boolean", "object", "bigint", "symbol", "function", "undefined"]);

// `record.id === "codex"` / `agent.integration !== "claude-code"`: any identity-suffixed field
// compared against an agent-name literal.
const NAME_COMPARISON = new RegExp(`[A-Za-z0-9_$.]*(?:id|Id|name|Name|integration|provider)[A-Za-z0-9_$]*\\s*[!=]==?\\s*"(${AGENT_NAMES.join("|")})"`);
// The same comparison with the literal on the left.
const LITERAL_FIRST = new RegExp(`"(${AGENT_NAMES.join("|")})"\\s*[!=]==?\\s*[A-Za-z0-9_$.]+`);
// The `agentName === "…"` shape the row names: an agent-identity field compared against any string.
const IDENTITY_VS_LITERAL = /\b(?:agentName|agentId|integration|providerId|externalAgentId)\s*[!=]==?\s*"([^"]+)"/;

function branchMatches(line: string): string[] {
  const hits: string[] = [];
  const name = line.match(NAME_COMPARISON);
  if (name) hits.push(`name comparison against "${name[1]}"`);
  const literal = line.match(LITERAL_FIRST);
  if (literal) hits.push(`name comparison with "${literal[1]}" on the left`);
  const identity = line.match(IDENTITY_VS_LITERAL);
  if (identity && !TYPE_WORDS.has(identity[1])) hits.push(`agent-identity field compared against "${identity[1]}"`);
  return hits;
}

async function scanSurfaces(): Promise<string[]> {
  const files = [...SURFACE_FILES];
  for (const entry of await readdir(new URL("../src/v4/composer/", import.meta.url))) {
    if (/\.(ts|tsx)$/.test(entry)) files.push(`../src/v4/composer/${entry}`);
  }
  const violations: string[] = [];
  for (const file of files) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    source.split("\n").forEach((line, index) => {
      for (const hit of branchMatches(line)) violations.push(`${file.replace("../src/", "")}:${index + 1}: ${hit}`);
    });
  }
  return violations;
}

test("no agent or provider name drives the composer, task-options rows or timeline (row 3224)", async () => {
  assert.deepEqual(await scanSurfaces(), []);
});

test("the scan itself rejects the name-branch shapes the row bans", async () => {
  // A guard that matches nothing would pass vacuously; these fixtures prove it fails on a real branch.
  assert.ok(branchMatches(`if (snapshot.config.externalAgent.id === "opencode") return null;`).length > 0);
  assert.ok(branchMatches(`if (agentName === "claude-code") showPlanCard();`).length > 0);
  assert.ok(branchMatches(`const row = agentId !== "codex" ? <Generic /> : <Own />;`).length > 0);
  assert.ok(branchMatches(`{entry.integration === "gemini" ? <GeminiRow /> : null}`).length > 0);
  // `typeof x === "string"` guards are not integrations, and transport discriminants the runtime
  // validates (externalAgentSessionOptionsSchema) are protocol data, not agent names.
  assert.deepEqual(branchMatches(`ok: typeof record.providerId === "string",`), []);
  assert.deepEqual(branchMatches(`const plan = options.execution?.transport === "opencode-http" && options.execution.planMode;`), []);
});

test("the task-options rows follow the capability description, not a literal", async () => {
  // The pane's draft controller takes the AI description from its own hook and the row from taskOptionsEntries.
  const read = (name: string) => readFile(new URL(`../src/v4/${name}`, import.meta.url), "utf8");
  const [pane, controller, sessionAi, taskOptions] = await Promise.all(
    ["SessionPane.tsx", "session-pane/useSessionPaneDraftController.ts", "useSessionPaneSessionAi.ts", "taskOptionsEntries.ts"].map(read),
  );
  assert.ok(pane!.includes("useSessionPaneDraftController("), "SessionPane must use its draft controller");
  assert.ok(controller!.includes("useSessionPaneSessionAi("), "the controller must take the AI description from its hook");
  assert.ok(sessionAi!.includes("resolveSessionAi("), "the hook must reach the AI description through resolveSessionAi");
  assert.ok(taskOptions!.includes('sessionAi.capabilities.session.options === "advertised"'), "the dedicated task-options row must read session.options");
  for (const source of [pane, controller, sessionAi, taskOptions]) assert.ok(!source!.includes('"opencode"'), "no OpenCode name literal may survive in the pane");
});

test("only a session that advertises its options can select the dedicated row (per builder)", () => {
  // Every built-in model, ACP and AG-UI description says `fixed`, whatever its facts: the generic
  // ACP options row needs no name to be chosen. Only a description built with advertisedOptions —
  // what the existing-server integration's port reports — can select the task-options-server row.
  for (const capabilities of [
    orvletModelCapabilities(undefined),
    orvletModelCapabilities({ toolCalling: "native", supportsImages: true }),
    acpAgentCapabilities(),
    acpAgentCapabilities({ loadSession: true, image: true, contextTokens: 200_000 }),
    aguiAgentCapabilities(),
    externalAgentCapabilities("reported", {}),
  ]) {
    assert.equal(capabilities.session.options, "fixed");
  }
  assert.equal(externalAgentCapabilities("reported", { advertisedOptions: true }).session.options, "advertised");
});

test("registry models and external harnesses format picker capability descriptions from one reader (row 3224)", async () => {
  const { buildRegistryModelSelectGroups, enrichSessionAiFromModelView, providerSupportsTaskPresets } = await import(
    "../src/lib/modelSelectionGroups.js"
  );
  const { buildHarnessModelSelectGroup } = await import("../src/lib/modelPickerHarnesses.js");
  const { resolveSessionAi } = await import("@orvlet/shared/ai-participants");

  const view = {
    revision: 1,
    providers: [
      {
        providerId: "orvlet-engine",
        providerName: "Orvlet Engine",
        templateId: "orvlet-engine",
        config: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:48120/v1" }, access: { type: "api-key" } },
        models: [
          {
            modelId: "/Volumes/ExternalModels/Models/Qwen--Qwen3-1.7B-GGUF/Qwen3-1.7B-Q8_0.gguf",
            config: {
              properties: { contextWindow: 40_960, supportsToolCall: true, inputFormat: { supportsImage: false } },
              optionSpecs: { reasoningLevel: { values: ["disabled", "low", "medium", "high"], map: "{}" } },
            },
          },
        ],
      },
      {
        providerId: "apple-foundation-models",
        providerName: "Apple Foundation Models",
        templateId: "apple-foundation-models",
        config: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:18090/v1" }, access: { type: "api-key" } },
        models: [
          {
            modelId: "apple-foundation-model",
            config: {
              properties: { contextWindow: 8_192, supportsToolCall: false, inputFormat: { supportsImage: false } },
              optionSpecs: { reasoningLevel: { values: ["default"], map: "{}" } },
            },
          },
          {
            modelId: "apple-private-cloud-compute",
            config: {
              properties: { contextWindow: 32_768, supportsToolCall: true, inputFormat: { supportsImage: true } },
              optionSpecs: { reasoningLevel: { values: ["disabled", "enabled"], map: "{}" } },
            },
          },
        ],
      },
    ],
  } as never;

  assert.equal(providerSupportsTaskPresets(view, "orvlet-engine"), true);
  assert.equal(providerSupportsTaskPresets(view, "apple-foundation-models"), false);

  const groups = buildRegistryModelSelectGroups("orvlet" as never, view);
  assert.equal(groups[0]?.items[0]?.name, "Qwen3-1.7B-Q8_0");
  assert.equal(
    groups[0]?.items[0]?.optionsLabel,
    "Resumes its session · Tools · Reasoning · Plans · Model choice · 40K window",
  );
  assert.equal(groups[1]?.placement, "local");
  assert.equal(
    groups[1]?.items[0]?.optionsLabel,
    "Resumes its session · Tools · Plans · Model choice · 8K window",
  );

  const harnessGroup = buildHarnessModelSelectGroup([
    { id: "fake", title: "Fake Agent", installed: true, disabled: false, installHint: "", commandLine: "fake" } as never,
  ]);
  assert.equal(harnessGroup?.items[0]?.optionsLabel, "Asks for approval · Plans");

  const enriched = enrichSessionAiFromModelView(resolveSessionAi(undefined), view, {
    providerId: "apple-foundation-models",
    modelId: "apple-foundation-model",
  });
  assert.equal(enriched.ai.location, "local");
  assert.equal(enriched.capabilities.source, "reported");
  assert.equal(enriched.capabilities.streaming.reasoning, false);
  assert.equal(enriched.capabilities.contextWindow.tokens, 8_192);

  const enrichedCloud = enrichSessionAiFromModelView(resolveSessionAi(undefined), view, {
    providerId: "apple-foundation-models",
    modelId: "apple-private-cloud-compute",
  });
  assert.equal(enrichedCloud.ai.location, "cloud");
  assert.equal(enrichedCloud.capabilities.streaming.reasoning, true);
  assert.equal(enrichedCloud.capabilities.contextWindow.tokens, 32_768);
});

test("resolveLargerWindowUpgradeTarget suggests an opted-in 32K sibling only when online and under context pressure", async () => {
  const { resolveLargerWindowUpgradeTarget } = await import(
    "../src/v4/composer/composerContextUsageModel.js"
  );
  const providersEnabled = [
    {
      providerId: "apple-foundation-models",
      models: [
        { modelId: "apple-foundation-model", executable: true, selectable: true, config: { enabled: true, properties: { contextWindow: 8_192 } } },
        { modelId: "apple-private-cloud-compute", executable: true, selectable: true, config: { enabled: true, properties: { contextWindow: 32_768 } } },
      ],
    },
  ];
  const target = resolveLargerWindowUpgradeTarget({
    activeProviderId: "apple-foundation-models",
    activeModelId: "apple-foundation-model",
    currentMaxTokens: 8_192,
    offlineMode: false,
    percent: 65,
    providers: providersEnabled,
  });
  assert.deepEqual(target, {
    providerId: "apple-foundation-models",
    modelId: "apple-private-cloud-compute",
    contextWindow: 32_768,
    label: "Use 32K",
    title: "Switch this conversation to apple-private-cloud-compute (32K)",
    isCrossProvider: false,
    isLocal: false,
  });

  // Never suggest when Work offline is enabled, below 60%, or when sibling is disabled.
  assert.equal(
    resolveLargerWindowUpgradeTarget({
      activeProviderId: "apple-foundation-models",
      activeModelId: "apple-foundation-model",
      currentMaxTokens: 8_192,
      offlineMode: true,
      percent: 80,
      providers: providersEnabled,
    }),
    null,
  );
  assert.equal(
    resolveLargerWindowUpgradeTarget({
      activeProviderId: "apple-foundation-models",
      activeModelId: "apple-foundation-model",
      currentMaxTokens: 8_192,
      offlineMode: false,
      percent: 45,
      providers: providersEnabled,
    }),
    null,
  );
  assert.equal(
    resolveLargerWindowUpgradeTarget({
      activeProviderId: "apple-foundation-models",
      activeModelId: "apple-foundation-model",
      currentMaxTokens: 8_192,
      offlineMode: false,
      percent: 80,
      providers: [
        {
          providerId: "apple-foundation-models",
          models: [
            { modelId: "apple-foundation-model", executable: true, selectable: true, config: { enabled: true, properties: { contextWindow: 8_192 } } },
            { modelId: "apple-private-cloud-compute", executable: true, selectable: true, config: { enabled: false, properties: { contextWindow: 32_768 } } },
          ],
        },
      ],
    }),
    null,
  );
});

test("computeComposerContextBreakdown splits used tokens across categories and computes headroom + cache hits", async () => {
  const { computeComposerContextBreakdown } = await import(
    "../src/v4/composer/composerContextUsageModel.js"
  );
  const breakdown = computeComposerContextBreakdown({
    contextWindow: {
      usedTokens: 4_096,
      maxTokens: 8_192,
      autoCompactThresholdTokens: 5_900,
      cache: { inputTokens: 4_096, cacheReadTokens: 3_600, latestHitRate: 0.88 },
      breakdown: [
        { source: "system_prompt", chars: 2_000 },
        { source: "system_tool_schemas", chars: 1_000 },
        { source: "instructions", chars: 500 },
        { source: "messages", chars: 4_500 },
      ],
    },
  });
  assert.ok(breakdown);
  assert.equal(breakdown.usedTokens, 4_096);
  assert.equal(breakdown.headroomTokens, 4_096);
  assert.equal(breakdown.headroomPercent, 50);
  assert.equal(breakdown.autoCompactThresholdTokens, 5_900);
  assert.equal(breakdown.tokensUntilAutoCompact, 1_804);
  assert.equal(breakdown.cacheReadTokens, 3_600);
  assert.equal(breakdown.cacheHitPercent, 88);
  assert.equal(breakdown.rows.reduce((sum, row) => sum + row.tokens, 0), 4_096);
  assert.deepEqual(
    breakdown.rows.map((row) => row.id),
    ["system_prompt", "tools", "instructions_memory", "messages"],
  );
});
