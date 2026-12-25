// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Kernel formulas and packing order follow Osaurus vmlx-swift (MIT)
// JANGHDecodeQDot / JANGHFusedGateUpKernel / JANGHWeightedDownKernel /
// JANGHRowRotation; see THIRD-PARTY-NOTICES.md.
// Modified by Orvlet: Swift custom-kernel ports with F32 reductions, plus tiled and
// neural-accelerator prefill kernels.

import Foundation
import MLX
import Metal

#if canImport(CryptoKit)
  import CryptoKit
#else
  import Crypto
#endif

enum NativeJANGHDecodeQDot {
  /// Shader-source generation only. One lane owns 16 consecutive coefficients.
  /// The supported K%32 contract makes each lane chunk wholly valid or wholly absent.
  /// Keep each coefficient FMA in order; packed-word reuse must not reassociate sums.
  static func source(
    bits: Int, packed: String, rowBase: String, columnBase: String,
    values: String, accumulator: String, alpha: Float, beta: Float
  ) -> String {
    var (lines, codes) = unpack(
      bits: bits, packed: packed, rowBase: rowBase, columnBase: columnBase)
    lines.insert("{", at: 0)
    for (i, code) in codes.enumerated() {
      lines.append(
        "{ float u = float(\(code) & \((1 << bits) - 1)u) - \(Float((1 << bits) - 1) / 2)f;"
          + " float level = u * fma(\(beta)f, u * u, \(alpha)f);"
          + " \(accumulator) = fma(\(values)[\(i)], level, \(accumulator)); }")
    }
    lines.append("}")
    return lines.joined(separator: "\n")
  }

  /// Word loads and per-coefficient code expressions for one 16-value chunk
  /// starting at `columnBase` (a multiple of 16). Codes are not yet masked.
  /// `prefix` namespaces the locals so several chunks can share one scope;
  /// the default reproduces the historical `q*` names byte-for-byte.
  static func unpack(
    bits: Int, packed: String, rowBase: String, columnBase: String, prefix q: String = "q"
  ) -> (lines: [String], codes: [String]) {
    precondition([2, 3, 4, 6, 8].contains(bits))
    // `packed` may be constant or device storage in an MLX custom kernel.
    // Infer its address space instead of casting it to a device pointer.
    var lines = [
      "uint \(q)base = ((\(columnBase)) * \(bits)u) >> 5u;",
      "auto \(q)words = \(packed) + \(rowBase) + \(q)base;",
    ]
    let units = bits == 3 ? 2 : 16 * bits / 32
    for word in 0..<units { lines.append("uint \(q)w\(word) = uint(\(q)words[\(word)]);") }
    if bits == 3 {
      // A 16-value chunk starts at bit 0 or 16 of a UInt32 word and spans 48 bits.
      // Two words suffice in either case; K%32 keeps the final pair in-row.
      lines.append("uint \(q)start = ((\(columnBase)) * 3u) & 31u;")
    }
    var codes: [String] = []
    for i in 0..<16 {
      if bits == 3 {
        // The branch avoids undefined shifts by 32 and preserves small-buffer space.
        lines.append("uint \(q)b\(i) = \(q)start + \(i * 3)u;")
        lines.append(
          "uint \(q)c\(i) = \(q)b\(i) < 32u ? (\(q)w0 >> \(q)b\(i)) : (\(q)w1 >> (\(q)b\(i) - 32u));")
        lines.append("if (\(q)b\(i) > 29u && \(q)b\(i) < 32u) \(q)c\(i) |= \(q)w1 << (32u - \(q)b\(i));")
        codes.append("\(q)c\(i)")
      } else {
        let bit = i * bits, word = bit / 32, shift = bit % 32
        var unpacked = "(\(q)w\(word) >> \(shift)u)"
        if shift + bits > 32 {
          unpacked = "(\(unpacked) | (\(q)w\(word + 1) << \(32 - shift)u))"
        }
        codes.append(unpacked)
      }
    }
    return (lines, codes)
  }

  /// Decodes one 16-value chunk into `destination[0..<16]` as unscaled
  /// odd-cubic levels (the per-row scale applies in the GEMM epilogue).
  static func chunkSource(
    bits: Int, packed: String, rowBase: String, columnBase: String,
    destination: String, alpha: Float, beta: Float
  ) -> String {
    var (lines, codes) = unpack(
      bits: bits, packed: packed, rowBase: rowBase, columnBase: columnBase)
    lines.insert("{", at: 0)
    for (i, code) in codes.enumerated() {
      lines.append(
        "{ float u = float(\(code) & \((1 << bits) - 1)u) - \(Float((1 << bits) - 1) / 2)f;"
          + " \(destination)[\(i)] = u * fma(\(beta)f, u * u, \(alpha)f); }")
    }
    lines.append("}")
    return lines.joined(separator: "\n")
  }

  /// Single-value extraction for the matrix decode kernel. Identical packing
  /// order: continuous LSB-first bitstream rows in little-endian UInt32 words.
  static func singleSource(bits: Int, alpha: Float, beta: Float) -> String {
    precondition([2, 3, 4, 6, 8].contains(bits))
    return """
      size_t gid = thread_position_in_grid.x;
      if (gid >= size_t(ROWS) * size_t(K)) return;
      uint row = uint(gid / size_t(K));
      uint k = uint(gid % size_t(K));
      uint bit = k * \(bits)u;
      uint word = bit >> 5u;
      uint shift = bit & 31u;
      uint code = uint(packed[row * WORDS + word]) >> shift;
      if (shift + \(bits)u > 32u) code |= uint(packed[row * WORDS + word + 1]) << (32u - shift);
      code &= \((1 << bits) - 1)u;
      float u = float(code) - \(Float((1 << bits) - 1) / 2)f;
      float level = u * fma(\(beta)f, u * u, \(alpha)f);
      out[gid] = OUT_T(float(scales[row]) * level);
      """
  }
}

/// A single launch performs H32 in F32 registers and the requested output cast.
final class NativeJANGHRowRotation {
  /// The registered H32 kernel; the kernel-contract harness (row 1704) checks this exact source.
  static let registration = NativeRegisteredMetalKernel(
    name: "orvlet_jangh_h32_rows_v1", inputNames: ["x"], outputNames: ["out"],
    source: """
      uint lane = thread_index_in_simdgroup;
      size_t offset = size_t(threadgroup_position_in_grid.z) * K
          + size_t(threadgroup_position_in_grid.y) * 32u + lane;
      float value = float(x[offset]);
      for (ushort stage = 1; stage < 32; stage <<= 1) {
          float other = simd_shuffle_xor(value, stage);
          value = (lane & stage) ? other - value : value + other;
      }
      out[offset] = OUT_T(value * 0.17677669529663687f);
      """, ensureRowContiguous: false)
  private let kernel = NativeJANGHRowRotation.registration.make()

  func callAsFunction(_ input: MLXArray, outputDType: DType? = nil) throws -> MLXArray {
    let dtype = outputDType ?? input.dtype
    guard input.ndim == 2, input.dim(0) > 0, input.dim(1) > 0,
      input.dim(1).isMultiple(of: 32),
      [.float16, .bfloat16, .float32].contains(input.dtype),
      [.float16, .bfloat16, .float32].contains(dtype)
    else { throw NativeJANGHMetadata.invalid("invalid H32 row geometry or dtype") }
    return kernel(
      [contiguous(input)], template: [("K", input.dim(1)), ("OUT_T", dtype)],
      grid: (32, input.dim(1) / 32, input.dim(0)), threadGroup: (32, 1, 1),
      outputShapes: [input.shape], outputDTypes: [dtype])[0]
  }
}

/// Fused gate/up codebook matvec with SwiGLU activation for the decode path.
/// Prepared inputs and hidden outputs stay F32 across H32/activation boundaries.
final class NativeJANGHFusedGateUpKernel {
  private let gateBits: Int
  private let upBits: Int
  private let inputRotation: NativeJANGHFormatContract.Rotation
  private let outputRotation: NativeJANGHFormatContract.Rotation
  private let fused: MLXFast.MLXFastKernel
  private let h32: MLXFast.MLXFastKernel

