// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// RoPE-aware Multi-head Latent Attention KV cache (SnapMLA): keeps the decoupled RoPE key slice
// `k_pe` (`qkRopeHeadDim`) unquantized in FP16/BF16 so rotary positional phases never degrade,
// while quantizing the compressed latent `c_kv` (`kvLoraRank`) at `valueBits` (affine 8/4-bit or
// Polar/TurboQuant 4/3-bit) (specs/asymmetric-kv-and-snapmla.md).

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// RoPE-aware MLA cache separating unquantized FP16/BF16 RoPE keys (`qkRopeHeadDim`) from
/// quantized compressed KV latents (`kvLoraRank`). Conforms to `KVCacheAttentionProtocol`
/// to execute single-token decode via `NativeFusedAsymmetricKVAttention.decodeSnapMLA`
/// with a 32-token unquantized FP16/BF16 tail buffer and rotated-space prefill SDPA.
final class NativeSnapMLACache: KVCacheAttentionProtocol, AsymmetricKVAllocationReporting {
  enum LatentStorage {
    case raw(MLXArray)
    case affine(words: MLXArray, scales: MLXArray, biases: MLXArray)
    case turboQuant(packed: MLXArray, norms: MLXArray)
  }

  static let defaultRotationSeed: UInt64 = 0x534E_4150_4D4C_4131
  private var allocationCounter: AsymmetricKVAllocation?
  private var reportedBytes = 0

  func attachAllocationIfNeeded(_ counter: AsymmetricKVAllocation) {
    guard allocationCounter == nil else { return }
    allocationCounter = counter
    recordAllocation()
  }

  private func recordAllocation() {
    guard let allocationCounter else { return }
    let bytes = allocatedBytes
    allocationCounter.adjust(by: bytes - reportedBytes)
    reportedBytes = bytes
  }

  deinit { allocationCounter?.adjust(by: -reportedBytes) }

  static let minimumGrowth = 256
  static let tailCapacity = 32
  private static let fusedDecodeSwitch = FusedDecodeSwitch(environmentDisableKey: "ORVLET_ENGINE_ASYM_KV_DISABLE_FUSED", key: "snapMLA")
  /// Fused decode on (the default) or the dequantize-then-SDPA fallback. Parity tests flip it per thread.
  static var fusedDecodeEnabled: Bool {
    get { fusedDecodeSwitch.value }
    set { fusedDecodeSwitch.value = newValue }
  }

  let kvLoraRank: Int
  let qkRopeHeadDim: Int
  let precision: AsymmetricKVPrecision
  /// Always `.float16` or `.bfloat16`: RoPE dimensions are never quantized.
  let ropeDType: DType
  let rotationSeed: UInt64

  var totalDim: Int { kvLoraRank + qkRopeHeadDim }
  var valueBits: Int { precision.valueBits }
  var valueQuantMode: KVValueQuantMode { precision.valueQuantMode }
  var groupSize: Int { precision.groupSize }

  private var latentStorage: LatentStorage?
  private var ropeStorage: MLXArray?
  private var tailLatent: MLXArray?
  private var tailRope: MLXArray?
  private(set) var tailCount: Int = 0
  private(set) var quantizedOffset: Int = 0
  var offset: Int { quantizedOffset + tailCount }
  private var lastWindowSize: Int?
  var maxSize: Int? { nil }

  init(
    kvLoraRank: Int,
    qkRopeHeadDim: Int,
    precision: AsymmetricKVPrecision = .q8kTurbo4v,
    ropeDType: DType = .float16,
    rotationSeed: UInt64 = NativeSnapMLACache.defaultRotationSeed,
    allocationCounter: AsymmetricKVAllocation? = nil) {
    precondition(kvLoraRank > 0 && qkRopeHeadDim > 0, "SnapMLA requires positive kvLoraRank and qkRopeHeadDim.")
    precondition(precision.isValid, precision.problem ?? "Invalid SnapMLA KV precision.")
    precondition(ropeDType == .float16 || ropeDType == .bfloat16, "SnapMLA RoPE storage must be float16 or bfloat16.")
    if precision.valueBits < 16 && precision.valueQuantMode == .affine {
      precondition(
        kvLoraRank.isMultiple(of: precision.groupSize),
        "SnapMLA affine latent quantization requires kvLoraRank (\(kvLoraRank)) divisible by groupSize (\(precision.groupSize)).")
    }
    self.kvLoraRank = kvLoraRank
    self.qkRopeHeadDim = qkRopeHeadDim
    self.precision = precision
    self.ropeDType = ropeDType
    self.allocationCounter = allocationCounter
    self.rotationSeed = rotationSeed
  }

  private var capacity: Int { ropeStorage?.dim(-2) ?? 0 }

  /// Exact bytes per token for one MLA layer: unquantized FP16/BF16 RoPE slice plus quantized latent.
  static func bytesPerToken(
    kvLoraRank: Int, qkRopeHeadDim: Int, precision: AsymmetricKVPrecision, elementBytes: Int = 2
  ) -> Int {
    precision.snapMLALayerBytesPerToken(kvLoraRank: kvLoraRank, qkRopeHeadDim: qkRopeHeadDim, elementBytes: elementBytes)
  }

  var ropeBytesPerToken: Int { qkRopeHeadDim * 2 }
  var latentBytesPerToken: Int {
    AsymmetricKVPrecision.vectorBytes(
      dim: kvLoraRank, bits: precision.valueBits, mode: precision.valueQuantMode,
      groupSize: precision.groupSize, elementBytes: 2)
  }
  var bytesPerToken: Int { ropeBytesPerToken + latentBytesPerToken }

  /// Total capacity-sized buffer bytes allocated on device.
  var allocatedBytes: Int {
    let active = innerState().reduce(0) { $0 + $1.nbytes }
    return tailCount > 0 ? active : active + (tailLatent?.nbytes ?? 0) + (tailRope?.nbytes ?? 0)
  }

  /// Exact live bytes occupied by the `offset` committed tokens (excluding geometric slack).
  var liveBytes: Int {
    state.reduce(0) { $0 + $1.nbytes }
  }

  func innerState() -> [MLXArray] {
    var arrays: [MLXArray] = []
    if let latentStorage {
      switch latentStorage {
      case .raw(let a): arrays.append(a)
      case .affine(let w, let s, let b): arrays.append(contentsOf: [w, s, b])
      case .turboQuant(let p, let n): arrays.append(contentsOf: [p, n])
      }
    }
    if let ropeStorage { arrays.append(ropeStorage) }
    if tailCount > 0 {
      if let tl = tailLatent { arrays.append(tl) }
      if let tr = tailRope { arrays.append(tr) }
    }
    return arrays
  }

  /// Flushes any buffered single-token FP16/BF16 tail into the quantized SnapMLA buffers.
  func flushTail() {
    guard tailCount > 0, let tl = tailLatent, let tr = tailRope else { return }
    let count = tailCount
    tailCount = 0
    appendQuantizedLatent(
      compressedKV: tl[.ellipsis, ..<count, 0...],
      ropeKey: tr[.ellipsis, ..<count, 0...])
  }

  private func encodeLatent(_ latent: MLXArray) -> LatentStorage {
    if precision.valueBits == 16 {
      return .raw(latent)
    }
    switch precision.valueQuantMode {
    case .affine:
      let q = MLX.quantized(latent, groupSize: precision.groupSize, bits: precision.valueBits, mode: .affine)
      return .affine(words: q.wq, scales: q.scales, biases: q.biases ?? MLXArray.zeros(like: q.scales))
    case .turboQuant:
      let encoded = NativeTurboQuantCodec.encode(latent, bits: precision.valueBits, seed: rotationSeed)
      return .turboQuant(packed: encoded.packed, norms: encoded.norms)
    }
  }

  private func decodeLatent(_ storage: LatentStorage, dtype: DType) -> MLXArray {
    switch storage {
    case .raw(let a): return a.dtype == dtype ? a : a.asType(dtype)
    case .affine(let w, let s, let b):
      return MLX.dequantized(w, scales: s, biases: b, groupSize: precision.groupSize, bits: precision.valueBits, mode: .affine, dtype: dtype)
    case .turboQuant(let p, let n):
      return NativeTurboQuantCodec.decode(
        packed: p, norms: n, dim: kvLoraRank, bits: precision.valueBits, seed: rotationSeed, dtype: dtype)
    }
  }

