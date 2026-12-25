// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Adapted from Osaurus vmlx-swift JANGTQ kernels (MIT); see THIRD-PARTY-NOTICES.md.
// Modified by Orvlet: the five Metal kernel bodies are byte-identical to the pinned
// upstream; strict sidecar admission, model-owned tables and dispatch are Orvlet's.

import Foundation
import MLX
import MLXNN

// MARK: - Format

/// Legacy JANGTQ ("TurboQuant") routed-expert banks (specs/deepseek-v4-architecture.md,
/// "JANGTQ reader"): per-expert rows of codebook indices packed LSB-first into UInt32 words
/// (`32 / bits` codes per word, `tq_packed`), one norm per output row (`tq_norms`), and the
/// runtime tables in `jangtq_runtime.safetensors`: Lloyd-Max codebooks `codebook.{in}.{bits}`
/// and signed-Hadamard sign vectors `signs.{in}.{seed}`.
enum NativeJANGTQFormat {
  static let sidecarFileName = "jangtq_runtime.safetensors"
  /// Root module key that receives the sidecar tables during strict loading.
  static let runtimeModuleKey = "jangtq_runtime"
  /// Widths whose converter packing the reference verified end to end
  /// (the DeepSeek V4 dispatcher's `validRoutedBits`).
  static let supportedBits: Set<Int> = [2, 4]
  static let defaultSeed = 42
  /// The vendor kernels address every buffer with 32-bit offsets.
  static let indexLimit = Int(UInt32.max)

  static func invalid(_ message: String) -> CoreFailure {
    .init(code: "invalid_model", message: message)
  }

  static func packedColumns(inFeatures: Int, bits: Int) -> Int {
    let perWord = 32 / bits
    return (inFeatures + perWord - 1) / perWord
  }

  static func isRuntimeTableKey(_ key: String) -> Bool {
    key.hasPrefix("codebook.") || key.hasPrefix("signs.")
  }

  /// One parameter path component per sidecar tensor. Dots would nest when the
  /// loader unflattens the checkpoint (and numeric parts would become array
  /// indices), so the name is percent-encoded reversibly.
  static func runtimeParameterPath(sidecarKey: String) -> String {
    runtimeModuleKey + "."
      + sidecarKey.replacingOccurrences(of: "%", with: "%25")
      .replacingOccurrences(of: ".", with: "%2E")
  }

  static func sidecarKey(runtimeParameterName name: String) -> String? {
    name.removingPercentEncoding
  }
}

// MARK: - Declaration

/// What `config.json` declares about routed experts. Only the reference stamps select
/// JANGTQ at construction; another `jangtq*`/`mxtq*` spelling is an unreviewed variant.
struct NativeJANGTQDeclaration: Sendable, Equatable {
  enum Stamp: String, Sendable {
    case mxtq, jangtq2, jangtq4

    /// The width a stamp names. The generic `mxtq` names none.
    var bits: Int? {
      switch self {
      case .mxtq: nil
      case .jangtq2: 2
      case .jangtq4: 4
      }
    }
  }

  let stamp: Stamp?
  let seed: Int

  static let unstamped = NativeJANGTQDeclaration(stamp: nil, seed: NativeJANGTQFormat.defaultSeed)

  init(stamp: Stamp?, seed: Int) {
    self.stamp = stamp
    self.seed = seed
  }

  init(configuration data: Data) throws {
    struct Fields: Decodable {
      let weightFormat: String?
      let mxtqSeed: Int?

      enum CodingKeys: String, CodingKey {
        case weightFormat = "weight_format"
        case mxtqSeed = "mxtq_seed"
      }
    }
    let fields: Fields
    do {
      fields = try JSONDecoder().decode(Fields.self, from: data)
    } catch {
      throw NativeJANGTQFormat.invalid(
        "DeepSeek V4 declares a malformed weight_format or mxtq_seed.")
    }
    if let text = fields.weightFormat {
      let format = text.lowercased()
      if let stamp = Stamp(rawValue: format) {
        self.stamp = stamp
      } else if format.hasPrefix("jangtq") || format.hasPrefix("mxtq") {
        throw NativeJANGTQFormat.invalid(
          "DeepSeek V4 weight_format \(text) is not a supported JANGTQ stamp "
            + "(mxtq, jangtq2, jangtq4).")
      } else {
        self.stamp = nil
      }
    } else {
      self.stamp = nil
    }
    let seed = fields.mxtqSeed ?? NativeJANGTQFormat.defaultSeed
    guard seed >= 0, seed <= Int(UInt32.max) else {
      throw NativeJANGTQFormat.invalid(
        "DeepSeek V4 mxtq_seed must be a non-negative 32-bit integer.")
    }
    self.seed = seed
  }
}

// MARK: - Layout

/// Routed geometry of a JANGTQ DeepSeek V4 pack, validated before allocation.
struct NativeJANGTQLayout: Sendable, Equatable {
  let hiddenSize: Int
  let intermediateSize: Int
  let experts: Int
  let routes: Int
  let seed: Int
  let swigluLimit: Float
  let bitsByLayer: [Int]

  /// Width precedence follows the reference dispatcher: a per-layer
  /// `routed_expert_bit_plan` wins, then the stamp's width, then the contract's routed-bit
  /// cascade (2 when nothing is declared, the reference `mxtq` width). Widths are declared,
  /// never inferred from tensors; strict loading refuses banks that disagree.
  init(contract: NativeDeepseekV4Contract, declaration: NativeJANGTQDeclaration) throws {
    let planned = !contract.routedExpertLayerBits.isEmpty
    let bits = (0..<contract.numHiddenLayers).map { layer in
      planned
        ? contract.routedExpertBits(forLayer: layer)
        : declaration.stamp?.bits ?? contract.routedExpertBits(forLayer: layer)
    }
    if let unsupported = bits.enumerated().first(where: {
      !NativeJANGTQFormat.supportedBits.contains($0.element)
    }) {
      throw NativeJANGTQFormat.invalid(
        "DeepSeek V4 layer \(unsupported.offset) declares \(unsupported.element)-bit JANGTQ "
          + "experts; only 2- and 4-bit codebooks are supported.")
    }
    let limitCode = Double(contract.swigluLimit) * 1000
    guard limitCode.rounded() <= Double(UInt32.max) else {
      throw NativeJANGTQFormat.invalid(
        "DeepSeek V4 swiglu_limit is too large for the JANGTQ kernels.")
    }
    func fits(_ factors: [Int]) -> Bool {
      var product = 1
      for factor in factors {
        let next = product.multipliedReportingOverflow(by: factor)
        guard !next.overflow, next.partialValue <= NativeJANGTQFormat.indexLimit else {
          return false
        }
        product = next.partialValue
      }
      return true
    }
    let hidden = contract.hiddenSize
    let intermediate = contract.moeIntermediateSize
    let experts = contract.nRoutedExperts
    for width in Set(bits) {
      let gateUpColumns = NativeJANGTQFormat.packedColumns(inFeatures: hidden, bits: width)
      let downColumns = NativeJANGTQFormat.packedColumns(inFeatures: intermediate, bits: width)
      guard fits([experts, intermediate, gateUpColumns]), fits([experts, hidden, downColumns]),
        fits([experts, max(hidden, intermediate)])
      else {
        throw NativeJANGTQFormat.invalid(
          "DeepSeek V4 JANGTQ banks exceed the kernels' 32-bit offsets.")
      }
    }
    hiddenSize = hidden
    intermediateSize = intermediate
    self.experts = experts
    routes = contract.numExpertsPerTok
    seed = declaration.seed
    swigluLimit = contract.swigluLimit
    bitsByLayer = bits
  }

