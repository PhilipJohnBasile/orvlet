// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/model-rate-limit-reset-continuation-row-1381.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { ModelRetryBudget } from "@orvlet/contracts";
import { ProviderBusinessError } from "../src/model/model-execution.ts";
import { runGenerateText } from "../src/model/runner-generate.ts";
import { runStreamText } from "../src/model/runner-stream.ts";

const resolved = {
  providerId: "reset-continuation-provider",
  modelId: "reset-continuation-model",
  providerKind: "openai-compatible",
  baseURL: "http://127.0.0.1:8080/v1",
  model: {
    specificationVersion: "v2",
    provider: "reset-continuation-provider",
    modelId: "reset-continuation-model",
  },
  properties: {
    contextWindow: 8192,
    inputFormat: {
      supportsText: true,
      supportsImage: false,
      supportsVideo: false,
      supportsAudio: false,
      supportsPdf: false,
    },
    outputFormat: { supportsText: true },
    supportsToolCall: false,
    supportsJsonSchemaOutput: false,
    supportsNativeWebSearch: false,
    requiresMfjsToolSchema: false,
  },
};

function rateLimitFailure(headers: Record<string, string> = { "Retry-After": "0.08" }): Error {
  return new ProviderBusinessError({
    providerId: "reset-continuation-provider",
    providerKind: "openai-compatible",
    providerMessage: "scripted rate limit",
    responseHeaders: headers,
    responseStatus: 429,
    statusCode: 429,
  });
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    messages: [{ role: "user", content: "continue this request after the provider reset" }],
    maxOutputTokens: 32,
    ...overrides,
  };
}

function statusRecorder(onPublish?: (event: Record<string, unknown>) => void) {
  const events: Array<Record<string, unknown>> = [];
  return {
    events,
    statusSink: {
      publish(event: Record<string, unknown>) {
        events.push(event);
        onPublish?.(event);
      },
    },
  };
}

function generateInput(options: {
  attempts: () => number;
  failure?: () => Error;
  request?: ReturnType<typeof request>;
  statusSink: { publish(event: Record<string, unknown>): void };
  runtime?: Record<string, unknown>;
}) {
  return {
    env: {},
    request: (options.request ?? request()) as never,
    resolveModel: () => resolved as never,
    resolved: resolved as never,
    retry: { maxAttempts: 1, baseDelayMs: 1, backoffFactor: 2, maxDelayMs: 1, jitter: false } as never,
    runtime: {
      async generateText() {
        const attempt = options.attempts();
        if (attempt === 1) throw options.failure?.() ?? rateLimitFailure();
        return {
          text: "continued after reset",
          finishReason: "stop",
          usage: { inputTokens: 2, outputTokens: 4, totalTokens: 6 },
        } as never;
      },
      streamText() {
        throw new Error("streamText was not expected");
      },
      ...options.runtime,
    } as never,
    statusSink: options.statusSink as never,
    modelIoFullRetentionEnabled: false,
  };
}

test("generation continues after an exhausted retry budget at Retry-After", async () => {
  let attempts = 0;
  let firstAttemptAt = 0;
  let secondAttemptAt = 0;
  const recorded = statusRecorder();
  const input = generateInput({
    attempts: () => {
      attempts += 1;
      if (attempts === 1) firstAttemptAt = Date.now();
      if (attempts === 2) secondAttemptAt = Date.now();
      return attempts;
    },
    statusSink: recorded.statusSink,
  });

  const result = await runGenerateText(input);

  assert.equal(result.text, "continued after reset");
  assert.equal(attempts, 2);
  assert.ok(secondAttemptAt - firstAttemptAt >= 45);
  const retry = recorded.events.find((event) => event.type === "model_retry_scheduled");
  assert.ok((retry?.retryAfterMs as number) >= 45 && (retry?.retryAfterMs as number) <= 80);
  assert.ok((retry?.delayMs as number) >= 45);
  assert.equal(retry?.nextAttempt, 2);
});

test("generation waits for the latest exhausted provider window when Retry-After is absent", async () => {
  let attempts = 0;
  const recorded = statusRecorder();
  const input = generateInput({
    attempts: () => ++attempts,
    failure: () =>
      rateLimitFailure({
        "x-ratelimit-remaining-requests": "0",
        "x-ratelimit-reset-requests": "0.04",
        "x-ratelimit-remaining-tokens": "0",
        "x-ratelimit-reset-tokens": "0.09",
      }),
    statusSink: recorded.statusSink,
  });

  const result = await runGenerateText(input);

  assert.equal(result.text, "continued after reset");
  assert.equal(attempts, 2);
  const retry = recorded.events.find((event) => event.type === "model_retry_scheduled");
  assert.ok((retry?.retryAfterMs as number) >= 75 && (retry?.retryAfterMs as number) <= 90);
  assert.ok((retry?.delayMs as number) >= 75);
});

test("streaming continues at a provider reset when the first model request setup fails", async () => {
  let attempts = 0;
  const recorded = statusRecorder();
  const text: string[] = [];
  const runtime = {
    async generateText() {
      throw new Error("generateText was not expected");
    },
    streamText() {
      attempts += 1;
      if (attempts === 1) throw rateLimitFailure();
      return {
        fullStream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-delta", id: "answer", text: "continued" });
            controller.close();
          },
        }),
        response: Promise.resolve({ headers: new Headers() }),
      } as never;
    },
  };

  for await (const event of runStreamText({
    env: {},
    request: request() as never,
    resolveModel: () => resolved as never,
    resolved: resolved as never,
    retry: { maxAttempts: 1, baseDelayMs: 1, backoffFactor: 2, maxDelayMs: 1, jitter: false } as never,
    runtime: runtime as never,
    statusSink: recorded.statusSink as never,
    streamIdleTimeoutMs: 1_000,
    modelIoFullRetentionEnabled: false,
  })) {
    if (event.type === "text_delta") text.push(event.text);
  }

  assert.equal(attempts, 2);
  assert.equal(text.join(""), "continued");
  const retry = recorded.events.find((event) => event.type === "model_retry_scheduled");
  assert.ok((retry?.retryAfterMs as number) >= 45 && (retry?.retryAfterMs as number) <= 80);
  assert.ok((retry?.delayMs as number) >= 45);
});

