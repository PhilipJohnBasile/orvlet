// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/stream-cadence.test.ts
// Request timing (specs/request-timing.md): the gaps between a streamed request's content deltas,
// measured while the runner reads the provider stream, ride on the completed status event with
// the admission wait.
import assert from "node:assert/strict";
import test from "node:test";
import { runStreamText } from "../src/model/runner-stream.ts";
import { STREAM_CADENCE_MAX_INTERVALS, createStreamCadenceRecorder } from "../src/model/stream-cadence.ts";

test("the recorder keeps gaps between content deltas only, with statistics over every gap", () => {
  const recorder = createStreamCadenceRecorder();
  recorder.observe("start", 0);
  recorder.observe("text-start", 1);
  recorder.observe("text-delta", 100);
  recorder.observe("finish-step", 105);
  recorder.observe("text-delta", 110.04);
  recorder.observe("reasoning-delta", 130);
  recorder.observe("tool-input-delta", 170);
  const summary = recorder.summary();
  assert.deepEqual(summary?.intervalsMs, [10, 20, 40]);
  assert.equal(summary?.deltaCount, 4);
  assert.equal(summary?.truncated, false);
  assert.equal(summary?.maxMs, 40);
  assert.equal(summary?.meanMs, 23.3);
  assert.equal(summary?.p50Ms, 20);
  assert.equal(summary?.p95Ms, 40);
  // Population standard deviation of 10.04, 19.96, 40.
  assert.equal(summary?.stddevMs, 12.5);
});

test("fewer than two deltas have no cadence, and more than 512 gaps are truncated", () => {
  const single = createStreamCadenceRecorder();
  single.observe("text-delta", 5);
  assert.equal(single.summary(), undefined);

  const long = createStreamCadenceRecorder();
  for (let index = 0; index <= STREAM_CADENCE_MAX_INTERVALS + 10; index += 1) {
    long.observe("text-delta", index * 2 + (index === STREAM_CADENCE_MAX_INTERVALS + 5 ? 50 : 0));
  }
  const summary = long.summary()!;
  assert.equal(summary.intervalsMs.length, STREAM_CADENCE_MAX_INTERVALS);
  assert.equal(summary.truncated, true);
  // The spike after the kept window still counts in the maximum.
  assert.equal(summary.maxMs, 52);
  assert.equal(summary.p95Ms, 2);
});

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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a streamed request reports its admission wait and delta cadence on completion", async () => {
  // Deltas arrive 30 ms, then 5 ms, then 120 ms apart (a spike), after an 80 ms prefill.
  const script: Array<[number, unknown]> = [
    [0, { type: "start" }],
    [0, { type: "start-step", request: {}, warnings: [] }],
    [0, { type: "text-start", id: "t" }],
    [80, { type: "text-delta", id: "t", text: "a" }],
    [30, { type: "text-delta", id: "t", text: "b" }],
    [5, { type: "text-delta", id: "t", text: "c" }],
    [120, { type: "text-delta", id: "t", text: "d" }],
    [0, { type: "text-end", id: "t" }],
    [0, { type: "finish-step", response: { id: "r", modelId: "m", timestamp: new Date() }, usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 }, finishReason: "stop", providerMetadata: undefined }],
    [0, { type: "finish", finishReason: "stop", totalUsage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } }],
  ];
  const runtime = {
    generateText: async () => {
      throw new Error("unused");
    },
    streamText: () => {
      let index = 0;
      const fullStream = new ReadableStream({
        async pull(controller) {
          if (index >= script.length) {
            controller.close();
            return;
          }
          const [delay, part] = script[index]!;
          index += 1;
          if (delay > 0) await sleep(delay);
          controller.enqueue(part);
        },
      });
      return { fullStream, response: Promise.resolve({ headers: {} }) } as never;
    },
  };
  const statuses: Array<Record<string, unknown>> = [];
  let releaseSlot: (() => void) | undefined;
  const busySlot = new Promise<void>((resolve) => {
    releaseSlot = resolve;
  });
  setTimeout(() => releaseSlot?.(), 60);
  const text: string[] = [];
  for await (const event of runStreamText({
    env: {},
    request: {
      messages: [{ role: "user", content: "go" }],
      maxOutputTokens: 100,
      modelRequestAdmission: {
        tryAcquire: () => undefined,
        acquire: async () => {
          await busySlot;
          return { release() {} };
        },
      },
    } as never,
    resolveModel: () => resolved as never,
    resolved: resolved as never,
    retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 } as never,
    runtime: runtime as never,
    statusSink: { publish: (status: Record<string, unknown>) => void statuses.push(status) } as never,
    streamIdleTimeoutMs: 60_000,
    modelIoFullRetentionEnabled: false,
  } as never)) {
    const typed = event as { type: string; text?: string };
    if (typed.type === "text_delta" && typed.text) text.push(typed.text);
  }
  assert.equal(text.join(""), "abcd");
  const completed = statuses.find((status) => status.type === "model_request_completed") as {
    admissionWaitMs?: number;
    timeToFirstContentMs?: number;
    streamCadence?: { deltaCount: number; intervalsMs: number[]; maxMs: number; p50Ms: number };
  };
  assert.ok(completed, JSON.stringify(statuses.map((status) => status.type)));
  assert.ok((completed.admissionWaitMs ?? 0) >= 50, `admission wait ${completed.admissionWaitMs}`);
  assert.ok((completed.timeToFirstContentMs ?? 0) >= 70, `first content ${completed.timeToFirstContentMs}`);
  const cadence = completed.streamCadence!;
  assert.equal(cadence.deltaCount, 4);
  assert.equal(cadence.intervalsMs.length, 3);
  const [first, second, spike] = cadence.intervalsMs;
  assert.ok(first! >= 25 && first! < 110, `first gap ${first}`);
  assert.ok(second! < first!, `second gap ${second}`);
  assert.ok(spike! >= 110, `spike ${spike}`);
  assert.equal(cadence.maxMs, spike);
});