  /// The sidecar tables every routed layer reads.
  var requirements: NativeJANGTQRuntimeSidecar.Requirements {
    var codebooks = Set<NativeJANGTQRuntimeSidecar.CodebookKey>()
    for width in Set(bitsByLayer) {
      codebooks.insert(.init(inFeatures: hiddenSize, bits: width))
      codebooks.insert(.init(inFeatures: intermediateSize, bits: width))
    }
    return .init(
      codebooks: codebooks,
      signs: [
        .init(inFeatures: hiddenSize, seed: seed), .init(inFeatures: intermediateSize, seed: seed),
      ])
  }
}

// MARK: - Sidecar reader

/// Strict reader for `jangtq_runtime.safetensors`. Every entry must be a well-formed
/// `codebook.{in}.{bits}` (float32 `[2^bits]`, ascending, within [-1, 1]) or
/// `signs.{in}.{seed}` (float32 `[in]`, only +1 or -1), and every required table must be
/// present. Tables are never generated: a missing table is a refusal.
struct NativeJANGTQRuntimeSidecar {
  struct CodebookKey: Hashable, Sendable, Comparable {
    let inFeatures: Int
    let bits: Int
    var name: String { "codebook.\(inFeatures).\(bits)" }

    static func < (lhs: Self, rhs: Self) -> Bool {
      (lhs.inFeatures, lhs.bits) < (rhs.inFeatures, rhs.bits)
    }
  }

  struct SignsKey: Hashable, Sendable, Comparable {
    let inFeatures: Int
    let seed: Int
    var name: String { "signs.\(inFeatures).\(seed)" }

    static func < (lhs: Self, rhs: Self) -> Bool {
      (lhs.inFeatures, lhs.seed) < (rhs.inFeatures, rhs.seed)
    }
  }

  struct Requirements: Sendable, Equatable {
    let codebooks: Set<CodebookKey>
    let signs: Set<SignsKey>
  }

  private enum Entry {
    case codebook(CodebookKey)
    case signs(SignsKey)
  }

  private(set) var codebooks: [CodebookKey: MLXArray] = [:]
  private(set) var signs: [SignsKey: MLXArray] = [:]

  init(contentsOf url: URL, requirements: Requirements) throws {
    guard FileManager.default.fileExists(atPath: url.path) else {
      throw NativeJANGTQFormat.invalid(
        "JANGTQ experts require \(NativeJANGTQFormat.sidecarFileName) next to the model weights.")
    }
    let arrays: [String: MLXArray]
    do {
      arrays = try MLX.loadArrays(url: url)
    } catch {
      throw NativeJANGTQFormat.invalid(
        "\(NativeJANGTQFormat.sidecarFileName) is not readable safetensors.")
    }
    try self.init(arrays: arrays, requirements: requirements)
  }

  init(arrays: [String: MLXArray], requirements: Requirements) throws {
    for (name, array) in arrays.sorted(by: { $0.key < $1.key }) {
      switch try Self.parse(name) {
      case .codebook(let key):
        try Self.validateCodebook(array, key: key)
        codebooks[key] = array
      case .signs(let key):
        try Self.validateSigns(array, key: key)
        signs[key] = array
      }
    }
    let missing =
      requirements.codebooks.subtracting(codebooks.keys).sorted().map(\.name)
      + requirements.signs.subtracting(signs.keys).sorted().map(\.name)
    guard missing.isEmpty else {
      throw NativeJANGTQFormat.invalid(
        "JANGTQ experts require \(NativeJANGTQFormat.sidecarFileName) with "
          + missing.joined(separator: ", ") + "; the runtime tables are missing.")
    }
  }

  private static func parse(_ name: String) throws -> Entry {
    let parts = name.split(separator: ".", omittingEmptySubsequences: false)
    func number(_ text: Substring) -> Int? {
      guard !text.isEmpty, text.count <= 10, text.allSatisfy({ $0.isASCII && $0.isNumber }),
        let value = Int(text), String(value) == text
      else { return nil }
      return value
    }
    guard parts.count == 3, let inFeatures = number(parts[1]), let last = number(parts[2]),
      inFeatures > 0, inFeatures <= 1 << 24
    else {
      throw NativeJANGTQFormat.invalid(
        "\(NativeJANGTQFormat.sidecarFileName) entry \(name) is not a codebook.{in}.{bits} "
          + "or signs.{in}.{seed} table.")
    }
    switch parts[0] {
    case "codebook" where (1...8).contains(last):
      return .codebook(.init(inFeatures: inFeatures, bits: last))
    case "signs" where last <= Int(UInt32.max):
      return .signs(.init(inFeatures: inFeatures, seed: last))
    default:
      throw NativeJANGTQFormat.invalid(
        "\(NativeJANGTQFormat.sidecarFileName) entry \(name) is not a supported runtime table.")
    }
  }

  private static func validateCodebook(_ array: MLXArray, key: CodebookKey) throws {
    guard array.dtype == .float32, array.shape == [1 << key.bits] else {
      throw NativeJANGTQFormat.invalid(
        "\(key.name) must be float32 [\(1 << key.bits)]; found \(array.dtype) \(array.shape).")
    }
    let values = array.asArray(Float.self)
    guard values.allSatisfy({ $0.isFinite && abs($0) <= 1 }),
      zip(values, values.dropFirst()).allSatisfy({ $0 <= $1 })
    else {
      throw NativeJANGTQFormat.invalid("\(key.name) is not an ascending codebook within [-1, 1].")
    }
  }

  private static func validateSigns(_ array: MLXArray, key: SignsKey) throws {
    guard array.dtype == .float32, array.shape == [key.inFeatures] else {
      throw NativeJANGTQFormat.invalid(
        "\(key.name) must be float32 [\(key.inFeatures)]; found \(array.dtype) \(array.shape).")
    }
    guard array.asArray(Float.self).allSatisfy({ $0 == 1 || $0 == -1 }) else {
      throw NativeJANGTQFormat.invalid("\(key.name) must hold only +1 and -1.")
    }
  }
}

// MARK: - Runtime tables

