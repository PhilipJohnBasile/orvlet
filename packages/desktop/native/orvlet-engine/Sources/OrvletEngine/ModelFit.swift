// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.

import Foundation

// Memory arithmetic for local models. Foundation only, so the loader, the
// engine and the Model Hub share one definition and it can be checked on any
// machine Swift runs on. Reading the Mac's memory is in ModelMemory.swift.

struct NativeMemoryBudget: Codable, Sendable {
  let physicalBytes: UInt64
  let recommendedGPUBytes: UInt64
  let headroomBytes: UInt64
  let usableBytes: UInt64

  init(physical: UInt64, recommended: UInt64) {
    physicalBytes = physical
    recommendedGPUBytes = recommended
    // Reserve at least 4 GiB, growing to one eighth of larger-memory systems.
    // This is an app admission policy, not a measurement of currently free RAM.
    headroomBytes = min(physical / 2, max(4 << 30, physical / 8))
    let available = physical - headroomBytes
    usableBytes = max(1, min(available, recommended == 0 ? available : recommended))
  }
}

struct NativeMemoryEstimate: Codable, Sendable {
  var weightsBytes: UInt64 = 0
  var cacheBytes: UInt64 = 0
  var scratchBytes: UInt64 = 0
  var overheadBytes: UInt64 = 0
  /// Memory needed in RAM but outside Metal's working set, such as GGUF layers kept on the CPU
  /// (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md). Not part of `total()`.
  var hostBytes: UInt64? = nil
  func total() throws -> UInt64 {
    try [weightsBytes, cacheBytes, scratchBytes, overheadBytes].reduce(0) { total, next in
      let sum = total.addingReportingOverflow(next)
      guard !sum.overflow else {
        throw CoreFailure(code: "invalid_input", message: "Model memory estimate overflows.")
      }
      return sum.partialValue
    }
  }
}

/// The architectures the pinned mlx-swift-lm (604fae7) registers, as its
/// LLMTypeRegistry and VLMTypeRegistry list them. Foundation only, so the Hub
/// can judge a listing without the MLX libraries. MLXEngineTests checks every
/// entry against the registries, so this cannot claim what the loader lacks.
/// Whether a registered model fits is decided by its cache, not by this list.
enum NativeModelFamilies {
  static let language: Set<String> = [
    "acereason", "afm7", "afmoe", "aion_instruct", "apertus", "baichuan_m1", "bailing_hybrid", "bailing_moe",
    "bailing_moe_linear", "bailing_moe_v3", "bitnet", "cohere", "cohere2",
    "cohere2_moe", "dbrx", "deepseek_v2", "deepseek_v3", "Dream", "dream", "ernie4_5", "ernie5_5_moe", "exaone", "exaone4", "falcon_h1", "falcon_mamba", "gemma",
    "gemma2", "gemma3", "gemma3_text", "gemma3n", "gemma4", "gemma4_text", "gemma4_unified",
    "flint", "glm4", "glm4_moe", "glm4_moe_lite", "glm_moe_dsa", "gpt_oss", "granite", "granitemoehybrid",
    "helium", "hrm_text", "hunyuan", "hunyuan_v1_dense", "hunyuan_v1_moe", "hunyuan_v4", "hunyuan_v4_flash",
    "hy4", "hy4_flash", "hy_v4", "hy_v4_flash", "hy_v4_vl",
    "inkling2", "inkling2_loop", "inkling2_loop_text", "inkling_mm_model",
    "internlm2", "internlm3", "iquestloopcoder", "jamba", "k2_horizon", "kimi_k2", "kimi_k25", "kimi_k3", "kimi_k31", "klear",
    "laguna", "lfm2", "lfm2_moe", "lfm3", "lille-130m", "llama", "llama4", "llama4_text", "mamba", "mamba2", "maxwell_moe", "mellum", "mimo", "mimo_v2_flash",
    "minicpm", "minicpm3", "minimax", "minimax_m2", "ministral3", "mistral", "mistral3", "mistral4", "mistral_large3", "mistral_large4", "mistral_large4_text", "mixtral", "nanbeige", "nanochat", "nemotron", "nemotron-nas", "nemotron_h",
    "nemotron_h_omni", "nemotron_labs_diffusion", "nemotron_nas", "olala", "olmo", "olmo2", "olmo3", "olmo_hybrid", "olmoe", "openelm", "phi", "phi3", "phi3small", "phimoe", "phixtral",
    "qwen2", "qwen2_moe", "qwen3", "qwen3_5", "qwen3_5_moe", "qwen3_5_moe_text", "qwen3_5_text",
    "qwen3_moe", "qwen3_next", "raon1_mini", "raon1_nano", "recurrent_gemma", "rwkv7", "seed_oss", "sensenova_loop", "smollm3", "spark2_5", "starcoder2", "talkie", "telechat3", "xing4_0", "youtu_llm",
  ]
  static let vision: Set<String> = [
    "deepseek_vl_v2", "deepseekocr", "fastvlm", "gemma3", "gemma4", "gemma4_unified", "glm4v", "glm4v_moe", "glm_ocr",
    "idefics3", "internvl_chat", "lfm2-vl", "lfm2_vl", "llama4", "llava_qwen2", "ministral3", "mistral3", "mllama", "muse_glimmer", "nemotron_h_omni",
    "paligemma", "pixtral", "qwen2_5_vl", "qwen2_vl", "qwen3_5", "qwen3_5_moe", "qwen3_vl", "qwen3_vl_moe", "smolvlm",
    "qwen4_exp",  // native port, registered by NativeQwen4ExpArchitectureRegistration
  ]
  static func registered(_ modelType: String) -> Bool {
    language.contains(modelType) || vision.contains(modelType)
  }
}

/// How a checkpoint's key/value cache is stored, which decides what each token
/// of context costs.
enum KVCachePrecision: String, Codable, CaseIterable, Sendable {
  /// 16-bit keys and values, as the model computes them.
  case float16 = "fp16"
  /// 8-bit affine quantization with a 16-bit scale and bias per group.
  case int8
  /// 4-bit affine quantization with a 16-bit scale and bias per group.
  case int4

  var bits: Int? {
    switch self {
    case .float16: nil
    case .int8: 8
    case .int4: 4
    }
  }
  var label: String {
    switch self {
    case .float16: "Full precision (16-bit)"
    case .int8: "8-bit"
    case .int4: "4-bit"
    }
  }
}

/// Named MLX cache strategies which are selected when a model loads.
enum NativeKVCacheMode: String, Codable, CaseIterable, Sendable {
  case turboQuantBalanced = "turbo-quant-balanced"
}

/// How value vectors are quantized in an asymmetric KV cache (specs/asymmetric-kv-and-snapmla.md).
enum KVValueQuantMode: String, Codable, CaseIterable, Sendable, Hashable {
  /// Group-wise affine quantization (scale + bias per group).
  case affine
  /// Orthogonal rotation + Beta Lloyd-Max scalar codebook quantization (Polar/TurboQuant, 3-bit or 4-bit).
  case turboQuant = "turbo-quant"
}

/// Named key precision for explicit asymmetric KV-cache selection (specs/asymmetric-kv-and-snapmla.md).
enum KVKeyPrecision: String, Codable, CaseIterable, Sendable, Hashable {
  case fp16
  case int8
  case int4

  var bits: Int {
    switch self {
    case .fp16: 16
    case .int8: 8
    case .int4: 4
    }
  }

  init?(bits: Int) {
    switch bits {
    case 16: self = .fp16
    case 8: self = .int8
    case 4: self = .int4
    default: return nil
    }
  }
}

/// Named value precision for explicit asymmetric KV-cache selection (specs/asymmetric-kv-and-snapmla.md).
enum KVValuePrecision: String, Codable, CaseIterable, Sendable, Hashable {
  case fp16
  case int8
  case int4
  case turboQuant4 = "turbo-quant-4"
  case turboQuant3 = "turbo-quant-3"

  var bits: Int {
    switch self {
    case .fp16: 16
    case .int8: 8
    case .int4, .turboQuant4: 4
    case .turboQuant3: 3
    }
  }

  var quantMode: KVValueQuantMode {
    switch self {
    case .turboQuant4, .turboQuant3: .turboQuant
    case .fp16, .int8, .int4: .affine
    }
  }
}

/// Explicit asymmetric KV-cache precision across keys and values (specs/asymmetric-kv-and-snapmla.md).
struct AsymmetricKVPrecision: Codable, Equatable, Hashable, Sendable {
  static let supportedKeyBits: Set<Int> = [16, 8, 4]
  static let supportedValueBits: Set<Int> = [16, 8, 4, 3]
  static let supportedGroups: Set<Int> = [32, 64, 128]
  static let defaultGroupSize = 64

  var keyBits: Int
  var valueBits: Int
  var valueQuantMode: KVValueQuantMode
  var groupSize: Int

  init(
    keyBits: Int = 16,
    valueBits: Int = 16,
    valueQuantMode: KVValueQuantMode = .affine,
    groupSize: Int = AsymmetricKVPrecision.defaultGroupSize
  ) {
    self.keyBits = keyBits
    self.valueBits = valueBits
    self.valueQuantMode = valueQuantMode
    self.groupSize = groupSize
  }

  init(key: KVKeyPrecision, value: KVValuePrecision, groupSize: Int = AsymmetricKVPrecision.defaultGroupSize) {
    self.init(keyBits: key.bits, valueBits: value.bits, valueQuantMode: value.quantMode, groupSize: groupSize)
  }

  static let fp16 = AsymmetricKVPrecision(keyBits: 16, valueBits: 16, valueQuantMode: .affine, groupSize: 64)
  static let q8kAffine4v = AsymmetricKVPrecision(keyBits: 8, valueBits: 4, valueQuantMode: .affine, groupSize: 64)
  static let q8kTurbo4v = AsymmetricKVPrecision(keyBits: 8, valueBits: 4, valueQuantMode: .turboQuant, groupSize: 64)
  static let q8kTurbo3v = AsymmetricKVPrecision(keyBits: 8, valueBits: 3, valueQuantMode: .turboQuant, groupSize: 64)
  static let fp16kTurbo4v = AsymmetricKVPrecision(keyBits: 16, valueBits: 4, valueQuantMode: .turboQuant, groupSize: 64)

  /// Validation error message, or nil when valid.
  var problem: String? {
    guard Self.supportedKeyBits.contains(keyBits) else {
      return "kvKeyBits must be 16, 8 or 4."
    }
    guard Self.supportedValueBits.contains(valueBits) else {
      return "kvValueBits must be 16, 8, 4 or 3."
    }
    guard Self.supportedGroups.contains(groupSize) else {
      return "kvGroupSize must be 32, 64 or 128."
    }
    if valueQuantMode == .turboQuant {
      guard valueBits == 3 || valueBits == 4 else {
        return "kvValueMode turbo-quant requires kvValueBits 3 or 4."
      }
    } else if valueBits == 3 {
      return "3-bit affine values are not supported; set kvValueMode to turbo-quant for 3-bit values."
    }
    return nil
  }

  var isValid: Bool { problem == nil }
  var isFullPrecision: Bool { keyBits == 16 && valueBits == 16 }
  var isAsymmetric: Bool { keyBits != valueBits || valueQuantMode == .turboQuant }

  var keyPrecision: KVKeyPrecision? { KVKeyPrecision(bits: keyBits) }
  var valuePrecision: KVValuePrecision? {
    switch (valueBits, valueQuantMode) {
    case (16, .affine): .fp16
    case (8, .affine): .int8
    case (4, .affine): .int4
    case (4, .turboQuant): .turboQuant4
    case (3, .turboQuant): .turboQuant3
    default: nil
    }
  }

  var label: String {
    let k = keyBits == 16 ? "FP16" : "Q\(keyBits)"
    let v = valueBits == 16 ? "FP16" : (valueQuantMode == .turboQuant ? "TQ\(valueBits)" : "Q\(valueBits)")
    return "\(k) K + \(v) V"
  }

  /// Exact stored bytes per single head vector of width `dim` at `bits` and `mode`.
  static func vectorBytes(
    dim: Int, bits: Int, mode: KVValueQuantMode, groupSize: Int, elementBytes: Int = 2
  ) -> Int {
    guard dim > 0 else { return 0 }
    if bits == 16 { return dim * elementBytes }
    switch mode {
    case .affine:
      let dataBytes = (dim * bits + 7) / 8
      let groups = max(1, (dim + groupSize - 1) / groupSize)
      return dataBytes + groups * 2 * elementBytes
    case .turboQuant:
      let packedBytes = bits == 3 ? ((dim + 7) / 8) * 3 : (dim + 1) / 2
      return packedBytes + elementBytes
    }
  }

  /// Quantized key + value bytes one token costs in one full-attention layer across `kvHeads` heads.
  func layerBytesPerToken(kvHeads: Int, headDim: Int, elementBytes: Int = 2) -> Int {
    let keyBytes = Self.vectorBytes(dim: headDim, bits: keyBits, mode: .affine, groupSize: groupSize, elementBytes: elementBytes)
    let valueBytes = Self.vectorBytes(dim: headDim, bits: valueBits, mode: valueQuantMode, groupSize: groupSize, elementBytes: elementBytes)
    return kvHeads * (keyBytes + valueBytes)
  }

  /// SnapMLA bytes per token for one MLA layer: `qkRopeHeadDim` is preserved unquantized in
  /// FP16/BF16 (`elementBytes` bytes/element) while compressed latent `c_kv` (`kvLoraRank`) is
  /// quantized at `(valueBits, valueQuantMode)`.
  func snapMLALayerBytesPerToken(kvLoraRank: Int, qkRopeHeadDim: Int, elementBytes: Int = 2) -> Int {
    let ropeBytes = qkRopeHeadDim * elementBytes
    let latentBytes = Self.vectorBytes(
      dim: kvLoraRank, bits: valueBits, mode: valueQuantMode, groupSize: groupSize, elementBytes: elementBytes)
    return ropeBytes + latentBytes
  }
}

