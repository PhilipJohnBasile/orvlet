// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Darwin
import Foundation

/// How a GGUF's weights are read at load (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md).
enum NativeMmapMode: String, Codable, CaseIterable, Sendable {
  case auto, on, off
  var nativeValue: Int32 { switch self { case .auto: -1; case .on: 1; case .off: 0 } }
}

/// GGUF performance controls: Metal layers, worker threads, memory mapping and locking
/// (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md). nil fields keep the defaults.
struct NativeGGUFPerformance: Equatable, Sendable {
  /// Step, Laguna and gpt-oss default Metal buffers directly share their resident mmap weight lease.
  /// Alternate placement/loading modes keep the existing conservative load-copy estimate.
  func sharesStepLoadMapping(architecture: String?, hostWeightBytes: UInt64, clustered: Bool) -> Bool {
    (architecture == "step35" || architecture == "laguna" || architecture == "gpt-oss")
      && mmap != .off && mlock != true && gpuLayers == nil
      && cpuLayers == nil && moeCacheBytes == nil && hostWeightBytes == 0 && !clustered
  }

  var gpuLayers: Int? = nil
  var cpuThreads: Int? = nil
  var mmap: NativeMmapMode? = nil
  var mlock: Bool? = nil
  /// Decoder layers whose weights use CPU buffers, from the model's topology sidecar
  /// (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md); nil keeps every layer on Metal.
  var cpuLayers: [UInt32]? = nil
  /// A cluster load (specs/orvlet-engine-distributed-inference-v153-row1197.md, row 502): the paired
  /// workers, the leader's loopback tunnel entrances in that order and the layer shares (this Mac
  /// first). Set by the GGUF load once every worker answered; nil loads on this Mac alone.
  var cluster: NativeClusterProfile? = nil
  var clusterEndpoints: [String]? = nil
  var tensorSplit: [Float]? = nil
  /// Device-cache bytes for routed experts that stay in the mapped file (row 1974): the load then
  /// gives every routed-expert tensor a host buffer and lets llama.cpp copy a missing expert from
  /// SSD. Nil keeps today's placement.
  var moeCacheBytes: UInt64? = nil
  /// Layer-major prefill groups (row 2289): run the whole prefill chunk as one llama.cpp micro-batch
  /// so each layer is computed over all of the group's tokens in one dispatch. Nil keeps the default,
  /// which a streamed load turns on (it is what makes an expert read once per group); the environment
  /// variable `ORVLET_ENGINE_PREFILL_GROUP=1` turns it on for a resident load so both can be compared,
  /// and `0` forces the 128-token slices back on a streamed load for the row's byte measurement.
  var groupedPrefill: Bool? = nil
  /// llama-server's documented `-b` (32...8192): the served context sets n_batch to this and
  /// prefills in chunks of it. Nil keeps the engine default.
  var batchTokens: Int? = nil
  /// llama-server's `-ub` micro-batch (32...4096, <= batchTokens): physical decode chunk per graph
  /// dispatch. Nil keeps the engine default (128, or grouped prefill).
  var microBatchTokens: Int? = nil
  /// KV-cache quantization bits for llama.cpp contexts (nil/16 -> 0/F16, 8 -> Q8_0, 4 -> Q4_0).
  var kvBits: Int? = nil
  /// Explicit asymmetric K/V quantization bits for GGUF (nil falls back to `kvBits`).
  var kvKeyBits: Int? = nil
  var kvValueBits: Int? = nil

  static let gpuLayerRange = 0...1024
  static let batchSizeRange = 32...8192
  static let microBatchSizeRange = 32...4096

