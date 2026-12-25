// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/session-annotation-tools.test.ts
// MarkChapter (specs/session-chapters.md), SuggestTask / DismissSuggestedTask
// (specs/suggested-tasks.md) and plan approval comments (specs/plan-approval.md).
import assert from "node:assert/strict";
import test from "node:test";
import {
  DismissSuggestedTaskOutputSchema,
  MarkChapterInputSchema,
  MarkChapterOutputSchema,
  SuggestTaskInputSchema,
  SuggestTaskOutputSchema,
  SuggestedTaskUnavailableError,
  formatPlanApprovalComments,
  type SuggestedTaskPort,
} from "@orvlet/contracts";
import {
  formatMarkChapterModelContent,
  markChapterToolEntry,
} from "../src/tool/handlers/session-chapters.ts";
import {
  dismissSuggestedTaskToolEntry,
  formatDismissSuggestedTaskModelContent,
  formatSuggestTaskModelContent,
  suggestTaskToolEntry,
} from "../src/tool/handlers/suggested-task.ts";
import { registerBuiltInTools } from "../src/tool/handlers/index.ts";
import { exitPlanModeToolEntry } from "../src/tool/handlers/plan-mode.ts";
import type { ToolEntry, ToolExecutionContext } from "../src/tool/types.ts";

function context(port?: SuggestedTaskPort): ToolExecutionContext {
  return {
    toolCallId: "call_7",
    traceId: "trace_1",
    abortSignal: new AbortController().signal,
    workingDirectory: "/work",
    workspaceRoot: "/work",
    sessionId: "sess_current",
    ...(port ? { suggestedTaskPort: port } : {}),
  } as unknown as ToolExecutionContext;
}

function registeredNames(options: Record<string, unknown>): string[] {
  const names: string[] = [];
  registerBuiltInTools({ register: (entry: ToolEntry) => names.push(entry.metadata.name) }, options);
  return names;
}

test("the tools are registered only when their gates are on", () => {
  const off = registeredNames({});
  for (const name of ["MarkChapter", "SuggestTask", "DismissSuggestedTask"]) {
    assert.ok(!off.includes(name), name);
  }
  const chapters = registeredNames({ includeSessionChapters: true });
  assert.ok(chapters.includes("MarkChapter"));
  assert.ok(!chapters.includes("SuggestTask"));
  const suggestions = registeredNames({ includeSuggestedTasks: true });
  assert.ok(suggestions.includes("SuggestTask"));
  assert.ok(suggestions.includes("DismissSuggestedTask"));
  assert.ok(!suggestions.includes("MarkChapter"));
  // An allowlist still wins.
  assert.ok(
    !registeredNames({ includeSessionChapters: true, allowedTools: ["Read"] }).includes(
      "MarkChapter",
    ),
  );
});

test("MarkChapter validates its title and returns what the transcript shows", async () => {
  assert.equal(MarkChapterInputSchema.safeParse({ title: "" }).success, false);
  assert.equal(MarkChapterInputSchema.safeParse({ title: "x".repeat(81) }).success, false);
  assert.equal(MarkChapterInputSchema.safeParse({ title: "Fix", extra: 1 }).success, false);
  const output = MarkChapterOutputSchema.parse(
    await markChapterToolEntry.handler(
      { title: "  Test fixes ", summary: " Make the suite green " },
      context(),
    ),
  );
  assert.deepEqual(output, { status: "marked", title: "Test fixes", summary: "Make the suite green" });
  assert.equal(
    formatMarkChapterModelContent(output),
    'Chapter marked: "Test fixes". Continue with the current work.',
  );
  const noSummary = MarkChapterOutputSchema.parse(
    await markChapterToolEntry.handler({ title: "Verify", summary: "   " }, context()),
  );
  assert.equal("summary" in noSummary, false);
  assert.equal(markChapterToolEntry.metadata.needsApproval, false);
  assert.equal(markChapterToolEntry.metadata.riskLevel, "low");
});

