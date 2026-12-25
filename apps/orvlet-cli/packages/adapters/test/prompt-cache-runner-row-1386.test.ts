import assert from "node:assert/strict";
import test from "node:test";
import { runGenerateText } from "../src/model/runner-generate.ts";
import { runStreamText } from "../src/model/runner-stream.ts";
import { PromptCacheUsageObserver } from "../src/model/prompt-cache-attribution-row-1386.ts";
import { recordModelUsageFact } from "../../core/src/runtime/methods/usage-observability.ts";
import { SessionEventType } from "@orvlet/contracts";

const resolved = { providerId: "provider", modelId: "model", providerKind: "openai-compatible",
  baseURL: "http://127.0.0.1:8080/v1", model: { specificationVersion: "v3", provider: "provider", modelId: "model" },
  properties: { contextWindow: 8192, inputFormat: { supportsText: true }, outputFormat: { supportsText: true },
    supportsToolCall: false, supportsJsonSchemaOutput: false, supportsNativeWebSearch: false } };
const sdkUsage = { inputTokens: 1000, outputTokens: 5, totalTokens: 1005,
  inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 1000 } };

test("real generate and stream completion callers publish the actual submitted-prefix cause", async () => {
  const statuses: Array<{ type: string; cacheMissCause?: string }> = [];
  const observer = new PromptCacheUsageObserver();
  const common = { env: {}, resolved, resolveModel: () => resolved, promptCacheObserver: observer,
    modelIoFullRetentionEnabled: false, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
    statusSink: { publish: async (event: { type: string }) => { statuses.push(event); } } };
  const request = (system: string, sessionId = "task") => ({ messages: [{ role: "system", content: system },
    { role: "user", content: "Question" }], metadata: { sessionId, querySource: "main_turn" } });
  const generated = await runGenerateText({ ...common, request: request("Original"), runtime: {
    generateText: async () => ({ text: "Answer", finishReason: "stop", usage: sdkUsage }),
  } } as never);
  assert.equal(generated.usage?.cacheWriteTokens, 1000);
  assert.equal(statuses.findLast((s) => s.type === "model_request_completed")?.cacheMissCause, undefined);
  await new Promise((resolve) => setTimeout(resolve, 2));
  const fullStream = new ReadableStream({ start(controller) {
    controller.enqueue({ type: "start" });
    controller.enqueue({ type: "text-start", id: "text" });
    controller.enqueue({ type: "text-delta", id: "text", text: "Answer" });
    controller.enqueue({ type: "text-end", id: "text" });
    controller.enqueue({ type: "finish", finishReason: "stop", totalUsage: sdkUsage }); controller.close();
  } });
  for await (const _event of runStreamText({ ...common, request: request("Changed"), streamIdleTimeoutMs: 1000,
    runtime: { streamText: () => ({ fullStream, response: Promise.resolve({ headers: {} }) }) } } as never)) { /* Drain completion. */ }
  assert.equal(statuses.findLast((s) => s.type === "model_request_completed")?.cacheMissCause, "system_or_tools_changed");
  await new Promise((resolve) => setTimeout(resolve, 2));
  await runGenerateText({ ...common, request: request("Different", "another-task"), runtime: {
    generateText: async () => ({ text: "Answer", finishReason: "stop", usage: sdkUsage }),
  } } as never);
  assert.equal(statuses.findLast((s) => s.type === "model_request_completed")?.cacheMissCause, undefined);
});

test("the usage runtime persists only the matching completed operation cause and physical ID", async () => {
  let stored: Record<string, unknown> | undefined;
  const runtime = { sessionId: "task", config: {}, sessionStore: { recordModelUsage: async (record: Record<string, unknown>) => { stored = record; },
    upsertTurnUsage: async () => {}, upsertToolUsage: async () => {}, pruneUsage: async () => {} } };
  const traceContext = { sessionId: "task", traceId: "trace", turnId: "turn", spanId: "operation" };
  const payload = { type: "model_request_completed", sessionId: "task", traceId: "trace", turnId: "turn",
    spanId: "operation", querySource: "main_turn", providerId: "provider", modelId: "model",
    requestId: "physical-match", cacheMissCause: "system_or_tools_changed" };
  const event = (value: unknown) => ({ type: SessionEventType.ModelNetworkStatus, timestamp: new Date(), payload: value });
  const input = { model: { providerId: "provider", modelId: "model", properties: {}, options: {} },
    networkEventStartIndex: 0, querySource: "main_turn", startedAt: Date.now(), status: "completed", traceContext,
    result: { text: "Answer", usage: { inputTokens: 1000, outputTokens: 5 } },
    events: [event(payload), event({ ...payload, spanId: "other-operation", requestId: "wrong", cacheMissCause: "model_changed" })] };
  await recordModelUsageFact(runtime as never, input as never);
  assert.equal(stored?.cacheMissCause, "system_or_tools_changed");
  assert.equal(stored?.cacheMissRequestId, "physical-match");
  await recordModelUsageFact(runtime as never, { ...input, events: [event({ ...payload, sessionId: "foreign" })] } as never);
  assert.equal(stored?.cacheMissCause, undefined);
});

test("executable tools compare their submitted declarations and ignore local callbacks and permission metadata", async () => {
  const causes: Array<string | undefined> = [];
  const observer = new PromptCacheUsageObserver();
  let submitted: unknown;
  const request = (description: string, inputSchema: unknown, local: number) => ({
    messages: [{ role: "system", content: "Stable" }, { role: "user", content: "Question" }],
    metadata: { sessionId: "executable-tool-task", querySource: "main_turn" },
    tools: [{ name: "read", description, inputSchema, execute: async () => `local-${local}`,
      needsApproval: async () => local > 0, readOnly: local === 0, maxOutputBytes: local + 1000 }],
  });
  const call = async (description: string, schema: unknown, local: number) => {
    await runGenerateText({ env: {}, resolved, resolveModel: () => resolved, promptCacheObserver: observer,
      modelIoFullRetentionEnabled: false, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
      request: request(description, schema, local), runtime: { generateText: async (options: unknown) => {
        submitted = options; return { text: "Answer", finishReason: "stop", usage: sdkUsage };
      } }, statusSink: { publish: async (event: { type: string; cacheMissCause?: string }) => {
        if (event.type === "model_request_completed") causes.push(event.cacheMissCause);
      } } } as never);
    await new Promise((resolve) => setTimeout(resolve, 2));
  };
  const schema = { type: "object", properties: { path: { type: "string" } }, required: ["path"] };
  await call("Read one file", schema, 0);
  assert.equal(typeof (submitted as { tools: { read: { execute: unknown } } }).tools.read.execute, "function");
  await call("Read one file", schema, 1);
  await call("Read a selected file", schema, 1);
  await call("Read a selected file", { ...schema, properties: { path: { type: "string", minLength: 1 } } }, 1);
  assert.deepEqual(causes, [undefined, "other", "system_or_tools_changed", "system_or_tools_changed"]);
});
