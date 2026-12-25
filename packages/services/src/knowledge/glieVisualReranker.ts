// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// GLIE (arXiv:2609.11808) 4-vector spherical visual late-interaction RAG reranker:
// unit-sphere normalized k-means centroid pooling, compact <=415K-param on-demand MLP
// patch decoder, and exact MaxSim rescoring preserving pageNumber/slideNumber anchors.
// Pure TypeScript with zero I/O (specs/hybrid-document-rag.md, AX-12a).
import type { ChunkAnchorMetadata } from "@orvlet/shared/knowledge-rag-mcp";

export const GLIE_DEFAULT_CENTROID_COUNT = 4;
export const GLIE_MAX_COMPACT_PARAMS = 415_000;

export type VectorInput = Float32Array | readonly number[];
export interface SphericalCentroidCompressionOptions { readonly maxIterations?: number }
export interface SphericalCentroidCompressionResult {
  readonly centroids: readonly Float32Array[];
  readonly assignments: Uint16Array;
  readonly dimension: number;
  readonly originalPatchCount: number;
  readonly centroidCount: number;
  readonly compressionRatio: number;
  readonly rawFloat32Bytes: number;
  readonly compressedFloat32Bytes: number;
}
export interface GliePatchDecoderConfig {
  readonly embeddingDim: number;
  readonly numCentroids: number;
  readonly hiddenDim: number;
  readonly outputPatchesPerPage: number;
  readonly residualScale: number;
  readonly w1: Float32Array;
  readonly b1: Float32Array;
  readonly w2: Float32Array;
  readonly b2: Float32Array;
}
export interface GliePageCandidate {
  readonly path: string;
  readonly pageNumber?: number;
  readonly slideNumber?: number;
  readonly chunkOrdinal?: number;
  readonly anchor?: ChunkAnchorMetadata;
  readonly collectionId?: string;
  readonly heading?: string;
  readonly firstStageScore?: number;
  readonly centroids: readonly VectorInput[];
}
export interface GlieRerankedPage extends GliePageCandidate {
  readonly maxSimScore: number;
  readonly normalizedMaxSimScore: number;
  readonly score: number;
  readonly expandedPatchCount: number;
  readonly wasExpanded: boolean;
}
export interface GlieRerankResult {
  readonly results: readonly GlieRerankedPage[];
  readonly telemetry: {
    readonly candidateCount: number;
    readonly expandedCount: number;
    readonly decodeMs: number;
    readonly totalMs: number;
    readonly perPageDecodeMs: number;
    readonly parameterCount: number;
  };
}

export function l2Norm(vector: ArrayLike<number>): number {
  let sumSq = 0;
  for (let i = 0; i < vector.length; i += 1) sumSq += (vector[i] ?? 0) ** 2;
  return Math.sqrt(sumSq);
}

/** Returns a fresh L2-normalized Float32Array on the unit hypersphere (zero vector if norm == 0). */
export function l2Normalize(vector: VectorInput): Float32Array {
  const out = new Float32Array(vector.length);
  let sumSq = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const v = vector[i] ?? 0;
    if (!Number.isFinite(v)) throw new Error("Embedding vector contains non-finite values.");
    out[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 0) {
    const inv = 1 / norm;
    for (let i = 0; i < out.length; i += 1) out[i]! *= inv;
  }
  return out;
}

function dotArrays(left: ArrayLike<number>, right: ArrayLike<number>): number {
  let acc = 0;
  for (let i = 0; i < left.length; i += 1) acc += (left[i] ?? 0) * (right[i] ?? 0);
  return acc;
}

function seededUnitScalar(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) / 4_294_967_296) * 2 - 1;
  };
}

/**
 * Compresses page visual patch embeddings into `k` unit-sphere normalized centroids via
 * deterministic spherical k-means (normalizing every input patch AND every converged centroid).
 */
