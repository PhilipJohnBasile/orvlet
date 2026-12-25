import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

@Suite("Metal Kernel Upgrades Parity", .serialized)
struct MetalKernelUpgradesTests {
  private func maxAbsError(_ a: MLXArray, _ b: MLXArray) -> Float {
    let diff = abs(a.asType(.float32) - b.asType(.float32)).max()
    eval(diff)
    return diff.item(Float.self)
  }

  private func randomTensor(_ shape: [Int], dtype: DType = .float16, seed: UInt64) -> MLXArray {
    MLXRandom.seed(seed)
    let out = MLXRandom.normal(shape, dtype: .float32).asType(dtype)
    eval(out)
    return out
  }

  // MARK: - 1. Fused Multi-Query Row-Exact SDPA Kernel

  @Test("Fused Multi-Query Row-Exact SDPA matches serial Q=1 SDPA across Q=2,4,8,16 and headDim=64,128,256")
  func fusedMultiQueryRowExactSDPAParity() {
    let previous = NativeRowExactMultiQuerySDPA.isEnabled
    NativeRowExactMultiQuerySDPA.isEnabled = true
    defer { NativeRowExactMultiQuerySDPA.isEnabled = previous }
    let configs: [(q: Int, headDim: Int, qHeads: Int, kvHeads: Int, prefixLen: Int)] = [
      (2, 64, 8, 8, 37),
      (4, 128, 16, 4, 73),
      (8, 128, 32, 4, 128),
      (16, 256, 16, 2, 64),
    ]

    for (idx, cfg) in configs.enumerated() {
      let scale = 1.0 / sqrt(Float(cfg.headDim))
      let prefixQ = randomTensor([1, cfg.qHeads, cfg.prefixLen, cfg.headDim], dtype: .float16, seed: UInt64(100 + idx * 10))
      let prefixK = randomTensor([1, cfg.kvHeads, cfg.prefixLen, cfg.headDim], dtype: .float16, seed: UInt64(101 + idx * 10))
      let prefixV = randomTensor([1, cfg.kvHeads, cfg.prefixLen, cfg.headDim], dtype: .float16, seed: UInt64(102 + idx * 10))

      let verifyQ = randomTensor([1, cfg.qHeads, cfg.q, cfg.headDim], dtype: .float16, seed: UInt64(103 + idx * 10))
      let verifyK = randomTensor([1, cfg.kvHeads, cfg.q, cfg.headDim], dtype: .float16, seed: UInt64(104 + idx * 10))
      let verifyV = randomTensor([1, cfg.kvHeads, cfg.q, cfg.headDim], dtype: .float16, seed: UInt64(105 + idx * 10))

      let fusedCache = NativeRowExactAttentionCache(KVCacheSimple())
      _ = fusedCache.updateAndAttend(queries: prefixQ, keys: prefixK, values: prefixV, scale: scale, mask: .causal)
      let fusedOut = fusedCache.updateAndAttend(queries: verifyQ, keys: verifyK, values: verifyV, scale: scale, mask: .causal)
      eval(fusedOut)

      let serialCache = NativeRowExactAttentionCache(KVCacheSimple())
      _ = serialCache.updateAndAttend(queries: prefixQ, keys: prefixK, values: prefixV, scale: scale, mask: .causal)
      var serialSlices: [MLXArray] = []
      for r in 0 ..< cfg.q {
        let qSlice = verifyQ[0..., 0..., r ..< (r + 1), 0...]
        let kSlice = verifyK[0..., 0..., r ..< (r + 1), 0...]
        let vSlice = verifyV[0..., 0..., r ..< (r + 1), 0...]
        serialSlices.append(
          serialCache.updateAndAttend(queries: qSlice, keys: kSlice, values: vSlice, scale: scale, mask: .none)
        )
      }
      let serialOut = concatenated(serialSlices, axis: 2)
      eval(serialOut)

      let err = maxAbsError(fusedOut, serialOut)
      #expect(err <= 1e-3, "Config \(cfg) maxAbsError=\(err)")
    }
  }

