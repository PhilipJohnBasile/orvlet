import assert from "node:assert/strict";
import test from "node:test";
import {
  compileSystemPromptForProfile,
  verifyMandatorySafetyInvariants,
} from "@orvlet/shared/system-prompt-profiles";
import { parseTaskContinuationCommand } from "@orvlet/shared";
import { STATE_FILE_HANDOFF_COMMAND } from "@orvlet/shared/state-file-handoff";
import { ContextBuilder } from "../src/context/builder.ts";
import { registerBuiltInTools } from "../src/tool/handlers/index.ts";
import { projectToolModelContract } from "../src/tool/model-contract.ts";
import { selectPromptProfileTools } from "../src/tool/prompt-profile-tools.ts";
import { ToolRegistryImpl } from "../src/tool/registry.ts";
import {
  projectRuntimeStartupPromptBudget,
  resolveRuntimePromptProfile,
  resolveRuntimeSystemPromptSelection,
} from "../src/runtime/helpers/prompt-profile.ts";
import { parseHandoffFileCommand } from "../src/runtime/helpers/commands.ts";

function sampleEnvInfo() {
  return {
    cwd: "/Users/dev/orvlet",
    platform: "darwin",
    shell: "zsh",
    osVersion: "darwin 27.0.0 arm64",
    nodeVersion: "v26.12.0",
    isGitRepository: true,
    gitBranch: "feature/compact-profiles",
    gitMainBranch: "main",
    gitUser: "Dev",
    gitStatus: "dirty" as const,
    gitStatusLines: Array.from({ length: 30 }, (_, idx) => ` M src/file-${idx}.ts`),
    recentCommits: Array.from({ length: 8 }, (_, idx) => `a1b2c3${idx} feat: step ${idx}`),
  };
}

function builtInTools() {
  const registry = new ToolRegistryImpl();
  registerBuiltInTools(registry, {
    includeAgent: true,
    includeSkill: true,
    includeDynamicWorkflow: true,
    includeRunCode: true,
    silentDuplicateWarnings: true,
    includeAnswerCard: true,
  } as never);
  return registry
    .toContracts()
    .map((contract) => projectToolModelContract(contract, registry.get(contract.name), {}));
}

test("core runtime resolves model-tier system prompt profiles and projects monotonic startup token budgets", () => {
  const tools = builtInTools();
  const baseRuntime = (systemPromptProfile?: "frontier-full" | "local-compact-mid" | "local-minimal") => ({
    config: { ...(systemPromptProfile ? { systemPromptProfile } : {}) },
  });

  assert.equal(resolveRuntimePromptProfile(baseRuntime("frontier-full"), undefined), "full");
  assert.equal(
    resolveRuntimePromptProfile(baseRuntime("frontier-full"), { promptProfile: "compact" } as never),
    "compact",
  );
  assert.equal(
    resolveRuntimePromptProfile(baseRuntime("frontier-full"), { promptProfile: "minimal" } as never),
    "minimal",
  );
  assert.equal(resolveRuntimePromptProfile(baseRuntime("local-compact-mid"), undefined), "compact");
  assert.equal(resolveRuntimePromptProfile(baseRuntime("local-minimal"), undefined), "minimal");

  const autoSmall = resolveRuntimeSystemPromptSelection(
    baseRuntime(),
    { modelId: "qwen3:8b", properties: { contextWindow: 16_384 } } as never,
    { localEndpoint: true },
  );
  assert.equal(autoSmall.profileId, "local-minimal");
  assert.equal(autoSmall.coreProfile, "minimal");
  assert.equal(autoSmall.explicit, false);

  const autoMid = resolveRuntimeSystemPromptSelection(
    baseRuntime(),
    { modelId: "gemma-4-27b-it", properties: { contextWindow: 32_768 } } as never,
    { localEndpoint: true },
  );
  assert.equal(autoMid.profileId, "local-compact-mid");
  assert.equal(autoMid.coreProfile, "compact");

  const budgets = (["frontier-full", "local-compact-mid", "local-minimal"] as const).map(
    (profileId) => {
      const coreProfile = resolveRuntimePromptProfile(baseRuntime(profileId), undefined)!;
      const selectedTools = selectPromptProfileTools(tools, {
        profile: coreProfile,
        planEnabled: false,
        contextWindow: 16_384,
      });
      const built = new ContextBuilder({
        workingDirectory: "/Users/dev/orvlet",
        envInfo: sampleEnvInfo(),
        presentationSurface: "orvlet_desktop",
        currentDate: "2026-11-21",
        promptProfile: coreProfile,
        guidanceToolNames: selectedTools.map((tool) => tool.name),
      }).build();

      const systemText = built.systemMessages.map((msg) => String(msg.content)).join("\n");
      const invariantCheck = verifyMandatorySafetyInvariants(systemText);
      // Full prompt keeps security + permission rules; compact/minimal keep all four compact rules.
      assert.ok(
        invariantCheck.missingIds.length === 0 || profileId === "frontier-full",
        `${profileId} missing mandatory invariants: ${invariantCheck.missingIds.join(",")}`,
      );
      assert.match(systemText, /Decline requests for malware/u);
      assert.match(systemText, /denied call means the user declined|when a call is declined, respect the decision/u);
      if (profileId !== "frontier-full") {
        assert.equal(systemText.match(/return the verified value alone/gu)?.length, 1);
      }

      return projectRuntimeStartupPromptBudget({
        profileId,
        contextResult: built,
        tools: selectedTools,
        contextWindowTokens: 16_384,
      });
    },
  );

  const [fullBudget, midBudget, minBudget] = budgets as [
    (typeof budgets)[0],
    (typeof budgets)[0],
    (typeof budgets)[0],
  ];
  assert.ok(
    fullBudget.startupPromptTokens > midBudget.startupPromptTokens,
    `full (${fullBudget.startupPromptTokens}) should exceed mid (${midBudget.startupPromptTokens})`,
  );
  assert.ok(
    midBudget.startupPromptTokens > minBudget.startupPromptTokens,
    `mid (${midBudget.startupPromptTokens}) should exceed minimal (${minBudget.startupPromptTokens})`,
  );
  assert.ok(
    (fullBudget.contextUsagePercent ?? 0) > (midBudget.contextUsagePercent ?? 0) &&
      (midBudget.contextUsagePercent ?? 0) > (minBudget.contextUsagePercent ?? 0),
  );
});