/// The admitted sidecar tables of one model. Strict loading writes them once through
/// `NativeJANGTQRuntimeModule`; every routed layer reads them. No process-wide cache: two
/// loaded packs never share or overwrite each other's tables.
final class NativeJANGTQRuntimeTables: @unchecked Sendable {
  struct Resolved {
    let inputSigns: MLXArray
    let hiddenSigns: MLXArray
    let gateUpCodebook: MLXArray
    let downCodebook: MLXArray
  }

  private let lock = NSLock()
  private var admitted: NativeJANGTQRuntimeSidecar?

  func install(_ sidecar: NativeJANGTQRuntimeSidecar) {
    lock.withLock { admitted = sidecar }
  }

  var isAdmitted: Bool { lock.withLock { admitted != nil } }

  func resolve(
    inputDims: Int, hiddenDims: Int, gateUpBits: Int, downBits: Int, seed: Int
  ) -> Resolved? {
    lock.withLock {
      guard let admitted,
        let inputSigns = admitted.signs[.init(inFeatures: inputDims, seed: seed)],
        let hiddenSigns = admitted.signs[.init(inFeatures: hiddenDims, seed: seed)],
        let gateUp = admitted.codebooks[.init(inFeatures: inputDims, bits: gateUpBits)],
        let down = admitted.codebooks[.init(inFeatures: hiddenDims, bits: downBits)]
      else { return nil }
      return Resolved(
        inputSigns: inputSigns, hiddenSigns: hiddenSigns, gateUpCodebook: gateUp,
        downCodebook: down)
    }
  }
}

/// Receives the sidecar tables (routed by `sanitize` under `jangtq_runtime.*`) during the
/// loader's strict update and admits them, so a missing or malformed sidecar is an
/// `invalid_model` load error rather than a forward-time trap.
final class NativeJANGTQRuntimeModule: Module {
  private enum Admission {
    case tables(NativeJANGTQRuntimeSidecar.Requirements)
    case refused(CoreFailure)
  }

  let tables: NativeJANGTQRuntimeTables
  private let admission: Admission

  init(requirements: NativeJANGTQRuntimeSidecar.Requirements, tables: NativeJANGTQRuntimeTables) {
    self.tables = tables
    admission = .tables(requirements)
    super.init()
  }

  /// A checkpoint that declares JANGTQ banks the contract cannot lay out.
  init(refusal: CoreFailure, tables: NativeJANGTQRuntimeTables) {
    self.tables = tables
    admission = .refused(refusal)
    super.init()
  }

  @discardableResult
  override func update(
    parameters: ModuleParameters, verify: VerifyUpdate, path: [String] = [],
    modulePath: [String] = []
  ) throws -> Self {
    let requirements: NativeJANGTQRuntimeSidecar.Requirements
    switch admission {
    case .refused(let failure): throw failure
    case .tables(let required): requirements = required
    }
    if parameters.isEmpty, !verify.contains(.allModelKeysSet) { return self }
    var arrays: [String: MLXArray] = [:]
    for (name, item) in parameters {
      guard case .value(let array) = item,
        let key = NativeJANGTQFormat.sidecarKey(runtimeParameterName: name)
      else {
        throw NativeJANGTQFormat.invalid(
          "\(NativeJANGTQFormat.sidecarFileName) entry \(name) is malformed.")
      }
      arrays[key] = array
    }
    tables.install(try NativeJANGTQRuntimeSidecar(arrays: arrays, requirements: requirements))
    return self
  }
}

// MARK: - Metal kernels

// The five kernel bodies below are byte-identical to `Libraries/MLXLMCommon/JANGTQKernels.swift`
// at the pinned vmlx-swift revision (SHA-256 recorded in specs/deepseek-v4-architecture.md and
// checked by NativeJANGTQTests). Do not edit them; dispatch changes belong in Swift.

private let jangtqHadamardMultiblockSource = """
    uint batch_idx = thread_position_in_grid.y;
    uint tid = thread_position_in_threadgroup.x;
    uint threads_per_tg = threads_per_threadgroup.x;

    uint total_d = meta[0];
    uint n_blocks = meta[1];

    // Apple Silicon caps threadgroup memory at 32 KB = 8192 floats. The
    // largest single power-of-2 block we ever decompose into is 8192
    // (e.g., Mistral-Medium-3.5 hidden=12288 → [8192, 4096]; GLM-5.1
    // hidden=6144 → [4096, 2048]; Kimi-K2.6 hidden=7168 → [4096, 2048,
    // 1024]). The shmem only needs to hold ONE block at a time —
    // butterflies are independent per block, and the output is written
    // to global memory before the next block is loaded.
    //
    // Earlier versions of this kernel loaded the entire `total_d` slab
    // into shmem up-front (the original Python prototype's design when
    // total_d ≤ 8192). On Mistral 3.5 (total_d=12288 > 8192) that
    // overran the buffer by 4096 entries, silently corrupting half the
    // rotated activations. Diagnosed via VMLX_MISTRAL3_PROJ_PROBE=1:
    // layer-0 V projection L2 was 4.3× the mxfp4 baseline; after this
    // rewrite it sits within 1.5× (residual 2-bit quant noise).
    //
    // Per-block isolation also matches the Python reference's
    // gather_tq_kernel.py (templated `threadgroup float shmem[in_features]`
    // approach) — they similarly never need >8192 floats since they
    // fuse Hadamard+gather and shmem only holds the current block's
    // post-rotation values.
    threadgroup float shmem[8192];

    uint cum_offset = 0;
    for (uint b = 0; b < n_blocks; b++) {
        uint d_b = meta[2u + b * 2u];
        uint log_b = meta[3u + b * 2u];

        // Load this block's slice of (x*signs) into shmem[0..d_b].
        for (uint i = tid; i < d_b; i += threads_per_tg) {
            shmem[i] = static_cast<float>(x[batch_idx * total_d + cum_offset + i])
                       * signs[cum_offset + i];
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);

        uint ept = (d_b + threads_per_tg - 1u) / threads_per_tg;
        if (ept == 0u) ept = 1u;

        for (uint stage = 0; stage < log_b; stage++) {
            uint h = 1u << stage;
            uint two_h = 2u * h;

            // Stack buffer per thread for butterfly-stage values. The
            // launcher uses tgSize=min(1024, max(32, maxBlock)), so the
            // maximum in-shmem 8192 block needs at most 8 entries/thread.
            // Keeping this at 8 avoids register pressure on MiniMax-sized
            // JANGTQ decode while preserving the Mistral 3.5 8192-block fix.
            float newv[8];
            for (uint k = 0; k < 8; k++) newv[k] = 0.0f;
            for (uint k = 0; k < ept; k++) {
                uint i_local = tid * ept + k;
                if (i_local < d_b) {
                    uint block_start = (i_local / two_h) * two_h;
                    uint pos = i_local - block_start;
                    float a = shmem[block_start + pos];
                    if (pos < h) {
                        newv[k] = a + shmem[block_start + pos + h];
                    } else {
                        newv[k] = shmem[block_start + pos - h] - a;
                    }
                }
            }
            threadgroup_barrier(mem_flags::mem_threadgroup);
            for (uint k = 0; k < ept; k++) {
                uint i_local = tid * ept + k;
                if (i_local < d_b) {
                    shmem[i_local] = newv[k];
                }
            }
            threadgroup_barrier(mem_flags::mem_threadgroup);
        }

        float norm = 1.0f / sqrt(static_cast<float>(d_b));
        for (uint i = tid; i < d_b; i += threads_per_tg) {
            out[batch_idx * total_d + cum_offset + i] = shmem[i] * norm;
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        cum_offset += d_b;
    }
"""