  /// V4 uses the same latent grid but feeds the complete reconstructed row to both sides of SDPA.
  /// Byte views let its native rotating cache keep every quantizer component in one key buffer.
  func packV4Row(_ row: MLXArray) -> (latent: MLXArray, rope: MLXArray) {
    let half = row.dtype == .bfloat16 ? DType.bfloat16 : .float16
    let latent = row[.ellipsis, ..<kvLoraRank].asType(half)
    let parts: [MLXArray]
    switch encodeLatent(latent) {
    case .raw(let a): parts = [a]
    case .affine(let w, let s, let b): parts = [w, s, b]
    case .turboQuant(let p, let n): parts = [p, n]
    }
    let bytes = parts.map { $0.view(dtype: .uint8) }
    return (bytes.count == 1 ? bytes[0] : concatenated(bytes, axis: -1),
      row[.ellipsis, kvLoraRank...].asType(half))
  }

  func unpackV4Row(_ bytes: MLXArray, rope: MLXArray, dtype: DType) -> MLXArray {
    let storage: LatentStorage
    if valueBits == 16 {
      storage = .raw(bytes.view(dtype: rope.dtype))
    } else if valueQuantMode == .turboQuant {
      let n = NativeTurboQuantCodec.packedWidth(dim: kvLoraRank, bits: valueBits)
      storage = .turboQuant(packed: bytes[.ellipsis, ..<n], norms: bytes[.ellipsis, n...].view(dtype: .float16))
    } else {
      let n = kvLoraRank * valueBits / 8, end = n + 2 * (kvLoraRank / groupSize)
      storage = .affine(words: bytes[.ellipsis, ..<n].view(dtype: .uint32),
        scales: bytes[.ellipsis, n..<end].view(dtype: rope.dtype),
        biases: bytes[.ellipsis, end...].view(dtype: rope.dtype))
    }
    return concatenated([decodeLatent(storage, dtype: dtype), rope.asType(dtype)], axis: -1)
  }

  private func storeRope(_ ropeKey: MLXArray) -> MLXArray {
    // Keep incoming BF16/FP16 exact when it matches `ropeDType`; otherwise cast strictly to `ropeDType` (FP16/BF16).
    ropeKey.dtype == ropeDType ? ropeKey : ropeKey.asType(ropeDType)
  }

  private static func zeros(like source: LatentStorage, rows: Int) -> LatentStorage {
    func block(_ array: MLXArray) -> MLXArray {
      var shape = array.shape
      shape[shape.count - 2] = rows
      return MLXArray.zeros(shape, dtype: array.dtype)
    }
    switch source {
    case .raw(let a): return .raw(block(a))
    case .affine(let w, let s, let b): return .affine(words: block(w), scales: block(s), biases: block(b))
    case .turboQuant(let p, let n): return .turboQuant(packed: block(p), norms: block(n))
    }
  }

  private static func prefix(_ source: LatentStorage, _ count: Int) -> LatentStorage {
    switch source {
    case .raw(let a): return .raw(a[.ellipsis, ..<count, 0...])
    case .affine(let w, let s, let b):
      return .affine(words: w[.ellipsis, ..<count, 0...], scales: s[.ellipsis, ..<count, 0...], biases: b[.ellipsis, ..<count, 0...])
    case .turboQuant(let p, let n):
      return .turboQuant(packed: p[.ellipsis, ..<count, 0...], norms: n[.ellipsis, ..<count, 0...])
    }
  }

  private static func concatenate(_ a: LatentStorage, _ b: LatentStorage) -> LatentStorage {
    switch (a, b) {
    case (.raw(let x), .raw(let y)):
      return .raw(concatenated([x, y], axis: -2))
    case (.affine(let w1, let s1, let b1), .affine(let w2, let s2, let b2)):
      return .affine(
        words: concatenated([w1, w2], axis: -2),
        scales: concatenated([s1, s2], axis: -2),
        biases: concatenated([b1, b2], axis: -2))
    case (.turboQuant(let p1, let n1), .turboQuant(let p2, let n2)):
      return .turboQuant(
        packed: concatenated([p1, p2], axis: -2),
        norms: concatenated([n1, n2], axis: -2))
    default:
      preconditionFailure("Mismatched SnapMLA latent storage variants during growth.")
    }
  }

  private static func write(_ incoming: LatentStorage, into target: inout LatentStorage, at start: Int) {
    let end: Int
    switch incoming {
    case .raw(let a): end = start + a.dim(-2)
    case .affine(let w, _, _): end = start + w.dim(-2)
    case .turboQuant(let p, _): end = start + p.dim(-2)
    }
    switch (target, incoming) {
    case (.raw(let dst), .raw(let src)):
      dst[.ellipsis, start ..< end, 0...] = src
      target = .raw(dst)
    case (.affine(let dw, let ds, let db), .affine(let sw, let ss, let sb)):
      dw[.ellipsis, start ..< end, 0...] = sw
      ds[.ellipsis, start ..< end, 0...] = ss
      db[.ellipsis, start ..< end, 0...] = sb
      target = .affine(words: dw, scales: ds, biases: db)
    case (.turboQuant(let dp, let dn), .turboQuant(let sp, let sn)):
      dp[.ellipsis, start ..< end, 0...] = sp
      dn[.ellipsis, start ..< end, 0...] = sn
      target = .turboQuant(packed: dp, norms: dn)
    default:
      preconditionFailure("Mismatched SnapMLA latent storage variants during write.")
    }
  }

  private func ensureCapacity(_ needed: Int, likeLatent latent: LatentStorage, likeRope rope: MLXArray) {
    func rounded(_ rows: Int) -> Int { (rows + 255) / 256 * 256 }
    guard let currentLatent = latentStorage, let currentRope = ropeStorage else {
      let rows = rounded(max(Self.minimumGrowth, needed))
      latentStorage = Self.zeros(like: latent, rows: rows)
      var ropeShape = rope.shape
      ropeShape[ropeShape.count - 2] = rows
      ropeStorage = MLXArray.zeros(ropeShape, dtype: rope.dtype)
      recordAllocation()
      return
    }
    guard needed > capacity else { return }
    let growth = rounded(max(Self.minimumGrowth, capacity / 4, needed - capacity))
    let newCapacity = capacity + growth
    latentStorage = Self.concatenate(
      Self.prefix(currentLatent, quantizedOffset),
      Self.zeros(like: currentLatent, rows: newCapacity - quantizedOffset))
    var extraRopeShape = currentRope.shape
    extraRopeShape[extraRopeShape.count - 2] = newCapacity - quantizedOffset
    let liveRope = currentRope[.ellipsis, ..<quantizedOffset, 0...]
    ropeStorage = concatenated([liveRope, MLXArray.zeros(extraRopeShape, dtype: currentRope.dtype)], axis: -2)
    recordAllocation()
  }

  private func appendQuantizedLatent(compressedKV: MLXArray, ropeKey: MLXArray) {
    precondition(compressedKV.dim(-1) == kvLoraRank, "Expected latent width \(kvLoraRank), got \(compressedKV.dim(-1)).")
    precondition(ropeKey.dim(-1) == qkRopeHeadDim, "Expected RoPE width \(qkRopeHeadDim), got \(ropeKey.dim(-1)).")
    precondition(compressedKV.dim(-2) == ropeKey.dim(-2), "SnapMLA latent and RoPE step counts must match.")
    let steps = ropeKey.dim(-2)
    let previous = quantizedOffset
    let encodedLatent = encodeLatent(compressedKV)
    let storedRope = storeRope(ropeKey)
    ensureCapacity(previous + steps, likeLatent: encodedLatent, likeRope: storedRope)
    if var dstLatent = latentStorage, let dstRope = ropeStorage {
      Self.write(encodedLatent, into: &dstLatent, at: previous)
      dstRope[.ellipsis, previous ..< (previous + steps), 0...] = storedRope
      latentStorage = dstLatent
      ropeStorage = dstRope
    }
    quantizedOffset = previous + steps
  }

  /// Appends compressed latent `c_kv` (`[..., steps, kvLoraRank]`) and unquantized RoPE key `k_pe`
  /// (`[..., steps, qkRopeHeadDim]`) without materializing the full history.
  func appendLatent(compressedKV: MLXArray, ropeKey: MLXArray) {
    flushTail()
    appendQuantizedLatent(compressedKV: compressedKV, ropeKey: ropeKey)
  }