test("parseHandoffFileCommand parses /handoff-file forms and ignores unrelated slash commands", () => {
  assert.deepEqual(parseHandoffFileCommand("/handoff-file"), {});
  assert.deepEqual(parseHandoffFileCommand("/handoff-file focus on failing tests"), {
    note: "focus on failing tests",
  });
  assert.deepEqual(
    parseHandoffFileCommand("/handoff-file --file=.orvlet/handoffs/brief.md continue verification"),
    {
      relativeFilePath: ".orvlet/handoffs/brief.md",
      note: "continue verification",
    },
  );
  assert.equal(parseHandoffFileCommand("/compact"), null);
  assert.equal(parseHandoffFileCommand("/handoff"), null);

  assert.deepEqual(
    parseTaskContinuationCommand(`${STATE_FILE_HANDOFF_COMMAND} --file=.orvlet/handoffs/b.md check tests`),
    {
      kind: "handoff-file",
      relativeFilePath: ".orvlet/handoffs/b.md",
      note: "check tests",
    },
  );
});

test("ContextBuilder uses compileSystemPromptForProfile when a non-default systemPromptProfile is selected", () => {
  for (const profileId of ["local-compact-mid", "local-minimal"] as const) {
    const coreProfile = resolveRuntimePromptProfile({ config: { systemPromptProfile: profileId } }, undefined)!;
    const expectedCompiled = compileSystemPromptForProfile({ profileId });
    const built = new ContextBuilder({
      workingDirectory: "/Users/dev/orvlet",
      envInfo: sampleEnvInfo(),
      presentationSurface: "orvlet_desktop",
      currentDate: "2026-11-21",
      promptProfile: coreProfile,
      systemPromptProfile: profileId,
      guidanceToolNames: ["Read", "Edit", "Write", "Bash", "Glob"],
    }).build();

    const systemText = built.systemMessages.map((msg) => String(msg.content)).join("\n");
    assert.ok(
      systemText.includes(expectedCompiled.systemPrompt),
      `Expected ContextBuilder system prompt for ${profileId} to include compileSystemPromptForProfile output`,
    );
    const invariants = verifyMandatorySafetyInvariants(systemText);
    assert.equal(invariants.valid, true, `${profileId} invariants: ${invariants.missingIds.join(",")}`);
  }
});