test("stream error chunks continue at the reported reset after the bounded retry budget", async () => {
  let attempts = 0;
  const recorded = statusRecorder();
  const text: string[] = [];
  const runtime = {
    async generateText() {
      throw new Error("generateText was not expected");
    },
    streamText() {
      attempts += 1;
      const chunk = attempts === 1
        ? { type: "error", error: rateLimitFailure() }
        : { type: "text-delta", id: "answer", text: "continued" };
      return {
        fullStream: new ReadableStream({
          start(controller) {
            controller.enqueue(chunk);
            controller.close();
          },
        }),
        response: Promise.resolve({ headers: new Headers() }),
      } as never;
    },
  };

  for await (const event of runStreamText({
    env: {},
    request: request() as never,
    resolveModel: () => resolved as never,
    resolved: resolved as never,
    retry: { maxAttempts: 1, baseDelayMs: 1, backoffFactor: 2, maxDelayMs: 1, jitter: false } as never,
    runtime: runtime as never,
    statusSink: recorded.statusSink as never,
    streamIdleTimeoutMs: 1_000,
    modelIoFullRetentionEnabled: false,
  })) {
    if (event.type === "text_delta") text.push(event.text);
  }

  assert.equal(attempts, 2);
  assert.equal(text.join(""), "continued");
  const retry = recorded.events.find((event) => event.type === "model_retry_scheduled");
  assert.ok((retry?.delayMs as number) >= 45);
  assert.ok((retry?.retryAfterMs as number) >= 45 && (retry?.retryAfterMs as number) <= 80);
});

test("a rate limit after committed stream output is not replayed", async () => {
  let attempts = 0;
  const recorded = statusRecorder();
  const text: string[] = [];
  const runtime = {
    async generateText() {
      throw new Error("generateText was not expected");
    },
    streamText() {
      attempts += 1;
      return {
        fullStream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-delta", id: "partial", text: "partial" });
            controller.enqueue({ type: "error", error: rateLimitFailure() });
            controller.close();
          },
        }),
        response: Promise.resolve({ headers: new Headers() }),
      } as never;
    },
  };

  await assert.rejects(async () => {
    for await (const event of runStreamText({
      env: {},
      request: request() as never,
      resolveModel: () => resolved as never,
      resolved: resolved as never,
      retry: { maxAttempts: 1, baseDelayMs: 1, backoffFactor: 2, maxDelayMs: 1, jitter: false } as never,
      runtime: runtime as never,
      statusSink: recorded.statusSink as never,
      streamIdleTimeoutMs: 1_000,
      modelIoFullRetentionEnabled: false,
    })) {
      if (event.type === "text_delta") text.push(event.text);
    }
  }, /scripted rate limit/);

  assert.equal(text.join(""), "partial");
  assert.equal(attempts, 1);
  assert.equal(recorded.events.filter((event) => event.type === "model_retry_scheduled").length, 0);
});

test("reset continuation does not bypass missing reset, Single budget, fallback, or provider no-retry", async (context) => {
  const cases = [
    { name: "missing reset", headers: {} },
    {
      name: "reported capacity",
      headers: {
        "x-ratelimit-remaining-requests": "1",
        "x-ratelimit-reset-requests": "0.08",
      },
    },
    { name: "single attempt", headers: undefined, modelRetryBudget: ModelRetryBudget.Single },
    { name: "model fallback", headers: undefined, modelFallbackAvailable: true },
    { name: "provider no-retry", headers: { "Retry-After": "0.08", "x-should-retry": "false" } },
  ] as const;

  for (const scenario of cases) {
    await context.test(scenario.name, async () => {
      let attempts = 0;
      const recorded = statusRecorder();
      const input = generateInput({
        attempts: () => ++attempts,
        failure: () => rateLimitFailure(scenario.headers === undefined ? undefined : scenario.headers),
        request: request({
          ...(scenario.modelRetryBudget ? { modelRetryBudget: scenario.modelRetryBudget } : {}),
          ...(scenario.modelFallbackAvailable ? { modelFallbackAvailable: true } : {}),
        }),
        statusSink: recorded.statusSink,
      });

      await assert.rejects(runGenerateText(input), /scripted rate limit/);
      assert.equal(attempts, 1);
      assert.equal(recorded.events.filter((event) => event.type === "model_retry_scheduled").length, 0);
    });
  }
});

test("Stop aborts a pending reset wait before the request is replayed", async () => {
  const abort = new AbortController();
  let attempts = 0;
  const recorded = statusRecorder((event) => {
    if (event.type === "model_retry_scheduled") abort.abort(new Error("user stopped"));
  });
  const input = generateInput({
    attempts: () => ++attempts,
    request: request({ abortSignal: abort.signal }),
    statusSink: recorded.statusSink,
  });

  await assert.rejects(runGenerateText(input), /cancel/i);
  assert.equal(attempts, 1);
  assert.equal(recorded.events.filter((event) => event.type === "model_retry_scheduled").length, 1);
});
