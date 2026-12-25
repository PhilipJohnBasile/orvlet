// Ledger row 2134: the coding-agent tool profile (specs/flint-model-library.md, "Coding-agent tool
// profile"). A model configured for it is sent only shell, file read/write/edit and file/text search
// tool schemas on the first request, and the first-request token count drops measurably.
import assert from "node:assert/strict";
import test from "node:test";
import { ContextBuilder } from "../apps/orvlet-cli/packages/core/src/context/builder.ts";
import { estimateTokens } from "../apps/orvlet-cli/packages/core/src/context/utils.ts";
import { registerBuiltInTools } from "../apps/orvlet-cli/packages/core/src/tool/handlers/index.ts";
import { projectToolModelContract } from "../apps/orvlet-cli/packages/core/src/tool/model-contract.ts";
import {
  CODING_AGENT_PROFILE_TOOL_NAMES,
  selectPromptProfileTools,
} from "../apps/orvlet-cli/packages/core/src/tool/prompt-profile-tools.ts";
import { orderProviderVisibleToolContracts } from "../apps/orvlet-cli/packages/core/src/tool/provider-visible-order.ts";
import { ToolRegistryImpl } from "../apps/orvlet-cli/packages/core/src/tool/registry.ts";
import { ModelPropertiesConfig, manualModelConfigSchema } from "../packages/provider/src/index.ts";
import { modelPropertiesDataSchema, toolProfileSchema, usesCodingAgentToolProfile } from "../packages/shared/src/model-config.ts";

function builtInTools() {
  const registry = new ToolRegistryImpl();
  registerBuiltInTools(registry, {
    includeAgent: true,
    includeSkill: true,
    includeDynamicWorkflow: true,
    includeRunCode: true,
    silentDuplicateWarnings: true,
    debug: {} as never,
    includeAnswerCard: true,
  } as never);
  return orderProviderVisibleToolContracts(
    registry.toContracts().map((contract) => projectToolModelContract(contract, registry.get(contract.name), {})),
  );
}

const toolJson = (tools: ReturnType<typeof builtInTools>) =>
  JSON.stringify(
    tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } })),
  );

test("the profile offers exactly shell, file read, write, edit and search tools", () => {
  const all = builtInTools();
  const offered = selectPromptProfileTools(all, { profile: "full", planEnabled: false, codingAgentToolProfile: true });
  assert.deepEqual(
    offered.map((tool) => tool.name).sort(),
    ["Bash", "Edit", "Glob", "Grep", "Read", "Write"],
    "no subagent, skill, web, browser, workflow, answer or run-code schema is sent",
  );
  assert.deepEqual([...CODING_AGENT_PROFILE_TOOL_NAMES].sort(), ["Bash", "Edit", "Glob", "Grep", "Read", "Write"]);
  // The selected schemas are the built-in ones, byte for byte.
  for (const tool of offered) assert.deepEqual(tool, all.find((candidate) => candidate.name === tool.name));
});

test("the profile wins over every prompt size, and the model's chosen edit tools stay offered", () => {
  const all = builtInTools();
  for (const profile of ["full", "compact", "minimal", undefined] as const) {
    const names = selectPromptProfileTools(all, { profile, planEnabled: true, codingAgentToolProfile: true }).map((tool) => tool.name).sort();
    assert.deepEqual(names, ["Bash", "Edit", "Glob", "Grep", "Read", "Write"], String(profile));
  }
  const withEditTools = selectPromptProfileTools(all, {
    profile: "full",
    planEnabled: false,
    codingAgentToolProfile: true,
    offerHashlineEdit: true,
    offerApplyPatch: true,
  }).map((tool) => tool.name);
  assert.ok(withEditTools.includes("HashlineEdit") && withEditTools.includes("ApplyPatch"));
  assert.equal(withEditTools.length, 8);
  // Without the profile nothing changes.
  assert.equal(selectPromptProfileTools(all, { profile: "full", planEnabled: false }).length > 20, true);
});

test("the first request's token count drops measurably against Full and Compact", () => {
  const all = builtInTools();
  const full = estimateTokens(toolJson(selectPromptProfileTools(all, { profile: "full", planEnabled: false })));
  const compact = estimateTokens(toolJson(selectPromptProfileTools(all, { profile: "compact", planEnabled: false })));
  const coding = estimateTokens(toolJson(selectPromptProfileTools(all, { profile: "full", planEnabled: false, codingAgentToolProfile: true })));
  console.log(`row2134 tool-schema tokens (estimateTokens): full=${full} compact=${compact} coding-agent=${coding}`);
  assert.ok(coding < compact, `coding ${coding} < compact ${compact}`);
  assert.ok(coding < full * 0.25, `coding ${coding} is under a quarter of full ${full}`);
  // The whole first request (system prompt plus tools) drops too.
  const system = new ContextBuilder({
    workingDirectory: "/Users/someone/projects/app",
    envInfo: {
      cwd: "/Users/someone/projects/app", platform: "darwin", shell: "zsh", osVersion: "darwin 27.0.0 arm64", nodeVersion: "v26.12.0",
      isGitRepository: true, gitBranch: "main", gitMainBranch: "main", gitUser: "Someone", gitStatus: "clean", gitStatusLines: [], recentCommits: [],
    },
    presentationSurface: "orvlet_desktop",
    currentDate: "2026-10-26",
  } as never).build().systemMessages.map((message) => String(message.content)).join("");
  const firstFull = estimateTokens(system) + full;
  const firstCoding = estimateTokens(system) + coding;
  console.log(`row2134 first request tokens: full=${firstFull} coding-agent=${firstCoding}`);
  assert.ok(firstCoding < firstFull - 5_000);
});

test("the choice is a stored per-model property that round-trips and defaults to all tools", () => {
  assert.equal(usesCodingAgentToolProfile(undefined), false);
  assert.equal(usesCodingAgentToolProfile({}), false);
  assert.equal(usesCodingAgentToolProfile({ toolProfile: "all" }), false);
  assert.equal(usesCodingAgentToolProfile({ toolProfile: "coding-agent" }), true);
  assert.equal(toolProfileSchema.safeParse("coding-agent").success, true);
  assert.equal(toolProfileSchema.safeParse("everything").success, false);
  assert.equal(modelPropertiesDataSchema.safeParse({ toolProfile: "coding-agent" }).success, true);
  assert.equal(modelPropertiesDataSchema.safeParse({ toolProfile: "everything" }).success, false);
  assert.ok(manualModelConfigSchema.shape.properties.shape.toolProfile, "the manual model editor may set and clear it");
  const config = new ModelPropertiesConfig({ toolProfile: "coding-agent" });
  assert.equal(config.toJSON().toolProfile, "coding-agent");
  const overlaid = config.overlay(new ModelPropertiesConfig({ toolProfile: null } as never));
  assert.equal(overlaid.toJSON().toolProfile, undefined, "a cleared choice returns to all tools");
});
