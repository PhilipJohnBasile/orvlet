// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/marathonThinkingAndLoopGuard.wave4.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { ModelErrorCode as ContractsModelErrorCode } from "@orvlet/contracts";
import type { LanguageModelMiddleware } from "ai";
import {
  REASONING_STREAM_FUZZY_COVERAGE_THRESHOLD,
  REASONING_STREAM_FUZZY_HISTORY_UNITS,
  REASONING_STREAM_FUZZY_MIN_REPEATS,
  REASONING_STREAM_FUZZY_PASSAGE_UNITS,
  REASONING_STREAM_FUZZY_WINDOW_UNITS,
  REASONING_STREAM_LOOP_EVAL_INTERVAL_UNITS,
  ReasoningStreamLoopGuard,
  tokenizeReasoningUnits,
} from "../src/model/reasoning-stream-loop-guard.ts";
import {
  createEmptyContextExceededError,
  createStreamDiagnostics,
  isZeroOutputModelCompletion,
  recordStreamChunkDiagnostic,
} from "../src/model/runner-diagnostics.ts";
import { scheduleEmptyCompletionRetry } from "../src/model/empty-completion-retry.ts";
import {
  ADAPTIVE_STREAM_IDLE_MAX_MID_STREAM_TIMEOUT_MS,
  ADAPTIVE_STREAM_IDLE_MAX_PREFILL_TIMEOUT_MS,
  DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS,
  resolveAdaptiveStreamIdleTimeoutMs,
  resolveModelStreamIdleTimeoutMs,
} from "../src/model/stream-idle-timeout.ts";
import { thinkTagReasoningMiddleware } from "../src/model/think-tag-reasoning.ts";
import { runGenerateText } from "../src/model/runner-generate.ts";
import { runStreamText } from "../src/model/runner-stream.ts";

type WrapStream = NonNullable<LanguageModelMiddleware["wrapStream"]>;
type DoStreamResult = Awaited<ReturnType<Parameters<WrapStream>[0]["doStream"]>>;
type StreamPart = DoStreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;

function makeResolved(overrides: Record<string, unknown> = {}) {
  return {
    providerId: "remote-glm",
    modelId: "glm-5.4",
    providerKind: "openai-compatible",
    baseURL: "https://api.example.test/v1",
    model: { specificationVersion: "v2", provider: "remote-glm", modelId: "glm-5.4" },
    properties: {
      contextWindow: 1_000_000,
      inputFormat: { supportsText: true, supportsImage: true, supportsVideo: false, supportsAudio: false, supportsPdf: true },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      requiresMfjsToolSchema: false,
    },
    ...overrides,
  };
}

// ── 1. ReasoningStreamLoopGuard (fuzzy word-window, verbatim long-span, short-cycle, CJK) ──

test("ReasoningStreamLoopGuard exports aligned row 3084 thresholds and detects fuzzy word-window spirals across arbitrary chunk boundaries", () => {
  assert.equal(REASONING_STREAM_LOOP_EVAL_INTERVAL_UNITS, 512);
  assert.equal(REASONING_STREAM_FUZZY_WINDOW_UNITS, 2_000);
  assert.equal(REASONING_STREAM_FUZZY_HISTORY_UNITS, 30_000);
  assert.equal(REASONING_STREAM_FUZZY_PASSAGE_UNITS, 12);
  assert.equal(REASONING_STREAM_FUZZY_MIN_REPEATS, 3);
  assert.equal(REASONING_STREAM_FUZZY_COVERAGE_THRESHOLD, 0.25);

  const guard = new ReasoningStreamLoopGuard();
  // Build ~2,400 units with varied connective glue around a recurring 15-word reasoning spiral
  // so verbatim 1,024-unit repeat does not match, isolating the fuzzy word-window detector.
  const recurringThought =
    "Wait let me double check whether the parser edge case handles nested tokens correctly before editing";
  const parts: string[] = [];
  for (let i = 0; i < 90; i += 1) {
    parts.push(`Iteration ${i} note ${i * 7 + 3}: ${recurringThought}. Next variant alpha${i} beta${i}. `);
  }
  const full = parts.join("");

  let verdict = guard.observe("");
  // Feed in tiny 5-character chunks to prove incremental word-boundary carry works identically.
  for (let offset = 0; offset < full.length; offset += 5) {
    verdict = guard.observe(full.slice(offset, offset + 5));
    if (verdict.looping) break;
  }

  assert.equal(verdict.looping, true);
  if (verdict.looping) {
    assert.equal(verdict.signal, "fuzzy_window");
    assert.ok((verdict.coverage ?? 0) >= 0.25, `expected coverage >= 0.25, got ${verdict.coverage}`);
    assert.ok(verdict.totalUnits >= 2_000);
  }
});