private let jangtqHadamardShuffleLE1024Source = """
    uint batch_idx = thread_position_in_grid.y;
    uint tid = thread_position_in_threadgroup.x;

    uint total_d = meta[0];
    uint n_blocks = meta[1];

    threadgroup float shmem[1024];

    uint offset = 0u;
    for (uint b = 0u; b < n_blocks; b++) {
        uint d_b = meta[2u + b * 2u];
        uint log_b = meta[3u + b * 2u];

        float v = 0.0f;
        if (tid < d_b) {
            v = static_cast<float>(x[batch_idx * total_d + offset + tid])
                * signs[offset + tid];
        }

        uint lane = tid & 31u;
        uint simd_stages = log_b < 5u ? log_b : 5u;
        for (uint stage = 0u; stage < simd_stages; stage++) {
            uint h = 1u << stage;
            float other = simd_shuffle_xor(v, h);
            if ((lane & h) == 0u) { v = v + other; }
            else { v = other - v; }
        }

        for (uint stage = simd_stages; stage < log_b; stage++) {
            uint h = 1u << stage;
            if (tid < d_b) { shmem[tid] = v; }
            threadgroup_barrier(mem_flags::mem_threadgroup);
            if (tid < d_b) {
                float other = shmem[tid ^ h];
                if ((tid & h) == 0u) { v = v + other; }
                else { v = other - v; }
            }
            threadgroup_barrier(mem_flags::mem_threadgroup);
        }

        float norm = 1.0f / sqrt(static_cast<float>(d_b));
        if (tid < d_b) {
            out[batch_idx * total_d + offset + tid] = v * norm;
        }

        offset += d_b;
        threadgroup_barrier(mem_flags::mem_threadgroup);
    }
"""

private let jangtqFusedSwiGLUSource = """
    uint global_x = thread_position_in_grid.x;
    uint dispatch_idx = thread_position_in_grid.y;

    uint out_group = global_x / 32u;
    uint lane = global_x % 32u;
    uint out_idx_0 = out_group * 10u;

    uint K = meta[0];
    uint in_features = meta[1];
    uint out_features = meta[2];
    uint packed_cols = meta[3];
    uint bits = meta[4];
    // 2026-05-04 (DSV4 SWA/CSA/HSA correctness pass):
    // `meta[5]` carries the SwiGLU clamp magnitude × 1000 as uint, so
    //   swiglu_limit = float(meta[5]) / 1000.0
    // A value of 0 disables the clamp (ordinary SwiGLU). DeepSeek-V4
    // sets this to 10000 → limit = 10.0, matching the codex_dsv4_fixkit
    // reference. Other models pass 0 → no clamp → byte-identical to the
    // pre-2026-05-04 kernel output.
    uint swiglu_limit_q1000 = meta[5];
    float swiglu_limit = static_cast<float>(swiglu_limit_q1000) * 0.001f;

    if (out_idx_0 >= out_features) return;

    uint token_idx = dispatch_idx / K;
    uint k_idx = dispatch_idx % K;
    uint expert = rhs_indices[token_idx * K + k_idx];

    uint vals_per_u32 = 32u / bits;
    uint mask = (1u << bits) - 1u;

    float acc_g[10];
    float acc_u[10];
    #pragma unroll
    for (uint o = 0; o < 10; o++) { acc_g[o] = 0.0f; acc_u[o] = 0.0f; }

    uint expert_base = expert * out_features * packed_cols;
    uint x_off = token_idx * in_features;

    uint n_outs = 10u;
    if (out_idx_0 + 10u > out_features) n_outs = out_features - out_idx_0;

    for (uint pack_idx = lane; pack_idx < packed_cols; pack_idx += 32u) {
        uint i_base = pack_idx * vals_per_u32;

        uint pvg[10], pvu[10];
        #pragma unroll
        for (uint o = 0; o < 10; o++) {
            if (o < n_outs) {
                uint row_off = expert_base + (out_idx_0 + o) * packed_cols + pack_idx;
                pvg[o] = packed_gate[row_off];
                pvu[o] = packed_up[row_off];
            } else {
                pvg[o] = 0u;
                pvu[o] = 0u;
            }
        }

        // 2026-04-26: loop bound MUST be `vals_per_u32` (= 32 / bits)
        // not the hardcoded 16. Correct for bits=2 (vals_per_u32=16)
        // by coincidence but for bits=4 (vals_per_u32=8) the old
        // hardcoded 16 walked PAST the end of each packed uint32 by
        // 8 iterations: shifts 32-60 are out-of-range for uint32
        // right-shift (Metal undefined behaviour), AND `i = i_base + k`
        // for k=8..15 reads input values that belong to the NEXT
        // pack_idx — corrupting both accumulators. Reproduces as
        // garbage multilingual gibberish on Holo3-35B-A3B-JANGTQ4 and
        // Qwen3.6-35B-A3B-JANGTQ4 with suspiciously fast decode rates
        // (compute is short-circuited / corrupted, not skipped).
        // See research/QWEN36-A3B-JANGTQ4-COHERENCE-BUG-2026-04-25.md.
        for (uint k = 0; k < vals_per_u32; k++) {
            uint i = i_base + k;
            if (i >= in_features) break;
            float xv = static_cast<float>(x_rot[x_off + i]);
            uint shift = k * bits;
            #pragma unroll
            for (uint o = 0; o < 10; o++) {
                float w_g = codebook[(pvg[o] >> shift) & mask];
                float w_u = codebook[(pvu[o] >> shift) & mask];
                acc_g[o] += xv * w_g;
                acc_u[o] += xv * w_u;
            }
        }
    }

    #pragma unroll
    for (uint o = 0; o < 10; o++) {
        acc_g[o] = simd_sum(acc_g[o]);
        acc_u[o] = simd_sum(acc_u[o]);
    }

    if (lane == 0) {
        uint base_off = (token_idx * K + k_idx) * out_features;
        for (uint o = 0; o < n_outs; o++) {
            uint oi = out_idx_0 + o;
            float ng = static_cast<float>(norms_gate[expert * out_features + oi]);
            float nu = static_cast<float>(norms_up[expert * out_features + oi]);
            float gv = acc_g[o] * ng;
            float uv = acc_u[o] * nu;
            // 2026-05-04: optional DSV4-style limited SwiGLU clamp.
            //   gate = min(gate, +limit)        (one-sided)
            //   up   = clamp(up,  -limit, +limit) (two-sided)
            //   y    = silu(gate) * up
            // When `swiglu_limit == 0` (every non-DSV4 caller), this
            // collapses to the original ordinary SwiGLU expression
            // exactly. See codex_dsv4_fixkit/scripts/runtime_dsv4_fixed.py
            // and jang_tools/dsv4/mlx_model.py:_dsv4_swiglu.
            if (swiglu_limit > 0.0f) {
                gv = metal::min(gv, swiglu_limit);
                uv = metal::max(metal::min(uv, swiglu_limit), -swiglu_limit);
            }
            out_act[base_off + oi] = (gv / (1.0f + metal::fast::exp(-gv))) * uv;
        }
    }
"""