  init(
    contract: NativeJANGHFormatContract, gateModule: String, upModule: String,
    outputRotation: NativeJANGHFormatContract.Rotation
  ) throws {
    guard let gate = contract.projections[gateModule], let up = contract.projections[upModule],
      gate.rotation == up.rotation,
      let gateBook = contract.codebooks[gate.bits], let upBook = contract.codebooks[up.bits]
    else {
      throw NativeJANGHMetadata.invalid("incompatible fused JANGH projections")
    }
    gateBits = gate.bits
    upBits = up.bits
    inputRotation = gate.rotation
    self.outputRotation = outputRotation
    let description =
      "orvlet-jangh-fused-gu-v1|\(gate.bits)|\(up.bits)|\(gate.rotation.rawValue)|"
      + "\(outputRotation.rawValue)|\(gateBook.alpha.bitPattern)|\(gateBook.beta.bitPattern)|"
      + "\(upBook.alpha.bitPattern)|\(upBook.beta.bitPattern)"
    let identity = NativeJANGHKernelIdentity.digest(description)
    func projection(_ name: String, bits: Int, book: NativeJANGHFormatContract.Codebook) -> String
    {
      let dot = NativeJANGHDecodeQDot.source(
        bits: bits, packed: "packed_\(name)", rowBase: "base_\(name)",
        columnBase: "block + lane * 16u", values: "values",
        accumulator: "partial_\(name)", alpha: Float(book.alpha), beta: Float(book.beta))
      return """
          size_t base_\(name) = (size_t(expert) * N + row0 + r) * WORDS_\(name);
          float partial_\(name) = 0.0f;
          if (block + lane * 16u < K) {
              \(dot)
          }
          accum_\(name)[r] += partial_\(name);
          """
    }

    let source = """
      uint lane = thread_index_in_simdgroup;
      uint sg = simdgroup_index_in_threadgroup;
      uint row0 = threadgroup_position_in_grid.y * ROWS + sg * 4u;
      uint dispatch = threadgroup_position_in_grid.z;
      uint expert = indices[dispatch];
      // Expert is uniform across every thread in this threadgroup: no partial barrier exit.
      if (expert >= EXPERTS) {
          if (lane == 0) for (uint r = 0; r < 4; ++r)
              if (row0 + r < N) out[size_t(dispatch) * N + row0 + r] = as_type<float>(0x7fc00000u);
          return;
      }
      float accum_g[4] = {0, 0, 0, 0};
      float accum_u[4] = {0, 0, 0, 0};
      for (uint block = 0; block < K; block += 512u) {
          float values[16];
          _Pragma("clang loop unroll(full)")
          for (uint i = 0; i < 16; ++i) {
              uint column = block + lane * 16u + i;
              values[i] = column < K ? float(x[size_t(dispatch / XDIV) * K + column]) : 0.0f;
          }
          _Pragma("clang loop unroll(full)")
          for (uint r = 0; r < 4; ++r) {
              if (row0 + r >= N) continue;
              \(projection("g", bits: gate.bits, book: gateBook))
              \(projection("u", bits: up.bits, book: upBook))
          }
      }
      threadgroup float hidden[32];
      for (uint r = 0; r < 4; ++r) {
          float g = simd_sum(accum_g[r]);
          float u = simd_sum(accum_u[r]);
          if (lane == 0 && row0 + r < N) {
              g *= float(scales_g[size_t(expert) * N + row0 + r]);
              u *= float(scales_u[size_t(expert) * N + row0 + r]);
              float limit = limit_value[0];
              if (limit > 0.0f) { g = metal::min(g, limit); u = metal::clamp(u, -limit, limit); }
              float h = (g / (1.0f + metal::fast::exp(-g))) * u;
              if (ROT_OUT) hidden[sg * 4u + r] = h;
              else out[size_t(dispatch) * N + row0 + r] = h;
          }
      }
      if (ROT_OUT) {
          threadgroup_barrier(mem_flags::mem_threadgroup);
          if (sg == 0) {
              float value = hidden[lane];
              for (ushort stage = 1; stage < 32; stage <<= 1) {
                  float other = simd_shuffle_xor(value, stage);
                  value = (lane & stage) ? other - value : value + other;
              }
              out[size_t(dispatch) * N + threadgroup_position_in_grid.y * 32u + lane]
                  = value * 0.17677669529663687f;
          }
      }
      """
    fused = MLXFast.metalKernel(
      name: "orvlet_jangh_fused_gu_" + identity,
      inputNames: [
        "x", "packed_g", "scales_g", "packed_u", "scales_u", "indices", "limit_value",
      ],
      outputNames: ["out"], source: source, ensureRowContiguous: false)
    h32 = MLXFast.metalKernel(
      name: "orvlet_jangh_decode_h32_f32_v1", inputNames: ["x"], outputNames: ["out"],
      source: """
        uint lane = thread_index_in_simdgroup;
        size_t offset = size_t(threadgroup_position_in_grid.z) * K
            + size_t(threadgroup_position_in_grid.y) * 32u + lane;
        float value = float(x[offset]);
        for (ushort stage = 1; stage < 32; stage <<= 1) {
            float other = simd_shuffle_xor(value, stage);
            value = (lane & stage) ? other - value : value + other;
        }
        out[offset] = value * 0.17677669529663687f;
        """)
  }

  /// H32 promotes to F32, without a BF16/F16 cast between rotation and
  /// projection. No rotation preserves dtype.
  func prepareInputForFusedDecode(_ input: MLXArray) throws -> MLXArray {
    try validateInput(input)
    guard inputRotation == .hadamard32 else { return input }
    return h32(
      [contiguous(input)], template: [("K", input.dim(1))],
      grid: (32, input.dim(1) / 32, input.dim(0)), threadGroup: (32, 1, 1),
      outputShapes: [input.shape], outputDTypes: [.float32])[0]
  }

  private func validateInput(_ input: MLXArray) throws {
    guard input.ndim == 2, input.dim(0) > 0, input.dim(1) > 0,
      input.dim(1).isMultiple(of: 32),
      [.float16, .bfloat16, .float32].contains(input.dtype)
    else { throw NativeJANGHMetadata.invalid("invalid fused JANGH input") }
  }

  /// Input is already in the gate/up basis; never rotates it a second time.
  /// Output H32, if selected, rotates the down projection INPUT in F32.
  func activatePreparedInput(
    _ input: MLXArray, gatePacked: MLXArray, gateScales: MLXArray,
    upPacked: MLXArray, upScales: MLXArray, indices: MLXArray, limit: Float?
  ) throws -> MLXArray {
    try validateInput(input)
    if let limit, !limit.isFinite || limit <= 0 {
      throw NativeJANGHMetadata.invalid("invalid SwiGLU limit")
    }
    guard gatePacked.ndim == 3, upPacked.ndim == 3,
      gatePacked.dim(0) > 0, gatePacked.dim(1) > 0,
      gatePacked.dtype == .uint32, upPacked.dtype == .uint32,
      gateScales.dtype == .float16, upScales.dtype == .float16,
      indices.dtype == .uint32, indices.size > 0,
      indices.size.isMultiple(of: input.dim(0))
    else { throw NativeJANGHMetadata.invalid("invalid fused JANGH tensors") }
    let k = input.dim(1)
    let n = gatePacked.dim(1)
    let experts = gatePacked.dim(0)
    let gWidth = k.multipliedReportingOverflow(by: gateBits)
    let uWidth = k.multipliedReportingOverflow(by: upBits)
    guard !gWidth.overflow, !uWidth.overflow,
      gWidth.partialValue <= Int(UInt32.max), uWidth.partialValue <= Int(UInt32.max),
      gatePacked.shape == [experts, n, gWidth.partialValue / 32],
      upPacked.shape == [experts, n, uWidth.partialValue / 32],
      gateScales.shape == [experts, n], upScales.shape == [experts, n],
      outputRotation != .hadamard32 || n.isMultiple(of: 32)
    else { throw NativeJANGHMetadata.invalid("invalid fused JANGH geometry") }
    let rotated = outputRotation == .hadamard32
    let rows = rotated ? 32 : 8
    let threads = rotated ? 256 : 64
    return fused(
      [
        contiguous(input), contiguous(gatePacked), contiguous(gateScales),
        contiguous(upPacked), contiguous(upScales), contiguous(indices.flattened()),
        MLXArray([limit ?? 0]),
      ],
      template: [
        ("K", k), ("N", n), ("EXPERTS", experts), ("ROWS", rows),
        ("WORDS_g", gWidth.partialValue / 32), ("WORDS_u", uWidth.partialValue / 32),
        ("XDIV", indices.size / input.dim(0)), ("ROT_OUT", rotated),
      ],
      grid: (threads, (n + rows - 1) / rows, indices.size), threadGroup: (threads, 1, 1),
      outputShapes: [[indices.size, n]], outputDTypes: [.float32])[0]
  }
}

/// Routed down projection with router-score reduction fused for the decode
/// path. Hidden rows must already be in this down projection's input basis.
final class NativeJANGHWeightedDownKernel {
  private let bits: Int
  let inputRotation: NativeJANGHFormatContract.Rotation
  private let kernel: MLXFast.MLXFastKernel

  init(contract: NativeJANGHFormatContract, module: String) throws {
    guard module.hasSuffix(".down_proj"), let projection = contract.projections[module],
      let book = contract.codebooks[projection.bits]
    else { throw NativeJANGHMetadata.invalid("missing JANGH down projection") }
    bits = projection.bits
    inputRotation = projection.rotation
    let description =
      "orvlet-jangh-weighted-down-v1|\(bits)|\(inputRotation.rawValue)|"
      + "\(book.alpha.bitPattern)|\(book.beta.bitPattern)"
    let identity = NativeJANGHKernelIdentity.digest(description)
    let dot = NativeJANGHDecodeQDot.source(
      bits: bits, packed: "packed", rowBase: "base", columnBase: "block + lane * 16u",
      values: "values", accumulator: "accum[r]", alpha: Float(book.alpha), beta: Float(book.beta))
    kernel = MLXFast.metalKernel(
      name: "orvlet_jangh_weighted_down_" + identity,
      inputNames: ["hidden", "packed", "scales", "indices", "scores"], outputNames: ["out"],
      source: """
        uint lane = thread_index_in_simdgroup;
        uint sg = simdgroup_index_in_threadgroup;
        uint row0 = threadgroup_position_in_grid.y * 8u + sg * 4u;
        uint token = threadgroup_position_in_grid.z;
        float total[4] = {0, 0, 0, 0};
        for (uint route = 0; route < ROUTES; ++route) {
            size_t dispatch = size_t(token) * ROUTES + route;
            uint expert = indices[dispatch];
            // Uniform across the threadgroup, before any packed/scale access.
            // Even a zero-weight invalid route is invalid, never an OOB read.
            if (expert >= EXPERTS) {
                if (lane == 0) for (uint r = 0; r < 4; ++r)
                    if (row0 + r < N) out[size_t(token) * N + row0 + r]
                        = T(as_type<float>(0x7fc00000u));
                return;
            }
            float accum[4] = {0, 0, 0, 0};
            for (uint block = 0; block < H; block += 512u) {
                if (block + lane * 16u >= H) continue;
                float values[16];
                _Pragma("clang loop unroll(full)")
                for (uint i = 0; i < 16; ++i)
                    values[i] = hidden[dispatch * H + block + lane * 16u + i];
                _Pragma("clang loop unroll(full)")
                for (uint r = 0; r < 4; ++r) {
                    if (row0 + r >= N) continue;
                    size_t base = (size_t(expert) * N + row0 + r) * WORDS;
                    \(dot)
                }
            }

            for (uint r = 0; r < 4; ++r) {
                float dot = simd_sum(accum[r]);
                if (row0 + r < N)
                    total[r] += scores[dispatch] * dot * float(scales[size_t(expert) * N + row0 + r]);
            }
        }
        if (lane == 0) for (uint r = 0; r < 4; ++r)
            if (row0 + r < N) out[size_t(token) * N + row0 + r] = T(total[r]);
        """, ensureRowContiguous: false)
  }

