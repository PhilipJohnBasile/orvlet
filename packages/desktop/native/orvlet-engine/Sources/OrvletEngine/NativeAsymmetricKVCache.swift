// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// General asymmetric KV-cache quantization supporting any (keyBits: 16|8|4, valueBits: 16|8|4|3)
// combination with affine or orthogonal-rotation Lloyd-Max (Polar/TurboQuant) 3/4-bit value
// quantization (specs/asymmetric-kv-and-snapmla.md).

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// MARK: - TurboQuant (Orthogonal Rotation + Beta Lloyd-Max Codebook) Codec

/// Clean-room MLX Swift implementation of TurboQuant Algorithm 1 (random orthogonal rotation plus
/// Beta-distributed Lloyd-Max scalar quantization with bit-packed 3-bit and 4-bit codes and FP16
/// per-vector L2 norms) for arbitrary head and latent dimensions.
enum NativeTurboQuantCodec {
  static let defaultSeed: UInt64 = 0x5451_5641_4C55_4531
  static let supportedBits: Set<Int> = [3, 4]

  private struct RotationKey: Hashable {
    let dim: Int
    let seed: UInt64
  }

  private struct CodebookKey: Hashable {
    let dim: Int
    let bits: Int
  }

  private static let lock = NSLock()
  nonisolated(unsafe) private static var rotationCache: [RotationKey: (forward: MLXArray, inverse: MLXArray)] = [:]
  nonisolated(unsafe) private static var codebookCache: [CodebookKey: (centroids: MLXArray, boundaries: MLXArray)] = [:]

  /// Deterministic SplitMix64 PRNG so rotation matrices are reproducible across runs and devices.
  private struct SplitMix64 {
    var state: UInt64
    mutating func next() -> UInt64 {
      state &+= 0x9E37_79B9_7F4A_7C15
      var z = state
      z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
      z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
      return z ^ (z >> 31)
    }
    mutating func nextUniform() -> Double {
      // Strictly in (0, 1) for Box-Muller stability.
      let value = Double(next() >> 11) * (1.0 / Double(1 << 53))
      return min(max(value, 1e-12), 1.0 - 1e-12)
    }
  }

  /// Cached orthogonal rotation matrix `R` (`[dim, dim]`, float32) and its transpose `R^T`.
  /// Uses a randomized normalized Walsh-Hadamard matrix for power-of-2 dimensions (exact orthogonality,
  /// O(d^2) build) and Double-precision Modified Gram-Schmidt for arbitrary non-power-of-2 dimensions.
  static func rotation(dim: Int, seed: UInt64) -> (forward: MLXArray, inverse: MLXArray) {
    precondition(dim > 0, "TurboQuant rotation dimension must be positive.")
    let key = RotationKey(dim: dim, seed: seed)
    if let cached = lock.withLock({ rotationCache[key] }) {
      return cached
    }

    var rng = SplitMix64(state: seed ^ UInt64(dim) &* 0x9E37_79B9_7F4A_7C15)
    var matrix = [Float](repeating: 0, count: dim * dim)

    if dim > 0 && (dim & (dim - 1)) == 0 {
      // Randomized normalized Walsh-Hadamard matrix: R = diag(s) * H_d / sqrt(d)
      let scale = Float(1.0 / sqrt(Double(dim)))
      var signs = [Float](repeating: 1, count: dim)
      for i in 0 ..< dim {
        signs[i] = (rng.next() & 1) == 0 ? 1.0 : -1.0
      }
      for r in 0 ..< dim {
        let s = signs[r] * scale
        let rowOffset = r * dim
        for c in 0 ..< dim {
          let parity = (r & c).nonzeroBitCount & 1
          matrix[rowOffset + c] = parity == 0 ? s : -s
        }
      }
    } else {
      // General deterministic orthogonal matrix via Box-Muller Gaussian + Modified Gram-Schmidt.
      var columns = [[Double]](repeating: [Double](repeating: 0, count: dim), count: dim)
      for c in 0 ..< dim {
        var r = 0
        while r < dim {
          let u1 = rng.nextUniform()
          let u2 = rng.nextUniform()
          let radius = sqrt(-2.0 * log(u1))
          let theta = 2.0 * Double.pi * u2
          columns[c][r] = radius * cos(theta)
          if r + 1 < dim {
            columns[c][r + 1] = radius * sin(theta)
          }
          r += 2
        }
        // Two passes of Modified Gram-Schmidt for machine-precision orthogonality.
        for _ in 0 ..< 2 {
          for prev in 0 ..< c {
            var dot = 0.0
            for i in 0 ..< dim { dot += columns[prev][i] * columns[c][i] }
            for i in 0 ..< dim { columns[c][i] -= dot * columns[prev][i] }
          }
        }
        var normSq = 0.0
        for i in 0 ..< dim { normSq += columns[c][i] * columns[c][i] }
        let invNorm = 1.0 / max(sqrt(normSq), 1e-12)
        for i in 0 ..< dim { columns[c][i] *= invNorm }
      }
      for r in 0 ..< dim {
        for c in 0 ..< dim {
          matrix[r * dim + c] = Float(columns[c][r])
        }
      }
    }

    let forward = MLXArray(matrix, [dim, dim])
    let inverse = forward.transposed()
    eval(forward, inverse)
    let pair = (forward: forward, inverse: inverse)
    lock.withLock {
      if rotationCache.count >= 64 { rotationCache.removeAll(keepingCapacity: true) }
      rotationCache[key] = pair
    }
    return pair
  }

