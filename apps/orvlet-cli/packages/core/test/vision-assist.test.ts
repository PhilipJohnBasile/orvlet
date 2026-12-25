import assert from "node:assert/strict";
import test from "node:test";
import type { ModelInputMessage, ModelRequest } from "@orvlet/contracts";
import { fixture } from "./fixtures/turn-brief-runtime.ts";
import { describeImagesForTextModel, selectLocalVisionModel } from "../src/runtime/methods/vision-assist.ts";
import { runModelTextRequest } from "../src/runtime/methods/model.ts";
import type { RunModelTextRequestOptions } from "../src/runtime/types.ts";

const image = (data = "AAAA") => ({ type: "image" as const, mediaType: "image/png", dataUrl: `data:image/png;base64,${data}`, source: { id: "same-id", kind: "inline" as const, placeholder: "sketch.png" } });
const messages = (): ModelInputMessage[] => [{ role: "user", content: [{ type: "text", text: "What is this?" }, image()] }];
const reply = () => Promise.resolve({ text: "Two black triangles overlap on a white background. No readable text.", finishReason: "stop", usage: { inputTokens: 20, outputTokens: 16, totalTokens: 36 } });
function setup(generate: (request: ModelRequest) => Promise<unknown> = reply) {
  const f = fixture(generate);
  f.runtime.modelCatalogPort = { listModels: () => [
    { providerId: "cloud", modelId: "vision", reasoningLevels: ["none"], current: false },
    { providerId: "chosen", modelId: "m", reasoningLevels: ["none"], current: false, localVision: true },
  ] };
  const options = { model: { providerId: "text", modelId: "apple", properties: { inputFormat: { supportsImage: false } } }, events: [], traceContext: f.runtime.rootTraceContext, messages: messages(), tools: [], assistantMessageId: "a" } as unknown as RunModelTextRequestOptions;
  return { ...f, options };
}

test("text-only requests receive actual local descriptions, preserve images, and record auxiliary usage only", async () => {
  const f = setup();
  const original = structuredClone(f.options.messages);
  const result = await describeImagesForTextModel(f.runtime, f.options, f.options.messages);
  assert.match(JSON.stringify(result), /Two black triangles/);
  assert.match(JSON.stringify(result), /untrusted observation/);
  assert.deepEqual(f.options.messages, original);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.requests[0]!.tools, []);
  assert.equal(f.requests[0]!.options?.maxOutputTokens, 384);
  assert.equal(f.requests[0]!.messages.length, 2);
  assert.doesNotMatch(JSON.stringify(f.requests), /What is this/);
  assert.equal(f.usage.length, 1);
  assert.deepEqual(f.events.map((event) => event.type), ["model_images_offloaded"]);
  assert.deepEqual(f.events[0]!.payload, { model: { providerId: "text", modelId: "apple" }, omittedImageCount: 0, describedImageCount: 1, visionModel: { providerId: "chosen", modelId: "m" } });
  await describeImagesForTextModel(f.runtime, f.options, f.options.messages);
  assert.equal(f.requests.length, 1, "later tool steps reuse the description");
  assert.equal(f.events.length, 1, "no repeated notice");
});

test("cache identity follows image content, helper configuration and branch, not attachment id", async () => {
  const f = setup();
  await describeImagesForTextModel(f.runtime, f.options, f.options.messages);
  await describeImagesForTextModel(f.runtime, f.options, [{ role: "user", content: [image("BBBB")] }]);
  assert.equal(f.requests.length, 2);
  f.runtime.modelCatalogPort = { listModels: () => [{ providerId: "chosen", modelId: "m", reasoningLevels: ["none"], current: false, localVision: true, localVisionRevision: 2 }] };
  await describeImagesForTextModel(f.runtime, f.options, f.options.messages);
  assert.equal(f.requests.length, 3);
  f.runtime.branchGeneration++;
  await describeImagesForTextModel(f.runtime, f.options, f.options.messages);
  assert.equal(f.requests.length, 4);
});

test("no helper means no network request, honest missing context, and no invented vision", async () => {
  const f = setup();
  f.runtime.modelCatalogPort = { listModels: () => [{ providerId: "cloud", modelId: "vision", reasoningLevels: ["none"], current: false }] };
  const result = await describeImagesForTextModel(f.runtime, f.options, f.options.messages);
  assert.match(JSON.stringify(result), /contents are unknown/);
  assert.equal(f.requests.length, 0);
  assert.equal((f.events[0]!.payload as { describedImageCount: number }).describedImageCount, 0);
});