  /// `hidden`: [T*R,H] F32, `indices`/`scores`: [T,R] U32/F32.
  /// Packed weights: [E,N,H*bits/32] U32; per-row scales: [E,N] F16.
  /// Invalid expert IDs return NaN for that entire token, including zero-score IDs.
  func projectPreparedHidden(
    _ hidden: MLXArray, preparedBasis: NativeJANGHFormatContract.Rotation,
    packed: MLXArray, scales: MLXArray, indices: MLXArray, scores: MLXArray,
    outputDType: DType
  ) throws -> MLXArray {
    guard preparedBasis == inputRotation,
      hidden.ndim == 2, hidden.dtype == .float32,
      hidden.dim(0) > 0, hidden.dim(1) > 0, hidden.dim(1).isMultiple(of: 32),
      indices.ndim == 2, indices.dtype == .uint32,
      indices.dim(0) > 0, indices.dim(1) > 0,
      scores.shape == indices.shape, scores.dtype == .float32,
      packed.ndim == 3, packed.dtype == .uint32,
      packed.dim(0) > 0, packed.dim(1) > 0, scales.dtype == .float16,
      [.float16, .bfloat16, .float32].contains(outputDType)
    else {
      throw NativeJANGHMetadata.invalid("invalid JANGH weighted-down tensors")
    }
    let h = hidden.dim(1)
    let n = packed.dim(1)
    let experts = packed.dim(0)
    let width = h.multipliedReportingOverflow(by: bits)
    let dispatches = indices.dim(0).multipliedReportingOverflow(by: indices.dim(1))
    guard !width.overflow, !dispatches.overflow,
      width.partialValue <= Int(UInt32.max), n <= Int(UInt32.max) - 7,
      experts <= Int(UInt32.max), indices.dim(0) <= Int(UInt32.max),
      indices.dim(1) < Int(UInt32.max),
      hidden.dim(0) == dispatches.partialValue,
      packed.shape == [experts, n, width.partialValue / 32], scales.shape == [experts, n]
    else {
      throw NativeJANGHMetadata.invalid("invalid JANGH weighted-down geometry")
    }
    return kernel(
      [contiguous(hidden), contiguous(packed), contiguous(scales), contiguous(indices),
       contiguous(scores)],
      template: [
        ("T", outputDType), ("H", h), ("N", n), ("EXPERTS", experts),
        ("ROUTES", indices.dim(1)), ("WORDS", width.partialValue / 32),
      ],
      grid: (64, (n + 7) / 8, indices.dim(0)), threadGroup: (64, 1, 1),
      outputShapes: [[indices.dim(0), n]], outputDTypes: [outputDType])[0]
  }
}

/// Decodes a packed bank slice into expanded weights: `out[row, k] =
/// scales[row] * oddCubicLevel(code(row, k))`. Used by the batched prefill
/// path, which then multiplies ordinary GEMM tiles. The row scale folds into
/// the decoded values exactly as the per-row scale group contract requires.
final class NativeJANGHDecodeMatrixKernel {
  private let kernel: MLXFast.MLXFastKernel
  private let bits: Int

  init(contract: NativeJANGHFormatContract, module: String) throws {
    guard let projection = contract.projections[module],
      let book = contract.codebooks[projection.bits]
    else { throw NativeJANGHMetadata.invalid("missing JANGH projection \(module)") }
    bits = projection.bits
    let description =
      "orvlet-jangh-decode-matrix-v1|\(bits)|\(book.alpha.bitPattern)|\(book.beta.bitPattern)"
    let identity = NativeJANGHKernelIdentity.digest(description)
    kernel = MLXFast.metalKernel(
      name: "orvlet_jangh_decode_matrix_" + identity,
      inputNames: ["packed", "scales"], outputNames: ["out"],
      source: NativeJANGHDecodeQDot.singleSource(
        bits: bits, alpha: Float(book.alpha), beta: Float(book.beta)),
      ensureRowContiguous: true)
  }

  /// `packed`: [rows, words] U32, `scales`: [rows] F16 → [rows, K] `outputDType`.
  func decode(
    packed: MLXArray, scales: MLXArray, inputDimensions: Int, outputDType: DType
  ) throws -> MLXArray {
    guard packed.ndim == 2, packed.dtype == .uint32, scales.ndim == 1,
      scales.dtype == .float16, packed.dim(0) == scales.dim(0),
      packed.dim(0) > 0, inputDimensions > 0, inputDimensions.isMultiple(of: 32),
      [.float16, .bfloat16, .float32].contains(outputDType)
    else { throw NativeJANGHMetadata.invalid("invalid JANGH decode-matrix tensors") }
    let words = inputDimensions.multipliedReportingOverflow(by: bits)
    guard !words.overflow, words.partialValue / 32 == packed.dim(1)
    else { throw NativeJANGHMetadata.invalid("invalid JANGH decode-matrix geometry") }
    let rows = packed.dim(0)
    let total = rows.multipliedReportingOverflow(by: inputDimensions)
    guard !total.overflow else {
      throw NativeJANGHMetadata.invalid("JANGH decode-matrix size overflow")
    }
    let threads = min(total.partialValue, 1024)
    return kernel(
      [contiguous(packed), contiguous(scales)],
      template: [
        ("K", inputDimensions), ("WORDS", packed.dim(1)), ("ROWS", rows),
        ("OUT_T", outputDType),
      ],
      grid: (total.partialValue, 1, 1),
      threadGroup: (threads, 1, 1),
      outputShapes: [[rows, inputDimensions]], outputDTypes: [outputDType])[0]
  }
}

/// Tiled packed GEMM for the batched routed path. Rows arrive pre-sorted by
/// expert; `tiles` lists `(expert, firstRow, rowCount <= 32)` triples, one per
/// 32-row output tile of an expert run. Each 128-thread threadgroup owns one
/// row tile x one output-column tile, K-blocked by 64: packed codes decode to
/// unscaled F32 levels in threadgroup memory once per tile and 8x8 F32
/// `simdgroup_matrix` MMA accumulates. The expanded bank never reaches device
/// memory; per-row scales, SwiGLU, output H32 and router scores apply in the
/// epilogue. Self-contained: the pinned mlx-swift ships its steel GEMM headers
/// only as C++ sources, not as runtime-includable kernel headers.
final class NativeJANGHPrefillKernels {
  /// `tile32F32` is the original kernel pair and the permanent fallback.
  /// Every other variant is admitted only through the comparison tests in
  /// `NativeJANGHDecodeTests` (bitwise for F32 operands, tolerance otherwise).
  enum Variant: String, CaseIterable, Sendable {
    case tile32F32
    /// 64x64 output tiles, four simdgroups each owning 32x32, F32 operands.
    case tile64F32
    /// As `tile64F32` with F16 decoded levels (bounded by the codebook).
    case tile64HalfW
    /// BF16 activations and F16 levels, double-buffered K blocks.
    case tile64BF16X
    /// 128-row expert tiles on the GPU neural accelerators (Metal 4
    /// `matmul2d`, Apple10+): F16 activations x F16 levels, F32 accumulate.
    /// F16 gate/up activations exceed the 5e-3 admission tolerance, so this
    /// variant is measured but never selected automatically.
    case nax128F16X
    /// As `nax128F16X`, but gate/up activations split into F16 high and low
    /// parts (`x = hi + lo`, two matmuls into one F32 accumulator); the down
    /// projection keeps F16 activations. Within the `tile64HalfW` tolerance.
    case nax128SplitX

    var usesNeuralAccelerators: Bool { self == .nax128F16X || self == .nax128SplitX }

    /// Whether this GPU and OS can compile and run the variant.
    var isAvailable: Bool {
      !usesNeuralAccelerators || NativeJANGHPrefillKernels.neuralAcceleratorsAvailable
    }
  }

  let variant: Variant
  let rowTile: Int
  private let gateUpColumns: Int
  private let downColumns: Int
  private let gateBits: Int
  private let upBits: Int
  private let downBits: Int
  private let outputRotation: NativeJANGHFormatContract.Rotation
  private let gateUpKernel: MLXFast.MLXFastKernel
  private let downKernel: MLXFast.MLXFastKernel