  /// Cached optimal Lloyd-Max centroids and midpoint boundaries for unit-sphere rotated coordinates
  /// following Beta((d-1)/2, (d-1)/2) on [-1, 1].
  static func codebook(dim: Int, bits: Int) -> (centroids: MLXArray, boundaries: MLXArray) {
    precondition(dim > 0 && supportedBits.contains(bits), "TurboQuant codebook requires dim > 0 and bits in {3, 4}.")
    let key = CodebookKey(dim: dim, bits: bits)
    if let cached = lock.withLock({ codebookCache[key] }) {
      return cached
    }

    let levels = 1 << bits
    let gridCount = 4096
    let sigma = 1.0 / sqrt(Double(max(1, dim)))
    let halfSpan = min(1.0, max(5.0 * sigma, 0.25))
    var grid = [Double](repeating: 0, count: gridCount)
    var weights = [Double](repeating: 0, count: gridCount)
    let exponent = max(0.0, Double(dim - 3) / 2.0)

    for i in 0 ..< gridCount {
      let x = -halfSpan + (2.0 * halfSpan) * Double(i) / Double(gridCount - 1)
      grid[i] = x
      if dim >= 4 {
        let base = max(1.0 - x * x, 1e-30)
        weights[i] = pow(base, exponent)
      } else {
        weights[i] = exp(-0.5 * (x / sigma) * (x / sigma))
      }
    }

    let totalWeight = weights.reduce(0, +)
    var centroids = [Double](repeating: 0, count: levels)
    var cumWeight = 0.0
    var ci = 0
    for i in 0 ..< gridCount where ci < levels {
      cumWeight += weights[i]
      let target = (Double(ci) + 0.5) / Double(levels) * totalWeight
      if cumWeight >= target {
        centroids[ci] = grid[i]
        ci += 1
      }
    }
    while ci < levels {
      centroids[ci] = (ci > 0 ? centroids[ci - 1] : 0) + sigma * 0.5
      ci += 1
    }

    // Lloyd-Max iterations with midpoint partitions.
    for _ in 0 ..< 48 {
      var sums = [Double](repeating: 0, count: levels)
      var counts = [Double](repeating: 0, count: levels)
      var idx = 0
      for i in 0 ..< gridCount {
        let x = grid[i]
        while idx + 1 < levels && x > 0.5 * (centroids[idx] + centroids[idx + 1]) {
          idx += 1
        }
        sums[idx] += x * weights[i]
        counts[idx] += weights[i]
      }
      for j in 0 ..< levels where counts[j] > 0 {
        centroids[j] = sums[j] / counts[j]
      }
      // Enforce exact odd symmetry around zero for zero-mean Beta distribution.
      for j in 0 ..< (levels / 2) {
        let mag = 0.5 * (abs(centroids[j]) + abs(centroids[levels - 1 - j]))
        centroids[j] = -mag
        centroids[levels - 1 - j] = mag
      }
    }

    let centroidFloats = centroids.map(Float.init)
    var boundaryFloats = [Float]()
    boundaryFloats.reserveCapacity(levels - 1)
    for j in 0 ..< (levels - 1) {
      boundaryFloats.append(0.5 * (centroidFloats[j] + centroidFloats[j + 1]))
    }

    let cArr = MLXArray(centroidFloats)
    let bArr = MLXArray(boundaryFloats)
    eval(cArr, bArr)
    let pair = (centroids: cArr, boundaries: bArr)
    lock.withLock {
      if codebookCache.count >= 64 { codebookCache.removeAll(keepingCapacity: true) }
      codebookCache[key] = pair
    }
    return pair
  }

  /// Packed byte width per vector of length `dim` at `bits` (3 or 4).
  static func packedWidth(dim: Int, bits: Int) -> Int {
    if bits == 4 { return (dim + 1) / 2 }
    // 3-bit packs 8 symbols (24 bits) into 3 bytes.
    return ((dim + 7) / 8) * 3
  }

