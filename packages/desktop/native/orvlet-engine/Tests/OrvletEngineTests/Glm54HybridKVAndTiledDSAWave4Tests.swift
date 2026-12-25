// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Wave 4B-2 Pure-CPU Synthetic Parity Tests:
// - Bounded tiled DSA sparse gather vs dense [B, 1, Q, T] masked reference + selection export/bypass
// - GLM-5.4 78->106 loop topology & indexer schedule
// - GLM-5.4 pass-bound Gated Progressive Updates (scalar-per-token & channelwise)
// - GLM-5.4 Hybrid Local Window Ring Cache (`.snapshot` leaf + exact verify undo journal across wraps)
// - GLM-5.4 Joint Two-Bank Single-Softmax Sparse Attention (preserving duplicate overlap positions & p+j causality)
// - GLM-5.4 Forward-Local DSA Selection Epoch lifecycle
// - GLM-5.4 Exact Hybrid KV & interior checkpoint memory pricing
// - Generalized LoopSpeculationPolicy fail-closed enforcement in NativeDorySelfSpeculation
//
// Uses task-local `Device.withDefaultDevice(.cpu)` (never mutating the process-global MLX core
// default device so sibling Metal GPU suites run safely in parallel).

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct Glm54HybridKVAndTiledDSAWave4Tests {
  private static func onCPU<R>(_ body: () throws -> R) rethrows -> R {
    try Device.withDefaultDevice(.cpu) {
      #expect(Device.defaultDevice().deviceType == .cpu)
      return try body()
    }
  }

  private static func deterministicTensor(_ tag: String, _ shape: [Int], scale: Float = 1.0) -> MLXArray {
    let offset = tag.utf8.enumerated().reduce(0) { $0 + ($1.offset + 1) * Int($1.element) } % 251
    let isNormWeight = tag.contains("norm") && tag.hasSuffix("weight")
    let count = shape.reduce(1, *)
    let values = (0 ..< count).map { n -> Float in
      let i = n + offset
      let raw = Float((i * 73 + (i * i) % 113) % 251 - 125) / 1024.0
      return (isNormWeight ? 1.0 : 0.0) + raw * scale
    }
    return MLXArray(values, shape)
  }

  private static func populateDeterministic(_ module: Module, prefix: String = "") throws {
    let values = module.parameters().flattened().map { (path, array) in
      (path, deterministicTensor(prefix + path, array.shape))
    }
    try module.update(parameters: ModuleParameters.unflattened(values), verify: [.all])
  }

  private static func dsaConfig(absorbed: Bool, topK: Int = 4) -> [String: Any] {
    var json: [String: Any] = [
      "model_type": "glm_moe_dsa",
      "vocab_size": 17,
      "hidden_size": 16,
      "intermediate_size": 24,
      "moe_intermediate_size": 12,
      "num_hidden_layers": 3,
      "num_attention_heads": 4,
      "num_key_value_heads": 4,
      "n_shared_experts": 1,
      "n_routed_experts": 4,
      "routed_scaling_factor": 2.5,
      "num_experts_per_tok": 2,
      "first_k_dense_replace": 3,
      "n_group": 1,
      "topk_group": 1,
      "norm_topk_prob": true,
      "kv_lora_rank": 8,
      "q_lora_rank": 8,
      "qk_rope_head_dim": 4,
      "qk_nope_head_dim": 4,
      "v_head_dim": 4,
      "max_position_embeddings": 2048,
      "rms_norm_eps": 1e-5,
      "attention_bias": false,
      "index_n_heads": 2,
      "index_head_dim": 6,
      "index_topk": topK,
      "indexer_types": ["full", "shared", "full"],
      "rope_parameters": ["rope_type": "default", "rope_theta": 10000],
      "rope_interleave": true,
      "indexer_rope_interleave": true,
    ]
    if absorbed {
      json["quantization"] = ["group_size": 32, "bits": 4]
    }
    return json
  }

  /// Dense `[B, 1, Q, T]` masked reference mirroring pre-Wave-4B-2 DSA math.
  private static func denseMaskedDSAAttentionReference(
    attention: NativeGlmDSAAttention,
    x: MLXArray,
    cache: KVCache?,
    selection: inout MLXArray?
  ) -> MLXArray {
    let c = attention.config.base
    let offset = cache?.offset ?? 0
    let b = x.dim(0), t = x.dim(1), end = offset + t
    func rotate(_ a: MLXArray) -> MLXArray {
      MLXFast.RoPE(a, dimensions: c.qkRopeHeadDim, traditional: true, base: c.ropeTheta, scale: 1, offset: offset)
    }
    let qr = attention.qNorm(attention.qA(x))
    let q = attention.qB(qr).reshaped(b, t, c.attentionHeads, -1).transposed(0, 2, 1, 3)
    let kv = attention.kvA(x).expandedDimensions(axis: 1)
    var latent = attention.kvNorm(kv[.ellipsis, ..<c.kvLoraRank])
    var positional = rotate(kv[.ellipsis, c.kvLoraRank...])
    if let indexer = attention.indexer {
      positional = concatenated([positional, indexer.keys(x, offset: offset)], axis: -1)
    }
    if let cache { (latent, positional) = cache.update(keys: latent, values: positional) }
    let visible = arange(end)[.newAxis, .newAxis, .newAxis, 0...] .<= arange(offset, end)[.newAxis, .newAxis, 0..., .newAxis]
    if let indexer = attention.indexer {
      selection = end > attention.config.topK
        ? indexer.indices(x, residual: qr, keys: positional[.ellipsis, c.qkRopeHeadDim...], visible: visible, offset: offset)
        : nil
    }
    let posKeys = positional[.ellipsis, ..<c.qkRopeHeadDim]
    var allowed = visible
    if let selection {
      let sparse = putAlong(MLXArray.zeros([b, 1, t, end], dtype: .bool), selection, values: MLXArray(true), axis: -1)
      allowed = visible .&& sparse
    }
    let query = q[.ellipsis, ..<c.qkNopeHeadDim]
    let content: MLXArray
    let values: MLXArray
    if let embedQ = attention.embedQ as? NativeGLM4MoELiteMultiLinear {
      content = matmul(embedQ(query), latent.swappedAxes(-1, -2))
      values = latent
    } else {
      let expanded = attention.kvB!(latent.squeezed(axis: 1))
        .reshaped(b, -1, c.attentionHeads, c.qkNopeHeadDim + c.vHeadDim)
        .transposed(0, 2, 1, 3)
      content = matmul(query, expanded[.ellipsis, ..<c.qkNopeHeadDim].swappedAxes(-1, -2))
      values = expanded[.ellipsis, c.qkNopeHeadDim...]
    }
    let position = matmul(rotate(q[.ellipsis, c.qkRopeHeadDim...]), posKeys.swappedAxes(-1, -2))
    let scores = (content + position) / sqrt(Float(q.dim(-1)))
    let probs = softmax(MLX.where(allowed, scores, MLXArray(-Float.infinity).asType(scores.dtype)), axis: -1, precise: true)
    var context = matmul(probs, values)
    if let unembed = attention.unembed as? NativeGLM4MoELiteMultiLinear {
      context = unembed(context)
    }
    return attention.out(context.transposed(0, 2, 1, 3).reshaped(b, t, -1))
  }

  /// Naive concatenated single-softmax float32 reference for joint two-bank attention.
  private static func naiveConcatJointAttentionReference(
    queries: MLXArray,
    globalKeys: MLXArray,
    globalValues: MLXArray,
    globalIndices: MLXArray,
    localKeys: MLXArray,
    localValues: MLXArray,
    localPositions: [Int],
    queryStartPosition: Int,
    scale: Float,
    localWindowSize: Int? = nil,
    deduplicateOverlap: Bool = false,
    separateSoftmaxAverage: Bool = false
  ) -> MLXArray {
    let b = queries.dim(0), h = queries.dim(1), qLen = queries.dim(2), dk = queries.dim(3)
    let hKV = globalKeys.dim(1), tGlobal = globalKeys.dim(2), dv = globalValues.dim(3)
    let g = h / hKV
    let idx3D = globalIndices.ndim == 4 ? globalIndices.squeezed(axis: 1) : globalIndices
    let kCount = idx3D.dim(-1)

    let qArr = queries.asType(.float32).asArray(Float.self)
    let gKArr = globalKeys.asType(.float32).asArray(Float.self)
    let gVArr = globalValues.asType(.float32).asArray(Float.self)
    let lKArr = localKeys.asType(.float32).asArray(Float.self)
    let lVArr = localValues.asType(.float32).asArray(Float.self)
    let idxArr = idx3D.asType(.int32).asArray(Int32.self).map(Int.init)
    let lLocal = localKeys.dim(2)

    var out = [Float](repeating: 0, count: b * h * qLen * dv)

    for bi in 0 ..< b {
      for hi in 0 ..< h {
        let kvHead = hi / g
        for qi in 0 ..< qLen {
          let qPos = queryStartPosition + qi
          let qBase = (((bi * h + hi) * qLen + qi) * dk)

          var gScores: [Float] = []
          var gVals: [[Float]] = []
          var seenPositions = Set<Int>()

          for ki in 0 ..< kCount {
            let pos = idxArr[(bi * qLen + qi) * kCount + ki]
            guard pos >= 0, pos < tGlobal, pos <= qPos else { continue }
            if deduplicateOverlap { seenPositions.insert(pos) }
            let kBase = (((bi * hKV + kvHead) * tGlobal + pos) * dk)
            let vBase = (((bi * hKV + kvHead) * tGlobal + pos) * dv)
            var dot: Float = 0
            for d in 0 ..< dk { dot += qArr[qBase + d] * gKArr[kBase + d] }
            gScores.append(dot * scale)
            gVals.append(Array(gVArr[vBase ..< (vBase + dv)]))
          }

          var lScores: [Float] = []
          var lVals: [[Float]] = []
          for li in 0 ..< lLocal {
            let pos = localPositions[li]
            guard pos >= 0, pos <= qPos else { continue }
            if let w = localWindowSize, pos <= qPos - w { continue }
            if deduplicateOverlap, seenPositions.contains(pos) { continue }
            let kBase = (((bi * hKV + kvHead) * lLocal + li) * dk)
            let vBase = (((bi * hKV + kvHead) * lLocal + li) * dv)
            var dot: Float = 0
            for d in 0 ..< dk { dot += qArr[qBase + d] * lKArr[kBase + d] }
            lScores.append(dot * scale)
            lVals.append(Array(lVArr[vBase ..< (vBase + dv)]))
          }

          func weighted(_ scores: [Float], _ vals: [[Float]]) -> [Float] {
            guard !scores.isEmpty else { return [Float](repeating: 0, count: dv) }
            let m = scores.max()!
            let exps = scores.map { expf($0 - m) }
            let denom = exps.reduce(0, +)
            var acc = [Float](repeating: 0, count: dv)
            for i in scores.indices {
              let p = exps[i] / denom
              for d in 0 ..< dv { acc[d] += p * vals[i][d] }
            }
            return acc
          }

          let rowOut: [Float]
          if separateSoftmaxAverage {
            let a = weighted(gScores, gVals)
            let bVec = weighted(lScores, lVals)
            rowOut = zip(a, bVec).map { 0.5 * ($0 + $1) }
          } else {
            rowOut = weighted(gScores + lScores, gVals + lVals)
          }

          let outBase = (((bi * h + hi) * qLen + qi) * dv)
          for d in 0 ..< dv { out[outBase + d] = rowOut[d] }
        }
      }
    }
    return MLXArray(out, [b, h, qLen, dv])
  }

  // MARK: - 1. Tiled DSA Sparse Gather & Selection Export/Bypass

  @Test(arguments: [false, true])
  func tiledDSASparseGatherMatchesDenseReferenceOnCPU(absorbed: Bool) throws {
    try Self.onCPU {
      let data = try JSONSerialization.data(withJSONObject: Self.dsaConfig(absorbed: absorbed, topK: 4))
      let config = try NativeGlmDSAConfiguration(data: data)
      let attention = NativeGlmDSAAttention(config, layer: 0)
      try Self.populateDeterministic(attention, prefix: "dsa.\(absorbed).")

      let xFull = Self.deterministicTensor("dsa.x.full", [2, 18, 16], scale: 1.5)
      var selTiled: MLXArray?
      var selMultiTile: MLXArray?
      var selDense: MLXArray?
      let tiledFull = attention(xFull, cache: nil, selection: &selTiled)
      // Force multi-tile execution (tile size ~ 2..3 across Q = 18 -> >= 6 tiles concatenated).
      let forcedMultiTileBudget = absorbed ? 3 * 2 * 4 * (8 + 4 + 4) : 3 * 2 * 4 * (8 + 4 + 4 * 9)
      let actualForcedTile = NativeGlmDSAAttention.sparseGatherTileSize(
        batch: 2, queryLength: 18, selectedCount: 4,
        latentDim: 8, ropeDim: 4, attentionHeads: 4,
        expandedHeadDim: 8, absorbed: absorbed, elementBudget: forcedMultiTileBudget)
      #expect(actualForcedTile < 18, "Test must force multi-tile sparse gather")
      let multiTileFull = attention(
        xFull, cache: nil, selection: &selMultiTile, sparseGatherElementBudget: forcedMultiTileBudget)
      let denseFull = Self.denseMaskedDSAAttentionReference(attention: attention, x: xFull, cache: nil, selection: &selDense)
      eval(tiledFull, multiTileFull, denseFull)
      let fullDiff = abs(tiledFull - denseFull).max().item(Float.self)
      let multiTileDiff = abs(multiTileFull - denseFull).max().item(Float.self)
      #expect(fullDiff < 1e-5, "Full multi-token tiled sparse gather diff \(fullDiff) exceeded 1e-5 (absorbed=\(absorbed))")
      #expect(multiTileDiff < 1e-5, "Multi-tile sparse gather diff \(multiTileDiff) exceeded 1e-5 (absorbed=\(absorbed))")

      // Multi-chunk cached prefill (prefix 8 + chunk 10) must also match dense reference and full forward.
      let tiledCache = KVCacheSimple()
      let denseCache = KVCacheSimple()
      var sT1: MLXArray?, sT2: MLXArray?, sD1: MLXArray?, sD2: MLXArray?
      let tPrefix = attention(xFull[0..., ..<8, 0...], cache: tiledCache, selection: &sT1)
      let tChunk = attention(xFull[0..., 8..., 0...], cache: tiledCache, selection: &sT2)
      let dPrefix = Self.denseMaskedDSAAttentionReference(attention: attention, x: xFull[0..., ..<8, 0...], cache: denseCache, selection: &sD1)
      let dChunk = Self.denseMaskedDSAAttentionReference(attention: attention, x: xFull[0..., 8..., 0...], cache: denseCache, selection: &sD2)
      let tiledCached = concatenated([tPrefix, tChunk], axis: 1)
      let denseCached = concatenated([dPrefix, dChunk], axis: 1)
      eval(tiledCached, denseCached)
      let cachedDiff = abs(tiledCached - denseCached).max().item(Float.self)
      let fullVsCachedDiff = abs(tiledCached - tiledFull).max().item(Float.self)
      #expect(cachedDiff < 1e-5, "Cached multi-token tiled sparse gather diff \(cachedDiff) exceeded 1e-5")
      #expect(fullVsCachedDiff < 1e-5, "Cached vs full tiled sparse gather diff \(fullVsCachedDiff) exceeded 1e-5")
    }
  }

  @Test func tiledDSABoundsWorkingMemoryAt1MContextAndSupportsSelectionExportAndBypass() throws {
    try Self.onCPU {
      // At Q = 512, T = 1_000_000, K = 2048: old dense [1, 1, Q, T] mask was 512,000,000 elements.
      // Tiled sparse gather tile size depends only on K and head dims, completely independent of T.
      let absorbedTile = NativeGlmDSAAttention.sparseGatherTileSize(
        batch: 1, queryLength: 512, selectedCount: 2048,
        latentDim: 512, ropeDim: 64, attentionHeads: 64,
        expandedHeadDim: 256, absorbed: true)
      let unabsorbedTile = NativeGlmDSAAttention.sparseGatherTileSize(
        batch: 1, queryLength: 512, selectedCount: 2048,
        latentDim: 512, ropeDim: 64, attentionHeads: 64,
        expandedHeadDim: 256, absorbed: false)
      #expect((1...512).contains(absorbedTile))
      #expect((1...512).contains(unabsorbedTile))
      #expect(absorbedTile * 2048 * (512 + 64 + 64) <= NativeGlmDSAAttention.gatherElementBudget)
      #expect(unabsorbedTile * 2048 < 512_000_000)

      // Selection export via `selectionSink` and Pass-2 indexer bypass via `reusedSelection`.
      let data = try JSONSerialization.data(withJSONObject: Self.dsaConfig(absorbed: false, topK: 4))
      let config = try NativeGlmDSAConfiguration(data: data)
      let model = NativeGlmDSAModel(config)
      try Self.populateDeterministic(model, prefix: "dsa.model.")

      let ids = MLXArray([Int32(1), 4, 2, 6, 3, 7, 5, 9, 2, 8], [1, 10])
      let epoch = Glm54SelectionEpoch(epochID: 7)
      var recordedLayers: [Int] = []
      let baselineLogits = model.forward(
        ids,
        cache: nil,
        reusedSelections: nil,
        selectionSink: { layerIndex, queryRange, indices in
          recordedLayers.append(layerIndex)
          try? epoch.record(physicalLayer: layerIndex, queryRange: queryRange, indices: indices, epochID: 7)
        }
      )
      eval(baselineLogits)
      #expect(recordedLayers == [0, 1, 2])
      #expect(model.model.layers[0].attention.indexerInvocationCount == 1)
      #expect(model.model.layers[1].attention.indexerInvocationCount == 0) // shared layer
      #expect(model.model.layers[2].attention.indexerInvocationCount == 1)

      // Second pass consumes exported selections and bypasses every indexer completely.
      let bypassedLogits = model.forward(
        ids,
        cache: nil,
        reusedSelections: { layerIndex, queryRange in
          try? epoch.consume(physicalLayer: layerIndex, queryRange: queryRange, epochID: 7)
        },
        selectionSink: nil
      )
      eval(bypassedLogits)
      #expect(model.model.layers[0].attention.indexerInvocationCount == 1, "Pass-2 reuse must bypass layer 0 indexer")
      #expect(model.model.layers[2].attention.indexerInvocationCount == 1, "Pass-2 reuse must bypass layer 2 indexer")
      let diff = abs(baselineLogits - bypassedLogits).max().item(Float.self)
      #expect(diff < 1e-6, "Reused selection bypass logits differed by \(diff)")
      epoch.releaseAfterPass2()
      #expect(epoch.isReleased && epoch.retainedBytes == 0)
    }
  }

  // MARK: - 2. Joint Two-Bank Single-Softmax Sparse Attention

  @Test func jointTwoBankAttentionMatchesConcatReferencePreservesDuplicatesAndEnforcesExactCausality() throws {
    try Self.onCPU {
      let b = 1, h = 4, hKV = 2, qLen = 6, tGlobal = 24, lLocal = 8, dk = 8, dv = 6
      let queryStart = 18 // Pass 1 already advanced global cache to 18 + 6 = 24.
      let scale: Float = 1.0 / sqrt(Float(dk))

      let queries = Self.deterministicTensor("joint.q", [b, h, qLen, dk], scale: 2.0)
      let globalKeys = Self.deterministicTensor("joint.gk", [b, hKV, tGlobal, dk], scale: 2.0)
      let globalValues = Self.deterministicTensor("joint.gv", [b, hKV, tGlobal, dv], scale: 2.0)
      // Distinct Pass-2 local representations at overlapping positions 16..<24.
      let localKeys = Self.deterministicTensor("joint.lk.pass2", [b, hKV, lLocal, dk], scale: 2.5) + 0.35
      let localValues = Self.deterministicTensor("joint.lv.pass2", [b, hKV, lLocal, dv], scale: 2.5) - 0.45
      let localPosList = Array(16 ..< 24)
      let localPositions = MLXArray(localPosList.map(Int32.init))

      // Deliberately overlap global indices with local positions 16..23 AND include future index 23
      // for query j = 0 (at qPos = 18) to verify exact `p + j` causality!
      let indexRows: [Int32] = [
        2, 16, 17, 18, 22, 23, // qPos = 18: 22 and 23 MUST be masked out!
        3, 16, 17, 18, 19, 23, // qPos = 19: 23 MUST be masked out!
        4, 16, 18, 19, 20, 23, // qPos = 20
        5, 17, 18, 20, 21, 23, // qPos = 21
        6, 17, 19, 20, 22, 23, // qPos = 22
        7, 18, 19, 21, 22, 23, // qPos = 23
      ]
      let globalIndices = MLXArray(indexRows, [1, 1, qLen, 6])

      let actualUntiled = try glm54JointTwoBankSparseAttention(
        queries: queries,
        globalKeys: globalKeys,
        globalValues: globalValues,
        globalIndices: globalIndices,
        localKeys: localKeys,
        localValues: localValues,
        localPositions: localPositions,
        queryStartPosition: queryStart,
        scale: scale,
        localWindowSize: 8
      )
      let actualTiled = try glm54JointTwoBankSparseAttention(
        queries: queries,
        globalKeys: globalKeys,
        globalValues: globalValues,
        globalIndices: globalIndices,
        localKeys: localKeys,
        localValues: localValues,
        localPositions: localPositions,
        queryStartPosition: queryStart,
        scale: scale,
        localWindowSize: 8,
        queryTileSize: 2
      )
      let refConcat = Self.naiveConcatJointAttentionReference(
        queries: queries,
        globalKeys: globalKeys,
        globalValues: globalValues,
        globalIndices: globalIndices,
        localKeys: localKeys,
        localValues: localValues,
        localPositions: localPosList,
        queryStartPosition: queryStart,
        scale: scale,
        localWindowSize: 8,
        deduplicateOverlap: false,
        separateSoftmaxAverage: false
      )
      let refDedup = Self.naiveConcatJointAttentionReference(
        queries: queries,
        globalKeys: globalKeys,
        globalValues: globalValues,
        globalIndices: globalIndices,
        localKeys: localKeys,
        localValues: localValues,
        localPositions: localPosList,
        queryStartPosition: queryStart,
        scale: scale,
        localWindowSize: 8,
        deduplicateOverlap: true,
        separateSoftmaxAverage: false
      )
      let refSplitSoftmax = Self.naiveConcatJointAttentionReference(
        queries: queries,
        globalKeys: globalKeys,
        globalValues: globalValues,
        globalIndices: globalIndices,
        localKeys: localKeys,
        localValues: localValues,
        localPositions: localPosList,
        queryStartPosition: queryStart,
        scale: scale,
        localWindowSize: 8,
        deduplicateOverlap: false,
        separateSoftmaxAverage: true
      )

      eval(actualUntiled, actualTiled, refConcat, refDedup, refSplitSoftmax)
      let errUntiled = abs(actualUntiled - refConcat).max().item(Float.self)
      let errTiled = abs(actualTiled - refConcat).max().item(Float.self)
      let diffFromDedup = abs(actualUntiled - refDedup).max().item(Float.self)
      let diffFromSplit = abs(actualUntiled - refSplitSoftmax).max().item(Float.self)

      #expect(errUntiled < 1e-5, "Joint two-bank softmax differed from concat reference by \(errUntiled)")
      #expect(errTiled < 1e-5, "Tiled joint two-bank softmax differed from concat reference by \(errTiled)")
      #expect(diffFromDedup > 1e-2, "Joint attention must keep duplicate overlap positions (diffFromDedup=\(diffFromDedup))")
      #expect(diffFromSplit > 1e-2, "Joint attention must use a single combined softmax (diffFromSplit=\(diffFromSplit))")

      // Mutating future tokens `> 18` in BOTH banks must have ZERO effect on query j = 0 (at qPos = 18).
      let perturbedGK = concatenated([globalKeys[0..., 0..., ..<19, 0...], globalKeys[0..., 0..., 19..., 0...] + 50.0], axis: 2)
      let perturbedGV = concatenated([globalValues[0..., 0..., ..<19, 0...], globalValues[0..., 0..., 19..., 0...] - 50.0], axis: 2)
      let perturbedLK = concatenated([localKeys[0..., 0..., ..<3, 0...], localKeys[0..., 0..., 3..., 0...] + 50.0], axis: 2)
      let perturbedLV = concatenated([localValues[0..., 0..., ..<3, 0...], localValues[0..., 0..., 3..., 0...] - 50.0], axis: 2)
      let perturbedOut = try glm54JointTwoBankSparseAttention(
        queries: queries,
        globalKeys: perturbedGK,
        globalValues: perturbedGV,
        globalIndices: globalIndices,
        localKeys: perturbedLK,
        localValues: perturbedLV,
        localPositions: localPositions,
        queryStartPosition: queryStart,
        scale: scale,
        localWindowSize: 8
      )
      eval(perturbedOut)
      let causalityLeak = abs(perturbedOut[0..., 0..., 0..<1, 0...] - actualUntiled[0..., 0..., 0..<1, 0...]).max().item(Float.self)
      #expect(causalityLeak == 0.0, "Future tokens > p+0 leaked into query 0 (leak=\(causalityLeak))")
    }
  }

  @Test func pass2HybridLocalWindowReadOnlyBorrowMatchesSequentialDecode() throws {
    try Self.onCPU {
      let w = 6, tTotal = 14, h = 4, hKV = 2, dk = 8, dv = 6
      let scale: Float = 1.0 / sqrt(Float(dk))

      let allQ = Self.deterministicTensor("p2.q", [1, h, tTotal, dk], scale: 2.0)
      let allGlobalK = Self.deterministicTensor("p2.gk", [1, hKV, tTotal, dk], scale: 2.0)
      let allGlobalV = Self.deterministicTensor("p2.gv", [1, hKV, tTotal, dv], scale: 2.0)
      let allLocalK = Self.deterministicTensor("p2.lk", [1, hKV, tTotal, dk], scale: 2.0) + 0.5
      let allLocalV = Self.deterministicTensor("p2.lv", [1, hKV, tTotal, dv], scale: 2.0) - 0.5

      // Deterministic top-3 sparse indices for every token `t in 0..<tTotal` (causal `<= t`).
      var idxValues: [Int32] = []
      for pos in 0 ..< tTotal {
        idxValues.append(Int32(0))
        idxValues.append(Int32(max(0, pos - 2)))
        idxValues.append(Int32(pos))
      }
      let allIndices = MLXArray(idxValues, [1, 1, tTotal, 3])

      // Path A: chunked prefill (chunk 9 + chunk 5) with read-only Pass-1 borrow + Pass-2 local window.
      let globalChunked = KVCacheSimple()
      let localChunked = Glm54HybridLocalWindowCache(capacity: w)
      var chunkedOutputs: [MLXArray] = []
      for chunkRange in [0 ..< 9, 9 ..< tTotal] {
        let qStart = chunkRange.lowerBound
        // Pass 1 advances global cache first and records selection in forward-local epoch.
        let (gK, gV) = globalChunked.update(
          keys: allGlobalK[0..., 0..., chunkRange, 0...],
          values: allGlobalV[0..., 0..., chunkRange, 0...]
        )
        let globalOffsetAfterPass1 = globalChunked.offset
        let globalSnapshotK = gK.asArray(Float.self)
        let epoch = Glm54SelectionEpoch(epochID: UInt64(qStart + 1))
        try epoch.record(
          physicalLayer: 26,
          queryRange: chunkRange,
          indices: allIndices[0..., 0..., chunkRange, 0...],
          epochID: UInt64(qStart + 1)
        )
        // Pass 2 updates ONLY local window, borrows Pass-1 global read-only, consumes epoch.
        let localView = localChunked.updateForPass2(
          keys: allLocalK[0..., 0..., chunkRange, 0...],
          values: allLocalV[0..., 0..., chunkRange, 0...]
        )
        let reused = try epoch.consume(physicalLayer: 26, queryRange: chunkRange, epochID: UInt64(qStart + 1))
        let out = try glm54JointTwoBankSparseAttention(
          queries: allQ[0..., 0..., chunkRange, 0...],
          globalKeys: gK,
          globalValues: gV,
          globalIndices: reused,
          localKeys: localView.keys,
          localValues: localView.values,
          localPositions: localView.positions,
          queryStartPosition: qStart,
          scale: scale,
          localWindowSize: w
        )
        epoch.releaseAfterPass2()
        // Read-only borrow invariant: Pass-1 global cache is untouched by Pass 2.
        #expect(globalChunked.offset == globalOffsetAfterPass1)
        #expect(globalChunked.state[0].asArray(Float.self) == globalSnapshotK)
        chunkedOutputs.append(out)
      }
      let chunkedFull = concatenated(chunkedOutputs, axis: 2)

      // Path B: token-by-token sequential decode (`Q = 1` at each position `0..<tTotal`).
      let globalSeq = KVCacheSimple()
      let localSeq = Glm54HybridLocalWindowCache(capacity: w)
      var seqOutputs: [MLXArray] = []
      for pos in 0 ..< tTotal {
        let range = pos ..< (pos + 1)
        let (gK, gV) = globalSeq.update(
          keys: allGlobalK[0..., 0..., range, 0...],
          values: allGlobalV[0..., 0..., range, 0...]
        )
        let localView = localSeq.updateForPass2(
          keys: allLocalK[0..., 0..., range, 0...],
          values: allLocalV[0..., 0..., range, 0...]
        )
        let out = try glm54JointTwoBankSparseAttention(
          queries: allQ[0..., 0..., range, 0...],
          globalKeys: gK,
          globalValues: gV,
          globalIndices: allIndices[0..., 0..., range, 0...],
          localKeys: localView.keys,
          localValues: localView.values,
          localPositions: localView.positions,
          queryStartPosition: pos,
          scale: scale,
          localWindowSize: w
        )
        seqOutputs.append(out)
      }
      let seqFull = concatenated(seqOutputs, axis: 2)
      eval(chunkedFull, seqFull)
      let diff = abs(chunkedFull - seqFull).max().item(Float.self)
      #expect(diff < 1e-5, "Chunked Pass-2 hybrid attention differed from sequential decode by \(diff)")
    }
  }

  // MARK: - 3. Gated Progressive Updates

  @Test func gatedProgressiveUpdateSupportsScalarAndChannelwisePassBoundIdentityAndBoundsNorm() throws {
    try Self.onCPU {
      let hidden = 12
      let scalarGate = Glm54GatedProgressiveUpdate(
        physicalLayer: 26, passIndex: 0, hiddenSize: hidden, mode: .scalarPerToken)
      let channelGatePass0 = Glm54GatedProgressiveUpdate(
        physicalLayer: 26, passIndex: 0, hiddenSize: hidden, mode: .channelwise)
      let channelGatePass1 = Glm54GatedProgressiveUpdate(
        physicalLayer: 26, passIndex: 1, hiddenSize: hidden, mode: .channelwise)

      try Self.populateDeterministic(scalarGate, prefix: "gate.scalar.")
      try Self.populateDeterministic(channelGatePass0, prefix: "gate.ch0.")
      try Self.populateDeterministic(channelGatePass1, prefix: "gate.ch1.")

      // Pass-bound parameter identity is distinct from physical layer identity.
      #expect(channelGatePass0.parameterID != channelGatePass1.parameterID)
      #expect(channelGatePass0.parameterID.parameterPrefix == "model.layers.26.pass_0.progressive_gate")
      #expect(channelGatePass1.parameterID.parameterPrefix == "model.layers.26.pass_1.progressive_gate")
      #expect(try Glm54GatedProgressiveUpdate.inferMode(projWeightShape: [1, hidden], hiddenSize: hidden) == .scalarPerToken)
      #expect(try Glm54GatedProgressiveUpdate.inferMode(projWeightShape: [hidden, hidden], hiddenSize: hidden) == .channelwise)
      #expect(throws: CoreFailure.self) {
        _ = try Glm54GatedProgressiveUpdate.inferMode(projWeightShape: [3, hidden], hiddenSize: hidden)
      }

      let xPrev = Self.deterministicTensor("gate.prev", [2, 5, hidden], scale: 2.0)
      let hCand = Self.deterministicTensor("gate.cand", [2, 5, hidden], scale: 8.0)

      let (outScalar, betaScalar) = scalarGate(previous: xPrev, candidate: hCand)
      let (outChannel, betaChannel) = channelGatePass0(previous: xPrev, candidate: hCand)
      eval(outScalar, betaScalar, outChannel, betaChannel)

      #expect(betaScalar.shape == [2, 5, 1])
      #expect(betaChannel.shape == [2, 5, hidden])
      let minBetaS = betaScalar.min().item(Float.self)
      let maxBetaS = betaScalar.max().item(Float.self)
      let minBetaC = betaChannel.min().item(Float.self)
      let maxBetaC = betaChannel.max().item(Float.self)
      #expect(minBetaS > 0 && maxBetaS < 1, "Scalar beta must lie strictly in (0, 1)")
      #expect(minBetaC > 0 && maxBetaC < 1, "Channelwise beta must lie strictly in (0, 1)")

      // Verify exact progressive interpolation formula `x + beta * (h - x)`.
      let expectedChannel = xPrev + betaChannel * (hCand - xPrev)
      eval(expectedChannel)
      #expect(abs(outChannel - expectedChannel).max().item(Float.self) < 1e-6)

      // Norm growth bound: convex interpolation with beta in (0, 1) keeps activation norm strictly
      // below ungated overwrite to a high-energy candidate state.
      let normPrev = sqrt(sum(square(xPrev))).item(Float.self)
      let normCand = sqrt(sum(square(hCand))).item(Float.self)
      let normGatedScalar = sqrt(sum(square(outScalar))).item(Float.self)
      let normGatedChannel = sqrt(sum(square(outChannel))).item(Float.self)
      #expect(normCand > normPrev * 2.0)
      #expect(normGatedScalar < normCand, "Scalar progressive gate must bound norm vs ungated overwrite")
      #expect(normGatedChannel < normCand, "Channelwise progressive gate must bound norm vs ungated overwrite")
    }
  }

  // MARK: - 4. Hybrid Local Window Ring Snapshot/Restore & Verify Undo Journal

  @Test func hybridLocalWindowSnapshotRestoreExactAcrossWMinus1WPlus1AndPostWrap() throws {
    try Self.onCPU {
      let w = 8
      let checkpointsToTest = [w - 1, w, w + 1, 2 * w + 5] // 7, 8, 9, 21

      for targetPos in checkpointsToTest {
        let globalCache = KVCacheSimple()
        let localCache = Glm54HybridLocalWindowCache(capacity: w)
        let caches: [KVCache] = [globalCache, localCache]

        let plan = try #require(NativeUniversalPromptCheckpoints.Plan.inspect(caches))
        #expect(plan.appendOnlyPaths == [CachePath(layer: 0, leaf: 0)])
        #expect(plan.snapshotPaths == [CachePath(layer: 1, leaf: 0)])

        // Feed `targetPos` tokens into both caches.
        let kPrefix = Self.deterministicTensor("win.k.\(targetPos)", [1, 2, targetPos, 4], scale: 3.0)
        let vPrefix = Self.deterministicTensor("win.v.\(targetPos)", [1, 2, targetPos, 4], scale: 3.0)
        _ = globalCache.update(keys: kPrefix, values: vPrefix)
        _ = localCache.updateForPass2(keys: kPrefix, values: vPrefix)

        #expect(localCache.absoluteEnd == targetPos)
        #expect(localCache.validCount == min(targetPos, w))
        #expect(localCache.writeCursor == targetPos % w)
        #expect(localCache.isTrimmable == (targetPos <= w))

        let expectedChrono = try #require(localCache.chronologicalKeysValuesAndPositions())
        let expectedK = expectedChrono.keys.asArray(Float.self)
        let expectedV = expectedChrono.values.asArray(Float.self)
        let expectedPos = expectedChrono.positions.asArray(Int32.self)

        // Capture universal checkpoint (0 bytes copied for globalCache, exact min(p, W) rows for localCache).
        let checkpoint = try #require(
          NativeUniversalPromptCheckpoints.capture(caches, plan: plan, position: targetPos)
        )
        let expectedBytes = UInt64(min(targetPos, w) * 2 * 2 * 4 * 4) // min(p,W) * (K+V) * H=2 * D=4 * float32(4B)
        #expect(checkpoint.bytes == expectedBytes, "Checkpoint at p=\(targetPos) should copy exact min(p,W) local bytes")

        // Advance both caches past multiple ring wraps.
        let kDecode = Self.deterministicTensor("win.dec.k.\(targetPos)", [1, 2, 19, 4], scale: 5.0)
        let vDecode = Self.deterministicTensor("win.dec.v.\(targetPos)", [1, 2, 19, 4], scale: 5.0)
        _ = globalCache.update(keys: kDecode, values: vDecode)
        _ = localCache.updateForPass2(keys: kDecode, values: vDecode)
        #expect(localCache.absoluteEnd == targetPos + 19)

        // Restore universal checkpoint back to `targetPos`.
        #expect(NativeUniversalPromptCheckpoints.restore(caches, plan: plan, to: checkpoint))
        #expect(globalCache.offset == targetPos)
        #expect(localCache.absoluteEnd == targetPos)
        #expect(localCache.validCount == min(targetPos, w))
        #expect(localCache.writeCursor == targetPos % w)

        let restored = try #require(localCache.chronologicalKeysValuesAndPositions())
        #expect(restored.keys.asArray(Float.self) == expectedK)
        #expect(restored.values.asArray(Float.self) == expectedV)
        #expect(restored.positions.asArray(Int32.self) == expectedPos)
      }
    }
  }

  @Test func hybridLocalWindowVerifyUndoJournalIsBitExactForEveryPartialAcceptanceAcrossWraps() throws {
    try Self.onCPU {
      struct Scenario {
        let name: String
        let capacity: Int
        let prefixLen: Int
        let draftCount: Int
      }
      let scenarios: [Scenario] = [
        Scenario(name: "pre_wrap", capacity: 8, prefixLen: 3, draftCount: 4),
        Scenario(name: "straddle_first_wrap", capacity: 8, prefixLen: 6, draftCount: 5),
        Scenario(name: "post_wrap_cursor_mid", capacity: 8, prefixLen: 19, draftCount: 5),
        Scenario(name: "post_wrap_straddle_boundary", capacity: 8, prefixLen: 22, draftCount: 5),
        Scenario(name: "overflow_draft_exceeds_window", capacity: 4, prefixLen: 11, draftCount: 6),
      ]

      for scenario in scenarios {
        let prefixK = Self.deterministicTensor("undo.pk.\(scenario.name)", [1, 2, scenario.prefixLen, 4], scale: 4.0)
        let prefixV = Self.deterministicTensor("undo.pv.\(scenario.name)", [1, 2, scenario.prefixLen, 4], scale: 4.0)
        let verifyK = Self.deterministicTensor("undo.vk.\(scenario.name)", [1, 2, scenario.draftCount, 4], scale: 4.0) + 10.0
        let verifyV = Self.deterministicTensor("undo.vv.\(scenario.name)", [1, 2, scenario.draftCount, 4], scale: 4.0) - 10.0
        let nextK = Self.deterministicTensor("undo.nk.\(scenario.name)", [1, 2, 2, 4], scale: 4.0) + 25.0
        let nextV = Self.deterministicTensor("undo.nv.\(scenario.name)", [1, 2, 2, 4], scale: 4.0) - 25.0

        for accepted in 0 ... scenario.draftCount {
          // Ground truth: prefix + accepted prefix only.
          let truth = Glm54HybridLocalWindowCache(capacity: scenario.capacity)
          _ = truth.updateForPass2(keys: prefixK, values: prefixV)
          if accepted > 0 {
            _ = truth.updateForPass2(
              keys: verifyK[0..., 0..., 0 ..< accepted, 0...],
              values: verifyV[0..., 0..., 0 ..< accepted, 0...]
            )
          }

          // Speculative verify + undo journal rollback.
          let candidate = Glm54HybridLocalWindowCache(capacity: scenario.capacity)
          _ = candidate.updateForPass2(keys: prefixK, values: prefixV)
          _ = try candidate.updateForVerify(keys: verifyK, values: verifyV)
          let journal = try #require(candidate.activeUndoJournal)
          #expect(journal.journaledSlotCount <= min(scenario.draftCount, scenario.capacity))

          // Fail-closed: nested verify while active must throw.
          #expect(throws: CoreFailure.self) {
            _ = try candidate.updateForVerify(keys: nextK, values: nextV)
          }

          try candidate.commitVerify(acceptedDrafts: accepted, includesAnchor: false)
          #expect(candidate.activeUndoJournal == nil)

          // Exact metadata & bit-exact content match immediately after rollback.
          #expect(candidate.absoluteEnd == truth.absoluteEnd, "\(scenario.name) a=\(accepted) absoluteEnd mismatch")
          #expect(candidate.validCount == truth.validCount, "\(scenario.name) a=\(accepted) validCount mismatch")
          #expect(candidate.writeCursor == truth.writeCursor, "\(scenario.name) a=\(accepted) writeCursor mismatch")

          let cChrono = try #require(candidate.chronologicalKeysValuesAndPositions())
          let tChrono = try #require(truth.chronologicalKeysValuesAndPositions())
          #expect(cChrono.keys.asArray(Float.self) == tChrono.keys.asArray(Float.self), "\(scenario.name) a=\(accepted) K mismatch")
          #expect(cChrono.values.asArray(Float.self) == tChrono.values.asArray(Float.self), "\(scenario.name) a=\(accepted) V mismatch")
          #expect(cChrono.positions.asArray(Int32.self) == tChrono.positions.asArray(Int32.self), "\(scenario.name) a=\(accepted) positions mismatch")

          // Continuing normal decode after rollback must stay bit-exact too.
          let cNext = candidate.updateForPass2(keys: nextK, values: nextV)
          let tNext = truth.updateForPass2(keys: nextK, values: nextV)
          #expect(cNext.keys.asArray(Float.self) == tNext.keys.asArray(Float.self))
          #expect(cNext.values.asArray(Float.self) == tNext.values.asArray(Float.self))
          #expect(cNext.positions.asArray(Int32.self) == tNext.positions.asArray(Int32.self))
        }
      }

      // Fail-closed commit without active journal and out-of-range keptTokens.
      let cache = Glm54HybridLocalWindowCache(capacity: 8)
      #expect(throws: CoreFailure.self) { try cache.commitVerify(keptTokens: 0) }
      let v = Self.deterministicTensor("undo.bounds", [1, 1, 3, 4])
      _ = try cache.updateForVerify(keys: v, values: v)
      #expect(throws: CoreFailure.self) { try cache.commitVerify(keptTokens: 4) }
      #expect(throws: CoreFailure.self) { try cache.commitVerify(keptTokens: -1) }
      try cache.commitVerify(keptTokens: 2)
      #expect(cache.absoluteEnd == 2 && cache.validCount == 2 && cache.writeCursor == 2)
    }
  }

  // MARK: - 5. Selection Epoch, Loop Topology, and Exact Memory Pricing

  @Test func selectionEpochRefusesStaleEpochsMismatchedRangesAndReleasesAfterPass2() throws {
    try Self.onCPU {
      let epoch = Glm54SelectionEpoch(epochID: 42)
      let ids = MLXArray([Int32(0), 1, 2, 3, 4, 5], [1, 1, 3, 2])

      // Rejects wrong epoch on record.
      #expect(throws: Glm54SelectionEpoch.Error.epochMismatch(expected: 42, actual: 41)) {
        try epoch.record(physicalLayer: 26, queryRange: 10 ..< 13, indices: ids, epochID: 41)
      }
      // Rejects query shape mismatch.
      #expect(throws: Glm54SelectionEpoch.Error.invalidSelectionShape(expectedQueryCount: 4, actualShape: [1, 1, 3, 2])) {
        try epoch.record(physicalLayer: 26, queryRange: 10 ..< 14, indices: ids, epochID: 42)
      }

      // Valid Pass-1 record.
      try epoch.record(physicalLayer: 26, queryRange: 10 ..< 13, indices: ids, epochID: 42)
      #expect(epoch.entryCount == 1)
      #expect(epoch.retainedBytes == UInt64(ids.nbytes))

      // Duplicate record rejected.
      #expect(throws: Glm54SelectionEpoch.Error.duplicateRecord(physicalLayer: 26, queryRange: 10 ..< 13)) {
        try epoch.record(physicalLayer: 26, queryRange: 10 ..< 13, indices: ids, epochID: 42)
      }
      // Stale epoch on consume rejected.
      #expect(throws: Glm54SelectionEpoch.Error.epochMismatch(expected: 42, actual: 99)) {
        _ = try epoch.consume(physicalLayer: 26, queryRange: 10 ..< 13, epochID: 99)
      }
      // Mismatched query range on consume rejected.
      #expect(throws: Glm54SelectionEpoch.Error.missingSelection(physicalLayer: 26, queryRange: 10 ..< 12)) {
        _ = try epoch.consume(physicalLayer: 26, queryRange: 10 ..< 12, epochID: 42)
      }

      // Pass-2 group consumers (layers 26, 27, 28, 29) all consume producer layer 26.
      let topology = Glm54LoopTopology.glm54Default
      let pass2Group = topology.logicalVisits.filter { $0.passIndex == 1 && (26 ..< 30).contains($0.physicalLayer) }
      #expect(pass2Group.count == 4)
      for visit in pass2Group {
        #expect(visit.indexerMode == .bypass && visit.selectionProducerLayer == 26)
        let consumed = try epoch.consume(for: visit, queryRange: 10 ..< 13, epochID: 42)
        #expect(consumed.asArray(Int32.self) == ids.asArray(Int32.self))
      }
      #expect(epoch.consumptionCount(physicalLayer: 26, queryRange: 10 ..< 13) == 4)

      // Release after Pass 2 frees all entries and refuses further access.
      epoch.releaseAfterPass2()
      #expect(epoch.isReleased && epoch.entryCount == 0 && epoch.retainedBytes == 0)
      #expect(throws: Glm54SelectionEpoch.Error.released(epochID: 42)) {
        _ = try epoch.consume(physicalLayer: 26, queryRange: 10 ..< 13, epochID: 42)
      }
    }
  }

  @Test func loopTopologyAndMemoryPricingMatchExactFormulas() throws {
    let topology = Glm54LoopTopology.glm54Default
    #expect(topology.physicalLayers == 78)
    #expect(topology.loopRange == 26 ..< 54)
    #expect(topology.loopPasses == 2)
    #expect(topology.localWindowSize == 128)
    #expect(topology.sparseTopK == 2048)
    #expect(topology.preludeLayerCount == 26)
    #expect(topology.loopPhysicalLayerCount == 28)
    #expect(topology.loopLogicalVisitCount == 56)
    #expect(topology.codaLayerCount == 24)
    #expect(topology.logicalLayerCount == 106)
    #expect(topology.fullIndexerCount == 21) // 2 standalone + 6 prelude + 7 pass-1 loop + 6 coda
    #expect(topology.bypassVisitCount == 28)
    #expect(topology.pass2LocalWindowCount == 28)

    // Verify standalone 0, 1 and groups of 4.
    #expect(topology.logicalVisits[0].indexerMode == .full)
    #expect(topology.logicalVisits[1].indexerMode == .full)
    #expect(topology.logicalVisits[2].indexerMode == .full)
    #expect(topology.logicalVisits[3].indexerMode == .shared)
    #expect(topology.logicalVisits[26].physicalLayer == 26 && topology.logicalVisits[26].passIndex == 0 && topology.logicalVisits[26].indexerMode == .full)
    #expect(topology.logicalVisits[54].physicalLayer == 26 && topology.logicalVisits[54].passIndex == 1 && topology.logicalVisits[54].indexerMode == .bypass)
    #expect(topology.logicalVisits[82].physicalLayer == 54 && topology.logicalVisits[82].segment == .coda && topology.logicalVisits[82].indexerMode == .full)

    // Exact pricing check: M_live(T) = sum_i [T*g_i + min(T, W_i)*l_i], M_ckpt(p) = sum_i [min(p, W_i)*l_i].
    let pricing = try Glm54LoopKVMemoryModel.mlaDSA(
      topology: topology,
      kvLoraRank: 512,
      qkRopeHeadDim: 64,
      indexHeadDim: 128,
      elementBytes: 2
    )
    let sharedG: UInt64 = UInt64(512 + 64) * 2        // 1,152 B/tok
    let fullG: UInt64 = UInt64(512 + 64 + 128) * 2    // 1,408 B/tok
    let expectedSumG: UInt64 = 21 * fullG + 57 * sharedG
    let expectedSumL: UInt64 = 28 * sharedG

    #expect(pricing.liveBytes(contextLength: 0) == 0)
    #expect(pricing.liveBytes(contextLength: 64) == 64 * expectedSumG + 64 * expectedSumL)
    #expect(pricing.liveBytes(contextLength: 128) == 128 * expectedSumG + 128 * expectedSumL)
    #expect(pricing.liveBytes(contextLength: 100_000) == 100_000 * expectedSumG + 128 * expectedSumL)

    // Interior checkpoint incremental cost copies ZERO global bytes and saturates at W = 128.
    #expect(pricing.interiorCheckpointBytes(at: 0) == 0)
    #expect(pricing.interiorCheckpointBytes(at: 64) == 64 * expectedSumL)
    #expect(pricing.interiorCheckpointBytes(at: 128) == 128 * expectedSumL)
    #expect(pricing.interiorCheckpointBytes(at: 100_000) == 128 * expectedSumL)
    #expect(pricing.totalInteriorCheckpointBytes(at: [64, 512, 4096]) == (64 + 128 + 128) * expectedSumL)
  }

  // MARK: - 6. LoopSpeculationPolicy Enforcement

  @Test func loopSpeculationPolicyEnforcesFailClosedAdmissionAndDraftBehavior() throws {
    // Default gated 2-pass configuration (GLM-5.4) defaults to `.promptLookupOnly`.
    let glm54Default = try NativeDorySelfSpeculation.Configuration.forGatedTwoPassLoop()
    #expect(glm54Default.policy == .promptLookupOnly)
    #expect(!glm54Default.permitsReducedDepthSelfSpeculation)
    #expect(throws: CoreFailure.self) {
      try glm54Default.validateReducedDepthSelfSpeculation()
    }
    #expect(throws: CoreFailure.self) {
      _ = try NativeDorySelfSpeculation.draftReducedDepth(history: [1, 2], configuration: glm54Default, oneLoop: { _ in 9 })
    }

    // `.selfSpecExact` refuses `.lastLoop` and admits `.perLoop`.
    #expect(throws: CoreFailure.self) {
      _ = try NativeDorySelfSpeculation.Configuration(
        verifyLoops: 2, maximumDraft: 4, promptLookupMinimum: 2, kvMode: .lastLoop, policy: .selfSpecExact)
    }
    let exactPerLoop = try NativeDorySelfSpeculation.Configuration(
      verifyLoops: 2, maximumDraft: 4, promptLookupMinimum: 2, kvMode: .perLoop, policy: .selfSpecExact)
    #expect(exactPerLoop.permitsReducedDepthSelfSpeculation)
    try exactPerLoop.validateReducedDepthSelfSpeculation()

    // `.promptLookupOnly` even with `.perLoop` refuses reduced-depth self-speculation and never calls `oneLoop`.
    let lookupPerLoop = try NativeDorySelfSpeculation.Configuration(
      verifyLoops: 2, maximumDraft: 4, promptLookupMinimum: 2, kvMode: .perLoop, policy: .promptLookupOnly)
    #expect(!lookupPerLoop.permitsReducedDepthSelfSpeculation)
    #expect(throws: CoreFailure.self) { try lookupPerLoop.validateReducedDepthSelfSpeculation() }

    final class Counter: @unchecked Sendable { var value = 0 }
    let oneLoopCalls = Counter()
    let lookupHit = NativeDorySelfSpeculation.draft(
      prompt: [1, 2, 3, 4, 5], history: [2, 3], configuration: lookupPerLoop,
      oneLoop: { _ in oneLoopCalls.value += 1; return 99 })
    #expect(lookupHit.source == .promptLookup && lookupHit.tokens == [4, 5])
    #expect(oneLoopCalls.value == 0)

    let lookupMiss = NativeDorySelfSpeculation.draft(
      prompt: [1, 2, 3], history: [8, 9], configuration: lookupPerLoop,
      oneLoop: { _ in oneLoopCalls.value += 1; return 99 })
    #expect(lookupMiss.source == .promptLookup && lookupMiss.tokens.isEmpty)
    #expect(oneLoopCalls.value == 0, "promptLookupOnly must never invoke reduced-depth oneLoop")

    // `.disabled` refuses reduced-depth self-speculation and emits empty drafts without calling promptLookup or oneLoop.
    let disabled = try NativeDorySelfSpeculation.Configuration(
      verifyLoops: 2, maximumDraft: 4, promptLookupMinimum: 2, kvMode: .perLoop, policy: .disabled)
    #expect(!disabled.permitsReducedDepthSelfSpeculation)
    #expect(throws: CoreFailure.self) { try disabled.validateReducedDepthSelfSpeculation() }
    let disabledDraft = NativeDorySelfSpeculation.draft(
      prompt: [1, 2, 3, 4, 5], history: [2, 3], configuration: disabled,
      oneLoop: { _ in oneLoopCalls.value += 1; return 99 })
    #expect(disabledDraft.source == .disabled && disabledDraft.tokens.isEmpty)
    #expect(oneLoopCalls.value == 0)

    // Session under `.disabled` and `.promptLookupOnly` matches plain decoding exactly without oneLoop calls.
    let target: @Sendable ([Int]) -> Int = { ($0.reduce(0, +) * 7 + 3) % 97 }
    let baseline = NativeDorySelfSpeculation.plain(history: [7, 8], count: 10, target: target)
    var disabledSession = NativeDorySelfSpeculation.Session(
      configuration: disabled, prompt: [7, 8, 9, 10, 11], history: [7, 8],
      target: target, oneLoop: { _ in oneLoopCalls.value += 1; return 0 })
    #expect(disabledSession.generate(10) == baseline)
    #expect(disabledSession.draftedTokens == 0 && disabledSession.verifyPasses == 10)
    #expect(oneLoopCalls.value == 0)

    var lookupSession = NativeDorySelfSpeculation.Session(
      configuration: lookupPerLoop, prompt: [7, 8, 9, 10, 11], history: [7, 8],
      target: target, oneLoop: { _ in oneLoopCalls.value += 1; return 0 })
    #expect(lookupSession.generate(10) == baseline)
    #expect(oneLoopCalls.value == 0)
  }
}
