import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptsCandidate, applyTaskPreset, buildTaskCandidates, chooseTaskPreset, classifyTask, DEFAULT_VISION_PERCEPTION_PRESET, hasVisionPerceptionCue, knobEffectsForChangedKnobs, mergeWinners, noiseBand, planTuning, requestTaskKnobsSchema, taskPresetSchema, type BaselineResult, type CandidateResult, type ModelFacts } from "../src/task-tuning.js";

const facts: ModelFacts = { cardDefaults: { temperature: 0.7, topP: 0.8, topK: 20 }, contextWindow: 16_384, supportsThinking: true, kvPrecisionSupported: true, hasDraftOrMtp: false };
const baseline: BaselineResult = { passRates: [0.5, 0.52], tokensPerSecond: 40, peakMemoryBytes: 1000 };
const cand = (id: string, changes: CandidateResult["changes"], pass: number, tps = 40, mem = 1000): CandidateResult => ({ id, changes, passRates: [pass], tokensPerSecond: tps, peakMemoryBytes: mem });

test("candidates skip the card value, respect the window, and depend on model facts", () => {
  const coding = buildTaskCandidates("coding", facts);
  assert.ok(!coding.some((c) => c.id === "topP=0.8"), "card default is the baseline");
  assert.ok(coding.some((c) => c.id === "temperature=0.2"));
  assert.ok(!buildTaskCandidates("chat", { ...facts, contextWindow: 8192 }).some((c) => c.id === "maxTokens=16000"), "never above the window");
  assert.ok(!coding.some((c) => c.id.startsWith("draftDepth")), "no draft without a head");
  assert.ok(coding.some((c) => c.id === "thinking=false") && coding.some((c) => c.id === "kvPrecision=int8"));
  const noThink = buildTaskCandidates("chat", { ...facts, supportsThinking: false, kvPrecisionSupported: false, hasDraftOrMtp: true });
  assert.ok(!noThink.some((c) => c.id.startsWith("thinking")) && !noThink.some((c) => c.id.startsWith("kvPrecision")) && noThink.some((c) => c.id === "draftDepth=2"));
  const longDocs = buildTaskCandidates("longDocuments", { ...facts, contextWindow: 131_072 });
  assert.ok(longDocs.some((c) => c.id === "contextLength=131072") && longDocs.some((c) => c.id === "contextLength=8192"));
});

test("acceptance uses the noise band and the memory cap; a speed win never costs quality", () => {
  const noise = noiseBand(baseline.passRates, 12);
  assert.ok(Math.abs(noise - 0.0833) < 0.001, "at least one task of twelve");
  assert.equal(acceptsCandidate(cand("a", {}, 0.45), baseline, noise), true, "inside the noise");
  assert.equal(acceptsCandidate(cand("b", {}, 0.3), baseline, noise), false, "quality loss");
  assert.equal(acceptsCandidate(cand("c", {}, 0.6, 40, 1200), baseline, noise), false, "over 10 % more memory");
  assert.equal(acceptsCandidate({ ...cand("d", {}, 0.9), unsupported: true }, baseline, noise), false);
});

test("merging keeps compatible winners and the final choice is quality, then speed, else defaults", () => {
  const noise = noiseBand(baseline.passRates, 12);
  const results = [cand("temperature=0.2", { temperature: 0.2 }, 0.75), cand("temperature=0", { temperature: 0 }, 0.7), cand("topK=40", { topK: 40 }, 0.65), cand("maxTokens=1024", { maxTokens: 1024 }, 0.5, 60)];
  const merged = mergeWinners(results, baseline, noise);
  assert.deepEqual(merged.knobs, { temperature: 0.2, topK: 40, maxTokens: 1024 });
  assert.equal(chooseTaskPreset(cand("m", merged.knobs, 0.8), baseline, noise).reason, "quality");
  assert.equal(chooseTaskPreset(cand("m", merged.knobs, 0.52, 50), baseline, noise).reason, "speed");
  assert.equal(chooseTaskPreset(cand("m", merged.knobs, 0.48, 55), baseline, noise).reason, "defaults", "speed gain never costs quality");
  assert.equal(chooseTaskPreset(cand("m", merged.knobs, 0.52, 40.5), baseline, noise).reason, "defaults");
  assert.equal(chooseTaskPreset(undefined, baseline, noise).reason, "defaults");
});

