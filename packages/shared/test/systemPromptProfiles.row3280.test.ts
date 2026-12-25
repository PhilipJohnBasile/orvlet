import assert from "node:assert/strict";
import test from "node:test";
import {
  SYSTEM_PROMPT_PROFILE_CATALOG,
  SYSTEM_PROMPT_PROFILE_IDS,
  compileSystemPromptForProfile,
  extractModelParameterBillions,
  fromCorePromptProfile,
  projectSystemPromptBudget,
  recommendSystemPromptProfile,
  toCorePromptProfile,
  verifyMandatorySafetyInvariants,
  type PromptToolSummaryInput,
} from "../src/system-prompt-profiles.ts";

const SAMPLE_TOOLS: readonly PromptToolSummaryInput[] = [
  {
    name: "Read",
    description:
      "Read a file from disk with line numbers, optional offset and limit, and support for text, images, PDFs, and notebooks.",
    parameterSummary: "file_path: string, offset?: number, limit?: number",
  },
  {
    name: "Edit",
    description:
      "Apply an exact string replacement to an existing file in the workspace after reading the target region first.",
    parameterSummary: "file_path: string, old_string: string, new_string: string",
  },
  {
    name: "Write",
    description: "Create or overwrite a file in the workspace with explicit UTF-8 contents.",
    parameterSummary: "file_path: string, content: string",
  },
  {
    name: "Glob",
    description: "Match workspace files by glob pattern sorted by modification time.",
    parameterSummary: "pattern: string, path?: string",
  },
  {
    name: "Grep",
    description:
      "Search repository text using ripgrep with regex filters, file type masks, and contextual output lines.",
    parameterSummary: "pattern: string, path?: string, glob?: string, output_mode?: string",
  },
  {
    name: "Bash",
    description:
      "Execute a shell command inside the configured command sandbox with explicit timeout and working directory.",
    parameterSummary: "command: string, description: string, timeout?: number",
  },
  {
    name: "WebFetch",
    description:
      "Fetch and extract readable content from an explicit HTTP(S) URL when Work offline is disabled.",
    parameterSummary: "url: string, prompt: string",
  },
];

test("profile catalog covers all three model tiers and maps cleanly to core PromptProfile", () => {
  assert.deepEqual(SYSTEM_PROMPT_PROFILE_IDS, [
    "frontier-full",
    "local-compact-mid",
    "local-minimal",
  ]);
  assert.equal(SYSTEM_PROMPT_PROFILE_CATALOG.length, 3);
  assert.equal(toCorePromptProfile("frontier-full"), "full");
  assert.equal(toCorePromptProfile("local-compact-mid"), "compact");
  assert.equal(toCorePromptProfile("local-minimal"), "minimal");
  assert.equal(fromCorePromptProfile("full"), "frontier-full");
  assert.equal(fromCorePromptProfile("compact"), "local-compact-mid");
  assert.equal(fromCorePromptProfile("minimal"), "local-minimal");
  assert.equal(fromCorePromptProfile(undefined), "frontier-full");
});

test("extractModelParameterBillions and recommendSystemPromptProfile classify tiers accurately", () => {
  assert.equal(extractModelParameterBillions("qwen3:8b"), 8);
  assert.equal(extractModelParameterBillions("google/gemma-4-27b-it"), 27);
  assert.equal(extractModelParameterBillions("llama-3.2-3.2b-instruct"), 3.2);
  assert.equal(extractModelParameterBillions("mixtral-8x7b"), 56);
  assert.equal(extractModelParameterBillions("claude-sonnet-5-1"), null);

  // <=12B -> local-minimal
  assert.equal(
    recommendSystemPromptProfile({ modelId: "qwen3:8b", contextWindowTokens: 32_768 }).profileId,
    "local-minimal",
  );
  assert.equal(
    recommendSystemPromptProfile({ parameterBillions: 12, contextWindowTokens: 65_536 }).profileId,
    "local-minimal",
  );
  // <=8192 context -> local-minimal even for larger model
  assert.equal(
    recommendSystemPromptProfile({ parameterBillions: 27, contextWindowTokens: 8_192 }).profileId,
    "local-minimal",
  );
  // 14B-35B -> local-compact-mid
  assert.equal(
    recommendSystemPromptProfile({ modelId: "qwen2.5-coder:14b", contextWindowTokens: 65_536 })
      .profileId,
    "local-compact-mid",
  );
  assert.equal(
    recommendSystemPromptProfile({ modelId: "gemma-4-27b-it", contextWindowTokens: 131_072 })
      .profileId,
    "local-compact-mid",
  );
  // Local endpoint without small params -> local-compact-mid
  assert.equal(
    recommendSystemPromptProfile({
      modelId: "local-custom",
      localEndpoint: true,
      contextWindowTokens: 65_536,
    }).profileId,
    "local-compact-mid",
  );
  // Frontier / >35B cloud with large window -> frontier-full
  assert.equal(
    recommendSystemPromptProfile({
      modelId: "claude-sonnet-5-1",
      localEndpoint: false,
      contextWindowTokens: 200_000,
    }).profileId,
    "frontier-full",
  );
});