  /// Appends `(compressedKV, ropeKey)` and returns the full reconstructed `(compressedKV, ropeKey)`.
  /// The returned `ropeKey` matches the unquantized FP16/BF16 input bit-for-bit.
  func updateLatent(compressedKV: MLXArray, ropeKey: MLXArray) -> (compressedKV: MLXArray, ropeKey: MLXArray) {
    appendLatent(compressedKV: compressedKV, ropeKey: ropeKey)
    return dequantizedLatentHistory(dtype: compressedKV.dtype)
  }

  /// Parity helper returning `(compressedKV, ropeKey)` as stored and reconstructed by SnapMLA.
  func storedForm(compressedKV: MLXArray, ropeKey: MLXArray) -> (compressedKV: MLXArray, ropeKey: MLXArray) {
    let encoded = encodeLatent(compressedKV)
    let storedRope = storeRope(ropeKey)
    let outRope = storedRope.dtype == ropeKey.dtype ? storedRope : storedRope.asType(ropeKey.dtype)
    return (decodeLatent(encoded, dtype: compressedKV.dtype), outRope)
  }

  /// Reconstructs the full cached latent and exact FP16/BF16 RoPE key history.
  func dequantizedLatentHistory(dtype: DType) -> (compressedKV: MLXArray, ropeKey: MLXArray) {
    flushTail()
    guard let latentStorage, let ropeStorage, quantizedOffset > 0 else {
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "An empty SnapMLA cache was read before any latent or RoPE tokens were written.")
      return (
        MLXArray.zeros([1, 1, 0, kvLoraRank], dtype: dtype),
        MLXArray.zeros([1, 1, 0, qkRopeHeadDim], dtype: dtype)
      )
    }
    let liveLatent = decodeLatent(Self.prefix(latentStorage, quantizedOffset), dtype: dtype)
    let liveRopeRaw = ropeStorage[.ellipsis, ..<quantizedOffset, 0...]
    let liveRope = liveRopeRaw.dtype == dtype ? liveRopeRaw : liveRopeRaw.asType(dtype)
    return (liveLatent, liveRope)
  }

  /// Standard `KVCache` protocol entry supporting both:
  /// 1. Concatenated absorbed MLA rows `[..., kvLoraRank + qkRopeHeadDim]` (splits `c_kv` and `k_pe`).
  /// 2. Split inputs where `keys` has width `qkRopeHeadDim` and `values` has width `kvLoraRank`.
  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    if keys.dim(-1) == totalDim {
      let cKV = keys[.ellipsis, ..<kvLoraRank]
      let kPE = keys[.ellipsis, kvLoraRank ..< totalDim]
      let (reconstructedLatent, exactRope) = updateLatent(compressedKV: cKV, ropeKey: kPE)
      let joined = concatenated([reconstructedLatent, exactRope], axis: -1)
      if values.dim(-1) == totalDim {
        return (joined, joined)
      }
      return (joined, reconstructedLatent)
    }
    precondition(
      keys.dim(-1) == qkRopeHeadDim && values.dim(-1) == kvLoraRank,
      "SnapMLA update expects concatenated [kvLoraRank + qkRopeHeadDim] or split (ropeKey, compressedKV) tensors.")
    let (reconstructedLatent, exactRope) = updateLatent(compressedKV: values, ropeKey: keys)
    return (exactRope, reconstructedLatent)
  }

  /// Fused `KVCacheAttentionProtocol` entry for Absorbed MLA (`GLM-4.7-Flash`, `DeepSeek-V3`):
  /// buffers single decode tokens in a 32-token unquantized `(tailLatent, tailRope)` buffer and
  /// dispatches single-token decode through `NativeFusedAsymmetricKVAttention.decodeSnapMLA`.
  /// For prefill (`L_q > 1`) with TurboQuant latents, factors `R` onto `qNope` and `R^T` onto the
  /// SDPA output to eliminate `O(T * kvLoraRank^2)` history matmuls.
  func updateAndAttend(
    queries: MLXArray,
    keys: MLXArray,
    values: MLXArray,
    scale: Float,
    mask: MLXFast.ScaledDotProductAttentionMaskMode
  ) -> MLXArray {
    let windowSize = lastWindowSize
    lastWindowSize = nil
    let isCausalOrNone: Bool = {
      switch mask {
      case .none, .causal: return true
      default: return false
      }
    }()

    let incomingLatent: MLXArray
    let incomingRope: MLXArray
    if keys.dim(-1) == totalDim {
      incomingLatent = keys[.ellipsis, ..<kvLoraRank]
      incomingRope = keys[.ellipsis, kvLoraRank ..< totalDim]
    } else {
      precondition(
        keys.dim(-1) == qkRopeHeadDim && values.dim(-1) == kvLoraRank,
        "SnapMLA updateAndAttend expects concatenated [kvLoraRank + qkRopeHeadDim] keys or split (ropeKey, compressedKV).")
      incomingLatent = values
      incomingRope = keys
    }

    let qLen = queries.dim(2)
    let supportsFusedMask: Bool = {
      switch mask {
      case .causal: return true
      case .none: return qLen == 1
      default: return false
      }
    }()

    if Self.fusedDecodeEnabled, (1...16).contains(qLen), incomingLatent.dim(2) == qLen, qLen <= Self.tailCapacity,
      supportsFusedMask, windowSize == nil, quantizedOffset > 0, latentStorage != nil, ropeStorage != nil
    {
      let batch = incomingLatent.dim(0), kvHeads = incomingLatent.dim(1)
      let storedRope = storeRope(incomingRope)
      if tailLatent == nil || tailRope == nil || tailLatent!.dtype != incomingLatent.dtype
        || tailRope!.dtype != storedRope.dtype
        || tailLatent!.dim(0) != batch || tailLatent!.dim(1) != kvHeads
      {
        flushTail()
        tailLatent = MLXArray.zeros([batch, kvHeads, Self.tailCapacity, kvLoraRank], dtype: incomingLatent.dtype)
        tailRope = MLXArray.zeros([batch, kvHeads, Self.tailCapacity, qkRopeHeadDim], dtype: storedRope.dtype)
        recordAllocation()
      } else if tailCount + qLen > Self.tailCapacity {
        flushTail()
      }
      tailLatent![.ellipsis, tailCount ..< (tailCount + qLen), 0...] = incomingLatent
      tailRope![.ellipsis, tailCount ..< (tailCount + qLen), 0...] = storedRope
      tailCount += qLen

      if let lStore = latentStorage, let rStore = ropeStorage,
        let fused = NativeFusedAsymmetricKVAttention.decodeSnapMLA(
          queries: queries,
          latentStorage: Self.prefix(lStore, quantizedOffset),
          ropeStorage: rStore[.ellipsis, ..<quantizedOffset, 0...],
          kvLoraRank: kvLoraRank,
          qkRopeHeadDim: qkRopeHeadDim,
          precision: precision,
          rotationSeed: rotationSeed,
          scale: scale,
          windowSize: nil,
          tail: (tailLatent!, tailRope!, tailCount))
      {
        if tailCount >= Self.tailCapacity { flushTail() }
        return fused
      }
      flushTail()
    } else {
      appendLatent(compressedKV: incomingLatent, ropeKey: incomingRope)
      if Self.fusedDecodeEnabled, qLen == 1, isCausalOrNone,
        let lStore = latentStorage, let rStore = ropeStorage, quantizedOffset > 0,
        let fused = NativeFusedAsymmetricKVAttention.decodeSnapMLA(
          queries: queries,
          latentStorage: Self.prefix(lStore, quantizedOffset),
          ropeStorage: rStore[.ellipsis, ..<quantizedOffset, 0...],
          kvLoraRank: kvLoraRank,
          qkRopeHeadDim: qkRopeHeadDim,
          precision: precision,
          rotationSeed: rotationSeed,
          scale: scale,
          windowSize: windowSize)
      {
        return fused
      }
    }

    let currentBlock = queries.dim(2) > 1 && incomingLatent.dim(2) == queries.dim(2)
    let prefixCount = quantizedOffset - (currentBlock ? incomingLatent.dim(2) : 0)
    if currentBlock, prefixCount == 0 {
      return MLXFast.scaledDotProductAttention(queries: queries,
        keys: concatenated([incomingLatent, incomingRope], axis: -1), values: incomingLatent,
        scale: scale, mask: mask)
    }
    if Self.fusedDecodeEnabled, queries.dim(-1) == totalDim,
      let lStore = latentStorage, let rStore = ropeStorage, quantizedOffset > 0,
      case .turboQuant(let lPacked, let lNorms) = Self.prefix(lStore, prefixCount)
    {
      // Prefill or multi-row fallback with TurboQuant latents: factor R onto qNope and R^T onto SDPA output.
      let qNope = queries[.ellipsis, ..<kvLoraRank]
      let qPe = queries[.ellipsis, kvLoraRank ..< totalDim]
      let rot = NativeTurboQuantCodec.rotation(dim: kvLoraRank, seed: rotationSeed)
      let qNopeRot = matmul(qNope.asType(.float32), rot.forward).asType(queries.dtype)
      let queriesRot = concatenated([qNopeRot, qPe], axis: -1)
      var latentRot = NativeTurboQuantCodec.decodeRotated(
        packed: lPacked, norms: lNorms, dim: kvLoraRank, bits: precision.valueBits, dtype: queries.dtype)
      if currentBlock {
        let exactRot = matmul(incomingLatent.asType(.float32), rot.forward).asType(queries.dtype)
        latentRot = concatenated([latentRot, exactRot], axis: -2)
      }
      let liveRopeRaw = rStore[.ellipsis, ..<quantizedOffset, 0...]
      let liveRope = liveRopeRaw.dtype == queries.dtype ? liveRopeRaw : liveRopeRaw.asType(queries.dtype)
      let keysRot = concatenated([latentRot, liveRope], axis: -1)
      let rotOut = MLXFast.scaledDotProductAttention(
        queries: queriesRot, keys: keysRot, values: latentRot, scale: scale, mask: mask)
      return matmul(rotOut.asType(.float32), rot.inverse).asType(queries.dtype)
    }

    let allLatent: MLXArray, allRope: MLXArray
    if currentBlock, let latentStorage, let ropeStorage {
      let history = decodeLatent(Self.prefix(latentStorage, prefixCount), dtype: queries.dtype)
      allLatent = concatenated([history, incomingLatent], axis: -2)
      allRope = ropeStorage[.ellipsis, ..<quantizedOffset, 0...].asType(queries.dtype)
    } else {
      (allLatent, allRope) = dequantizedLatentHistory(dtype: queries.dtype)
    }
    let allKeys = concatenated([allLatent, allRope], axis: -1)
    return MLXFast.scaledDotProductAttention(
      queries: queries, keys: allKeys, values: allLatent, scale: scale, mask: mask)
  }

  private var expectedLatentArrayCount: Int {
    if precision.valueBits == 16 { return 1 }
    return precision.valueQuantMode == .turboQuant ? 2 : 3
  }

  var state: [MLXArray] {
    get {
      flushTail()
      guard let latentStorage, let ropeStorage, quantizedOffset > 0 else { return [] }
      var out: [MLXArray] = []
      switch Self.prefix(latentStorage, quantizedOffset) {
      case .raw(let a): out.append(a)
      case .affine(let w, let s, let b): out.append(contentsOf: [w, s, b])
      case .turboQuant(let p, let n): out.append(contentsOf: [p, n])
      }
      out.append(ropeStorage[.ellipsis, ..<quantizedOffset, 0...])
      return out
    }
    set {
      defer { recordAllocation() }
      tailCount = 0
      if newValue.isEmpty {
        latentStorage = nil
        ropeStorage = nil
        quantizedOffset = 0
        return
      }
      let lCount = expectedLatentArrayCount
      guard newValue.count == lCount + 1 else {
        latentStorage = nil
        ropeStorage = nil
        quantizedOffset = 0
        return
      }
      if lCount == 1 {
        latentStorage = .raw(newValue[0])
      } else if lCount == 2 {
        latentStorage = .turboQuant(packed: newValue[0], norms: newValue[1])
      } else {
        latentStorage = .affine(words: newValue[0], scales: newValue[1], biases: newValue[2])
      }
      ropeStorage = newValue[lCount]
    }
  }

  var metaState: [String] {
    get {
      flushTail()
      return [
        String(quantizedOffset),
        String(kvLoraRank),
        String(qkRopeHeadDim),
        String(precision.valueBits),
        precision.valueQuantMode.rawValue,
        String(precision.groupSize),
        ropeDType == .bfloat16 ? "bf16" : "fp16",
        String(rotationSeed),
      ]
    }
    set {
      defer { recordAllocation() }
      tailCount = 0
      let expectedDTypeTag = ropeDType == .bfloat16 ? "bf16" : "fp16"
      guard newValue.count == 8,
        let parsedOffset = Int(newValue[0]), parsedOffset >= 0,
        Int(newValue[1]) == kvLoraRank,
        Int(newValue[2]) == qkRopeHeadDim,
        Int(newValue[3]) == precision.valueBits,
        newValue[4] == precision.valueQuantMode.rawValue,
        Int(newValue[5]) == precision.groupSize,
        newValue[6] == expectedDTypeTag,
        UInt64(newValue[7]) == rotationSeed
      else {
        latentStorage = nil
        ropeStorage = nil
        quantizedOffset = 0
        return
      }
      quantizedOffset = parsedOffset
    }
  }

  var isTrimmable: Bool { true }

  @discardableResult
  func trim(_ n: Int) -> Int {
    guard n > 0 else { return 0 }
    let fromTail = min(tailCount, n)
    tailCount -= fromTail
    let remaining = n - fromTail
    let fromQuantized = min(quantizedOffset, remaining)
    quantizedOffset -= fromQuantized
    return fromTail + fromQuantized
  }

  func makeMask(n: Int, windowSize: Int?, returnArray: Bool) -> MLXFast.ScaledDotProductAttentionMaskMode {
    lastWindowSize = (n == 1) ? windowSize : nil
    if n == 1 { return .none }
    if returnArray || (windowSize != nil && n > windowSize!) {
      return .array(createCausalMask(n: n, offset: offset, windowSize: windowSize))
    }
    return .causal
  }

  func copy() -> any KVCache {
    flushTail()
    let cloned = NativeSnapMLACache(
      kvLoraRank: kvLoraRank,
      qkRopeHeadDim: qkRopeHeadDim,
      precision: precision,
      ropeDType: ropeDType,
      rotationSeed: rotationSeed, allocationCounter: allocationCounter)
    let current = state
    if !current.isEmpty {
      cloned.state = current.map { $0[.ellipsis] }
    }
    cloned.quantizedOffset = quantizedOffset
    return cloned
  }
}