  /// Whether every setting is the default.
  var isDefault: Bool {
    gpuLayers == nil && isDefaultExceptGPULayers
      && kvBits == nil && kvKeyBits == nil && kvValueBits == nil
      && Self.groupedPrefillExperiment == nil
  }
  /// An MLX load accepts `gpuLayers` and KV precision settings (specs/orvlet-engine-safetensors-loading-v153-row-1194.md);
  /// GGUF-only settings such as `cpuLayers`, `batchTokens`, and `microBatchTokens` still make an MLX load refuse, while
  /// `ORVLET_ENGINE_PREFILL_GROUP` configures both GGUF and MLX layer-major prefill groups (row 2289).
  var isDefaultExceptGPULayers: Bool {
    cpuThreads == nil && (mmap ?? .auto) == .auto && mlock != true && cpuLayers == nil && cluster == nil
      && moeCacheBytes == nil && groupedPrefill == nil && batchTokens == nil && microBatchTokens == nil
  }

  /// This Mac's physical cores, the most worker threads a load may ask for.
  static var physicalCores: Int {
    var cores: Int32 = 0
    var size = MemoryLayout<Int32>.size
    if sysctlbyname("hw.physicalcpu", &cores, &size, nil, 0) == 0, cores > 0 { return Int(cores) }
    return max(1, ProcessInfo.processInfo.activeProcessorCount)
  }

  /// Why these settings are invalid, or nil.
  static func problem(gpuLayers: Int?, cpuThreads: Int?, cores: Int = physicalCores) -> String? {
    if let gpuLayers, !gpuLayerRange.contains(gpuLayers) {
      return "gpuLayers must be from \(gpuLayerRange.lowerBound) to \(gpuLayerRange.upperBound)."
    }
    if let cpuThreads, !(1...cores).contains(cpuThreads) {
      return "cpuThreads must be from 1 to \(cores) (this Mac's physical cores)."
    }
    return nil
  }

  /// Validates GGUF `-b` (`ggufBatchSize`, 32...8192) and `-ub` (`ggufMicroBatchSize`, 32...4096, <= batchSize).
  static func batchProblem(batchSize: Int?, microBatchSize: Int?) -> String? {
    if let batchSize, !batchSizeRange.contains(batchSize) {
      return "ggufBatchSize must be from \(batchSizeRange.lowerBound) to \(batchSizeRange.upperBound)."
    }
    if let microBatchSize, !microBatchSizeRange.contains(microBatchSize) {
      return "ggufMicroBatchSize must be from \(microBatchSizeRange.lowerBound) to \(microBatchSizeRange.upperBound)."
    }
    if let batchSize, let microBatchSize, microBatchSize > batchSize {
      return "ggufMicroBatchSize (\(microBatchSize)) must not exceed ggufBatchSize (\(batchSize))."
    }
    return nil
  }

  /// The device cache a user may ask for (row 2484): at least 64 MiB, at most 1 TiB.
  static let moeCacheRange: ClosedRange<UInt64> = (64 << 20)...(1 << 40)

  static func moeCacheProblem(_ bytes: UInt64?) -> String? {
    guard let bytes else { return nil }
    return moeCacheRange.contains(bytes) ? nil : "moeCacheBytes must be from 67108864 (64 MiB) to 1099511627776 (1 TiB)."
  }

  /// The measured-vs-default switch for row 2289 (the same style as the expert read-ahead switch).
  /// Nil leaves the load's default (a streamed load groups); `0` is the measurement override that
  /// keeps a streamed load's 128-token slices so the same prompt can be read both ways.
  static var groupedPrefillExperiment: Bool? {
    guard let raw = ProcessInfo.processInfo.environment["ORVLET_ENGINE_PREFILL_GROUP"]?
      .trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty
    else { return nil }
    if raw == "0" { return false }
    if let count = Int(raw), count >= 1 { return true }
    return nil
  }