test("SuggestTask stores through the port with the asking session and tool call", async () => {
  const calls: unknown[] = [];
  const port: SuggestedTaskPort = {
    async suggest(input) {
      calls.push({
        sessionId: input.sessionId,
        toolCallId: input.toolCallId,
        title: input.title,
        prompt: input.prompt,
        reason: input.reason,
      });
      return { suggestionId: "sug_1" };
    },
    async dismiss() {
      return { status: "dismissed" };
    },
  };
  const input = {
    title: "Remove the unused cache flag",
    prompt: "In src/cache.ts the flag ENABLE_OLD_CACHE is never read. Remove it and its test.",
    reason: "Noticed while fixing the retry bug.",
  };
  assert.equal(SuggestTaskInputSchema.safeParse({ ...input, prompt: "" }).success, false);
  const output = SuggestTaskOutputSchema.parse(await suggestTaskToolEntry.handler(input, context(port)));
  assert.deepEqual(calls, [{ sessionId: "sess_current", toolCallId: "call_7", ...input }]);
  assert.deepEqual(output, { status: "suggested", suggestionId: "sug_1", title: input.title });
  const text = String(formatSuggestTaskModelContent(output));
  assert.match(text, /sug_1/);
  assert.match(text, /only if the user presses Start task/);
});

test("SuggestTask without a Host, with an older Host and with a failing Host", async () => {
  const input = { title: "T", prompt: "P", reason: "R" };
  const none = SuggestTaskOutputSchema.parse(await suggestTaskToolEntry.handler(input, context()));
  assert.equal(none.status, "unavailable");
  const failing = (error: Error): SuggestedTaskPort => ({
    suggest: async () => {
      throw error;
    },
    dismiss: async () => {
      throw error;
    },
  });
  const older = SuggestTaskOutputSchema.parse(
    await suggestTaskToolEntry.handler(input, context(failing(new SuggestedTaskUnavailableError()))),
  );
  assert.equal(older.status, "unavailable");
  const failed = SuggestTaskOutputSchema.parse(
    await suggestTaskToolEntry.handler(input, context(failing(new Error("limit reached")))),
  );
  assert.equal(failed.status, "failed");
  assert.equal(failed.error, "limit reached");
  assert.match(String(formatSuggestTaskModelContent(failed)), /failed: limit reached/);
  const dismissFailed = DismissSuggestedTaskOutputSchema.parse(
    await dismissSuggestedTaskToolEntry.handler(
      { suggestionId: "sug_1" },
      context(failing(new Error("disk full"))),
    ),
  );
  assert.equal(dismissFailed.status, "failed");
});

test("DismissSuggestedTask reports each Host answer", async () => {
  for (const status of ["dismissed", "already_closed", "not_found"] as const) {
    const port: SuggestedTaskPort = {
      suggest: async () => ({ suggestionId: "x" }),
      dismiss: async (input) => {
        assert.equal(input.sessionId, "sess_current");
        assert.equal(input.suggestionId, "sug_9");
        return { status };
      },
    };
    const output = DismissSuggestedTaskOutputSchema.parse(
      await dismissSuggestedTaskToolEntry.handler({ suggestionId: "sug_9" }, context(port)),
    );
    assert.equal(output.status, status);
    assert.match(String(formatDismissSuggestedTaskModelContent(output)), /sug_9/);
  }
});

test("an approval with comments shows them to the model before the plan", () => {
  const comments = [
    { blockIndex: 0, blockExcerpt: "Update the  parser", comment: "Keep the old API too." },
    { blockIndex: 3, blockExcerpt: "", comment: "Add a test." },
  ];
  assert.equal(
    formatPlanApprovalComments(comments),
    '- On block 1 ("Update the parser"): Keep the old API too.\n- On block 4: Add a test.',
  );
  const text = String(
    exitPlanModeToolEntry.formatModelContent?.({
      plan: "1. Update the parser",
      approved: true,
      previousMode: "plan",
      mode: "build",
      approvalComments: comments,
    }),
  );
  assert.match(text, /User has approved your plan/);
  assert.match(text, /approved with these comments[\s\S]*Keep the old API too[\s\S]*## Approved Plan:/);
  const plain = String(
    exitPlanModeToolEntry.formatModelContent?.({
      plan: "1. Update the parser",
      approved: true,
      previousMode: "plan",
      mode: "build",
    }),
  );
  assert.doesNotMatch(plain, /comments/);
});