  init(
    contract: NativeJANGHFormatContract, gateModule: String, upModule: String,
    downModule: String, variant: Variant = NativeJANGHPrefillKernels.automaticVariant
  ) throws {
    guard let gate = contract.projections[gateModule], let up = contract.projections[upModule],
      let downProjection = contract.projections[downModule], gate.rotation == up.rotation,
      let gateBook = contract.codebooks[gate.bits], let upBook = contract.codebooks[up.bits],
      let downBook = contract.codebooks[downProjection.bits]
    else { throw NativeJANGHMetadata.invalid("incompatible JANGH prefill projections") }
    gateBits = gate.bits
    upBits = up.bits
    downBits = downProjection.bits
    outputRotation = downProjection.rotation
    self.variant = variant
    guard variant.isAvailable else {
      throw NativeJANGHMetadata.invalid("JANGH prefill variant \(variant) is unavailable on this GPU")
    }
    rowTile = variant == .tile32F32 ? 32 : (variant.usesNeuralAccelerators ? 128 : 64)
    gateUpColumns = variant == .tile32F32 ? 32 : 64
    downColumns = variant.usesNeuralAccelerators ? 128 : 64
    func chunk(
      _ bits: Int, _ book: NativeJANGHFormatContract.Codebook, packed: String, base: String,
      column: String, destination: String
    ) -> String {
      NativeJANGHDecodeQDot.chunkSource(
        bits: bits, packed: packed, rowBase: base, columnBase: column,
        destination: destination, alpha: Float(book.alpha), beta: Float(book.beta))
    }
    // Shared prologue: tile header, the 32x64 activation tile load and MMA
    // fragment helpers. LD pads rows to soften threadgroup bank conflicts.
    let prologue = """
      constexpr uint BK = 64u, LD = 68u;
      uint tid = thread_index_in_threadgroup;
      uint sg = simdgroup_index_in_threadgroup;
      uint lane = thread_index_in_simdgroup;
      uint tile = threadgroup_position_in_grid.z;
      uint expert = tiles[tile * 3u], row0 = tiles[tile * 3u + 1u], count = tiles[tile * 3u + 2u];
      if (count == 0u) return; // unused device tile slot
      uint xr = tid >> 2u, xk = (tid & 3u) * 16u;
      threadgroup float Xs[32u * LD];
      """
    let loadX = """
      {
          threadgroup float* dst = &Xs[xr * LD + xk];
          uint k = k0 + xk;
          if (xr < count && k < K) {
              auto src = x + size_t(row0 + xr) * K + k;
              _Pragma("clang loop unroll(full)")
              for (uint i = 0; i < 16u; ++i) dst[i] = float(src[i]);
          } else {
              _Pragma("clang loop unroll(full)")
              for (uint i = 0; i < 16u; ++i) dst[i] = 0.0f;
          }
      }
      """
    let gateUpSource = """
      \(prologue)
      constexpr uint BN = 32u;
      threadgroup float Wg[BN * LD];
      threadgroup float Wu[BN * LD];
      uint n0 = threadgroup_position_in_grid.y * BN;
      uint sm = (sg >> 1u) * 16u, sn = (sg & 1u) * 16u;
      simdgroup_float8x8 accg[2][2], accu[2][2];
      for (uint i = 0; i < 2u; ++i) for (uint j = 0; j < 2u; ++j) {
          accg[i][j] = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);
          accu[i][j] = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);
      }
      for (uint k0 = 0; k0 < K; k0 += BK) {
          \(loadX)
          {
              uint n = n0 + xr, k = k0 + xk;
              threadgroup float* dg = &Wg[xr * LD + xk];
              threadgroup float* du = &Wu[xr * LD + xk];
              if (n < N && k < K) {
                  size_t base_g = (size_t(expert) * N + n) * WORDS_g;
                  size_t base_u = (size_t(expert) * N + n) * WORDS_u;
                  \(chunk(gate.bits, gateBook, packed: "packed_g", base: "base_g", column: "k", destination: "dg"))
                  \(chunk(up.bits, upBook, packed: "packed_u", base: "base_u", column: "k", destination: "du"))
              } else {
                  for (uint i = 0; i < 16u; ++i) { dg[i] = 0.0f; du[i] = 0.0f; }
              }
          }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          _Pragma("clang loop unroll(full)")
          for (uint kk = 0; kk < BK; kk += 8u) {
              simdgroup_float8x8 a[2], bg[2], bu[2];
              for (uint i = 0; i < 2u; ++i) {
                  simdgroup_load(a[i], &Xs[(sm + 8u * i) * LD + kk], LD);
                  simdgroup_load(bg[i], &Wg[(sn + 8u * i) * LD + kk], LD, ulong2(0, 0), true);
                  simdgroup_load(bu[i], &Wu[(sn + 8u * i) * LD + kk], LD, ulong2(0, 0), true);
              }
              for (uint i = 0; i < 2u; ++i) for (uint j = 0; j < 2u; ++j) {
                  simdgroup_multiply_accumulate(accg[i][j], a[i], bg[j], accg[i][j]);
                  simdgroup_multiply_accumulate(accu[i][j], a[i], bu[j], accu[i][j]);
              }
          }
          threadgroup_barrier(mem_flags::mem_threadgroup);
      }
      for (uint i = 0; i < 2u; ++i) for (uint j = 0; j < 2u; ++j) {
          simdgroup_store(accg[i][j], &Wg[(sm + 8u * i) * LD + sn + 8u * j], LD);
          simdgroup_store(accu[i][j], &Wu[(sm + 8u * i) * LD + sn + 8u * j], LD);
      }
      threadgroup_barrier(mem_flags::mem_threadgroup);
      float limit = limit_value[0];
      for (uint e = tid; e < 32u * BN; e += 128u) {
          uint r = e / BN, c = e % BN, n = n0 + c;
          float h = 0.0f;
          if (n < N) {
              float g = Wg[r * LD + c] * float(scales_g[size_t(expert) * N + n]);
              float u = Wu[r * LD + c] * float(scales_u[size_t(expert) * N + n]);
              if (limit > 0.0f) { g = metal::min(g, limit); u = metal::clamp(u, -limit, limit); }
              h = (g / (1.0f + metal::precise::exp(-g))) * u;
          }
          if (ROT_OUT) Xs[r * LD + c] = h;
          else if (r < count && n < N) out[size_t(row0 + r) * N + n] = h;
      }
      if (ROT_OUT) {
          threadgroup_barrier(mem_flags::mem_threadgroup);
          for (uint r = sg * 8u; r < sg * 8u + 8u; ++r) {
              float value = Xs[r * LD + lane];
              for (ushort stage = 1; stage < 32; stage <<= 1) {
                  float other = simd_shuffle_xor(value, stage);
                  value = (lane & stage) ? other - value : value + other;
              }
              if (r < count) out[size_t(row0 + r) * N + n0 + lane] = value * 0.17677669529663687f;
          }
      }
      """
    let downSource = """
      \(prologue)
      constexpr uint BN = 64u;
      threadgroup float Ws[BN * LD];
      uint n0 = threadgroup_position_in_grid.y * BN;
      uint sm = (sg >> 1u) * 16u, sn = (sg & 1u) * 32u;
      uint wr = tid >> 1u, wk = (tid & 1u) * 32u;
      simdgroup_float8x8 acc[2][4];
      for (uint i = 0; i < 2u; ++i) for (uint j = 0; j < 4u; ++j)
          acc[i][j] = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);
      for (uint k0 = 0; k0 < K; k0 += BK) {
          \(loadX)
          for (uint half_ = 0; half_ < 2u; ++half_) {
              uint n = n0 + wr, k = k0 + wk + 16u * half_;
              threadgroup float* dw = &Ws[wr * LD + wk + 16u * half_];
              if (n < N && k < K) {
                  size_t base_w = (size_t(expert) * N + n) * WORDS;
                  \(chunk(downProjection.bits, downBook, packed: "packed", base: "base_w", column: "k", destination: "dw"))
              } else {
                  for (uint i = 0; i < 16u; ++i) dw[i] = 0.0f;
              }
          }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          _Pragma("clang loop unroll(full)")
          for (uint kk = 0; kk < BK; kk += 8u) {
              simdgroup_float8x8 a[2], b[4];
              for (uint i = 0; i < 2u; ++i)
                  simdgroup_load(a[i], &Xs[(sm + 8u * i) * LD + kk], LD);
              for (uint j = 0; j < 4u; ++j)
                  simdgroup_load(b[j], &Ws[(sn + 8u * j) * LD + kk], LD, ulong2(0, 0), true);
              for (uint i = 0; i < 2u; ++i) for (uint j = 0; j < 4u; ++j)
                  simdgroup_multiply_accumulate(acc[i][j], a[i], b[j], acc[i][j]);
          }
          threadgroup_barrier(mem_flags::mem_threadgroup);
      }
      for (uint i = 0; i < 2u; ++i) for (uint j = 0; j < 4u; ++j)
          simdgroup_store(acc[i][j], &Ws[(sm + 8u * i) * LD + sn + 8u * j], LD);
      threadgroup_barrier(mem_flags::mem_threadgroup);
      for (uint e = tid; e < 32u * BN; e += 128u) {
          uint r = e / BN, c = e % BN, n = n0 + c;
          if (r < count && n < N)
              out[size_t(row0 + r) * N + n] = Ws[r * LD + c]
                  * float(scales[size_t(expert) * N + n]) * scores[row0 + r];
      }
      """
    let gateUpIdentity = NativeJANGHKernelIdentity.digest(
      "orvlet-jangh-prefill-gu-v3|\(gate.bits)|\(up.bits)|\(gateBook.alpha.bitPattern)|"
        + "\(gateBook.beta.bitPattern)|\(upBook.alpha.bitPattern)|\(upBook.beta.bitPattern)")
    let downIdentity = NativeJANGHKernelIdentity.digest(
      "orvlet-jangh-prefill-down-v3|\(downProjection.bits)|\(downBook.alpha.bitPattern)|"
        + "\(downBook.beta.bitPattern)")
    var header = "#include <metal_simdgroup_matrix>\n"
    var sources = (gateUp: gateUpSource, down: downSource)
    var tag = ""
    if variant.usesNeuralAccelerators {
      header += "#include <metal_tensor>\n#include <MetalPerformancePrimitives/MetalPerformancePrimitives.h>\n"
      let (gateUpMode, downMode) = Self.naxActivations(variant)
      func nax(_ mode: NAXActivations) -> (gateUp: String, down: String) {
        Self.naxSources(
          activations: mode, gate: (gate.bits, gateBook), up: (up.bits, upBook),
          down: (downProjection.bits, downBook))
      }
      sources = (nax(gateUpMode).gateUp, nax(downMode).down)
      tag = "_" + variant.rawValue
    } else if variant != .tile32F32 {
      sources = Self.wideSources(
        variant: variant, gate: (gate.bits, gateBook), up: (up.bits, upBook),
        down: (downProjection.bits, downBook))
      tag = "_" + variant.rawValue
    }
    gateUpKernel = MLXFast.metalKernel(
      name: "orvlet_jangh_prefill_gu_" + gateUpIdentity + tag,
      inputNames: ["x", "packed_g", "scales_g", "packed_u", "scales_u", "tiles", "limit_value"],
      outputNames: ["out"], source: sources.gateUp, header: header, ensureRowContiguous: false)
    downKernel = MLXFast.metalKernel(
      name: "orvlet_jangh_prefill_down_" + downIdentity + tag,
      inputNames: ["x", "packed", "scales", "tiles", "scores"],
      outputNames: ["out"], source: sources.down, header: header, ensureRowContiguous: false)
  }