test("tasks are classified from what is being sent and presets fill only empty fields", () => {
  const base = { agentMode: false, codeToolsOrFiles: false, toolsOffered: false, promptTokens: 100, attachmentTokens: 0, thinkingOn: false };
  assert.equal(classifyTask({ ...base, attachmentTokens: 30_000 }), "longDocuments");
  assert.equal(classifyTask({ ...base, agentMode: true, codeToolsOrFiles: true }), "coding");
  assert.equal(classifyTask({ ...base, toolsOffered: true }), "tools");
  assert.equal(classifyTask({ ...base, thinkingOn: true }), "reasoning");
  assert.equal(classifyTask(base), "chat");
  const { knobs, sources } = applyTaskPreset({ request: { temperature: 0.1 }, override: { topK: 10 }, preset: { temperature: 0.4, topK: 50, minP: 0.05 }, card: { temperature: 0.7, topP: 0.9 } });
  assert.deepEqual(knobs, { temperature: 0.1, topP: 0.9, topK: 10, minP: 0.05 });
  assert.deepEqual(sources, { temperature: "request", topP: "model card", topK: "override", minP: "task preset" });
});

test("preset schema validates and the plan gives 15 minutes per task", () => {
  const preset = { version: 1, modelKey: "m", task: "coding", knobs: { temperature: 0.2 }, reason: "quality", baselinePassRate: 0.5, presetPassRate: 0.7, baselineTokensPerSecond: 40, presetTokensPerSecond: 41, budgetSeconds: 900, engineVersion: "1", modelSignature: "s", createdAt: 1 };
  assert.ok(taskPresetSchema.safeParse(preset).success);
  assert.ok(!taskPresetSchema.safeParse({ ...preset, knobs: { temperature: 5 } }).success);
  const effects = knobEffectsForChangedKnobs(
    { temperature: 0.2, contextLength: 8192 },
    [{ knobs: { temperature: 0.2 }, passRate: 0.8, tokensPerSecond: 42 }],
    { passRate: 0.9, tokensPerSecond: 40 },
  );
  assert.deepEqual(effects, [
    { knob: "temperature", value: 0.2, passRate: 0.8, tokensPerSecond: 42, measurement: "knob" },
    { knob: "contextLength", value: 8192, passRate: 0.9, tokensPerSecond: 40, measurement: "combined" },
  ]);
  assert.ok(taskPresetSchema.safeParse({ ...preset, knobEffects: effects }).success);
  assert.deepEqual(requestTaskKnobsSchema.parse({ contextLength: 8192, kvPrecision: "int8", promptCacheRetention: "1h", draftDepth: 2, draftWidth: 1, maxImageTokens: 1024 }), {
    contextLength: 8192, kvPrecision: "int8", promptCacheRetention: "1h", draftDepth: 2, draftWidth: 1, maxImageTokens: 1024,
  });
  assert.ok(!requestTaskKnobsSchema.safeParse({ maxImageTokens: 32 }).success);
  assert.ok(!requestTaskKnobsSchema.safeParse({ maxImageTokens: 32_768 }).success);
  assert.deepEqual(planTuning(["coding", "chat"]), [{ task: "coding", budgetSeconds: 900 }, { task: "chat", budgetSeconds: 900 }]);
});

test("vision-perception classifies image/OCR turns cleanly and defaults to thinking false", () => {
  const base = { agentMode: false, codeToolsOrFiles: false, toolsOffered: false, promptTokens: 100, attachmentTokens: 0, thinkingOn: false };
  assert.deepEqual(DEFAULT_VISION_PERCEPTION_PRESET, { thinking: false });
  assert.equal(classifyTask({ ...base, hasImages: true }), "vision-perception");
  assert.equal(classifyTask({ ...base, hasImages: true, toolsOffered: true }), "vision-perception");
  assert.equal(classifyTask({ ...base, agentMode: true, codeToolsOrFiles: true, hasImages: true }), "coding");
  assert.equal(classifyTask({ ...base, agentMode: true, codeToolsOrFiles: true, hasImages: true, visionPerceptionCue: true }), "vision-perception");
  assert.equal(classifyTask({ ...base, visionPerceptionCue: true }), "vision-perception");
  assert.equal(hasVisionPerceptionCue("Extract all text from this receipt", true), true);
  assert.equal(hasVisionPerceptionCue("OCR this invoice", false), true);
  assert.equal(hasVisionPerceptionCue("Extract a helper function in parser.ts", false), false);
  const visionPreset = {
    version: 1, modelKey: "vlm", task: "vision-perception", knobs: { thinking: false, maxImageTokens: 1024 },
    reason: "speed", baselinePassRate: 0.8, presetPassRate: 0.85, baselineTokensPerSecond: 30, presetTokensPerSecond: 55,
    budgetSeconds: 900, engineVersion: "1", modelSignature: "s", createdAt: 1,
  };
  assert.ok(taskPresetSchema.safeParse(visionPreset).success);
});
