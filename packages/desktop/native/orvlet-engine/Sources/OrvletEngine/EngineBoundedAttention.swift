// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX

/// An auditable, bounded scaled-dot-product attention operator (specs/bounded-attention-operator-row-1195.md).
///
/// One short Metal kernel body (`kernelSource`), compiled through MLX's JIT API, computes
/// `softmax(scale · Q·Kᵀ [+ causal mask]) · V` with a numerically stable online softmax and float32
/// accumulation. Every documented shape, dtype and size limit is checked by `validate(_:)` on plain
/// integers before any array is created or any kernel is dispatched. Query rows are dispatched in
/// bounded chunks; a cancellation probe is consulted before each chunk, so at most one chunk of GPU
/// work is in flight when a caller cancels.
enum EngineBoundedAttention {
  static let operatorID = "orvlet.bounded-attention"
  static let operatorVersion = 1

  // Documented limits. Changing any of these is a behavioral change to the spec.
  static let supportedDTypes = ["float16", "bfloat16", "float32"]
  static let maximumBatch = 16
  static let maximumQueryHeads = 128
  static let minimumHeadDim = 32
  static let maximumHeadDim = 256
  static let headDimMultiple = 32
  static let maximumQueryLength = 8192
  static let maximumKeyLength = 32768
  static let maximumTensorElements = 1 << 26
  static let maximumTotalBytes = 1 << 30
  static let maximumChunkRows = 1024
  static let defaultChunkRows = 256
  static let maximumScale = 1024.0

  struct Shape: Codable, Equatable, Sendable {
    var batch: Int
    var queryHeads: Int
    var keyValueHeads: Int
    var queryLength: Int
    var keyLength: Int
    var headDim: Int
    var dtype: String
    var causal: Bool
    /// `nil` selects 1/√headDim.
    var scale: Double?
    /// `nil` selects min(queryLength, 256).
    var chunkRows: Int?

    var resolvedScale: Double { scale ?? 1 / Double(headDim).squareRoot() }
    var resolvedChunkRows: Int { chunkRows ?? min(queryLength, EngineBoundedAttention.defaultChunkRows) }
    var queryShape: [Int] { [batch, queryHeads, queryLength, headDim] }
    var keyValueShape: [Int] { [batch, keyValueHeads, keyLength, headDim] }
    var chunkCount: Int { (queryLength + resolvedChunkRows - 1) / resolvedChunkRows }
  }