// MARK: - Native GLM-4.7-Flash (glm4_moe_lite) Model with Fused SnapMLA & Single-Sort MoE Packing (Rows #3270 & #3247)

struct NativeGLM4MoELiteConfiguration: Codable, Sendable {
  var modelType: String
  var vocabularySize: Int
  var hiddenSize: Int
  var intermediateSize: Int
  var moeIntermediateSize: Int
  var hiddenLayers: Int
  var attentionHeads: Int
  var kvHeads: Int
  var nSharedExperts: Int?
  var nRoutedExperts: Int?
  var routedScalingFactor: Float
  var kvLoraRank: Int
  var qLoraRank: Int?
  var qkRopeHeadDim: Int
  var qkNopeHeadDim: Int
  var vHeadDim: Int
  var topkMethod: String
  var scoringFunc: String
  var normTopkProb: Bool
  var nGroup: Int
  var topkGroup: Int
  var numExpertsPerTok: Int
  var moeLayerFreq: Int
  var firstKDenseReplace: Int
  var maxPositionEmbeddings: Int
  var rmsNormEps: Float
  var ropeTheta: Float
  var ropeScaling: [String: StringOrNumber]?
  var ropeTraditional: Bool
  var attentionBias: Bool
  var attentionDropout: Float
  var partialRotaryFactor: Float
  var tieWordEmbeddings: Bool
  var numNextnPredictLayers: Int