  /// Instance row tiles for this variant's tile height.
  func tiles(sortedExperts: [UInt32]) -> [UInt32] {
    Self.tiles(sortedExperts: sortedExperts, rowTile: rowTile)
  }

  /// Row tiles for expert-sorted ids: `(expert, firstRow, rowCount)` triples.
  static func tiles(sortedExperts: [UInt32], rowTile: Int) -> [UInt32] {
    var tiles: [UInt32] = []
    var start = 0
    while start < sortedExperts.count {
      var end = start + 1
      while end < sortedExperts.count, sortedExperts[end] == sortedExperts[start] { end += 1 }
      for first in stride(from: start, to: end, by: rowTile) {
        tiles += [sortedExperts[start], UInt32(first), UInt32(min(rowTile, end - first))]
      }
      start = end
    }
    return tiles
  }

  private func validate(
    _ x: MLXArray, packed: MLXArray, scales: MLXArray, bits: Int, tiles: MLXArray
  ) throws -> Int {
    guard x.ndim == 2, x.dtype == .float32, x.dim(0) > 0, x.dim(1) > 0,
      x.dim(1).isMultiple(of: 32), x.dim(0) <= Int(UInt32.max),
      packed.ndim == 3, packed.dtype == .uint32, packed.dim(0) > 0, packed.dim(1) > 0,
      scales.dtype == .float16, scales.shape == [packed.dim(0), packed.dim(1)],
      tiles.ndim == 1, tiles.dtype == .uint32, tiles.size > 0, tiles.size.isMultiple(of: 3)
    else { throw NativeJANGHMetadata.invalid("invalid JANGH prefill tensors") }
    let width = x.dim(1).multipliedReportingOverflow(by: bits)
    guard !width.overflow, width.partialValue <= Int(UInt32.max),
      packed.dim(2) == width.partialValue / 32
    else { throw NativeJANGHMetadata.invalid("invalid JANGH prefill geometry") }
    return width.partialValue / 32
  }

  /// `x`: [rows, K] F32 sorted by expert, in the gate/up input basis. Returns
  /// [rows, N] F32 SwiGLU hidden in the down projection's input basis.
  /// Tile expert ids must already be validated against the bank.
  func gateUp(
    _ x: MLXArray, gatePacked: MLXArray, gateScales: MLXArray,
    upPacked: MLXArray, upScales: MLXArray, tiles: MLXArray, limit: Float?
  ) throws -> MLXArray {
    if let limit, !limit.isFinite || limit <= 0 {
      throw NativeJANGHMetadata.invalid("invalid SwiGLU limit")
    }
    let gWords = try validate(
      x, packed: gatePacked, scales: gateScales, bits: gateBits, tiles: tiles)
    let uWords = try validate(x, packed: upPacked, scales: upScales, bits: upBits, tiles: tiles)
    let n = gatePacked.dim(1)
    let rotated = outputRotation == .hadamard32
    guard upPacked.dim(0) == gatePacked.dim(0), upPacked.dim(1) == n,
      !rotated || n.isMultiple(of: 32)
    else { throw NativeJANGHMetadata.invalid("invalid JANGH prefill gate/up geometry") }
    let columnTiles = (n + gateUpColumns - 1) / gateUpColumns
    let threads = Self.gateUpThreads(variant)
    return gateUpKernel(
      [
        contiguous(x), contiguous(gatePacked), contiguous(gateScales),
        contiguous(upPacked), contiguous(upScales), contiguous(tiles), MLXArray([limit ?? 0]),
      ],
      template: [
        ("K", x.dim(1)), ("N", n), ("WORDS_g", gWords), ("WORDS_u", uWords),
        ("ROT_OUT", rotated),
      ],
      // Column tiles vary fastest: the column tiles of one row tile run together, so its
      // activations are re-read from cache rather than DRAM (bitwise-identical output).
      grid: (threads, columnTiles, tiles.size / 3), threadGroup: (threads, 1, 1),
      outputShapes: [[x.dim(0), n]], outputDTypes: [.float32])[0]
  }

  /// `x`: [rows, H] F32 hidden in the down basis, `scores`: [rows] F32.
  /// Returns score-weighted [rows, N] F32 per-route outputs (unreduced).
  func down(
    _ x: MLXArray, packed: MLXArray, scales: MLXArray, tiles: MLXArray, scores: MLXArray
  ) throws -> MLXArray {
    let words = try validate(x, packed: packed, scales: scales, bits: downBits, tiles: tiles)
    guard scores.ndim == 1, scores.dtype == .float32, scores.dim(0) == x.dim(0)
    else { throw NativeJANGHMetadata.invalid("invalid JANGH prefill scores") }
    let n = packed.dim(1)
    let columnTiles = (n + downColumns - 1) / downColumns
    return downKernel(
      [contiguous(x), contiguous(packed), contiguous(scales), contiguous(tiles),
       contiguous(scores)],
      template: [("K", x.dim(1)), ("N", n), ("WORDS", words)],
      grid: (Self.downThreads(variant), columnTiles, tiles.size / 3),
      threadGroup: (Self.downThreads(variant), 1, 1),
      outputShapes: [[x.dim(0), n]], outputDTypes: [.float32], initValue: 0)[0]
  }

  /// Device-side `tiles(sortedExperts:rowTile:)` for unsorted `expertIds`:
  /// the same `(expert, firstRow, rowCount)` triples in the same order,
  /// followed by `rowCount == 0` slots (the kernels exit on those) up to the
  /// static bound `ceil(rows / rowTile) + min(experts, rows)`. Ids outside
  /// `0..<experts` own no tile; their rows stay zero in the down output.
  static func deviceTiles(expertIds: MLXArray, experts: Int, rowTile: Int) -> MLXArray {
    let rows = expertIds.size
    let slots = (rows + rowTile - 1) / rowTile + min(experts, rows)
    let ids = expertIds.flattened().asType(.int32)
    let counts = (ids.expandedDimensions(axis: -1) .== MLXArray(Int32(0)..<Int32(experts)))
      .asType(.int32).sum(axis: 0)
    let rowEnd = cumsum(counts, axis: 0)
    let rowStart = rowEnd - counts
    let tileCounts = floorDivide(counts + Int32(rowTile - 1), MLXArray(Int32(rowTile)))
    let tileEnd = cumsum(tileCounts, axis: 0)
    let tileStart = tileEnd - tileCounts
    let slot = MLXArray(Int32(0)..<Int32(slots))
    let expert = minimum(
      (tileEnd.expandedDimensions(axis: 0) .<= slot.expandedDimensions(axis: -1))
        .asType(.int32).sum(axis: -1),
      Int32(experts - 1))
    let local = (slot - take(tileStart, expert)) * Int32(rowTile)
    let count = clip(take(counts, expert) - local, min: 0, max: Int32(rowTile))
    let first = take(rowStart, expert) + local
    return stacked([expert, which(count .> 0, first, MLXArray(Int32(0))), count], axis: -1)
      .asType(.uint32).flattened()
  }
}

extension NativeJANGHPrefillKernels {
  /// GPU-generation selection. Apple10 (M5) GPUs with Metal 4 tensor ops
  /// take the neural-accelerator split-activation tile; Apple9 (M3/M4) takes
  /// F16 levels with the double-buffered down tile (both tolerance-admitted);
  /// older families take the bitwise-F32 wide tile. `tile64BF16X` and
  /// `nax128F16X` exceed the admitted tolerance and are never auto-selected.
  static let automaticVariant: Variant = {
    if let forced = forcedVariant { return forced }
    return hardwareVariant(
      device: MTLCreateSystemDefaultDevice(), neuralAccelerators: neuralAcceleratorsAvailable,
      tuning: ChipTuning.current)
  }()