/// How the next MLX model is loaded. Saved with the app's settings and applied
/// at load, because the cache is chosen where the model creates it.
struct NativeLoadProfile: Codable, Equatable, Sendable {
  var kvPrecision: KVCachePrecision = .float16
  /// 8-bit groups of 32 values by default; 32, 64 and 128 are the only widths the fused
  /// quantized attention kernel resolves (specs/orvlet-engine-cache-and-reasoning.md,
  /// "Opt-in 8-bit key/value cache with 32-value groups"). Nil is the model's default 32, or its
  /// coarser divisible group when the head cannot be grouped by 32.
  var kvGroupSize: Int? = nil
  var kvCacheMode: NativeKVCacheMode? = nil
  /// Optional explicit asymmetric KV-cache overrides (specs/asymmetric-kv-and-snapmla.md).
  /// When all three are nil, legacy symmetric `kvPrecision` (`kvBits`) and `kvCacheMode` apply unchanged.
  var kvKeyBits: Int? = nil
  var kvValueBits: Int? = nil
  var kvValueMode: KVValueQuantMode? = nil
  /// Optional VLM visual token ceiling per image (`max_image_tokens`, 64...16384; specs/vision-ocr-preset-and-gguf-batching.md).
  var maxImageTokens: Int? = nil
  /// Optional GGUF prompt batch size (`-b`, 32...8192) and micro-batch size (`-ub`, 32...4096, <= ggufBatchSize).
  var ggufBatchSize: Int? = nil
  var ggufMicroBatchSize: Int? = nil
  var context: NativeContextChoice = .automatic
  /// A draft model's catalog id and its tokens per step (specs/orvlet-engine-runtime-parity.md).
  var draftModel: String? = nil
  var draftTokens: Int? = nil
  /// Same-target MTP proposals per verification round (specs/orvlet-engine-mtp-speculation.md).
  var mtpDepth: Int? = nil
  /// An installed Gemma 4 assistant checkpoint's catalog id drafting for a Gemma 4 VLM target at
  /// `mtpDepth` (specs/orvlet-engine-gemma4-mtp-v153-row-1274.md); nil uses the target's own head.
  var mtpAssistant: String? = nil
  /// A trained MTP-head adapter's id in Orvlet's adapters folder, fused into the target's own MTP
  /// sidecar head at `mtpDepth` (specs/train-mtp-adapters.md). A load setting only.
  var mtpAdapter: String? = nil
  /// A trained adapter's id in Orvlet's adapters folder (specs/train-and-export.md). A load setting
  /// only: an API request never chooses one.
  var adapter: String? = nil
  /// Continuous batching: requests served at once (2–8; nil is one at a time), for GGUF models and
  /// qualified MLX text models (specs/orvlet-engine-serving.md,
  /// specs/orvlet-engine-mlx-continuous-batching-v153-row-678.md).
  var parallel: Int? = nil
  /// GGUF key/value page pool cells (specs/orvlet-engine-gguf-kv-pages-row-1206.md); nil is
  /// `parallel × context`, which never pages.
  var kvPoolTokens: Int? = nil
  /// Flash attention (specs/orvlet-engine-runtime-parity.md, "Flash attention"); nil is automatic.
  var flashAttention: NativeFlashAttention? = nil
  /// A Flint GGUF load that asked for `--swa-full`; refused at load with `swa_full_not_supported`
  /// (specs/flint-model-library.md, row 2173). Never persisted: it only carries a request.
  var swaFull: Bool? = nil
  /// Stacked adapters with weights (specs/train-and-export.md, "Stacked adapters"); excludes `adapter`.
  var adapters: [NativeAdapterWeight]? = nil
  /// Prompt tokens per prefill forward, 32–2048 in steps of 32; nil is the engine's default
  /// (specs/orvlet-engine-runtime-parity.md, "Prefill chunk").
  var prefillChunk: Int? = nil
  /// GGUF context shift (specs/orvlet-engine-context-shift.md); nil or false is off.
  var contextShift: Bool? = nil
  /// MLX compiled sampling graphs (specs/orvlet-engine-compiled-graph-cache-row-1111.md); nil or false is off.
  var compiledGraphs: Bool? = nil
  /// Batch-invariant results for a parallel MLX load (row 1691,
  /// specs/orvlet-engine-deepinfer-rows-1691-1694.md); nil or false is off.
  var batchInvariant: Bool? = nil
  /// A vision checkpoint loaded through its text implementation without batching: image input is
  /// refused, and the cold prompt cache, which the batch driver cannot carry, stays available
  /// (rows 2143/2298).
  var textOnly: Bool? = nil
  /// GGUF performance controls (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md): repeating
  /// layers on Metal (nil all), worker threads (nil the default), memory mapping and locking.
  var gpuLayers: Int? = nil
  var cpuThreads: Int? = nil
  var mmap: NativeMmapMode? = nil
  /// GGUF mixture of experts: the device cache for routed experts the user asks for (row 2484). Rounded down to whole
  /// layers when planned; nil leaves the cache to the memory budget.
  var moeCacheBytes: UInt64? = nil
  var mlock: Bool? = nil
  /// Row 2452: the Mac GPU power cap while this model's requests run, 2–1000 W; nil is no cap.
  /// Applied only between a request's admission and its release, never during a benchmark.
  var powerLimitWatts: Int? = nil
  /// Adaptive draft length (same spec, section 2): the cut-off probability (nil off) and the tokens
  /// always proposed first.
  var draftMinContinueProbability: Double? = nil
  var draftMinTokens: Int? = nil
  /// GGUF draft-model-free self-speculation (specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md).
  var selfSpeculation: NativeGGUFSelfSpeculation.Strategy? = nil
  /// The Mac and model files a tuned `mtpDepth` was measured on; a load on another Mac or after the
  /// model changed ignores the tuned depth (specs/orvlet-engine-mtp-depth-autotuning-v153-row-1115.md).
  var mtpTuning: NativeMTPTuningBinding? = nil
  /// Paged MLX key/value cache: the loaded model alone (specs/orvlet-engine-paged-kv-row-1121.md), or
  /// target and draft for qualified draft-model speculation
  /// (specs/orvlet-engine-paged-speculative-decoding-v153-row-1272.md); nil or false is off.
  var pagedKVCache: Bool? = nil
  /// The paged cache's hot tier in megabytes (row 2532,
  /// specs/orvlet-engine-paged-kv-spill-row-2532.md): key/value bytes one request keeps resident,
  /// with the rest of its history spilled to a local file. Nil or 0 keeps every page in RAM and
  /// requires nothing of `pagedKVCache`.
  var kvHotCacheMB: Int? = nil
  /// In-situ quantization of a 16-bit MLX text model while it loads
  /// (specs/orvlet-engine-in-situ-quantization-row-1207.md); nil keeps the checkpoint's precision.
  var isq: NativeInSituQuantization? = nil
  /// A GGUF CPU/Metal layer map and its binding (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md);
  /// an empty map is the default placement and, like any map here, takes precedence over a sidecar.
  var cpuLayerRanges: [GGUFLayerRange]? = nil
  var topologyTuning: NativeGGUFTopologyTuningBinding? = nil
  /// A GGUF cluster load over paired worker Engines (specs/orvlet-engine-distributed-inference-v153-row1197.md,
  /// row 502). Only a control `load` sets it; the pairing key travels separately and is never saved.
  var cluster: NativeClusterProfile? = nil
  /// Smelt partial-expert loading (specs/vmlx-model-conversions.md): the percent of each sparse
  /// layer's experts kept resident, 25 or 50; nil loads every expert. A load setting only.
  var expertShare: Int? = nil
  /// The fused one-token decode with this threadgroup tuning, asked for explicitly
  /// (specs/orvlet-engine-megakernel-decode-row-1582.md, "Load option and kernel sources"); a load
  /// that cannot install it fails. nil leaves the environment switch in charge.
  var fusedDecode: MegakernelDecode.Tuning? = nil
  /// A context above the model's recommended window is allowed only when this is true, for a model that declares an extended ceiling
  /// (`KVCacheGeometry.extendedContextTokens`; Flint, specs/orvlet-engine-flint-context-row-2200.md). The caller sets it after showing the
  /// user the recommended limit; the Engine refuses the load with `confirmation_required` otherwise.
  var acknowledgeBeyondRecommendedContext: Bool? = nil
  /// Prompt-lookup speculation (specs/engine-model-tuning.md, "Speculative modes"): tokens proposed per round, 1 to 8, or 0 for off;
  /// nil keeps the built-in 4. A load setting only, so greedy output is unchanged by it.
  var promptLookupTokens: Int? = nil
  /// Flint only: false keeps the native decode path instead of the resident kernel (row 2040), which is the path prompt lookup needs;
  /// nil and true use the kernel where it is verified.
  var flintKernel: Bool? = nil
  /// Flint only: a user-supplied residual-stream direction file (row 2164). nil leaves the residual stream untouched.
  var steeringFile: String? = nil
  /// Flint only: log each named layer's projection once per load without changing generated tokens.
  var steeringProbe: Bool? = nil
  /// Row 3010: the chip tuning that supplied this load's defaults. Never persisted; the loader
  /// applies its quant choice only to a full-precision MLX checkpoint, and the status reports it so
  /// a simulated MacBook Neo profile is visible rather than implicit.
  var chipTuning: ChipTuning? = nil

  static let maxImageTokensRange = 64...16_384
  static func validPrefillChunk(_ value: Int) -> Bool { (32...2048).contains(value) && value % 32 == 0 }
  static func validMaxImageTokens(_ value: Int) -> Bool { maxImageTokensRange.contains(value) }
  static func maxImageTokensProblem(_ value: Int?) -> String? {
    guard let value else { return nil }
    return validMaxImageTokens(value)
      ? nil
      : "maxImageTokens must be from \(maxImageTokensRange.lowerBound) to \(maxImageTokensRange.upperBound)."
  }
  /// Explicit asymmetric KV-cache precision when any of `kvKeyBits`, `kvValueBits`, or `kvValueMode`
  /// is configured; nil when the load relies solely on legacy `kvPrecision` / `kvCacheMode`.
  var explicitAsymmetricKVPrecision: AsymmetricKVPrecision? {
    guard kvKeyBits != nil || kvValueBits != nil || kvValueMode != nil else { return nil }
    let mode = kvValueMode ?? .affine
    let keyBits = kvKeyBits ?? kvPrecision.bits ?? 16
    let valueBits = kvValueBits ?? (mode == .turboQuant ? 4 : (kvPrecision.bits ?? 16))
    let group = kvGroupSize ?? AsymmetricKVPrecision.defaultGroupSize
    return AsymmetricKVPrecision(keyBits: keyBits, valueBits: valueBits, valueQuantMode: mode, groupSize: group)
  }
  /// Effective KV-cache precision resolved across explicit asymmetric overrides, TurboQuant mode,
  /// and legacy symmetric `kvPrecision`.
  var effectiveAsymmetricKVPrecision: AsymmetricKVPrecision {
    if let explicit = explicitAsymmetricKVPrecision { return explicit }
    if kvCacheMode == .turboQuantBalanced { return .q8kTurbo3v }
    let bits = kvPrecision.bits ?? 16
    return AsymmetricKVPrecision(
      keyBits: bits, valueBits: bits, valueQuantMode: .affine,
      groupSize: kvGroupSize ?? 32)
  }
  /// Checked before the context is known; the load checks the pool against it.
  static func kvPoolProblem(_ pool: Int?, parallel: Int?) -> String? {
    guard let pool else { return nil }
    if (parallel ?? 1) <= 1 { return "kvPoolTokens needs parallel above 1." }
    if pool < 256 || pool > 4_194_304 || pool % 256 != 0 { return "kvPoolTokens must be from 256 to 4194304, in steps of 256." }
    return nil
  }

  init(kvPrecision: KVCachePrecision = .float16, kvCacheMode: NativeKVCacheMode? = nil,
    context: NativeContextChoice = .automatic,
    draftModel: String? = nil, draftTokens: Int? = nil, adapter: String? = nil, parallel: Int? = nil,
    flashAttention: NativeFlashAttention? = nil, adapters: [NativeAdapterWeight]? = nil, prefillChunk: Int? = nil,
    contextShift: Bool? = nil, mtpDepth: Int? = nil, kvGroupSize: Int? = nil,
    kvKeyBits: Int? = nil, kvValueBits: Int? = nil, kvValueMode: KVValueQuantMode? = nil,
    maxImageTokens: Int? = nil, ggufBatchSize: Int? = nil, ggufMicroBatchSize: Int? = nil) {
    self.kvPrecision = kvPrecision; self.kvCacheMode = kvCacheMode; self.context = context
    self.kvGroupSize = kvGroupSize
    self.kvKeyBits = kvKeyBits; self.kvValueBits = kvValueBits; self.kvValueMode = kvValueMode
    self.maxImageTokens = maxImageTokens
    self.ggufBatchSize = ggufBatchSize; self.ggufMicroBatchSize = ggufMicroBatchSize
    self.draftModel = draftModel; self.draftTokens = draftTokens
    self.mtpDepth = mtpDepth
    self.adapter = adapter
    self.parallel = parallel
    self.flashAttention = flashAttention
    self.adapters = adapters
    self.prefillChunk = prefillChunk
    self.contextShift = contextShift == true ? true : nil
  }
  /// A setting saved before a field existed keeps its other fields.
  init(from decoder: any Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    kvPrecision = try container.decodeIfPresent(KVCachePrecision.self, forKey: .kvPrecision) ?? .float16
    kvGroupSize = try container.decodeIfPresent(Int.self, forKey: .kvGroupSize)
    kvCacheMode = try container.decodeIfPresent(NativeKVCacheMode.self, forKey: .kvCacheMode)
    kvKeyBits = try container.decodeIfPresent(Int.self, forKey: .kvKeyBits)
    kvValueBits = try container.decodeIfPresent(Int.self, forKey: .kvValueBits)
    kvValueMode = try container.decodeIfPresent(KVValueQuantMode.self, forKey: .kvValueMode)
    maxImageTokens = try container.decodeIfPresent(Int.self, forKey: .maxImageTokens)
    ggufBatchSize = try container.decodeIfPresent(Int.self, forKey: .ggufBatchSize)
    ggufMicroBatchSize = try container.decodeIfPresent(Int.self, forKey: .ggufMicroBatchSize)
    context = try container.decodeIfPresent(NativeContextChoice.self, forKey: .context) ?? .automatic
    draftModel = try container.decodeIfPresent(String.self, forKey: .draftModel)
    draftTokens = try container.decodeIfPresent(Int.self, forKey: .draftTokens)
    mtpDepth = try container.decodeIfPresent(Int.self, forKey: .mtpDepth)
    mtpAssistant = try container.decodeIfPresent(String.self, forKey: .mtpAssistant)
    mtpAdapter = try container.decodeIfPresent(String.self, forKey: .mtpAdapter)
    adapter = try container.decodeIfPresent(String.self, forKey: .adapter)
    parallel = try container.decodeIfPresent(Int.self, forKey: .parallel)
    kvPoolTokens = try container.decodeIfPresent(Int.self, forKey: .kvPoolTokens)
    flashAttention = try container.decodeIfPresent(NativeFlashAttention.self, forKey: .flashAttention)
    adapters = try container.decodeIfPresent([NativeAdapterWeight].self, forKey: .adapters)
    prefillChunk = try container.decodeIfPresent(Int.self, forKey: .prefillChunk)
    contextShift = try container.decodeIfPresent(Bool.self, forKey: .contextShift)
    compiledGraphs = try container.decodeIfPresent(Bool.self, forKey: .compiledGraphs)
    batchInvariant = try container.decodeIfPresent(Bool.self, forKey: .batchInvariant) == true ? true : nil
    gpuLayers = try container.decodeIfPresent(Int.self, forKey: .gpuLayers)
    cpuThreads = try container.decodeIfPresent(Int.self, forKey: .cpuThreads)
    mmap = try container.decodeIfPresent(NativeMmapMode.self, forKey: .mmap)
    moeCacheBytes = try container.decodeIfPresent(UInt64.self, forKey: .moeCacheBytes)
    mlock = try container.decodeIfPresent(Bool.self, forKey: .mlock)
    draftMinContinueProbability = try container.decodeIfPresent(Double.self, forKey: .draftMinContinueProbability)
    draftMinTokens = try container.decodeIfPresent(Int.self, forKey: .draftMinTokens)
    selfSpeculation = try container.decodeIfPresent(NativeGGUFSelfSpeculation.Strategy.self, forKey: .selfSpeculation)
    mtpTuning = try container.decodeIfPresent(NativeMTPTuningBinding.self, forKey: .mtpTuning)
    pagedKVCache = try container.decodeIfPresent(Bool.self, forKey: .pagedKVCache) == true ? true : nil
    kvHotCacheMB = try container.decodeIfPresent(Int.self, forKey: .kvHotCacheMB)
    isq = try container.decodeIfPresent(NativeInSituQuantization.self, forKey: .isq)
    cpuLayerRanges = try container.decodeIfPresent([GGUFLayerRange].self, forKey: .cpuLayerRanges)
    topologyTuning = try container.decodeIfPresent(NativeGGUFTopologyTuningBinding.self, forKey: .topologyTuning)
    cluster = try container.decodeIfPresent(NativeClusterProfile.self, forKey: .cluster)
    expertShare = try container.decodeIfPresent(Int.self, forKey: .expertShare)
    fusedDecode = try container.decodeIfPresent(MegakernelDecode.Tuning.self, forKey: .fusedDecode)
    acknowledgeBeyondRecommendedContext = try container.decodeIfPresent(Bool.self, forKey: .acknowledgeBeyondRecommendedContext)
    promptLookupTokens = try container.decodeIfPresent(Int.self, forKey: .promptLookupTokens)
    flintKernel = try container.decodeIfPresent(Bool.self, forKey: .flintKernel)
    steeringFile = try container.decodeIfPresent(String.self, forKey: .steeringFile)
    steeringProbe = try container.decodeIfPresent(Bool.self, forKey: .steeringProbe) == true ? true : nil
  }

  static let preferenceKey = "native_mlx_load_profile"
  static func saved(_ defaults: UserDefaults) -> Self {
    guard let data = defaults.data(forKey: preferenceKey),
      let profile = try? JSONDecoder().decode(Self.self, from: data) else { return Self() }
    return profile
  }
  func save(_ defaults: UserDefaults) {
    if let data = try? JSONEncoder().encode(self) { defaults.set(data, forKey: Self.preferenceKey) }
  }
}

/// What a cache costs at a context length: bytes per token for the layers that
/// grow with every token, a window for layers that stop growing, and state that
/// does not depend on the context at all.
struct KVCacheCost: Codable, Equatable, Sendable {
  var bytesPerToken: UInt64
  var windowBytesPerToken: UInt64 = 0
  var windowTokens = 0
  var fixedBytes: UInt64 = 0

  /// Nothing is held before the first token; a sequence holds its fixed state
  /// from then on.
  func bytes(tokens: Int) throws -> UInt64 {
    guard tokens > 0 else { return 0 }
    let grown = bytesPerToken.multipliedReportingOverflow(by: UInt64(tokens))
    let windowed = windowBytesPerToken.multipliedReportingOverflow(by: UInt64(min(tokens, windowTokens)))
    let sum = grown.partialValue.addingReportingOverflow(windowed.partialValue)
    let total = sum.partialValue.addingReportingOverflow(fixedBytes)
    guard !grown.overflow, !windowed.overflow, !sum.overflow, !total.overflow else {
      throw CoreFailure(code: "invalid_input", message: "Model memory geometry overflows.")
    }
    return total.partialValue
  }
}