  @Test("MLXRowBatchAttentionCache and NativeDraftTreeCacheView use fused multi-query SDPA with exact parity")
  func rowBatchAndDraftTreeFusedMultiQueryParity() {
    let previous = NativeRowExactMultiQuerySDPA.isEnabled
    NativeRowExactMultiQuerySDPA.isEnabled = true
    defer { NativeRowExactMultiQuerySDPA.isEnabled = previous }
    let qHeads = 8
    let kvHeads = 2
    let headDim = 128
    let scale = 1.0 / sqrt(Float(headDim))

    let prefixQ = randomTensor([1, qHeads, 24, headDim], dtype: .float16, seed: 201)
    let prefixK = randomTensor([1, kvHeads, 24, headDim], dtype: .float16, seed: 202)
    let prefixV = randomTensor([1, kvHeads, 24, headDim], dtype: .float16, seed: 203)

    let verifyQ = randomTensor([1, qHeads, 4, headDim], dtype: .float16, seed: 204)
    let verifyK = randomTensor([1, kvHeads, 4, headDim], dtype: .float16, seed: 205)
    let verifyV = randomTensor([1, kvHeads, 4, headDim], dtype: .float16, seed: 206)

    // 1. MLXRowBatchAttentionCache parity against step-by-step Q=1
    let rowBatchCache = MLXRowBatchAttentionCache(caches: [KVCacheSimple()])
    _ = rowBatchCache.updateAndAttend(queries: prefixQ, keys: prefixK, values: prefixV, scale: scale, mask: .causal)
    let rowBatchOut = rowBatchCache.updateAndAttend(queries: verifyQ, keys: verifyK, values: verifyV, scale: scale, mask: .causal)
    eval(rowBatchOut)

    let refRowCache = MLXRowBatchAttentionCache(caches: [KVCacheSimple()])
    _ = refRowCache.updateAndAttend(queries: prefixQ, keys: prefixK, values: prefixV, scale: scale, mask: .causal)
    var refSlices: [MLXArray] = []
    for r in 0 ..< 4 {
      refSlices.append(
        refRowCache.updateAndAttend(
          queries: verifyQ[0..., 0..., r ..< (r + 1), 0...],
          keys: verifyK[0..., 0..., r ..< (r + 1), 0...],
          values: verifyV[0..., 0..., r ..< (r + 1), 0...],
          scale: scale,
          mask: .none
        )
      )
    }
    let refRowOut = concatenated(refSlices, axis: 2)
    eval(refRowOut)
    #expect(maxAbsError(rowBatchOut, refRowOut) <= 1e-3)

    // 2. NativeDraftTreeCacheView with branching tree visibility
    let baseInner = KVCacheSimple()
    let baseCache = NativeRowExactAttentionCache(baseInner)
    _ = baseCache.updateAndAttend(queries: prefixQ, keys: prefixK, values: prefixV, scale: scale, mask: .causal)
    let visible = [
      [0],
      [0, 1],
      [0, 2],
      [0, 1, 3],
    ]
    let positions = MLXArray([Int32(24), 25, 25, 26])
    let dummyMask = MLXArray.zeros([4, 28], dtype: .float16)
    let treeView = NativeDraftTreeCacheView(
      baseInner, positions: positions, mask: dummyMask, perTokenAttention: true, visible: visible
    )
    let treeOut = treeView.updateAndAttend(queries: verifyQ, keys: verifyK, values: verifyV, scale: scale, mask: .causal)
    eval(treeOut)

    // Compare against explicit gather per tree node
    guard let fullK = treeView.state.first, let fullV = treeView.state.last else {
      Issue.record("Missing treeView KV state")
      return
    }
    for (r, slots) in visible.enumerated() {
      let indices = MLXArray((Array(0 ..< 24) + slots.map { 24 + $0 }).map(Int32.init))
      let kVis = take(fullK, indices, axis: 2)
      let vVis = take(fullV, indices, axis: 2)
      let qRow = verifyQ[0..., 0..., r ..< (r + 1), 0...]
      let refNode = MLXFast.scaledDotProductAttention(queries: qRow, keys: kVis, values: vVis, scale: scale, mask: .none)
      let treeNode = treeOut[0..., 0..., r ..< (r + 1), 0...]
      eval(refNode, treeNode)
      #expect(maxAbsError(treeNode, refNode) <= 1e-3)
    }
  }

  // MARK: - 2. Fused Int8 headDim=256 MMA + Multi-Query (Q=1..4) + Fused Int4 KV

  @Test("Fused Int8 KV Attention supports headDim=256 MMA and Q=1..4 multi-query verify")
  func fusedInt8HeadDim256AndMultiQueryVerifyParity() {
    let qHeads = 8
    let kvHeads = 2
    let headDim = 256
    let groupSize = 64
    let scale = 1.0 / sqrt(Float(headDim))

    let geo = NativeFusedInt8KVAttention.geometry(
      headDim: headDim, group: groupSize, queryHeads: qHeads, kvHeads: kvHeads, bits: 8, queryRows: 1
    )
    #expect(geo != nil)

    let prefixQ = randomTensor([1, qHeads, 44, headDim], dtype: .float16, seed: 301)
    let prefixK = randomTensor([1, kvHeads, 44, headDim], dtype: .float16, seed: 302)
    let prefixV = randomTensor([1, kvHeads, 44, headDim], dtype: .float16, seed: 303)

    let verifyQ = randomTensor([1, qHeads, 4, headDim], dtype: .float16, seed: 304)
    let verifyK = randomTensor([1, kvHeads, 4, headDim], dtype: .float16, seed: 305)
    let verifyV = randomTensor([1, kvHeads, 4, headDim], dtype: .float16, seed: 306)

    let int8Cache = NativeFusedInt8KVCache(groupSize: groupSize, bits: 8)
    _ = int8Cache.updateAndAttend(queries: prefixQ, keys: prefixK, values: prefixV, scale: scale, mask: .causal)
    let verifyOut = int8Cache.updateAndAttend(queries: verifyQ, keys: verifyK, values: verifyV, scale: scale, mask: .causal)
    eval(verifyOut)

    // Compare against dequantized QuantizedKVCache reference
    let refQuantCache = QuantizedKVCache(groupSize: groupSize, bits: 8)
    _ = refQuantCache.updateQuantized(keys: prefixK, values: prefixV)
    let (qK, qV) = refQuantCache.updateQuantized(keys: verifyK, values: verifyV)
    let deqK = dequantized(qK.0, scales: qK.1, biases: qK.2, groupSize: groupSize, bits: 8)
    let deqV = dequantized(qV.0, scales: qV.1, biases: qV.2, groupSize: groupSize, bits: 8)

    for r in 0 ..< 4 {
      let visibleEnd = 44 + r + 1
      let refRow = MLXFast.scaledDotProductAttention(
        queries: verifyQ[0..., 0..., r ..< (r + 1), 0...],
        keys: deqK[0..., 0..., 0 ..< visibleEnd, 0...],
        values: deqV[0..., 0..., 0 ..< visibleEnd, 0...],
        scale: scale,
        mask: .none
      )
      let gotRow = verifyOut[0..., 0..., r ..< (r + 1), 0...]
      eval(refRow, gotRow)
      #expect(maxAbsError(gotRow, refRow) <= 2e-3, "Int8 headDim=256 row \(r) error too large")
    }

    // Verify single-token Q=1 headDim=256 MMA decode step
    let stepQ = randomTensor([1, qHeads, 1, headDim], dtype: .float16, seed: 307)
    let stepK = randomTensor([1, kvHeads, 1, headDim], dtype: .float16, seed: 308)
    let stepV = randomTensor([1, kvHeads, 1, headDim], dtype: .float16, seed: 309)
    let stepOut = int8Cache.updateAndAttend(queries: stepQ, keys: stepK, values: stepV, scale: scale, mask: .none)
    let (sqK, sqV) = refQuantCache.updateQuantized(keys: stepK, values: stepV)
    let refStepOut = MLXFast.scaledDotProductAttention(
      queries: stepQ,
      keys: dequantized(sqK.0, scales: sqK.1, biases: sqK.2, groupSize: groupSize, bits: 8)[0..., 0..., 0 ..< 49, 0...],
      values: dequantized(sqV.0, scales: sqV.1, biases: sqV.2, groupSize: groupSize, bits: 8)[0..., 0..., 0 ..< 49, 0...],
      scale: scale,
      mask: .none
    )
    eval(stepOut, refStepOut)
    #expect(maxAbsError(stepOut, refStepOut) <= 2e-3)
  }

