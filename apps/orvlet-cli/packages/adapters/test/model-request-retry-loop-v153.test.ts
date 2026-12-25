// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/model-request-retry-loop-v153.test.ts
// These tests enter the same adapter retry loops used by ModelRunner, with local scripted failures.
import assert from "node:assert/strict";
import test from "node:test";
import { ProviderBusinessError } from "../src/model/model-execution.ts";
import { runGenerateText } from "../src/model/runner-generate.ts";
import { runStreamText } from "../src/model/runner-stream.ts";

const resolved = {
  providerId: "retry-test-provider",
  modelId: "retry-test-model",
  providerKind: "openai-compatible",
  baseURL: "http://127.0.0.1:8080/v1",
  model: { specificationVersion: "v2", provider: "retry-test-provider", modelId: "retry-test-model" },
  properties: {
    contextWindow: 8192,
    inputFormat: { supportsText: true, supportsImage: false, supportsVideo: false, supportsAudio: false, supportsPdf: false },
    outputFormat: { supportsText: true },
    supportsToolCall: false,
    supportsJsonSchemaOutput: false,
    supportsNativeWebSearch: false,
    requiresMfjsToolSchema: false,
  },
};

function providerFailure(statusCode: number, responseHeaders: Record<string, string> = {}): Error {
  return new ProviderBusinessError({
    providerId: "retry-test-provider",
    providerKind: "openai-compatible",
    providerMessage: `scripted ${statusCode}`,
    responseHeaders,
    responseStatus: statusCode,
    statusCode,
  });
}

function statusRecorder() {
  const events: Array<Record<string, unknown>> = [];
  return {
    events,
    statusSink: {
      publish(event: Record<string, unknown>) {
        events.push(event);
      },
    },
  };
}

function request() {
  return {
    messages: [{ role: "user", content: "retry this request" }],
    maxOutputTokens: 32,
  };
}

test("generation retries a transient failure with in-loop jitter and completes", async () => {
  let attempts = 0;
  const recorded = statusRecorder();
  const result = await runGenerateText({
    env: {},
    request: request() as never,
    resolveModel: () => resolved as never,
    resolved: resolved as never,
    retry: { maxAttempts: 2, baseDelayMs: 40, backoffFactor: 2, maxDelayMs: 40, jitter: true } as never,
    runtime: {
      async generateText() {
        attempts += 1;
        if (attempts === 1) throw providerFailure(503);
        return {
          text: "recovered",
          finishReason: "stop",
          usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
        } as never;
      },
      streamText() {
        throw new Error("streamText was not expected");
      },
    } as never,
    statusSink: recorded.statusSink as never,
    modelIoFullRetentionEnabled: false,
  });

  assert.equal(result.text, "recovered");
  assert.equal(attempts, 2);
  assert.deepEqual(
    recorded.events
      .filter((event) => event.type === "model_request_started")
      .map((event) => event.attempt),
    [1, 2],
  );
  const retries = recorded.events.filter((event) => event.type === "model_retry_scheduled");
  assert.equal(retries.length, 1);
  assert.equal(retries[0]?.nextAttempt, 2);
  const delayMs = retries[0]?.delayMs as number;
  assert.ok(delayMs >= 20 && delayMs <= 40, `jittered delay was ${delayMs}ms`);
});

test("generation doubles and caps backoff, honors Retry-After, and rejects an unreasonable value", async () => {
  let attempts = 0;
  const recorded = statusRecorder();
  const result = await runGenerateText({
    env: {},
    request: request() as never,
    resolveModel: () => resolved as never,
    resolved: resolved as never,
    retry: { maxAttempts: 5, baseDelayMs: 4, backoffFactor: 2, maxDelayMs: 9, jitter: false } as never,
    runtime: {
      async generateText() {
        attempts += 1;
        if (attempts === 1) throw providerFailure(503);
        if (attempts === 2) throw providerFailure(503);
        if (attempts === 3) throw providerFailure(429, { "Retry-After": "0.012" });
        if (attempts === 4) throw providerFailure(503, { "Retry-After": "360" });
        return {
          text: "recovered",
          finishReason: "stop",
          usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
        } as never;
      },
      streamText() {
        throw new Error("streamText was not expected");
      },
    } as never,
    statusSink: recorded.statusSink as never,
    modelIoFullRetentionEnabled: false,
  });

  assert.equal(result.text, "recovered");
  assert.equal(attempts, 5);
  const retries = recorded.events.filter((event) => event.type === "model_retry_scheduled");
  assert.deepEqual(retries.map((event) => event.delayMs), [4, 8, 12, 9]);
  assert.deepEqual(retries.map((event) => event.nextAttempt), [2, 3, 4, 5]);
  assert.equal(retries[2]?.retryAfterMs, 12);
  assert.equal(retries[3]?.retryAfterMs, 360_000);
});

test("generation stops when the configured attempt budget is exhausted", async () => {
  let attempts = 0;
  const recorded = statusRecorder();
  await assert.rejects(
    runGenerateText({
      env: {},
      request: request() as never,
      resolveModel: () => resolved as never,
      resolved: resolved as never,
      retry: { maxAttempts: 2, baseDelayMs: 1, backoffFactor: 2, maxDelayMs: 1, jitter: false } as never,
      runtime: {
        async generateText() {
          attempts += 1;
          throw providerFailure(503);
        },
        streamText() {
          throw new Error("streamText was not expected");
        },
      } as never,
      statusSink: recorded.statusSink as never,
      modelIoFullRetentionEnabled: false,
    }),
    /scripted 503/,
  );

  assert.equal(attempts, 2);
  assert.deepEqual(
    recorded.events
      .filter((event) => event.type === "model_request_started")
      .map((event) => event.attempt),
    [1, 2],
  );
  assert.equal(recorded.events.filter((event) => event.type === "model_retry_scheduled").length, 1);
  assert.equal(
    recorded.events.filter((event) => event.type === "model_request_failed").at(-1)?.retryable,
    false,
  );
});

test("streaming retries a dropped provider stream before exposing output", async () => {
  let attempts = 0;
  const recorded = statusRecorder();
  const streamRuntime = {
    async generateText() {
      throw new Error("generateText was not expected");
    },
    streamText() {
      attempts += 1;
      if (attempts === 1) {
        const dropped = Object.assign(new TypeError("connection reset"), { code: "ECONNRESET" });
        return {
          fullStream: new ReadableStream({
            start(controller) {
              controller.error(dropped);
            },
          }),
          response: Promise.resolve({ headers: new Headers() }),
        } as never;
      }
      return {
        fullStream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-delta", id: "answer", text: "recovered" });
            controller.close();
          },
        }),
        response: Promise.resolve({ headers: new Headers() }),
      } as never;
    },
  };
  const text: string[] = [];
  for await (const event of runStreamText({
    env: {},
    request: request() as never,
    resolveModel: () => resolved as never,
    resolved: resolved as never,
    retry: { maxAttempts: 2, baseDelayMs: 2, backoffFactor: 2, maxDelayMs: 2, jitter: false } as never,
    runtime: streamRuntime as never,
    statusSink: recorded.statusSink as never,
    streamIdleTimeoutMs: 1_000,
    modelIoFullRetentionEnabled: false,
  })) {
    if (event.type === "text_delta") text.push(event.text);
  }

  assert.equal(attempts, 2);
  assert.equal(text.join(""), "recovered");
  const retries = recorded.events.filter((event) => event.type === "model_retry_scheduled");
  assert.equal(retries.length, 1);
  assert.equal(retries[0]?.delayMs, 2);
  assert.equal(retries[0]?.nextAttempt, 2);
});