/// How a checkpoint lays out its per-sequence cache, read from config.json the
/// way the loader reads it: text_config first, then the top level.
///
/// Layers are counted by kind, as the pinned mlx-swift-lm builds their caches:
/// full attention grows with every token; sliding-window attention stops at its
/// window (a RotatingKVCache also holds one prefill chunk while it fills); a
/// linear-attention layer keeps a fixed recurrent state (a MambaCache). Where the
/// config does not say, a layer is counted as full attention, which can only
/// overstate the memory.
struct KVCacheGeometry: Codable, Equatable, Sendable {
  var layers: Int
  var fullAttentionLayers: Int
  var slidingLayers = 0
  var slidingWindow = 0
  var stateLayers = 0
  var stateBytesPerLayer: UInt64 = 0
  var attentionHeads: Int
  var kvHeads: Int
  var headDim: Int
  var hiddenSize = 0
  /// Multi-head latent attention (DeepSeek V2 and V3): the pinned runtime caches
  /// decompressed keys and values for every query head, keys qk_nope + qk_rope
  /// wide and values v_head_dim wide. Nil for grouped-query attention, whose
  /// keys and values are head_dim wide for each KV head. Not quantized.
  var latent: LatentAttention? = nil
  var trainedContextTokens: Int
  /// Sliding-window layers can declare their own KV head count (Naive-N0.5
  /// keeps 4 KV heads on full layers and 8 on its window layers; Gemma 4 keeps
  /// narrower sliding heads than global layers).
  var slidingKVHeads: Int? = nil
  /// Sliding-window layers can declare their own head width (Gemma 4 uses 256 on
  /// sliding layers and 512 on global full-attention layers).
  var slidingHeadDim: Int? = nil
  /// Models such as MiMo-V2-Flash declare an asymmetric value head width (`v_head_dim != head_dim`)
  /// and sliding value head width (`swa_v_head_dim != swa_head_dim`). Nil uses `headDim`.
  var valueHeadDim: Int? = nil
  var slidingValueHeadDim: Int? = nil
  /// Growing compressed pool state (DeepSeek V4 compressor/indexer pools:
  /// one pooled row per `compress_ratio` tokens), billed per token.
  var compressedPoolBytesPerToken: UInt64 = 0
  struct V4Pool: Codable, Equatable, Sendable {
    let ropeWidth: Int
    let indexWidth: Int
    let ratios: [Int]
  }
  var v4Pool: V4Pool?
  /// Attention layers that cache one shared latent row per token instead of
  /// per-head keys and values (glm5_next absorbed MLA), billed per layer.
  var sharedLatentBytesPerLayer: UInt64? = nil
  /// qwen4_exp keeps keys in its own QSA cache, which the quantized adapter cannot reach (specs/qwen4-exp-architecture.md).
  var refusesQuantizedKV: Bool? = nil
  /// Bytes per cached key, value and convolution-state element when the model keeps them wider
  /// than 16 bits; nil is 2. prism_hadamard_qwen35 computes in float32 after its first norm, so
  /// its caches are float32 (specs/orvlet-engine-prism-hadamard-qwen35.md, "Numerics").
  var elementBytes: UInt64? = nil
  /// A model whose full-attention layers always keep their own quantized cache: key bits, value bits and the group
  /// (Flint, specs/orvlet-engine-flint-long-context-row-2037.md). It prices those layers at those widths whatever the
  /// load setting says, and a load setting cannot quantize them again.
  var fixedFullAttentionKV: [Int]? = nil
  /// Maxwell keeps one shared, uncompressed indexer key in addition to the main K/V heads.
  var indexerKeyWidth: Int? = nil
  /// The longest context a user may confirm beyond `trainedContextTokens` (Flint: twice its 262,144 window).
  var extendedContextTokens: Int? = nil

  struct LatentAttention: Codable, Equatable, Sendable {
    var keyHeadDim: Int
    var valueHeadDim: Int
    /// Compressed KV latent rank (`kv_lora_rank`) when declared by an MLA checkpoint.
    var kvLoraRank: Int? = nil
    /// Decoupled RoPE key head dimension (`qk_rope_head_dim`), preserved unquantized in FP16 by SnapMLA.
    var qkRopeHeadDim: Int? = nil
    var attentionScaleMultiplier: Float? = nil

    init(keyHeadDim: Int, valueHeadDim: Int, kvLoraRank: Int? = nil, qkRopeHeadDim: Int? = nil) {
      self.keyHeadDim = keyHeadDim
      self.valueHeadDim = valueHeadDim
      self.kvLoraRank = kvLoraRank
      self.qkRopeHeadDim = qkRopeHeadDim
    }
  }
  var latentAttention: Bool { latent != nil }

  /// Bytes of one cached element: 2 unless the model keeps wider caches.
  var cacheElementBytes: UInt64 { elementBytes ?? 2 }

  /// Prompt tokens evaluated per prefill forward (the generic path's default).
  static let prefillChunkTokens = 512
  /// The chunk the quantized path uses, so its materialized scores stay small.
  static let quantizedPrefillChunkTokens = 128
  /// Head widths MLX's fused prefill attention covers with matching query/value widths (MLX core
  /// 0.32.2 in mlx-swift 0.32.3, scaled_dot_product_attention.cpp, the q > 8 branch); other widths
  /// materialize the scores.
  static let fusedPrefillHeadDims: Set<Int> = [64, 72, 80, 96, 128, 192, 256]
  static let maximumDimension = 1_048_576
  /// Maximum advertised context window accepted from `config.json` (Llama 4 Scout ships 10,485,760).
  static let maximumContext = 16_777_216

  init(
    layers: Int, fullAttentionLayers: Int, slidingLayers: Int = 0, slidingWindow: Int = 0,
    stateLayers: Int = 0, stateBytesPerLayer: UInt64 = 0, attentionHeads: Int, kvHeads: Int,
    headDim: Int, hiddenSize: Int = 0, latent: LatentAttention? = nil,
    slidingKVHeads: Int? = nil, slidingHeadDim: Int? = nil,
    valueHeadDim: Int? = nil, slidingValueHeadDim: Int? = nil, trainedContextTokens: Int
  ) {
    self.layers = layers; self.fullAttentionLayers = fullAttentionLayers
    self.slidingLayers = slidingLayers; self.slidingWindow = slidingWindow
    self.stateLayers = stateLayers; self.stateBytesPerLayer = stateBytesPerLayer
    self.attentionHeads = attentionHeads; self.kvHeads = kvHeads; self.headDim = headDim
    self.hiddenSize = hiddenSize; self.latent = latent
    self.slidingKVHeads = slidingKVHeads; self.slidingHeadDim = slidingHeadDim
    self.valueHeadDim = valueHeadDim; self.slidingValueHeadDim = slidingValueHeadDim
    self.trainedContextTokens = trainedContextTokens
  }