private let jangtqGatherTQSource = """
    uint global_x = thread_position_in_grid.x;
    uint dispatch_idx = thread_position_in_grid.y;

    uint out_group = global_x / 32u;
    uint lane = global_x % 32u;
    uint out_idx_0 = out_group * 20u;

    uint K = meta[0];
    uint in_features = meta[1];
    uint out_features = meta[2];
    uint packed_cols = meta[3];
    uint bits = meta[4];

    if (out_idx_0 >= out_features) return;

    uint token_idx = dispatch_idx / K;
    uint k_idx = dispatch_idx % K;
    uint expert = rhs_indices[token_idx * K + k_idx];

    uint vals_per_u32 = 32u / bits;
    uint mask = (1u << bits) - 1u;

    float acc[20];
    #pragma unroll
    for (uint o = 0; o < 20; o++) acc[o] = 0.0f;

    uint expert_base = expert * out_features * packed_cols;
    uint x_offset = token_idx * in_features;

    uint n_outs = 20u;
    if (out_idx_0 + 20u > out_features) n_outs = out_features - out_idx_0;

    for (uint pack_idx = lane; pack_idx < packed_cols; pack_idx += 32u) {
        uint i_base = pack_idx * vals_per_u32;
        uint pv[20];
        #pragma unroll
        for (uint o = 0; o < 20; o++) {
            pv[o] = (o < n_outs) ? packed[expert_base + (out_idx_0 + o) * packed_cols + pack_idx] : 0u;
        }
        // Symmetric fix to the gate/up kernel: loop bound MUST be
        // vals_per_u32 (= 32 / bits), not the hardcoded 16. See the
        // comment in jangtq_fused_gate_up_swiglu_matmul above for the
        // full diagnosis.
        for (uint k = 0; k < vals_per_u32; k++) {
            uint i = i_base + k;
            if (i >= in_features) break;
            float xv = static_cast<float>(x_rot[x_offset + i]);
            uint shift = k * bits;
            #pragma unroll
            for (uint o = 0; o < 20; o++) {
                float w = codebook[(pv[o] >> shift) & mask];
                acc[o] += xv * w;
            }
        }
    }

    #pragma unroll
    for (uint o = 0; o < 20; o++) {
        acc[o] = simd_sum(acc[o]);
    }

    if (lane == 0) {
        uint base_off = (token_idx * K + k_idx) * out_features;
        for (uint o = 0; o < n_outs; o++) {
            uint oi = out_idx_0 + o;
            float n_v = static_cast<float>(norms[expert * out_features + oi]);
            out[base_off + oi] = acc[o] * n_v;
        }
    }
"""

private let jangtqGatherTQScoredSource = """
    uint global_x = thread_position_in_grid.x;
    uint token_idx = thread_position_in_grid.y;

    uint out_group = global_x / 32u;
    uint lane = global_x % 32u;
    uint out_idx_0 = out_group * 20u;

    uint K = meta[0];
    uint in_features = meta[1];
    uint out_features = meta[2];
    uint packed_cols = meta[3];
    uint bits = meta[4];

    if (out_idx_0 >= out_features) return;

    uint vals_per_u32 = 32u / bits;
    uint mask = (1u << bits) - 1u;

    float acc[20];
    #pragma unroll
    for (uint o = 0; o < 20; o++) acc[o] = 0.0f;

    uint n_outs = 20u;
    if (out_idx_0 + 20u > out_features) n_outs = out_features - out_idx_0;

    for (uint k_idx = 0u; k_idx < K; k_idx++) {
        uint row_idx = token_idx * K + k_idx;
        uint expert = rhs_indices[row_idx];
        uint packed_base = expert * out_features * packed_cols;
        uint norm_base = expert * out_features;

        float part[20];
        #pragma unroll
        for (uint o = 0; o < 20; o++) part[o] = 0.0f;

        uint x_offset = row_idx * in_features;
        for (uint pack_idx = lane; pack_idx < packed_cols; pack_idx += 32u) {
            uint i_base = pack_idx * vals_per_u32;
            uint pv[20];
            #pragma unroll
            for (uint o = 0; o < 20; o++) {
                pv[o] = (o < n_outs)
                    ? packed[packed_base + (out_idx_0 + o) * packed_cols + pack_idx]
                    : 0u;
            }
            for (uint k = 0; k < vals_per_u32; k++) {
                uint i = i_base + k;
                if (i >= in_features) break;
                float xv = static_cast<float>(x_rot[x_offset + i]);
                uint shift = k * bits;
                #pragma unroll
                for (uint o = 0; o < 20; o++) {
                    float w = codebook[(pv[o] >> shift) & mask];
                    part[o] += xv * w;
                }
            }
        }

        #pragma unroll
        for (uint o = 0; o < 20; o++) {
            part[o] = simd_sum(part[o]);
        }

        if (lane == 0) {
            float score = static_cast<float>(scores[row_idx]);
            for (uint o = 0; o < n_outs; o++) {
                uint oi = out_idx_0 + o;
                float n_v = static_cast<float>(norms[norm_base + oi]);
                acc[o] += part[o] * n_v * score;
            }
        }
    }

    if (lane == 0) {
        uint base_off = token_idx * out_features;
        for (uint o = 0; o < n_outs; o++) {
            out[base_off + out_idx_0 + o] = acc[o];
        }
    }
"""

/// Launchers for the vendor JANGTQ kernels. They mirror `JANGTQKernels` grid and threadgroup
/// choices; MLX custom-kernel grids are total threads (dispatchThreads), not threadgroups.
/// Inputs are trusted to be admitted: expert ids come from the router, as in the reference.
enum NativeJANGTQKernels {
  /// The upstream kernel bodies, for provenance checks.
  static let sources: [String: String] = [
    "hadamard_multiblock": jangtqHadamardMultiblockSource,
    "hadamard_shuffle_le1024": jangtqHadamardShuffleLE1024Source,
    "fused_gate_up_swiglu": jangtqFusedSwiGLUSource,
    "gather_tq_matmul": jangtqGatherTQSource,
    "gather_tq_scored_matmul": jangtqGatherTQScoredSource,
  ]

  /// Content-addressed names: another kernel can never collide with a different body.
  private static func kernel(
    _ name: String, inputs: [String], outputs: [String], source: String
  ) -> MLXFast.MLXFastKernel {
    MLXFast.metalKernel(
      name: "orvlet_jangtq_\(name)_" + NativeJANGHKernelIdentity.digest(source),
      inputNames: inputs, outputNames: outputs, source: source)
  }