  /// The hardware rule behind `automaticVariant`: NAX only when Metal 4
  /// tensor ops are available, never on older families. Row 2843: the chip's
  /// `ChipTuning` row picks the family tile (a table entry, not a second probe),
  /// and a hardware capability the row does not claim is still refused here.
  static func hardwareVariant(device: (any MTLDevice)?, neuralAccelerators: Bool,
    tuning: ChipTuning? = nil) -> Variant {
    guard let device else { return .tile32F32 }
    switch tuning?.janghPrefill {
    case .nax128Split: return neuralAccelerators ? .nax128SplitX : (device.supportsFamily(.apple9) ? .tile64HalfW : .tile64F32)
    case .tile64HalfW: return device.supportsFamily(.apple9) ? .tile64HalfW : .tile64F32
    case .tile64F32: return .tile64F32
    case nil:
      if neuralAccelerators { return .nax128SplitX }
      return device.supportsFamily(.apple9) ? .tile64HalfW : .tile64F32
    }
  }

  /// Qualification override (`ORVLET_JANGH_PREFILL_VARIANT=<variant>`): forces a
  /// prefill variant for real-model equivalence and older-GPU proxy runs. NAX
  /// variants are refused without neural accelerators; unknown names are
  /// ignored. Diagnostic only; nothing in the app sets it.
  static let forcedVariant: Variant? = {
    guard let raw = ProcessInfo.processInfo.environment["ORVLET_JANGH_PREFILL_VARIANT"],
      let variant = Variant(rawValue: raw),
      !variant.usesNeuralAccelerators || neuralAcceleratorsAvailable
    else { return nil }
    FileHandle.standardError.write(Data("orvlet-engine: JANGH prefill variant forced to \(raw)\n".utf8))
    return variant
  }()

  /// Threads per gate/up threadgroup.
  static func gateUpThreads(_ variant: Variant) -> Int { variant == .tile32F32 ? 128 : 256 }
  /// Threads per down threadgroup.
  static func downThreads(_ variant: Variant) -> Int { variant.usesNeuralAccelerators ? 256 : 128 }

  /// Metal 4 tensor ops on the GPU neural accelerators: Apple10 (M5) GPUs on
  /// macOS 26.2 or later, the same gate MLX uses for its NAX kernels.
  static let neuralAcceleratorsAvailable: Bool = {
    guard #available(macOS 26.2, *), let device = MTLCreateSystemDefaultDevice() else { return false }
    return device.supportsFamily(.apple10)
  }()

  private typealias NAXBank = (
    bits: Int, book: NativeJANGHFormatContract.Codebook, packed: String, words: String
  )

  /// Neural-accelerator tiles: 128 expert rows x 64 (gate/up) or 128 (down)
  /// output columns over BK=32 K blocks, 256 threads = 8 simdgroups. Each
  /// thread loads 16 activations and decodes one 16-code chunk per block, so
  /// every weight code of a column tile decodes once per 128-row run (one run
  /// for most experts at ~64 rows each). Each simdgroup owns 32 rows and runs
  /// `matmul2d` with F32 cooperative accumulators; simdgroups whose rows lie
  /// past the run skip the matmul and the epilogue. Gate/up applies scales
  /// and SwiGLU in registers; ROT_OUT stages each simdgroup's 32x32 hidden
  /// block in threadgroup memory for the H32 butterfly. Next-block activations
  /// and packed words are loaded into registers before the current matmul.
  /// F16 activations, or F16 high + low parts in two matmuls.
  enum NAXActivations { case f16, split }

  static func naxActivations(_ variant: Variant) -> (gateUp: NAXActivations, down: NAXActivations) {
    switch variant {
    case .nax128F16X: (.f16, .f16)
    default: (.split, .f16)
    }
  }

  static func naxSources(
    activations: NAXActivations,
    gate: (Int, NativeJANGHFormatContract.Codebook),
    up: (Int, NativeJANGHFormatContract.Codebook),
    down: (Int, NativeJANGHFormatContract.Codebook)
  ) -> (gateUp: String, down: String) {
    let xT = "half", ldx = 40
    let split = activations == .split
    func units(_ bits: Int) -> Int { bits == 3 ? 2 : bits / 2 }
    func decode(_ bank: NAXBank, name: String) -> String {
      let q = "q" + name
      let decoded = NativeJANGHDecodeQDot.unpack(
        bits: bank.bits, packed: "_", rowBase: "_", columnBase: "pcol", prefix: q)
      var lines = (0..<units(bank.bits)).map { "uint \(q)w\($0) = pw\($0);" }
      lines += decoded.lines.dropFirst(2 + units(bank.bits))
      for (i, code) in decoded.codes.enumerated() {
        let u = "float(\(code) & \((1 << bank.bits) - 1)u) - \(Float((1 << bank.bits) - 1) / 2)f"
        lines.append(
          "{ float u = \(u); dw[\(i)] = half(u * fma(\(Float(bank.book.beta))f, u * u, \(Float(bank.book.alpha))f)); }")
      }
      return lines.joined(separator: "\n")
    }
    /// Two banks split the decoded W rows 0-63 / 64-127 (uniform per simdgroup).
    func kernel(banks: [NAXBank], columns: Int, mma: String, epilogue: String) -> String {
      let two = banks.count == 2
      func pick(_ f: (NAXBank) -> String) -> String {
        two ? "(wbank ? \(f(banks[1])) : \(f(banks[0])))" : f(banks[0])
      }
      let maxUnits = banks.map { units($0.bits) }.max()!
      var prefetch = [
        "if (xr < count) { auto src = x + size_t(row0 + xr) * K + kpre + xk;",
        "  _Pragma(\"clang loop unroll(full)\") for (uint i = 0; i < 16u; ++i) xv[i] = src[i]; }",
        "else { _Pragma(\"clang loop unroll(full)\") for (uint i = 0; i < 16u; ++i) xv[i] = 0.0f; }",
        "pcol = kpre + wk;",
        "auto wsrc = \(pick { "\($0.packed) + (wok ? (size_t(expert) * N + wn) * \($0.words) : 0)" });",
        "uint wq = (pcol * \(pick { "\($0.bits)u" })) >> 5u, wunits = \(pick { "\(units($0.bits))u" });",
      ]
      for i in 0..<maxUnits { prefetch.append("pw\(i) = \(i)u < wunits ? uint(wsrc[wq + \(i)u]) : 0u;") }
      var store = [
        "{ threadgroup XT* dx = Xs + xr * LDX + xk;",
        split
          ? "  _Pragma(\"clang loop unroll(full)\") for (uint i = 0; i < 16u; ++i) {\n"
            + "    float v = metal::clamp(xv[i], -65504.0f, 65504.0f); half hi = half(v);\n"
            + "    dx[i] = hi; dx[128u * LDX + i] = half(v - float(hi)); } }"
          : "  _Pragma(\"clang loop unroll(full)\") for (uint i = 0; i < 16u; ++i) dx[i] = XT(xv[i]); }",
        "{ threadgroup half* dw = Ws + wrow * LDW + wk;",
        "  if (wok) {",
      ]
      if two {
        store.append("if (!wbank) {\n\(decode(banks[0], name: "a"))\n} else {\n\(decode(banks[1], name: "b"))\n}")
      } else {
        store.append(decode(banks[0], name: "a"))
      }
      store.append(
        "  } else { _Pragma(\"clang loop unroll(full)\") for (uint i = 0; i < 16u; ++i) dw[i] = half(0.0f); } }")
      let pw = (0..<maxUnits).map { "pw\($0) = 0u" }.joined(separator: ", ")
      return """
        typedef \(xT) XT;
        constexpr uint BK = 32u, LDX = \(ldx)u, LDW = 40u;
        uint tid = thread_index_in_threadgroup;
        uint sg = simdgroup_index_in_threadgroup;
        uint lane = thread_index_in_simdgroup;
        uint tile = threadgroup_position_in_grid.z;
        uint expert = tiles[tile * 3u], row0 = tiles[tile * 3u + 1u], count = tiles[tile * 3u + 2u];
        if (count == 0u) return; // unused device tile slot
        uint n0 = threadgroup_position_in_grid.y * \(columns)u;
        uint xr = tid >> 1u, xk = (tid & 1u) * 16u;
        uint wrow = tid >> 1u, wk = (tid & 1u) * 16u;
        bool wbank = \(two ? "wrow >= 64u" : "false");
        uint wn = n0 + \(two ? "(wrow & 63u)" : "wrow");
        bool wok = wn < N;
        (void)wbank;
        uint sm = (sg >> 1u) * 32u;
        bool active = sm < count;
        threadgroup float smem[8192];
        threadgroup XT* Xs = reinterpret_cast<threadgroup XT*>(smem);
        threadgroup half* Ws = reinterpret_cast<threadgroup half*>(Xs + \(split ? 256 : 128)u * LDX);
        using TX = metal::tensor<threadgroup XT, metal::dextents<int32_t, 2>, metal::tensor_inline>;
        using TW = metal::tensor<threadgroup half, metal::dextents<int32_t, 2>, metal::tensor_inline>;
        float xv[16];
        uint pcol = 0u, \(pw);
        { uint kpre = 0u;
          \(prefetch.joined(separator: "\n")) }
        \(mma)
        for (uint k0 = 0; k0 < K; k0 += BK) {
            \(store.joined(separator: "\n"))
            threadgroup_barrier(mem_flags::mem_threadgroup);
            if (k0 + BK < K) { uint kpre = k0 + BK;
              \(prefetch.joined(separator: "\n")) }
            if (active) RUN_MMA
            threadgroup_barrier(mem_flags::mem_threadgroup);
        }
        if (!active) return;
        \(epilogue)
        """
    }
    let gateUpMMA = """
      uint sn = (sg & 1u) * 32u;
      constexpr auto desc = mpp::tensor_ops::matmul2d_descriptor(32, 32, 32, false, true, false,
          mpp::tensor_ops::matmul2d_descriptor::mode::multiply_accumulate);
      mpp::tensor_ops::matmul2d<desc, metal::execution_simdgroup> op;
      TX tx(Xs + sm * LDX, metal::dextents<int32_t, 2>(32, 32), metal::array<int32_t, 2>{1, int32_t(LDX)});
      TX tl(Xs + (128u + sm) * LDX, metal::dextents<int32_t, 2>(32, 32), metal::array<int32_t, 2>{1, int32_t(LDX)});
      TW tg(Ws + sn * LDW, metal::dextents<int32_t, 2>(32, 32), metal::array<int32_t, 2>{1, int32_t(LDW)});
      TW tu(Ws + (64u + sn) * LDW, metal::dextents<int32_t, 2>(32, 32), metal::array<int32_t, 2>{1, int32_t(LDW)});
      auto cg = op.get_destination_cooperative_tensor<TX, TW, float>();
      auto cu = op.get_destination_cooperative_tensor<TX, TW, float>();
      _Pragma("clang loop unroll(full)")
      for (uint16_t i = 0; i < cg.get_capacity(); ++i) { cg[i] = 0.0f; cu[i] = 0.0f; }
      #define RUN_MMA { op.run(tx, tg, cg); op.run(tx, tu, cu); \(split ? "op.run(tl, tg, cg); op.run(tl, tu, cu);" : "") }
      """
    let gateUpEpilogue = """
      float limit = limit_value[0];
      threadgroup float* H = smem + sg * 1024u;
      _Pragma("clang loop unroll(full)")
      for (uint16_t i = 0; i < cg.get_capacity(); ++i) {
          if (!cg.is_valid_element(i)) continue;
          auto id = cg.get_multidimensional_index(i);
          uint c = uint(id[0]), r = uint(id[1]), n = n0 + sn + c;
          float h = 0.0f;
          if (n < N) {
              float g = cg[i] * float(scales_g[size_t(expert) * N + n]);
              float u = cu[i] * float(scales_u[size_t(expert) * N + n]);
              if (limit > 0.0f) { g = metal::min(g, limit); u = metal::clamp(u, -limit, limit); }
              h = (g / (1.0f + metal::precise::exp(-g))) * u;
          }
          if (ROT_OUT) H[r * 32u + c] = h;
          else if (sm + r < count && n < N) out[size_t(row0 + sm + r) * N + n] = h;
      }
      if (ROT_OUT && n0 + sn < N) {
          simdgroup_barrier(mem_flags::mem_threadgroup);
          uint rows = metal::min(32u, count - sm);
          for (uint r = 0; r < rows; ++r) {
              float value = H[r * 32u + lane];
              for (ushort stage = 1; stage < 32; stage <<= 1) {
                  float other = simd_shuffle_xor(value, stage);
                  value = (lane & stage) ? other - value : value + other;
              }
              out[size_t(row0 + sm + r) * N + n0 + sn + lane] = value * 0.17677669529663687f;
          }
      }
      """
    let downMMA = """
      uint sn = (sg & 1u) * 64u;
      constexpr auto desc = mpp::tensor_ops::matmul2d_descriptor(32, 64, 32, false, true, false,
          mpp::tensor_ops::matmul2d_descriptor::mode::multiply_accumulate);
      mpp::tensor_ops::matmul2d<desc, metal::execution_simdgroup> op;
      TX tx(Xs + sm * LDX, metal::dextents<int32_t, 2>(32, 32), metal::array<int32_t, 2>{1, int32_t(LDX)});
      TX tl(Xs + (128u + sm) * LDX, metal::dextents<int32_t, 2>(32, 32), metal::array<int32_t, 2>{1, int32_t(LDX)});
      TW tw(Ws + sn * LDW, metal::dextents<int32_t, 2>(32, 64), metal::array<int32_t, 2>{1, int32_t(LDW)});
      auto acc = op.get_destination_cooperative_tensor<TX, TW, float>();
      _Pragma("clang loop unroll(full)")
      for (uint16_t i = 0; i < acc.get_capacity(); ++i) acc[i] = 0.0f;
      #define RUN_MMA { op.run(tx, tw, acc); \(split ? "op.run(tl, tw, acc);" : "") }
      """
    let downEpilogue = """
      _Pragma("clang loop unroll(full)")
      for (uint16_t i = 0; i < acc.get_capacity(); ++i) {
          if (!acc.is_valid_element(i)) continue;
          auto id = acc.get_multidimensional_index(i);
          uint c = uint(id[0]), r = uint(id[1]), n = n0 + sn + c;
          if (sm + r < count && n < N)
              out[size_t(row0 + sm + r) * N + n] = acc[i]
                  * float(scales[size_t(expert) * N + n]) * scores[row0 + sm + r];
      }
      """
    let gateUp = kernel(
      banks: [(gate.0, gate.1, "packed_g", "WORDS_g"), (up.0, up.1, "packed_u", "WORDS_u")],
      columns: 64, mma: gateUpMMA, epilogue: gateUpEpilogue)
    let downSource = kernel(
      banks: [(down.0, down.1, "packed", "WORDS")], columns: 128, mma: downMMA, epilogue: downEpilogue)
    return (gateUp, downSource)
  }