  init(config: [String: Any]) throws {
    let text = (config["text_config"] as? [String: Any])
      ?? (config["llm_config"] as? [String: Any])
      ?? (config["language_config"] as? [String: Any])
    func value(_ name: String) -> Any? {
      if let v = text?[name], !(v is NSNull) { return v }
      if let v = config[name], !(v is NSNull) { return v }
      return nil
    }
    func integer(_ name: String) -> Int? {
      if let n = value(name) as? Int { return n }
      if let arr = value(name) as? [Int] { return arr.max() }
      return nil
    }
    func positive(_ name: String, fallback: Int? = nil, limit: Int = Self.maximumDimension) throws -> Int {
      guard let n = integer(name) ?? fallback, n > 0, n <= limit else {
        throw CoreFailure(code: "invalid_input", message: "Invalid model geometry: " + name)
      }
      return n
    }
    let rawTopType = (config["model_type"] as? String)?.lowercased() ?? ""
    let rawTextType = (text?["model_type"] as? String)?.lowercased() ?? ""
    let isErnie55 = rawTopType == "ernie5_5_moe" || rawTextType == "ernie5_5_moe"
    let isMamba = ["mamba", "falcon_mamba"].contains(rawTopType)
      || ["mamba", "falcon_mamba"].contains(rawTextType)
    let isOlmoHybrid = rawTopType == "olmo_hybrid" || rawTextType == "olmo_hybrid"
    let isRecurrentGemma = rawTopType == "recurrent_gemma" || rawTextType == "recurrent_gemma"
    let isRwkv7 = rawTopType == "rwkv7" || rawTextType == "rwkv7"
    let isPureRecurrent = isMamba || isRwkv7
    let inferredLayers: Int? = {
      if let n = integer("num_layers") ?? integer("n_layers") { return n }
      if let arr = value("layers_block_type") as? [String] { return arr.count }
      if let cfg = value("layers_config") as? String { return cfg.count }
      if let pat = value("hybrid_override_pattern") as? String { return pat.count }
      if let patArr = value("hybrid_override_pattern") as? [String] { return patArr.joined().count }
      if isMamba { return integer("n_layer") ?? integer("n_layers") }
      return nil
    }()
    let layers = try positive("num_hidden_layers", fallback: inferredLayers)
    let isOlala = rawTopType == "olala" || rawTextType == "olala"
    let isInkling = ["inkling_mm_model", "inkling2", "inkling2_loop", "inkling2_loop_text"].contains(rawTopType)
      || ["inkling_mm_model", "inkling2", "inkling2_loop", "inkling2_loop_text"].contains(rawTextType)
    let isSenseNovaLoop = rawTopType == "sensenova_loop" || rawTextType == "sensenova_loop"
    let isMaxwell = rawTopType == "maxwell_moe" || rawTextType == "maxwell_moe"
    let isMistral4 = rawTopType == "mistral4" || rawTextType == "mistral4"
    let isMistralLarge3 = rawTopType == "mistral_large3" || rawTextType == "mistral_large3"
    let isMistralLarge4 = ["mistral_large4", "mistral_large4_text"].contains(rawTopType)
      || ["mistral_large4", "mistral_large4_text"].contains(rawTextType)
    let isAfm7 = rawTopType == "afm7" || rawTextType == "afm7"
    let isNemotronNAS = ["nemotron_nas", "nemotron-nas"].contains(rawTopType)
      || ["nemotron_nas", "nemotron-nas"].contains(rawTextType)
    let isHrmText = rawTopType == "hrm_text" || rawTextType == "hrm_text"
    let isXing40 = rawTopType == "xing4_0" || rawTextType == "xing4_0"
    let isLegacyContextOptional = ["olmo", "dbrx", "phixtral", "afm7"].contains(rawTopType)
      || ["olmo", "dbrx", "phixtral", "afm7"].contains(rawTextType)
    let hidden = try positive(
      "hidden_size",
      fallback: integer("hidden_dim") ?? integer("d_model") ?? integer("model_dim") ?? integer("dim"))
    let heads: Int
    if isMamba {
      heads = integer("num_attention_heads") ?? 1
    } else if isRwkv7 {
      let rwkvHeadDim = max(1, integer("head_dim") ?? 64)
      heads = integer("num_attention_heads") ?? max(1, hidden / rwkvHeadDim)
    } else {
      heads = try positive(
        "num_attention_heads",
        fallback: integer("num_heads") ?? integer("n_heads") ?? integer("num_attention_heads_per_layer"))
    }
    // Olala declares num_key_value_heads = 0 because 'V' layers use Differential TPA with
    // num_noise_heads = num_attention_heads - num_signal_heads_diff KV heads (12 on Olala-7A1B)
    // and 'M' layers use Mamba-3 MIMO SSM state (`specs/orvlet-engine-nov2026-models.md`).
    let olalaNoiseHeads = max(1, heads - (integer("num_signal_heads_diff") ?? (heads * 3 / 4)))
    let dbrxKVHeads: Int? = {
      guard let raw = (value("attn_config") as? [String: Any])?["kv_n_heads"] else { return nil }
      if let n = raw as? Int { return n }
      if let d = raw as? Double, d.rounded() == d { return Int(d) }
      return (raw as? NSNumber)?.intValue
    }()
    let kvHeads: Int = isPureRecurrent
      ? 1
      : isRecurrentGemma
        ? (integer("num_key_value_heads") ?? 1)
        : (isOlala && (integer("num_key_value_heads") ?? 0) == 0)
          ? olalaNoiseHeads
          : try positive("num_key_value_heads", fallback: integer("num_kv_heads") ?? dbrxKVHeads ?? integer("n_kv_heads") ?? heads)
    // MLA bundles (GLM 5.x) state head_dim 0; Maxwell uses attention_head_size; Nemotron uses kv_channels; pure Mamba has no attention heads.
    let headDim: Int
    if isMamba {
      headDim = 1
    } else if isRwkv7 {
      headDim = try positive("head_dim", fallback: 64)
    } else if value("kv_lora_rank") != nil && (integer("head_dim") ?? 0) <= 0 {
      headDim = max(1, hidden / heads)
    } else {
      headDim = try positive(
        "head_dim",
        fallback: integer("kv_channels") ?? integer("attention_head_dim") ?? integer("attention_head_size") ?? (hidden / heads))
    }
    let context: Int
    if isPureRecurrent || isRecurrentGemma {
      context = integer("max_position_embeddings")
        ?? integer("seq_length") ?? integer("max_sequence_length") ?? integer("model_max_length")
        ?? 8192
    } else {
      context = try positive(
        "max_position_embeddings",
        fallback: integer("seq_length") ?? integer("max_sequence_length") ?? integer("model_max_length")
          ?? ((isMistralLarge4 || isMistralLarge3) ? 1_048_576 : (isLegacyContextOptional ? 2048 : nil)),
        limit: Self.maximumContext)
    }
    let window = (integer("sliding_window") ?? integer("sliding_window_size") ?? integer("slw_wsize")
      ?? (isRecurrentGemma ? integer("attention_window_size") : nil))
      .flatMap { $0 > 0 && $0 <= Self.maximumDimension ? $0 : nil }

    // Prism Hadamard packs keep float32 norms and float16 scales, so every activation after the
    // first norm, and every cache, is float32 (specs/orvlet-engine-prism-hadamard-qwen35.md).
    let isWideCache = rawTopType == "prism_hadamard_qwen35"
      || (isMaxwell && (value("torch_dtype") ?? value("dtype")) as? String == "float32")
    let elementBytes: UInt64 = isWideCache ? 4 : 2

    // A linear-attention layer's recurrent state: the convolution's last
    // kernel-1 inputs (16-bit, or elementBytes wide) and a 32-bit state per value head
    // (GatedDeltaNet in the pinned Qwen3.5 and Qwen3-Next).
    var linearState: UInt64?
    if let kernel = integer("linear_conv_kernel_dim"), let keyHeads = integer("linear_num_key_heads"),
      let valueHeads = integer("linear_num_value_heads"), let keyDim = integer("linear_key_head_dim"),
      let valueDim = integer("linear_value_head_dim"),
      [kernel, keyHeads, valueHeads, keyDim, valueDim].allSatisfy({ $0 > 0 && $0 <= 65_536 }) {
      let convolution = UInt64(kernel - 1) * UInt64(2 * keyHeads * keyDim + valueHeads * valueDim) * elementBytes
      linearState = convolution + UInt64(valueHeads) * UInt64(valueDim) * UInt64(keyDim) * 4
    }

    // GLM 5.x (glm5_next): KDA linear attention (three depthwise convolutions
    // over q|k|v plus an F32 per-head [Dv, Dk] state) and rotary-free MLA
    // caching only the shared latent (specs/glm5-next-architecture.md).
    let glm5Next = config["model_type"] as? String == "glm5_next"
    if glm5Next, let linear = value("linear_attn_config") as? [String: Any],
      let kdaHeads = linear["num_heads"] as? Int, let kdaDim = linear["head_dim"] as? Int,
      let kdaKernel = linear["short_conv_kernel_size"] as? Int,
      [kdaHeads, kdaDim, kdaKernel].allSatisfy({ $0 > 0 && $0 <= 65_536 }) {
      linearState = UInt64(kdaKernel - 1) * UInt64(3 * kdaHeads * kdaDim) * 2
        + UInt64(kdaHeads) * UInt64(kdaDim) * UInt64(kdaDim) * 4
    }
    // inclusionAI Ling 3.x / Ring (`bailing_hybrid`, `bailing_moe_v3`, `bailing_moe_linear`,
    // `specs/orvlet-engine-bailing-ling3-row-3336.md`):
    // - `bailing_moe_v3` & KDA `bailing_hybrid`: 3 depthwise q|k|v convolutions + F32 [H, D, D] KDA state.
    // - non-V3 `bailing_hybrid` (Lightning GLA + MLA): F32 [H, head_dim, head_dim] GLA state.
    // - `bailing_moe_linear` (Lightning GLA + GQA): F32 [H, hidden/H, hidden/H] GLA state.
    let bailingHybridOrV3 = ["bailing_hybrid", "bailing_moe_v3"].contains(rawTopType)
    let bailingMoeLinear = rawTopType == "bailing_moe_linear"
    if bailingHybridOrV3 {
      if let kdaKernel = integer("short_conv_kernel_size"), (2...64).contains(kdaKernel),
        [heads, headDim].allSatisfy({ $0 > 0 && $0 <= 65_536 }) {
        linearState = UInt64(kdaKernel - 1) * UInt64(3 * heads * headDim) * 2
          + UInt64(heads) * UInt64(headDim) * UInt64(headDim) * 4
      } else if [heads, headDim].allSatisfy({ $0 > 0 && $0 <= 65_536 }) {
        linearState = UInt64(heads) * UInt64(headDim) * UInt64(headDim) * 4
      }
    } else if bailingMoeLinear {
      let linearHeadDim = hidden / heads
      if [heads, linearHeadDim].allSatisfy({ $0 > 0 && $0 <= 65_536 }) {
        linearState = UInt64(heads) * UInt64(linearHeadDim) * UInt64(linearHeadDim) * 4
      }
    }
    // NVIDIA Nemotron-H / Nemotron 3.5 Lightning & Super-VL (nemotron_h, nemotron_h_omni, rows 2009/2148/2669):
    // Mamba-2 recurrent layers keep a causal depthwise-conv window over
    // `mamba_num_heads * mamba_head_dim + 2 * n_groups * ssm_state_size` and an SSM state
    // `[mamba_num_heads, mamba_head_dim, ssm_state_size]` (float32 by default).
    let nemotronH = ["nemotron_h", "nemotron_h_omni"].contains(rawTopType)
      || ["nemotron_h", "nemotron_h_omni"].contains(rawTextType)
    if nemotronH,
      let mambaHeads = integer("mamba_num_heads"), let mambaHeadDim = integer("mamba_head_dim"),
      let ssmState = integer("ssm_state_size"), let convKernel = integer("conv_kernel"),
      let nGroups = integer("n_groups"),
      [mambaHeads, mambaHeadDim, ssmState, convKernel, nGroups].allSatisfy({ $0 > 0 && $0 <= 65_536 }) {
      let intermediate = UInt64(mambaHeads) * UInt64(mambaHeadDim)
      let convDim = intermediate + 2 * UInt64(nGroups) * UInt64(ssmState)
      let convBytes = UInt64(convKernel - 1) * convDim * elementBytes
      let ssmDtype = (value("mamba_ssm_cache_dtype") as? String)?.lowercased()
      let ssmElementBytes: UInt64 = (ssmDtype == "bfloat16" || ssmDtype == "float16") ? 2 : 4
      linearState = convBytes + intermediate * UInt64(ssmState) * ssmElementBytes
    }
    // OVHaiLLM Olala (olala): Mamba-3 MIMO SSM layers (`M`) plus Differential TPA layers (`V`).
    if isOlala {
      let mambaHeadDim = integer("mamba_headdim") ?? integer("ssm_d_head") ?? 64
      let mambaHeads = max(1, (2 * hidden) / max(1, mambaHeadDim))
      let ssmState = integer("mamba_d_state") ?? integer("ssm_d_state") ?? 128
      let mimoDim = max(1, integer("mamba_mimo_dim") ?? 4)
      let ssmBytes = UInt64(mambaHeads) * UInt64(mambaHeadDim) * UInt64(ssmState) * 4
      let kBytes = UInt64(mimoDim) * UInt64(mambaHeads) * UInt64(ssmState) * 2
      let vBytes = UInt64(mambaHeads) * UInt64(mambaHeadDim) * 2
      let angleBytes = UInt64(mambaHeads) * UInt64(max(1, ssmState / 4)) * 4
      linearState = ssmBytes + kBytes + vBytes + angleBytes
    }
    // KRAFTON Raon-1 family (`raon1_mini`, `raon1_nano`, specs/orvlet-engine-raon1-mini.md):
    // RDA linear-attention layers keep a raw q|k|v causal conv window `(kernel - 1) * 3 * rdaHeads * rdaHeadDim`
    // in model dtype plus an FP32 `[rdaHeads, rdaHeadDim, rdaHeadDim]` recurrent state, while MLA layers
    // cache compressed `(kv_lora_rank + qk_rope_head_dim)` per token (`1,152` bytes/token/layer in BF16).
    let isRaon1 = rawTopType == "raon1_mini" || rawTopType == "raon1_nano"
      || rawTextType == "raon1_mini" || rawTextType == "raon1_nano"
    if isRaon1, let rda = value("rda_config") as? [String: Any],
      let rdaHeads = (rda["num_heads"] as? Int) ?? heads as Int?,
      let rdaHeadDim = (rda["head_dim"] as? Int) ?? headDim as Int?,
      let rdaKernel = (rda["conv_kernel_size"] as? Int) ?? 4 as Int?,
      [rdaHeads, rdaHeadDim, rdaKernel].allSatisfy({ $0 > 0 && $0 <= 65_536 }) {
      linearState = UInt64(rdaKernel - 1) * UInt64(3 * rdaHeads * rdaHeadDim) * elementBytes
        + UInt64(rdaHeads) * UInt64(rdaHeadDim) * UInt64(rdaHeadDim) * 4
    }
    // LFM2/LFM2.5/LFM3 short-convolution layers keep `(conv_L_cache - 1) * hidden_size` state.
    if linearState == nil,
      let convLCache = integer("conv_L_cache"), convLCache >= 2, convLCache <= 64 {
      linearState = UInt64(convLCache - 1) * UInt64(hidden) * elementBytes
    }
    // Row 3339 recurrent & hybrid decoders (`specs/orvlet-engine-row3339-recurrent-hybrid-decoders.md`).
    if isMamba {
      let expand = max(1, integer("expand") ?? 2)
      let dInner = max(1, integer("intermediate_size") ?? integer("d_inner") ?? (hidden * expand))
      let dState = max(1, integer("state_size") ?? integer("d_state") ?? 16)
      let dConv = max(1, integer("conv_kernel") ?? integer("d_conv") ?? 4)
      linearState = UInt64(dConv - 1) * UInt64(dInner) * elementBytes
        + UInt64(dInner) * UInt64(dState) * 4
    }
    if isRwkv7 {
      let rwkvHeadDim = max(1, headDim)
      let rwkvHeads = max(1, hidden / rwkvHeadDim)
      linearState = 2 * UInt64(hidden) * elementBytes
        + UInt64(rwkvHeads) * UInt64(rwkvHeadDim) * UInt64(rwkvHeadDim) * elementBytes
    }
    if isRecurrentGemma {
      let convW = max(1, integer("conv1d_width") ?? 4)
      linearState = UInt64(convW - 1) * UInt64(hidden) * elementBytes + UInt64(hidden) * 4
    }
    var latent: LatentAttention?
    if !isErnie55, let rank = integer("kv_lora_rank"), rank > 0, (value("use_mla") as? Bool) != false {
      let rope = glm5Next && value("mla_use_nope") as? Bool == true && integer("qk_rope_head_dim") == 0
        ? 0 : try positive("qk_rope_head_dim")
      let nope = try positive("qk_nope_head_dim")
      let loraRank = rank <= Self.maximumDimension ? rank : nil
      latent = LatentAttention(
        keyHeadDim: nope + rope, valueHeadDim: try positive("v_head_dim", fallback: max(1, hidden / heads)),
        kvLoraRank: loraRank, qkRopeHeadDim: rope)
      if let scaling = value("rope_scaling") as? [String: Any],
        let factor = scaling["factor"] as? NSNumber, factor.floatValue > 1,
        let allDims = scaling["mscale_all_dim"] as? NSNumber, allDims.floatValue != 0 {
        let multiplier = 1 + 0.1 * allDims.floatValue * log(factor.floatValue)
        latent?.attentionScaleMultiplier = multiplier * multiplier
      }
    }

    let topModelType = config["model_type"] as? String
    let textModelType = text?["model_type"] as? String
    let isGemma4 = ["gemma4", "gemma4_text", "gemma4_unified", "gemma4_unified_text"].contains(topModelType ?? "")
      || ["gemma4", "gemma4_text", "gemma4_unified", "gemma4_unified_text"].contains(textModelType ?? "")

    var full = layers, sliding = 0, state = 0
    var poolBytes: UInt64 = 0
    var v4Pool: V4Pool?
    if isGemma4 {
      // Gemma 4 (E2B, E4B, 12B, 26B-A4B, 31B): only the first `layers - num_kv_shared_layers`
      // layers own caches (`Gemma4TextModel.newCache`); global layers use `global_head_dim` and
      // `num_global_key_value_heads` (when declared), while sliding layers use `head_dim` and
      // `num_key_value_heads`.
      let sharedKV = max(0, min(layers - 1, integer("num_kv_shared_layers") ?? 0))
      let owned = layers - sharedKV
      if let types = value("layer_types") as? [String], types.count == layers {
        full = 0
        for type in types.prefix(owned) {
          if type == "sliding_attention", window != nil { sliding += 1 } else { full += 1 }
        }
      } else {
        full = owned
      }
    } else if let types = value("layer_types") as? [String], types.count == layers {
      full = 0
      for type in types {
        switch type {
        case "sliding_attention" where window != nil: sliding += 1
        case "linear_attention" where linearState != nil, "conv" where linearState != nil: state += 1
        default: full += 1
        }
      }
    } else if nemotronH, let blockTypes = value("layers_block_type") as? [String],
      blockTypes.count == layers,
      blockTypes.allSatisfy({ ["mamba", "attention", "moe", "mlp"].contains($0) }) {
      // Nemotron 3.5 Lightning (row 2009): only attention layers allocate KV caches and only mamba
      // layers allocate Mamba-2 recurrent states; moe and mlp blocks allocate no cache.
      full = 0
      for blockType in blockTypes {
        switch blockType {
        case "attention": full += 1
        case "mamba": if linearState != nil { state += 1 } else { full += 1 }
        case "moe", "mlp": break
        default: full += 1
        }
      }
    } else if nemotronH,
      let pattern = (value("hybrid_override_pattern") as? String)
        ?? (value("hybrid_override_pattern") as? [String])?.joined(),
      pattern.count == layers, pattern.allSatisfy({ "M*-E".contains($0) }) {
      full = 0
      for symbol in pattern {
        switch symbol {
        case "*": full += 1
        case "M": if linearState != nil { state += 1 } else { full += 1 }
        case "E", "-": break
        default: full += 1
        }
      }
    } else if isRaon1, let rda = value("rda_config") as? [String: Any],
      let rdaLayers = rda["rda_layers"] as? [Int],
      let mlaLayers = rda["mla_layers"] as? [Int],
      rdaLayers.count + mlaLayers.count == layers, linearState != nil {
      state = rdaLayers.count
      full = mlaLayers.count
    } else if let interval = integer("full_attention_interval"), interval > 0, interval <= layers {
      // The pinned hybrid constructors select full attention at completed intervals.
      full = layers / interval
      if linearState != nil { state = layers - full } else { full = layers }
    } else if (bailingHybridOrV3 || bailingMoeLinear),
      let groupSize = integer("layer_group_size"), groupSize > 1, groupSize <= layers, linearState != nil {
      // `modeling_bailing_moe_v3.py`, `bailing_hybrid.py`, and `bailing_moe_linear.py`:
      // the final layer of each `layer_group_size` group and any trailing remainder layers past
      // complete groups use global attention (MLA or GQA); all others use linear attention (KDA/GLA).
      let completeGroups = layers / groupSize
      full = completeGroups + (layers - completeGroups * groupSize)
      state = layers - full
    } else if window != nil, let pattern = integer("sliding_window_pattern"), pattern > 1 {
      // Gemma 3: every pattern-th layer is global; Laguna is dense-first (il % pattern == 0).
      if rawTopType == "laguna" || rawTextType == "laguna" {
        full = (0..<layers).filter { $0 % pattern == 0 }.count
      } else {
        full = layers / pattern
      }
      sliding = layers - full
    } else if window != nil, rawTopType == "laguna" || rawTextType == "laguna" {
      // Poolside Laguna S-2.1 / XS.2 (row 2985): period-4 dense-first (il % 4 == 0 full, else SWA).
      full = (0..<layers).filter { $0 % 4 == 0 }.count
      sliding = layers - full
    } else if window != nil, let pattern = value("sliding_window_pattern") as? String,
      !pattern.isEmpty, pattern.allSatisfy({ $0 == "L" || $0 == "G" }) {
      // EXAONE 4: a repeating string of local and global layers.
      let kinds = Array(pattern)
      full = (0..<layers).filter { kinds[$0 % kinds.count] == "G" }.count
      sliding = layers - full
    } else if window != nil, let pattern = value("hybrid_layer_pattern") as? [Int],
      pattern.count == layers, pattern.allSatisfy({ $0 == 0 || $0 == 1 }) {
      // Naive-N0.5: 0 is full-history attention (including its sparse indexer
      // layers), 1 is sliding-window. Both keep their own KV head counts.
      full = pattern.filter { $0 == 0 }.count
      sliding = layers - full
    } else if isPureRecurrent {
      full = 0
      sliding = 0
      state = layers
    } else if isRecurrentGemma {
      let rawBlocks = (value("block_types") as? [String]) ?? (value("_block_types") as? [String])
      let blockTypes = (rawBlocks?.isEmpty == false) ? rawBlocks! : ["recurrent", "recurrent", "attention"]
      full = 0
      sliding = 0
      state = 0
      for idx in 0..<layers {
        if blockTypes[idx % blockTypes.count] == "recurrent" {
          state += 1
        } else if window != nil {
          sliding += 1
        } else {
          full += 1
        }
      }
    } else if isOlmoHybrid && linearState != nil {
      // Default `olmo_hybrid.py` schedule when `layer_types` is omitted: every 4th layer (i % 4 == 3)
      // is full attention; all others are GatedDeltaNet linear attention.
      full = (0..<layers).filter { $0 % 4 == 3 }.count
      state = layers - full
    } else if isErnie55 {
      // Baidu ERNIE 5.5 Flash (`specs/ernie55-moe-architecture.md`):
      // compress_ratios[i] > 0 are HCA layers (sliding window + ratio-compressed latent pool);
      // compress_ratios[i] <= 0 (e.g. -2) are MLA-DSA layers (compressed MLA latent + Lightning Indexer).
      let ratios = value("compress_ratios") as? [Int] ?? Array(repeating: 128, count: layers)
      full = 0
      sliding = 0
      let hcaRowBytes = UInt64(headDim) * elementBytes
      for layerIdx in 0..<layers {
        let ratio = layerIdx < ratios.count ? ratios[layerIdx] : 128
        if ratio <= 0 {
          full += 1
        } else {
          sliding += 1
          poolBytes += hcaRowBytes / UInt64(ratio)
        }
      }
      let idxDim = integer("index_head_dim") ?? 128
      poolBytes += UInt64(full) * UInt64(idxDim) * elementBytes
    } else if window != nil, value("q_lora_rank") != nil,
      rawTopType == "deepseek_v4" || value("compress_ratios") is [Int] {
      let ratios = value("compress_ratios") as? [Int] ?? []
      // DeepSeek V4: every layer keeps a sliding local window over its latent
      // KV; compressor layers additionally grow pooled rows (one per ratio
      // tokens), and ratio-4 layers a second indexer pool.
      full = 0
      sliding = layers
      let rowBytes = UInt64(try positive("head_dim") * 2)
      let indexRowBytes = UInt64(try positive("index_head_dim") * 2)
      let schedule = (0..<layers).map { layer in
        layer < ratios.count ? ratios[layer] : NativeDeepseekV4Contract.defaultCompressRatio(layerIdx: layer, numLayers: layers)
      }
      if rawTopType == "deepseek_v4", let rope = integer("qk_rope_head_dim"),
        rope > 0, rope < headDim {
        v4Pool = V4Pool(ropeWidth: rope, indexWidth: Int(indexRowBytes / 2), ratios: schedule)
      }
      for ratio in schedule where ratio > 0 {
        poolBytes += rowBytes / UInt64(ratio)
        if ratio == 4 { poolBytes += indexRowBytes / UInt64(ratio) }
      }
    }
    // Dory's recurrent attention layers keep one cache per loop. Price the maximum loop count the
    // row supports (four) so a high-effort request is admitted at load time, while per-request
    // execution allocates only the active loop depth's owners (`A_i + P * A_r + A_o`).
    if config["model_type"] as? String == "dory", let types = value("layer_types") as? [String],
      types.count == layers, let nInput = integer("n_input_layers"),
      let nRecurrent = integer("n_recurrent_layers"),
      let nOutput = integer("n_output_layers"), nInput + nRecurrent + nOutput == layers {
      let maxLoops = max(4, integer("n_recurrent_loops") ?? 2)
      let counts = Self.doryVirtualLayerCounts(
        layerTypes: types, inputLayers: nInput, recurrentLayers: nRecurrent, outputLayers: nOutput,
        loops: maxLoops)
      full = counts.full
      sliding = counts.sliding
    }
    // Qwen3.8-Flash-Next (qwen4_exp): each sparse-attention layer also keeps one
    // raw 16-bit indexer key per token plus a derived pooled row per compress
    // ratio; a PLE host layer keeps a fixed dilated-convolution and token history
    // beside its recurrent state (specs/qwen4-exp-architecture.md).
    var pleStateShare: UInt64 = 0
    if config["model_type"] as? String == "qwen4_exp", let indexer = integer("indexer_head_dim"),
      (1...Self.maximumDimension).contains(indexer) {
      let ratio = UInt64(max(1, integer("indexer_compress_ratio") ?? 4))
      poolBytes += UInt64(full) * (UInt64(indexer) * 2 + UInt64(indexer) * 2 / ratio)
      if let pleLayers = value("ple_layer_ids") as? [Int], !pleLayers.isEmpty, state > 0 {
        let streams = UInt64(min(Self.maximumDimension, max(1, integer("hc_count") ?? 4)))
        let ngram = UInt64(min(64, max(1, integer("ngram_size") ?? 3)))
        let taps = UInt64(min(64, max(1, integer("ple_conv_kernel_size") ?? 4)) - 1)
        let host = taps * ngram * streams * UInt64(hidden) * 2 + (ngram - 1) * 4
        pleStateShare = (UInt64(pleLayers.count) * host + UInt64(state) - 1) / UInt64(state)
      }
    }
    var sharedLatent: UInt64?
    if isErnie55 {
      let dsaKvRank = integer("hybrid_mla_kv_lora_rank") ?? integer("kv_lora_rank") ?? 512
      let dsaRope = integer("hybrid_mla_qk_rope_head_dim") ?? integer("qk_rope_head_dim") ?? 64
      sharedLatent = UInt64(dsaKvRank + dsaRope) * elementBytes
    }
    if glm5Next, latent != nil, let rank = integer("kv_lora_rank"), let index = integer("index_head_dim"),
      (1...Self.maximumDimension).contains(rank), (1...Self.maximumDimension).contains(index) {
      // 16-bit latent row plus its 1-wide value stub, and the indexer's packed
      // [key, pool-gate score, validity] row.
      sharedLatent = UInt64(rank) * 2 + 2
      poolBytes += UInt64(full) * UInt64(2 * index + 1) * 2
    }
    let isHy4Flash = ["hy_v4_flash", "hy4_flash", "hunyuan_v4_flash"].contains(topModelType ?? "")
      || ["hy_v4_flash", "hy4_flash", "hunyuan_v4_flash"].contains(textModelType ?? "")
    if isHy4Flash, let rank = integer("kv_lora_rank"), let rope = integer("qk_rope_head_dim"),
      (1...Self.maximumDimension).contains(rank), (0...Self.maximumDimension).contains(rope) {
      // Hy4-Flash MLA cache (`hy_v4_flash.py` `KVCache`) stores compressed `c_kv` (`kv_lora_rank`)
      // plus shared `k_pe` (`qk_rope_head_dim`) per layer rather than uncompressed per-head K/V.
      // Sized by the cache element width (2 bytes here, 4 for a float32 cache) instead of a hardcoded 2.
      sharedLatent = UInt64(rank + rope) * elementBytes
      if let indexer = integer("compressed_indexer_head_dim"), (1...Self.maximumDimension).contains(indexer) {
        let ratio = UInt64(max(1, integer("compressed_indexer_compress_ratio") ?? 16))
        poolBytes += UInt64(full) * (UInt64(indexer) * 2 + UInt64(indexer) * 2 / ratio)
      }
    }
    if isRaon1 || bailingHybridOrV3, let rank = integer("kv_lora_rank"), let rope = integer("qk_rope_head_dim"),
      (1...Self.maximumDimension).contains(rank), (0...Self.maximumDimension).contains(rope) {
      // Raon-1 and Bailing V3 / hybrid absorbed MLA (`RaonMLA` / `BailingMLA`) store compressed
      // `kv_latent` (`kv_lora_rank`) plus shared `k_rope` (`qk_rope_head_dim`) per global layer.
      sharedLatent = UInt64(rank + rope) * elementBytes
    }
    if topModelType == "glm_moe_dsa" {
      let schedule = try NativeGlmDSAConfiguration.schedule(config, layers: layers)
      let dtype = (value("dtype") ?? value("torch_dtype")) as? String
      let width: UInt64 = ["float32", "fp32"].contains(dtype ?? "") ? 4 : 2
      sharedLatent = UInt64(try positive("kv_lora_rank") + positive("qk_rope_head_dim")) * width
      poolBytes += UInt64(schedule.filter { $0 == "full" }.count) * UInt64(try positive("index_head_dim")) * width
    }
    // Mistral 4 & Mistral Large 3 (row 3337): absorbed MLA stores `(kv_lora_rank + qk_rope_head_dim)`
    // per layer rather than per-head expanded K/V.
    if (isMistral4 || isMistralLarge3), let rank = integer("kv_lora_rank"), let rope = integer("qk_rope_head_dim"),
      (1...Self.maximumDimension).contains(rank), (0...Self.maximumDimension).contains(rope) {
      sharedLatent = UInt64(rank + rope) * elementBytes
    }
    // Mistral Large 4 (row 3337): shared KV latent caches across `Set(kv_source_layers)` plus
    // per-token DSA indexer keys on `"full"` indexer layers (`specs/orvlet-engine-mistral4-row3337.md`).
    if isMistralLarge4, let rank = integer("kv_lora_rank"), let rope = integer("qk_rope_head_dim"),
      (1...Self.maximumDimension).contains(rank), (0...Self.maximumDimension).contains(rope) {
      let kvSources: [Int]
      if let arr = value("kv_source_layers") as? [Int], arr.count == layers {
        kvSources = arr
      } else if let kvSharing = value("kv_sharing") as? [String: Any],
        let srcStr = kvSharing["source_layers_str"] as? String {
        let parsed = srcStr.split(separator: ",").compactMap { Int($0.trimmingCharacters(in: .whitespaces)) }
        kvSources = parsed.count == layers ? parsed : Array(0..<layers)
      } else {
        kvSources = Array(0..<layers)
      }
      full = max(1, Set(kvSources).count)
      sliding = 0
      sharedLatent = UInt64(rank + rope) * elementBytes
      let fullIndexers: Int
      if let types = value("indexer_types") as? [String], types.count == layers {
        fullIndexers = types.filter { $0 == "full" }.count
      } else if let dsa = value("dsa") as? [String: Any], let sharing = dsa["sharing"] as? String {
        let parts = sharing.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
        fullIndexers = parts.isEmpty ? layers : (0..<layers).filter { parts[$0 % parts.count] == "full" }.count
      } else {
        fullIndexers = layers
      }
      let dsaDict = value("dsa") as? [String: Any]
      let indexDim = integer("index_head_dim") ?? (dsaDict?["head_dim"] as? Int) ?? 128
      if (1...Self.maximumDimension).contains(indexDim) {
        poolBytes += UInt64(fullIndexers) * UInt64(indexDim) * elementBytes
      }
    }
    var effectiveWindow = window
    // Thinking Machines Inkling family (`specs/orvlet-engine-inkling-family.md`):
    // local_layer_ids (SWA) + global layers + per-layer causal short-convolution state, expanded across loop_config passes.
    if isInkling {
      let localSet: Set<Int>
      if let ids = value("local_layer_ids") as? [Int] {
        localSet = Set(ids)
      } else {
        localSet = Set((0..<layers).filter { ($0 + 1) % 6 != 0 })
      }
      var loopStart = 0, loopEnd = 0, loopPasses = 1
      if let loopCfg = value("loop_config") as? [String: Any] {
        loopStart = (loopCfg["core_start"] as? Int) ?? (loopCfg["loop_start"] as? Int) ?? 0
        loopEnd = (loopCfg["core_end"] as? Int) ?? (loopCfg["loop_end"] as? Int) ?? 0
        loopPasses = max(1, (loopCfg["num_passes"] as? Int) ?? (loopCfg["loop_count"] as? Int) ?? 1)
      }
      var logicalFull = 0, logicalSliding = 0
      for i in 0..<layers {
        let passes = (loopPasses > 1 && i >= loopStart && i < loopEnd) ? loopPasses : 1
        if localSet.contains(i) && effectiveWindow != nil {
          logicalSliding += passes
        } else {
          logicalFull += passes
        }
      }
      full = logicalFull
      sliding = logicalSliding
      state = logicalFull + logicalSliding
      let sconvK = max(2, integer("sconv_kernel_size") ?? 4)
      let maxKVH = max(kvHeads, integer("swa_num_key_value_heads") ?? kvHeads)
      let maxHD = max(headDim, integer("swa_head_dim") ?? headDim)
      linearState = UInt64(sconvK - 1) * UInt64(2 * maxKVH * maxHD + 2 * hidden) * 4
    }
    // SenseNova-Loop-9B (`specs/orvlet-engine-nov2026-models.md`): shared-weight looped hybrid
    // decoder where each pass owns independent KV / linear-attention cache slots.
    if isSenseNovaLoop, let types = value("layer_types") as? [String], types.count == layers {
      var multiplicity = Array(repeating: 1, count: layers)
      let loopEntries: [[String: Any]]
      if let single = value("loop_settings") as? [String: Any] {
        loopEntries = [single]
      } else if let arr = value("loop_settings") as? [[String: Any]] {
        loopEntries = arr
      } else {
        loopEntries = []
      }
      for entry in loopEntries {
        let start = (entry["start"] as? Int) ?? 0
        let end = (entry["end"] as? Int) ?? 0
        let evalCount = max(1, (entry["eval_count"] as? Int) ?? (entry["loop_count"] as? Int) ?? 1)
        if start >= 0, end > start, end <= layers {
          for idx in start..<end { multiplicity[idx] = max(multiplicity[idx], evalCount) }
        }
      }
      full = 0; sliding = 0; state = 0
      for (idx, type) in types.enumerated() {
        let m = multiplicity[idx]
        switch type {
        case "sliding_attention" where effectiveWindow != nil: sliding += m
        case "linear_attention" where linearState != nil: state += m
        default: full += m
        }
      }
    }
    // OVHaiLLM Olala (`specs/orvlet-engine-nov2026-models.md`): `layers_config` string of `M` (Mamba-3 MIMO) and `V`/`A` (Differential TPA).
    if isOlala, let cfg = value("layers_config") as? String, cfg.count == layers {
      let slw = integer("slw_wsize").flatMap { $0 > 0 && $0 <= Self.maximumDimension ? $0 : nil }
      if let slw { effectiveWindow = slw }
      full = 0; sliding = 0; state = 0
      for ch in cfg {
        switch ch {
        case "M", "m": state += 1
        case "V", "v": if effectiveWindow != nil { sliding += 1 } else { full += 1 }
        case "A", "a": full += 1
        default: full += 1
        }
      }
    }
    // IQuestLoopCoder (row 2987): loop_num=2 runs N global KV caches in Loop 1 plus N rotating
    // local-window caches (`loop_window_size`) in Loop 2.
    if config["model_type"] as? String == "iquestloopcoder" {
      let loopWindow = integer("loop_window_size").flatMap { $0 > 0 && $0 <= Self.maximumDimension ? $0 : nil } ?? 64
      full = layers
      sliding = layers
      effectiveWindow = loopWindow
    }
    // Llama 4 (row 3335): RoPE layers use chunked attention (`attention_chunk_size`, default 8192)
    // and NoPE layers use global full attention.
    let isLlama4 = rawTopType == "llama4"
    if isLlama4 {
      let chunkWindow = integer("attention_chunk_size")
        .flatMap { $0 > 0 && $0 <= Self.maximumDimension ? $0 : nil } ?? 8192
      effectiveWindow = chunkWindow
      if let noRope = value("no_rope_layers") as? [Int], noRope.count == layers {
        sliding = noRope.filter { $0 != 0 }.count
        full = layers - sliding
      } else {
        sliding = (0..<layers).filter { ($0 + 1) % 4 != 0 }.count
        full = layers - sliding
      }
    }
    // Mllama / Llama 3.2 Vision (row 3335): cross-attention layers hold fixed vision-token K/V;
    // only self-attention layers grow with text tokens.
    let isMllama = rawTopType == "mllama"
    if isMllama {
      let crossLayers = (value("cross_attention_layers") as? [Int])
        ?? [3, 8, 13, 18, 23, 28, 33, 38].filter { $0 < layers }
      let validCross = Set(crossLayers.filter { $0 >= 0 && $0 < layers }).count
      full = max(1, layers - validCross)
      sliding = 0
    }
    // Row 3340 long-tail schedules (`specs/orvlet-engine-longtail-llms.md`):
    // - afm7: only the first `num_layers - num_kv_reuse_layers` blocks own KV caches.
    // - nemotron_nas: count active attention blocks in `block_configs`.
    // - hrm_text: `num_layers_per_stack * H_cycles * (L_cycles + 1)` distinct KV cache slots.
    // - xing4_0: absorbed MLA stores `(kv_lora_rank + qk_rope_head_dim) * elementBytes` per layer.
    if isAfm7 {
      let reuse = max(0, min(layers - 1, integer("num_kv_reuse_layers") ?? 0))
      full = max(1, layers - reuse)
      sliding = 0
    }
    if isNemotronNAS, let blocks = value("block_configs") as? [[String: Any]], blocks.count == layers {
      var active = 0
      for block in blocks {
        let attn = block["attention"] as? [String: Any] ?? [:]
        if (attn["no_op"] as? Bool) != true && (attn["replace_with_linear"] as? Bool) != true {
          active += 1
        }
      }
      full = active
      sliding = 0
    }
    if isHrmText {
      let hCycles = max(1, integer("H_cycles") ?? 2)
      let lCycles = max(1, integer("L_cycles") ?? 3)
      let perStack = integer("num_layers_per_stack") ?? layers
      full = perStack * hCycles * (lCycles + 1)
      sliding = 0
    }
    if isXing40, let rank = integer("kv_lora_rank"), let rope = integer("qk_rope_head_dim"),
      (1...Self.maximumDimension).contains(rank), (0...Self.maximumDimension).contains(rope) {
      sharedLatent = UInt64(rank + rope) * elementBytes
    }
    let swaKVHeads = integer("swa_num_key_value_heads").flatMap { $0 > 0 ? $0 : nil }
    let swaHeadDim = integer("swa_head_dim").flatMap { $0 > 0 && $0 <= Self.maximumDimension ? $0 : nil }
    let isMiMoV2Flash = rawTopType == "mimo_v2_flash" || rawTextType == "mimo_v2_flash"
    let mimoValueHeadDim = isMiMoV2Flash
      ? integer("v_head_dim").flatMap { $0 > 0 && $0 <= Self.maximumDimension ? $0 : nil } : nil
    let mimoSlidingValueHeadDim = isMiMoV2Flash
      ? integer("swa_v_head_dim").flatMap { $0 > 0 && $0 <= Self.maximumDimension ? $0 : nil } : nil
    let effectiveKVHeads: Int
    let effectiveHeadDim: Int
    let effectiveSlidingKVHeads: Int?
    let effectiveSlidingHeadDim: Int?
    let effectiveValueHeadDim: Int?
    let effectiveSlidingValueHeadDim: Int?
    if isGemma4 {
      effectiveKVHeads = integer("num_global_key_value_heads")
        .flatMap { $0 > 0 && $0 <= Self.maximumDimension ? $0 : nil } ?? kvHeads
      effectiveHeadDim = integer("global_head_dim")
        .flatMap { $0 > 0 && $0 <= Self.maximumDimension ? $0 : nil } ?? headDim
      effectiveSlidingKVHeads = kvHeads
      effectiveSlidingHeadDim = headDim
      effectiveValueHeadDim = nil
      effectiveSlidingValueHeadDim = nil
    } else if isErnie55 {
      effectiveKVHeads = integer("hybrid_mla_num_attention_heads") ?? heads
      effectiveHeadDim = integer("hybrid_mla_qk_nope_head_dim").map {
        $0 + (integer("hybrid_mla_qk_rope_head_dim") ?? 64)
      } ?? headDim
      effectiveSlidingKVHeads = 1
      effectiveSlidingHeadDim = headDim
      effectiveValueHeadDim = integer("hybrid_mla_v_head_dim")
      effectiveSlidingValueHeadDim = headDim
    } else if isRecurrentGemma {
      effectiveKVHeads = 1
      effectiveHeadDim = headDim
      effectiveSlidingKVHeads = 1
      effectiveSlidingHeadDim = headDim
      effectiveValueHeadDim = nil
      effectiveSlidingValueHeadDim = nil
    } else {
      effectiveKVHeads = kvHeads
      effectiveHeadDim = headDim
      effectiveSlidingKVHeads = swaKVHeads
      effectiveSlidingHeadDim = swaHeadDim
      effectiveValueHeadDim = mimoValueHeadDim
      effectiveSlidingValueHeadDim = mimoSlidingValueHeadDim
    }
    self.init(
      layers: layers, fullAttentionLayers: full, slidingLayers: sliding,
      slidingWindow: sliding > 0 ? effectiveWindow ?? 0 : 0, stateLayers: state,
      stateBytesPerLayer: state > 0 ? linearState ?? 0 : 0, attentionHeads: heads, kvHeads: effectiveKVHeads,
      headDim: effectiveHeadDim, hiddenSize: hidden, latent: latent,
      slidingKVHeads: effectiveSlidingKVHeads, slidingHeadDim: effectiveSlidingHeadDim,
      valueHeadDim: effectiveValueHeadDim, slidingValueHeadDim: effectiveSlidingValueHeadDim,
      trainedContextTokens: context)
    self.compressedPoolBytesPerToken = poolBytes
    self.v4Pool = v4Pool
    self.stateBytesPerLayer += pleStateShare
    self.sharedLatentBytesPerLayer = sharedLatent
    if isMiMoV2Flash, value("add_full_attention_sink_bias") as? Bool == true { self.refusesQuantizedKV = true }
    if config["model_type"] as? String == "qwen4_exp" { self.refusesQuantizedKV = true }
    if topModelType == "glm_moe_dsa" { self.refusesQuantizedKV = true }
    if isInkling || isSenseNovaLoop || isOlala || isMaxwell || isHy4Flash || isRaon1 || isErnie55
      || isPureRecurrent || isRecurrentGemma || bailingHybridOrV3
      || isLlama4 || isMllama || isMistral4 || isMistralLarge3 || isMistralLarge4
      || isAfm7 || isNemotronNAS || isHrmText || isXing40 {
      self.refusesQuantizedKV = true
    }
    if isMaxwell { self.indexerKeyWidth = headDim }
    // Clover's preview reads clean 16-bit keys and values straight from its caches
    // (specs/orvlet-engine-clover-moe.md); the quantized adapters cannot serve that path.
    if config["model_type"] as? String == "clover_moe" { self.refusesQuantizedKV = true }
    // Dream / DiffuCoder runs full bidirectional diffusion with no autoregressive quantized KV cache
    // (specs/orvlet-engine-dream-diffusion-row-2988.md).
    if NativeDreamDiffusionContract.isDreamModelType(config["model_type"] as? String) {
      self.refusesQuantizedKV = true
    }
    // IQuestLoopCoder's Loop 2 attends over Loop 1's cached K/V without re-updating Loop 1's cache.
    if config["model_type"] as? String == "iquestloopcoder" { self.refusesQuantizedKV = true }
    if config["model_type"] as? String == "flint" {
      self.refusesQuantizedKV = true
      self.extendedContextTokens = context * 2
      let keyBits = integer("kv_key_bits") ?? 8, valueBits = integer("kv_value_bits") ?? 8, group = integer("kv_group_size") ?? 64
      if [4, 8].contains(keyBits), [4, 8].contains(valueBits), [32, 64, 128].contains(group), headDim % group == 0 {
        self.fixedFullAttentionKV = [keyBits, valueBits, group]
      }
    }
    if elementBytes != 2 { self.elementBytes = elementBytes }
  }

