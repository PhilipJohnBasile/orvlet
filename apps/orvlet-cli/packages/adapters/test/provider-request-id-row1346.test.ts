// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/provider-request-id-row1346.test.ts
// Row 1346 (specs/request-timing.md): a completed request names the provider's own request id
// (`x-request-id`), read from the raw response headers. The header map on the event still keeps
// names only. A local Orvlet Engine sends its request record's id there, which pairs the agent's
// request with that engine request and its GPU trace.
import assert from "node:assert/strict";
import test from "node:test";
import { runStreamText } from "../src/model/runner-stream.ts";

const resolved = {
  providerId: "orvlet-engine",
  modelId: "m",
  providerKind: "openai-compatible",
  baseURL: "http://127.0.0.1:8080/v1",
  model: { specificationVersion: "v2", provider: "p", modelId: "m" },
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

async function completedStatus(headers: Record<string, string>) {
  const script: unknown[] = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", text: "a" },
    { type: "text-delta", id: "t", text: "b" },
    { type: "text-end", id: "t" },
    { type: "finish-step", response: { id: "r", modelId: "m", timestamp: new Date() }, usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 }, finishReason: "stop", providerMetadata: undefined },
    { type: "finish", finishReason: "stop", totalUsage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } },
  ];
  const runtime = {
    generateText: async () => {
      throw new Error("unused");
    },
    streamText: () => {
      let index = 0;
      const fullStream = new ReadableStream({
        pull(controller) {
          if (index >= script.length) controller.close();
          else controller.enqueue(script[index++]);
        },
      });
      return { fullStream, response: Promise.resolve({ headers }) } as never;
    },
  };
  const statuses: Array<Record<string, unknown>> = [];
  for await (const _event of runStreamText({
    env: {},
    request: { messages: [{ role: "user", content: "go" }], maxOutputTokens: 10 } as never,
    resolveModel: () => resolved as never,
    resolved: resolved as never,
    retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 } as never,
    runtime: runtime as never,
    statusSink: { publish: (status: Record<string, unknown>) => void statuses.push(status) } as never,
    streamIdleTimeoutMs: 60_000,
    modelIoFullRetentionEnabled: false,
  } as never)) {
    // drain
  }
  const completed = statuses.find((status) => status.type === "model_request_completed");
  assert.ok(completed, JSON.stringify(statuses.map((status) => status.type)));
  return completed as { providerRequestId?: string; responseHeaders: Record<string, string> };
}

test("a completed stream names the provider's x-request-id value; header values stay redacted", async () => {
  const id = "0f8e1d2c-3b4a-4596-8778-695a4b3c2d1e";
  const completed = await completedStatus({ "X-Request-Id": id, authorization: "Bearer secret-value" });
  assert.equal(completed.providerRequestId, id, "the real id, not the redaction placeholder");
  assert.equal(completed.responseHeaders["x-request-id"], "[redacted]");
  assert.equal(completed.responseHeaders.authorization, "[redacted]");
  assert.ok(!JSON.stringify(completed).includes("secret-value"));
});

test("without a request id header no provider request id is reported", async () => {
  const completed = await completedStatus({ "content-type": "text/event-stream" });
  assert.equal(completed.providerRequestId, undefined);
});