test("ReasoningStreamLoopGuard does not false-positive on normal long thinking, a twice-repeated recap, or punctuation dividers", () => {
  const guard = new ReasoningStreamLoopGuard();
  const divider = "----------------------------------------------------------------\n";
  assert.equal(guard.observe(divider).looping, false);

  const uniqueLines: string[] = [];
  for (let i = 0; i < 350; i += 1) {
    uniqueLines.push(
      `Step ${i}: inspecting module${i} function${i} variable${i} invariant${i} state${i} contract${i} check${i} result${i}. `,
    );
  }
  // Add a benign twice-repeated summary (< 3 repeats required by row 3084).
  const recap = "First check the schema validation then verify persistence ordering and confirm error mapping works properly. ";
  const text = uniqueLines.join("") + recap + recap;
  const verdict = guard.observe(text);
  assert.equal(verdict.looping, false);
  assert.equal(guard.flush().looping, false);
  assert.ok(guard.summary().totalUnits > 2_500);
});

test("ReasoningStreamLoopGuard detects verbatim long-span repeats, word-bearing short cycles, and space-free CJK loops", () => {
  // Verbatim long-span repeat (period 40, repeating for >= 1,024 units).
  const longGuard = new ReasoningStreamLoopGuard({ fuzzyWindowUnits: 50_000 });
  const block40 = Array.from({ length: 40 }, (_, i) => `tok${i}`).join(" ") + " ";
  let longVerdict = longGuard.observe("");
  for (let i = 0; i < 40; i += 1) {
    longVerdict = longGuard.observe(block40);
    if (longVerdict.looping) break;
  }
  assert.equal(longVerdict.looping, true);
  if (longVerdict.looping) {
    assert.equal(longVerdict.signal, "verbatim_long_repeat");
    assert.equal(longVerdict.period, 40);
  }

  // Short word-bearing cycle.
  const shortGuard = new ReasoningStreamLoopGuard();
  const shortVerdict = shortGuard.observe("Wait check again. ".repeat(20));
  assert.equal(shortVerdict.looping, true);
  if (shortVerdict.looping) {
    assert.equal(shortVerdict.signal, "verbatim_short_cycle");
    assert.equal(shortVerdict.period, 4);
  }

  // Space-free CJK tokenization and loop detection (constructed via code points to keep source ASCII-English).
  const cjkPhrase = String.fromCodePoint(
    0x6211, 0x9700, 0x8981, 0x518d, 0x6b21, 0x786e, 0x8ba4, 0x8fd9, 0x4e2a, 0x95ee, 0x9898,
  );
  const cjkUnits = tokenizeReasoningUnits(cjkPhrase);
  assert.equal(cjkUnits.length, 11);
  const cjkGuard = new ReasoningStreamLoopGuard();
  const cjkLoopUnit = String.fromCodePoint(0x518d, 0x60f3, 0x4e00, 0x4e0b);
  const cjkVerdict = cjkGuard.observe(cjkLoopUnit.repeat(20));
  assert.equal(cjkVerdict.looping, true);
});

test("ReasoningStreamLoopGuard stays bounded past 30,000-unit history compaction and detects late loops", () => {
  const guard = new ReasoningStreamLoopGuard();
  // Feed 36,000 unique units (crossing history=30,000 + compact slop=4,096).
  for (let i = 0; i < 4_500; i += 1) {
    const v = guard.observe(`u${i} a${i} b${i} c${i} d${i} e${i} f${i} g${i} `);
    assert.equal(v.looping, false);
  }
  assert.ok(guard.summary().totalUnits >= 36_000);

  // Now enter a fuzzy spiral after compaction and ensure detection still triggers accurately.
  const spiral = "Wait let me reconsider the exact architecture boundary and verify every single invariant carefully now";
  let verdict = guard.observe("");
  for (let i = 0; i < 120; i += 1) {
    verdict = guard.observe(`late${i} ${spiral} tail${i}. `);
    if (verdict.looping) break;
  }
  assert.equal(verdict.looping, true);
});

// ── 2. stream-consume.ts integration: remote reasoning_delta loop guard ──