  @Test("Fused Int4 KV Attention matches dequantized 4-bit reference for Q=1 and Q=4")
  func fusedInt4KVAttentionParity() {
    let qHeads = 8
    let kvHeads = 2
    let headDim = 128
    let groupSize = 64
    let scale = 1.0 / sqrt(Float(headDim))

    let prefixQ = randomTensor([1, qHeads, 32, headDim], dtype: .float16, seed: 401)
    let prefixK = randomTensor([1, kvHeads, 32, headDim], dtype: .float16, seed: 402)
    let prefixV = randomTensor([1, kvHeads, 32, headDim], dtype: .float16, seed: 403)

    let stepQ = randomTensor([1, qHeads, 1, headDim], dtype: .float16, seed: 404)
    let stepK = randomTensor([1, kvHeads, 1, headDim], dtype: .float16, seed: 405)
    let stepV = randomTensor([1, kvHeads, 1, headDim], dtype: .float16, seed: 406)

    let verifyQ = randomTensor([1, qHeads, 4, headDim], dtype: .float16, seed: 407)
    let verifyK = randomTensor([1, kvHeads, 4, headDim], dtype: .float16, seed: 408)
    let verifyV = randomTensor([1, kvHeads, 4, headDim], dtype: .float16, seed: 409)

    let int4Cache = NativeFusedInt4KVCache(groupSize: groupSize, bits: 4)
    _ = int4Cache.updateAndAttend(queries: prefixQ, keys: prefixK, values: prefixV, scale: scale, mask: .causal)
    let stepOut = int4Cache.updateAndAttend(queries: stepQ, keys: stepK, values: stepV, scale: scale, mask: .none)
    let verifyOut = int4Cache.updateAndAttend(queries: verifyQ, keys: verifyK, values: verifyV, scale: scale, mask: .causal)
    eval(stepOut, verifyOut)

    let refCache = QuantizedKVCache(groupSize: groupSize, bits: 4)
    _ = refCache.updateQuantized(keys: prefixK, values: prefixV)
    let (sk, sv) = refCache.updateQuantized(keys: stepK, values: stepV)
    let refStepOut = MLXFast.scaledDotProductAttention(
      queries: stepQ,
      keys: dequantized(sk.0, scales: sk.1, biases: sk.2, groupSize: groupSize, bits: 4)[0..., 0..., 0 ..< 33, 0...],
      values: dequantized(sv.0, scales: sv.1, biases: sv.2, groupSize: groupSize, bits: 4)[0..., 0..., 0 ..< 33, 0...],
      scale: scale,
      mask: .none
    )
    eval(refStepOut)
    #expect(maxAbsError(stepOut, refStepOut) <= 2e-3)

    let (vk, vv) = refCache.updateQuantized(keys: verifyK, values: verifyV)
    let deqK = dequantized(vk.0, scales: vk.1, biases: vk.2, groupSize: groupSize, bits: 4)
    let deqV = dequantized(vv.0, scales: vv.1, biases: vv.2, groupSize: groupSize, bits: 4)
    for r in 0 ..< 4 {
      let visibleEnd = 33 + r + 1
      let refRow = MLXFast.scaledDotProductAttention(
        queries: verifyQ[0..., 0..., r ..< (r + 1), 0...],
        keys: deqK[0..., 0..., 0 ..< visibleEnd, 0...],
        values: deqV[0..., 0..., 0 ..< visibleEnd, 0...],
        scale: scale,
        mask: .none
      )
      let gotRow = verifyOut[0..., 0..., r ..< (r + 1), 0...]
      eval(refRow, gotRow)
      #expect(maxAbsError(gotRow, refRow) <= 2e-3)
    }
  }

  // MARK: - 3. Paged KV Multi-Query Direct Attention