  /// Bit-packs `uint8` indices `[..., dim]` into `uint8` bytes `[..., packedWidth(dim, bits)]`.
  static func packIndices(_ indices: MLXArray, dim: Int, bits: Int) -> MLXArray {
    let prefix = Array(indices.shape.dropLast())
    if bits == 4 {
      let paddedDim = ((dim + 1) / 2) * 2
      let source: MLXArray
      if paddedDim > dim {
        source = concatenated([indices, MLXArray.zeros(prefix + [paddedDim - dim], dtype: .uint8)], axis: -1)
      } else {
        source = indices
      }
      let pairs = source.reshaped(prefix + [paddedDim / 2, 2])
      let lo = pairs[.ellipsis, 0] & MLXArray(UInt8(0x0F))
      let hi = (pairs[.ellipsis, 1] & MLXArray(UInt8(0x0F))) << MLXArray(UInt8(4))
      return lo | hi
    }
    // 3-bit packing: 8 x 3-bit values -> 3 bytes.
    let groups = (dim + 7) / 8
    let paddedDim = groups * 8
    let source: MLXArray
    if paddedDim > dim {
      source = concatenated([indices, MLXArray.zeros(prefix + [paddedDim - dim], dtype: .uint8)], axis: -1)
    } else {
      source = indices
    }
    let g = source.reshaped(prefix + [groups, 8])
    let mask3 = MLXArray(UInt8(0x07))
    let a0 = g[.ellipsis, 0] & mask3
    let a1 = g[.ellipsis, 1] & mask3
    let a2 = g[.ellipsis, 2] & mask3
    let a3 = g[.ellipsis, 3] & mask3
    let a4 = g[.ellipsis, 4] & mask3
    let a5 = g[.ellipsis, 5] & mask3
    let a6 = g[.ellipsis, 6] & mask3
    let a7 = g[.ellipsis, 7] & mask3

    let b0 = a0 | (a1 << MLXArray(UInt8(3))) | ((a2 & MLXArray(UInt8(0x03))) << MLXArray(UInt8(6)))
    let b1 = (a2 >> MLXArray(UInt8(2))) | (a3 << MLXArray(UInt8(1))) | (a4 << MLXArray(UInt8(4))) | ((a5 & MLXArray(UInt8(0x01))) << MLXArray(UInt8(7)))
    let b2 = (a5 >> MLXArray(UInt8(1))) | (a6 << MLXArray(UInt8(2))) | (a7 << MLXArray(UInt8(5)))
    return stacked([b0, b1, b2], axis: -1).reshaped(prefix + [groups * 3])
  }

  /// Unpacks `uint8` packed bytes `[..., packedWidth]` back to `int32` codebook indices `[..., dim]`.
  static func unpackIndices(_ packed: MLXArray, dim: Int, bits: Int) -> MLXArray {
    let prefix = Array(packed.shape.dropLast())
    if bits == 4 {
      let lo = packed & MLXArray(UInt8(0x0F))
      let hi = (packed >> MLXArray(UInt8(4))) & MLXArray(UInt8(0x0F))
      let unpacked = stacked([lo, hi], axis: -1).reshaped(prefix + [packed.dim(-1) * 2])
      return unpacked[.ellipsis, ..<dim].asType(.int32)
    }
    let groups = packed.dim(-1) / 3
    let g = packed.reshaped(prefix + [groups, 3])
    let b0 = g[.ellipsis, 0]
    let b1 = g[.ellipsis, 1]
    let b2 = g[.ellipsis, 2]
    let mask3 = MLXArray(UInt8(0x07))

    let a0 = b0 & mask3
    let a1 = (b0 >> MLXArray(UInt8(3))) & mask3
    let a2 = ((b0 >> MLXArray(UInt8(6))) & MLXArray(UInt8(0x03))) | ((b1 & MLXArray(UInt8(0x01))) << MLXArray(UInt8(2)))
    let a3 = (b1 >> MLXArray(UInt8(1))) & mask3
    let a4 = (b1 >> MLXArray(UInt8(4))) & mask3
    let a5 = ((b1 >> MLXArray(UInt8(7))) & MLXArray(UInt8(0x01))) | ((b2 & MLXArray(UInt8(0x03))) << MLXArray(UInt8(1)))
    let a6 = (b2 >> MLXArray(UInt8(2))) & mask3
    let a7 = (b2 >> MLXArray(UInt8(5))) & mask3
    let unpacked = stacked([a0, a1, a2, a3, a4, a5, a6, a7], axis: -1).reshaped(prefix + [groups * 8])
    return unpacked[.ellipsis, ..<dim].asType(.int32)
  }

  /// Quantizes `[..., dim]` into bit-packed 3/4-bit codes (`uint8`) and per-vector FP16 L2 norms.
  static func encode(_ input: MLXArray, bits: Int, seed: UInt64 = defaultSeed) -> (packed: MLXArray, norms: MLXArray) {
    let dim = input.dim(-1)
    let f32 = input.asType(.float32)
    let normsF32 = sqrt(sum(f32 * f32, axis: -1, keepDims: true))
    let safeNorms = maximum(normsF32, MLXArray(Float(1e-8)))
    let normalized = f32 / safeNorms
    let rot = rotation(dim: dim, seed: seed)
    let rotated = matmul(normalized, rot.forward)
    let cb = codebook(dim: dim, bits: bits)
    let indices = sum((rotated.expandedDimensions(axis: -1) .> cb.boundaries).asType(.uint8), axis: -1).asType(.uint8)
    let packed = packIndices(indices, dim: dim, bits: bits).asType(.uint8)
    let norms = normsF32.asType(.float16)
    return (packed, norms)
  }

  /// Reconstructs `[..., dim]` in the rotated basis (skipping `R^T`) so SDPA can factor `R^T`
  /// out of the sequence dimension onto the much smaller query output `[B, Q_HEADS, L_q, dim]`.
  static func decodeRotated(
    packed: MLXArray, norms: MLXArray, dim: Int, bits: Int, dtype: DType
  ) -> MLXArray {
    let indices = unpackIndices(packed, dim: dim, bits: bits)
    let cb = codebook(dim: dim, bits: bits)
    let quantizedRotated = cb.centroids[indices]
    return (quantizedRotated * norms.asType(.float32)).asType(dtype)
  }