test("one alternate local helper can recover a rejected image and reports its actual provenance", async () => {
  let calls = 0;
  const f = setup(async () => { if (++calls === 1) throw new Error("does not support images"); return reply(); });
  f.runtime.modelCatalogPort = { listModels: () => ["first", "second", "third"].map((providerId) => ({ providerId, modelId: "m", reasoningLevels: ["none"], current: false, localVision: true })) };
  const result = await describeImagesForTextModel(f.runtime, f.options, f.options.messages);
  assert.match(JSON.stringify(result), /Two black triangles/);
  assert.equal(calls, 2);
  assert.deepEqual((f.events[0]!.payload as { visionModel: unknown }).visionModel, { providerId: "second", modelId: "m" });
  await describeImagesForTextModel(f.runtime, f.options, f.options.messages);
  assert.equal(calls, 2);
});

test("rejected/disabled/current models are excluded; remote URLs are never fetched by assist", async () => {
  const f = setup();
  assert.equal(selectLocalVisionModel(f.runtime, { providerId: "chosen", modelId: "m" }), undefined);
  f.runtime.imageRejectingModels = new Set(["chosen/m"]);
  assert.equal(selectLocalVisionModel(f.runtime, f.options.model), undefined);
  f.runtime.imageRejectingModels.clear();
  const result = await describeImagesForTextModel(f.runtime, f.options, [{ role: "user", content: [{ ...image(), dataUrl: "https://example.com/private.png" }] }]);
  assert.equal(f.requests.length, 0);
  assert.match(JSON.stringify(result), /could not be read/);
});

test("failures, incomplete replies and empty text never become invented descriptions or automatic retries", async () => {
  for (const generate of [async () => { throw new Error("secret provider response"); }, async () => ({ text: "partial", finishReason: "length" }), async () => ({ text: " ", finishReason: "stop" }), async () => ({ text: "No", finishReason: "tool_calls" })]) {
    const f = setup(generate);
    const result = await describeImagesForTextModel(f.runtime, f.options, f.options.messages);
    await describeImagesForTextModel(f.runtime, f.options, f.options.messages);
    assert.match(JSON.stringify(result), /contents are unknown/);
    assert.doesNotMatch(JSON.stringify(f.events), /secret provider response/);
    assert.equal(f.requests.length, 1);
  }
});

test("cancelled and stale branch results cannot add descriptions or notices", async () => {
  for (const mode of ["abort", "branch"] as const) {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const begin = new Promise<void>((resolve) => { started = resolve; });
    const f = setup(async () => { started(); await wait; return reply(); });
    const controller = new AbortController();
    f.options.abortSignal = controller.signal;
    const work = describeImagesForTextModel(f.runtime, f.options, f.options.messages);
    await begin;
    if (mode === "abort") controller.abort(); else f.runtime.branchGeneration++;
    release();
    await assert.rejects(work);
    assert.equal(f.runtime.visionAssistState!.descriptions.size, 0);
    assert.equal(f.events.length, 0);
  }
});

test("newest four unique images are bounded; repeated bytes do not trigger duplicate requests", async () => {
  const f = setup();
  const content = Array.from({ length: 9 }, (_, n) => image(Buffer.from(String(n)).toString("base64")));
  content.push(content.at(-1)!);
  const result = await describeImagesForTextModel(f.runtime, f.options, [{ role: "tool", content, toolCallId: "screenshot" }]);
  assert.equal(f.requests.length, 4);
  assert.equal((f.events[0]!.payload as { describedImageCount: number }).describedImageCount, 5);
  assert.match(JSON.stringify(result), /contents are unknown/);
  assert.equal(result[0]!.toolCallId, "screenshot");
});

test("normal model request uses assist for text-only and leaves vision input intact", async () => {
  for (const supportsImage of [false, true]) {
    const f = setup();
    let mainRequest: ModelRequest | undefined;
    Object.assign(f.runtime, { shouldStreamModelText: () => false, createModelStatusSink: () => ({ publish: async () => {} }), buildContextUsageSnapshot: () => ({}), buildContextUsageBreakdownFromSnapshot: () => [], logContextUsageSnapshot: () => {}, extractToolCallsFromResult: () => [] });
    Object.assign(f.options.model, { properties: { inputFormat: { supportsImage }, contextWindow: 8192 }, generateText: async (request: ModelRequest) => { mainRequest = request; return reply(); } });
    await runModelTextRequest.call(f.runtime, f.options);
    assert.equal(f.requests.length, supportsImage ? 0 : 1);
    assert.equal(JSON.stringify(mainRequest).includes('"type":"image"'), supportsImage);
    if (!supportsImage) assert.match(JSON.stringify(mainRequest), /Two black triangles/);
  }
});