  @Test("LabPagedKVCache direct multi-query attention matches gathered SDPA across Q=1,2,4,8 and sliding window")
  func pagedKVMultiQueryDirectAttentionParity() {
    let qHeads = 8
    let kvHeads = 2
    let headDim = 128
    let scale = 1.0 / sqrt(Float(headDim))

    let prefixQ = randomTensor([1, qHeads, 40, headDim], dtype: .float16, seed: 501)
    let prefixK = randomTensor([1, kvHeads, 40, headDim], dtype: .float16, seed: 502)
    let prefixV = randomTensor([1, kvHeads, 40, headDim], dtype: .float16, seed: 503)

    for qLen in [1, 2, 4, 8] {
      let verifyQ = randomTensor([1, qHeads, qLen, headDim], dtype: .float16, seed: UInt64(510 + qLen))
      let verifyK = randomTensor([1, kvHeads, qLen, headDim], dtype: .float16, seed: UInt64(520 + qLen))
      let verifyV = randomTensor([1, kvHeads, qLen, headDim], dtype: .float16, seed: UInt64(530 + qLen))

      let pagedCache = LabPagedKVCache()
      _ = pagedCache.updateAndAttend(queries: prefixQ, keys: prefixK, values: prefixV, scale: scale, mask: .causal)
      let maskMode = pagedCache.makeMask(n: qLen, windowSize: nil, returnArray: false)
      let pagedOut = pagedCache.updateAndAttend(queries: verifyQ, keys: verifyK, values: verifyV, scale: scale, mask: maskMode)
      eval(pagedOut)

      let dense = pagedCache.denseState
      guard dense.count == 2 else {
        Issue.record("Expected dense KV state")
        return
      }
      let fullK = dense[0], fullV = dense[1]
      for r in 0 ..< qLen {
        let visibleEnd = 40 + r + 1
        let refRow = MLXFast.scaledDotProductAttention(
          queries: verifyQ[0..., 0..., r ..< (r + 1), 0...],
          keys: fullK[0..., 0..., 0 ..< visibleEnd, 0...],
          values: fullV[0..., 0..., 0 ..< visibleEnd, 0...],
          scale: scale,
          mask: .none
        )
        let gotRow = pagedOut[0..., 0..., r ..< (r + 1), 0...]
        eval(refRow, gotRow)
        #expect(maxAbsError(gotRow, refRow) <= 1e-3, "Paged Q=\(qLen) row \(r) mismatch")
      }
    }

    // Sliding window test with Q=4
    let window = 12
    let swaCache = LabPagedKVCache()
    _ = swaCache.updateAndAttend(queries: prefixQ, keys: prefixK, values: prefixV, scale: scale, mask: .causal)
    let swaQ = randomTensor([1, qHeads, 4, headDim], dtype: .float16, seed: 550)
    let swaK = randomTensor([1, kvHeads, 4, headDim], dtype: .float16, seed: 551)
    let swaV = randomTensor([1, kvHeads, 4, headDim], dtype: .float16, seed: 552)
    let swaMask = swaCache.makeMask(n: 4, windowSize: window, returnArray: false)
    let swaOut = swaCache.updateAndAttend(queries: swaQ, keys: swaK, values: swaV, scale: scale, mask: swaMask)
    eval(swaOut)

    let denseSWA = swaCache.denseState
    if denseSWA.count == 2 {
      let fullK = denseSWA[0], fullV = denseSWA[1]
      for r in 0 ..< 4 {
        let qPos = 40 + r
        let start = max(0, qPos - window + 1)
        let end = qPos + 1
        let refRow = MLXFast.scaledDotProductAttention(
          queries: swaQ[0..., 0..., r ..< (r + 1), 0...],
          keys: fullK[0..., 0..., start ..< end, 0...],
          values: fullV[0..., 0..., start ..< end, 0...],
          scale: scale,
          mask: .none
        )
        let gotRow = swaOut[0..., 0..., r ..< (r + 1), 0...]
        eval(refRow, gotRow)
        #expect(maxAbsError(gotRow, refRow) <= 1e-3)
      }
    }
  }

  // MARK: - 4. Default MMA Prefill & Single-Sort MoE Packing