  enum CodingKeys: String, CodingKey {
    case modelType = "model_type"
    case vocabularySize = "vocab_size"
    case hiddenSize = "hidden_size"
    case intermediateSize = "intermediate_size"
    case moeIntermediateSize = "moe_intermediate_size"
    case hiddenLayers = "num_hidden_layers"
    case attentionHeads = "num_attention_heads"
    case kvHeads = "num_key_value_heads"
    case nSharedExperts = "n_shared_experts"
    case nRoutedExperts = "n_routed_experts"
    case routedScalingFactor = "routed_scaling_factor"
    case kvLoraRank = "kv_lora_rank"
    case qLoraRank = "q_lora_rank"
    case qkRopeHeadDim = "qk_rope_head_dim"
    case qkNopeHeadDim = "qk_nope_head_dim"
    case vHeadDim = "v_head_dim"
    case topkMethod = "topk_method"
    case scoringFunc = "scoring_func"
    case normTopkProb = "norm_topk_prob"
    case nGroup = "n_group"
    case topkGroup = "topk_group"
    case numExpertsPerTok = "num_experts_per_tok"
    case moeLayerFreq = "moe_layer_freq"
    case firstKDenseReplace = "first_k_dense_replace"
    case maxPositionEmbeddings = "max_position_embeddings"
    case rmsNormEps = "rms_norm_eps"
    case ropeTheta = "rope_theta"
    case ropeScaling = "rope_scaling"
    case ropeTraditional = "rope_traditional"
    case attentionBias = "attention_bias"
    case attentionDropout = "attention_dropout"
    case partialRotaryFactor = "partial_rotary_factor"
    case tieWordEmbeddings = "tie_word_embeddings"
    case numNextnPredictLayers = "num_nextn_predict_layers"
  }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    self.modelType = try container.decode(String.self, forKey: .modelType)
    self.vocabularySize = try container.decode(Int.self, forKey: .vocabularySize)
    self.hiddenSize = try container.decode(Int.self, forKey: .hiddenSize)
    self.intermediateSize = try container.decode(Int.self, forKey: .intermediateSize)
    self.moeIntermediateSize = try container.decode(Int.self, forKey: .moeIntermediateSize)
    self.hiddenLayers = try container.decode(Int.self, forKey: .hiddenLayers)
    self.attentionHeads = try container.decode(Int.self, forKey: .attentionHeads)
    self.kvHeads = try container.decode(Int.self, forKey: .kvHeads)
    self.nSharedExperts = try container.decodeIfPresent(Int.self, forKey: .nSharedExperts)
    self.nRoutedExperts = try container.decodeIfPresent(Int.self, forKey: .nRoutedExperts)
    self.routedScalingFactor = try container.decode(Float.self, forKey: .routedScalingFactor)
    self.kvLoraRank = try container.decode(Int.self, forKey: .kvLoraRank)
    self.qLoraRank = try container.decodeIfPresent(Int.self, forKey: .qLoraRank)
    self.qkRopeHeadDim = try container.decode(Int.self, forKey: .qkRopeHeadDim)
    self.qkNopeHeadDim = try container.decode(Int.self, forKey: .qkNopeHeadDim)
    self.vHeadDim = try container.decode(Int.self, forKey: .vHeadDim)
    self.topkMethod = try container.decodeIfPresent(String.self, forKey: .topkMethod) ?? "noaux_tc"
    self.scoringFunc = try container.decodeIfPresent(String.self, forKey: .scoringFunc) ?? "sigmoid"
    self.normTopkProb = try container.decode(Bool.self, forKey: .normTopkProb)
    self.nGroup = try container.decode(Int.self, forKey: .nGroup)
    self.topkGroup = try container.decode(Int.self, forKey: .topkGroup)
    self.numExpertsPerTok = try container.decode(Int.self, forKey: .numExpertsPerTok)
    self.moeLayerFreq = try container.decodeIfPresent(Int.self, forKey: .moeLayerFreq) ?? 1
    self.firstKDenseReplace = try container.decode(Int.self, forKey: .firstKDenseReplace)
    self.maxPositionEmbeddings = try container.decode(Int.self, forKey: .maxPositionEmbeddings)
    self.rmsNormEps = try container.decode(Float.self, forKey: .rmsNormEps)
    self.ropeTheta = try container.decode(Float.self, forKey: .ropeTheta)
    self.ropeScaling = try container.decodeIfPresent([String: StringOrNumber].self, forKey: .ropeScaling)
    self.ropeTraditional = try container.decodeIfPresent(Bool.self, forKey: .ropeTraditional) ?? true
    self.attentionBias = try container.decode(Bool.self, forKey: .attentionBias)
    self.attentionDropout = try container.decodeIfPresent(Float.self, forKey: .attentionDropout) ?? 0.0
    self.partialRotaryFactor = try container.decodeIfPresent(Float.self, forKey: .partialRotaryFactor) ?? 1.0
    self.tieWordEmbeddings = try container.decodeIfPresent(Bool.self, forKey: .tieWordEmbeddings) ?? false
    self.numNextnPredictLayers = try container.decodeIfPresent(Int.self, forKey: .numNextnPredictLayers) ?? 1
  }
}

final class NativeGLM4MoELiteMultiLinear: Module, Quantizable {
  let inputDims: Int
  let outputDims: Int
  let numHeads: Int

  @ParameterInfo(key: "weight") var weight: MLXArray

  init(inputDims: Int, outputDims: Int, numHeads: Int) {
    self.inputDims = inputDims
    self.outputDims = outputDims
    self.numHeads = numHeads
    let scale = sqrt(1.0 / Float(inputDims))
    _weight.wrappedValue = MLXRandom.uniform(low: -scale, high: scale, [numHeads, outputDims, inputDims])
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    x.matmul(weight.swappedAxes(-1, -2))
  }

  func toQuantized(groupSize: Int, bits: Int, mode: QuantizationMode) -> Module {
    NativeGLM4MoELiteQuantizedMultiLinear(weight: weight, groupSize: groupSize, bits: bits, mode: mode)
  }
}

final class NativeGLM4MoELiteQuantizedMultiLinear: Module, Quantized {
  let groupSize: Int
  let bits: Int
  let mode: QuantizationMode

  @ParameterInfo(key: "weight") var weight: MLXArray
  @ParameterInfo(key: "scales") var scales: MLXArray
  @ParameterInfo(key: "biases") var biases: MLXArray?

  init(weight: MLXArray, groupSize: Int, bits: Int, mode: QuantizationMode = .affine) {
    self.groupSize = groupSize
    self.bits = bits
    self.mode = mode
    let (qw, s, b) = MLX.quantized(weight, groupSize: groupSize, bits: bits, mode: mode)
    _weight.wrappedValue = qw
    _scales.wrappedValue = s
    _biases.wrappedValue = b
    super.init()
    self.freeze()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    quantizedMM(
      x, weight, scales: scales, biases: biases, transpose: true,
      groupSize: groupSize, bits: bits, mode: mode)
  }
}

final class NativeGLM4MoELiteAttention: Module {
  let config: NativeGLM4MoELiteConfiguration
  let hiddenSize: Int
  let numHeads: Int
  let maxPositionEmbeddings: Int
  let ropeTheta: Float
  let qLoraRank: Int?
  let qkRopeHeadDim: Int
  let kvLoraRank: Int
  let vHeadDim: Int
  let qkNopeHeadDim: Int
  let qHeadDim: Int
  var scale: Float

  let rope: RoPELayer
  @ModuleInfo(key: "q_proj") var qProj: Linear?
  @ModuleInfo(key: "q_a_proj") var qAProj: Linear?
  @ModuleInfo(key: "q_a_layernorm") var qALayerNorm: RMSNorm?
  @ModuleInfo(key: "q_b_proj") var qBProj: Linear?
  @ModuleInfo(key: "o_proj") var oProj: Linear
  @ModuleInfo(key: "kv_a_proj_with_mqa") var kvAProjWithMqa: Linear
  @ModuleInfo(key: "kv_a_layernorm") var kvALayerNorm: RMSNorm
  @ModuleInfo(key: "embed_q") var embedQ: Module
  @ModuleInfo(key: "unembed_out") var unembedOut: Module

