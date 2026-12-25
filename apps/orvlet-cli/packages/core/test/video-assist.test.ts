import assert from "node:assert/strict";
import test from "node:test";
import type { ModelRequest, ToolArtifactWriteRequest, VideoProcessorPort } from "@orvlet/contracts";
import { fixture } from "./fixtures/turn-brief-runtime.ts";
import { describeVideosForModel, videoSectionRanges } from "../src/runtime/methods/video-assist.ts";
import type { RunModelTextRequestOptions } from "../src/runtime/types.ts";

function setup(duration = 75.25) {
  const f = fixture(async (request: ModelRequest) => ({ text: request.messages.some((m) => Array.isArray(m.content))
    ? "A red square changes into a blue circle." : "The speaker says orchard. A red square changes into a blue circle near the end.",
  finishReason: "stop", usage: { inputTokens: 20, outputTokens: 20, totalTokens: 40 } }));
  const sections: Parameters<VideoProcessorPort["readSection"]>[0][] = [];
  const artifacts: ToolArtifactWriteRequest[] = [];
  f.runtime.modelCatalogPort = { listModels: () => [{ providerId: "chosen", modelId: "m", reasoningLevels: ["none"], current: true, localVideo: true, localVision: true, localVisionRevision: 1 }] };
  f.runtime.videoProcessorPort = {
    inspect: async () => ({ revision: "original", durationSeconds: duration, hasAudio: true }),
    readSection: async (request) => {
      sections.push(request);
      return { startSeconds: request.startSeconds, endSeconds: request.startSeconds + request.durationSeconds, video: new Uint8Array([1, 2, 3]),
        ...(request.audioSeconds ? { transcript: { startSeconds: request.startSeconds, endSeconds: request.startSeconds + request.audioSeconds, text: `Spoken orchard at ${request.startSeconds}` } } : {}) };
    },
  };
  f.runtime.artifactStore = { writeToolResultArtifact: async (request) => {
    artifacts.push(request); return { id: "report", uri: "orvlet-artifact://s/video.md", bytes: request.content.length, contentType: "text/markdown", createdAt: new Date() };
  }, readToolResultArtifact: async () => { throw Error("unused"); } };
  const options = { model: { providerId: "chosen", modelId: "m", options: { reasoningLevel: "none" } }, events: [], traceContext: f.runtime.rootTraceContext,
    messages: [{ role: "user", content: [{ type: "text", text: "Watch all of this video." }, { type: "video", mediaType: "video/mp4", dataUrl: "", source: { id: "v", kind: "local_file", path: "/tmp/movie.mp4", placeholder: "movie.mp4" } }] }],
  } as unknown as RunModelTextRequestOptions;
  const run = () => describeVideosForModel(f.runtime, options, options.messages);
  return { ...f, options, run, sections, artifacts };
}

test("long timeline and partial tail are covered exactly once without the short-video API limit", () => {
  const ranges = videoSectionRanges(7200.25);
  assert.equal(ranges.length, 721);
  assert.equal(ranges.reduce((n, r) => n + r.duration, 0), 7200.25);
  assert.equal(ranges.reduce((n, r) => n + r.audio, 0), 7200.25);
  assert.deepEqual(ranges.at(-1), { start: 7200, duration: 0.25, audio: 0.25 });
  for (const bad of [NaN, Infinity, 0, -1, 43_201]) assert.throws(() => videoSectionRanges(bad));
});

test("full transcript and sequential visuals reach a text-only model, with one saved report and compact progress", async () => {
  const f = setup(); const original = structuredClone(f.options.messages);
  const result = await f.run();
  assert.equal(f.sections.length, 8); assert.equal(f.sections.at(-1)?.durationSeconds, 5.25);
  assert.match(f.artifacts[0]!.content, /Spoken orchard at 0/); assert.match(f.artifacts[0]!.content, /Spoken orchard at 60/);
  assert.match(f.artifacts[0]!.content, /00:01:10–00:01:15/);
  assert.match(JSON.stringify(result), /Last analyzed section \(end of the source video\)/);
  assert.match(JSON.stringify(result), /orvlet-artifact:\/\/s\/video.md/);
  assert.match(JSON.stringify(result), /Status: complete/);
  assert.deepEqual(f.options.messages, original);
  assert.equal(new Set(f.events.map((e) => (e.payload as { analysisId: string }).analysisId)).size, 1);
  assert.equal((f.events.at(-1)!.payload as { status: string }).status, "complete");
  assert.ok(f.requests.every((r) => r.tools.length === 0));
  assert.ok(f.events.every((e) => e.type === "video_analysis_progress"), "auxiliary generations do not create extra chat turns");
});

