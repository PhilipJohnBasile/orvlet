// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/runner-consumer-early-close.test.ts
// When the consumer of a model stream stops reading before the response ends (the text tool-call
// shim after an invented <tool_result>), the runner must end the provider request instead of leaving
// a local server generating into its only slot (specs/local-model-agent-aids.md).
import assert from "node:assert/strict";
import test from "node:test";
import { runStreamText } from "../src/model/runner-stream.ts";
import { withTextToolCalls } from "../src/model/text-tool-call-executor.ts";

const resolved = {
  providerId: "p",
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

test("a consumer that stops reading early ends the provider request", async () => {
  const parts: unknown[] = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", text: '<tool_call>{"name": "Read", "arguments": {"file_path": "/a"}}</tool_call>\n' },
    { type: "text-delta", id: "t", text: "<tool_result>made up" },
  ];
  const seen: { signal?: AbortSignal; cancelled: boolean } = { cancelled: false };
  const runtime = {
    generateText: async () => {
      throw new Error("unused");
    },
    streamText: (options: { abortSignal?: AbortSignal }) => {
      seen.signal = options.abortSignal;
      let index = 0;
      const fullStream = new ReadableStream({
        pull(controller) {
          // An endless local generation after the scripted parts.
          controller.enqueue(index < parts.length ? parts[index] : { type: "text-delta", id: "t", text: `more ${index} ` });
          index += 1;
        },
        cancel() {
          seen.cancelled = true;
        },
      });
      return { fullStream } as never;
    },
  };
  const parent = new AbortController();
  const inner = {
    generateText: async () => {
      throw new Error("unused");
    },
    streamText: (request: { messages: unknown[] }) =>
      runStreamText({
        env: {},
        request: { messages: request.messages, abortSignal: parent.signal, maxOutputTokens: 100 } as never,
        resolveModel: () => resolved as never,
        resolved: resolved as never,
        retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 } as never,
        runtime: runtime as never,
        streamIdleTimeoutMs: 60_000,
        modelIoFullRetentionEnabled: false,
      }),
  };
  const types: string[] = [];
  for await (const event of withTextToolCalls(inner as never).streamText({
    messages: [
      { role: "system", content: "S" },
      { role: "user", content: "go" },
    ],
    tools: [{ name: "Read", description: "Reads.", inputSchema: { type: "object", properties: { file_path: { type: "string" } } } }],
  } as never)) {
    types.push((event as { type: string }).type);
  }
  assert.ok(types.includes("tool_call"), types.join(","));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(seen.signal?.aborted, true, "the provider request was left running");
  assert.equal(parent.signal.aborted, false, "only the attempt ends, not the turn");
});
