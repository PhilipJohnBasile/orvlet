// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Tests for GLIE 4-vector spherical visual late-interaction RAG reranker (AX-12a, arXiv:2609.11808).
// Run with: pnpm exec tsx --test packages/services/test/glieVisualReranker.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  compressPagePatchesToSphericalCentroids,
  computeMaxSimScore,
  GLIE_MAX_COMPACT_PARAMS,
  GliePatchDecoder,
  l2Norm,
  l2Normalize,
  rerankPagesWithGlieMaxSim,
  type VectorInput,
} from "../src/knowledge/glieVisualReranker.js";

function makeBasisVector(dim: number, index: number, amplitude = 1): Float32Array {
  const vec = new Float32Array(dim);
  vec[index % dim] = amplitude;
  return vec;
}

/** Baseline unnormalized k-means centroid pooling (no input patch L2 norm, no centroid L2 norm). */
function baselineUnnormalizedCentroids(patches: readonly VectorInput[], k: number): Float32Array[] {
  const dim = patches[0]!.length;
  const centroids = Array.from({ length: k }, (_, i) => Float32Array.from(patches[Math.floor((i * patches.length) / k)]!));
  const assignments = new Int32Array(patches.length);
  for (let iter = 0; iter < 12; iter += 1) {
    for (let i = 0; i < patches.length; i += 1) {
      let bestC = 0;
      let bestDist = Infinity;
      for (let c = 0; c < k; c += 1) {
        let dist = 0;
        for (let d = 0; d < dim; d += 1) {
          const diff = patches[i]![d]! - centroids[c]![d]!;
          dist += diff * diff;
        }
        if (dist < bestDist) { bestDist = dist; bestC = c; }
      }
      assignments[i] = bestC;
    }
    const sums = Array.from({ length: k }, () => new Float32Array(dim));
    const counts = new Int32Array(k);
    for (let i = 0; i < patches.length; i += 1) {
      const c = assignments[i]!;
      counts[c]! += 1;
      for (let d = 0; d < dim; d += 1) sums[c]![d]! += patches[i]![d]!;
    }
    for (let c = 0; c < k; c += 1) {
      if (counts[c]! > 0) {
        for (let d = 0; d < dim; d += 1) centroids[c]![d] = sums[c]![d]! / counts[c]!;
      }
    }
  }
  return centroids;
}

test("AX-12a GLIE spherical normalization cuts storage >=100x and strictly improves cosine/MaxSim fidelity over unnormalized centroids", () => {
  const dim = 128;
  // Build a 1,000-patch page with high-norm visual register/sink patches + smaller-norm table/chart patches.
  const patches: Float32Array[] = [];
  for (let i = 0; i < 1_000; i += 1) {
    const v = new Float32Array(dim);
    if (i < 550) {
      // Background sink patches with huge norm (~10.0) in dims 0..1.
      v[0] = 9.0 + (i % 7) * 0.1;
      v[1] = 4.0 + (i % 5) * 0.1;
    } else if (i < 750) {
      // Dense text body patches (unit norm) in dims 10..11.
      v[10] = 0.8;
      v[11] = 0.6;
    } else if (i < 900) {
      // Visual table cell cluster (unit norm) in dims 20..21.
      v[20] = 0.9;
      v[21] = 0.43589;
    } else {
      // Chart axis/legend cluster (moderate norm, slight variance) in dims 30..33.
      v[30] = 0.7;
      v[31] = 0.5;
      v[32] = ((i % 9) - 4) * 0.15;
    }
    patches.push(v);
  }

  const compressed = compressPagePatchesToSphericalCentroids(patches, 4);
  assert.equal(compressed.originalPatchCount, 1_000);
  assert.equal(compressed.centroidCount, 4);
  assert.ok(compressed.compressionRatio >= 100, `Expected >=100x compression, got ${compressed.compressionRatio}`);
  for (const centroid of compressed.centroids) {
    assert.ok(Math.abs(l2Norm(centroid) - 1) < 1e-5, "Every converged centroid must live on the unit sphere");
  }

  // Query asking for the visual table + chart region.
  const unitPatches = patches.map(l2Normalize);
  const query = [l2Normalize(makeBasisVector(dim, 20)), l2Normalize(makeBasisVector(dim, 30))];
  const exactFullMaxSim = computeMaxSimScore(query, unitPatches);
  const sphericalMaxSim = computeMaxSimScore(query, compressed.centroids);

  // Unnormalized Euclidean centroids suffer from norm distortion & sub-unit centroid norm shrinkage.
  const unnormalized = baselineUnnormalizedCentroids(patches, 4);
  const unnormalizedMaxSim = computeMaxSimScore(query, unnormalized);

  const sphericalFidelityError = Math.abs(exactFullMaxSim - sphericalMaxSim);
  const unnormalizedFidelityError = Math.abs(exactFullMaxSim - unnormalizedMaxSim);
  assert.ok(
    sphericalMaxSim > unnormalizedMaxSim && sphericalFidelityError < unnormalizedFidelityError,
    `Spherical normalization (${sphericalMaxSim.toFixed(4)}, err=${sphericalFidelityError.toFixed(4)}) must strictly beat unnormalized (${unnormalizedMaxSim.toFixed(4)}, err=${unnormalizedFidelityError.toFixed(4)}) against full MaxSim (${exactFullMaxSim.toFixed(4)})`,
  );
});