  /// Effective value head width for full-attention GQA/MHA layers (`v_head_dim ?? head_dim`).
  private var effectiveValueHeadDim: Int { valueHeadDim ?? headDim }

  /// Virtual full/sliding attention owner counts for a Dory configuration at `loops` recurrent
  /// passes (`A_i + loops * A_r + A_o`). Load admission passes `P_max` conservatively; per-request
  /// `LoopedExecutionSchedule` resolves the request's active `P`.
  static func doryVirtualLayerCounts(
    layerTypes: [String],
    inputLayers: Int,
    recurrentLayers: Int,
    outputLayers: Int,
    loops: Int
  ) -> (full: Int, sliding: Int, activeOwners: Int) {
    guard inputLayers + recurrentLayers + outputLayers == layerTypes.count, loops >= 1 else {
      return (0, 0, 0)
    }
    var virtualFull = 0
    var virtualSliding = 0
    for (index, type) in layerTypes.enumerated() {
      let multiplicity = (index >= inputLayers && index < inputLayers + recurrentLayers) ? loops : 1
      if type == "sliding_attention" {
        virtualSliding += multiplicity
      } else if type == "full_attention" {
        virtualFull += multiplicity
      }
    }
    return (virtualFull, virtualSliding, virtualFull + virtualSliding)
  }