  private static let hadamardMultiblock = kernel(
    "hadamard_multiblock", inputs: ["x", "signs", "meta"], outputs: ["out"],
    source: jangtqHadamardMultiblockSource)
  private static let hadamardShuffle = kernel(
    "hadamard_shuffle_le1024", inputs: ["x", "signs", "meta"], outputs: ["out"],
    source: jangtqHadamardShuffleLE1024Source)
  private static let fusedGateUp = kernel(
    "fused_gate_up_swiglu",
    inputs: [
      "x_rot", "packed_gate", "norms_gate", "packed_up", "norms_up", "codebook",
      "rhs_indices", "meta",
    ],
    outputs: ["out_act"], source: jangtqFusedSwiGLUSource)
  private static let gather = kernel(
    "gather_tq_matmul", inputs: ["x_rot", "packed", "norms", "codebook", "rhs_indices", "meta"],
    outputs: ["out"], source: jangtqGatherTQSource)
  private static let gatherScored = kernel(
    "gather_tq_scored_matmul",
    inputs: ["x_rot", "packed", "norms", "codebook", "rhs_indices", "scores", "meta"],
    outputs: ["out"], source: jangtqGatherTQScoredSource)

  /// Power-of-two blocks of a dimension, largest first.
  static func decomposePow2(_ dimension: Int) -> [Int] {
    var blocks: [Int] = []
    var remainder = dimension
    while remainder > 0 {
      let block = 1 << (Int.bitWidth - 1 - remainder.leadingZeroBitCount)
      blocks.append(block)
      remainder -= block
    }
    return blocks
  }

  /// `[total, blocks, d_0, log2 d_0, d_1, log2 d_1, ...]`.
  static func hadamardMeta(dimension: Int) -> MLXArray {
    let blocks = decomposePow2(dimension)
    var meta: [UInt32] = [UInt32(dimension), UInt32(blocks.count)]
    for block in blocks {
      meta.append(UInt32(block))
      meta.append(UInt32(block.trailingZeroBitCount))
    }
    return MLXArray(meta)
  }

  /// The clamp travels as `round(limit * 1000)`; 0 disables it. Layouts refuse limits
  /// whose code does not fit, so clamping never changes an admitted value.
  static func swigluLimitCode(_ limit: Float) -> UInt32 {
    UInt32(clamping: max(0, Int((limit * 1000.0).rounded())))
  }

  /// `[routes, in, out, packedColumns, bits, limitCode]`.
  static func gateUpMeta(
    routes: Int, inFeatures: Int, outFeatures: Int, bits: Int, swigluLimit: Float
  ) -> MLXArray {
    MLXArray([
      UInt32(routes), UInt32(inFeatures), UInt32(outFeatures),
      UInt32(NativeJANGTQFormat.packedColumns(inFeatures: inFeatures, bits: bits)),
      UInt32(bits), swigluLimitCode(swigluLimit),
    ])
  }

  /// `[routes, in, out, packedColumns, bits]`; per-row dispatch passes 1 route.
  static func downMeta(routes: Int, inFeatures: Int, outFeatures: Int, bits: Int) -> MLXArray {
    MLXArray([
      UInt32(routes), UInt32(inFeatures), UInt32(outFeatures),
      UInt32(NativeJANGTQFormat.packedColumns(inFeatures: inFeatures, bits: bits)), UInt32(bits),
    ])
  }

  /// Signed Hadamard rotation of every `dimension`-wide row: per power-of-two block,
  /// `H(x * signs) / sqrt(block)`. Float32 out, same shape as `x`.
  static func hadamardRotate(
    _ x: MLXArray, signs: MLXArray, dimension: Int, meta: MLXArray? = nil
  ) -> MLXArray {
    let rows = x.size / dimension
    let flat = x.reshaped(rows, dimension).asType(.float32)
    let blocks = decomposePow2(dimension)
    let largest = blocks.max() ?? dimension
    let rotated: MLXArray
    if largest <= 1024 {
      // Up to five butterfly stages stay inside one SIMD group.
      let threads = max(32, largest)
      rotated = hadamardShuffle(
        [flat, signs, meta ?? hadamardMeta(dimension: dimension)],
        grid: (threads, rows, 1), threadGroup: (threads, 1, 1),
        outputShapes: [[rows, dimension]], outputDTypes: [.float32])[0]
    } else if largest <= 8192 {
      let threads = min(1024, max(32, largest))
      rotated = hadamardMultiblock(
        [flat, signs, meta ?? hadamardMeta(dimension: dimension)],
        grid: (threads, rows, 1), threadGroup: (threads, 1, 1),
        outputShapes: [[rows, dimension]], outputDTypes: [.float32])[0]
    } else {
      // Threadgroup memory holds at most 8192 floats: larger blocks split in Swift.
      var parts: [MLXArray] = []
      var offset = 0
      for block in blocks {
        parts.append(
          hadamardBlockRecursive(
            flat[0..., offset ..< (offset + block)], signs: signs[offset ..< (offset + block)],
            block: block))
        offset += block
      }
      rotated = concatenated(parts, axis: -1)
    }
    return rotated.reshaped(x.shape)
  }

  /// `H_2n(u, v) = [H_n((u + v) / sqrt 2), H_n((u - v) / sqrt 2)]`; the signs apply once.
  private static func hadamardBlockRecursive(
    _ x: MLXArray, signs: MLXArray, block: Int
  ) -> MLXArray {
    if block <= 8192 {
      let threads = min(1024, max(32, block))
      return hadamardMultiblock(
        [x, signs, hadamardMeta(dimension: block)],
        grid: (threads, x.dim(0), 1), threadGroup: (threads, 1, 1),
        outputShapes: [x.shape], outputDTypes: [.float32])[0]
    }
    let signed = x * signs
    let half = block / 2
    let u = signed[0..., 0 ..< half]
    let v = signed[0..., half ..< block]
    let invSqrt2 = MLXArray(Float(1.0 / sqrt(2.0)))
    let ones = MLXArray.ones([half], dtype: .float32)
    return concatenated(
      [
        hadamardBlockRecursive((u + v) * invSqrt2, signs: ones, block: half),
        hadamardBlockRecursive((u - v) * invSqrt2, signs: ones, block: half),
      ], axis: -1)
  }

  /// Rotated tokens `[tokens, in]` through each routed expert's gate and up banks, with the
  /// limited SwiGLU fused in: `[tokens * routes, out]` float32 in route order.
  static func fusedGateUpSwiGLU(
    xRot: MLXArray, packedGate: MLXArray, normsGate: MLXArray, packedUp: MLXArray,
    normsUp: MLXArray, codebook: MLXArray, indices: MLXArray, tokens: Int, routes: Int,
    outFeatures: Int, meta: MLXArray
  ) -> MLXArray {
    let dispatches = tokens * routes
    let gridX = ((outFeatures + 9) / 10) * 32
    return fusedGateUp(
      [xRot, packedGate, normsGate, packedUp, normsUp, codebook, indices, meta],
      grid: (gridX, dispatches, 1), threadGroup: (min(gridX, 256), 1, 1),
      outputShapes: [[dispatches, outFeatures]], outputDTypes: [.float32])[0]
  }

