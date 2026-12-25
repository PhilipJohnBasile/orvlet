// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/largeModelFitRow2301.test.ts
// Ledger row 2301: the before-download verdict for a large model — fully in memory, only with SSD
// expert paging (with a measured speed when one exists), or not at all — from total size, resident
// size, routed-expert size, this Mac's memory and free disk
// (specs/large-models-model-library-rows-2300-2301.md).
import assert from "node:assert/strict";
import test from "node:test";
import {
  estimateLargeModelFit,
  MUSE_SPARK_OPEN_3BIT_BYTES,
  ORVLET_ENGINE_OVERHEAD_BYTES,
  RECOGNISED_LARGE_MODELS,
  recognisedLargeModelFit,
  recognisedLargeModel,
  type RecognisedLargeModel,
} from "@orvlet/shared";

const GIB = 1024 ** 3;
const MEMORY = 128 * GIB;
const FREE_DISK = 116 * GIB;

test("a build whose resident size fits is fully in memory and says how much is left", () => {
  const estimate = estimateLargeModelFit({
    totalBytes: 20 * GIB,
    residentBytes: 24 * GIB,
    totalMemoryBytes: MEMORY,
    freeDiskBytes: 500 * GIB,
  });
  assert.equal(estimate.verdict, "in-memory");
  assert.equal(estimate.share, 24 / 128);
  assert.match(estimate.explanation, /Fits fully in memory: about 24 GB while loaded, 19% of this Mac's 128 GB/u);
  assert.match(estimate.explanation, /The download needs about 30 GB on disk/u);
});

test("a build above this Mac's memory with no paging route cannot run, and names both reasons", () => {
  const estimate = estimateLargeModelFit({
    totalBytes: 300 * GIB,
    residentBytes: 303 * GIB,
    totalMemoryBytes: MEMORY,
    freeDiskBytes: 500 * GIB,
  });
  assert.equal(estimate.verdict, "cannot-run");
  assert.match(estimate.reasons.join(" "), /All weights resident need about 303 GB, more than this Mac's 128 GB/u);
});

test("a build that fits memory but not the free disk cannot run, before any download", () => {
  const estimate = estimateLargeModelFit({
    totalBytes: 110 * GIB,
    residentBytes: 115 * GIB,
    totalMemoryBytes: MEMORY,
    freeDiskBytes: 100 * GIB,
  });
  assert.equal(estimate.verdict, "cannot-run");
  assert.equal(estimate.diskNeedBytes, 120 * GIB);
  assert.match(estimate.explanation, /fits in memory, but the download cannot fit this Mac's free disk/u);
  assert.match(estimate.reasons.join(" "), /needs about 120 GB on disk.*100 GB is free/u);
});

test("a JANGH pack with a reported paged resident size and a measured rate runs only with SSD paging", () => {
  const estimate = estimateLargeModelFit({
    totalBytes: 200 * GIB,
    residentBytes: 200 * GIB,
    routedExpertBytes: 90 * GIB,
    pagedResidentBytes: 30 * GIB,
    expertPaging: "jangh",
    totalMemoryBytes: MEMORY,
    freeDiskBytes: 500 * GIB,
    measuredPaging: { tokensPerSecond: 0.23, machine: "this Mac, 128 GB", note: "48 tokens in 213 s at a 40 GiB budget" },
  });
  assert.equal(estimate.verdict, "ssd-paging");
  assert.equal(estimate.pagedResidentBytes, 30 * GIB);
  assert.match(estimate.explanation, /Runs only with SSD expert paging: about 30 GB stays in memory/u);
  assert.match(estimate.explanation, /90 GB of routed experts page from the SSD/u);
  assert.match(estimate.speed ?? "", /About 0\.23 tokens\/s measured with SSD paging on this Mac, 128 GB/u);
});

test("paging is never promised from sizes alone: a missing paged resident size or a paging load above memory refuses", () => {
  const missing = estimateLargeModelFit({
    totalBytes: 200 * GIB,
    residentBytes: 200 * GIB,
    routedExpertBytes: 90 * GIB,
    expertPaging: "jangh",
    totalMemoryBytes: MEMORY,
    freeDiskBytes: 500 * GIB,
  });
  assert.equal(missing.verdict, "cannot-run");
  assert.match(missing.reasons.join(" "), /paged resident size is not reported/u);

  const tooBig = estimateLargeModelFit({
    totalBytes: 200 * GIB,
    residentBytes: 200 * GIB,
    routedExpertBytes: 90 * GIB,
    pagedResidentBytes: 140 * GIB,
    expertPaging: "jangh",
    totalMemoryBytes: MEMORY,
    freeDiskBytes: 500 * GIB,
  });
  assert.equal(tooBig.verdict, "cannot-run");
  assert.match(tooBig.reasons.join(" "), /Even with SSD expert paging, about 140 GB stays in memory/u);

  const noDisk = estimateLargeModelFit({
    totalBytes: 200 * GIB,
    residentBytes: 200 * GIB,
    routedExpertBytes: 90 * GIB,
    pagedResidentBytes: 30 * GIB,
    expertPaging: "jangh",
    totalMemoryBytes: MEMORY,
    freeDiskBytes: 100 * GIB,
  });
  assert.equal(noDisk.verdict, "cannot-run");
  assert.match(noDisk.explanation, /only with SSD expert paging, but the download cannot fit/u);

  const unknownDisk = estimateLargeModelFit({
    totalBytes: 200 * GIB,
    residentBytes: 200 * GIB,
    routedExpertBytes: 90 * GIB,
    pagedResidentBytes: 30 * GIB,
    expertPaging: "jangh",
    totalMemoryBytes: MEMORY,
  });
  assert.equal(unknownDisk.verdict, "unknown");
  assert.match(unknownDisk.explanation, /free disk could not be read/u);
});

test("missing size or memory is unknown, never a fit and never a refusal", () => {
  assert.equal(estimateLargeModelFit({ totalMemoryBytes: MEMORY }).verdict, "unknown");
  const noMemory = estimateLargeModelFit({ totalBytes: 20 * GIB });
  assert.equal(noMemory.verdict, "unknown");
  assert.match(noMemory.explanation, /memory could not be read/u);
});

test("a search result above memory is unknown about paging unless the free disk rules it out", () => {
  const possible = estimateLargeModelFit({
    totalBytes: 200 * GIB,
    residentBytes: 200 * GIB,
    totalMemoryBytes: MEMORY,
    freeDiskBytes: 500 * GIB,
    pagingRouteUnknown: true,
  });
  assert.equal(possible.verdict, "unknown");
  assert.match(possible.explanation, /paging route is not established before download/u);

  const noDisk = estimateLargeModelFit({
    totalBytes: 200 * GIB,
    residentBytes: 200 * GIB,
    totalMemoryBytes: MEMORY,
    freeDiskBytes: 100 * GIB,
    pagingRouteUnknown: true,
  });
  assert.equal(noDisk.verdict, "cannot-run");
  assert.match(noDisk.explanation, /download cannot fit the free disk/u);
});

test("Muse Spark Open on this Mac: 344 GB of 3-bit weights cannot run, and the disk is too small too", () => {
  const entry = recognisedLargeModel("muse-spark-open")!;
  const estimate = recognisedLargeModelFit(entry, { totalMemoryBytes: MEMORY, freeDiskBytes: FREE_DISK });
  assert.equal(estimate.verdict, "cannot-run");
  assert.equal(estimate.totalBytes, MUSE_SPARK_OPEN_3BIT_BYTES);
  assert.match(estimate.explanation, /344 GB|347 GB/u);
  assert.match(estimate.explanation, /271% of this Mac's 128 GB/u);
  assert.match(estimate.reasons.join(" "), /needs about 354 GB on disk.*116 GB is free/u);
  assert.equal(estimate.reported, true);
});

test("the documented Naive-N0.5 JANGH pack pages on a Mac too small to hold it, with its measured rate", () => {
  // docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1269: weightsBytes
  // 102,961,518,696, reservedWeightBytes 30,738,749,544, streamableExpertBytes 96,297,025,536;
  // 48 tokens in 213,018 ms in the streaming qualification at a 40 GiB budget on this Mac.
  const pack: RecognisedLargeModel = {
    id: "naive-n05-jangh2",
    repository: "OsaurusAI/Naive-N0.5-Flash-JANGH2",
    name: "Naive-N0.5-Flash JANGH2",
    vendor: "OsaurusAI",
    totalParameters: 10_000_000_000,
    activeParameters: 1_000_000_000,
    format: "MLX",
    quantization: "JANGH2",
    totalBytes: 102_961_518_696,
    routedExpertBytes: 96_297_025_536,
    pagedResidentBytes: 30_738_749_544,
    expertPaging: "jangh",
    license: { id: "unknown", category: "unknown", requiresAcceptance: false, summary: "Not stated in the receipt." },
    sizeReported: false,
    sizeSource: "Measured on this Mac by the row 1269 qualification.",
    measuredPagingSpeed: {
      tokensPerSecond: 0.23,
      machine: "this Mac, 128 GB",
      note: "48 tokens in 213 s at a 40 GiB budget",
    },
    summary: "A JANGH2 mixture-of-experts pack used by the engine's expert-streaming qualification.",
  };
  // A 64 GB Mac cannot hold the 96 GB pack; with 500 GB free it can page it.
  const estimate = recognisedLargeModelFit(pack, { totalMemoryBytes: 64 * GIB, freeDiskBytes: 500 * GIB });
  assert.equal(estimate.verdict, "ssd-paging");
  assert.match(estimate.explanation, /only with SSD expert paging/u);
  assert.match(estimate.explanation, /64 GB/u);
  assert.match(estimate.speed ?? "", /0\.23 tokens\/s/u);
  // On this 128 GB Mac the same pack fits fully in memory.
  const here = recognisedLargeModelFit(pack, { totalMemoryBytes: MEMORY, freeDiskBytes: FREE_DISK });
  assert.equal(here.verdict, "in-memory");
  assert.equal(RECOGNISED_LARGE_MODELS.length, 1, "the shipped catalogue still lists only Muse Spark Open");
});

test("the shipped catalogue's resident figure adds the engine overhead and does not invent a KV cache", () => {
  const entry = RECOGNISED_LARGE_MODELS[0]!;
  const estimate = recognisedLargeModelFit(entry, { totalMemoryBytes: MEMORY, freeDiskBytes: FREE_DISK });
  assert.equal(estimate.residentBytes, entry.totalBytes + ORVLET_ENGINE_OVERHEAD_BYTES);
  assert.match(estimate.explanation, /KV cache is not included/u);
});