  private typealias Bank = (
    name: String, bits: Int, book: NativeJANGHFormatContract.Codebook, packed: String,
    words: String
  )

  /// 64x64 output tiles over BK=32 K blocks. Gate/up: 256 threads = 8
  /// simdgroups in a 2x4 grid (32x16 sub-tiles; threads 0-127 decode gate
  /// codes, 128-255 up codes). Down: 128 threads = 2x2 simdgroups (32x32).
  /// Raw activations and packed words for block k+1 are loaded into registers
  /// before the MMA of block k; with two stages one barrier per block
  /// suffices. K%32 is a host contract, so K blocks are never partial. The
  /// F32-operand variant keeps the level formula, MMA k order and epilogue
  /// order of `tile32F32` (bitwise equal outputs).
  static func wideSources(
    variant: Variant,
    gate: (Int, NativeJANGHFormatContract.Codebook),
    up: (Int, NativeJANGHFormatContract.Codebook),
    down: (Int, NativeJANGHFormatContract.Codebook)
  ) -> (gateUp: String, down: String) {
    let (xT, wT): (String, String) =
      switch variant {
      case .tile32F32, .tile64F32: ("float", "float")
      case .tile64HalfW: ("float", "half")
      case .tile64BF16X: ("bfloat16_t", "half")
      case .nax128F16X, .nax128SplitX: preconditionFailure("NAX variants use naxSources")
      }
    let xSize = xT == "float" ? 4 : 2, wSize = wT == "float" ? 4 : 2
    let ldx = 32 + 16 / xSize, ldw = 32 + 16 / wSize
    func cast(_ value: String, _ type: String) -> String {
      type == "float" ? value : "\(type)(\(value))"
    }
    func units(_ bits: Int) -> Int { bits == 3 ? 2 : bits / 2 }

    func kernel(banks: [Bank], threads: Int, body: (_ mainLoop: String) -> String) -> String {
      let matrices = banks.count
      let sgCols = threads / 64, subN = 64 / sgCols, fragsN = subN / 8
      let xPer = 2048 / threads, xLanes = 32 / xPer
      let stageBytes = 64 * ldx * xSize + matrices * 64 * ldw * wSize
      let stages = 2 * stageBytes <= 32768 ? 2 : 1
      let floats = max(stages * stageBytes, 64 * 68 * 4) / 4
      let maxUnits = banks.map { units($0.bits) }.max()!
      func prefetch(_ k: String) -> String {
        var lines = [
          "uint pk = \(k) + xk;",
          "bool xok = xr < count;",
          "float xv[\(xPer)];",
          "if (xok) { auto src = x + size_t(row0 + xr) * K + pk;",
          "  _Pragma(\"clang loop unroll(full)\") for (uint i = 0; i < \(xPer)u; ++i) xv[i] = float(src[i]); }",
          "else { _Pragma(\"clang loop unroll(full)\") for (uint i = 0; i < \(xPer)u; ++i) xv[i] = 0.0f; }",
          "uint pn = n0 + wr; bool wok = pn < N; uint pcol = \(k) + wk;",
        ]
        let selected = { (field: (Bank) -> String) -> String in
          matrices == 1 ? field(banks[0]) : "(wbank ? \(field(banks[1])) : \(field(banks[0])))"
        }
        lines.append(
          "auto wsrc = \(selected { "\($0.packed) + (wok ? (size_t(expert) * N + pn) * \($0.words) : 0)" });")
        lines.append("uint wq = (pcol * \(selected { "\($0.bits)u" })) >> 5u, wunits = \(selected { "\(units($0.bits))u" });")
        for i in 0..<maxUnits {
          lines.append("uint pw\(i) = \(i)u < wunits ? uint(wsrc[wq + \(i)u]) : 0u;")
        }
        return lines.joined(separator: "\n")
      }
      func store(_ stage: String) -> String {
        var lines = [
          "{ threadgroup XT* dx = XS(\(stage)) + xr * LDX + xk;",
          "  _Pragma(\"clang loop unroll(full)\") for (uint i = 0; i < \(xPer)u; ++i) dx[i] = \(cast("xv[i]", xT)); }",
        ]
        for (index, bank) in banks.enumerated() {
          let q = "q\(bank.name)"
          let decoded = NativeJANGHDecodeQDot.unpack(
            bits: bank.bits, packed: "_", rowBase: "_", columnBase: "pcol", prefix: q)
          let condition = matrices == 1 ? "true" : (index == 0 ? "!wbank" : "wbank")
          lines.append("if (\(condition)) { threadgroup WT* dw = WS(\(stage), \(index)u) + wr * LDW + wk;")
          lines.append("if (wok) {")
          for i in 0..<units(bank.bits) { lines.append("uint \(q)w\(i) = pw\(i);") }
          lines += decoded.lines.dropFirst(2 + units(bank.bits))
          for (i, code) in decoded.codes.enumerated() {
            let u = "float(\(code) & \((1 << bank.bits) - 1)u) - \(Float((1 << bank.bits) - 1) / 2)f"
            let level = "u * fma(\(Float(bank.book.beta))f, u * u, \(Float(bank.book.alpha))f)"
            lines.append("{ float u = \(u); dw[\(i)] = \(cast(level, wT)); }")
          }
          lines.append("} else { for (uint i = 0; i < 16u; ++i) dw[i] = WT(0.0f); } }")
        }
        return lines.joined(separator: "\n")
      }
      func mma(_ stage: String) -> String {
        let accumulators = matrices == 2 ? ["accg", "accu"] : ["acc"]
        var lines = [
          "_Pragma(\"clang loop unroll(full)\")",
          "for (uint kk = 0; kk < BK; kk += 8u) {",
          "  simdgroup_float8x8 a[4], b[\(matrices)][\(fragsN)];",
          "  threadgroup XT* xs = XS(\(stage));",
          "  _Pragma(\"clang loop unroll(full)\") for (uint i = 0; i < 4u; ++i) {",
          xT == "float"
            ? "    simdgroup_load(a[i], xs + (sm + 8u * i) * LDX + kk, LDX);"
            : "    auto p = xs + (sm + 8u * i + fm) * LDX + kk + fn;\n"
              + "    a[i].thread_elements()[0] = float(p[0]); a[i].thread_elements()[1] = float(p[1]);",
          "  }",
        ]
        for m in 0..<matrices {
          lines.append("  { threadgroup WT* ws = WS(\(stage), \(m)u);")
          lines.append("  _Pragma(\"clang loop unroll(full)\") for (uint j = 0; j < \(fragsN)u; ++j) {")
          lines.append(
            wT == "float"
              ? "    simdgroup_load(b[\(m)][j], ws + (sn + 8u * j) * LDW + kk, LDW, ulong2(0, 0), true);"
              : "    auto p = ws + (sn + 8u * j + fn) * LDW + kk + fm;\n"
                + "    b[\(m)][j].thread_elements()[0] = float(p[0]); b[\(m)][j].thread_elements()[1] = float(p[LDW]);")
          lines.append("  } }")
        }
        lines.append("  _Pragma(\"clang loop unroll(full)\") for (uint i = 0; i < 4u; ++i)")
        lines.append("  _Pragma(\"clang loop unroll(full)\") for (uint j = 0; j < \(fragsN)u; ++j) {")
        for (m, acc) in accumulators.enumerated() {
          lines.append("    simdgroup_multiply_accumulate(\(acc)[i][j], a[i], b[\(m)][j], \(acc)[i][j]);")
        }
        lines.append("  }")
        lines.append("}")
        return lines.joined(separator: "\n")
      }
      let loop =
        stages == 2
        ? """
          { \(prefetch("0u"))
            \(store("0u")) }
          threadgroup_barrier(mem_flags::mem_threadgroup);
          for (uint k0 = 0; k0 < K; k0 += BK) {
              uint cur = (k0 / BK) & 1u;
              bool more = k0 + BK < K;
              \(prefetch("(more ? k0 + BK : k0)"))
              \(mma("cur"))
              if (more) { \(store("(cur ^ 1u)")) }
              threadgroup_barrier(mem_flags::mem_threadgroup);
          }
          """
        : """
          for (uint k0 = 0; k0 < K; k0 += BK) {
              { \(prefetch("k0"))
                \(store("0u")) }
              threadgroup_barrier(mem_flags::mem_threadgroup);
              \(mma("0u"))
              threadgroup_barrier(mem_flags::mem_threadgroup);
          }
          """
      let accumulators = matrices == 2 ? "accg[4][\(fragsN)], accu[4][\(fragsN)]" : "acc[4][\(fragsN)]"
      return """
        typedef \(xT) XT;
        typedef \(wT) WT;
        constexpr uint BK = 32u, LDX = \(ldx)u, LDW = \(ldw)u, LDH = 68u;
        constexpr uint THREADS = \(threads)u, SGS = \(threads / 32)u, FN = \(fragsN)u;
        uint tid = thread_index_in_threadgroup;
        uint sg = simdgroup_index_in_threadgroup;
        uint lane = thread_index_in_simdgroup;
        uint tile = threadgroup_position_in_grid.z;
        uint expert = tiles[tile * 3u], row0 = tiles[tile * 3u + 1u], count = tiles[tile * 3u + 2u];
        if (count == 0u) return; // unused device tile slot
        uint n0 = threadgroup_position_in_grid.y * 64u;
        uint xr = tid / \(xLanes)u, xk = (tid % \(xLanes)u) * \(xPer)u;
        uint wr = (tid & 127u) >> 1u, wk = (tid & 1u) * 16u;
        bool wbank = tid >= 128u;
        uint sm = (sg / \(sgCols)u) * 32u, sn = (sg % \(sgCols)u) * \(subN)u;
        uint qid = lane / 4u;
        uint fm = (qid & 4u) + ((lane / 2u) % 4u), fn = (qid & 2u) * 2u + (lane % 2u) * 2u;
        threadgroup float smem[\(floats)];
        threadgroup XT* xbuf = reinterpret_cast<threadgroup XT*>(smem);
        threadgroup WT* wbuf = reinterpret_cast<threadgroup WT*>(xbuf + \(stages)u * 64u * LDX);
        #define XS(s) (xbuf + (s) * 64u * LDX)
        #define WS(s, m) (wbuf + ((s) * \(matrices)u + (m)) * 64u * LDW)
        simdgroup_float8x8 \(accumulators);
        for (uint i = 0; i < 4u; ++i) for (uint j = 0; j < FN; ++j) {
            \(matrices == 2
              ? "accg[i][j] = make_filled_simdgroup_matrix<float, 8, 8>(0.0f); accu[i][j] = accg[i][j];"
              : "acc[i][j] = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);")
        }
        \(body(loop))
        """
    }

    let gateUp = kernel(
      banks: [
        ("g", gate.0, gate.1, "packed_g", "WORDS_g"), ("u", up.0, up.1, "packed_u", "WORDS_u"),
      ], threads: 256
    ) { loop in
      """
      \(loop)
      threadgroup_barrier(mem_flags::mem_threadgroup);
      threadgroup float* H = smem;
      float limit = limit_value[0];
      _Pragma("clang loop unroll(full)") for (uint i = 0; i < 4u; ++i)
      _Pragma("clang loop unroll(full)") for (uint j = 0; j < FN; ++j)
      _Pragma("clang loop unroll(full)") for (uint e = 0; e < 2u; ++e) {
          uint r = sm + 8u * i + fm, c = sn + 8u * j + fn + e, n = n0 + c;
          float h = 0.0f;
          if (n < N) {
              float g = accg[i][j].thread_elements()[e] * float(scales_g[size_t(expert) * N + n]);
              float u = accu[i][j].thread_elements()[e] * float(scales_u[size_t(expert) * N + n]);
              if (limit > 0.0f) { g = metal::min(g, limit); u = metal::clamp(u, -limit, limit); }
              h = (g / (1.0f + metal::precise::exp(-g))) * u;
          }
          H[r * LDH + c] = h;
      }
      threadgroup_barrier(mem_flags::mem_threadgroup);
      if (ROT_OUT) {
          for (uint p = sg; p < 128u; p += SGS) {
              uint r = p >> 1u, cb = (p & 1u) * 32u;
              float value = H[r * LDH + cb + lane];
              for (ushort stage = 1; stage < 32; stage <<= 1) {
                  float other = simd_shuffle_xor(value, stage);
                  value = (lane & stage) ? other - value : value + other;
              }
              if (r < count && n0 + cb < N)
                  out[size_t(row0 + r) * N + n0 + cb + lane] = value * 0.17677669529663687f;
          }
      } else {
          for (uint e = tid; e < 64u * 64u; e += THREADS) {
              uint r = e >> 6u, c = e & 63u, n = n0 + c;
              if (r < count && n < N) out[size_t(row0 + r) * N + n] = H[r * LDH + c];
          }
      }
      """
    }
    let downSource = kernel(
      banks: [("w", down.0, down.1, "packed", "WORDS")], threads: 128
    ) { loop in
      """
      \(loop)
      _Pragma("clang loop unroll(full)") for (uint i = 0; i < 4u; ++i) {
          uint r = sm + 8u * i + fm;
          if (r >= count) continue;
          float score = scores[row0 + r];
          _Pragma("clang loop unroll(full)") for (uint j = 0; j < FN; ++j)
          _Pragma("clang loop unroll(full)") for (uint e = 0; e < 2u; ++e) {
              uint n = n0 + sn + 8u * j + fn + e;
              if (n < N)
                  out[size_t(row0 + r) * N + n] = acc[i][j].thread_elements()[e]
                      * float(scales[size_t(expert) * N + n]) * score;
          }
      }
      """
    }
    return (gateUp, downSource)
  }
}

enum NativeJANGHKernelIdentity {
  static func digest(_ description: String) -> String {
    SHA256.hash(data: Data(description.utf8)).map { String(format: "%02x", $0) }.joined()
  }
}