  /// One rotated row per (token, route) through its expert's bank: `[rows, out]` float32.
  static func gatherTQ(
    xRot: MLXArray, packed: MLXArray, norms: MLXArray, codebook: MLXArray, indices: MLXArray,
    rows: Int, outFeatures: Int, meta: MLXArray
  ) -> MLXArray {
    let gridX = ((outFeatures + 19) / 20) * 32
    return gather(
      [xRot, packed, norms, codebook, indices, meta],
      grid: (gridX, rows, 1), threadGroup: (min(gridX, 256), 1, 1),
      outputShapes: [[rows, outFeatures]], outputDTypes: [.float32])[0]
  }

  /// Like `gatherTQ`, with the router scores applied and the routes summed in float32:
  /// `[tokens, out]`.
  static func gatherTQScored(
    xRot: MLXArray, packed: MLXArray, norms: MLXArray, codebook: MLXArray, indices: MLXArray,
    scores: MLXArray, tokens: Int, outFeatures: Int, meta: MLXArray
  ) -> MLXArray {
    let gridX = ((outFeatures + 19) / 20) * 32
    return gatherScored(
      [xRot, packed, norms, codebook, indices, scores, meta],
      grid: (gridX, tokens, 1), threadGroup: (min(gridX, 256), 1, 1),
      outputShapes: [[tokens, outFeatures]], outputDTypes: [.float32])[0]
  }
}

// MARK: - Expert modules

/// One routed projection bank (the reference `TurboQuantSwitchLinear` storage): codebook
/// indices `[experts, out, packedColumns]` UInt32 and per-row norms `[experts, out]`. The
/// zero placeholders are lazy and exist so strict loading checks exact shapes; loading
/// replaces them before any evaluation.
final class NativeJANGTQProjection: Module {
  @ParameterInfo(key: "tq_packed") var packed: MLXArray
  @ParameterInfo(key: "tq_norms") var norms: MLXArray
  let inFeatures: Int
  let outFeatures: Int
  let experts: Int
  let bits: Int

  init(experts: Int, inFeatures: Int, outFeatures: Int, bits: Int) {
    precondition(
      NativeJANGTQFormat.supportedBits.contains(bits), "JANGTQ widths are admitted by the layout")
    self.inFeatures = inFeatures
    self.outFeatures = outFeatures
    self.experts = experts
    self.bits = bits
    let columns = NativeJANGTQFormat.packedColumns(inFeatures: inFeatures, bits: bits)
    _packed.wrappedValue = MLXArray.zeros([experts, outFeatures, columns], dtype: .uint32)
    _norms.wrappedValue = MLXArray.zeros([experts, outFeatures], dtype: .float16)
    super.init()
  }

  /// Strict loads refuse other representations, dtypes and shapes as `invalid_model`.
  /// Unverified updates (runtime dtype remaps) pass through unchanged.
  @discardableResult
  override func update(
    parameters: ModuleParameters, verify: VerifyUpdate, path: [String] = [],
    modulePath: [String] = []
  ) throws -> Self {
    if !verify.isEmpty { try admit(parameters, path: path) }
    return try super.update(
      parameters: parameters, verify: verify, path: path, modulePath: modulePath)
  }

  override func updateMissing(
    parameter: String, verify: VerifyUpdate, path: [String], modulePath: [String]
  ) throws {
    throw NativeJANGTQFormat.invalid(
      "JANGTQ bank \(path.joined(separator: ".")) is missing from the checkpoint.")
  }

  private func admit(_ parameters: ModuleParameters, path: [String]) throws {
    let module = path.joined(separator: ".")
    let banks: Set<String> = ["tq_packed", "tq_norms"]
    if let foreign = parameters.keys.sorted().first(where: { !banks.contains($0) }) {
      throw NativeJANGTQFormat.invalid(
        "\(module).\(foreign) conflicts with its JANGTQ bank; a projection has one representation.")
    }
    if let item = parameters["tq_packed"] {
      guard case .value(let value) = item, value.dtype == .uint32, value.shape == packed.shape
      else {
        throw NativeJANGTQFormat.invalid(
          "\(module).tq_packed must be uint32 \(packed.shape) for \(bits)-bit codes; "
            + "found \(Self.describe(item)).")
      }
    }
    if let item = parameters["tq_norms"] {
      guard case .value(let value) = item,
        [DType.float16, .bfloat16, .float32].contains(value.dtype), value.shape == norms.shape
      else {
        throw NativeJANGTQFormat.invalid(
          "\(module).tq_norms must be floating \(norms.shape); found \(Self.describe(item)).")
      }
    }
  }

  private static func describe(_ item: NestedItem<String, MLXArray>) -> String {
    if case .value(let value) = item { return "\(value.dtype) \(value.shape)" }
    return "a nested structure"
  }
}

/// Routed experts for `switch_mlp` in a legacy JANGTQ pack: the reference
/// `TurboQuantSwitchGLU` data flow (rotate, fused gate/up limited SwiGLU, rotate, gathered
/// down projection) on the vendor kernels. The same kernels serve decode and prefill.
final class NativeJANGTQSwitchGLU: Module {
  @ModuleInfo(key: "gate_proj") var gateProj: NativeJANGTQProjection
  @ModuleInfo(key: "up_proj") var upProj: NativeJANGTQProjection
  @ModuleInfo(key: "down_proj") var downProj: NativeJANGTQProjection
  /// Model width (gate/up input, down output).
  let inputDims: Int
  /// Expert intermediate width (gate/up output, down input).
  let hiddenDims: Int
  let numExperts: Int
  /// Shared by gate and up: the fused kernel decodes both with one codebook.
  let bits: Int
  let downBits: Int
  let seed: Int
  let swigluLimit: Float
  private let tables: NativeJANGTQRuntimeTables
  private let plan: DispatchPlan

  /// Kernel metadata for the configured route count, built once.
  private struct DispatchPlan {
    let routes: Int
    let inputRotation: MLXArray
    let hiddenRotation: MLXArray
    let gateUp: MLXArray
    let down: MLXArray
    let scoredDown: MLXArray
  }