  /// Reconstructs `[..., dim]` in `dtype` from bit-packed codes and FP16 L2 norms.
  static func decode(
    packed: MLXArray, norms: MLXArray, dim: Int, bits: Int, seed: UInt64 = defaultSeed, dtype: DType
  ) -> MLXArray {
    let indices = unpackIndices(packed, dim: dim, bits: bits)
    let cb = codebook(dim: dim, bits: bits)
    let quantizedRotated = cb.centroids[indices]
    let rot = rotation(dim: dim, seed: seed)
    let unrotated = matmul(quantizedRotated, rot.inverse)
    let restored = unrotated * norms.asType(.float32)
    return restored.asType(dtype)
  }
}

// MARK: - General Asymmetric KV Cache

protocol AsymmetricKVAllocationReporting: AnyObject {
  func attachAllocationIfNeeded(_ counter: AsymmetricKVAllocation)
}

/// Capacity of the asymmetric layer buffers owned by one model load.
final class AsymmetricKVAllocation: @unchecked Sendable {
  private let lock = NSLock()
  private var resident = 0
  private var peak = 0

  func adjust(by delta: Int) {
    lock.withLock {
      resident += delta
      peak = max(peak, resident)
    }
  }

  var snapshot: (resident: Int, peak: Int) {
    lock.withLock { (resident, peak) }
  }
}

/// General MLX key/value cache supporting arbitrary asymmetric key and value precisions:
/// `(keyBits: 16|8|4, valueBits: 16|8|4|3)` with group-wise affine or Polar/TurboQuant 3/4-bit
/// values, geometric 256-row growth, trimming, copying, serialization, exact byte accounting,
/// and `storedForm` parity inspection (specs/asymmetric-kv-and-snapmla.md).
final class NativeAsymmetricKVCache: KVCacheAttentionProtocol, AsymmetricKVAllocationReporting {
  enum Storage {
    case raw(MLXArray)
    case affine(words: MLXArray, scales: MLXArray, biases: MLXArray)
    case turboQuant(packed: MLXArray, norms: MLXArray)
  }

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
  private static let fusedDecodeSwitch = FusedDecodeSwitch(environmentDisableKey: "ORVLET_ENGINE_ASYM_KV_DISABLE_FUSED", key: "asymmetricKV")
  /// Fused decode on (the default) or the dequantize-then-SDPA fallback. Parity tests flip it per thread.
  static var fusedDecodeEnabled: Bool {
    get { fusedDecodeSwitch.value }
    set { fusedDecodeSwitch.value = newValue }
  }

  let precision: AsymmetricKVPrecision
  let rotationSeed: UInt64
  var keyBits: Int { precision.keyBits }
  var valueBits: Int { precision.valueBits }
  var valueQuantMode: KVValueQuantMode { precision.valueQuantMode }
  var groupSize: Int { precision.groupSize }

  private var keyStorage: Storage?
  private var valueStorage: Storage?
  private var tailKeys: MLXArray?
  private var tailValues: MLXArray?
  private(set) var tailCount: Int = 0
  private(set) var headDim: Int = 0
  private(set) var quantizedOffset: Int = 0
  var offset: Int { quantizedOffset + tailCount }
  private var lastWindowSize: Int?
  var maxSize: Int? { nil }

  init(precision: AsymmetricKVPrecision, rotationSeed: UInt64 = NativeTurboQuantCodec.defaultSeed,
    allocationCounter: AsymmetricKVAllocation? = nil) {
    precondition(precision.isValid, precision.problem ?? "Invalid asymmetric KV precision.")
    self.precision = precision
    self.allocationCounter = allocationCounter
    self.rotationSeed = rotationSeed
  }

  convenience init(
    keyBits: Int,
    valueBits: Int,
    valueQuantMode: KVValueQuantMode = .affine,
    groupSize: Int = AsymmetricKVPrecision.defaultGroupSize,
    rotationSeed: UInt64 = NativeTurboQuantCodec.defaultSeed
  ) {
    self.init(
      precision: AsymmetricKVPrecision(
        keyBits: keyBits, valueBits: valueBits, valueQuantMode: valueQuantMode, groupSize: groupSize),
      rotationSeed: rotationSeed)
  }

  private var capacity: Int {
    guard let keyStorage else { return 0 }
    return Self.rows(of: keyStorage)
  }

  private static func rows(of storage: Storage) -> Int {
    switch storage {
    case .raw(let a): a.dim(-2)
    case .affine(let w, _, _): w.dim(-2)
    case .turboQuant(let p, _): p.dim(-2)
    }
  }

  /// Exact bytes per token for one full-attention layer across `kvHeads` heads.
  static func bytesPerToken(
    kvHeads: Int, headDim: Int, precision: AsymmetricKVPrecision, elementBytes: Int = 2
  ) -> Int {
    precision.layerBytesPerToken(kvHeads: kvHeads, headDim: headDim, elementBytes: elementBytes)
  }

  func bytesPerToken(kvHeads: Int, headDim: Int, elementBytes: Int = 2) -> Int {
    Self.bytesPerToken(kvHeads: kvHeads, headDim: headDim, precision: precision, elementBytes: elementBytes)
  }

  /// Live tensor storage bytes currently allocated in this cache (capacity-sized buffers).
  var allocatedBytes: Int {
    let active = innerState().reduce(0) { $0 + $1.nbytes }
    return tailCount > 0 ? active : active + (tailKeys?.nbytes ?? 0) + (tailValues?.nbytes ?? 0)
  }