test("runStreamText stops runaway remote reasoning_delta spiral cleanly without logprobs and emits length/reasoning_loop_guard finish", async () => {
  let providerAborted = false;
  const warnings: Array<{ message: string; context?: Record<string, unknown> }> = [];
  const logger = {
    debug() {},
    info() {},
    warn(message: string, context?: Record<string, unknown>) {
      warnings.push({ message, context });
    },
    error() {},
  };

  const spiralChunk =
    "Wait let me re-verify the exact implementation path and re-check the boundary condition carefully. ";
  const streamRuntime = {
    async generateText() {
      throw new Error("unused");
    },
    streamText(opts: { abortSignal?: AbortSignal }) {
      opts.abortSignal?.addEventListener("abort", () => {
        providerAborted = true;
      });
      let i = 0;
      return {
        fullStream: new ReadableStream({
          pull(controller) {
            if (i === 0) {
              controller.enqueue({ type: "reasoning-start", id: "r0" });
              i += 1;
              return;
            }
            if (i <= 250) {
              controller.enqueue({
                type: "reasoning-delta",
                id: "r0",
                delta: `pass${i} ${spiralChunk} extra${i} `,
              });
              i += 1;
              return;
            }
            controller.enqueue({ type: "reasoning-end", id: "r0" });
            controller.enqueue({ type: "text-delta", id: "t0", text: "never reached" });
            controller.enqueue({ type: "finish", finishReason: "stop", totalUsage: { inputTokens: 10, outputTokens: 10 } });
            controller.close();
          },
        }),
        response: Promise.resolve({ headers: new Headers() }),
      } as never;
    },
  };

  const events: Array<{ type: string; [key: string]: unknown }> = [];
  for await (const event of runStreamText({
    env: {},
    logger: logger as never,
    request: { messages: [{ role: "user", content: "Solve this" }], maxOutputTokens: 16_000 } as never,
    resolveModel: () => makeResolved() as never,
    resolved: makeResolved() as never,
    retry: { maxAttempts: 1, baseDelayMs: 1, backoffFactor: 2, maxDelayMs: 1, jitter: false } as never,
    runtime: streamRuntime as never,
    streamIdleTimeoutMs: 5_000,
    modelIoFullRetentionEnabled: false,
  })) {
    events.push(event as never);
  }

  assert.equal(providerAborted, true, "underlying provider stream must be aborted on reasoning loop");
  assert.ok(events.some((e) => e.type === "reasoning_end"), "open reasoning block must close cleanly");
  const finish = events.find((e) => e.type === "finish");
  assert.ok(finish, "synthetic landing finish event must be emitted");
  assert.equal(finish?.finishReason, "length");
  assert.equal(
    (finish?.providerMetadata as Record<string, unknown> | undefined)?.rawFinishReason,
    "reasoning_loop_guard",
  );
  assert.ok(
    warnings.some((w) => w.context?.event === "model.stream.reasoning_loop_detected"),
    "structured reasoning loop diagnostic warning must be logged",
  );
  assert.equal(
    events.some((e) => e.type === "text_delta" && e.text === "never reached"),
    false,
  );
});

// ── 3. think-tag-reasoning.ts: close-only assumeInitialReasoning mode ──

test("thinkTagReasoningMiddleware with assumeInitialReasoning routes long slow close-only thinking to reasoning_delta without dropping out", async () => {
  const longThoughtA = "a".repeat(350) + " step one ";
  const longThoughtB = "b".repeat(350) + " step two ";
  const middleware = thinkTagReasoningMiddleware({
    assumeInitialReasoning: true,
    closeOnlyLookaheadChars: 64,
    closeOnlyIdleReleaseMs: 30,
    closeOnlyHoldMs: 40,
  });

  const result = await middleware.wrapStream!({
    doStream: async () => ({
      stream: new ReadableStream<StreamPart>({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] } as StreamPart);
          controller.enqueue({ type: "text-start", id: "t0" } as StreamPart);
          controller.enqueue({ type: "text-delta", id: "t0", delta: `<think>${longThoughtA}` } as StreamPart);
          await new Promise((r) => setTimeout(r, 80));
          controller.enqueue({ type: "text-delta", id: "t0", delta: `${longThoughtB}</thi` } as StreamPart);
          controller.enqueue({ type: "text-delta", id: "t0", delta: "nk>\n\nFinal visible answer." } as StreamPart);
          controller.enqueue({ type: "text-end", id: "t0" } as StreamPart);
          // A second text part later in the same stream must stay visible text, not reasoning.
          controller.enqueue({ type: "text-start", id: "t1" } as StreamPart);
          controller.enqueue({ type: "text-delta", id: "t1", delta: " Second part." } as StreamPart);
          controller.enqueue({ type: "text-end", id: "t1" } as StreamPart);
          controller.close();
        },
      }),
    }),
  } as unknown as Parameters<WrapStream>[0]);

  const out: StreamPart[] = [];
  const reader = result.stream.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    out.push(next.value);
  }

  let reasoning = "";
  let text = "";
  let starts = 0;
  let ends = 0;
  for (const part of out) {
    if (part.type === "reasoning-start") starts += 1;
    if (part.type === "reasoning-end") ends += 1;
    if (part.type === "reasoning-delta") reasoning += part.delta;
    if (part.type === "text-delta") text += part.delta;
  }
  assert.equal(starts, 1);
  assert.equal(ends, 1);
  assert.equal(reasoning, longThoughtA + longThoughtB, "leading redundant <think> is stripped and long reasoning stays reasoning");
  assert.equal(text, "Final visible answer. Second part.");
});

