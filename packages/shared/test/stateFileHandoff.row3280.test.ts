import assert from "node:assert/strict";
import test from "node:test";
import {
  STATE_FILE_HANDOFF_LIMITS,
  StateFileHandoffParseError,
  buildFreshSessionContinuationPrompt,
  buildStateFileHandoffBrief,
  parseStateFileHandoffMarkdown,
  serializeStateFileHandoffMarkdown,
  shouldTriggerStateFileHandoff,
} from "../src/state-file-handoff.ts";

test("state-file handoff brief serializes and parses cleanly with deterministic lossless round-trip", () => {
  const brief = buildStateFileHandoffBrief({
    sourceTaskId: "task-42",
    workspacePath: "/Users/dev/project",
    workspaceIdentity: "remote:ssh:devbox:/Users/dev/project",
    createdAt: "2026-11-21T03:00:00.000Z",
    trigger: "slash-command",
    contextUsagePercent: 68.4,
    goal: "Migrate system prompt profile selector to compact model tiers\nwithout dropping safety invariants.",
    verifiedTestResults: [
      "pnpm exec tsx --test packages/shared/test/systemPromptProfiles.row3280.test.ts (4 passed)",
      "pnpm lint (0 errors, 0 warnings)",
    ],
    editedFiles: [
      "packages/shared/src/system-prompt-profiles.ts",
      "packages/ui/src/settings/SystemPromptProfileSelector.tsx",
    ],
    blockers: ["Waiting on UI screenshot review in dark mode"],
    nextStep: "Wire context threshold handoff prompt and verify service round-trip tests.",
  });

  assert.equal(brief.workspaceKey, "remote:ssh:devbox:/Users/dev/project");
  const markdown = serializeStateFileHandoffMarkdown(brief);
  const parsed = parseStateFileHandoffMarkdown(markdown);
  assert.deepEqual(parsed, brief);
  assert.equal(serializeStateFileHandoffMarkdown(parsed), markdown);
});

test("parser tolerates user edits, empty lists, and asterisk bullets while rejecting missing sections", () => {
  const brief = buildStateFileHandoffBrief({
    sourceTaskId: "task-99",
    workspacePath: "/repo",
    createdAt: "2026-11-21T03:10:00.000Z",
    goal: "Verify editable handoff brief",
    verifiedTestResults: [],
    editedFiles: ["src/app.ts"],
    blockers: [],
    nextStep: "Run integration tests",
  });
  const editedMarkdown = serializeStateFileHandoffMarkdown(brief)
    .replace("- src/app.ts", "* src/app.ts\n* src/helper.ts")
    .replace("## Next Step\nRun integration tests", "## Next step\nRun full typecheck and tests");

  const parsed = parseStateFileHandoffMarkdown(editedMarkdown);
  assert.deepEqual(parsed.verifiedTestResults, []);
  assert.deepEqual(parsed.editedFiles, ["src/app.ts", "src/helper.ts"]);
  assert.deepEqual(parsed.blockers, []);
  assert.equal(parsed.nextStep, "Run full typecheck and tests");

  assert.throws(
    () => parseStateFileHandoffMarkdown("# Missing frontmatter\n## Goal\nx\n"),
    (error: unknown) =>
      error instanceof StateFileHandoffParseError && error.code === "missing-metadata",
  );

  const missingSection = serializeStateFileHandoffMarkdown(brief).replace("## Blockers\n_None_\n", "");
  assert.throws(
    () => parseStateFileHandoffMarkdown(missingSection),
    (error: unknown) =>
      error instanceof StateFileHandoffParseError &&
      error.code === "missing-section" &&
      error.field === "blockers",
  );

  assert.throws(
    () => parseStateFileHandoffMarkdown("x".repeat(STATE_FILE_HANDOFF_LIMITS.maxFileBytes + 10)),
    (error: unknown) => error instanceof StateFileHandoffParseError && error.code === "size-limit",
  );
});

test("buildStateFileHandoffBrief bounds oversized drafts and formats lossless continuation prompt", () => {
  const brief = buildStateFileHandoffBrief({
    sourceTaskId: "task-bounds",
    workspacePath: "/repo",
    createdAt: "2026-11-21T03:20:00.000Z",
    goal: "G".repeat(STATE_FILE_HANDOFF_LIMITS.maxGoalChars + 300),
    verifiedTestResults: Array.from({ length: 40 }, (_, idx) => `test-${idx} passed`),
    editedFiles: ["a.ts", "a.ts", "b.ts"],
    blockers: ["Blocked on CI fixture"],
    nextStep: "Finish final commit",
  });

  assert.equal(brief.goal.length, STATE_FILE_HANDOFF_LIMITS.maxGoalChars);
  assert.equal(brief.verifiedTestResults.length, STATE_FILE_HANDOFF_LIMITS.maxItemsPerList);
  assert.deepEqual(brief.editedFiles, ["a.ts", "b.ts"]);

  const prompt = buildFreshSessionContinuationPrompt({
    brief,
    handoffFilePath: "/repo/.orvlet/handoffs/task-bounds.md",
    userNote: "Focus on keeping diff minimal.",
  });
  assert.match(prompt, /\/repo\/\.orvlet\/handoffs\/task-bounds\.md/);
  assert.match(prompt, /source task: `task-bounds`/);
  assert.match(prompt, /## Goal/);
  assert.match(prompt, /## Verified Test Results/);
  assert.match(prompt, /## Edited Files/);
  assert.match(prompt, /## Blockers/);
  assert.match(prompt, /## Next Step/);
  assert.match(prompt, /Focus on keeping diff minimal\./);
});

test("shouldTriggerStateFileHandoff respects opt-in flag and threshold", () => {
  assert.equal(
    shouldTriggerStateFileHandoff({ enabled: false, contextUsagePercent: 95 }).shouldTrigger,
    false,
  );
  assert.equal(
    shouldTriggerStateFileHandoff({ enabled: true, contextUsagePercent: 74.9 }).shouldTrigger,
    false,
  );
  const triggered = shouldTriggerStateFileHandoff({
    enabled: true,
    contextUsagePercent: 75,
  });
  assert.equal(triggered.shouldTrigger, true);
  assert.equal(triggered.thresholdPercent, 75);
  assert.match(triggered.reason ?? "", /75\.0%/);

  assert.equal(
    shouldTriggerStateFileHandoff({
      enabled: true,
      contextUsagePercent: 61,
      thresholdPercent: 60,
    }).shouldTrigger,
    true,
  );
});