  init(_ config: NativeGLM4MoELiteConfiguration) {
    self.config = config
    self.hiddenSize = config.hiddenSize
    self.numHeads = config.attentionHeads
    self.maxPositionEmbeddings = config.maxPositionEmbeddings
    self.ropeTheta = config.ropeTheta
    self.qLoraRank = config.qLoraRank
    self.qkRopeHeadDim = config.qkRopeHeadDim
    self.kvLoraRank = config.kvLoraRank
    self.vHeadDim = config.vHeadDim
    self.qkNopeHeadDim = config.qkNopeHeadDim
    self.qHeadDim = config.qkNopeHeadDim + config.qkRopeHeadDim
    self.scale = pow(Float(qHeadDim), -0.5)

    if let qLoraRank {
      _qAProj.wrappedValue = Linear(hiddenSize, qLoraRank, bias: config.attentionBias)
      _qALayerNorm.wrappedValue = RMSNorm(dimensions: qLoraRank, eps: config.rmsNormEps)
      _qBProj.wrappedValue = Linear(qLoraRank, numHeads * qHeadDim, bias: false)
    } else {
      _qProj.wrappedValue = Linear(hiddenSize, numHeads * qHeadDim, bias: false)
    }

    _kvAProjWithMqa.wrappedValue = Linear(
      hiddenSize, kvLoraRank + qkRopeHeadDim, bias: config.attentionBias)
    _kvALayerNorm.wrappedValue = RMSNorm(dimensions: kvLoraRank, eps: config.rmsNormEps)
    _embedQ.wrappedValue = NativeGLM4MoELiteMultiLinear(
      inputDims: qkNopeHeadDim, outputDims: kvLoraRank, numHeads: numHeads)
    _unembedOut.wrappedValue = NativeGLM4MoELiteMultiLinear(
      inputDims: kvLoraRank, outputDims: vHeadDim, numHeads: numHeads)
    _oProj.wrappedValue = Linear(numHeads * vHeadDim, hiddenSize, bias: config.attentionBias)

    if let ropeScaling = config.ropeScaling,
      let mscaleAllDim = ropeScaling["mscale_all_dim"]?.asFloat(),
      let scalingFactor = ropeScaling["factor"]?.asFloat(),
      mscaleAllDim != 0, scalingFactor > 1
    {
      let s = 0.1 * mscaleAllDim * log(scalingFactor) + 1.0
      self.scale = self.scale * s * s
    }

    var ropeScaling = config.ropeScaling
    if let ropeType = ropeScaling?["type"] ?? ropeScaling?["rope_type"],
      case .string(let value) = ropeType, value == "deepseek_yarn"
    {
      var updated = ropeScaling ?? [:]
      updated["type"] = .string("yarn")
      ropeScaling = updated
    }

    self.rope = initializeRope(
      dims: qkRopeHeadDim, base: ropeTheta,
      traditional: config.ropeTraditional,
      scalingConfig: ropeScaling,
      maxPositionEmbeddings: maxPositionEmbeddings)
    super.init()
  }

  private func callMultiLinear(_ module: Module, _ x: MLXArray) -> MLXArray {
    if let multiLinear = module as? NativeGLM4MoELiteMultiLinear {
      return multiLinear(x)
    } else if let quantized = module as? NativeGLM4MoELiteQuantizedMultiLinear {
      return quantized(x)
    } else {
      preconditionFailure("Module must be NativeGLM4MoELiteMultiLinear or NativeGLM4MoELiteQuantizedMultiLinear")
    }
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let (B, L, _) = (x.dim(0), x.dim(1), x.dim(2))

    var q: MLXArray
    if qLoraRank == nil {
      q = qProj!(x)
    } else {
      q = qBProj!(qALayerNorm!(qAProj!(x)))
    }

    q = q.reshaped(B, L, numHeads, qHeadDim).transposed(0, 2, 1, 3)
    let splitQ = split(q, indices: [qkNopeHeadDim], axis: -1)
    var qNope = splitQ[0]
    var qPe = splitQ[1]

    var compressedKv = kvAProjWithMqa(x)
    let splitCompressedKv = split(compressedKv, indices: [kvLoraRank], axis: -1)
    compressedKv = splitCompressedKv[0]
    var kPe = splitCompressedKv[1]
    kPe = kPe.reshaped(B, L, 1, qkRopeHeadDim).transposed(0, 2, 1, 3)
    var kvLatent = kvALayerNorm(compressedKv)

    let offset = cache?.ropeOffset
    qPe = applyRotaryPosition(rope, to: qPe, offset: offset)
    kPe = applyRotaryPosition(rope, to: kPe, offset: offset)

    kvLatent = expandedDimensions(kvLatent, axis: 1)
    qNope = callMultiLinear(embedQ, qNope)

    let keys = concatenated([kvLatent, kPe], axis: -1)
    let values = kvLatent
    let queries = concatenated([qNope, qPe], axis: -1)

    // Dispatch through attentionWithCacheUpdate so NativeSnapMLACache executes fused decodeSnapMLA.
    var output = attentionWithCacheUpdate(
      queries: queries,
      keys: keys,
      values: values,
      cache: cache,
      scale: scale,
      mask: mask)

    output = callMultiLinear(unembedOut, output)
    output = output.transposed(0, 2, 1, 3).reshaped(B, L, -1)
    return oProj(output)
  }
}

final class NativeGLM4MoELiteMLP: Module, UnaryLayer {
  let hiddenSize: Int
  let intermediateSize: Int

  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "up_proj") var upProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear

  init(_ config: NativeGLM4MoELiteConfiguration, hiddenSize: Int? = nil, intermediateSize: Int? = nil) {
    self.hiddenSize = hiddenSize ?? config.hiddenSize
    self.intermediateSize = intermediateSize ?? config.intermediateSize
    _gateProj.wrappedValue = Linear(self.hiddenSize, self.intermediateSize, bias: false)
    _upProj.wrappedValue = Linear(self.hiddenSize, self.intermediateSize, bias: false)
    _downProj.wrappedValue = Linear(self.intermediateSize, self.hiddenSize, bias: false)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    downProj(silu(gateProj(x)) * upProj(x))
  }
}

final class NativeGLM4MoELiteGate: Module {
  let topK: Int
  let normTopkProb: Bool
  let nRoutedExperts: Int
  let routedScalingFactor: Float
  let nGroup: Int
  let topkGroup: Int

  @ParameterInfo(key: "weight") var weight: MLXArray
  @ParameterInfo(key: "e_score_correction_bias") var eScoreCorrectionBias: MLXArray

  init(_ config: NativeGLM4MoELiteConfiguration) {
    guard let nRoutedExperts = config.nRoutedExperts else {
      preconditionFailure("NativeGLM4MoELiteGate requires nRoutedExperts")
    }
    precondition(config.topkMethod == "noaux_tc", "Unsupported topk method.")
    self.topK = config.numExpertsPerTok
    self.normTopkProb = config.normTopkProb
    self.nRoutedExperts = nRoutedExperts
    self.routedScalingFactor = config.routedScalingFactor
    self.nGroup = config.nGroup
    self.topkGroup = config.topkGroup
    _weight.wrappedValue = zeros([nRoutedExperts, config.hiddenSize])
    _eScoreCorrectionBias.wrappedValue = zeros([nRoutedExperts])
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> (MLXArray, MLXArray) {
    let hiddenStates = x.matmul(weight.T)
    let originalScores = sigmoid(hiddenStates.asType(.float32))
    var selectionScores = originalScores + eScoreCorrectionBias

    if nGroup > 1 {
      selectionScores = unflatten(selectionScores, axis: -1, shape: [nGroup, -1])
      let groupScores = top(selectionScores, k: 2, axis: -1).sum(axis: -1, keepDims: true)
      let k = nGroup - topkGroup
      let groupIdx = argPartition(groupScores, kth: k - 1, axis: -2)[.ellipsis, ..<k, 0...]
      selectionScores = putAlong(
        selectionScores, stopGradient(groupIdx), values: MLXArray(0.0), axis: -2)
      selectionScores = flattened(selectionScores, start: -2, end: -1)
    }

    let k = topK
    let inds = argPartition(-selectionScores, kth: k - 1, axis: -1)[.ellipsis, ..<k]
    var selectedScores = takeAlong(originalScores, inds, axis: -1)

    if topK > 1, normTopkProb {
      let denominator = selectedScores.sum(axis: -1, keepDims: true)
      selectedScores = selectedScores / denominator
    }
    selectedScores = selectedScores * routedScalingFactor

    return (inds, selectedScores)
  }
}

/// Routed expert SwitchGLU for `glm4_moe_lite` that wires `NativeMoEPrefillPacking.pack`
/// for prefill (`indices.size >= 64`) when `ORVLET_ENGINE_SINGLE_SORT_MOE=1` and falls back
/// to `gatherSort` when `ORVLET_ENGINE_SINGLE_SORT_MOE=0` (row #3247).
final class NativeGLM4MoELiteSwitchGLU: Module {
  @ModuleInfo(key: "gate_proj") var gateProj: SwitchLinear
  @ModuleInfo(key: "up_proj") var upProj: SwitchLinear
  @ModuleInfo(key: "down_proj") var downProj: SwitchLinear