test("compiled prompts strictly satisfy frontier-full > local-compact-mid > local-minimal while preserving safety invariants", () => {
  const sharedInput = {
    workspaceInstructions:
      "Run pnpm typecheck and pnpm lint before finishing. Keep every TypeScript module under 380 lines. Never fabricate credentials or bypass approval gates. ".repeat(
        6,
      ),
    tools: SAMPLE_TOOLS,
    includeDesktopGuidance: true,
    includeMemoryGuidance: true,
    includeSkillGuidance: true,
  };

  const full = compileSystemPromptForProfile({ ...sharedInput, profileId: "frontier-full" });
  const mid = compileSystemPromptForProfile({ ...sharedInput, profileId: "local-compact-mid" });
  const min = compileSystemPromptForProfile({ ...sharedInput, profileId: "local-minimal" });

  assert.ok(
    full.systemInstructionTokens > mid.systemInstructionTokens,
    `expected full instructions (${full.systemInstructionTokens}) > mid (${mid.systemInstructionTokens})`,
  );
  assert.ok(
    mid.systemInstructionTokens > min.systemInstructionTokens,
    `expected mid instructions (${mid.systemInstructionTokens}) > minimal (${min.systemInstructionTokens})`,
  );
  assert.ok(
    full.totalStartupTokens > mid.totalStartupTokens &&
      mid.totalStartupTokens > min.totalStartupTokens,
    `expected total tokens full (${full.totalStartupTokens}) > mid (${mid.totalStartupTokens}) > minimal (${min.totalStartupTokens})`,
  );

  // Every profile preserves all four mandatory safety and approval invariants.
  for (const compiled of [full, mid, min]) {
    assert.equal(compiled.invariantsValid, true, compiled.profileId);
    const check = verifyMandatorySafetyInvariants(compiled.systemPrompt);
    assert.equal(check.valid, true, `${compiled.profileId}: missing ${check.missingIds.join(",")}`);
  }

  // Tampered prompt missing safety/approval rules is detected immediately.
  const broken = verifyMandatorySafetyInvariants("You are a helpful coding assistant.");
  assert.equal(broken.valid, false);
  assert.equal(broken.missingIds.length, 4);
});

test("projectSystemPromptBudget reports exact token counts, percentage of loaded context, and status", () => {
  const comfortable = projectSystemPromptBudget({
    profileId: "local-minimal",
    measuredStartupTokens: 1_200,
    contextWindowTokens: 8_192,
  });
  assert.equal(comfortable.startupPromptTokens, 1_200);
  assert.equal(comfortable.contextUsagePercent, 14.6);
  assert.equal(comfortable.remainingContextTokens, 6_992);
  assert.equal(comfortable.status, "comfortable");
  assert.equal(comfortable.measurementSource, "measured");

  const tight = projectSystemPromptBudget({
    profileId: "local-compact-mid",
    systemInstructionTokens: 1_500,
    toolSchemaTokens: 1_000,
    contextWindowTokens: 8_192,
  });
  assert.equal(tight.startupPromptTokens, 2_500);
  assert.equal(tight.contextUsagePercent, 30.5);
  assert.equal(tight.status, "tight");
  assert.equal(tight.measurementSource, "estimated");

  const critical = projectSystemPromptBudget({
    profileId: "frontier-full",
    measuredStartupTokens: 4_500,
    contextWindowTokens: 8_192,
  });
  assert.equal(critical.status, "critical");

  const overflow = projectSystemPromptBudget({
    profileId: "frontier-full",
    measuredStartupTokens: 9_000,
    contextWindowTokens: 8_192,
  });
  assert.equal(overflow.status, "overflow");
  assert.equal(overflow.remainingContextTokens, 0);

  const unknown = projectSystemPromptBudget({
    profileId: "local-compact-mid",
    measuredStartupTokens: 2_000,
    contextWindowTokens: null,
  });
  assert.equal(unknown.status, "unknown-window");
  assert.equal(unknown.contextUsagePercent, null);
});