  init(
    inputDims: Int, hiddenDims: Int, numExperts: Int, routes: Int, bits: Int,
    downBits: Int? = nil, seed: Int = NativeJANGTQFormat.defaultSeed, swigluLimit: Float,
    tables: NativeJANGTQRuntimeTables
  ) {
    let downBits = downBits ?? bits
    self.inputDims = inputDims
    self.hiddenDims = hiddenDims
    self.numExperts = numExperts
    self.bits = bits
    self.downBits = downBits
    self.seed = seed
    self.swigluLimit = swigluLimit
    self.tables = tables
    _gateProj.wrappedValue = NativeJANGTQProjection(
      experts: numExperts, inFeatures: inputDims, outFeatures: hiddenDims, bits: bits)
    _upProj.wrappedValue = NativeJANGTQProjection(
      experts: numExperts, inFeatures: inputDims, outFeatures: hiddenDims, bits: bits)
    _downProj.wrappedValue = NativeJANGTQProjection(
      experts: numExperts, inFeatures: hiddenDims, outFeatures: inputDims, bits: downBits)
    plan = Self.makePlan(
      routes: routes, inputDims: inputDims, hiddenDims: hiddenDims, bits: bits,
      downBits: downBits, swigluLimit: swigluLimit)
    super.init()
  }

  convenience init(layout: NativeJANGTQLayout, layer: Int, tables: NativeJANGTQRuntimeTables) {
    self.init(
      inputDims: layout.hiddenSize, hiddenDims: layout.intermediateSize,
      numExperts: layout.experts, routes: layout.routes, bits: layout.bitsByLayer[layer],
      seed: layout.seed, swigluLimit: layout.swigluLimit, tables: tables)
  }

  private static func makePlan(
    routes: Int, inputDims: Int, hiddenDims: Int, bits: Int, downBits: Int, swigluLimit: Float
  ) -> DispatchPlan {
    DispatchPlan(
      routes: routes,
      inputRotation: NativeJANGTQKernels.hadamardMeta(dimension: inputDims),
      hiddenRotation: NativeJANGTQKernels.hadamardMeta(dimension: hiddenDims),
      gateUp: NativeJANGTQKernels.gateUpMeta(
        routes: routes, inFeatures: inputDims, outFeatures: hiddenDims, bits: bits,
        swigluLimit: swigluLimit),
      down: NativeJANGTQKernels.downMeta(
        routes: 1, inFeatures: hiddenDims, outFeatures: inputDims, bits: downBits),
      scoredDown: NativeJANGTQKernels.downMeta(
        routes: routes, inFeatures: hiddenDims, outFeatures: inputDims, bits: downBits))
  }

  private func plan(routes: Int) -> DispatchPlan {
    guard routes != plan.routes else { return plan }
    return Self.makePlan(
      routes: routes, inputDims: inputDims, hiddenDims: hiddenDims, bits: bits,
      downBits: downBits, swigluLimit: swigluLimit)
  }

  private func resolvedTables() -> NativeJANGTQRuntimeTables.Resolved? {
    guard
      let resolved = tables.resolve(
        inputDims: inputDims, hiddenDims: hiddenDims, gateUpBits: bits, downBits: downBits,
        seed: seed)
    else {
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "JANGTQ experts ran before \(NativeJANGTQFormat.sidecarFileName) was admitted.")
      return nil
    }
    return resolved
  }

  /// SwitchGLU-shaped output: `(..., routes, inputDims)` per route, in `x.dtype`.
  func callAsFunction(_ x: MLXArray, _ indices: MLXArray) -> MLXArray {
    routed(x, indices: indices, scores: nil).asType(x.dtype)
  }

  /// Router-weighted experts summed over the routes in float32 by the vendor scored down
  /// kernel: `(..., inputDims)` float32.
  func reduced(_ x: MLXArray, indices: MLXArray, scores: MLXArray) -> MLXArray {
    guard scores.shape == indices.shape else {
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "JANGTQ router scores shape \(scores.shape) did not match indices shape \(indices.shape).")
      return MLXArray.zeros(Array(x.shape.dropLast()) + [inputDims], dtype: .float32)
    }
    return routed(x, indices: indices, scores: scores)
  }

  private func routed(_ x: MLXArray, indices: MLXArray, scores: MLXArray?) -> MLXArray {
    let lead = x.ndim >= 1 ? Array(x.shape.dropLast()) : []
    let outputShape = scores == nil ? indices.shape + [inputDims] : lead + [inputDims]
    guard
      x.ndim >= 2, x.dim(-1) == inputDims, indices.ndim == x.ndim,
      Array(indices.shape.dropLast()) == lead, indices.dim(-1) > 0
    else {
      NativeForwardFailureLatch.recordCurrent(
        code: "provider_failure",
        message: "JANGTQ routed input shape \(x.shape) / indices \(indices.shape) did not match admitted geometry (\(inputDims)).")
      return MLXArray.zeros(outputShape, dtype: .float32)
    }
    let routes = indices.dim(-1)
    let tokens = x.size / inputDims
    guard tokens > 0, let resolved = resolvedTables() else {
      return MLXArray.zeros(outputShape, dtype: .float32)
    }
    let plan = plan(routes: routes)
    let xFlat = x.reshaped(tokens, inputDims)
    let ids = indices.reshaped(-1).asType(.uint32)
    let weights = scores?.reshaped(-1).asType(.float32)
    // Keep every kernel offset within 32 bits; one chunk in practice.
    let chunk = max(1, NativeJANGTQFormat.indexLimit / (routes * max(inputDims, hiddenDims)))
    var parts: [MLXArray] = []
    var start = 0
    while start < tokens {
      let end = min(start + chunk, tokens)
      let whole = start == 0 && end == tokens
      let count = end - start
      let routeRange = (start * routes) ..< (end * routes)
      let chunkIds = whole ? ids : ids[routeRange]
      let xRot = NativeJANGTQKernels.hadamardRotate(
        whole ? xFlat : xFlat[start ..< end], signs: resolved.inputSigns, dimension: inputDims,
        meta: plan.inputRotation)
      let activated = NativeJANGTQKernels.fusedGateUpSwiGLU(
        xRot: xRot, packedGate: gateProj.packed, normsGate: gateProj.norms,
        packedUp: upProj.packed, normsUp: upProj.norms, codebook: resolved.gateUpCodebook,
        indices: chunkIds, tokens: count, routes: routes, outFeatures: hiddenDims,
        meta: plan.gateUp)
      let hidden = NativeJANGTQKernels.hadamardRotate(
        activated, signs: resolved.hiddenSigns, dimension: hiddenDims, meta: plan.hiddenRotation)
      if let weights {
        parts.append(
          NativeJANGTQKernels.gatherTQScored(
            xRot: hidden, packed: downProj.packed, norms: downProj.norms,
            codebook: resolved.downCodebook, indices: chunkIds,
            scores: whole ? weights : weights[routeRange], tokens: count,
            outFeatures: inputDims, meta: plan.scoredDown))
      } else {
        parts.append(
          NativeJANGTQKernels.gatherTQ(
            xRot: hidden, packed: downProj.packed, norms: downProj.norms,
            codebook: resolved.downCodebook, indices: chunkIds, rows: count * routes,
            outFeatures: inputDims, meta: plan.down))
      }
      start = end
    }
    let output = parts.count == 1 ? parts[0] : concatenated(parts, axis: 0)
    return output.reshaped(outputShape)
  }
}