export function compressPagePatchesToSphericalCentroids(
  patches: readonly VectorInput[],
  k = GLIE_DEFAULT_CENTROID_COUNT,
  options: SphericalCentroidCompressionOptions = {},
): SphericalCentroidCompressionResult {
  if (patches.length === 0) throw new Error("Cannot compress an empty patch array.");
  if (!Number.isInteger(k) || k < 1) throw new Error("Centroid count k must be a positive integer.");
  const dimension = patches[0]!.length;
  if (dimension === 0) throw new Error("Patch embeddings must have positive dimension.");

  const unitPatches = patches.map((patch) => {
    if (patch.length !== dimension) throw new Error("All patch vectors on a page must share the same dimension.");
    return l2Normalize(patch);
  });
  const assignments = new Uint16Array(unitPatches.length);
  const effectiveK = Math.min(k, unitPatches.length);

  const meanAcc = new Float32Array(dimension);
  for (const patch of unitPatches) for (let d = 0; d < dimension; d += 1) meanAcc[d]! += patch[d]!;
  const meanDir = l2Normalize(meanAcc);
  let seed0 = 0;
  let bestMeanSim = -Infinity;
  for (let i = 0; i < unitPatches.length; i += 1) {
    const sim = dotArrays(unitPatches[i]!, meanDir);
    if (sim > bestMeanSim) { bestMeanSim = sim; seed0 = i; }
  }

  const centroids: Float32Array[] = [new Float32Array(unitPatches[seed0]!)];
  const maxSimSeen = new Float32Array(unitPatches.length);
  for (let i = 0; i < unitPatches.length; i += 1) maxSimSeen[i] = dotArrays(unitPatches[i]!, centroids[0]!);
  for (let c = 1; c < effectiveK; c += 1) {
    let farthestIdx = 0;
    let lowestSim = Infinity;
    for (let i = 0; i < unitPatches.length; i += 1) {
      if (maxSimSeen[i]! < lowestSim) { lowestSim = maxSimSeen[i]!; farthestIdx = i; }
    }
    const chosen = new Float32Array(unitPatches[farthestIdx]!);
    centroids.push(chosen);
    for (let i = 0; i < unitPatches.length; i += 1) {
      const sim = dotArrays(unitPatches[i]!, chosen);
      if (sim > maxSimSeen[i]!) maxSimSeen[i] = sim;
    }
  }

  const maxIterations = Math.max(1, options.maxIterations ?? 15);
  const sums = Array.from({ length: effectiveK }, () => new Float32Array(dimension));
  const counts = new Int32Array(effectiveK);

  for (let iter = 0; iter < maxIterations; iter += 1) {
    let changed = false;
    for (const s of sums) s.fill(0);
    counts.fill(0);
    for (let i = 0; i < unitPatches.length; i += 1) {
      const patch = unitPatches[i]!;
      let bestC = 0;
      let bestSim = -Infinity;
      for (let c = 0; c < effectiveK; c += 1) {
        const sim = dotArrays(patch, centroids[c]!);
        if (sim > bestSim) { bestSim = sim; bestC = c; }
      }
      if (assignments[i] !== bestC) { assignments[i] = bestC; changed = true; }
      counts[bestC]! += 1;
      const sumBuf = sums[bestC]!;
      for (let d = 0; d < dimension; d += 1) sumBuf[d]! += patch[d]!;
    }
    for (let c = 0; c < effectiveK; c += 1) {
      if (counts[c] === 0) {
        let worstIdx = 0;
        let worstSim = Infinity;
        for (let i = 0; i < unitPatches.length; i += 1) {
          const sim = dotArrays(unitPatches[i]!, centroids[assignments[i]!]!);
          if (sim < worstSim) { worstSim = sim; worstIdx = i; }
        }
        centroids[c] = new Float32Array(unitPatches[worstIdx]!);
      } else {
        centroids[c] = l2Normalize(sums[c]!);
      }
    }
    if (!changed && iter > 0) break;
  }

  while (centroids.length < k) centroids.push(new Float32Array(centroids[centroids.length % effectiveK]!));
  const rawFloat32Bytes = unitPatches.length * dimension * 4;
  const compressedFloat32Bytes = centroids.length * dimension * 4;
  return { centroids, assignments, dimension, originalPatchCount: unitPatches.length, centroidCount: centroids.length, compressionRatio: rawFloat32Bytes / compressedFloat32Bytes, rawFloat32Bytes, compressedFloat32Bytes };
}

/** Exact ColPali / ColBERT MaxSim score over unit-normalized query and document token vectors. */
export function computeMaxSimScore(queryVectors: readonly VectorInput[], documentVectors: readonly VectorInput[]): number {
  if (queryVectors.length === 0 || documentVectors.length === 0) return 0;
  let total = 0;
  for (const query of queryVectors) {
    let best = -Infinity;
    for (const doc of documentVectors) {
      const sim = dotArrays(query, doc);
      if (sim > best) best = sim;
    }
    if (Number.isFinite(best)) total += best;
  }
  return total;
}