  /// Exact storage bytes occupied by the `offset` committed tokens (excluding geometric slack).
  var liveBytes: Int {
    state.reduce(0) { $0 + $1.nbytes }
  }

  func innerState() -> [MLXArray] {
    var arrays: [MLXArray] = []
    appendArrays(of: keyStorage, to: &arrays)
    appendArrays(of: valueStorage, to: &arrays)
    if tailCount > 0 {
      if let tk = tailKeys { arrays.append(tk) }
      if let tv = tailValues { arrays.append(tv) }
    }
    return arrays
  }

  /// Flushes any buffered single-token FP16/BF16 tail into the quantized cache buffers.
  func flushTail() {
    guard tailCount > 0, let tk = tailKeys, let tv = tailValues else { return }
    let count = tailCount
    tailCount = 0
    appendQuantized(keys: tk[.ellipsis, ..<count, 0...], values: tv[.ellipsis, ..<count, 0...])
  }

  private func appendArrays(of storage: Storage?, to arrays: inout [MLXArray]) {
    guard let storage else { return }
    switch storage {
    case .raw(let a): arrays.append(a)
    case .affine(let w, let s, let b): arrays.append(contentsOf: [w, s, b])
    case .turboQuant(let p, let n): arrays.append(contentsOf: [p, n])
    }
  }

  private func encodeKeys(_ keys: MLXArray) -> Storage {
    if precision.keyBits == 16 {
      return .raw(keys)
    }
    let q = MLX.quantized(keys, groupSize: precision.groupSize, bits: precision.keyBits, mode: .affine)
    return .affine(words: q.wq, scales: q.scales, biases: q.biases ?? MLXArray.zeros(like: q.scales))
  }

  private func encodeValues(_ values: MLXArray) -> Storage {
    if precision.valueBits == 16 {
      return .raw(values)
    }
    switch precision.valueQuantMode {
    case .affine:
      let q = MLX.quantized(values, groupSize: precision.groupSize, bits: precision.valueBits, mode: .affine)
      return .affine(words: q.wq, scales: q.scales, biases: q.biases ?? MLXArray.zeros(like: q.scales))
    case .turboQuant:
      let encoded = NativeTurboQuantCodec.encode(values, bits: precision.valueBits, seed: rotationSeed)
      return .turboQuant(packed: encoded.packed, norms: encoded.norms)
    }
  }

  private func decodeKeys(_ storage: Storage, dtype: DType) -> MLXArray {
    switch storage {
    case .raw(let a): return a.dtype == dtype ? a : a.asType(dtype)
    case .affine(let w, let s, let b):
      return MLX.dequantized(w, scales: s, biases: b, groupSize: precision.groupSize, bits: precision.keyBits, mode: .affine, dtype: dtype)
    case .turboQuant(let p, let n):
      return NativeTurboQuantCodec.decode(packed: p, norms: n, dim: headDim, bits: precision.keyBits, seed: rotationSeed, dtype: dtype)
    }
  }

  private func decodeValues(_ storage: Storage, dtype: DType) -> MLXArray {
    switch storage {
    case .raw(let a): return a.dtype == dtype ? a : a.asType(dtype)
    case .affine(let w, let s, let b):
      return MLX.dequantized(w, scales: s, biases: b, groupSize: precision.groupSize, bits: precision.valueBits, mode: .affine, dtype: dtype)
    case .turboQuant(let p, let n):
      return NativeTurboQuantCodec.decode(packed: p, norms: n, dim: headDim, bits: precision.valueBits, seed: rotationSeed, dtype: dtype)
    }
  }

  private static func zeros(like source: Storage, rows: Int) -> Storage {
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

  private static func prefix(_ source: Storage, _ count: Int) -> Storage {
    switch source {
    case .raw(let a): return .raw(a[.ellipsis, ..<count, 0...])
    case .affine(let w, let s, let b):
      return .affine(words: w[.ellipsis, ..<count, 0...], scales: s[.ellipsis, ..<count, 0...], biases: b[.ellipsis, ..<count, 0...])
    case .turboQuant(let p, let n):
      return .turboQuant(packed: p[.ellipsis, ..<count, 0...], norms: n[.ellipsis, ..<count, 0...])
    }
  }

  private static func concatenate(_ a: Storage, _ b: Storage) -> Storage {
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
      preconditionFailure("Mismatched asymmetric KV storage variants during capacity growth.")
    }
  }