test("thinkTagReasoningMiddleware with assumeInitialReasoning cleanly flushes and closes on EOF without </think>, and wrapGenerate handles long close-only responses", async () => {
  const middleware = thinkTagReasoningMiddleware({ assumeInitialReasoning: true });
  const streamRes = await middleware.wrapStream!({
    doStream: async () => ({
      stream: new ReadableStream<StreamPart>({
        start(controller) {
          controller.enqueue({ type: "text-start", id: "t0" } as StreamPart);
          controller.enqueue({ type: "text-delta", id: "t0", delta: "marathon reasoning truncated at max_tokens</thi" } as StreamPart);
          controller.enqueue({ type: "text-end", id: "t0" } as StreamPart);
          controller.close();
        },
      }),
    }),
  } as unknown as Parameters<WrapStream>[0]);

  const parts: StreamPart[] = [];
  const reader = streamRes.stream.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    parts.push(next.value);
  }
  const reasoningText = parts
    .filter((p) => p.type === "reasoning-delta")
    .map((p) => (p as { delta: string }).delta)
    .join("");
  assert.equal(reasoningText, "marathon reasoning truncated at max_tokens</thi");
  assert.equal(parts.filter((p) => p.type === "reasoning-start").length, 1);
  assert.equal(parts.filter((p) => p.type === "reasoning-end").length, 1);
  assert.equal(parts.filter((p) => p.type === "text-delta").length, 0);

  // Non-streaming wrapGenerate without explicit lookahead splits > 256 char close-only reasoning cleanly.
  const defaultMiddleware = thinkTagReasoningMiddleware();
  const longDraft = "reasoning ".repeat(100);
  const genRes = await defaultMiddleware.wrapGenerate!({
    doGenerate: async () => ({
      content: [{ type: "text", text: `${longDraft}</think>\n\nConcise answer.` }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
      warnings: [],
    }),
  } as unknown as Parameters<NonNullable<LanguageModelMiddleware["wrapGenerate"]>>[0]);
  assert.deepEqual(genRes.content, [
    { type: "reasoning", text: longDraft },
    { type: "text", text: "Concise answer." },
  ]);
});

// ── 4. Zero-output context-exceeded conversion, hasReasoningContent, "sensitive" exclusion & admission release ──