/** Compact <=415K-param GLIE MLP patch decoder expanding k spherical centroids into N unit patches. */
export class GliePatchDecoder {
  readonly embeddingDim: number;
  readonly numCentroids: number;
  readonly hiddenDim: number;
  readonly outputPatchesPerPage: number;
  readonly residualScale: number;
  readonly parameterCount: number;
  private readonly w1: Float32Array;
  private readonly b1: Float32Array;
  private readonly w2: Float32Array;
  private readonly b2: Float32Array;
  private readonly inputScratch: Float32Array;
  private readonly hiddenScratch: Float32Array;
  private readonly outScratch: Float32Array;

  constructor(config: GliePatchDecoderConfig) {
    const inputDim = config.numCentroids * config.embeddingDim;
    const outputDim = config.outputPatchesPerPage * config.embeddingDim;
    if (config.embeddingDim < 1 || config.numCentroids < 1 || config.hiddenDim < 1 || config.outputPatchesPerPage < 1) throw new Error("GLIE decoder dimensions must all be positive integers.");
    if (config.w1.length !== config.hiddenDim * inputDim || config.b1.length !== config.hiddenDim) throw new Error("GLIE decoder layer-1 weights do not match configured dimensions.");
    if (config.w2.length !== config.hiddenDim * outputDim || config.b2.length !== outputDim) throw new Error("GLIE decoder layer-2 weights do not match configured dimensions.");
    this.embeddingDim = config.embeddingDim;
    this.numCentroids = config.numCentroids;
    this.hiddenDim = config.hiddenDim;
    this.outputPatchesPerPage = config.outputPatchesPerPage;
    this.residualScale = config.residualScale;
    this.parameterCount = config.w1.length + config.b1.length + config.w2.length + config.b2.length;
    this.w1 = config.w1;
    this.b1 = config.b1;
    this.w2 = config.w2;
    this.b2 = config.b2;
    this.inputScratch = new Float32Array(inputDim);
    this.hiddenScratch = new Float32Array(config.hiddenDim);
    this.outScratch = new Float32Array(outputDim);
  }

  static parameterCountFor(embeddingDim: number, numCentroids: number, hiddenDim: number, outputPatchesPerPage: number): number {
    const inDim = numCentroids * embeddingDim;
    const outDim = outputPatchesPerPage * embeddingDim;
    return inDim * hiddenDim + hiddenDim + hiddenDim * outDim + outDim;
  }

  static createDefault(options: { readonly embeddingDim?: number; readonly numCentroids?: number; readonly hiddenDim?: number; readonly outputPatchesPerPage?: number; readonly residualScale?: number; readonly maxCompactParams?: number; readonly seed?: number } = {}): GliePatchDecoder {
    const embeddingDim = options.embeddingDim ?? 128;
    const numCentroids = options.numCentroids ?? GLIE_DEFAULT_CENTROID_COUNT;
    const outputPatchesPerPage = options.outputPatchesPerPage ?? 16;
    const maxParams = options.maxCompactParams ?? GLIE_MAX_COMPACT_PARAMS;
    const inDim = numCentroids * embeddingDim;
    const outDim = outputPatchesPerPage * embeddingDim;
    const maxHidden = Math.max(8, Math.floor((maxParams - outDim) / (inDim + 1 + outDim)));
    const hiddenDim = options.hiddenDim ?? Math.min(160, maxHidden);
    const total = GliePatchDecoder.parameterCountFor(embeddingDim, numCentroids, hiddenDim, outputPatchesPerPage);
    if (total > maxParams) throw new Error(`GLIE decoder parameter count (${total}) exceeds compact budget (${maxParams}).`);
    const rng = seededUnitScalar(options.seed ?? 20260911);
    const w1 = new Float32Array(hiddenDim * inDim);
    const b1 = new Float32Array(hiddenDim);
    const w2 = new Float32Array(hiddenDim * outDim);
    const b2 = new Float32Array(outDim);
    const s1 = 1 / Math.sqrt(inDim);
    const s2 = 1 / Math.sqrt(hiddenDim);
    for (let i = 0; i < w1.length; i += 1) w1[i] = rng() * s1;
    for (let i = 0; i < w2.length; i += 1) w2[i] = rng() * s2;
    return new GliePatchDecoder({ embeddingDim, numCentroids, hiddenDim, outputPatchesPerPage, residualScale: options.residualScale ?? 0.15, w1, b1, w2, b2 });
  }