  var nativeOptions: lab_gguf_load_options {
    let grouped: Int32
    switch groupedPrefill ?? Self.groupedPrefillExperiment {
    case true: grouped = 1
    case false: grouped = -1
    case nil: grouped = 0
    }
    // Row 2843: an unnamed worker count is this chip's performance-core count from `ChipTuning`, not
    // llama.cpp's own guess. A load that names a count keeps it.
    let threads = cpuThreads ?? ChipTuning.defaultCPUThreads() ?? 0
    func ggufKVType(_ bits: Int?) -> Int32 {
      switch bits {
      case 8: 8
      case 4: 4
      default: 0
      }
    }
    let kvTypeK = ggufKVType(kvKeyBits ?? kvBits)
    let kvTypeV = ggufKVType(kvValueBits ?? kvBits)
    return lab_gguf_load_options(gpu_layers: Int32(gpuLayers ?? -1), cpu_threads: Int32(threads),
      mmap: (mmap ?? .auto).nativeValue, mlock: mlock == true, cpu_layers: nil, cpu_layer_count: 0,
      rpc_endpoints: nil, rpc_endpoint_count: 0, tensor_split: nil,
      moe_cache_bytes: Int(moeCacheBytes ?? 0), expert_pattern: nil, grouped_prefill: grouped,
      batch_tokens: Int32(batchTokens ?? 0), micro_batch_tokens: Int32(microBatchTokens ?? 0),
      kv_type_k: kvTypeK, kv_type_v: kvTypeV)
  }

  /// The weights' Metal-side and host-side bytes when `gpuLayers` of `blockCount` repeating layers
  /// are on Metal. An estimate by layer count; without a layer count everything is Metal-side.
  static func split(weightsBytes: UInt64, blockCount: Int, gpuLayers: Int?) -> (gpu: UInt64, host: UInt64) {
    guard let gpuLayers, blockCount > 0, gpuLayers < blockCount else { return (weightsBytes, 0) }
    let (high, low) = weightsBytes.multipliedFullWidth(by: UInt64(max(0, gpuLayers)))
    let gpu = UInt64(blockCount).dividingFullWidth((high, low)).quotient
    return (gpu, weightsBytes - gpu)
  }
}

extension NativeLoadProfile {
  /// The GGUF performance controls, with explicit defaults (`auto`, `false`) folded into nil so equal
  /// settings compare equal.
  var ggufPerformance: NativeGGUFPerformance {
    NativeGGUFPerformance(gpuLayers: gpuLayers, cpuThreads: cpuThreads, mmap: mmap == .auto ? nil : mmap,
      mlock: mlock == true ? true : nil, moeCacheBytes: moeCacheBytes,
      batchTokens: ggufBatchSize, microBatchTokens: ggufMicroBatchSize,
      kvBits: kvPrecision.bits, kvKeyBits: kvKeyBits, kvValueBits: kvValueBits)
  }
}

/// Adaptive draft length (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md, section 2).
struct NativeDraftCutoff: Codable, Equatable, Sendable {
  /// A proposed token whose draft probability is below this ends the round's draft.
  let minContinueProbability: Double
  /// Tokens always proposed before the cut-off applies.
  let minTokens: Int

  static let probabilityRange = 0.01...0.99
  static let minTokenRange = 0...8
  static let defaultMinTokens = 1

  /// Whether the draft continues after `proposed` tokens, given the next token's probability.
  func continues(proposed: Int, probability: Double) -> Bool {
    proposed < minTokens || probability >= minContinueProbability
  }

  /// Why these settings are invalid, or nil.
  static func problem(probability: Double?, minTokens: Int?, draftTokens: Int?, hasDraft: Bool) -> String? {
    guard probability != nil || minTokens != nil else { return nil }
    guard hasDraft else { return "draftMinContinueProbability and draftMinTokens need a draftModel." }
    if let probability, !(probabilityRange.contains(probability)) || !probability.isFinite {
      return "draftMinContinueProbability must be from 0.01 to 0.99."
    }
    if let minTokens {
      guard minTokenRange.contains(minTokens) else { return "draftMinTokens must be from 0 to 8." }
      if let draftTokens, minTokens > draftTokens { return "draftMinTokens must not exceed draftTokens." }
    }
    return nil
  }
}

extension NativeLoadProfile {
  var draftCutoff: NativeDraftCutoff? {
    guard draftModel != nil, let draftMinContinueProbability else { return nil }
    return NativeDraftCutoff(minContinueProbability: draftMinContinueProbability,
      minTokens: draftMinTokens ?? NativeDraftCutoff.defaultMinTokens)
  }
}