  private static func write(_ incoming: Storage, into target: inout Storage, at start: Int) {
    let end = start + rows(of: incoming)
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
      preconditionFailure("Mismatched asymmetric KV storage variants during write.")
    }
  }

  /// Geometric 256-row aligned capacity growth; copies only live `[0..<offset]` rows.
  private func ensureCapacity(_ needed: Int, likeKey k: Storage, likeValue v: Storage) {
    func rounded(_ rows: Int) -> Int { (rows + 255) / 256 * 256 }
    guard let currentKeys = keyStorage, let currentValues = valueStorage else {
      let rows = rounded(max(Self.minimumGrowth, needed))
      keyStorage = Self.zeros(like: k, rows: rows)
      valueStorage = Self.zeros(like: v, rows: rows)
      recordAllocation()
      return
    }
    guard needed > capacity else { return }
    let growth = rounded(max(Self.minimumGrowth, capacity / 4, needed - capacity))
    let newCapacity = capacity + growth
    keyStorage = Self.concatenate(Self.prefix(currentKeys, quantizedOffset), Self.zeros(like: currentKeys, rows: newCapacity - quantizedOffset))
    valueStorage = Self.concatenate(Self.prefix(currentValues, quantizedOffset), Self.zeros(like: currentValues, rows: newCapacity - quantizedOffset))
    recordAllocation()
  }

  /// Quantizes and appends directly into the compressed backing buffers.

  private func appendQuantized(keys newKeys: MLXArray, values newValues: MLXArray) {
    let steps = newKeys.dim(2)
    if headDim == 0 { headDim = newKeys.dim(-1) }
    let previous = quantizedOffset
    let encodedK = encodeKeys(newKeys)
    let encodedV = encodeValues(newValues)
    ensureCapacity(previous + steps, likeKey: encodedK, likeValue: encodedV)
    if var dstK = keyStorage, var dstV = valueStorage {
      Self.write(encodedK, into: &dstK, at: previous)
      Self.write(encodedV, into: &dstV, at: previous)
      keyStorage = dstK
      valueStorage = dstV
    }
    quantizedOffset = previous + steps
  }

  /// Appends new keys and values (`[batch, heads, steps, headDim]`) without dequantizing history.
  func append(keys newKeys: MLXArray, values newValues: MLXArray) {
    flushTail()
    appendQuantized(keys: newKeys, values: newValues)
  }

  /// Keys and values as the cache stores and reconstructs them (quantize then dequantize).
  func storedForm(keys: MLXArray, values: MLXArray) -> (keys: MLXArray, values: MLXArray) {
    if headDim == 0 { headDim = keys.dim(-1) }
    let encodedK = encodeKeys(keys)
    let encodedV = encodeValues(values)
    return (decodeKeys(encodedK, dtype: keys.dtype), decodeValues(encodedV, dtype: values.dtype))
  }

  /// Full history dequantized to `dtype`.
  func dequantizedHistory(dtype: DType) -> (keys: MLXArray, values: MLXArray) {
    flushTail()
    guard let k = keyStorage, let v = valueStorage, quantizedOffset > 0 else {
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "An empty asymmetric KV cache was dequantized before any keys or values were written.")
      let empty = MLXArray.zeros([1, 1, 0, max(1, headDim)], dtype: dtype)
      return (empty, empty)
    }
    return (
      decodeKeys(Self.prefix(k, quantizedOffset), dtype: dtype),
      decodeValues(Self.prefix(v, quantizedOffset), dtype: dtype)
    )
  }

  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    append(keys: keys, values: values)
    return dequantizedHistory(dtype: keys.dtype)
  }

  /// Fused `KVCacheAttentionProtocol` entry: buffers single decode tokens in a small FP16/BF16
  /// tail (flushed in bulk every `tailCapacity` tokens) and runs single-token decode through
  /// `NativeFusedAsymmetricKVAttention` without per-token quantization or history dequantization.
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

    let qLen = queries.dim(2)
    let supportsFusedMask: Bool = {
      switch mask {
      case .causal: return true
      case .none: return qLen == 1
      default: return false
      }
    }()

    // Fast path: single-token decode AND FOSCAR multi-row speculative verify (`L_q` in `1...16`)
    // over existing quantized history + tiny unquantized FP16/BF16 tail buffer.
    if Self.fusedDecodeEnabled, (1...16).contains(qLen), keys.dim(2) == qLen, qLen <= Self.tailCapacity,
      supportsFusedMask, windowSize == nil, quantizedOffset > 0, keyStorage != nil, valueStorage != nil
    {
      let batch = keys.dim(0), kvHeads = keys.dim(1), dim = keys.dim(3)
      if tailKeys == nil || tailValues == nil || tailKeys!.dtype != keys.dtype
        || tailKeys!.dim(0) != batch || tailKeys!.dim(1) != kvHeads || tailKeys!.dim(3) != dim
      {
        flushTail()
        tailKeys = MLXArray.zeros([batch, kvHeads, Self.tailCapacity, dim], dtype: keys.dtype)
        tailValues = MLXArray.zeros([batch, kvHeads, Self.tailCapacity, dim], dtype: values.dtype)
        recordAllocation()
      } else if tailCount + qLen > Self.tailCapacity {
        flushTail()
      }
      tailKeys![.ellipsis, tailCount ..< (tailCount + qLen), 0...] = keys
      tailValues![.ellipsis, tailCount ..< (tailCount + qLen), 0...] = values
      tailCount += qLen

      if let kStore = keyStorage, let vStore = valueStorage,
        let fused = NativeFusedAsymmetricKVAttention.decode(
          queries: queries,
          keyStorage: Self.prefix(kStore, quantizedOffset),
          valueStorage: Self.prefix(vStore, quantizedOffset),
          precision: precision,
          rotationSeed: rotationSeed,
          scale: scale,
          windowSize: nil,
          tail: (tailKeys!, tailValues!, tailCount))
      {
        if tailCount >= Self.tailCapacity { flushTail() }
        return fused
      }
      // Unsupported shape: flush buffered tokens into quantized history and fall through.
      flushTail()
    } else {
      append(keys: keys, values: values)
      if Self.fusedDecodeEnabled, qLen == 1, isCausalOrNone,
        let kStore = keyStorage, let vStore = valueStorage, quantizedOffset > 0,
        let fused = NativeFusedAsymmetricKVAttention.decode(
          queries: queries,
          keyStorage: Self.prefix(kStore, quantizedOffset),
          valueStorage: Self.prefix(vStore, quantizedOffset),
          precision: precision,
          rotationSeed: rotationSeed,
          scale: scale,
          windowSize: windowSize)
      {
        return fused
      }
    }

    if Self.fusedDecodeEnabled, let kStore = keyStorage, let vStore = valueStorage, quantizedOffset > 0,
      case .turboQuant(let vPacked, let vNorms) = Self.prefix(vStore, quantizedOffset)
    {
      // Prefill or multi-row fallback with TurboQuant values: keep V in rotated basis during SDPA
      // and apply R^T once on the query-sized output instead of across all T history rows.
      let allKeys = decodeKeys(Self.prefix(kStore, quantizedOffset), dtype: queries.dtype)
      let allValuesRot = NativeTurboQuantCodec.decodeRotated(
        packed: vPacked, norms: vNorms, dim: headDim, bits: precision.valueBits, dtype: queries.dtype)
      let rotOut = MLXFast.scaledDotProductAttention(
        queries: queries, keys: allKeys, values: allValuesRot, scale: scale, mask: mask)
      let rot = NativeTurboQuantCodec.rotation(dim: headDim, seed: rotationSeed)
      return matmul(rotOut.asType(.float32), rot.inverse).asType(queries.dtype)
    }
    let (allKeys, allValues) = dequantizedHistory(dtype: queries.dtype)
    return MLXFast.scaledDotProductAttention(
      queries: queries, keys: allKeys, values: allValues, scale: scale, mask: mask)
  }

  private var expectedKeyArrayCount: Int { precision.keyBits == 16 ? 1 : 3 }
  private var expectedValueArrayCount: Int {
    if precision.valueBits == 16 { return 1 }
    return precision.valueQuantMode == .turboQuant ? 2 : 3
  }

  var state: [MLXArray] {
    get {
      flushTail()
      guard let k = keyStorage, let v = valueStorage, quantizedOffset > 0 else { return [] }
      var out: [MLXArray] = []
      appendArrays(of: Self.prefix(k, quantizedOffset), to: &out)
      appendArrays(of: Self.prefix(v, quantizedOffset), to: &out)
      return out
    }
    set {
      defer { recordAllocation() }
      tailCount = 0
      if newValue.isEmpty {
        keyStorage = nil
        valueStorage = nil
        quantizedOffset = 0
        return
      }
      let kCount = expectedKeyArrayCount
      let vCount = expectedValueArrayCount
      guard newValue.count == kCount + vCount else {
        keyStorage = nil
        valueStorage = nil
        quantizedOffset = 0
        return
      }
      let kSlice = Array(newValue[0 ..< kCount])
      let vSlice = Array(newValue[kCount ..< (kCount + vCount)])
      keyStorage = kCount == 1 ? .raw(kSlice[0]) : .affine(words: kSlice[0], scales: kSlice[1], biases: kSlice[2])
      if vCount == 1 {
        valueStorage = .raw(vSlice[0])
      } else if vCount == 2 {
        valueStorage = .turboQuant(packed: vSlice[0], norms: vSlice[1])
      } else {
        valueStorage = .affine(words: vSlice[0], scales: vSlice[1], biases: vSlice[2])
      }
    }
  }

  var metaState: [String] {
    get {
      flushTail()
      return [
        String(quantizedOffset),
        String(precision.keyBits),
        String(precision.valueBits),
        precision.valueQuantMode.rawValue,
        String(precision.groupSize),
        String(headDim),
        String(rotationSeed),
      ]
    }
    set {
      defer { recordAllocation() }
      tailCount = 0
      guard newValue.count == 7,
        let parsedOffset = Int(newValue[0]), parsedOffset >= 0,
        Int(newValue[1]) == precision.keyBits,
        Int(newValue[2]) == precision.valueBits,
        newValue[3] == precision.valueQuantMode.rawValue,
        Int(newValue[4]) == precision.groupSize,
        let parsedHeadDim = Int(newValue[5]), parsedHeadDim >= 0,
        UInt64(newValue[6]) == rotationSeed
      else {
        keyStorage = nil
        valueStorage = nil
        quantizedOffset = 0
        return
      }
      quantizedOffset = parsedOffset
      headDim = parsedHeadDim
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
    let cloned = NativeAsymmetricKVCache(precision: precision, rotationSeed: rotationSeed, allocationCounter: allocationCounter)
    cloned.headDim = headDim
    let current = state
    if !current.isEmpty {
      cloned.state = current.map { $0[.ellipsis] }
    }
    cloned.quantizedOffset = quantizedOffset
    return cloned
  }
}