  static fromWeights(config: GliePatchDecoderConfig): GliePatchDecoder {
    return new GliePatchDecoder(config);
  }

  /** Expands `numCentroids` spherical centroids into `outputPatchesPerPage` unit-normalized patches. */
  decodePageCentroids(centroids: readonly VectorInput[]): Float32Array[] {
    if (centroids.length !== this.numCentroids) throw new Error(`Expected ${this.numCentroids} centroids per page, got ${centroids.length}.`);
    const dim = this.embeddingDim;
    const numC = this.numCentroids;
    const inDim = numC * dim;
    const hDim = this.hiddenDim;
    const outDim = this.outputPatchesPerPage * dim;
    const w1 = this.w1;
    const b1 = this.b1;
    const w2 = this.w2;
    const b2 = this.b2;
    const inp = this.inputScratch;
    const hid = this.hiddenScratch;
    const out = this.outScratch;

    for (let c = 0; c < numC; c += 1) {
      const vec = centroids[c]!;
      if (vec.length !== dim) throw new Error(`Centroid dimension ${vec.length} does not match decoder embeddingDim ${dim}.`);
      let sumSq = 0;
      const base = c * dim;
      for (let d = 0; d < dim; d += 1) {
        const v = vec[d]!;
        if (!Number.isFinite(v)) throw new Error("Embedding vector contains non-finite values.");
        inp[base + d] = v;
        sumSq += v * v;
      }
      if (sumSq > 0) {
        const inv = 1 / Math.sqrt(sumSq);
        for (let d = 0; d < dim; d += 1) inp[base + d]! *= inv;
      }
    }

    for (let h = 0; h < hDim; h += 1) {
      let sum = b1[h]!;
      const rowOff = h * inDim;
      let i = 0;
      for (; i + 3 < inDim; i += 4) {
        sum += w1[rowOff + i]! * inp[i]! + w1[rowOff + i + 1]! * inp[i + 1]! + w1[rowOff + i + 2]! * inp[i + 2]! + w1[rowOff + i + 3]! * inp[i + 3]!;
      }
      for (; i < inDim; i += 1) sum += w1[rowOff + i]! * inp[i]!;
      hid[h] = sum > 0 ? sum / (1 + Math.exp(-sum)) : 0;
    }

    out.set(b2);
    for (let h = 0; h < hDim; h += 1) {
      const hv = hid[h]!;
      if (hv === 0) continue;
      const rowOff = h * outDim;
      let o = 0;
      for (; o + 3 < outDim; o += 4) {
        out[o]! += hv * w2[rowOff + o]!;
        out[o + 1]! += hv * w2[rowOff + o + 1]!;
        out[o + 2]! += hv * w2[rowOff + o + 2]!;
        out[o + 3]! += hv * w2[rowOff + o + 3]!;
      }
      for (; o < outDim; o += 1) out[o]! += hv * w2[rowOff + o]!;
    }

    const resScale = this.residualScale;
    const decoded: Float32Array[] = [];
    for (let p = 0; p < this.outputPatchesPerPage; p += 1) {
      const anchorOff = (p % numC) * dim;
      const patch = new Float32Array(dim);
      const baseOff = p * dim;
      let sumSq = 0;
      for (let d = 0; d < dim; d += 1) {
        const val = inp[anchorOff + d]! + resScale * out[baseOff + d]!;
        patch[d] = val;
        sumSq += val * val;
      }
      if (sumSq > 0) {
        const inv = 1 / Math.sqrt(sumSq);
        for (let d = 0; d < dim; d += 1) patch[d]! *= inv;
      }
      decoded.push(patch);
    }
    return decoded;
  }

  decodeCandidatePages(pages: readonly (readonly VectorInput[])[]): { readonly decodedPages: readonly Float32Array[][]; readonly decodeMs: number } {
    const t0 = performance.now();
    return { decodedPages: pages.map((centroids) => this.decodePageCentroids(centroids)), decodeMs: performance.now() - t0 };
  }
}