  @Test("NativeNaiveN05PrefillAttention defaults to MMA v3/v2 and matches MLXFast.scaledDotProductAttention")
  func mmaPrefillDefaultAndAutotuneParity() throws {
    let qHeads = 8
    let kvHeads = 2
    let n = 48
    let d = 128
    let scale = 1.0 / sqrt(Float(d))

    let q = randomTensor([1, qHeads, n, d], dtype: .float16, seed: 601)
    let k = randomTensor([1, kvHeads, n, d], dtype: .float16, seed: 602)
    let v = randomTensor([1, kvHeads, n, d], dtype: .float16, seed: 603)
    let rowIdx = MLXArray(0 ..< n).reshaped([n, 1])
    let colIdx = MLXArray(0 ..< n).reshaped([1, n])
    let allowed = (colIdx .<= rowIdx).reshaped([1, n, n])
    let layout = NativeNaiveN05Math.MaskLayout(queryOffset: 0, keyOffset: 0, window: nil)

    let mmaOut = try #require(NativeNaiveN05PrefillAttention.attention(
      query: q, key: k, value: v, allowed: allowed, sink: nil, valueScale: nil, layout: layout
    ))
    let refOut = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: .causal)
    eval(mmaOut, refOut)
    #expect(maxAbsError(mmaOut, refOut) <= 2e-3)

    // Autotune returns a valid MMA variant
    let mode = NativeNaiveN05PrefillAttention.autotune(
      query: q, key: k, value: v, allowed: allowed, sink: nil, valueScale: nil, layout: layout
    )
    #expect(["v2", "v3", "v2_8", "v1"].contains(mode))

    // Single-sort MoE packing is opt-in (default off per specs/orvlet-engine-single-sort-moe-row3247.md)
    #expect(NativeMoEPrefillPacking.resolveEnabled(environment: [:]) == false)
    #expect(NativeMoEPrefillPacking.resolveEnabled(environment: ["ORVLET_ENGINE_SINGLE_SORT_MOE": "0"]) == false)
    #expect(NativeMoEPrefillPacking.resolveEnabled(environment: ["ORVLET_ENGINE_SINGLE_SORT_MOE": "false"]) == false)
    #expect(NativeMoEPrefillPacking.resolveEnabled(environment: ["ORVLET_ENGINE_SINGLE_SORT_MOE": "yes"]) == false)
    #expect(NativeMoEPrefillPacking.resolveEnabled(environment: ["ORVLET_ENGINE_SINGLE_SORT_MOE": "1"]) == true)
    #expect(NativeMoEPrefillPacking.resolveEnabled(environment: ["ORVLET_ENGINE_SINGLE_SORT_MOE": "true"]) == true)
    #expect(NativeMoEPrefillPacking.enabled == NativeMoEPrefillPacking.resolveEnabled())
  }

  // MARK: - 5. MegakernelDecode Pre-Normalized Kernels & Flint Persistent Control

  @Test("MegakernelDecode pre-normalized qkvRope and gateUpSwiglu match fused normQKVRope and normGateUpSwiglu")
  func megakernelDecodePreNormalizedParity() throws {
    let hidden = 64
    let qHeads = 4
    let kvHeads = 2
    let headDim = 64
    let intermediate = 128
    let groupSize = 64
    let eps: Float = 1e-6

    let x = randomTensor([1, 1, hidden], dtype: .float16, seed: 701)
    let normW = randomTensor([hidden], dtype: .float16, seed: 702)
    let qNormW = randomTensor([headDim], dtype: .float16, seed: 703)
    let kNormW = randomTensor([headDim], dtype: .float16, seed: 704)

    func makeQuantProj(outDim: Int, inDim: Int, seed: UInt64) -> MegakernelDecode.QuantizedProjection {
      let w = randomTensor([outDim, inDim], dtype: .float16, seed: seed)
      let (wq, scales, biases) = quantized(w, groupSize: groupSize, bits: 4)
      let unwrappedBiases = biases ?? MLXArray.zeros(scales.shape, dtype: scales.dtype)
      eval(wq, scales, unwrappedBiases)
      return MegakernelDecode.QuantizedProjection(
        weight: wq, scales: scales, biases: unwrappedBiases, groupSize: groupSize, bits: 4,
        inputWidth: inDim, outputWidth: outDim
      )
    }

    let qProj = makeQuantProj(outDim: qHeads * headDim, inDim: hidden, seed: 705)
    let kProj = makeQuantProj(outDim: kvHeads * headDim, inDim: hidden, seed: 706)
    let vProj = makeQuantProj(outDim: kvHeads * headDim, inDim: hidden, seed: 707)
    let offsets = MLXArray([Int32(7)])

    let geometry = MegakernelDecode.Geometry(
      layers: 1, hidden: hidden, heads: qHeads, kvHeads: kvHeads, headDim: headDim,
      intermediate: intermediate, rmsEps: eps, ropeBase: 10000.0, groupSize: groupSize, bits: 4
    )
    let kernels = MegakernelDecode.Kernels(geometry: geometry)

    let xNorm = MLXFast.rmsNorm(x, weight: normW, eps: eps)
    let (qPre, kPre, vPre) = kernels.qkvRope(
      xNorm, q: qProj, k: kProj, v: vProj, qNorm: qNormW, kNorm: kNormW, offset: offsets
    )
    let (qFused, kFused, vFused) = kernels.normQKVRope(
      x, norm: normW, q: qProj, k: kProj, v: vProj, qNorm: qNormW, kNorm: kNormW, offset: offsets
    )
    eval(qPre, kPre, vPre, qFused, kFused, vFused)
    #expect(maxAbsError(qPre, qFused) <= 2e-3)
    #expect(maxAbsError(kPre, kFused) <= 2e-3)
    #expect(maxAbsError(vPre, vFused) <= 2e-3)

    let gateProj = makeQuantProj(outDim: intermediate, inDim: hidden, seed: 708)
    let upProj = makeQuantProj(outDim: intermediate, inDim: hidden, seed: 709)
    let swigluPre = kernels.gateUpSwiglu(xNorm, gate: gateProj, up: upProj)
    let swigluFused = kernels.normGateUpSwiglu(x, norm: normW, gate: gateProj, up: upProj)
    eval(swigluPre, swigluFused)
    #expect(maxAbsError(swigluPre, swigluFused) <= 2e-3)

    // Verify NativeFlintMegakernel.Session pre-allocates persistent 1024-word zeroed control buffer
    let dummyRows = Array(repeating: Array(repeating: UInt32(0), count: 64), count: 50)
    let dummyGlobal = Array(repeating: false, count: NativeFlintMegakernel.layers)
    let storage = NativeFlintMegakernel.Storage(rows: dummyRows, globalLayers: dummyGlobal)
    let session = NativeFlintMegakernel.Session(storage: storage, position: 0, limit: 128)
    #expect(session.control.shape == [1024])
    #expect(session.control.dtype == .uint32)
    let controlSum = session.control.sum().item(UInt32.self)
    #expect(controlSum == 0)
  }

  @Test("NativeRowExactMultiQuerySDPA 2-pass split-K matches reference at long contexts (>= 1024 keys)")
  func splitKMultiQuerySDPALongContextParity() throws {
    let previous = NativeRowExactMultiQuerySDPA.isEnabled
    NativeRowExactMultiQuerySDPA.isEnabled = true
    defer { NativeRowExactMultiQuerySDPA.isEnabled = previous }

    let qHeads = 8
    let kvHeads = 2
    let headDim = 64
    let prefix = 1536
    let rows = 6
    let scale = 1.0 / sqrt(Float(headDim))

    let pk = randomTensor([1, kvHeads, prefix, headDim], dtype: .float16, seed: 801)
    let pv = randomTensor([1, kvHeads, prefix, headDim], dtype: .float16, seed: 802)
    let q = randomTensor([1, qHeads, rows, headDim], dtype: .float16, seed: 803)
    let k = randomTensor([1, kvHeads, rows, headDim], dtype: .float16, seed: 804)
    let v = randomTensor([1, kvHeads, rows, headDim], dtype: .float16, seed: 805)
    let fullK = concatenated([pk, k], axis: 2)
    let fullV = concatenated([pv, v], axis: 2)

    let causalOut = try #require(NativeRowExactMultiQuerySDPA.attendCausal(
      queries: q, keys: fullK, values: fullV, prefixLength: prefix, scale: scale
    ))
    var causalRefRows: [MLXArray] = []
    for r in 0 ..< rows {
      causalRefRows.append(MLXFast.scaledDotProductAttention(
        queries: q[0..., 0..., r ..< (r + 1), 0...],
        keys: fullK[0..., 0..., 0 ..< (prefix + r + 1), 0...],
        values: fullV[0..., 0..., 0 ..< (prefix + r + 1), 0...],
        scale: scale,
        mask: .none
      ))
    }
    let causalRef = concatenated(causalRefRows, axis: 2)
    eval(causalOut, causalRef)
    #expect(maxAbsError(causalOut, causalRef) <= 1e-3)

    // Tree-visible topology: root 0, branches [0,1], [0,2], [0,1,3], [0,2,4], [0,1,3,5]
    let visible: [[Int]] = [[0], [0, 1], [0, 2], [0, 1, 3], [0, 2, 4], [0, 1, 3, 5]]
    let treeOut = try #require(NativeRowExactMultiQuerySDPA.attendTreeVisible(
      queries: q, keys: fullK, values: fullV, prefixLength: prefix, visible: visible, scale: scale
    ))
    var treeRefRows: [MLXArray] = []
    for (r, path) in visible.enumerated() {
      let pathIdx = MLXArray(path.map { Int32(prefix + $0) })
      let rowK = concatenated([pk, take(fullK, pathIdx, axis: 2)], axis: 2)
      let rowV = concatenated([pv, take(fullV, pathIdx, axis: 2)], axis: 2)
      treeRefRows.append(MLXFast.scaledDotProductAttention(
        queries: q[0..., 0..., r ..< (r + 1), 0...],
        keys: rowK,
        values: rowV,
        scale: scale,
        mask: .none
      ))
    }
    let treeRef = concatenated(treeRefRows, axis: 2)
    eval(treeOut, treeRef)
    #expect(maxAbsError(treeOut, treeRef) <= 1e-3)
  }

  @Test("NativeMoEPrefillPackingPolicy admits long-context MoE prefills up to 32K tokens")
  func moePrefillPackingLongContextAdmission() {
    #expect(NativeMoEPrefillPackingPolicy.admits(
      layout: .glm5NextSwitch, enabled: true, training: false, gpu: true,
      tokens: 16_384, routes: 8, width: 2048, payloadBits: 16, uint32Indices: true
    ))
    #expect(NativeMoEPrefillPackingPolicy.admits(
      layout: .glm5NextSwitch, enabled: true, training: false, gpu: true,
      tokens: 32_768, routes: 8, width: 2048, payloadBits: 16, uint32Indices: true
    ))
    #expect(!NativeMoEPrefillPackingPolicy.admits(
      layout: .glm5NextSwitch, enabled: true, training: false, gpu: true,
      tokens: 32_769, routes: 8, width: 2048, payloadBits: 16, uint32Indices: true
    ))
  }

  @Test("NativeGLM4MoELiteModel dispatches SnapMLA attentionWithCacheUpdate and single-sort MoE packing in inference mode")
  func glm4MoELiteSnapMLAAndSingleSortMoEParity() throws {
    let configJSON = """
      {
        "model_type": "glm4_moe_lite",
        "vocab_size": 128,
        "hidden_size": 64,
        "intermediate_size": 128,
        "moe_intermediate_size": 64,
        "num_hidden_layers": 2,
        "num_attention_heads": 4,
        "num_key_value_heads": 4,
        "n_shared_experts": 1,
        "n_routed_experts": 8,
        "routed_scaling_factor": 1.8,
        "kv_lora_rank": 64,
        "q_lora_rank": 32,
        "qk_rope_head_dim": 32,
        "qk_nope_head_dim": 32,
        "v_head_dim": 32,
        "topk_method": "noaux_tc",
        "scoring_func": "sigmoid",
        "norm_topk_prob": true,
        "n_group": 1,
        "topk_group": 1,
        "num_experts_per_tok": 4,
        "moe_layer_freq": 1,
        "first_k_dense_replace": 1,
        "max_position_embeddings": 4096,
        "rms_norm_eps": 1e-5,
        "rope_theta": 10000.0,
        "rope_traditional": true,
        "attention_bias": false,
        "attention_dropout": 0.0,
        "partial_rotary_factor": 1.0,
        "tie_word_embeddings": false,
        "num_nextn_predict_layers": 0
      }
      """
    let cfg = try JSONDecoder().decode(NativeGLM4MoELiteConfiguration.self, from: Data(configJSON.utf8))
    MLXRandom.seed(3270)
    let model = NativeGLM4MoELiteModel(cfg)
    // Production inference modules default to evaluation mode (training == false).
    #expect(model.training == false)

    // Verify prefill (20 tokens * 4 routes = 80 >= 64 route pairs) engages single-sort CustomKernel when explicitly opted in,
    // and falls back to 2-argSort reference when training == true or disabled, with exact logit parity.
    let prompt = MLXArray((0 ..< 20).map { Int32(($0 * 5 + 1) % 128) }).reshaped([1, 20])
    eval(prompt)

    let previousSingleSort = NativeMoEPrefillPacking.enabled
    defer { NativeMoEPrefillPacking.enabled = previousSingleSort }
    NativeMoEPrefillPacking.enabled = true

    let candCaches: [KVCache] = (0 ..< 2).map { _ in
      NativeSnapMLACache(kvLoraRank: 64, qkRopeHeadDim: 32, precision: .q8kTurbo4v, ropeDType: .float16)
    }
    let candOut = model(prompt, cache: candCaches)
    let candDot = exportToDot([candOut] + candCaches.flatMap { $0.state })
    eval(candOut)

    model.train(true)
    let refCaches: [KVCache] = (0 ..< 2).map { _ in
      NativeSnapMLACache(kvLoraRank: 64, qkRopeHeadDim: 32, precision: .q8kTurbo4v, ropeDType: .float16)
    }
    let refOut = model(prompt, cache: refCaches)
    let refDot = exportToDot([refOut] + refCaches.flatMap { $0.state })
    eval(refOut)
    model.train(false)

    let candArgSorts = candDot.components(separatedBy: "label =\"ArgSort\"").count - 1
    let refArgSorts = refDot.components(separatedBy: "label =\"ArgSort\"").count - 1
    let candKernels = candDot.components(separatedBy: "label =\"CustomKernel\"").count - 1
    let refKernels = refDot.components(separatedBy: "label =\"CustomKernel\"").count - 1
    // Layer 1 is the single routed MoE layer (first_k_dense_replace = 1 of 2 layers).
    #expect(refArgSorts - candArgSorts == 1)
    #expect(candKernels - refKernels == 1)
    #expect(maxAbsError(candOut, refOut) == 0.0)

    // Verify single-token decode step through NativeGLM4MoELiteAttention -> attentionWithCacheUpdate -> NativeSnapMLACache.updateAndAttend.
    let nextTok = MLXArray([Int32(7)]).reshaped([1, 1])
    let previous = NativeSnapMLACache.fusedDecodeEnabled
    defer { NativeSnapMLACache.fusedDecodeEnabled = previous }
    NativeSnapMLACache.fusedDecodeEnabled = true
    let fusedDecodeLogits = model(nextTok, cache: candCaches)
    // Fused decode reads a quantized prefix and an exact current token. Seed dense SDPA
    // with that same prefix and let the model append the original current projection.
    let denseCaches: [KVCache] = try refCaches.map {
      let snap = try #require($0 as? NativeSnapMLACache)
      let stored = snap.dequantizedLatentHistory(dtype: .float32)
      let dense = KVCacheSimple()
      _ = dense.update(keys: concatenated([stored.compressedKV, stored.ropeKey], axis: -1), values: stored.compressedKV)
      return dense
    }
    let refDecodeLogits = model(nextTok, cache: denseCaches)
    eval(fusedDecodeLogits, refDecodeLogits)
    #expect(maxAbsError(fusedDecodeLogits, refDecodeLogits) <= 2e-3)
    #expect( argMax(fusedDecodeLogits[0, -1, 0...]).item(Int32.self) == argMax(refDecodeLogits[0, -1, 0...]).item(Int32.self) )
  }

  @Test("MegakernelDecode headDim=256 (headSimdgroups=2, TGX=64) computes all 256 channels without OOB or half-head truncation")
  func megakernelDecodeHeadDim256SGN2Parity() throws {
    let hidden = 256
    let qHeads = 2
    let kvHeads = 1
    let headDim = 256
    let intermediate = 256
    let groupSize = 64
    let eps: Float = 1e-6

    let x = randomTensor([1, 1, hidden], dtype: .float16, seed: 901)
    let normW = randomTensor([hidden], dtype: .float16, seed: 902)
    let qNormW = randomTensor([headDim], dtype: .float16, seed: 903)
    let kNormW = randomTensor([headDim], dtype: .float16, seed: 904)

    func makeQuantProj(outDim: Int, inDim: Int, seed: UInt64) -> MegakernelDecode.QuantizedProjection {
      let w = randomTensor([outDim, inDim], dtype: .float16, seed: seed) * Float(0.05)
      let (wq, scales, biases) = quantized(w, groupSize: groupSize, bits: 4)
      let unwrappedBiases = biases ?? MLXArray.zeros(scales.shape, dtype: scales.dtype)
      eval(wq, scales, unwrappedBiases)
      return MegakernelDecode.QuantizedProjection(
        weight: wq, scales: scales, biases: unwrappedBiases, groupSize: groupSize, bits: 4,
        inputWidth: inDim, outputWidth: outDim
      )
    }

    let qProj = makeQuantProj(outDim: qHeads * headDim, inDim: hidden, seed: 905)
    let kProj = makeQuantProj(outDim: kvHeads * headDim, inDim: hidden, seed: 906)
    let vProj = makeQuantProj(outDim: kvHeads * headDim, inDim: hidden, seed: 907)
    let offsets = MLXArray([Int32(19)])

    let geometry = MegakernelDecode.Geometry(
      layers: 1, hidden: hidden, heads: qHeads, kvHeads: kvHeads, headDim: headDim,
      intermediate: intermediate, rmsEps: eps, ropeBase: 10000.0, groupSize: groupSize, bits: 4
    )
    let tuning = MegakernelDecode.Tuning(headSimdgroups: 2)
    let kernels = MegakernelDecode.Kernels(geometry: geometry, tuning: tuning)

    let xNorm = MLXFast.rmsNorm(x, weight: normW, eps: eps)
    let (qPre, kPre, vPre) = kernels.qkvRope(
      xNorm, q: qProj, k: kProj, v: vProj, qNorm: qNormW, kNorm: kNormW, offset: offsets
    )
    let (qFused, kFused, vFused) = kernels.normQKVRope(
      x, norm: normW, q: qProj, k: kProj, v: vProj, qNorm: qNormW, kNorm: kNormW, offset: offsets
    )

    // Reference computation in MLX across all 256 channels (including channels 64..<256).
    let qLinear = quantizedMM(xNorm, qProj.weight, scales: qProj.scales, biases: qProj.biases, transpose: true, groupSize: groupSize, bits: 4)
      .reshaped([1, qHeads, 1, headDim])
    let kLinear = quantizedMM(xNorm, kProj.weight, scales: kProj.scales, biases: kProj.biases, transpose: true, groupSize: groupSize, bits: 4)
      .reshaped([1, kvHeads, 1, headDim])
    let vRef = quantizedMM(xNorm, vProj.weight, scales: vProj.scales, biases: vProj.biases, transpose: true, groupSize: groupSize, bits: 4)
      .reshaped([1, kvHeads, 1, headDim])
    let qRef = MLXFast.RoPE(
      MLXFast.rmsNorm(qLinear, weight: qNormW, eps: eps),
      dimensions: headDim, traditional: false, base: 10000.0, scale: 1.0, offset: 19
    )
    let kRef = MLXFast.RoPE(
      MLXFast.rmsNorm(kLinear, weight: kNormW, eps: eps),
      dimensions: headDim, traditional: false, base: 10000.0, scale: 1.0, offset: 19
    )

    eval(qPre, kPre, vPre, qFused, kFused, vFused, qRef, kRef, vRef)
    #expect(qPre.shape == [1, qHeads, 1, headDim])
    #expect(kPre.shape == [1, kvHeads, 1, headDim])
    #expect(vPre.shape == [1, kvHeads, 1, headDim])
    #expect(maxAbsError(qPre, qRef) <= 1e-2)
    #expect(maxAbsError(kPre, kRef) <= 1e-2)
    #expect(maxAbsError(vPre, vRef) <= 1e-2)
    #expect(maxAbsError(qFused, qRef) <= 1e-2)
    #expect(maxAbsError(kFused, kRef) <= 1e-2)
    #expect(maxAbsError(vFused, vRef) <= 1e-2)
    // Explicitly check the upper half (channels 128..<256) is non-zero and matches reference.
    #expect(maxAbsError(qFused[0..., 0..., 0..., 128..<256], qRef[0..., 0..., 0..., 128..<256]) <= 1e-2)
    #expect(maxAbsError(vFused[0..., 0..., 0..., 128..<256], vRef[0..., 0..., 0..., 128..<256]) <= 1e-2)
    let upperEnergy = abs(vFused[0..., 0..., 0..., 128..<256].asType(.float32)).max().item(Float.self)
    #expect(upperEnergy > 0.01)
  }

  @Test("NativeForwardFailureLatch catches LabPagedKVCache spill readback corruption instead of silent zero-fill")
  func forwardFailureLatchCatchesPagedKVSpillReadbackFailure() throws {
    let spillDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-spill-fail-test-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: spillDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: spillDir) }

    let cache = LabPagedKVCache()
    // Configure a tiny hot budget so chunk 0 (16 pages = 256 tokens) is spilled once chunk 1 is appended.
    cache.configureHotTier(directory: spillDir, name: "layer0", hotBytes: 16 * 1024)

    let kvHeads = 2
    let headDim = 64
    let qHeads = 2
    let scale = 1.0 / sqrt(Float(headDim))

    // Append 272 tokens (17 pages) so chunk 0 (16 pages) is completely full and evicted to spill.
    let k1 = randomTensor([1, kvHeads, 272, headDim], dtype: .float16, seed: 951)
    let v1 = randomTensor([1, kvHeads, 272, headDim], dtype: .float16, seed: 952)
    _ = cache.update(keys: k1, values: v1)
    #expect(cache.spilledPages > 0)

    // Truncate spill files in-place (preserving the open file descriptor's inode) to simulate I/O readback failure.
    let files = try FileManager.default.contentsOfDirectory(at: spillDir, includingPropertiesForKeys: nil)
    #expect(!files.isEmpty)
    for file in files {
      let handle = try FileHandle(forUpdating: file)
      try handle.truncate(atOffset: 0)
      try handle.close()
    }

    let latch = NativeForwardFailureLatch()
    let capturedError: CoreFailure? = NativeForwardFailureLatch.$current.withValue(latch) {
      let q = randomTensor([1, qHeads, 1, headDim], dtype: .float16, seed: 953)
      let k2 = randomTensor([1, kvHeads, 1, headDim], dtype: .float16, seed: 954)
      let v2 = randomTensor([1, kvHeads, 1, headDim], dtype: .float16, seed: 955)
      let out = cache.updateAndAttend(queries: q, keys: k2, values: v2, scale: scale, mask: .none)
      eval(out)
      return latch.recordedFailure
    }

    #expect(cache.spillReadbackFailed == true)
    let failure = try #require(capturedError)
    #expect(failure.code == "provider_failure")
  }

  @Test("LabPagedAttentionKernel GQA groups=4 headDim=128 with page-hoisted loop matches FP reference across 2500 tokens")
  func pagedAttentionGQAGroups4AndPageHoistingMatchesReference() throws {
    let kvHeads = 4
    let groups = 4
    let qHeads = kvHeads * groups
    let headDim = 128
    let totalTokens = 2500
    let scale = 1.0 / sqrt(Float(headDim))

    let geometry = LabPagedAttentionKernel.Geometry(queryHeads: qHeads, kvHeads: kvHeads, headDim: headDim, pageSize: LabPagedKVCache.pageSize)
    #expect(LabPagedAttentionKernel.gqaHeadsPerThread(keys: totalTokens, geometry: geometry) == 4)

    let cache = LabPagedKVCache()
    let kAll = randomTensor([1, kvHeads, totalTokens - 1, headDim], dtype: .float16, seed: 971)
    let vAll = randomTensor([1, kvHeads, totalTokens - 1, headDim], dtype: .float16, seed: 972)
    _ = cache.update(keys: kAll, values: vAll)

    let q = randomTensor([1, qHeads, 1, headDim], dtype: .float16, seed: 973)
    let kLast = randomTensor([1, kvHeads, 1, headDim], dtype: .float16, seed: 974)
    let vLast = randomTensor([1, kvHeads, 1, headDim], dtype: .float16, seed: 975)

    let pagedOut = cache.updateAndAttend(queries: q, keys: kLast, values: vLast, scale: scale, mask: .none)
    let fullK = concatenated([kAll, kLast], axis: 2)
    let fullV = concatenated([vAll, vLast], axis: 2)
    let refOut = MLXFast.scaledDotProductAttention(queries: q, keys: fullK, values: fullV, scale: scale, mask: .none)
    eval(pagedOut, refOut)

    #expect(pagedOut.shape == [1, qHeads, 1, headDim])
    #expect(maxAbsError(pagedOut, refOut) <= 5e-3)
  }
}