/// Wraps a `LanguageModel` so its full-attention `KVCacheSimple` layers use `NativeAsymmetricKVCache`
/// (or `NativeSnapMLACache` for absorbed-MLA architectures such as `GLM4MoELiteModel`), while
/// sliding-window and recurrent state caches remain untouched.
final class LabAsymmetricKVModelAdapter: Module, LanguageModel {
  let base: any LanguageModel
  let precision: AsymmetricKVPrecision
  let snapMLAGeometry: (kvLoraRank: Int, qkRopeHeadDim: Int)?
  let allocationCounter: AsymmetricKVAllocation?
  let prefillChunk: Int
  var toolCallFormat: ToolCallFormat? { base.toolCallFormat }
  var reasoningConfig: ReasoningConfig? { base.reasoningConfig }

  init(
    base: any LanguageModel,
    precision: AsymmetricKVPrecision,
    snapMLAGeometry: (kvLoraRank: Int, qkRopeHeadDim: Int)? = nil,
    allocationCounter: AsymmetricKVAllocation? = nil,
    prefillChunk: Int = KVCacheGeometry.prefillChunkTokens
  ) {
    precondition(precision.isValid && prefillChunk > 0)
    self.allocationCounter = allocationCounter
    self.base = base
    self.precision = precision
    self.snapMLAGeometry = snapMLAGeometry
    self.prefillChunk = prefillChunk
    super.init()
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] { base.sanitize(weights: weights) }
  func sanitize(weights: [String: MLXArray], metadata: [String: String]) -> [String: MLXArray] {
    base.sanitize(weights: weights, metadata: metadata)
  }
  func prepare() throws { try base.prepare() }
  private func accountForRestoredCache(_ cache: [KVCache]?) {
    guard let allocationCounter, let cache else { return }
    for case let layer as AsymmetricKVAllocationReporting in cache {
      layer.attachAllocationIfNeeded(allocationCounter)
    }
  }