  static func refused(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: "The bounded attention operator refused the request: \(message)")
  }

  static func dtype(named name: String) -> DType? {
    switch name {
    case "float16": .float16
    case "bfloat16": .bfloat16
    case "float32": .float32
    default: nil
    }
  }

  static func name(of dtype: DType) -> String? {
    switch dtype {
    case .float16: "float16"
    case .bfloat16: "bfloat16"
    case .float32: "float32"
    default: nil
    }
  }

  /// Pure integer checks. Nothing is allocated and nothing is dispatched before this succeeds.
  static func validate(_ shape: Shape) throws {
    guard let dtype = dtype(named: shape.dtype) else {
      throw refused("dtype must be one of float16, bfloat16 or float32.")
    }
    guard (1...maximumBatch).contains(shape.batch) else { throw refused("batch must be 1 to \(maximumBatch).") }
    guard (1...maximumQueryHeads).contains(shape.queryHeads) else {
      throw refused("query heads must be 1 to \(maximumQueryHeads).")
    }
    guard shape.keyValueHeads >= 1, shape.keyValueHeads <= shape.queryHeads,
      shape.queryHeads % shape.keyValueHeads == 0 else {
      throw refused("key/value heads must be at least 1 and divide the query heads.")
    }
    guard (minimumHeadDim...maximumHeadDim).contains(shape.headDim), shape.headDim % headDimMultiple == 0 else {
      throw refused("head dimension must be a multiple of \(headDimMultiple) from \(minimumHeadDim) to \(maximumHeadDim).")
    }
    guard (1...maximumQueryLength).contains(shape.queryLength) else {
      throw refused("query length must be 1 to \(maximumQueryLength).")
    }
    guard (1...maximumKeyLength).contains(shape.keyLength) else {
      throw refused("key length must be 1 to \(maximumKeyLength).")
    }
    guard !shape.causal || shape.queryLength <= shape.keyLength else {
      throw refused("a causal request needs query length no greater than key length.")
    }
    if let scale = shape.scale {
      guard scale.isFinite, scale > 0, scale <= maximumScale else {
        throw refused("scale must be a finite positive number no greater than \(Int(maximumScale)).")
      }
    }
    if let rows = shape.chunkRows {
      guard (1...maximumChunkRows).contains(rows) else { throw refused("chunk rows must be 1 to \(maximumChunkRows).") }
    }
    // Limits above keep every product far from overflow; check the element and byte budgets anyway.
    let queryElements = try product(shape.queryShape)
    let keyValueElements = try product(shape.keyValueShape)
    guard queryElements <= maximumTensorElements, keyValueElements <= maximumTensorElements else {
      throw refused("each tensor may contain at most \(maximumTensorElements) elements.")
    }
    // Q, K, V, the chunk outputs and their concatenation.
    let bytes = (2 * queryElements + 2 * keyValueElements + queryElements) * dtype.size
    guard bytes <= maximumTotalBytes else {
      throw refused("inputs and outputs together may use at most \(maximumTotalBytes) bytes.")
    }
  }

  private static func product(_ dimensions: [Int]) throws -> Int {
    var count = 1
    for dimension in dimensions {
      let (next, overflow) = count.multipliedReportingOverflow(by: dimension)
      guard !overflow else { throw refused("the tensor size overflows.") }
      count = next
    }
    return count
  }

  /// Checks real arrays against the declared shape, before any dispatch.
  static func validate(queries: MLXArray, keys: MLXArray, values: MLXArray, shape: Shape) throws {
    try validate(shape)
    guard queries.shape == shape.queryShape, keys.shape == shape.keyValueShape, values.shape == shape.keyValueShape else {
      throw refused("queries must be [B, Hq, Lq, D] and keys/values [B, Hkv, Lk, D] as declared.")
    }
    let declared = dtype(named: shape.dtype)
    guard queries.dtype == declared, keys.dtype == declared, values.dtype == declared else {
      throw refused("queries, keys and values must all use the declared dtype.")
    }
  }

  /// The complete kernel body. MLX generates the signature from the input/output names below.
  /// One 32-lane SIMD group owns one query row; each lane owns D/32 feature columns.
  static let kernelSource = """
    const uint lane = thread_index_in_simdgroup;
    const uint row = thread_position_in_grid.x / 32;
    const uint bh = thread_position_in_grid.y;
    const int start = params[0];
    const int rows = params[1];
    if (int(row) >= rows) { return; }
    const uint h = bh % HQ;
    const uint b = bh / HQ;
    const uint kvh = h / (HQ / HKV);
    const int qpos = start + int(row);
    const device T* qrow = queries + ((b * HQ + h) * uint(LQ) + uint(qpos)) * D;
    const device T* kbase = keys + (b * HKV + kvh) * uint(LK) * D;
    const device T* vbase = values + (b * HKV + kvh) * uint(LK) * D;
    constexpr int PER = D / 32;
    float q[PER];
    float acc[PER];
    for (int i = 0; i < PER; i++) {
      q[i] = float(qrow[lane + 32 * i]) * scale[0];
      acc[i] = 0.0f;
    }
    const int kend = CAUSAL ? min(LK, qpos + (LK - LQ) + 1) : LK;
    float running_max = -INFINITY;
    float denominator = 0.0f;
    for (int j = 0; j < kend; j++) {
      const device T* krow = kbase + uint(j) * D;
      float partial = 0.0f;
      for (int i = 0; i < PER; i++) { partial += q[i] * float(krow[lane + 32 * i]); }
      const float score = simd_sum(partial);
      const float next_max = max(running_max, score);
      const float correction = metal::exp(running_max - next_max);
      const float weight = metal::exp(score - next_max);
      denominator = denominator * correction + weight;
      const device T* vrow = vbase + uint(j) * D;
      for (int i = 0; i < PER; i++) { acc[i] = acc[i] * correction + weight * float(vrow[lane + 32 * i]); }
      running_max = next_max;
    }
    device T* orow = out + (bh * uint(rows) + row) * D;
    for (int i = 0; i < PER; i++) { orow[lane + 32 * i] = T(acc[i] / denominator); }
    """

  static let kernelName = "orvlet_bounded_attention"

  static var kernelSHA256: String {
    SHA256.hash(data: Data(kernelSource.utf8)).map { String(format: "%02x", $0) }.joined()
  }

  /// Counts kernel dispatches in this process, so tests can prove a refusal dispatched nothing.
  nonisolated(unsafe) static var dispatchCount = 0

  struct Progress: Equatable, Sendable {
    var chunksCompleted: Int
    var chunkCount: Int
  }

  /// Runs the operator. `shouldCancel` is consulted before every chunk; when it returns true the
  /// call throws `cancelled` after the chunk already in flight has finished, and every partial output
  /// is released with the call frame.
  static func attention(
    queries: MLXArray, keys: MLXArray, values: MLXArray, shape: Shape,
    shouldCancel: () -> Bool = { false }, progress: (Progress) -> Void = { _ in }
  ) throws -> MLXArray {
    #if !arch(arm64)
      throw CoreFailure(code: "unavailable_capability", message: "The bounded attention operator requires Apple Silicon.")
    #else
      try validate(queries: queries, keys: keys, values: values, shape: shape)
      let dtype = dtype(named: shape.dtype)!
      let kernel = MLXFast.metalKernel(
        name: kernelName, inputNames: ["queries", "keys", "values", "scale", "params"], outputNames: ["out"],
        source: kernelSource)
      let template: [(String, any KernelTemplateArg)] = [
        ("T", dtype), ("D", shape.headDim), ("HQ", shape.queryHeads), ("HKV", shape.keyValueHeads),
        ("LQ", shape.queryLength), ("LK", shape.keyLength), ("CAUSAL", shape.causal),
      ]
      let scale = MLXArray([Float(shape.resolvedScale)])
      let chunkRows = shape.resolvedChunkRows
      let heads = shape.batch * shape.queryHeads
      var pieces: [MLXArray] = []
      for chunk in 0..<shape.chunkCount {
        if shouldCancel() || Task.isCancelled {
          throw CoreFailure(code: "cancelled", message: "The bounded attention operator was cancelled after \(chunk) of \(shape.chunkCount) chunks.")
        }
        let start = chunk * chunkRows
        let rows = min(chunkRows, shape.queryLength - start)
        let params = MLXArray([Int32(start), Int32(rows)])
        let threadsX = rows * 32
        let output = kernel(
          [queries, keys, values, scale, params], template: template,
          grid: (threadsX, heads, 1), threadGroup: (min(threadsX, 256), 1, 1),
          outputShapes: [[shape.batch, shape.queryHeads, rows, shape.headDim]], outputDTypes: [dtype])[0]
        dispatchCount += 1
        eval(output)
        pieces.append(output)
        progress(Progress(chunksCompleted: chunk + 1, chunkCount: shape.chunkCount))
      }
      let result = pieces.count == 1 ? pieces[0] : concatenated(pieces, axis: 2)
      eval(result)
      return result
    #endif
  }

  /// MLX's fused attention, the unchanged comparison reference.
  static func reference(queries: MLXArray, keys: MLXArray, values: MLXArray, shape: Shape) -> MLXArray {
    let result = MLXFast.scaledDotProductAttention(
      queries: queries, keys: keys, values: values, scale: Float(shape.resolvedScale),
      mask: shape.causal ? .causal : .none)
    eval(result)
    return result
  }

  /// Documented acceptance tolerance per dtype: |actual − expected| ≤ atol + rtol·|expected|.
  static func tolerance(for dtype: String) -> (atol: Double, rtol: Double) {
    switch dtype {
    case "float32": (1e-4, 1e-4)
    case "float16": (2e-3, 2e-3)
    default: (1.6e-2, 1.6e-2)
    }
  }

  struct Comparison: Codable, Equatable, Sendable {
    let maxAbsoluteError: Double
    let maxToleranceRatio: Double
    let atol: Double
    let rtol: Double
    let withinTolerance: Bool
  }

  static func compare(_ actual: MLXArray, _ expected: MLXArray, dtype: String) -> Comparison {
    let (atol, rtol) = tolerance(for: dtype)
    let a = actual.asType(.float32)
    let e = expected.asType(.float32)
    let difference = MLX.abs(a - e)
    let ratio = difference / (MLXArray(Float(atol)) + Float(rtol) * MLX.abs(e))
    let maxDifference = Double(difference.max().item(Float.self))
    let maxRatio = Double(ratio.max().item(Float.self))
    let finite = maxDifference.isFinite && maxRatio.isFinite
    return Comparison(maxAbsoluteError: maxDifference, maxToleranceRatio: maxRatio, atol: atol, rtol: rtol,
      withinTolerance: finite && maxRatio <= 1)
  }
}