  /// 16-bit key and value bytes one attention layer stores per token.
  var layerBytesPerToken: UInt64 {
    if let sharedLatentBytesPerLayer { return sharedLatentBytesPerLayer }
    if let latent {
      return 2 * UInt64(attentionHeads) * UInt64(latent.keyHeadDim + latent.valueHeadDim)
    }
    return cacheElementBytes * (UInt64(kvHeads) * UInt64(headDim + effectiveValueHeadDim) + UInt64(indexerKeyWidth ?? 0))
  }
  /// Windowed layers keep only their window of tokens, and may use a different
  /// KV head count or key/value head width than the full-history layers.
  var windowLayerBytesPerToken: UInt64 {
    guard slidingKVHeads != nil || slidingHeadDim != nil || slidingValueHeadDim != nil else { return layerBytesPerToken }
    let heads = slidingKVHeads ?? kvHeads
    let keyDim = slidingHeadDim ?? headDim
    let valDim = slidingValueHeadDim ?? valueHeadDim ?? keyDim
    return cacheElementBytes * UInt64(heads) * UInt64(keyDim + valDim)
  }
  /// 16-bit bytes per token of the layers that grow with every token: what
  /// the estimator has always called kvBytesPerToken.
  var kvBytesPerToken: UInt64 { UInt64(fullAttentionLayers) * layerBytesPerToken }

  /// The group the quantized attention kernel uses when a load does not name one: the smallest
  /// width among 32, 64 and 128 dividing the head, so an 8-bit cache keeps a half scale per 32
  /// values where the head allows it (row 2267). Nil when none divides; that cache stops the
  /// process on such a head, so quantization is not offered.
  var quantizationGroupSize: Int? {
    guard !latentAttention else { return nil }
    if refusesQuantizedKV == true { return nil }
    let valDim = effectiveValueHeadDim
    for group in [32, 64, 128] where headDim.isMultiple(of: group) && valDim.isMultiple(of: group) { return group }
    return nil
  }
  /// A requested group, or the default when none is named. A request that this model cannot group
  /// is nil, never silently replaced by a coarser width.
  func quantizationGroup(requested: Int?) -> Int? {
    guard let requested else { return quantizationGroupSize }
    guard [32, 64, 128].contains(requested), headDim.isMultiple(of: requested),
      effectiveValueHeadDim.isMultiple(of: requested)
    else { return nil }
    return requested
  }
  func supports(_ precision: KVCachePrecision) -> Bool {
    precision == .float16 || (quantizationGroupSize != nil && fullAttentionLayers > 0)
  }
  /// The next precision after `current` that this model supports and that
  /// costs less per token, scores included. Many query heads over a small
  /// cache can make a quantized cache cost more, so none is suggested then.
  func smallerPrecision(than current: KVCachePrecision) -> KVCachePrecision? {
    let now = cost(current).bytesPerToken
    return KVCachePrecision.allCases.drop { $0 != current }.dropFirst()
      .first { supports($0) && cost($0).bytesPerToken < now }
  }

  /// What a sequence's cache costs at this precision, with the attention scores
  /// a prefill chunk materializes when the fused kernel does not apply. Only
  /// full-attention caches are quantized; windows and recurrent state stay as
  /// the model keeps them. `groupSize` prices an explicit group; nil uses the
  /// model's default (32 where the head allows it), which is the conservative
  /// width for a coarser request because 32 carries the most metadata.
  func cost(_ precision: KVCachePrecision, groupSize: Int? = nil) -> KVCacheCost {
    // Sparse attention's temporary tiles are bounded by the turn's working-memory reserve.
    if indexerKeyWidth != nil { return KVCacheCost(bytesPerToken: kvBytesPerToken) }
    let layerBytes: UInt64
    let valDim = effectiveValueHeadDim
    if let fixed = fixedFullAttentionKV {
      func row(_ bits: Int, dim: Int) -> UInt64 {
        UInt64(dim * bits / 8) + UInt64(dim / fixed[2]) * 2 * cacheElementBytes
      }
      layerBytes = UInt64(kvHeads) * (row(fixed[0], dim: headDim) + row(fixed[1], dim: valDim))
    } else if let bits = precision.bits, let group = quantizationGroup(requested: groupSize) {
      // A scale and a bias per group, in the cached element type.
      func row(_ dim: Int) -> UInt64 { UInt64(dim * bits / 8) + UInt64(dim / group) * 2 * cacheElementBytes }
      layerBytes = UInt64(kvHeads) * (row(headDim) + row(valDim))
    } else {
      layerBytes = layerBytesPerToken
    }
    // Latent attention's keys and values differ in width, which the fused
    // kernel does not take either.
    let fused = latent == nil && valDim == headDim && Self.fusedPrefillHeadDims.contains(headDim)
    let chunk: Int? = fixedFullAttentionKV != nil ? nil : precision.bits != nil && quantizationGroup(requested: groupSize) != nil
      ? Self.quantizedPrefillChunkTokens
      : (fused ? nil : Self.prefillChunkTokens)
    // Scores and their softmax (16-bit, or the cached element type), for one layer's chunk at a time.
    let scores = chunk.map { 2 * cacheElementBytes * UInt64(attentionHeads) * UInt64($0) } ?? 0
    var cost = KVCacheCost(
      bytesPerToken: UInt64(fullAttentionLayers) * layerBytes + compressedPoolBytesPerToken)
    if fullAttentionLayers > 0 { cost.bytesPerToken += scores } else { cost.windowBytesPerToken += scores }
    // A prefill chunk dequantizes one layer's whole history at a time for the fused kernel.
    if fixedFullAttentionKV != nil, fullAttentionLayers > 0 { cost.bytesPerToken += layerBytesPerToken }
    if slidingLayers > 0 {
      cost.windowBytesPerToken += UInt64(slidingLayers) * windowLayerBytesPerToken
      cost.windowTokens = slidingWindow + Self.prefillChunkTokens
    } else if fullAttentionLayers == 0 {
      cost.windowTokens = Self.prefillChunkTokens
    }
    cost.fixedBytes = UInt64(stateLayers) * stateBytesPerLayer
    return cost
  }

  /// Whether this checkpoint geometry supports an explicit asymmetric KV precision
  /// (GQA/MHA asymmetric KV or SnapMLA latent quantization with FP16 RoPE preservation).
  func supports(_ asymmetric: AsymmetricKVPrecision) -> Bool {
    guard asymmetric.isValid else { return false }
    if asymmetric.isFullPrecision { return true }
    if let v4Pool {
      let rank = headDim - v4Pool.ropeWidth
      return rank > 0 && asymmetric.valueBits < 16
        && (asymmetric.valueQuantMode == .turboQuant || rank.isMultiple(of: asymmetric.groupSize))
    }
    if refusesQuantizedKV == true || fullAttentionLayers <= 0 { return false }
    if let latent {
      guard let loraRank = latent.kvLoraRank, loraRank > 0, (latent.qkRopeHeadDim ?? 0) >= 0 else {
        return false
      }
      if asymmetric.valueBits < 16 && asymmetric.valueQuantMode == .affine {
        return loraRank.isMultiple(of: asymmetric.groupSize)
      }
      return true
    }
    let valDim = effectiveValueHeadDim
    let needsKeyGroup = asymmetric.keyBits < 16
    let needsValueGroup = asymmetric.valueBits < 16 && asymmetric.valueQuantMode == .affine
    if needsKeyGroup && !headDim.isMultiple(of: asymmetric.groupSize) { return false }
    if needsValueGroup && !valDim.isMultiple(of: asymmetric.groupSize) { return false }
    return headDim > 0 && valDim > 0
  }

  /// Exact per-layer per-token KV storage bytes under `asymmetric` precision.
  /// For MLA checkpoints with `kvLoraRank` and `qkRopeHeadDim`, prices SnapMLA (unquantized FP16/BF16
  /// RoPE keys plus quantized compressed latent `c_kv`).
  func asymmetricLayerBytesPerToken(_ asymmetric: AsymmetricKVPrecision) -> UInt64 {
    if indexerKeyWidth != nil { return layerBytesPerToken }
    let valDim = effectiveValueHeadDim
    if let fixed = fixedFullAttentionKV {
      func row(_ bits: Int, dim: Int) -> UInt64 {
        UInt64(dim * bits / 8) + UInt64(dim / fixed[2]) * 2 * cacheElementBytes
      }
      return UInt64(kvHeads) * (row(fixed[0], dim: headDim) + row(fixed[1], dim: valDim))
    }
    if let latent, let loraRank = latent.kvLoraRank, let ropeDim = latent.qkRopeHeadDim {
      return UInt64(asymmetric.snapMLALayerBytesPerToken(
        kvLoraRank: loraRank, qkRopeHeadDim: ropeDim, elementBytes: Int(cacheElementBytes)))
    }
    if let sharedLatentBytesPerLayer { return sharedLatentBytesPerLayer }
    if valDim != headDim {
      let keyBytes = AsymmetricKVPrecision.vectorBytes(
        dim: headDim, bits: asymmetric.keyBits, mode: .affine,
        groupSize: asymmetric.groupSize, elementBytes: Int(cacheElementBytes))
      let valueBytes = AsymmetricKVPrecision.vectorBytes(
        dim: valDim, bits: asymmetric.valueBits, mode: asymmetric.valueQuantMode,
        groupSize: asymmetric.groupSize, elementBytes: Int(cacheElementBytes))
      return UInt64(kvHeads) * UInt64(keyBytes + valueBytes)
    }
    return UInt64(asymmetric.layerBytesPerToken(
      kvHeads: kvHeads, headDim: headDim, elementBytes: Int(cacheElementBytes)))
  }

  /// Exact full-attention KV bytes per token across all full-attention layers under `asymmetric` precision.
  func kvBytesPerToken(_ asymmetric: AsymmetricKVPrecision) -> UInt64 {
    if let pool = v4Pool, !asymmetric.isFullPrecision {
      let bytes = UInt64(asymmetric.snapMLALayerBytesPerToken(kvLoraRank: headDim - pool.ropeWidth,
        qkRopeHeadDim: pool.ropeWidth, elementBytes: 2))
      return pool.ratios.filter { $0 > 0 }.reduce(0) { total, ratio in
        let rows = bytes + (ratio == 4 ? UInt64(pool.indexWidth * 2) : 0)
        return total + (rows + UInt64(ratio - 1)) / UInt64(ratio)
      }
    }
    return UInt64(fullAttentionLayers) * asymmetricLayerBytesPerToken(asymmetric) + compressedPoolBytesPerToken
  }

  /// Exact full-attention KV bytes per token resolved from a `NativeLoadProfile`.
  func kvBytesPerToken(profile: NativeLoadProfile) -> UInt64 {
    if let explicit = profile.explicitAsymmetricKVPrecision {
      return kvBytesPerToken(explicit)
    }
    if profile.kvCacheMode == .turboQuantBalanced {
      return kvBytesPerToken(.q8kTurbo3v)
    }
    return kvBytesPerToken(profile.effectiveAsymmetricKVPrecision)
  }

  /// Full cache cost under explicit asymmetric KV precision (including SnapMLA when `latent` declares
  /// `kvLoraRank` + `qkRopeHeadDim`), preserving sliding-window and recurrent state accounting.
  func cost(_ asymmetric: AsymmetricKVPrecision) -> KVCacheCost {
    if let pool = v4Pool, !asymmetric.isFullPrecision {
      // Keep the native window and temporary score allowance. One layer also reconstructs its
      // complete attendable pool, while all other layers retain only their stored rows.
      var result = cost(KVCachePrecision.float16)
      result.bytesPerToken = kvBytesPerToken(asymmetric)
      if let ratio = pool.ratios.filter({ $0 > 0 }).min() {
        result.bytesPerToken += UInt64((headDim * 2 + ratio - 1) / ratio)
      }
      return result
    }
    if indexerKeyWidth != nil { return KVCacheCost(bytesPerToken: kvBytesPerToken) }
    let layerBytes = asymmetricLayerBytesPerToken(asymmetric)
    let fused = latent == nil && Self.fusedPrefillHeadDims.contains(headDim)
    let quantized = !asymmetric.isFullPrecision
    let chunk: Int? = fixedFullAttentionKV != nil ? nil
      : (quantized ? Self.quantizedPrefillChunkTokens : (fused ? nil : Self.prefillChunkTokens))
    let scores = chunk.map { 2 * cacheElementBytes * UInt64(attentionHeads) * UInt64($0) } ?? 0
    var cost = KVCacheCost(
      bytesPerToken: UInt64(fullAttentionLayers) * layerBytes + compressedPoolBytesPerToken)
    if fullAttentionLayers > 0 { cost.bytesPerToken += scores } else { cost.windowBytesPerToken += scores }
    if fixedFullAttentionKV != nil, fullAttentionLayers > 0 { cost.bytesPerToken += layerBytesPerToken }
    if slidingLayers > 0 {
      cost.windowBytesPerToken += UInt64(slidingLayers) * windowLayerBytesPerToken
      cost.windowTokens = slidingWindow + Self.prefillChunkTokens
    } else if fullAttentionLayers == 0 {
      cost.windowTokens = Self.prefillChunkTokens
    }
    cost.fixedBytes = UInt64(stateLayers) * stateBytesPerLayer
    return cost
  }

  /// Full cache cost resolved from a `NativeLoadProfile` (honoring explicit asymmetric KV when set,
  /// otherwise preserving legacy symmetric `cost(profile.kvPrecision, groupSize:)`).
  func cost(profile: NativeLoadProfile) -> KVCacheCost {
    if let explicit = profile.explicitAsymmetricKVPrecision {
      return cost(explicit)
    }
    if profile.kvCacheMode == .turboQuantBalanced {
      return cost(.q8kTurbo3v)
    }
    return cost(profile.kvPrecision, groupSize: profile.kvGroupSize)
  }
}

/// The caches a loaded model actually builds, one per leaf, as the runtime
/// reports them (KVCacheStatus). Measured after load, it decides the layer kinds
/// in place of a list of trusted architectures.
struct KVCacheTopology: Codable, Equatable, Sendable {
  enum Layer: Codable, Equatable, Sendable {
    /// Grows with every token.
    case attention
    /// Stops growing at a window of tokens.
    case window(Int)
    /// A fixed recurrent or convolutional state.
    case state
  }
  var layers: [Layer]
}

