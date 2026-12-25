// specs/ui-redesign.md "P1-2". Run: pnpm exec tsx --test packages/shared/test/firstModelRecommendation.rowP12.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { FIRST_MODEL_CATALOG, recommendFirstModel, type FirstModelSpeedMeasurement } from "../src/first-model-recommendation.ts";

const GB = 1024 ** 3;

test("a 16 GB Mac gets a model that uses at most 40 percent of memory", () => {
  const recommendation = recommendFirstModel({ totalMemoryBytes: 16 * GB, freeDiskBytes: 200 * GB });
  assert.equal(recommendation.kind, "local");
  assert.equal(recommendation.entry?.name, "Qwen3 8B");
  assert.match(recommendation.sentence, /Recommended for this Mac: Qwen3 8B, 4\.7 GB/u);
  assert.ok(recommendation.alternatives.length >= 2);
});

test("memory grows the pick; a small Mac gets a small model", () => {
  assert.equal(recommendFirstModel({ totalMemoryBytes: 64 * GB, freeDiskBytes: 500 * GB }).entry?.name, "Qwen3 14B");
  assert.equal(recommendFirstModel({ totalMemoryBytes: 8 * GB, freeDiskBytes: 100 * GB }).entry?.name, "Qwen3 4B");
});

test("a Mac with no room or no known memory is offered a cloud model, never a promise", () => {
  assert.equal(recommendFirstModel({ totalMemoryBytes: 1 * GB, freeDiskBytes: 100 * GB }).kind, "cloud");
  const unknown = recommendFirstModel({});
  assert.equal(unknown.kind, "cloud");
  assert.match(unknown.sentence, /could not read/u);
});

test("a measured build on this exact Mac is preferred and shown; another Mac or build gets no number", () => {
  const measurement: FirstModelSpeedMeasurement = { repositoryId: "mlx-community/Qwen3-8B-4bit", quantization: "4-bit", tokensPerSecond: 47.2, machine: "Apple M5 Max", memoryBytes: 128 * GB, measuredAt: "2026-11-02", limits: "64 tokens" };
  const measured = recommendFirstModel({ totalMemoryBytes: 128 * GB, freeDiskBytes: 500 * GB, machineName: "Apple M5 Max" }, [measurement]);
  assert.equal(measured.entry?.name, "Qwen3 8B");
  assert.match(measured.speedSentence, /Measured at 47\.2 tok\/s on Apple M5 Max/u);
  assert.equal(measured.alternatives[0]?.name, "Qwen3 14B");
  const otherMac = recommendFirstModel({ totalMemoryBytes: 128 * GB, freeDiskBytes: 500 * GB, machineName: "Apple M3 Max" }, [measurement]);
  assert.equal(otherMac.entry?.name, "Qwen3 14B");
  assert.match(otherMac.speedSentence, /not measured/u);
  const otherBuild = recommendFirstModel({ totalMemoryBytes: 16 * GB, freeDiskBytes: 500 * GB, machineName: "Apple M5 Max" }, [measurement]);
  assert.match(otherBuild.speedSentence, /not measured/u);
});

test("a nearly full disk skips builds that do not fit with headroom; the speed is never invented", () => {
  const tight = recommendFirstModel({ totalMemoryBytes: 64 * GB, freeDiskBytes: 4 * GB });
  assert.equal(tight.kind, "cloud");
  assert.match(tight.sentence, /free disk space/u);
  assert.match(tight.speedSentence, /not measured/u);
  assert.ok(FIRST_MODEL_CATALOG.every((entry, index, all) => index === 0 || entry.totalBytes > all[index - 1]!.totalBytes));
});