test("successful reports are reused only for the same revision, helper configuration and branch", async () => {
  const f = setup(10); await f.run(); await f.run(); assert.equal(f.sections.length, 1);
  f.runtime.videoProcessorPort!.inspect = async () => ({ revision: "changed", durationSeconds: 10, hasAudio: true });
  await f.run(); assert.equal(f.sections.length, 2);
  f.runtime.branchGeneration++; await f.run(); assert.equal(f.sections.length, 3);
});

test("a silent video is complete without invented speech", async () => {
  const f = setup(10); f.runtime.videoProcessorPort!.inspect = async () => ({ revision: "silent", durationSeconds: 10, hasAudio: false });
  await f.run(); assert.equal(f.sections[0]!.audioSeconds, 0);
  assert.match(f.artifacts[0]!.content, /no audio track/);
  assert.doesNotMatch(f.artifacts[0]!.content, /Spoken orchard/);
  assert.equal((f.events.at(-1)!.payload as { status: string }).status, "complete");
});

test("missing local vision never substitutes a remote model or claims visual comprehension", async () => {
  const f = setup(10); f.runtime.modelCatalogPort = { listModels: () => [{ providerId: "cloud", modelId: "vision", current: false, reasoningLevels: ["none"] }] };
  await f.run(); assert.ok(f.requests.every((r) => !r.messages.some((m) => Array.isArray(m.content))));
  assert.match(f.artifacts[0]!.content, /Visuals unavailable/);
  assert.equal((f.events.at(-1)!.payload as { status: string }).status, "partial");
});

test("speech failure is separate from successful visual understanding and can be retried", async () => {
  const f = setup(10); const read = f.runtime.videoProcessorPort!.readSection;
  f.runtime.videoProcessorPort!.readSection = async (r) => ({ ...await read(r), transcript: { startSeconds: 0, endSeconds: 10, text: "", error: "Speech model not installed" } });
  await f.run(); assert.match(f.artifacts[0]!.content, /Speech model not installed/);
  assert.equal((f.events.at(-1)!.payload as { status: string }).status, "partial");
  f.runtime.videoProcessorPort!.readSection = read; await f.run();
  assert.equal((f.events.at(-1)!.payload as { status: string }).status, "complete");
});

test("partial reports do not repeat inference during tool steps and can retry on the next user turn", async () => {
  const f = setup(10);
  f.options.traceContext.turnId = "first" as never;
  const read = f.runtime.videoProcessorPort!.readSection;
  f.runtime.videoProcessorPort!.readSection = async (r) => ({ ...await read(r), transcript: { startSeconds: 0, endSeconds: 10, text: "", error: "Speech unavailable" } });
  await f.run(); await f.run();
  assert.equal(f.sections.length, 1);
  f.options.traceContext.turnId = "second" as never;
  f.runtime.videoProcessorPort!.readSection = read;
  await f.run();
  assert.equal(f.sections.length, 2);
  assert.equal((f.events.at(-1)!.payload as { status: string }).status, "complete");
});

test("changed or corrupt source stops sequential work and saves honest partial coverage", async () => {
  const f = setup(40); const read = f.runtime.videoProcessorPort!.readSection;
  f.runtime.videoProcessorPort!.readSection = async (r) => { if (r.startSeconds >= 10) throw Error("The video changed during analysis."); return read(r); };
  await f.run(); assert.equal(f.sections.length, 1);
  assert.match(f.artifacts[0]!.content, /Analysis stopped: The video changed/);
  assert.match(f.artifacts[0]!.content, /source end not reached/);
  assert.equal((f.events.at(-1)!.payload as { processedSeconds: number }).processedSeconds, 10);
});

test("cancellation and branch changes prevent reports and stale progress", async () => {
  for (const changeBranch of [false, true]) {
    const f = setup(40); const abort = new AbortController(); f.options.abortSignal = abort.signal;
    const read = f.runtime.videoProcessorPort!.readSection;
    f.runtime.videoProcessorPort!.readSection = async (r) => { const result = await read(r); if (changeBranch) f.runtime.branchGeneration++; else abort.abort(); return result; };
    await assert.rejects(f.run()); assert.equal(f.artifacts.length, 0); assert.equal(f.requests.length, 0);
    assert.equal(f.events.length, 1);
  }
});

test("long videos save every transcript and visual section while summary requests stay bounded", async () => {
  const f = setup(1200.5); await f.run();
  assert.equal(f.sections.length, 121);
  assert.match(f.artifacts[0]!.content, /00:20:00–00:20:00/);
  assert.match(f.artifacts[0]!.content, /Spoken orchard at 1200/);
  assert.ok(f.requests.filter((r) => !r.messages.some((m) => Array.isArray(m.content))).every((r) => JSON.stringify(r.messages).length < 10_000));
});