extension KVCacheGeometry {
  /// This geometry with the loaded model's own layer kinds. The config still
  /// supplies the widths; a recurrent state it does not describe is bounded by
  /// a hidden-size-squared 32-bit matrix per layer, which is larger than the
  /// Mamba, GatedDeltaNet and short-convolution states the runtime keeps.
  func reconciled(with topology: KVCacheTopology) -> KVCacheGeometry {
    var reconciled = self
    reconciled.fullAttentionLayers = topology.layers.filter { $0 == .attention }.count
    var windows: [Int] = []
    for case .window(let size) in topology.layers { windows.append(size) }
    reconciled.slidingLayers = windows.count
    reconciled.slidingWindow = windows.max() ?? 0
    reconciled.stateLayers = topology.layers.filter { $0 == .state }.count
    if reconciled.stateLayers > 0 && stateBytesPerLayer == 0 {
      reconciled.stateBytesPerLayer = 4 * UInt64(max(hiddenSize, 1)) * UInt64(max(hiddenSize, 1))
    }
    return reconciled
  }
}

/// One adapter of a stack and its weight (specs/train-and-export.md, "Stacked adapters").
struct NativeAdapterWeight: Codable, Equatable, Hashable, Sendable {
  let id: String
  var weight: Double = 1

  init(id: String, weight: Double = 1) { self.id = id; self.weight = weight }
  init(from decoder: any Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    id = try container.decode(String.self, forKey: .id)
    weight = try container.decodeIfPresent(Double.self, forKey: .weight) ?? 1
  }

  /// The first problem with a stack, or nil.
  static func problem(_ stack: [NativeAdapterWeight]) -> String? {
    guard (1...EngineAdapterStack.maximumCount).contains(stack.count) else {
      return "adapters lists 1 to \(EngineAdapterStack.maximumCount) adapters."
    }
    if let bad = stack.first(where: { !EngineResolvedAdapter.validID($0.id) }) {
      return "The adapter id '\(bad.id)' is not 1 to 64 lowercase letters, digits and '-'."
    }
    guard Set(stack.map(\.id)).count == stack.count else { return "adapters names an adapter twice." }
    guard stack.allSatisfy({ $0.weight.isFinite && EngineAdapterStack.weightRange.contains($0.weight) }) else {
      return "An adapter's weight must be from -4 to 4."
    }
    return nil
  }
}

/// Flash attention for a loaded model: `auto` lets llama.cpp choose per device (GGUF); MLX always
/// uses its fused kernel, so `off` is refused there.
enum NativeFlashAttention: String, Codable, Sendable, CaseIterable {
  case auto, on, off

  var llamaType: Int32 {
    switch self {
    case .auto: return -1
    case .off: return 0
    case .on: return 1
    }
  }
}

/// The attention kernel a loaded GGUF model's contexts actually run (specs/metal-flash-attention-toggle.md),
/// observed in an executed one-token graph rather than inferred from the setting. `kernel` is `metal`
/// (fused flash attention on Metal), `cpu` (fused, computed by the CPU backend because Metal does not
/// support it or the attention was placed there), `mixed`, `unfused` (separate matrix multiply and
/// softmax) or `none` (no attention). `metalCapableNodes` counts the fused nodes the Metal device
/// supports and `metalSupported` says whether it supports every one, so a `cpu` or `mixed` kernel can
/// name its reason, including partial support; both nil without fused nodes or a Metal device.
struct NativeAttentionKernel: Codable, Sendable, Equatable {
  let kernel: String
  let fusedNodes: Int
  let headDim: Int?
  var metalSupported: Bool? = nil
  var metalCapableNodes: Int? = nil

  init(kernel: String, fusedNodes: Int, headDim: Int?, metalSupported: Bool? = nil, metalCapableNodes: Int? = nil) {
    self.kernel = kernel; self.fusedNodes = fusedNodes; self.headDim = headDim
    self.metalSupported = metalSupported; self.metalCapableNodes = metalCapableNodes
  }

  /// Classifies the probe's node counts (lab_gguf_probe_attention).
  init?(probe json: [String: Any]) {
    func int(_ key: String) -> Int? { (json[key] as? NSNumber)?.intValue }
    guard let fused = int("fusedNodes"), let metal = int("metalNodes"), let cpu = int("cpuNodes") else { return nil }
    let other = int("otherNodes") ?? 0
    let head = int("headDim").flatMap { $0 > 0 ? $0 : nil }
    if fused == 0 {
      kernel = (json["recurrent"] as? Bool) == true ? "none" : "unfused"
    } else if metal == fused {
      kernel = "metal"
    } else if cpu == fused {
      kernel = "cpu"
    } else {
      kernel = other == fused ? "other" : "mixed"
    }
    fusedNodes = fused; headDim = head
    if fused > 0, let capable = int("metalCapableNodes"), capable >= 0, capable <= fused {
      metalCapableNodes = capable; metalSupported = capable == fused
    }
  }
}

/// How long a context the loaded model is given.
enum NativeContextChoice: Codable, Equatable, Hashable, Sendable {
  /// The longest that fits the memory free at load, up to the trained window.
  case automatic
  case tokens(Int)
}

/// The context a load settled on, and what it was measured against.
struct NativeContextFit: Codable, Equatable, Sendable {
  /// The ceiling every turn is admitted under.
  let contextTokens: Int
  /// The longest context that fit the memory free at load.
  let fittingTokens: Int
  let trainedTokens: Int
  let requested: NativeContextChoice
  /// What the weights, working memory and a full context's cache need.
  let neededBytes: UInt64
  /// What the app's budget had free for this model at load.
  let availableBytes: UInt64
  /// What macOS reported it could reclaim at load, when measured.
  var systemReclaimableBytes: UInt64? = nil
  /// Row 2607: the prefill step this load runs with, chosen so the requested context fits.
  /// Reported to the app with the loaded model; nil only for a fit settled without phase pricing.
  var prefillStepTokens: Int? = nil

  /// Less than this is not offered automatically: a chat needs room to hold a
  /// conversation and a response.
  static let minimumAutomaticTokens = 4096
  static let stepTokens = 1024

  /// Settle a load's context. `availableBytes` is what the budget has for the
  /// model's working memory and cache once its weights are resident.
  static func choose(
    requested: NativeContextChoice, trainedTokens: Int, cache: KVCacheCost,
    workingBytes: UInt64, availableBytes: UInt64, ceilingTokens: Int? = nil,
    parallel: Int = 1, perStreamCache: KVCacheCost? = nil, perStreamWorkingBytes: UInt64? = nil
  ) throws -> Self {
    let trained = max(1, trainedTokens)
    // A confirmed extended context raises the ceiling an explicit request may reach; Automatic never goes past the trained window.
    let ceiling = max(trained, ceilingTokens ?? trained)
    let room = availableBytes > workingBytes ? availableBytes - workingBytes : 0
    let plan = NativeTurnAdmissionPlan(cache: cache, contextTokens: ceiling, maximumTokens: 0)
    let fitting = try plan.tokensFitting(bytes: room, held: 0)
    let rounded = fitting >= trained ? min(fitting, trained) : fitting / stepTokens * stepTokens
    let wanted: Int
    switch requested {
    case .automatic: wanted = rounded
    case .tokens(let tokens): wanted = min(max(1, tokens), ceiling)
    }
    let needed = try cache.bytes(tokens: wanted).addingReportingOverflow(workingBytes)
    let fit = Self(
      contextTokens: wanted, fittingTokens: rounded, trainedTokens: trained, requested: requested,
      neededBytes: needed.overflow ? .max : needed.partialValue, availableBytes: availableBytes)
    let streams = max(1, parallel)
    let minimum = min(minimumAutomaticTokens, trained)
    if requested == .automatic && rounded < minimum {
      let least = try cache.bytes(tokens: minimum).addingReportingOverflow(workingBytes)
      let parallelHint = streams > 1 ? " reduce parallel streams below \(streams)," : ""
      throw CoreFailure(
        code: "resource_pressure",
        message: "Only \(rounded) tokens of context fit the \(NativeMemoryShortfall.format(availableBytes)) free for this model once its weights are loaded; a chat needs at least \(minimum) tokens, which take \(NativeMemoryShortfall.format(least.overflow ? .max : least.partialValue)). Unload another model,\(parallelHint) choose a smaller key/value cache, or a smaller model.")
    }
    if case .tokens = requested, wanted > fitting {
      if streams > 1 {
        let singleStreamBytes: UInt64
        if let perStreamCache, let perStreamWorkingBytes {
          let single = try perStreamCache.bytes(tokens: wanted).addingReportingOverflow(perStreamWorkingBytes)
          singleStreamBytes = single.overflow ? .max : single.partialValue
        } else {
          singleStreamBytes = fit.neededBytes / UInt64(streams)
        }
        let maxStreams = singleStreamBytes > 0 ? Int(min(UInt64(streams - 1), availableBytes / singleStreamBytes)) : 0
        let streamSuggestion = maxStreams >= 1
          ? ", or up to \(maxStreams) parallel stream\(maxStreams == 1 ? "" : "s") at \(wanted) tokens"
          : ""
        throw CoreFailure(
          code: "resource_pressure",
          message: "A \(wanted)-token context across \(streams) parallel streams needs \(NativeMemoryShortfall.format(fit.neededBytes)) with the weights loaded, and \(NativeMemoryShortfall.format(availableBytes)) is free. Up to \(rounded) tokens fit at \(streams) parallel streams\(streamSuggestion); choose fewer streams, a shorter context, or Automatic.")
      }
      throw CoreFailure(
        code: "resource_pressure",
        message: "A \(wanted)-token context needs \(NativeMemoryShortfall.format(fit.neededBytes)) with the weights loaded, and \(NativeMemoryShortfall.format(availableBytes)) is free. Up to \(rounded) tokens fit now; choose Automatic or a shorter context.")
    }
    return fit
  }

  /// Row 2607: settle a load at the largest prefill step whose working memory lets the requested
  /// context fit. Each step is priced by the caller; the first fit wins and records its step.
  /// When every step refuses, the refusal from the smallest step is thrown (it names the longest
  /// context that fits now).
  static func chooseFitting(
    requested: NativeContextChoice, trainedTokens: Int, cache: KVCacheCost,
    chunks: [Int], workingBytes: (Int) throws -> UInt64, availableBytes: UInt64,
    ceilingTokens: Int? = nil, parallel: Int = 1, perStreamCache: KVCacheCost? = nil,
    perStreamWorkingBytes: ((Int) throws -> UInt64)? = nil
  ) throws -> Self {
    var lastFailure: CoreFailure?
    for (index, chunk) in chunks.enumerated() {
      do {
        var fit = try choose(
          requested: requested, trainedTokens: trainedTokens, cache: cache,
          workingBytes: try workingBytes(chunk), availableBytes: availableBytes,
          ceilingTokens: ceilingTokens, parallel: parallel, perStreamCache: perStreamCache,
          perStreamWorkingBytes: try perStreamWorkingBytes?(chunk))
        fit.prefillStepTokens = chunk
        return fit
      } catch let failure as CoreFailure where failure.code == "resource_pressure"
        && index < chunks.count - 1 {
        lastFailure = failure
      }
    }
    throw lastFailure ?? CoreFailure(
      code: "resource_pressure",
      message: "This model's context does not fit the current memory budget.")
  }
}

/// Memory macOS can hand to a new allocation without swapping: free pages, and
/// the inactive, purgeable and speculative pages it reclaims first. Free pages
/// alone are small by design on macOS and understate it.
///
/// Active file-backed pages are clean page cache that macOS drops without
/// writing anything (right after an engine exits, most of a mapped model sits
/// there, and a reload maps those same pages again). `active + inactive +
/// speculative = file-backed + anonymous`, so `file-backed - inactive -
/// speculative` is a lower bound for them; that bound, less
/// `activeFileMarginBytes`, is added. Compressed and other anonymous memory is
/// never counted beyond what the inactive queue already held, so the estimate
/// is never lower than without this term.
enum UnifiedMemoryPages {
  static let activeFileMarginBytes: UInt64 = 2 << 30

  static func reclaimableBytes(
    free: UInt64, inactive: UInt64, purgeable: UInt64, speculative: UInt64,
    fileBacked: UInt64 = 0, pageSize: UInt64
  ) -> UInt64 {
    func add(_ values: [UInt64]) -> UInt64 {
      values.reduce(UInt64(0)) { total, next in
        let sum = total.addingReportingOverflow(next)
        return sum.overflow ? .max : sum.partialValue
      }
    }
    func bytes(_ pages: UInt64) -> UInt64 {
      let product = pages.multipliedReportingOverflow(by: pageSize)
      return product.overflow ? .max : product.partialValue
    }
    let base = bytes(add([free, inactive, purgeable, speculative]))
    let queued = add([inactive, speculative])
    let activeFile = fileBacked > queued ? bytes(fileBacked - queued) : 0
    let extra = activeFile > activeFileMarginBytes ? activeFile - activeFileMarginBytes : 0
    return add([base, extra])
  }
}

/// The text one model call is rendered from, and how many messages and tool
/// definitions the chat template wraps around it.
struct NativeTurnText: Sendable, Equatable {
  let text: String
  let messages: Int
  let tools: Int

  init(text: String, messages: Int, tools: Int) {
    self.text = text; self.messages = messages; self.tools = tools
  }

  /// One message per non-empty part, joined as the template would separate them.
  init(parts: [String], tools: [String] = []) {
    let messages = parts.filter { !$0.isEmpty }
    text = (messages + tools).joined(separator: "\n")
    self.messages = messages.count
    self.tools = tools.count
  }
}

/// How one native MLX turn is admitted to the memory budget.
///
/// A turn's key/value cache holds the tokens of the model call in flight: the
/// rendered prompt (instructions, history, tool definitions and every tool
/// result so far) plus the response that call may still write. That is what is
/// reserved, and it grows call by call through a tool loop. The model's window
/// is only the ceiling. Reserving the whole window on every turn refused every
/// generation of common models on 16 to 24 GB Macs: Qwen3-8B asked for 8.1 GiB
/// to answer "hi", on top of its weights.
struct NativeTurnAdmissionPlan: Equatable, Sendable {
  /// What the cache, and the attention working memory that grows with it,
  /// costs at a number of tokens.
  let cache: KVCacheCost
  /// The most tokens one model call may hold.
  let contextTokens: Int
  /// The response limit of every model call in the turn.
  let maximumTokens: Int
  /// Whether the caller clamps the response to what the window leaves after
  /// the prompt (the local API does) rather than refusing a longer request.
  var clampsResponse = false

  /// Working memory of a forward pass (activations, logits, sampling), which
  /// does not grow with the context. Reserved once, before the first call.
  static let scratchBytes: UInt64 = 2 << 30
  static let overheadBytes: UInt64 = 512 << 20
  /// Chat-template tokens around each message: role markers and separators,
  /// and the wrapper a tool call or tool result is rendered in.
  static let templateTokensPerMessage = 16
  /// The wrapper each tool definition is rendered in.
  static let templateTokensPerTool = 32
  /// Template text that does not depend on the messages: a tool-aware
  /// preamble, a date line, the generation prompt and an empty think block.
  static let templateTokensPerCall = 512
  /// The cache reservation grows in steps, so a tool loop reserves a handful
  /// of times rather than once per call.
  static let growthStepTokens = 1024

  init(cache: KVCacheCost, contextTokens: Int, maximumTokens: Int, clampsResponse: Bool = false) {
    self.cache = cache; self.contextTokens = contextTokens
    self.maximumTokens = maximumTokens; self.clampsResponse = clampsResponse
  }
  /// A plan whose whole cache grows by the same bytes with every token.
  init(kvBytesPerToken: UInt64, contextTokens: Int, maximumTokens: Int, clampsResponse: Bool = false) {
    self.init(
      cache: KVCacheCost(bytesPerToken: kvBytesPerToken), contextTokens: contextTokens,
      maximumTokens: maximumTokens, clampsResponse: clampsResponse)
  }

  /// Working memory and overhead, reserved once per turn.
  static var workingBytes: UInt64 { scratchBytes + overheadBytes }

  /// What is reserved before the first model call.
  var baseEstimate: NativeMemoryEstimate {
    NativeMemoryEstimate(scratchBytes: Self.scratchBytes, overheadBytes: Self.overheadBytes)
  }

  /// Tokens one model call can hold: its rendered prompt and its response.
  func callTokens(textTokens: Int, messages: Int, tools: Int) -> Int {
    let parts = [
      max(0, textTokens), Self.templateTokensPerCall,
      max(0, messages).multipliedReportingOverflow(by: Self.templateTokensPerMessage).partialValue,
      max(0, tools).multipliedReportingOverflow(by: Self.templateTokensPerTool).partialValue,
      max(0, maximumTokens),
    ]
    return parts.reduce(0) { total, next in
      let sum = total.addingReportingOverflow(next)
      return sum.overflow ? Int.max : sum.partialValue
    }
  }

