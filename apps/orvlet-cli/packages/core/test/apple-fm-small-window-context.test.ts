// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/apple-fm-small-window-context.test.ts
// Regression suite for 8K Apple Foundation Models small-window context handling:
// - Smart structural Read (outline + bounded preview, query mode, /specs/... path recovery)
// - Prefix-aware compaction + ref-only post-compact reminders + smooth output-token floor
// - Auto-enabled small-window microcompact
// - 3-strike repeated failed tool-call circuit breaker
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Model, ModelToolCall, SessionEvent, SessionId } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { estimateMessageTokens } from "../src/compact/manual.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import { buildPostCompactReadStateReminderEntries } from "../src/runtime/helpers/compact-post-reminders.ts";
import { parsePromptTooLongTokenGap } from "../src/runtime/helpers/compact-selection.ts";
import {
  buildRepeatedFailedToolCallBreakerReminderBody,
  buildRepeatedFailedToolCallWarnReminderBody,
  detectRepeatedFailedToolCallBreaker,
} from "../src/runtime/helpers/model-anomaly.ts";
import { resolveModelStepMaxOutputTokens } from "../src/runtime/methods/model-token-limits.ts";
import { estimateStepInputTokensForOutputBudget } from "../src/runtime/methods/turn-model-step.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";
import { editToolEntry } from "../src/tool/handlers/edit.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { writeToolEntry } from "../src/tool/handlers/write.ts";
import { ToolRegistryImpl } from "../src/tool/registry.ts";
import { selectPromptProfileTools } from "../src/tool/prompt-profile-tools.ts";
import { chatProfileFor } from "../../../../../packages/shared/src/model-chat-profiles.ts";
import type { ReadFileStateMap, ToolExecutionContext } from "../src/tool/types.ts";

function makeToolContext(
  root: string,
  readFileState: ReadFileStateMap,
  contextWindow = 8_192,
): ToolExecutionContext {
  return {
    toolCallId: "call-1",
    traceId: "trace-1" as never,
    abortSignal: new AbortController().signal,
    fileSystemPort: new NodeFileSystemAdapter(),
    readFileState,
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "session-1" as never,
    model: {
      providerId: "apple-foundation-models",
      modelId: "apple-foundation-model",
      properties: { contextWindow },
      optionSpecs: { maxOutputTokens: { max: 2_048 } },
      options: {},
    } as unknown as Model,
  };
}