  func prepare(
    _ input: LMInput, cache: [KVCache], state: LMOutput.State?, prefill: PrefillParameters
  ) throws -> PrepareResult {
    accountForRestoredCache(cache)
    var chunked = prefill
    chunked.stepSize = min(prefill.stepSize ?? prefillChunk, prefillChunk)
    return try base.prepare(input, cache: cache, state: state, prefill: chunked)
  }
  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    accountForRestoredCache(cache)
    return base(input, cache: cache, state: state)
  }
  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    accountForRestoredCache(cache)
    return base(inputs, cache: cache)
  }
  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    if let v4 = base as? NativeDeepseekV4Model {
      let config = v4.config
      return try (0..<config.numHiddenLayers).map { layer in
        let snap = NativeSnapMLACache(kvLoraRank: config.headDim - config.qkRopeHeadDim,
          qkRopeHeadDim: config.qkRopeHeadDim, precision: precision)
        return try NativeDeepseekV4Cache(slidingWindow: config.slidingWindow,
          compressRatio: config.compressRatio(layer: layer), snap: snap, allocation: allocationCounter)
      }
    }
    return try base.newCache(parameters: parameters).map { cache -> KVCache in
      guard type(of: cache) == KVCacheSimple.self else { return cache }
      if let mla = snapMLAGeometry {
        return NativeSnapMLACache(
          kvLoraRank: mla.kvLoraRank,
          qkRopeHeadDim: mla.qkRopeHeadDim,
          precision: precision, allocationCounter: allocationCounter)
      }
      return NativeAsymmetricKVCache(precision: precision, allocationCounter: allocationCounter)
    }
  }
}

/// Wraps the loaded MLX text container with `LabAsymmetricKVModelAdapter` (using `NativeSnapMLACache`
/// when the loaded model uses absorbed MLA latents such as `GLM4MoELiteModel`).
func configureAsymmetricKVModel(
  container: ModelContainer,
  precision: AsymmetricKVPrecision,
  geometry: KVCacheGeometry?, allocationCounter: AsymmetricKVAllocation? = nil
) async throws -> Bool {
  guard !precision.isFullPrecision else { return false }
  guard let geometry, geometry.supports(precision) else {
    throw CoreFailure(
      code: "unavailable_capability",
      message: "This model's key/value cache cannot use asymmetric precision (K=\(precision.keyBits)-bit, V=\(precision.valueBits)-bit \(precision.valueQuantMode.rawValue), group=\(precision.groupSize)). Load it at full precision.")
  }
  let latentPair: (kvLoraRank: Int, qkRopeHeadDim: Int)? = geometry.latent.flatMap { latent in
    guard let rank = latent.kvLoraRank, rank > 0, let rope = latent.qkRopeHeadDim, rope > 0 else { return nil }
    return (rank, rope)
  }
  await container.update { context in
    let base: any LanguageModel
    if let v3 = context.model as? DeepseekV3Model {
      guard let adapted = NativeDeepseekV3SnapMLAModel(v3, geometry: geometry) else { return }
      base = adapted
    } else {
      base = context.model
    }
    let absorbed = base is GLM4MoELiteModel || base is NativeGLM4MoELiteModel || base is NativeDeepseekV3SnapMLAModel
    if let v4 = base as? NativeDeepseekV4Model {
      guard let pool = geometry.v4Pool, pool.ropeWidth == v4.config.qkRopeHeadDim,
        geometry.headDim == v4.config.headDim else { return }
    } else if geometry.v4Pool != nil || (latentPair != nil) != absorbed {
      return
    }
    context.model = LabAsymmetricKVModelAdapter(
      base: base, precision: precision, snapMLAGeometry: latentPair,
      allocationCounter: allocationCounter, prefillChunk: KVCacheGeometry.prefillChunkTokens)
  }
  guard await container.perform({ $0.model is LabAsymmetricKVModelAdapter }) else {
    throw CoreFailure(code: "unavailable_capability",
      message: "The loaded attention graph does not expose a compatible asymmetric KV cache layout.")
  }
  return true
}