test("createEmptyContextExceededError, hasReasoningContent providerMetadata check, and GLM sensitive exclusion work accurately", () => {
  const err = createEmptyContextExceededError({
    finishReason: "length",
    rawFinishReason: "model_context_window_exceeded",
    hasAssistantContent: false,
    toolCallCount: 0,
    usage: { inputTokens: 999_000, outputTokens: 0, totalTokens: 999_000 },
  });
  assert.ok(err);
  assert.equal(err.code, ContractsModelErrorCode.ModelContextExceeded);
  assert.deepEqual((err as { usage?: unknown }).usage, {
    inputTokens: 999_000,
    outputTokens: 0,
    totalTokens: 999_000,
  });

  // Partial assistant content or tool call must NOT be converted into empty context exceeded.
  assert.equal(
    createEmptyContextExceededError({
      finishReason: "length",
      rawFinishReason: "model_context_window_exceeded",
      hasAssistantContent: true,
      toolCallCount: 0,
    }),
    undefined,
  );

  // Reasoning chunk with empty text but providerMetadata (signature) counts as reasoning content.
  const diag = createStreamDiagnostics();
  recordStreamChunkDiagnostic(diag, {
    type: "reasoning-end",
    providerMetadata: { anthropic: { signature: "sig-abc" } },
  });
  assert.equal(diag.hasReasoningContent, true);
  assert.equal(diag.reasoningDeltaChars, 0);

  // GLM "sensitive" moderation and context limits are excluded from empty-completion retries.
  assert.equal(
    isZeroOutputModelCompletion({
      finishReason: "other",
      rawFinishReason: "sensitive",
      reasoningLength: 0,
      textLength: 0,
      toolCallCount: 0,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    }),
    false,
  );
  assert.equal(
    isZeroOutputModelCompletion({
      finishReason: "sensitive",
      reasoningLength: 0,
      textLength: 0,
      toolCallCount: 0,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    }),
    false,
  );
  assert.equal(
    isZeroOutputModelCompletion({
      finishReason: "length",
      rawFinishReason: "context_length_exceeded",
      reasoningLength: 0,
      textLength: 0,
      toolCallCount: 0,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    }),
    false,
  );
  // Generic empty non-stop completion remains retryable.
  assert.equal(
    isZeroOutputModelCompletion({
      finishReason: "other",
      rawFinishReason: "unknown",
      reasoningLength: 0,
      textLength: 0,
      toolCallCount: 0,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    }),
    true,
  );
});

test("runStreamText and runGenerateText convert zero-output context_length_exceeded into ModelContextExceeded without empty retry", async () => {
  let streamAttempts = 0;
  const yielded: unknown[] = [];
  await assert.rejects(
    async () => {
      for await (const ev of runStreamText({
        env: {},
        request: { messages: [{ role: "user", content: "hi" }] } as never,
        resolveModel: () => makeResolved() as never,
        resolved: makeResolved() as never,
        retry: { maxAttempts: 3, baseDelayMs: 1, backoffFactor: 2, maxDelayMs: 1, jitter: false } as never,
        runtime: {
          async generateText() {
            throw new Error("unused");
          },
          streamText() {
            streamAttempts += 1;
            return {
              fullStream: new ReadableStream({
                start(controller) {
                  controller.enqueue({
                    type: "finish",
                    finishReason: "length",
                    rawFinishReason: "model_context_window_exceeded",
                    totalUsage: { inputTokens: 500_000, outputTokens: 0, totalTokens: 500_000 },
                  });
                  controller.close();
                },
              }),
              response: Promise.resolve({ headers: new Headers() }),
            } as never;
          },
        } as never,
        streamIdleTimeoutMs: 5_000,
        modelIoFullRetentionEnabled: false,
      })) {
        yielded.push(ev);
      }
    },
    (err: unknown) => (err as { code?: unknown }).code === ContractsModelErrorCode.ModelContextExceeded,
  );
  assert.equal(streamAttempts, 1, "must not retry zero-output context_window_exceeded");
  assert.equal(yielded.length, 0, "must throw before yielding finish event");

  let genAttempts = 0;
  await assert.rejects(
    runGenerateText({
      env: {},
      request: { messages: [{ role: "user", content: "hi" }] } as never,
      resolveModel: () => makeResolved() as never,
      resolved: makeResolved() as never,
      retry: { maxAttempts: 3, baseDelayMs: 1, backoffFactor: 2, maxDelayMs: 1, jitter: false } as never,
      runtime: {
        async generateText() {
          genAttempts += 1;
          return {
            text: "",
            finishReason: "length",
            rawFinishReason: "context_length_exceeded",
            usage: { inputTokens: 500_000, outputTokens: 0, totalTokens: 500_000 },
          } as never;
        },
        streamText() {
          throw new Error("unused");
        },
      } as never,
      modelIoFullRetentionEnabled: false,
    }),
    (err: unknown) => (err as { code?: unknown }).code === ContractsModelErrorCode.ModelContextExceeded,
  );
  assert.equal(genAttempts, 1);
});