  let inputDims: Int
  let hiddenDims: Int
  let numExperts: Int

  init(inputDims: Int, hiddenDims: Int, numExperts: Int, bias: Bool = false) {
    self.inputDims = inputDims
    self.hiddenDims = hiddenDims
    self.numExperts = numExperts
    _gateProj.wrappedValue = SwitchLinear(
      inputDims: inputDims, outputDims: hiddenDims, numExperts: numExperts, bias: bias)
    _upProj.wrappedValue = SwitchLinear(
      inputDims: inputDims, outputDims: hiddenDims, numExperts: numExperts, bias: bias)
    _downProj.wrappedValue = SwitchLinear(
      inputDims: hiddenDims, outputDims: inputDims, numExperts: numExperts, bias: bias)
    super.init()
    self.train(false)
  }

  func callAsFunction(_ x: MLXArray, _ indices: MLXArray) -> MLXArray {
    var xExpanded = MLX.expandedDimensions(x, axes: [-2, -3])
    let doSort = indices.size >= 64
    var idx = indices
    var inverseOrder = MLXArray()

    if doSort {
      let width = x.dim(-1), routes = indices.dim(-1), tokens = x.size / width
      if let packed = NativeMoEPrefillPacking.pack(
        x.reshaped(tokens, width),
        indices: indices.reshaped(tokens, routes),
        layout: .glm5NextSwitch,
        training: training)
      {
        xExpanded = packed.input.reshaped(-1, 1, width)
        idx = packed.ids
        inverseOrder = packed.inverse
      } else {
        (xExpanded, idx, inverseOrder) = gatherSort(x: xExpanded, indices: indices)
      }
    }

    let xUp = upProj(xExpanded, idx, sortedIndices: doSort)
    let xGate = gateProj(xExpanded, idx, sortedIndices: doSort)
    let activated = compiledSiluProduct(xGate, xUp)
    var out = downProj(activated, idx, sortedIndices: doSort)
    if doSort {
      out = scatterUnsort(x: out, invOrder: inverseOrder, shape: indices.shape)
    }
    return MLX.squeezed(out, axis: -2)
  }
}

final class NativeGLM4MoELiteMoE: Module, UnaryLayer {
  let numExpertsPerTok: Int
  let gate: NativeGLM4MoELiteGate

  @ModuleInfo(key: "switch_mlp") var switchMLP: NativeGLM4MoELiteSwitchGLU
  @ModuleInfo(key: "shared_experts") var sharedExperts: NativeGLM4MoELiteMLP?

  init(_ config: NativeGLM4MoELiteConfiguration) {
    guard let nRoutedExperts = config.nRoutedExperts else {
      preconditionFailure("NativeGLM4MoELiteMoE requires nRoutedExperts")
    }
    self.numExpertsPerTok = config.numExpertsPerTok
    self.gate = NativeGLM4MoELiteGate(config)
    _switchMLP.wrappedValue = NativeGLM4MoELiteSwitchGLU(
      inputDims: config.hiddenSize,
      hiddenDims: config.moeIntermediateSize,
      numExperts: nRoutedExperts)
    if let shared = config.nSharedExperts, shared > 0 {
      _sharedExperts.wrappedValue = NativeGLM4MoELiteMLP(
        config, intermediateSize: config.moeIntermediateSize * shared)
    }
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let (inds, scores) = gate(x)
    var y = switchMLP(x, inds)
    y = weightedExpertSum(y, scores).asType(y.dtype)
    if let sharedExperts {
      y = y + sharedExperts(x)
    }
    return y
  }
}

final class NativeGLM4MoELiteDecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var attention: NativeGLM4MoELiteAttention
  let mlp: UnaryLayer

  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ config: NativeGLM4MoELiteConfiguration, layerIdx: Int) {
    _attention.wrappedValue = NativeGLM4MoELiteAttention(config)
    if config.nRoutedExperts != nil,
      layerIdx >= config.firstKDenseReplace,
      layerIdx % config.moeLayerFreq == 0
    {
      self.mlp = NativeGLM4MoELiteMoE(config)
    } else {
      self.mlp = NativeGLM4MoELiteMLP(config)
    }
    _inputLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    _postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(
    _ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?
  ) -> MLXArray {
    let r = attention(inputLayerNorm(x), mask: mask, cache: cache)
    let h = x + r
    let r2 = mlp(postAttentionLayerNorm(h))
    return h + r2
  }
}

final class NativeGLM4MoELiteModelInner: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  let layers: [NativeGLM4MoELiteDecoderLayer]
  let norm: RMSNorm

  init(_ config: NativeGLM4MoELiteConfiguration) {
    precondition(config.vocabularySize > 0)
    _embedTokens.wrappedValue = Embedding(
      embeddingCount: config.vocabularySize, dimensions: config.hiddenSize)
    self.layers = (0 ..< config.hiddenLayers).map { idx in
      NativeGLM4MoELiteDecoderLayer(config, layerIdx: idx)
    }
    self.norm = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    super.init()
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]? = nil) -> MLXArray {
    var h = embedTokens(inputs)
    let mask = createAttentionMask(h: h, cache: cache?.first)
    for (i, layer) in layers.enumerated() {
      h = layer(h, mask: mask, cache: cache?[i])
    }
    return norm(h)
  }
}

enum NativeSnapMLAFactory {
  @TaskLocal static var requested = false

  static func forLanguageModel(family: String?) -> LLMModelFactory {
    guard requested, family == "glm4_moe_lite" else { return .shared }
    let registry = ModelTypeRegistry<LanguageModel>(creators: [
      "glm4_moe_lite": { data in
        NativeGLM4MoELiteModel(try JSONDecoder.json5().decode(NativeGLM4MoELiteConfiguration.self, from: data))
      }
    ])
    return LLMModelFactory(typeRegistry: registry, modelRegistry: LLMRegistry.shared)
  }
}

final class NativeGLM4MoELiteModel: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let vocabularySize: Int
  let kvHeads: [Int]
  let model: NativeGLM4MoELiteModelInner
  let configuration: NativeGLM4MoELiteConfiguration

  @ModuleInfo(key: "lm_head") var lmHead: Linear

  var loraLayers: [Module] { model.layers }
  var toolCallFormat: ToolCallFormat? { .glm4 }
  var reasoningConfig: ReasoningConfig? { .thinkTagsWithEnableThinking }

  init(_ args: NativeGLM4MoELiteConfiguration) {
    self.configuration = args
    self.vocabularySize = args.vocabularySize
    self.kvHeads = (0 ..< args.hiddenLayers).map { _ in args.kvHeads }
    self.model = NativeGLM4MoELiteModelInner(args)
    _lmHead.wrappedValue = Linear(args.hiddenSize, args.vocabularySize, bias: false)
    super.init()
    self.train(false)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let out = model(inputs, cache: cache)
    return lmHead(out)
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var sanitized = weights

    for l in 0 ..< configuration.hiddenLayers {
      let prefix = "model.layers.\(l)"

      for n in ["gate_proj", "down_proj", "up_proj"] {
        for k in ["weight", "scales", "biases"] {
          let key = "\(prefix).mlp.experts.0.\(n).\(k)"
          if sanitized[key] != nil, let nRoutedExperts = configuration.nRoutedExperts {
            let toJoin = (0 ..< nRoutedExperts).map { e in
              sanitized.removeValue(forKey: "\(prefix).mlp.experts.\(e).\(n).\(k)")!
            }
            sanitized["\(prefix).mlp.switch_mlp.\(n).\(k)"] = MLX.stacked(toJoin)
          }
        }
      }

      let attnPrefix = "\(prefix).self_attn"
      if sanitized["\(attnPrefix).kv_b_proj.weight"] != nil {
        let isQuantized = sanitized["\(attnPrefix).kv_b_proj.scales"] != nil
        var v = sanitized.removeValue(forKey: "\(attnPrefix).kv_b_proj.weight")!
        let headDim = configuration.qkNopeHeadDim + configuration.vHeadDim
        var inferredBits = 0
        var inferredGroupSize = 0

        if isQuantized {
          let dims = configuration.kvLoraRank
          let scales = sanitized.removeValue(forKey: "\(attnPrefix).kv_b_proj.scales")!
          let biases = sanitized.removeValue(forKey: "\(attnPrefix).kv_b_proj.biases")!
          inferredBits = (v.dim(-1) * 32) / dims
          inferredGroupSize = dims / scales.dim(-1)
          v = dequantized(
            v, scales: scales, biases: biases, groupSize: inferredGroupSize, bits: inferredBits)
        }

        let numHeads = configuration.attentionHeads
        v = v.reshaped(numHeads, headDim, -1)
        var wk = contiguous(v[0..., ..<configuration.qkNopeHeadDim, 0...].swappedAxes(-1, -2))
        var wv = contiguous(v[0..., configuration.qkNopeHeadDim..., 0...])

        if isQuantized {
          let (qWk, qWkScales, qWkBiases) = MLX.quantized(
            wk, groupSize: inferredGroupSize, bits: inferredBits)
          let (qWv, qWvScales, qWvBiases) = MLX.quantized(
            wv, groupSize: inferredGroupSize, bits: inferredBits)
          sanitized["\(attnPrefix).embed_q.scales"] = qWkScales
          sanitized["\(attnPrefix).unembed_out.scales"] = qWvScales
          sanitized["\(attnPrefix).embed_q.biases"] = qWkBiases
          sanitized["\(attnPrefix).unembed_out.biases"] = qWvBiases
          wk = qWk
          wv = qWv
        }

        sanitized["\(attnPrefix).embed_q.weight"] = wk
        sanitized["\(attnPrefix).unembed_out.weight"] = wv
      }
    }

    let numMptLayers = configuration.numNextnPredictLayers
    if numMptLayers > 0 {
      sanitized = sanitized.filter { key, _ in
        for idx in 0 ..< numMptLayers {
          if key.hasPrefix("model.layers.\(configuration.hiddenLayers + idx)") {
            return false
          }
        }
        return true
      }
    }

    return sanitized
  }
}

