// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Real AgentRuntime multi-turn behavior tests for Row 3430 (FM #79):
// - Live model-loop producer emits authoritative turnId + monotonic modelTurn via onModelStepToolBatch
//   (including terminal/stopping batches) and feeds RepositoryToolEpisode authoritative modelStepIndex.
// - Parallel failed tool-call batches in a single model turn never trip the 3-strike breaker on Turn 1.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/authoritative-turn-and-verifier.row3430.test.ts
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  InMemorySessionEventStore,
  type Model,
  type ModelRequest,
  type ModelTextResult,
  type SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import { configureRepositoryToolEpisode } from "../src/tool/repository-episode.ts";

function buildScriptedModel(
  steps: Array<(request: ModelRequest) => ModelTextResult>,
): Model {
  let index = 0;
  function respond(request: ModelRequest): ModelTextResult {
    const handler = steps[Math.min(index++, steps.length - 1)]!;
    return handler(request);
  }
  return {
    providerId: "fixture",
    modelId: "row3430-model",
    options: {},
    promptProfile: "full",
    properties: {
      contextWindow: 131_072,
      supportsToolCall: true,
      supportsMidConversationSystem: true,
      inputFormat: { supportsImage: false },
      outputFormat: {},
    },
    optionSpecs: { maxOutputTokens: { max: 2048 }, reasoningLevel: { values: ["default"] } },
    bind() {
      return this;
    },
    async generateText(request: ModelRequest) {
      return respond(request);
    },
    async *streamText(request: ModelRequest) {
      const result = respond(request);
      for (const toolCall of result.toolCalls ?? []) {
        yield { type: "tool_input_start", id: toolCall.id, toolName: toolCall.name };
        yield { type: "tool_input_delta", id: toolCall.id, delta: JSON.stringify(toolCall.input) };
        yield { type: "tool_input_end", id: toolCall.id };
        yield { type: "tool_call", toolCall };
      }
      if (result.text) yield { type: "text_delta", text: result.text };
      yield { type: "finish", finishReason: result.finishReason, usage: result.usage };
    },
  } as unknown as Model;
}

test("#3430 live AgentRuntime supplies authoritative turnId and monotonic modelTurn without false Turn-1 parallel aborts", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3430-runtime-"));
  const workspace = await realpath(dir);
  t.after(() => rm(dir, { recursive: true, force: true }));

  const existingFile = join(workspace, "ok.txt");
  const missingFile = join(workspace, "does-not-exist.txt");
  await writeFile(existingFile, "verified-content\n", "utf8");

  const observedBatches: Array<{
    turnId: string;
    modelTurn: number;
    assistantMessageId: string;
    toolCount: number;
    failedCount: number;
  }> = [];

  const model = buildScriptedModel([
    // Step 0: 4 parallel failing Read calls to missingFile -> must NOT trip 3-strike breaker on step 0!
    () => ({
      text: "",
      finishReason: "tool_calls",
      usage: { inputTokens: 30, outputTokens: 20 },
      toolCalls: Array.from({ length: 4 }, (_, i) => ({
        id: `miss-${i}`,
        name: "Read",
        input: { file_path: missingFile, offset: i + 1 },
      })),
    }),
    // Step 1: read the real file -> succeeds and proves tools were NOT disabled after Step 0!
    (req) => {
      assert.ok((req.tools ?? []).length > 0, "Tools must remain enabled after a single parallel failing turn");
      return {
        text: "",
        finishReason: "tool_calls",
        usage: { inputTokens: 40, outputTokens: 15 },
        toolCalls: [{ id: "read-ok", name: "Read", input: { file_path: existingFile } }],
      };
    },
    // Step 2: final answer
    () => ({
      text: "Done: verified-content",
      finishReason: "stop",
      usage: { inputTokens: 50, outputTokens: 10 },
    }),
  ]);

  const runtime = new AgentRuntime(
    "row3430-auth-turn" as SessionId,
    {
      mcp: { enabled: false },
      workingDirectory: workspace,
      promptProfile: "full",
      modelSelection: { providerId: "fixture", modelId: "row3430-model" },
      toolReflection: { enabled: false },
      onModelStepToolBatch: (batch) => {
        observedBatches.push({
          turnId: String(batch.turnId),
          modelTurn: batch.modelTurn,
          assistantMessageId: String(batch.assistantMessageId),
          toolCount: batch.toolCalls.length,
          failedCount: batch.results.filter((r) => !r.success).length,
        });
      },
    },
    {
      eventStore: new InMemorySessionEventStore(),
      fileSystemPort: new NodeFileSystemAdapter(),
      modelFactory: () => model,
    },
  );
  t.after(() => runtime.beginShutdown());

  const turn = await runtime.executeTurn("Check missing then read ok.txt.");
  assert.match(turn.response, /verified-content/u);
  assert.equal(observedBatches.length, 2);

  // Authoritative turnId matches runtime turn result; modelTurn is strictly monotonic (1 -> 2).
  assert.ok(turn.turnId);
  assert.equal(observedBatches[0]!.turnId, String(turn.turnId));
  assert.equal(observedBatches[1]!.turnId, String(turn.turnId));
  assert.equal(observedBatches[0]!.modelTurn, 1);
  assert.equal(observedBatches[1]!.modelTurn, 2);
  assert.equal(observedBatches[0]!.toolCount, 4);
  assert.equal(observedBatches[0]!.failedCount, 4);
  assert.equal(observedBatches[1]!.toolCount, 1);
  assert.equal(observedBatches[1]!.failedCount, 0);
});

test("#3430 RepositoryToolEpisode binds authoritative modelStepIndex and delivers terminal abort batch to onModelStepToolBatch", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3430-repo-ep-"));
  const workspace = await realpath(dir);
  t.after(() => rm(dir, { recursive: true, force: true }));

  const observedTurns: number[] = [];
  // 8 consecutive turns hitting a capped-to-0 Read tool (distinct paths so the 3-strike identical-path
  // breaker does not intervene before the 8-turn RepositoryToolEpisode abort); onModelStepToolBatch
  // MUST still receive the terminal aborting batch!
  const model = buildScriptedModel(
    Array.from({ length: 10 }, (_, step) => () => ({
      text: "",
      finishReason: "tool_calls" as const,
      usage: { inputTokens: 10, outputTokens: 5 },
      toolCalls: [{ id: `cap-${step}`, name: "Read", input: { file_path: join(workspace, `file-${step}.txt`) } }],
    })),
  );

  const runtime = new AgentRuntime(
    "row3430-episode-abort" as SessionId,
    {
      mcp: { enabled: false },
      workingDirectory: workspace,
      promptProfile: "full",
      modelSelection: { providerId: "fixture", modelId: "row3430-model" },
      toolReflection: { enabled: false },
      onModelStepToolBatch: (batch) => {
        observedTurns.push(batch.modelTurn);
      },
    },
    {
      eventStore: new InMemorySessionEventStore(),
      fileSystemPort: new NodeFileSystemAdapter(),
      modelFactory: () => model,
    },
  );
  t.after(() => runtime.beginShutdown());

  const readEpisodeState = configureRepositoryToolEpisode(runtime, {
    maxDispatches: 16,
    toolCaps: { Read: 0 },
  });

  await runtime.executeTurn("Try reading a.txt.");
  assert.equal(readEpisodeState()?.aborted, true);
  assert.equal(observedTurns.length, 8, "All 8 turns including the terminal aborting turn must reach onModelStepToolBatch");
  assert.deepEqual(observedTurns, [1, 2, 3, 4, 5, 6, 7, 8]);
});