  /// An upper bound on a text's tokens that needs no tokenizer: an ordinary
  /// token covers at least one byte of the text it encodes. Used only to skip
  /// counting when what is held already covers the bound.
  static func textTokenBound(utf8Bytes: Int) -> Int { max(0, utf8Bytes) }

  /// Refuse a call whose own text and response cannot fit the window, whatever
  /// the template adds. Nearer the edge the model's own prompt check decides,
  /// with the exact rendered count. A clamped response needs only one token.
  func refusal(textTokens: Int) -> CoreFailure? {
    let response = clampsResponse ? 1 : max(0, maximumTokens)
    let needed = max(0, textTokens).addingReportingOverflow(response)
    guard needed.overflow || needed.partialValue > contextTokens else { return nil }
    if clampsResponse {
      return CoreFailure(
        code: "context_too_large",
        message: "The conversation and tool schemas use at least \(textTokens) tokens of this model's \(contextTokens)-token window, leaving no room for a response. Shorten them; tool history was not discarded.",
        promptTokens: max(0, textTokens), contextTokens: contextTokens)
    }
    return CoreFailure(
      code: "context_too_large",
      message: "This turn holds at least \(textTokens) tokens of text plus \(maximumTokens) for the response, and the model holds \(contextTokens). Shorten the conversation or lower the response limit.",
      promptTokens: needed.overflow ? Int.max : needed.partialValue, contextTokens: contextTokens)
  }

  /// The cache to add so the turn covers `tokens`, or nil when the `held`
  /// reservation already does. Rounded up to a step and never past the window:
  /// the cache cannot hold more than the model attends to.
  func growth(covering tokens: Int, held: Int) throws -> (tokens: Int, estimate: NativeMemoryEstimate)? {
    let step = Self.growthStepTokens
    let wanted = min(contextTokens, max(0, tokens))
    let rounded = wanted > contextTokens - step ? contextTokens : (wanted + step - 1) / step * step
    let target = min(contextTokens, rounded)
    guard target > held else { return nil }
    let added = try cacheBytes(tokens: target) - cacheBytes(tokens: max(0, held))
    return (target, NativeMemoryEstimate(cacheBytes: added))
  }

  /// The whole turn's reservation if one call held `tokens`: what `baseEstimate`
  /// and every growth up to `tokens` add up to.
  func estimate(tokens: Int) throws -> NativeMemoryEstimate {
    var estimate = baseEstimate
    if let growth = try growth(covering: tokens, held: 0) {
      estimate.cacheBytes = growth.estimate.cacheBytes
    }
    return estimate
  }

  /// The most tokens `held` can grow to within `bytes` more cache.
  func tokensFitting(bytes: UInt64, held: Int) throws -> Int {
    let base = try cacheBytes(tokens: held)
    var low = max(0, held), high = contextTokens
    while low < high {
      let middle = low + (high - low + 1) / 2
      let (added, overflow) = try cacheBytes(tokens: middle).subtractingReportingOverflow(base)
      if !overflow && added <= bytes { low = middle } else { high = middle - 1 }
    }
    return low
  }

  private func cacheBytes(tokens: Int) throws -> UInt64 {
    try cache.bytes(tokens: max(0, tokens))
  }
}

extension NativeTurnAdmissionPlan {
  /// What would let a refused call fit `availableBytes` more cache: a response
  /// limit that fits, or a smaller cache, or a shorter conversation.
  func advice(
    tokens: Int, held: Int, availableBytes: UInt64, smallerPrecision: KVCachePrecision?, runningStreams: Int = 0
  ) throws -> String {
    let prompt = max(0, tokens - maximumTokens)
    let fitting = try tokensFitting(bytes: availableBytes, held: held)
    let response = fitting - prompt
    var parts: [String] = []
    if response >= 1 && response < maximumTokens {
      parts.append("A response limit of \(response) tokens would fit.")
    } else {
      parts.append("Shorten the conversation, or unload another model.")
    }
    // Other streams hold their own caches in the same budget (row 2974): name the two ways out the user controls.
    if runningStreams > 0 {
      let context = max(0, fitting)
      parts.append(
        "\(runningStreams) other \(runningStreams == 1 ? "stream is" : "streams are") running; "
          + "run fewer streams at once"
          + (context > 0 ? ", or shorten this one to about \(context) tokens of context." : "."))
    }
    if let smallerPrecision {
      parts.append("Loading the model with the \(smallerPrecision.label) key/value cache setting stores each token in less memory.")
    }
    return parts.joined(separator: " ")
  }
}

/// What a refused reservation reports: how much it asked for and how much of
/// the app's budget was free, which the generic "does not fit" never said.
enum NativeMemoryShortfall {
  static func message(
    requestedBytes: UInt64, availableBytes: UInt64, budgetBytes: UInt64, advice: String? = nil
  ) -> String {
    "This needs \(format(requestedBytes)) of memory, and \(format(availableBytes)) of the app's \(format(budgetBytes)) budget is free."
      + (advice.map { " " + $0 } ?? " Unload another model or reduce the workload.")
  }
  /// Binary gigabytes with one decimal, as macOS reports memory.
  static func format(_ bytes: UInt64) -> String {
    let gib = Double(bytes) / Double(1 << 30)
    return gib >= 1 ? String(format: "%.1f GB", gib) : String(format: "%.0f MB", Double(bytes) / Double(1 << 20))
  }
}

/// Honest memory fit verdict for a model variant against a Mac's `NativeMemoryBudget`.
/// When the selected variant exceeds the budget, names the largest quantization/variant that fits
/// (or states clearly that no listed variant fits), with exact memory figures
/// (specs/orvlet-engine-dream-diffusion-row-2988.md).
enum NativeModelFitVerdict {
  struct QuantVariant: Codable, Equatable, Sendable {
    let label: String
    let weightsBytes: UInt64
  }

  enum Status: String, Codable, Equatable, Sendable {
    case fits
    case tooLarge = "too_large"
  }

  struct Verdict: Codable, Equatable, Sendable {
    let modelName: String
    let selectedVariant: String
    let status: Status
    let requiredBytes: UInt64
    let budgetUsableBytes: UInt64
    let largestFittingVariant: QuantVariant?
    let summary: String
  }

  /// DiffuCoder-7B variants (8.09 GB exact size of `mlx-community/DiffuCoder-7B-cpGRPO-8bit`).
  static let diffuCoder7BVariants: [QuantVariant] = [
    QuantVariant(label: "BF16", weightsBytes: 15_200_000_000),
    QuantVariant(label: "8-bit", weightsBytes: 8_090_000_000),
    QuantVariant(label: "4-bit", weightsBytes: 4_300_000_000),
  ]

  /// Diffusion Gemma 4 26B-A4B variants (`google/diffusiongemma-26B-A4B-it` is 51.6 GB BF16).
  static let diffusionGemma4_26B_A4BVariants: [QuantVariant] = [
    QuantVariant(label: "BF16", weightsBytes: 51_600_000_000),
    QuantVariant(label: "8-bit", weightsBytes: 27_400_000_000),
    QuantVariant(label: "6-bit", weightsBytes: 21_100_000_000),
    QuantVariant(label: "4-bit", weightsBytes: 14_500_000_000),
  ]

  /// NVIDIA Nemotron 3.5 Super-VL 120B-A12B variants (`nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4`
  /// is 75,147,540,956 bytes across 88 safetensors shards on disk).
  static let nemotronSuperVL120BA12BVariants: [QuantVariant] = [
    QuantVariant(label: "BF16", weightsBytes: 248_000_000_000),
    QuantVariant(label: "8-bit", weightsBytes: 132_000_000_000),
    QuantVariant(label: "NVFP4", weightsBytes: 75_147_540_956),
    QuantVariant(label: "4-bit", weightsBytes: 68_500_000_000),
  ]

  /// NVIDIA Nemotron 3.5 Lightning 30B-A3B variants (`nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-NVFP4`
  /// is 21,580,295,120 bytes across 49 safetensors shards; MLX 4-bit is ~17.0 GB).
  static let nemotronLightning30BA3BVariants: [QuantVariant] = [
    QuantVariant(label: "BF16", weightsBytes: 63_200_000_000),
    QuantVariant(label: "8-bit", weightsBytes: 33_500_000_000),
    QuantVariant(label: "NVFP4", weightsBytes: 21_580_295_120),
    QuantVariant(label: "4-bit", weightsBytes: 17_000_000_000),
  ]

  /// NVIDIA Nemotron 3.5 Bolt 74B-A9B variants (row 2146). The routed experts are IQ2_XXS, so the
  /// published GGUF (`unsloth/NVIDIA-Nemotron-3.5-Bolt-74B-A9B-GGUF`) is 22.0 GB on disk while the
  /// BF16 original is ~148 GB; a dense 4-bit pack would sit between the two.
  static let nemotronBolt74BA9BVariants: [QuantVariant] = [
    QuantVariant(label: "BF16", weightsBytes: 148_000_000_000),
    QuantVariant(label: "8-bit", weightsBytes: 74_000_000_000),
    QuantVariant(label: "IQ2_XXS", weightsBytes: 22_000_000_000),
    QuantVariant(label: "4-bit", weightsBytes: 37_000_000_000),
  ]

  /// Poolside Laguna S 2.1 (118B-A8B, 256 experts + 1 shared expert, row 2985,
  /// `specs/model-family-laguna-row2985.md`): exact on-disk GGUF Q4_K_M size is 96,031,829,760 bytes.
  static let lagunaS21Variants: [QuantVariant] = [
    QuantVariant(label: "BF16", weightsBytes: 235_100_000_000),
    QuantVariant(label: "INT4", weightsBytes: 99_700_000_000),
    QuantVariant(label: "Q4_K_M", weightsBytes: 96_031_829_760),
    QuantVariant(label: "NVFP4-mlx", weightsBytes: 71_900_000_000),
    QuantVariant(label: "4-bit", weightsBytes: 66_200_000_000),
  ]

  /// Evaluates a GGUF checkpoint from header metadata only (zero weight bytes loaded onto GPU)
  /// against a Mac's `NativeMemoryBudget`, using exact hybrid iSWA + recurrent cache pricing.
  static func assessGGUF(
    url: URL,
    budget: NativeMemoryBudget,
    contextTokens: Int = NativeContextFit.minimumAutomaticTokens,
    alternatives: [QuantVariant]? = nil
  ) throws -> Verdict {
    let metadata = try GGUFModelMetadata.inspect(url)
    let clampedContext = max(1, min(contextTokens, metadata.contextTokens))
    let cacheBytes = try metadata.cacheBytes(tokens: clampedContext)
    var fileBytes: UInt64 = 0
    for file in metadata.artifactFiles {
      let sum = fileBytes.addingReportingOverflow(file.size)
      guard !sum.overflow else {
        throw CoreFailure(code: "invalid_input", message: "GGUF file sizes overflow.")
      }
      fileBytes = sum.partialValue
    }
    let measuredWeights = max(fileBytes, metadata.tensorBytes)
    let first = metadata.artifactURLs[0]
    let modelName = GGUFArtifactSet.splitName(first.lastPathComponent)?.prefix
      ?? first.deletingPathExtension().lastPathComponent
    let label = metadata.quantization
      ?? HubCatalog.quantization(of: first.lastPathComponent)
      ?? "GGUF"
    let defaultAlternatives: [QuantVariant]
    if let alternatives {
      defaultAlternatives = alternatives
    } else if metadata.architecture == "laguna" {
      defaultAlternatives = lagunaS21Variants
    } else {
      defaultAlternatives = []
    }
    let selected = QuantVariant(label: label, weightsBytes: measuredWeights)
    return assess(
      modelName: modelName,
      selected: selected,
      alternatives: defaultAlternatives,
      budget: budget,
      workingBytes: NativeTurnAdmissionPlan.workingBytes,
      cacheBytes: cacheBytes
    )
  }

  /// Evaluates a local checkpoint directory (`config.json`, safetensors index/shard footprint, and
  /// hybrid KV + Mamba-2 cache geometry) against a Mac's `NativeMemoryBudget`.
  static func assessCheckpoint(
    directory: URL,
    budget: NativeMemoryBudget,
    contextTokens: Int = NativeContextFit.minimumAutomaticTokens,
    alternatives: [QuantVariant]? = nil
  ) throws -> Verdict {
    guard let config = HubModelFiles.json(directory.appendingPathComponent("config.json")) else {
      throw CoreFailure(code: "invalid_model", message: "The checkpoint folder has no readable config.json.")
    }
    let sidecar = HubModelFiles.json(directory.appendingPathComponent("hf_quant_config.json"))
    let geometry = try KVCacheGeometry(config: config)
    let cost = geometry.cost(.float16)
    let cacheBytes = try cost.bytes(tokens: max(1, min(contextTokens, geometry.trainedContextTokens)))
    let residency = try? NativeSafetensorsIndex.inspect(directory: directory)
    let measuredWeights = residency?.totalBytes ?? UInt64(max(0, HubModelFiles.size(directory)))
    let bits = (config["quantization"] as? [String: Any])?["bits"] as? Int
    let modelOpt = NativeModelOptImport.layout(config, sidecar: sidecar)
    let label = bits.map { "\($0)-bit" } ?? modelOpt?.algorithm.rawValue ?? "BF16"
    let family = ((config["model_type"] as? String) ?? "").lowercased()
    let defaultAlternatives: [QuantVariant]
    if let alternatives {
      defaultAlternatives = alternatives
    } else if family == "nemotron_h_omni" {
      // Bolt 74B-A9B and Super-VL 120B-A12B share model_type; the architecture names them apart.
      // Bolt's admission accepts `NemotronHOmniForCausalLM` / `NemotronHForCausalLM`
      // (specs/orvlet-engine-nemotron-bolt-row-2146.md), while Super-VL is
      // `NemotronH_Omni_Reasoning_V3`.
      let architectures = (config["architectures"] as? [String]) ?? []
      let boltArchitectures = ["NemotronHOmniForCausalLM", "NemotronHForCausalLM"]
      defaultAlternatives = architectures.contains(where: { boltArchitectures.contains($0) })
        ? nemotronBolt74BA9BVariants
        : nemotronSuperVL120BA12BVariants
    } else if family == "nemotron_h" {
      defaultAlternatives = nemotronLightning30BA3BVariants
    } else if family == "laguna" {
      defaultAlternatives = lagunaS21Variants
    } else {
      defaultAlternatives = []
    }
    let selected = QuantVariant(label: label, weightsBytes: measuredWeights)
    return assess(
      modelName: LocalMLXModel.displayName(directory),
      selected: selected,
      alternatives: defaultAlternatives,
      budget: budget,
      workingBytes: NativeTurnAdmissionPlan.workingBytes,
      cacheBytes: cacheBytes
    )
  }

  static func assess(
    modelName: String,
    selected: QuantVariant,
    alternatives: [QuantVariant],
    budget: NativeMemoryBudget,
    workingBytes: UInt64 = NativeTurnAdmissionPlan.workingBytes,
    cacheBytes: UInt64 = 0
  ) -> Verdict {
    func required(_ variant: QuantVariant) -> UInt64 {
      let (withWork, ov1) = variant.weightsBytes.addingReportingOverflow(workingBytes)
      let (total, ov2) = withWork.addingReportingOverflow(cacheBytes)
      return (ov1 || ov2) ? .max : total
    }

    let needed = required(selected)
    if needed <= budget.usableBytes {
      let summary = "\(modelName) (\(selected.label)) fits on this Mac: needs \(NativeMemoryShortfall.format(needed)) within the \(NativeMemoryShortfall.format(budget.usableBytes)) usable memory budget."
      return Verdict(
        modelName: modelName,
        selectedVariant: selected.label,
        status: .fits,
        requiredBytes: needed,
        budgetUsableBytes: budget.usableBytes,
        largestFittingVariant: selected,
        summary: summary
      )
    }

    var candidatesByLabel: [String: QuantVariant] = [:]
    for candidate in alternatives where candidate.label != selected.label {
      candidatesByLabel[candidate.label] = candidate
    }
    let largestFitting = candidatesByLabel.values
      .filter { required($0) <= budget.usableBytes }
      .max { lhs, rhs in
        if lhs.weightsBytes != rhs.weightsBytes { return lhs.weightsBytes < rhs.weightsBytes }
        return lhs.label < rhs.label
      }

    let recommendation: String
    if let best = largestFitting {
      recommendation = "Largest variant that fits this Mac: \(best.label) (\(NativeMemoryShortfall.format(required(best))) total, \(NativeMemoryShortfall.format(best.weightsBytes)) weights)."
    } else {
      recommendation = "No listed quantization or variant fits this Mac's \(NativeMemoryShortfall.format(budget.usableBytes)) usable memory budget."
    }
    let summary = "\(modelName) (\(selected.label)) is too large for this Mac: needs \(NativeMemoryShortfall.format(needed)), exceeding the \(NativeMemoryShortfall.format(budget.usableBytes)) usable memory budget. \(recommendation)"
    return Verdict(
      modelName: modelName,
      selectedVariant: selected.label,
      status: .tooLarge,
      requiredBytes: needed,
      budgetUsableBytes: budget.usableBytes,
      largestFittingVariant: largestFitting,
      summary: summary
    )
  }
}