test("AX-12a compact <=415K-param GLIE MLP decoder expands 20 pages in <5 ms on CPU", () => {
  const dim = 128;
  const decoder = GliePatchDecoder.createDefault({ embeddingDim: dim, numCentroids: 4, outputPatchesPerPage: 16 });
  assert.ok(decoder.parameterCount <= GLIE_MAX_COMPACT_PARAMS, `Expected <= 415K params, got ${decoder.parameterCount}`);

  const pages = Array.from({ length: 20 }, (_, pageIdx) =>
    Array.from({ length: 4 }, (__, c) => l2Normalize(makeBasisVector(dim, (pageIdx * 5 + c) % dim))),
  );

  // Warmup V8 TurboFan JIT so steady-state CPU decode latency is measured accurately.
  for (let w = 0; w < 4; w += 1) decoder.decodeCandidatePages(pages);

  const { decodedPages, decodeMs } = decoder.decodeCandidatePages(pages);
  assert.equal(decodedPages.length, 20);
  for (const pagePatches of decodedPages) {
    assert.equal(pagePatches.length, 16);
    for (const patch of pagePatches) {
      assert.ok(Math.abs(l2Norm(patch) - 1) < 1e-5, "Expanded patch vectors must be unit-normalized");
    }
  }
  assert.ok(decodeMs < 5.0, `Expected top-20 GLIE MLP decode in <5 ms, took ${decodeMs.toFixed(3)} ms`);
});

test("AX-12a rerankPagesWithGlieMaxSim ranks visual table/chart pages above distractors and preserves pageNumber/slideNumber anchors", () => {
  const dim = 128;
  const tableDir = l2Normalize(makeBasisVector(dim, 40));
  const chartDir = l2Normalize(makeBasisVector(dim, 41));
  const proseDir = l2Normalize(makeBasisVector(dim, 70));

  const makePagePatches = (dirs: Float32Array[]) =>
    Array.from({ length: 120 }, (_, idx) => {
      const base = dirs[idx % dirs.length]!;
      const perturbed = new Float32Array(dim);
      perturbed.set(base);
      perturbed[(idx * 7 + 3) % dim]! += 0.04;
      return perturbed;
    });

  const pdfTablePage = compressPagePatchesToSphericalCentroids(makePagePatches([tableDir, chartDir, proseDir, tableDir]), 4);
  const slideChartPage = compressPagePatchesToSphericalCentroids(makePagePatches([chartDir, proseDir, chartDir, proseDir]), 4);
  const textDistractorPage = compressPagePatchesToSphericalCentroids(makePagePatches([proseDir]), 4);

  const reranked = rerankPagesWithGlieMaxSim({
    queryTokenVectors: [tableDir, chartDir],
    topM: 20,
    candidates: [
      {
        path: "/docs/annual-report.pdf",
        pageNumber: 3,
        chunkOrdinal: 1,
        firstStageScore: 0.99, // High BM25 distractor
        anchor: {
          pageNumber: 3,
          startLine: 1,
          endLine: 12,
          charStart: 0,
          charEnd: 320,
          byteStart: 0,
          byteEnd: 320,
          contentSha256: "a".repeat(64),
        },
        centroids: textDistractorPage.centroids,
      },
      {
        path: "/docs/annual-report.pdf",
        pageNumber: 14,
        chunkOrdinal: 2,
        firstStageScore: 0.42, // Lower BM25, true visual table + chart page!
        anchor: {
          pageNumber: 14,
          startLine: 15,
          endLine: 40,
          charStart: 321,
          charEnd: 940,
          byteStart: 321,
          byteEnd: 940,
          contentSha256: "b".repeat(64),
        },
        centroids: pdfTablePage.centroids,
      },
      {
        path: "/decks/q4-metrics.pptx",
        slideNumber: 7,
        chunkOrdinal: 1,
        firstStageScore: 0.55,
        anchor: {
          slideNumber: 7,
          startLine: 1,
          endLine: 8,
          charStart: 0,
          charEnd: 210,
          byteStart: 0,
          byteEnd: 210,
          contentSha256: "c".repeat(64),
        },
        centroids: slideChartPage.centroids,
      },
    ],
  });

  assert.equal(reranked.results.length, 3);
  assert.equal(reranked.results[0]!.path, "/docs/annual-report.pdf");
  assert.equal(reranked.results[0]!.pageNumber, 14);
  assert.equal(reranked.results[0]!.anchor?.pageNumber, 14);
  assert.equal(reranked.results[0]!.anchor?.contentSha256, "b".repeat(64));
  assert.equal(reranked.results[1]!.path, "/decks/q4-metrics.pptx");
  assert.equal(reranked.results[1]!.slideNumber, 7);
  assert.equal(reranked.results[1]!.anchor?.slideNumber, 7);
  assert.equal(reranked.results[2]!.pageNumber, 3);
  assert.ok(reranked.results[0]!.maxSimScore > reranked.results[1]!.maxSimScore);
  assert.ok(reranked.results[1]!.maxSimScore > reranked.results[2]!.maxSimScore);
  assert.ok(reranked.telemetry.decodeMs < 5.0);
});