test("scheduleEmptyCompletionRetry releases admission ticket BEFORE backoff sleep and honors admission retryCooldownMs", async () => {
  const timeline: string[] = [];
  const startedAt = Date.now();
  let cooldownReadCount = 0;
  const recordedDelays: number[] = [];

  await scheduleEmptyCompletionRetry({
    admission: {
      release() {
        timeline.push(`released@${Date.now() - startedAt}`);
      },
    },
    attempt: 1,
    completedAt: startedAt,
    errorPhase: "stream",
    modelRequestAdmission: {
      retryCooldownMs() {
        cooldownReadCount += 1;
        return 45;
      },
      async acquire() {
        throw new Error("unused");
      },
    },
    requestHeaders: {},
    responseHeaders: {},
    retry: { maxAttempts: 2, baseDelayMs: 5, backoffFactor: 2, maxDelayMs: 10, jitter: false } as never,
    retryBudgetAttempt: 1,
    startedAt,
    statusContext: {
      attempt: 1,
      maxAttempts: 2,
      modelCall: {} as never,
      modelId: "glm-5.4" as never,
      modelRequestSessionType: "interactive" as never,
      providerId: "remote-glm" as never,
      requestId: "req-1",
      traceId: "trace-1" as never,
      transport: "sse" as never,
    } as never,
    statusSink: {
      publish(event) {
        if (event.type === "model_retry_scheduled") {
          recordedDelays.push(event.delayMs);
        }
      },
    },
  });
  const elapsed = Date.now() - startedAt;

  assert.equal(cooldownReadCount, 1, "must read retryCooldownMs from modelRequestAdmission");
  assert.deepEqual(recordedDelays, [45], "cooldown (45ms) must override smaller local backoff (5ms)");
  assert.equal(timeline.length, 1);
  const releasedAtMs = Number(timeline[0]!.split("@")[1]);
  assert.ok(releasedAtMs < 30, `admission ticket must release before sleeping (released at ${releasedAtMs}ms, total ${elapsed}ms)`);
  assert.ok(elapsed >= 35, `sleep must honor cooldown delay (elapsed ${elapsed}ms)`);
});

// ── 5. Adaptive stream idle timeout ──

test("resolveAdaptiveStreamIdleTimeoutMs keeps 600s + 30s/retry default, separates prefill TTFT from mid-stream idle, and enforces safe caps", () => {
  assert.equal(resolveModelStreamIdleTimeoutMs({ retryNumber: 0 }), DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS);
  assert.equal(resolveModelStreamIdleTimeoutMs({ retryNumber: 2 }), DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS + 60_000);

  const baseline = resolveAdaptiveStreamIdleTimeoutMs({ promptTokens: 50_000, retryNumber: 0 });
  assert.equal(baseline.firstByteTimeoutMs, 600_000);
  assert.equal(baseline.midStreamTimeoutMs, 600_000);
  assert.equal(baseline.prefillBonusMs, 0);
  assert.equal(baseline.effortBonusMs, 0);

  // 500K prompt scales prefill TTFT (+240s) without inflating mid-stream hang timeout.
  const halfMillion = resolveAdaptiveStreamIdleTimeoutMs({ promptTokens: 500_000, retryNumber: 0 });
  assert.equal(halfMillion.prefillBonusMs, 240_000);
  assert.equal(halfMillion.firstByteTimeoutMs, 840_000);
  assert.equal(halfMillion.midStreamTimeoutMs, 600_000);

  // 1M prompt + max effort + high retry count caps cleanly at safe upper bounds.
  const millionMax = resolveAdaptiveStreamIdleTimeoutMs({
    promptTokens: 1_000_000,
    reasoningEffort: "max",
    retryNumber: 12,
  });
  assert.equal(millionMax.firstByteTimeoutMs, ADAPTIVE_STREAM_IDLE_MAX_PREFILL_TIMEOUT_MS);
  assert.equal(millionMax.midStreamTimeoutMs, ADAPTIVE_STREAM_IDLE_MAX_MID_STREAM_TIMEOUT_MS);
  assert.ok(millionMax.firstByteTimeoutMs > millionMax.midStreamTimeoutMs);

  // High effort adds smaller bonus than max effort.
  const highEffort = resolveAdaptiveStreamIdleTimeoutMs({
    promptTokens: 200_000,
    reasoningEffort: "high",
    retryNumber: 0,
  });
  assert.equal(highEffort.prefillBonusMs, 60_000);
  assert.equal(highEffort.effortBonusMs, 90_000);
  assert.equal(highEffort.firstByteTimeoutMs, 750_000);
  assert.equal(highEffort.midStreamTimeoutMs, 660_000);

  // Short explicit base timeouts in tests scale bonuses proportionally and never hang for minutes.
  const shortTest = resolveAdaptiveStreamIdleTimeoutMs({
    baseTimeoutMs: 120,
    promptTokens: 1_000_000,
    reasoningEffort: "max",
  });
  assert.ok(shortTest.firstByteTimeoutMs < 300, `expected short scaled timeout, got ${shortTest.firstByteTimeoutMs}`);
});