/// DeepSeek V3 normally expands every historical latent into a separate key and value per head.
/// Move the two halves of that projection across attention so SnapMLA can store one shared row.
final class NativeDeepseekV3SnapMLAModel: Module, LLMModel {
  private struct Block {
    let inputNorm: RMSNorm
    let postNorm: RMSNorm
    let mlp: any UnaryLayer
    let query: (MLXArray) -> MLXArray
    let kvA: Linear
    let kvNorm: RMSNorm
    let rope: any RoPELayer
    let absorb: (MLXArray) -> MLXArray
    let expand: (MLXArray) -> MLXArray
    let output: Linear

    init?(_ layer: Module, heads: Int, rank: Int, nope: Int, ropeDim: Int, valueDim: Int) {
      let modules = Dictionary(uniqueKeysWithValues: layer.namedModules())
      guard let inputNorm = modules["input_layernorm"] as? RMSNorm,
        let postNorm = modules["post_attention_layernorm"] as? RMSNorm,
        let mlp = modules["mlp"] as? any UnaryLayer,
        let kvA = modules["self_attn.kv_a_proj_with_mqa"] as? Linear,
        let kvNorm = modules["self_attn.kv_a_layernorm"] as? RMSNorm,
        let kvB = modules["self_attn.kv_b_proj"] as? Linear,
        kvB.bias == nil, kvB.shape == (heads * (nope + valueDim), rank),
        let rope = modules["self_attn.rope"] as? any RoPELayer,
        let output = modules["self_attn.o_proj"] as? Linear else { return nil }

      if let direct = modules["self_attn.q_proj"] as? Linear {
        query = { direct($0) }
      } else if let a = modules["self_attn.q_a_proj"] as? Linear,
        let norm = modules["self_attn.q_a_layernorm"] as? RMSNorm,
        let b = modules["self_attn.q_b_proj"] as? Linear {
        query = { b(norm(a($0))) }
      } else { return nil }

      func rows(_ a: MLXArray) -> (key: MLXArray, value: MLXArray) {
        let grouped = a.reshaped(heads, nope + valueDim, -1)
        return (grouped[0..., ..<nope, 0...], grouped[0..., nope..., 0...])
      }
      let w = rows(kvB.weight)
      if let quant = kvB as? QuantizedLinear {
        guard quant.mode == .affine, let biases = quant.biases else { return nil }
        let s = rows(quant.scales), b = rows(biases)
        absorb = { quantizedMM($0, w.key, scales: s.key, biases: b.key, transpose: false,
          groupSize: quant.groupSize, bits: quant.bits) }
        expand = { quantizedMM($0, w.value, scales: s.value, biases: b.value, transpose: true,
          groupSize: quant.groupSize, bits: quant.bits) }
      } else {
        absorb = { matmul($0, w.key) }
        expand = { matmul($0, w.value.swappedAxes(-1, -2)) }
      }
      self.inputNorm = inputNorm
      self.postNorm = postNorm
      self.mlp = mlp
      self.kvA = kvA
      self.kvNorm = kvNorm
      self.rope = rope
      self.output = output
    }
  }

  let base: DeepseekV3Model
  private let embedding: Embedding
  private let norm: RMSNorm
  private let head: Linear
  private let blocks: [Block]
  private let heads: Int
  private let rank: Int
  private let nope: Int
  private let ropeDim: Int
  private let scale: Float
  var loraLayers: [Module] { base.loraLayers }
  var toolCallFormat: ToolCallFormat? { base.toolCallFormat }
  var reasoningConfig: ReasoningConfig? { base.reasoningConfig }

  init?(_ base: DeepseekV3Model, geometry: KVCacheGeometry) {
    guard let mla = geometry.latent, let rank = mla.kvLoraRank,
      let ropeDim = mla.qkRopeHeadDim, ropeDim > 0, mla.keyHeadDim > ropeDim else { return nil }
    let modules = Dictionary(uniqueKeysWithValues: base.namedModules())
    guard let embedding = modules["model.embed_tokens"] as? Embedding, let norm = modules["model.norm"] as? RMSNorm,
      let head = modules["lm_head"] as? Linear else { return nil }
    let heads = geometry.attentionHeads, nope = mla.keyHeadDim - ropeDim
    let blocks = base.loraLayers.compactMap {
      Block($0, heads: heads, rank: rank, nope: nope, ropeDim: ropeDim, valueDim: mla.valueHeadDim)
    }
    guard blocks.count == geometry.layers, blocks.count == base.loraLayers.count else { return nil }
    self.base = base
    self.embedding = embedding
    self.norm = norm
    self.head = head
    self.blocks = blocks
    self.heads = heads
    self.rank = rank
    self.nope = nope
    self.ropeDim = ropeDim
    self.scale = (mla.attentionScaleMultiplier ?? 1) / sqrt(Float(mla.keyHeadDim))
    super.init()
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] { try base.newCache(parameters: parameters) }

  func callAsFunction(_ tokens: MLXArray, cache: [KVCache]?) -> MLXArray {
    guard let layers = cache as? [NativeSnapMLACache], layers.count == blocks.count else {
      return base(tokens, cache: cache)
    }
    var h = embedding(tokens)
    let mask = createAttentionMask(h: h, cache: layers.first)
    let batch = tokens.dim(0), length = tokens.dim(1)
    for (block, layer) in zip(blocks, layers) {
      let x = block.inputNorm(h)
      let q = block.query(x).reshaped(batch, length, heads, nope + ropeDim).transposed(0, 2, 1, 3)
      let kv = block.kvA(x)
      let latent = block.kvNorm(kv[.ellipsis, ..<rank]).expandedDimensions(axis: 1)
      let offset = layer.ropeOffset
      let kPe = applyRotaryPosition(block.rope, to: kv[.ellipsis, rank...].expandedDimensions(axis: 1), offset: offset)
      let qPe = applyRotaryPosition(block.rope, to: q[.ellipsis, nope...], offset: offset)
      let query = concatenated([block.absorb(q[.ellipsis, ..<nope]), qPe], axis: -1)
      let result = layer.updateAndAttend(queries: query, keys: kPe, values: latent, scale: scale, mask: mask)
      h = h + block.output(block.expand(result).transposed(0, 2, 1, 3).reshaped(batch, length, -1))
      h = h + block.mlp(block.postNorm(h))
    }
    return head(norm(h))
  }
}