test("8K Read returns structural outline + bounded preview on oversized markdown and supports query mode", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-8k-read-")));
  try {
    await mkdir(join(root, "specs"), { recursive: true });
    const specPath = join(root, "specs", "standalone-desktop.md");
    const sections = [
      "# Standalone Desktop Architecture",
      "",
      "## Overview",
      ...Array.from({ length: 45 }, (_, i) => `Overview paragraph line ${i + 1}: ` + "detail ".repeat(14)),
      "",
      "## Window Lifecycle",
      ...Array.from({ length: 45 }, (_, i) => `Lifecycle paragraph line ${i + 1}: ` + "state ".repeat(14)),
      "",
      "## Private Cloud Compute Routing",
      "The PCC_ROUTING_TOKEN sentinel controls 32K cloud routing when enabled by the user.",
      ...Array.from({ length: 20 }, (_, i) => `PCC detail line ${i + 1}: ` + "policy ".repeat(14)),
    ].join("\n");
    await writeFile(specPath, sections, "utf8");

    const readFileState: ReadFileStateMap = new Map();
    const ctx = makeToolContext(root, readFileState, 8_192);

    // 1. Oversized whole-file read returns bounded preview + structural outline without ReadToolOutput hints
    const initial = await readToolEntry.handler({ file_path: specPath }, ctx);
    assert.equal((initial as { result?: unknown }).result, undefined);
    const initialText = String((initial as { content: string; partialViewNotice?: string }).content);
    const notice = String((initial as { partialViewNotice?: string }).partialViewNotice ?? "");
    assert.ok(notice.includes("Outline ("), `expected outline in partialViewNotice, got: ${notice}`);
    assert.ok(notice.includes("## Private Cloud Compute Routing"), "outline should include headings");
    assert.match(notice, /L\d+-L\d+:\s+## Overview/u, "outline should include exact line ranges for sections");
    assert.ok(notice.includes("query"), "notice should suggest Read with query");
    assert.ok(!notice.includes("ReadToolOutput"), "8K notice must not reference omitted ReadToolOutput tool");
    assert.ok(initialText.length < 5_000, `8K initial read should stay bounded, got ${initialText.length} chars`);

    // 2. Query mode returns only matching lines with surrounding context and keeps payload tiny
    const queried = await readToolEntry.handler({ file_path: specPath, query: "PCC_ROUTING_TOKEN" }, ctx);
    const queriedText = String((queried as { content: string }).content);
    assert.match(queriedText, /PCC_ROUTING_TOKEN/u);
    assert.ok(queriedText.length < 1_500, `query read should stay tiny, got ${queriedText.length} chars`);

    // 3. Leading-slash workspace-relative path suggests exact workspace path
    await assert.rejects(
      Promise.resolve().then(() => readToolEntry.handler({ file_path: "/specs/standalone-desktop.md" }, ctx)),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.ok(
          message.includes(specPath),
          `expected missing-path recovery to suggest ${specPath}, got: ${message}`,
        );
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("8K compaction keeps post-compaction history well below 2,600 tokens and emits ref-only file reminders", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-8k-compact-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const specPath = join(root, "big.md");
  await writeFile(specPath, "# Big Spec\n" + "content line ".repeat(600), "utf8");

  // 1. Ref-only post-compact reminders on 8K omit full file bodies
  const readFileState: ReadFileStateMap = new Map([
    [
      specPath,
      {
        path: specPath,
        content: "# Big Spec\n" + "content line ".repeat(600),
        readAt: new Date(),
        offset: undefined,
        limit: undefined,
        isPartialView: false,
      },
    ],
  ]);
  const reminders = buildPostCompactReadStateReminderEntries({
    readFileState,
    contextWindow: 8_192,
  });
  assert.equal(reminders.length, 1);
  const reminderText = JSON.stringify(reminders[0]);
  assert.ok(reminderText.includes(specPath), "reminder keeps file path reference");
  assert.ok(reminderText.length < 600, `8K reminder must be ref-only, got ${reminderText.length} chars`);

  // 2. Full compaction of ~5,700-token session on 8K window compacts below 2,600 tokens
  const model = {
    providerId: "apple-foundation-models",
    modelId: "apple-foundation-model",
    properties: {
      contextWindow: 8_192,
      inputFormat: { supportsImage: false },
      supportsMidConversationSystem: false,
    },
    optionSpecs: { maxOutputTokens: { max: 2_048 } },
    options: {},
    async *streamText(request: Parameters<Model["streamText"]>[0]) {
      assert.deepEqual(request.tools ?? [], [], "8K compaction requests must never include tools");
      yield { type: "text_start", id: "sum" } as const;
      yield {
        type: "text_delta",
        id: "sum",
        text: "Summary: User asked about standalone-desktop.md. Next step: answer concisely.",
      } as const;
      yield { type: "text_end", id: "sum" } as const;
      yield {
        type: "finish",
        finishReason: "stop",
        usage: { inputTokens: 320, outputTokens: 24 },
      } as const;
    },
    async generateText() {
      throw new Error("unexpected generateText");
    },
  } as unknown as Model;

  const runtime = new AgentRuntime(
    "apple-8k-compact-session" as SessionId,
    { mcp: { enabled: false }, promptProfile: "minimal", workingDirectory: root } as never,
    { eventStore: { append: async (event: SessionEvent) => event } as never },
  );
  t.after(() => runtime.beginShutdown());
  const internal = runtime as unknown as AgentRuntimeInternal;

  // Populate ~5,700 estimated tokens of multi-turn conversation (mirrors screenshot 5,723 -> 4,878 failure)
  const entries = Array.from({ length: 12 }, (_, idx) => ({
    message: {
      role: idx % 2 === 0 ? "user" : "assistant",
      content: `Turn ${idx}: ` + "detailed engineering discussion about desktop architecture and IPC ".repeat(32),
    },
  }));
  internal.messageHistory.addEntries(entries as never);
  const beforeTokens = estimateMessageTokens(
    internal.messageHistory.borrowReadOnlyRuntimeEntries().map((e) => e.message),
  );
  assert.ok(beforeTokens > 5_000, `expected >5000 pre-compact tokens, got ${beforeTokens}`);

  const result = await internal.compactActiveConversation(undefined, internal.rootTraceContext, [], {
    model,
    autoCompactThreshold: 5_120,
  });
  assert.equal(result.outcome, "compacted");
  const afterTokens = estimateMessageTokens(result.entries.map((e) => e.message));
  assert.ok(
    afterTokens < 2_600,
    `8K post-compaction history should stay under 2,600 tokens (got ${afterTokens} from ${beforeTokens})`,
  );
});

test("parsePromptTooLongTokenGap parses Apple Foundation Models and OpenAI overflow formats", () => {
  assert.equal(
    parsePromptTooLongTokenGap("Provided 8900 tokens, but the model accepts 8192 tokens."),
    708,
  );
  assert.equal(parsePromptTooLongTokenGap("input length 9120 tokens > 8192 tokens"), 928);
});

test("small-window output-token floor scales smoothly without jumping back to full baseline", () => {
  const tightBudget = resolveModelStepMaxOutputTokens({
    baselineMaxOutputTokens: 2_048,
    contextWindow: 8_192,
    estimatedCurrentUsage: 6_800,
    modelContextBudgetStrategy: "preflight-v1",
  });
  assert.ok(tightBudget >= 327 && tightBudget <= 1_000, `unexpected 8K tight output budget: ${tightBudget}`);

  const nearFullBudget = resolveModelStepMaxOutputTokens({
    baselineMaxOutputTokens: 2_048,
    contextWindow: 8_192,
    estimatedCurrentUsage: 7_900,
    modelContextBudgetStrategy: "preflight-v1",
  });
  assert.equal(
    nearFullBudget,
    Math.max(128, Math.floor(8_192 * 0.04)),
    "near-full 8K request should clamp smoothly to the 4% floor (327) instead of jumping to 2,048",
  );
});

test("3-strike repeated failed tool-call breaker warns at 2, trips at 3, and resets on success or change", () => {
  const state: {
    repeatedFailedToolSignature?: string;
    repeatedFailedToolStreakCount?: number;
  } = {};
  const badCall = { id: "c1", name: "Read", input: { file_path: "/specs/standalone-desktop.md" } } as unknown as ModelToolCall;
  const goodCall = { id: "c2", name: "Read", input: { file_path: "/workspace/specs/standalone-desktop.md" } } as unknown as ModelToolCall;

  assert.equal(detectRepeatedFailedToolCallBreaker([badCall], [{ toolCallId: "c1", success: false }], state), undefined);
  assert.equal(state.repeatedFailedToolStreakCount, 1);

  const strike2 = detectRepeatedFailedToolCallBreaker([badCall], [{ toolCallId: "c1", success: false }], state);
  assert.equal(strike2?.kind, "warn");
  assert.equal(strike2?.observedCount, 2);
  assert.match(buildRepeatedFailedToolCallWarnReminderBody("Read", 2), /failed 2 times in a row/u);

  const strike3 = detectRepeatedFailedToolCallBreaker([badCall], [{ toolCallId: "c1", success: false }], state);
  assert.equal(strike3?.kind, "break");
  assert.equal(strike3?.observedCount, 3);
  assert.match(buildRepeatedFailedToolCallBreakerReminderBody("Read", 3), /tools have been disabled/u);

  // Succeeding call resets streak and never triggers breaker
  assert.equal(detectRepeatedFailedToolCallBreaker([goodCall], [{ toolCallId: "c2", success: true }], state), undefined);
  assert.equal(state.repeatedFailedToolStreakCount, 0);
  assert.equal(state.repeatedFailedToolSignature, undefined);

  // Parameter-varying failed Read calls to the same path (offset/limit/detail) still trip 3-strike breaker
  const badRead1 = { id: "r1", name: "Read", input: { file_path: "/specs/standalone-desktop.md", offset: 1, limit: 50 } } as unknown as ModelToolCall;
  const badRead2 = { id: "r2", name: "Read", input: { file_path: "/specs/standalone-desktop.md", offset: 20, limit: 100 } } as unknown as ModelToolCall;
  const badRead3 = { id: "r3", name: "Read", input: { file_path: "/specs/standalone-desktop.md", detail: "original" } } as unknown as ModelToolCall;
  assert.equal(detectRepeatedFailedToolCallBreaker([badRead1], [{ toolCallId: "r1", success: false }], state), undefined);
  assert.equal(detectRepeatedFailedToolCallBreaker([badRead2], [{ toolCallId: "r2", success: false }], state)?.kind, "warn");
  assert.equal(detectRepeatedFailedToolCallBreaker([badRead3], [{ toolCallId: "r3", success: false }], state)?.kind, "break");
});

test("8K tool-enabled step estimates wire tool schemas without outputSchema bloat or provider_usage double-counting", () => {
  const registry = new ToolRegistryImpl();
  for (const entry of [bashToolEntry, editToolEntry, readToolEntry, writeToolEntry]) {
    registry.register(entry, { silentDuplicateWarning: true });
  }
  const minimalTools = selectPromptProfileTools(registry.toContracts(), {
    profile: "minimal",
    planEnabled: false,
    offerApplyPatch: false,
    offerHashlineEdit: false,
    codingAgentToolProfile: false,
    bashOnlyToolProfile: false,
    contextWindow: 8_192,
  });

  // Entry 0 (unanchored): ~2,130 message tokens + 4 minimal tools must NOT collapse to 327.
  const entry0Messages = [
    { role: "system" as const, content: "You are Orvlet.\n" + "instruction ".repeat(380) },
    { role: "user" as const, content: "Explain how this project is organized, starting from README.md" },
  ];
  const entry0Estimated = estimateStepInputTokensForOutputBudget({
    contextWindow: 8_192,
    forkSeedTokens: 0,
    messages: entry0Messages,
    sourceEntries: [undefined, undefined],
    toolCalling: "native",
    tools: minimalTools,
  });
  assert.ok(
    entry0Estimated < 3_500,
    `expected wire-accurate Entry 0 input estimate < 3,500 tokens, got ${entry0Estimated}`,
  );
  const entry0MaxOutput = resolveModelStepMaxOutputTokens({
    baselineMaxOutputTokens: 2_048,
    contextWindow: 8_192,
    estimatedCurrentUsage: entry0Estimated,
    modelContextBudgetStrategy: "preflight-v1",
  });
  assert.equal(entry0MaxOutput, 2_048, "healthy 8K Entry 0 must keep full 2,048 output budget");

  // Subsequent turn anchored on provider_usage: tool schemas are already in inputTokens (no double-count).
  const turn2Messages = [
    ...entry0Messages,
    { role: "assistant" as const, content: "Here is the overview of Orvlet." },
    { role: "user" as const, content: "What are the main edge cases or gotchas to watch out for here?" },
  ];
  const sourceEntries = [
    undefined,
    undefined,
    {
      message: turn2Messages[2],
      usage: { inputTokens: 3_221, outputTokens: 334, totalTokens: 3_555 },
    },
    undefined,
  ];
  const anchoredEstimated = estimateStepInputTokensForOutputBudget({
    contextWindow: 8_192,
    forkSeedTokens: 0,
    messages: turn2Messages,
    sourceEntries: sourceEntries as never,
    toolCalling: "native",
    tools: minimalTools,
  });
  assert.ok(
    anchoredEstimated < 3_700,
    `anchored provider_usage turn must not re-add tool schema tokens, got ${anchoredEstimated}`,
  );
  const anchoredMaxOutput = resolveModelStepMaxOutputTokens({
    baselineMaxOutputTokens: 2_048,
    contextWindow: 8_192,
    estimatedCurrentUsage: anchoredEstimated,
    modelContextBudgetStrategy: "preflight-v1",
  });
  assert.equal(anchoredMaxOutput, 2_048, "anchored 8K mid-window turn must keep full 2,048 output budget");

  // Apple FM profile uses normal repetition sensitivity (avoiding strict repeatLimit: 2 false-positive stops).
  assert.equal(chatProfileFor("apple-foundation-model").repetitionSensitivity, "normal");

  // Minimal tool schemas strip $schema / safe-integer noise and use crisp parameter hints.
  const readTool = minimalTools.find((t) => t.name === "Read")!;
  const readSchemaJson = JSON.stringify(readTool.inputSchema);
  assert.ok(!readSchemaJson.includes("$schema"), "minimal schema must strip $schema noise");
  assert.ok(!readSchemaJson.includes("9007199254740991"), "minimal schema must strip safe-integer maxima");
  assert.equal(
    (readTool.inputSchema.properties as Record<string, { description?: string }>).file_path?.description,
    "Relative or absolute path",
  );

  // Plan mode on minimal omits write tools (Edit, Write) to preserve 8K headroom.
  const planMinimalTools = selectPromptProfileTools(
    [
      ...minimalTools,
      { name: "Edit", description: "Edit", inputSchema: { type: "object", properties: {} } } as ModelToolContract,
      { name: "Write", description: "Write", inputSchema: { type: "object", properties: {} } } as ModelToolContract,
      { name: "ExitPlanMode", description: "ExitPlanMode", inputSchema: { type: "object", properties: {} } } as ModelToolContract,
    ],
    { profile: "minimal", planEnabled: true },
  );
  const planToolNames = planMinimalTools.map((tool) => tool.name);
  assert.ok(!planToolNames.includes("Edit"), "minimal plan mode omits Edit");
  assert.ok(!planToolNames.includes("Write"), "minimal plan mode omits Write");
  assert.ok(planToolNames.includes("Read") && planToolNames.includes("ExitPlanMode"));
});