/** Reranks top-M page/slide candidates via on-demand GLIE expansion + exact MaxSim, preserving anchors. */
export function rerankPagesWithGlieMaxSim(input: {
  readonly queryTokenVectors: readonly VectorInput[];
  readonly candidates: readonly GliePageCandidate[];
  readonly topM?: number;
  readonly limit?: number;
  readonly decoder?: GliePatchDecoder;
  readonly blendWeight?: number;
}): GlieRerankResult {
  const startedAt = performance.now();
  if (input.queryTokenVectors.length === 0) throw new Error("Query token vectors must be non-empty.");
  if (input.candidates.length === 0) {
    const decoder = input.decoder ?? GliePatchDecoder.createDefault({ embeddingDim: input.queryTokenVectors[0]!.length });
    return { results: [], telemetry: { candidateCount: 0, expandedCount: 0, decodeMs: 0, totalMs: 0, perPageDecodeMs: 0, parameterCount: decoder.parameterCount } };
  }
  const queryNorm = input.queryTokenVectors.map(l2Normalize);
  const firstCentroid = input.candidates[0]!.centroids[0];
  const decoder = input.decoder ?? GliePatchDecoder.createDefault({
    embeddingDim: firstCentroid ? firstCentroid.length : queryNorm[0]!.length,
    numCentroids: input.candidates[0]!.centroids.length || GLIE_DEFAULT_CENTROID_COUNT,
  });
  const topM = Math.max(1, Math.min(input.candidates.length, input.topM ?? 20));
  const limit = Math.max(1, Math.min(input.candidates.length, input.limit ?? input.candidates.length));
  const blendWeight = Math.max(0, Math.min(1, input.blendWeight ?? 0));

  const indexed = input.candidates.map((candidate, originalIndex) => ({ candidate, originalIndex }));
  indexed.sort((a, b) => (b.candidate.firstStageScore ?? 0) - (a.candidate.firstStageScore ?? 0) || a.originalIndex - b.originalIndex);
  const toExpand = indexed.slice(0, topM);
  const { decodedPages, decodeMs } = decoder.decodeCandidatePages(toExpand.map((item) => item.candidate.centroids));

  const scored: Array<{ entry: GlieRerankedPage; originalIndex: number }> = toExpand.map((item, idx) => {
    const patches = decodedPages[idx]!;
    const maxSimScore = computeMaxSimScore(queryNorm, patches);
    const stageScore = item.candidate.firstStageScore ?? 0;
    return {
      originalIndex: item.originalIndex,
      entry: { ...item.candidate, maxSimScore, normalizedMaxSimScore: maxSimScore / queryNorm.length, score: (1 - blendWeight) * maxSimScore + blendWeight * stageScore, expandedPatchCount: patches.length, wasExpanded: true },
    };
  });
  for (const tail of indexed.slice(topM)) {
    const coarse = tail.candidate.centroids.map(l2Normalize);
    const maxSimScore = computeMaxSimScore(queryNorm, coarse);
    const stageScore = tail.candidate.firstStageScore ?? 0;
    scored.push({
      originalIndex: tail.originalIndex,
      entry: { ...tail.candidate, maxSimScore, normalizedMaxSimScore: maxSimScore / queryNorm.length, score: (1 - blendWeight) * maxSimScore + blendWeight * stageScore, expandedPatchCount: coarse.length, wasExpanded: false },
    });
  }
  scored.sort(
    (a, b) =>
      b.entry.score - a.entry.score ||
      (b.entry.firstStageScore ?? 0) - (a.entry.firstStageScore ?? 0) ||
      a.entry.path.localeCompare(b.entry.path) ||
      (a.entry.pageNumber ?? 0) - (b.entry.pageNumber ?? 0) ||
      (a.entry.slideNumber ?? 0) - (b.entry.slideNumber ?? 0) ||
      a.originalIndex - b.originalIndex,
  );
  return {
    results: scored.slice(0, limit).map((item) => item.entry),
    telemetry: { candidateCount: input.candidates.length, expandedCount: toExpand.length, decodeMs, totalMs: performance.now() - startedAt, perPageDecodeMs: toExpand.length > 0 ? decodeMs / toExpand.length : 0, parameterCount: decoder.parameterCount },
  };
}
