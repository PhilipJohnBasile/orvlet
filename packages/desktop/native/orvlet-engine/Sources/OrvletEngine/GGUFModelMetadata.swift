// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: reports the architecture-qualified context window.

import CLabGGUF
import Foundation

/// Bounds-check the data format before passing any bytes to the native runtime.
/// This is admission evidence, not a model quality or instruction-following claim.
struct GGUFModelMetadata: Sendable {
  let architecture: String
  let contextTokens: Int
  let kvBytesPerToken: UInt64
  let recurrentStateBytes: UInt64
  let attentionLayers: Int
  let recurrentLayers: Int
  let draftLayers: Int
  /// Every repeating layer (GGUF `block_count`), the unit of `gpuLayers`.
  var blockCount: Int { attentionLayers + recurrentLayers + draftLayers }
  let tensorBytes: UInt64
  let template: String
  let artifactURLs: [URL]
  let artifactFiles: [LocalMLXModel.FileIdentity]
  /// Routed-expert geometry when the checkpoint is a mixture of experts (row 1974); nil for a dense
  /// model. Admission of a load larger than the budget uses it without reading a weight byte.
  var moeGeometry: NativeGGUFMoEGeometry? = nil
  /// `Q4_K_M`, `Q8_0` or `BF16` when the file type and tensor encodings agree (row 1097).
  var quantization: String? = nil
  /// Sliding-window F16 key/value bytes per cached cell for hybrid iSWA adapters such as Gemma 4
  /// (row 2909). Zero for full-attention models and models priced via an upper bound in `kvBytesPerToken`.
  var slidingWindowBytesPerToken: UInt64 = 0
  /// Sliding window size (`n_swa`) for hybrid iSWA adapters such as Gemma 4; zero when unused.
  var slidingWindowSize: Int = 0
  /// Trailing layers whose KV cache is shared with an earlier owned layer (Gemma 4 E2B/E4B).
  var sharedKVLayers: Int = 0

  /// Default micro-batch padding added to sliding-window cache cells in llama.cpp (`llama_kv_cache_iswa`:
  /// `GGML_PAD(min(n_ctx, n_swa + n_ubatch), 256)`). Matches `KVCacheGeometry.prefillChunkTokens` (512).
  static let gemma4DefaultUBatch = 512

  /// Exact F16 cache allocation for `tokens` context positions, accounting for hybrid sliding-window
  /// capping (`llama-kv-cache-iswa.cpp`) and fixed recurrent state.
  func cacheBytes(tokens: Int, uBatch: Int = Self.gemma4DefaultUBatch) throws -> UInt64 {
    guard tokens > 0 else { return 0 }
    let fullKV = try LocalMLXModel.checkedProduct([kvBytesPerToken, UInt64(tokens)])
    let slidingKV: UInt64
    if slidingWindowBytesPerToken > 0, slidingWindowSize > 0 {
      let windowPlusUBatch = UInt64(slidingWindowSize) + UInt64(max(0, uBatch))
      let bounded = min(UInt64(tokens), windowPlusUBatch)
      let paddedCells = ((bounded + 255) / 256) * 256
      slidingKV = try LocalMLXModel.checkedProduct([slidingWindowBytesPerToken, paddedCells])
    } else {
      slidingKV = 0
    }
    let sum1 = fullKV.addingReportingOverflow(slidingKV)
    let sum2 = sum1.partialValue.addingReportingOverflow(recurrentStateBytes)
    guard !sum1.overflow, !sum2.overflow else {
      throw Self.invalid("Model memory geometry overflows.")
    }
    return sum2.partialValue
  }

  // These decoders use the standard full-attention F16 key/value cache estimate.
  // Hybrid, recurrent, encoder and multimodal layouts need their own adapters.
  // Gemma 3, Muse Glimmer (three sliding-window layers of every four), Llama 4 (chunked
  // attention on three of every four layers) and Mistral Large 4 (MLA, one latent key/value head)
  // keep fewer cells than that in llama.cpp's cache, so for them the estimate is an upper bound
  // (specs/meta-open-models.md). The bound is deliberate: admission must not undercount memory.
  static let chatArchitectures: Set<String> = [
    "llama", "qwen", "qwen2", "qwen2moe", "qwen3", "qwen3moe", "gemma", "gemma2", "gemma3",
    "gemma3n", "gemma4", "phi2", "phi3", "phi4", "phimoe", "starcoder2", "internlm2", "olmo",
    "olmo2", "olmoe", "granite", "granitemoe", "cohere", "cohere2", "cohere2moe", "command-r",
    "exaone", "exaone4", "exaone-moe", "muse-glimmer", "llama4", "mistral3", "mistral4",
    "mistral-large4", "flint",
    // GLM-4.5-style full-attention MoE (row 2984) and Step per-layer attention
    // (row 2981), whose explicit array geometry is validated below.
    "glm4moe", "step35",
    // gpt-oss (alternating sliding-window attention, MoE; the full-attention estimate is an upper bound), Tencent Hunyuan dense
    // and MoE (grouped-query full attention) (rows 2912 and 2917, specs/model-families-gpt-oss-falcon-hunyuan-rows-2912-2917.md).
    "gpt-oss", "hunyuan-dense", "hunyuan-moe", "hy4", "hy4_flash", "hy_v4_flash", "hunyuan4",
    // Major 2025-2026 MLA, MoE, and dense chat families implemented in pinned llama.cpp (e50c254a).
    "deepseek2", "deepseek32", "deepseek41", "glm4", "glm-dsa", "bailingmoe", "bailingmoe2",
    "ernie4_5", "ernie4_5-moe", "mimo2", "minimax-m2", "minimax-m3", "afmoe", "smollm3",
    "nanbeige", "apertus", "seed_oss", "arcee", "laguna", "smallthinker", "dots1", "bitnet",
    // Thinking Machines Inkling family & November 2026 llama.cpp chat architectures (`specs/orvlet-engine-inkling-family.md`, `specs/orvlet-engine-nov2026-models.md`).
    "inkling2", "inkling2_loop", "kimi-k3", "kimi-k31", "sensenova_u1",
    "domynedge", "ricursive", "k2-horizon", "beam", "kolibri1",
  ]
  static let hybridArchitectures: Set<String> = [
    "qwen3next", "qwen35", "qwen35moe", "qwen4exp",
    "granitehybrid", "falcon-h1", "nemotron_h", "nemotron_h_moe",
    "bailingmoe3", "kimi-linear", "glm5-next", "deepseek4",
  ]
  /// Short-convolution hybrids (row 2459): attention layers keep a key/value cache, convolution layers a
  /// fixed `(kernel - 1) x embedding` float state.
  static let shortConvArchitectures: Set<String> = ["lfm3", "lfm2", "lfm2moe"]
  /// llama.cpp's encoder-only families: sentence embedding and reranking
  /// models, never chat.
  static let encoderArchitectures: Set<String> = [
    "bert", "modern-bert", "nomic-bert", "nomic-bert-moe", "neo-bert", "jina-bert-v2", "jina-bert-v3",
    "eurobert", "t5encoder", "gemma-embedding", "gemma-embedding2", "llama-embed", "pangu-embedded",
  ]
  /// Draft-only speculative assistant architectures (`gemma4-assistant.cpp` asserts `ctx_other != nullptr`
  /// on every forward and cannot hold standalone chat; row 2909).
  static let draftOnlyArchitectures: Set<String> = ["gemma4_assistant"]
  /// The failure code for a checkpoint that is not a chat model at all, as
  /// opposed to a chat model this runtime cannot load.
  static let notAChatModel = "not_a_chat_model"
  /// The pinned original Qwen graph lacks its reference dynamic NTK/log-n extensions.
  static let legacyQwenContextLimit = 2048

  /// The refusal for an architecture this engine cannot run. Since the b12015 pin bump both
  /// `mistral-large4` and its earlier llama.cpp name `mistral4` are admitted; the generic path
  /// stays for every other graph the pinned library does not know.
  static func architectureRefusal(declared: String) -> String {
    "GGUF architecture '\(declared)' needs a matching native task and memory adapter. It is not admitted as chat."
  }

  static func inspect(_ url: URL) throws -> Self {
    let artifacts = try GGUFArtifactSet.inspect(url)
    let strings = artifacts.strings, numbers = artifacts.numbers, recurrentMask = artifacts.recurrentMask
    let declared = strings["general.architecture"] ?? "unknown"
    guard !encoderArchitectures.contains(declared),
      numbers[declared + ".attention.causal", default: 1] != 0,
      numbers[declared + ".pooling_type", default: 0] == 0 else {
      throw CoreFailure(code: notAChatModel,
        message: "This GGUF is an embedding or scoring model (\(declared)). It cannot hold a chat.")
    }
    guard !draftOnlyArchitectures.contains(declared) else {
      throw CoreFailure(code: notAChatModel,
        message: "This GGUF is a speculative assistant draft model (\(declared)), which requires a paired target model. It cannot run as standalone chat.")
    }
    guard let architecture = strings["general.architecture"],
      chatArchitectures.contains(architecture) || hybridArchitectures.contains(architecture)
        || shortConvArchitectures.contains(architecture) else {
      throw invalid(architectureRefusal(declared: declared))
    }
    guard strings["general.type", default: "model"] == "model" else {
      throw invalid("GGUF adapters and embedding/scoring checkpoints need a dedicated loading path.")
    }
    // A mixture of experts whose routed tensors follow a layout this classifier does not know is
    // left resident (nil geometry) rather than refused: streaming admission simply does not apply.
    let moeGeometry = try? NativeGGUFMoEGeometry.make(
      architecture: architecture, numbers: numbers, tensorBytes: artifacts.tensorByteSizes)
    guard let template = strings["tokenizer.chat_template"], !template.isEmpty else {
      throw invalid("This GGUF has no embedded chat template. Choose an instruction checkpoint with its tokenizer and template included.")
    }
    func positive(_ key: String, fallback: UInt64? = nil) throws -> UInt64 {
      guard let n = numbers[architecture + "." + key] ?? fallback, n > 0, n <= 1_048_576 else {
        throw invalid("Missing or invalid GGUF geometry: \(key)")
      }
      return n
    }
    let layers = try positive("block_count"), embedding = try positive("embedding_length")
    let draft = numbers[architecture + ".nextn_predict_layers", default: 0]
    guard layers <= 512, draft < layers else { throw invalid("Invalid GGUF layer count or draft-only checkpoint.") }
    let trunk = layers - draft
    let headArrayMax: UInt64? = {
      if let captured = artifacts.architectureArrays[architecture + ".attention.head_count"]?.max() {
        return captured
      }
      if numbers[architecture + ".attention.head_count"] == nil, let primary = artifacts.urls.first {
        return readUIntArray(key: architecture + ".attention.head_count", from: primary)?.max()
      }
      return nil
    }()
    let heads = try positive("attention.head_count", fallback: headArrayMax)
    let kvHeadArray: [UInt64]? = {
      if let captured = artifacts.architectureArrays[architecture + ".attention.head_count_kv"] {
        return captured
      }
      if (shortConvArchitectures.contains(architecture) || hybridArchitectures.contains(architecture)
        || numbers[architecture + ".attention.head_count_kv"] == nil), let primary = artifacts.urls.first {
        return readUIntArray(key: architecture + ".attention.head_count_kv", from: primary)
      }
      return nil
    }()
    if shortConvArchitectures.contains(architecture) {
      guard let kvHeadArray, kvHeadArray.count == Int(layers), kvHeadArray.contains(where: { $0 > 0 }) else {
        let label = architecture == "lfm3" ? "LFM3" : architecture.uppercased()
        throw invalid("\(label) needs a per-layer key/value head count that matches its layer count.")
      }
    }
    if architecture == "bailingmoe3" {
      guard let kvHeadArray, kvHeadArray.count == Int(layers),
        kvHeadArray.prefix(Int(trunk)).contains(where: { $0 > 0 }),
        kvHeadArray.prefix(Int(trunk)).contains(where: { $0 == 0 }) else {
        throw invalid("BailingMoE3 requires a per-layer key/value head count array matching its layer count with both KDA recurrent and MLA attention layers.")
      }
    }
    let hasKVLora = numbers[architecture + ".attention.kv_lora_rank"].map { $0 > 0 } == true
    var kvHeads = try positive("attention.head_count_kv", fallback: hasKVLora ? 1 : heads)
    if let largest = kvHeadArray?.max(), largest > 0 { kvHeads = largest }
    guard heads.isMultiple(of: kvHeads), embedding.isMultiple(of: heads)
      || (numbers[architecture + ".attention.key_length"] != nil && numbers[architecture + ".attention.value_length"] != nil)
      || hasKVLora else {
      throw invalid("Invalid GGUF attention dimensions.")
    }
    let kvLoraFallback: UInt64? = numbers[architecture + ".attention.kv_lora_rank"]
    let mlaKeyFallback = numbers[architecture + ".attention.key_length_mla"] ?? kvLoraFallback
    let mlaValueFallback = numbers[architecture + ".attention.value_length_mla"] ?? kvLoraFallback
    let keyLength = try positive("attention.key_length", fallback: mlaKeyFallback ?? (embedding / heads))
    let valueLength = try positive("attention.value_length", fallback: mlaValueFallback ?? (embedding / heads))
    let trainedContext = try positive("context_length")
    // A session has a concrete bounded window, not the often enormous training
    // limit. Report this exact value in the picker and enforce it after tokenizing.
    // The trained window; the engine gives a loaded GGUF at most NativeGGUFModel.defaultContextTokens
    // unless a load asks for more (llama.cpp allocates the whole context every turn).
    let qualifiedLimit = architecture == "qwen" ? legacyQwenContextLimit : LocalMLXModel.maximumContextTokens
    let context = Int(min(trainedContext, UInt64(qualifiedLimit)))
    var recurrent: UInt64 = 0, recurrentBytes: UInt64 = 0, recurrentMap: [UInt64] = []
    if hybridArchitectures.contains(architecture) {
      // Mirrors pinned llama.cpp's recurrent memory layouts (GatedDeltaNet, Mamba2 SSM, KDA).
      let mask: [UInt64]
      if let recurrentMask {
        guard recurrentMask.count == Int(layers), recurrentMask.suffix(Int(draft)).allSatisfy({ $0 == 0 }) else {
          throw invalid("GGUF recurrent layer map does not match trunk and draft layers.")
        }
        mask = recurrentMask
      } else if let flag = numbers[architecture + ".attention.recurrent_layers"] {
        guard flag <= 1, draft == 0 || flag == 0 else { throw invalid("Invalid GGUF recurrent layer map.") }
        mask = Array(repeating: flag, count: Int(layers))
      } else if architecture == "falcon-h1" {
        // Falcon-H1 executes both attention and Mamba2 SSM in parallel on every trunk block.
        mask = (0..<layers).map { $0 < trunk ? 1 : 0 }
      } else if let kvHeadArray, kvHeadArray.count == Int(layers), kvHeadArray.contains(where: { $0 == 0 }) {
        mask = kvHeadArray.enumerated().map { $0.offset < Int(trunk) && $0.element == 0 ? 1 : 0 }
      } else {
        let interval = try positive("full_attention_interval", fallback: 4)
        mask = (0..<layers).map { $0 < trunk && ($0 + 1) % interval != 0 ? 1 : 0 }
      }
      recurrent = mask.prefix(Int(trunk)).reduce(0, +)
      recurrentMap = mask
      if numbers[architecture + ".ssm.inner_size"] != nil {
        let convolution = try positive("ssm.conv_kernel"), inner = try positive("ssm.inner_size")
        let state = try positive("ssm.state_size"), rank = try positive("ssm.time_step_rank")
        let groups = try positive("ssm.group_count")
        let qwenStrictSSM = ["qwen3next", "qwen35", "qwen35moe", "qwen4exp"].contains(architecture)
        let expectedInner = try LocalMLXModel.checkedProduct([state, rank])
        guard convolution >= 2,
          !qwenStrictSSM || inner == expectedInner,
          rank.isMultiple(of: groups) else { throw invalid("Invalid hybrid recurrent dimensions.") }
        let grouped = try LocalMLXModel.checkedProduct([2, groups, state])
        let conv = try LocalMLXModel.checkedProduct([convolution - 1, inner + grouped])
        let recurrentState = try LocalMLXModel.checkedProduct([state, inner])
        // The upstream hparams methods return uint32_t; reject before narrowing.
        guard conv <= UInt32.max, recurrentState <= UInt32.max else { throw invalid("GGUF recurrent geometry is too large.") }
        recurrentBytes = try LocalMLXModel.checkedProduct([recurrent, conv + recurrentState, 4])
      } else if numbers[architecture + ".kda.head_dim"] != nil {
        let kdaHeadDim = try positive("kda.head_dim")
        let convolution: UInt64
        if architecture == "bailingmoe3" {
          convolution = try positive("ssm.conv_kernel")
        } else {
          convolution = numbers[architecture + ".ssm.conv_kernel"] ?? 4
        }
        guard convolution >= 2, convolution <= 64 else { throw invalid("Invalid KDA convolution kernel length.") }
        let kdaInner = try LocalMLXModel.checkedProduct([heads, kdaHeadDim])
        let conv = try LocalMLXModel.checkedProduct([3, convolution - 1, kdaInner])
        let recurrentState = try LocalMLXModel.checkedProduct([heads, kdaHeadDim, kdaHeadDim])
        guard conv <= UInt32.max, recurrentState <= UInt32.max else { throw invalid("GGUF recurrent geometry is too large.") }
        recurrentBytes = try LocalMLXModel.checkedProduct([recurrent, conv + recurrentState, 4])
      } else if architecture == "deepseek4" {
        let ngram = max(UInt64(2), min(UInt64(8), numbers[architecture + ".ple.ngram_size"] ?? 3))
        let kernel = max(UInt64(2), min(UInt64(64), numbers[architecture + ".ple.conv_kernel"] ?? 4))
        let state = try LocalMLXModel.checkedProduct([max(1, recurrent), kernel - 1, ngram, embedding, 4])
        recurrentBytes = state
      } else {
        let _ = try positive("ssm.inner_size")
      }
    }
    if shortConvArchitectures.contains(architecture), let kvHeadArray {
      let mask = kvHeadArray.map { UInt64($0 == 0 ? 1 : 0) }
      recurrent = mask.reduce(0, +)
      recurrentMap = mask
      let cache = try positive("shortconv.l_cache")
      guard cache >= 2, cache <= 64 else { throw invalid("Invalid short-convolution cache length.") }
      recurrentBytes = try LocalMLXModel.checkedProduct([recurrent, cache - 1, embedding, 4])
    }
    let attention = architecture == "falcon-h1" ? trunk : (trunk - recurrent)
    var kv = try LocalMLXModel.checkedProduct([attention, kvHeads, keyLength + valueLength, 2])
    var slidingKV: UInt64 = 0, slidingWindow = 0, sharedKV = 0
    let names = artifacts.tensorNames
    guard !names.contains(where: { $0.hasPrefix("cls.") || $0.hasPrefix("score.") }) else {
      throw CoreFailure(code: notAChatModel, message: "Embedding/scoring GGUF tensors need a dedicated task adapter.")
    }
    if architecture == "step35" {
      kv = try step35KVBytes(numbers: numbers, arrays: artifacts.architectureArrays,
        layers: Int(layers), draft: Int(draft))
    } else if architecture == "qwen" {
      try validateLegacyQwen(artifacts: artifacts, layers: layers, draft: draft,
        embedding: embedding, heads: heads, kvHeads: kvHeads, keyLength: keyLength, valueLength: valueLength)
    } else if architecture == "qwen4exp" {
      guard keyLength == valueLength else { throw invalid("Qwen Flash-Next requires equal key and value head dimensions.") }
      let extra = try qwen4ExpMemory(artifacts: artifacts, mask: recurrentMap,
        layers: layers, trunk: trunk, embedding: embedding, attention: attention)
      let (withIndex, indexOverflow) = kv.addingReportingOverflow(extra.indexerBytesPerToken)
      let (withPLE, pleOverflow) = recurrentBytes.addingReportingOverflow(extra.pleHistoryBytes)
      guard !indexOverflow, !pleOverflow else { throw invalid("Qwen Flash-Next memory geometry overflows.") }
      kv = withIndex
      recurrentBytes = withPLE
    } else if architecture == "bailingmoe3" {
      kv = try validateAndPriceBailingMoe3(artifacts: artifacts, kvHeadArray: kvHeadArray,
        layers: layers, trunk: trunk, draft: draft, heads: heads, keyLength: keyLength)
    } else if architecture == "gemma4" {
      let gemma4 = try validateAndPriceGemma4(
        artifacts: artifacts, kvHeadArray: kvHeadArray, layers: layers, draft: draft, heads: heads)
      kv = gemma4.fullKVBytesPerToken
      slidingKV = gemma4.slidingKVBytesPerCell
      slidingWindow = gemma4.slidingWindow
      sharedKV = gemma4.sharedKVLayers
    } else if architecture == "laguna" {
      let laguna = try validateAndPriceLaguna(
        artifacts: artifacts, kvHeadArray: kvHeadArray, layers: layers, draft: draft,
        embedding: embedding, heads: heads, keyLength: keyLength, valueLength: valueLength)
      kv = laguna.fullKVBytesPerToken
      slidingKV = laguna.slidingKVBytesPerCell
      slidingWindow = laguna.slidingWindow
    } else if architecture == "inkling2" || architecture == "inkling2_loop" {
      let inkling = try validateAndPriceInkling(
        architecture: architecture, artifacts: artifacts, kvHeadArray: kvHeadArray,
        layers: layers, draft: draft, embedding: embedding, heads: heads,
        keyLength: keyLength, valueLength: valueLength)
      kv = inkling.fullKVBytesPerToken
      slidingKV = inkling.slidingKVBytesPerCell
      slidingWindow = inkling.slidingWindow
      recurrentBytes = inkling.shortConvStateBytes
    } else if hybridArchitectures.contains(architecture) {
      guard names.contains("blk.0.attn_norm.weight"), names.contains("blk.\(trunk - 1).attn_norm.weight") else {
        throw invalid("This hybrid GGUF does not contain the full trunk model; draft heads cannot run alone.")
      }
    }
    return Self(architecture: architecture, contextTokens: context, kvBytesPerToken: kv,
      recurrentStateBytes: recurrentBytes, attentionLayers: Int(attention),
      recurrentLayers: Int(recurrent), draftLayers: Int(draft),
      tensorBytes: artifacts.tensorBytes, template: template,
      artifactURLs: artifacts.urls, artifactFiles: artifacts.files, moeGeometry: moeGeometry,
      quantization: GGUFQuantizationLabelV153Row1097.label(fileType: artifacts.numbers["general.file_type"],
        tensorTypeCounts: artifacts.tensorTypeCounts),
      slidingWindowBytesPerToken: slidingKV, slidingWindowSize: slidingWindow, sharedKVLayers: sharedKV)
  }

  /// The pinned qwen.cpp consumes full MHA with packed QKV and an obligatory bias.
  /// Exact tensor admission also keeps legacy Audio/VL heads out of this text path.
  private static func validateLegacyQwen(artifacts: GGUFArtifactSet, layers: UInt64, draft: UInt64,
    embedding: UInt64, heads: UInt64, kvHeads: UInt64, keyLength: UInt64, valueLength: UInt64
  ) throws {
    let strings = artifacts.strings, numbers = artifacts.numbers, dimensions = artifacts.tensorDimensions
    guard draft == 0, kvHeads == heads, embedding.isMultiple(of: heads),
      keyLength == embedding / heads, valueLength == keyLength, keyLength.isMultiple(of: 2),
      numbers["qwen.rope.dimension_count", default: keyLength] == keyLength,
      numbers["qwen.attention.recurrent_layers", default: 0] == 0,
      artifacts.recurrentMask == nil,
      let feedForward = numbers["qwen.feed_forward_length"], feedForward > 0,
      feedForward <= 1_048_576, feedForward.isMultiple(of: 2) else {
      throw invalid("Legacy Qwen requires full multi-head attention, full rotary dimensions and complete text layers.")
    }
    guard strings["tokenizer.ggml.model"] == "gpt2" else {
      throw invalid("Legacy Qwen requires the converted GPT-2 BPE tokenizer embedded in its GGUF.")
    }
    let multimodalMetadata = strings.contains { key, value in
      guard key == "general.name" || key == "general.basename" || key == "general.repo_url"
        || key.hasPrefix("general.source.") || key.hasPrefix("general.base_model.") else { return false }
      return value.lowercased().range(of: #"qwen[-_ .\/]*(audio|vl)(?:[-_ .\/]|$)"#,
        options: .regularExpression) != nil
    } || strings.keys.contains(where: { $0.hasPrefix("clip.") || $0.hasPrefix("qwen.audio.")
      || $0.hasPrefix("qwen.visual.") || $0.hasPrefix("qwen.vision.") })
      || numbers.keys.contains(where: { $0.hasPrefix("clip.") || $0.hasPrefix("qwen.audio.")
        || $0.hasPrefix("qwen.visual.") || $0.hasPrefix("qwen.vision.") })
    guard !multimodalMetadata else {
      throw invalid("Legacy Qwen Audio/VL conversions require separately validated text-only provenance or a matching multimodal adapter.")
    }
    guard let embeddingShape = dimensions["token_embd.weight"], embeddingShape.count == 2,
      embeddingShape[0] == embedding, embeddingShape[1] > 0, embeddingShape[1] <= 1_048_576 else {
      throw invalid("Legacy Qwen requires its complete text embedding tensor.")
    }
    var required: [String: [UInt64]] = ["token_embd.weight": embeddingShape,
      "output_norm.weight": [embedding], "output.weight": embeddingShape]
    for layer in 0..<layers {
      let prefix = "blk.\(layer)."
      required[prefix + "attn_norm.weight"] = [embedding]
      required[prefix + "attn_qkv.weight"] = [embedding, embedding * 3]
      required[prefix + "attn_qkv.bias"] = [embedding * 3]
      required[prefix + "attn_output.weight"] = [embedding, embedding]
      required[prefix + "ffn_norm.weight"] = [embedding]
      required[prefix + "ffn_gate.weight"] = [embedding, feedForward / 2]
      required[prefix + "ffn_up.weight"] = [embedding, feedForward / 2]
      required[prefix + "ffn_down.weight"] = [feedForward / 2, embedding]
    }
    guard artifacts.tensorNames == Set(required.keys), required.allSatisfy({ dimensions[$0.key] == $0.value }) else {
      throw invalid("Legacy Qwen needs the exact packed-QKV text trunk and biases; incomplete, mismatched or additional task heads are not admitted.")
    }
  }

  /// Full-context F16 upper bound over Step's per-layer grouped-query caches.
  /// Sliding attention saves runtime cells; admission deliberately charges the full window.
  static func step35KVBytes(numbers: [String: UInt64], arrays: [String: [UInt64]],
    layers: Int, draft: Int) throws -> UInt64 {
    guard layers > 0, layers <= 512, draft >= 0, draft < layers,
      let heads = arrays["step35.attention.head_count"], heads.count == layers,
      let kv = arrays["step35.attention.head_count_kv"], kv.count == layers,
      let sliding = arrays["step35.attention.sliding_window_pattern"], sliding.count == layers,
      sliding.allSatisfy({ $0 <= 1 }),
      let window = numbers["step35.attention.sliding_window"], window > 0, window <= 1_048_576,
      let key = numbers["step35.attention.key_length"], key > 0, key <= 1_048_576,
      let value = numbers["step35.attention.value_length"], value > 0, value <= 1_048_576,
      zip(heads, kv).allSatisfy({ h, k in h > 0 && h <= 4096 && k > 0 && k <= 4096 && h.isMultiple(of: k) }) else {
      throw invalid("Step requires complete per-layer query/KV heads, sliding flags and explicit key/value dimensions.")
    }
    return try LocalMLXModel.checkedProduct([kv.prefix(layers - draft).reduce(0, +), key + value, 2])
  }

  /// Validates the exact hparams and trunk/MTP tensors that pinned llama.cpp's `llama_model_bailingmoe3`
  /// requires (preventing `GGML_ASSERT` aborts on `kda_safe_gate` / `kda_gate_lower_bound` / `n_layer_nextn`)
  /// and prices its K-only MLA F16 cache (`llama-kv-cache.cpp`: `has_v = !hparams.is_mla() = false`; row 2980).
  static func validateAndPriceBailingMoe3(
    artifacts: GGUFArtifactSet, kvHeadArray: [UInt64]?,
    layers: UInt64, trunk: UInt64, draft: UInt64, heads: UInt64, keyLength: UInt64
  ) throws -> UInt64 {
    let numbers = artifacts.numbers, floats = artifacts.floats, arrays = artifacts.architectureArrays
    let names = artifacts.tensorNames
    let prefix = "bailingmoe3."
    func positive(_ key: String, max: UInt64 = 1_048_576) throws -> UInt64 {
      guard let value = numbers[prefix + key], value > 0, value <= max else {
        throw invalid("Missing or invalid BailingMoE3 geometry: " + key)
      }
      return value
    }
    guard let kvHeadArray, kvHeadArray.count == Int(layers), draft <= 1 else {
      throw invalid("BailingMoE3 requires a complete per-layer key/value head array and at most one MTP layer.")
    }
    let trunkKV = Array(kvHeadArray.prefix(Int(trunk)))
    let draftKV = Array(kvHeadArray.suffix(Int(draft)))
    guard trunkKV.allSatisfy({ $0 <= 4096 && ($0 == 0 || heads.isMultiple(of: $0)) }),
      trunkKV.contains(where: { $0 > 0 }), trunkKV.contains(where: { $0 == 0 }),
      draftKV.allSatisfy({ $0 > 0 && $0 <= 4096 && heads.isMultiple(of: $0) }) else {
      throw invalid("BailingMoE3 per-layer key/value head counts are invalid for its KDA/MLA/MTP layout.")
    }
    // Prevents hard GGML_ASSERT aborts inside llama_model_bailingmoe3::load_arch_hparams.
    guard numbers[prefix + "kda.safe_gate", default: 1] != 0 else {
      throw invalid("BailingMoE3 requires kda.safe_gate to be enabled.")
    }
    guard let lowerBound = floats[prefix + "kda.gate_lower_bound"], lowerBound.isFinite, lowerBound < 0 else {
      throw invalid("BailingMoE3 requires a finite negative kda.gate_lower_bound.")
    }
    guard let rmsEps = floats[prefix + "attention.layer_norm_rms_epsilon"], rmsEps.isFinite, rmsEps > 0 else {
      throw invalid("BailingMoE3 requires a finite positive attention.layer_norm_rms_epsilon.")
    }
    _ = try positive("kda.head_dim")
    let convKernel = try positive("ssm.conv_kernel", max: 64)
    guard convKernel >= 2 else { throw invalid("BailingMoE3 requires ssm.conv_kernel in 2...64.") }
    let kvLoraRank = try positive("attention.kv_lora_rank")
    let ropeDim = try positive("rope.dimension_count")
    let keyLengthMLA = try positive("attention.key_length_mla")
    _ = try positive("attention.value_length_mla")
    let latentSum = kvLoraRank.addingReportingOverflow(ropeDim)
    guard keyLengthMLA > ropeDim, !latentSum.overflow, keyLength >= latentSum.partialValue else {
      throw invalid("BailingMoE3 MLA key/latent/RoPE dimensions are inconsistent.")
    }
    guard let leadingDense = numbers[prefix + "leading_dense_block_count"], leadingDense < trunk else {
      throw invalid("BailingMoE3 requires a valid leading_dense_block_count smaller than trunk layer count.")
    }
    if leadingDense > 0 { _ = try positive("feed_forward_length") }
    let expertCount = try positive("expert_count", max: 1024)
    let expertUsed = try positive("expert_used_count", max: expertCount)
    guard expertUsed >= 1,
      let sharedCount = numbers[prefix + "expert_shared_count"], sharedCount <= 64,
      let gatingFunc = numbers[prefix + "expert_gating_func"], (1...4).contains(gatingFunc) else {
      throw invalid("BailingMoE3 requires valid MoE routing and shared-expert metadata.")
    }
    if let expFFArray = arrays[prefix + "expert_feed_forward_length"] {
      guard expFFArray.count == Int(layers), expFFArray.allSatisfy({ $0 > 0 && $0 <= 1_048_576 }) else {
        throw invalid("BailingMoE3 expert_feed_forward_length array must cover every layer with positive widths.")
      }
    } else {
      _ = try positive("expert_feed_forward_length")
    }
    let qLoraRank = numbers[prefix + "attention.q_lora_rank", default: 0]
    guard names.contains("token_embd.weight"), names.contains("output_norm.weight") else {
      throw invalid("BailingMoE3 requires token_embd.weight and output_norm.weight tensors.")
    }
    func hasMLA(_ p: String) -> Bool {
      let hasQ = qLoraRank > 0
        ? (names.contains(p + "attn_q_a.weight") && names.contains(p + "attn_q_a_norm.weight") && names.contains(p + "attn_q_b.weight"))
        : names.contains(p + "attn_q.weight")
      return hasQ && names.contains(p + "attn_kv_a_mqa.weight") && names.contains(p + "attn_kv_a_norm.weight")
        && names.contains(p + "attn_k_b.weight") && names.contains(p + "attn_v_b.weight")
        && names.contains(p + "attn_gate.weight")
    }
    func hasMoE(_ p: String) -> Bool {
      names.contains(p + "ffn_gate_inp.weight") && names.contains(p + "exp_probs_b.bias")
        && names.contains(p + "ffn_gate_exps.weight") && names.contains(p + "ffn_up_exps.weight")
        && names.contains(p + "ffn_down_exps.weight") && names.contains(p + "ffn_gate_shexp.weight")
        && names.contains(p + "ffn_up_shexp.weight") && names.contains(p + "ffn_down_shexp.weight")
    }
    for layer in 0..<Int(trunk) {
      let p = "blk.\(layer)."
      guard names.contains(p + "attn_norm.weight"), names.contains(p + "attn_output.weight"),
        names.contains(p + "ffn_norm.weight") else {
        throw invalid("BailingMoE3 trunk layer \(layer) is missing core norm or projection tensors.")
      }
      if kvHeadArray[layer] == 0 {
        let hasQKV = names.contains(p + "attn_qkv.weight")
          || (names.contains(p + "attn_q.weight") && names.contains(p + "attn_k.weight") && names.contains(p + "attn_v.weight"))
        guard hasQKV,
          names.contains(p + "ssm_conv1d_q.weight"), names.contains(p + "ssm_conv1d_k.weight"),
          names.contains(p + "ssm_conv1d_v.weight"), names.contains(p + "ssm_f_a.weight"),
          names.contains(p + "ssm_beta.weight"), names.contains(p + "ssm_a"),
          names.contains(p + "ssm_dt.bias"), names.contains(p + "ssm_g_a.weight"),
          names.contains(p + "ssm_norm.weight") else {
          throw invalid("BailingMoE3 KDA recurrent layer \(layer) is missing required tensors.")
        }
      } else {
        guard hasMLA(p) else {
          throw invalid("BailingMoE3 MLA attention layer \(layer) is missing required tensors.")
        }
      }
      if UInt64(layer) < leadingDense {
        guard names.contains(p + "ffn_gate.weight"), names.contains(p + "ffn_up.weight"),
          names.contains(p + "ffn_down.weight") else {
          throw invalid("BailingMoE3 leading dense layer \(layer) is missing FFN tensors.")
        }
      } else {
        guard hasMoE(p) else {
          throw invalid("BailingMoE3 MoE layer \(layer) is missing routed or shared expert tensors.")
        }
      }
    }
    for layer in Int(trunk)..<Int(layers) {
      let p = "blk.\(layer)."
      guard names.contains(p + "attn_norm.weight"), hasMLA(p), names.contains(p + "attn_output.weight"),
        names.contains(p + "ffn_norm.weight"), hasMoE(p),
        names.contains(p + "nextn.eh_proj.weight"), names.contains(p + "nextn.enorm.weight"),
        names.contains(p + "nextn.hnorm.weight"), names.contains(p + "layer_output_norm.weight") else {
        throw invalid("BailingMoE3 MTP layer \(layer) is missing required tensors.")
      }
    }
    // llama.cpp allocates a K-only F16 latent cache for MLA layers (has_v = !hparams.is_mla() = false).
    let trunkKVHeadSum = trunkKV.reduce(0, +)
    return try LocalMLXModel.checkedProduct([trunkKVHeadSum, keyLength, 2])
  }

  /// Validates the exact hparams, shared-KV reuse invariants, and trunk/PLE/MoE tensors that pinned
  /// llama.cpp's `llama_model_gemma4` requires (preventing `GGML_ASSERT` aborts on `is_swa_any()`,
  /// `n_layer_kv_from_start >= 2`, and `map_layer_ids.find(il_reuse)`), and prices its hybrid iSWA
  /// F16 cache across full-attention and sliding-window layers (row 2909).
  static func validateAndPriceGemma4(
    artifacts: GGUFArtifactSet, kvHeadArray: [UInt64]?,
    layers: UInt64, draft: UInt64, heads: UInt64
  ) throws -> (fullKVBytesPerToken: UInt64, slidingKVBytesPerCell: UInt64, slidingWindow: Int, sharedKVLayers: Int) {
    let numbers = artifacts.numbers, floats = artifacts.floats, arrays = artifacts.architectureArrays
    let names = artifacts.tensorNames
    let prefix = "gemma4."
    func positive(_ key: String, max: UInt64 = 1_048_576) throws -> UInt64 {
      guard let value = numbers[prefix + key], value > 0, value <= max else {
        throw invalid("Missing or invalid Gemma 4 geometry: " + key)
      }
      return value
    }
    guard draft == 0 else {
      throw invalid("Gemma 4 chat checkpoints do not support embedded nextn_predict_layers; pair a gemma4_assistant drafter instead.")
    }
    guard let slidingPattern = arrays[prefix + "attention.sliding_window_pattern"],
      slidingPattern.count == Int(layers),
      slidingPattern.allSatisfy({ $0 <= 1 }),
      slidingPattern.contains(1) else {
      throw invalid("Gemma 4 requires a per-layer attention.sliding_window_pattern array with at least one sliding-window layer.")
    }
    let window = try positive("attention.sliding_window")
    let sharedKV = numbers[prefix + "attention.shared_kv_layers", default: 0]
    guard sharedKV < layers else {
      throw invalid("Gemma 4 attention.shared_kv_layers must be smaller than block_count.")
    }
    let kvFromStart = layers - sharedKV
    // llama.cpp gemma4.cpp:15 asserts hparams.n_layer_kv_from_start >= 2.
    guard kvFromStart >= 2 else {
      throw invalid("Gemma 4 requires at least two non-shared KV layers (block_count - shared_kv_layers >= 2).")
    }
    // llama.cpp llama-kv-cache.cpp:268 asserts each shared layer reuses a source of matching SWA polarity.
    for layer in Int(kvFromStart)..<Int(layers) {
      let isSWA = slidingPattern[layer] != 0
      let reuseSource = Int(kvFromStart) - (isSWA ? 2 : 1)
      guard reuseSource >= 0, (slidingPattern[reuseSource] != 0) == isSWA else {
        throw invalid("Gemma 4 shared KV layer \(layer) has no matching-polarity reuse source at layer \(reuseSource).")
      }
    }
    let perLayerKV: [UInt64]
    if let kvHeadArray {
      guard kvHeadArray.count == Int(layers) else {
        throw invalid("Gemma 4 per-layer attention.head_count_kv must match block_count.")
      }
      perLayerKV = kvHeadArray
    } else if let scalar = numbers[prefix + "attention.head_count_kv"], scalar > 0, scalar <= 4096 {
      perLayerKV = Array(repeating: scalar, count: Int(layers))
    } else {
      throw invalid("Gemma 4 requires an explicit scalar or per-layer attention.head_count_kv.")
    }
    guard perLayerKV.allSatisfy({ $0 > 0 && $0 <= 4096 && heads.isMultiple(of: $0) }) else {
      throw invalid("Gemma 4 per-layer attention.head_count_kv values must be positive divisors of attention.head_count.")
    }
    let keyLength = try positive("attention.key_length")
    let valueLength = try positive("attention.value_length")
    let keyLengthSWA = try positive("attention.key_length_swa")
    let valueLengthSWA = try positive("attention.value_length_swa")
    // llama.cpp gemma4.cpp:49-54 throws when key_length != value_length or key_length_swa != value_length_swa.
    guard keyLength == valueLength, keyLengthSWA == valueLengthSWA else {
      throw invalid("Gemma 4 requires equal key/value dimensions for both full and sliding-window attention.")
    }
    guard let rmsEps = floats[prefix + "attention.layer_norm_rms_epsilon"], rmsEps.isFinite, rmsEps > 0 else {
      throw invalid("Gemma 4 requires a finite positive attention.layer_norm_rms_epsilon.")
    }
    if let ffArray = arrays[prefix + "feed_forward_length"] {
      guard ffArray.count == Int(layers), ffArray.allSatisfy({ $0 > 0 && $0 <= 1_048_576 }) else {
        throw invalid("Gemma 4 feed_forward_length array must cover every layer with positive widths.")
      }
    } else {
      _ = try positive("feed_forward_length")
    }
    let pleDim = numbers[prefix + "embedding_length_per_layer_input", default: 0]
    guard pleDim <= 1_048_576 else {
      throw invalid("Invalid Gemma 4 embedding_length_per_layer_input.")
    }
    let expertCount = numbers[prefix + "expert_count", default: 0]
    let hasMoE = expertCount > 0 || names.contains("blk.0.ffn_gate_inp.weight")
    if hasMoE {
      guard expertCount > 0, expertCount <= 1024 else {
        throw invalid("Gemma 4 MoE requires a valid expert_count in 1...1024.")
      }
      _ = try positive("expert_used_count", max: expertCount)
      if let expFFArray = arrays[prefix + "expert_feed_forward_length"] {
        guard expFFArray.count == Int(layers), expFFArray.allSatisfy({ $0 > 0 && $0 <= 1_048_576 }) else {
          throw invalid("Gemma 4 expert_feed_forward_length array must cover every layer with positive widths.")
        }
      } else {
        _ = try positive("expert_feed_forward_length")
      }
    }
    guard names.contains("token_embd.weight"), names.contains("output_norm.weight") else {
      throw invalid("Gemma 4 requires token_embd.weight and output_norm.weight tensors.")
    }
    if pleDim > 0 {
      guard names.contains("per_layer_token_embd.weight"),
        names.contains("per_layer_model_proj.weight"),
        names.contains("per_layer_proj_norm.weight") else {
        throw invalid("Gemma 4 PLE checkpoint is missing global per-layer input embedding or projection tensors.")
      }
    }
    for layer in 0..<Int(layers) {
      let p = "blk.\(layer)."
      guard names.contains(p + "attn_norm.weight"),
        names.contains(p + "attn_q.weight"),
        names.contains(p + "attn_q_norm.weight"),
        names.contains(p + "attn_output.weight"),
        names.contains(p + "post_attention_norm.weight"),
        names.contains(p + "ffn_norm.weight"),
        names.contains(p + "ffn_gate.weight"),
        names.contains(p + "ffn_up.weight"),
        names.contains(p + "ffn_down.weight"),
        names.contains(p + "post_ffw_norm.weight") else {
        throw invalid("Gemma 4 layer \(layer) is missing required attention, norm or FFN tensors.")
      }
      if layer < Int(kvFromStart) {
        // attn_v.weight is optional on full-attention layers (attention_k_eq_v); attn_k and attn_k_norm are required.
        guard names.contains(p + "attn_k.weight"), names.contains(p + "attn_k_norm.weight") else {
          throw invalid("Gemma 4 KV-owning layer \(layer) is missing attn_k.weight or attn_k_norm.weight.")
        }
      }
      if pleDim > 0 {
        guard names.contains(p + "inp_gate.weight"),
          names.contains(p + "proj.weight"),
          names.contains(p + "post_norm.weight") else {
          throw invalid("Gemma 4 PLE layer \(layer) is missing inp_gate, proj or post_norm tensors.")
        }
      }
      if hasMoE {
        let hasGateUp = names.contains(p + "ffn_gate_up_exps.weight")
          || (names.contains(p + "ffn_gate_exps.weight") && names.contains(p + "ffn_up_exps.weight"))
        guard names.contains(p + "ffn_gate_inp.weight"),
          names.contains(p + "ffn_gate_inp.scale"),
          names.contains(p + "pre_ffw_norm_2.weight"),
          names.contains(p + "post_ffw_norm_1.weight"),
          names.contains(p + "post_ffw_norm_2.weight"),
          hasGateUp,
          names.contains(p + "ffn_down_exps.weight") else {
          throw invalid("Gemma 4 MoE layer \(layer) is missing required router, norm or routed-expert tensors.")
        }
      }
    }
    var fullHeadSum: UInt64 = 0
    var swaHeadSum: UInt64 = 0
    for layer in 0..<Int(kvFromStart) {
      if slidingPattern[layer] != 0 {
        swaHeadSum += perLayerKV[layer]
      } else {
        fullHeadSum += perLayerKV[layer]
      }
    }
    guard fullHeadSum > 0, swaHeadSum > 0 else {
      throw invalid("Gemma 4 requires both full-attention and sliding-window KV-owning layers.")
    }
    let fullKVBytes = try LocalMLXModel.checkedProduct([fullHeadSum, keyLength + valueLength, 2])
    let slidingKVBytes = try LocalMLXModel.checkedProduct([swaHeadSum, keyLengthSWA + valueLengthSWA, 2])
    return (fullKVBytes, slidingKVBytes, Int(window), Int(sharedKV))
  }

  /// Validates the exact hparams, attention-gate shapes, and dense/MoE tensors that pinned
  /// llama.cpp's `llama_model_laguna` requires (preventing `GGML_ASSERT` on `key_length == value_length`
  /// and `GGML_ABORT` on unexpected `attn_gate.weight` width), and prices its hybrid iSWA or all-full
  /// F16 cache (row 2985, `specs/model-family-laguna-row2985.md`).
  static func validateAndPriceLaguna(
    artifacts: GGUFArtifactSet, kvHeadArray: [UInt64]?,
    layers: UInt64, draft: UInt64, embedding: UInt64, heads: UInt64,
    keyLength: UInt64, valueLength: UInt64
  ) throws -> (fullKVBytesPerToken: UInt64, slidingKVBytesPerCell: UInt64, slidingWindow: Int) {
    let numbers = artifacts.numbers, floats = artifacts.floats, arrays = artifacts.architectureArrays
    let names = artifacts.tensorNames, dimensions = artifacts.tensorDimensions
    let prefix = "laguna."
    func positive(_ key: String, max: UInt64 = 1_048_576) throws -> UInt64 {
      guard let value = numbers[prefix + key], value > 0, value <= max else {
        throw invalid("Missing or invalid Laguna geometry: " + key)
      }
      return value
    }
    guard draft == 0 else {
      throw invalid("Laguna checkpoints do not support embedded nextn_predict_layers.")
    }
    // llama.cpp laguna.cpp:172 asserts n_embd_head_v == n_embd_head_k.
    guard keyLength == valueLength, keyLength % 2 == 0 else {
      throw invalid("Laguna requires equal, even attention key and value head dimensions.")
    }
    guard let rmsEps = floats[prefix + "attention.layer_norm_rms_epsilon"], rmsEps.isFinite, rmsEps > 0 else {
      throw invalid("Laguna requires a finite positive attention.layer_norm_rms_epsilon.")
    }

    let perLayerHeads: [UInt64]
    if let headArray = arrays[prefix + "attention.head_count"] {
      guard headArray.count == Int(layers) else {
        throw invalid("Laguna per-layer attention.head_count must match block_count.")
      }
      perLayerHeads = headArray
    } else {
      perLayerHeads = Array(repeating: heads, count: Int(layers))
    }

    let perLayerKV: [UInt64]
    if let kvHeadArray {
      guard kvHeadArray.count == Int(layers) else {
        throw invalid("Laguna per-layer attention.head_count_kv must match block_count.")
      }
      perLayerKV = kvHeadArray
    } else if let scalar = numbers[prefix + "attention.head_count_kv"], scalar > 0, scalar <= 4096 {
      perLayerKV = Array(repeating: scalar, count: Int(layers))
    } else {
      throw invalid("Laguna requires an explicit scalar or per-layer attention.head_count_kv.")
    }
    guard zip(perLayerHeads, perLayerKV).allSatisfy({ h, k in
      h > 0 && h <= 4096 && k > 0 && k <= 4096 && h.isMultiple(of: k)
    }) else {
      throw invalid("Laguna per-layer attention.head_count must be positive multiples of attention.head_count_kv.")
    }

    guard let leadingDense = numbers[prefix + "leading_dense_block_count"], leadingDense < layers else {
      throw invalid("Laguna requires leading_dense_block_count smaller than block_count.")
    }
    if leadingDense > 0 {
      _ = try positive("feed_forward_length")
    }

    let expertCount = try positive("expert_count", max: 1024)
    guard expertCount >= 2 else {
      throw invalid("Laguna requires expert_count in 2...1024.")
    }
    _ = try positive("expert_used_count", max: expertCount)
    if let expFFArray = arrays[prefix + "expert_feed_forward_length"] {
      guard expFFArray.count == Int(layers), expFFArray.allSatisfy({ $0 > 0 && $0 <= 1_048_576 }) else {
        throw invalid("Laguna expert_feed_forward_length array must cover every layer with positive widths.")
      }
    } else {
      _ = try positive("expert_feed_forward_length")
    }
    if let sharedFF = numbers[prefix + "expert_shared_feed_forward_length"] {
      guard sharedFF <= 1_048_576 else { throw invalid("Invalid Laguna expert_shared_feed_forward_length.") }
    }
    if let sharedCount = numbers[prefix + "expert_shared_count"] {
      guard sharedCount > 0, sharedCount <= 64 else { throw invalid("Invalid Laguna expert_shared_count.") }
    }
    if let gatingFunc = numbers[prefix + "expert_gating_func"] {
      guard gatingFunc <= 4 else { throw invalid("Invalid Laguna expert_gating_func.") }
    }

    // Optional sliding window: hybrid SWA (S-2.1, XS.2) vs all-full (M.1).
    let window = numbers[prefix + "attention.sliding_window", default: 0]
    guard window <= 1_048_576 else { throw invalid("Invalid Laguna attention.sliding_window.") }
    var isSWA = Array(repeating: false, count: Int(layers))
    if window > 0 {
      if let patternArr = arrays[prefix + "attention.sliding_window_pattern"] {
        guard patternArr.count == Int(layers), patternArr.allSatisfy({ $0 <= 1 }) else {
          throw invalid("Laguna attention.sliding_window_pattern array must match block_count with 0/1 flags.")
        }
        isSWA = patternArr.map { $0 != 0 }
      } else {
        let period = numbers[prefix + "attention.sliding_window_pattern", default: 4]
        guard period <= 512 else { throw invalid("Invalid Laguna sliding_window_pattern period.") }
        // Mirrors `load_swa_pattern(ml, 4, /*dense_first=*/true)`: FULL at il % period == 0.
        isSWA = (0..<Int(layers)).map { il in period == 0 || (UInt64(il) % period != 0) }
      }
      if let ropeDimSWA = numbers[prefix + "rope.dimension_count_swa"] {
        guard ropeDimSWA > 0, ropeDimSWA <= keyLength, ropeDimSWA % 2 == 0 else {
          throw invalid("Invalid Laguna rope.dimension_count_swa.")
        }
      }
    }
    if let ropeDim = numbers[prefix + "rope.dimension_count"] {
      guard ropeDim > 0, ropeDim <= keyLength, ropeDim % 2 == 0 else {
        throw invalid("Invalid Laguna rope.dimension_count.")
      }
    }

    guard names.contains("token_embd.weight"), names.contains("output_norm.weight") else {
      throw invalid("Laguna requires token_embd.weight and output_norm.weight tensors.")
    }
    for layer in 0..<Int(layers) {
      let p = "blk.\(layer)."
      let hasQKV = names.contains(p + "attn_qkv.weight")
        || (names.contains(p + "attn_q.weight") && names.contains(p + "attn_k.weight") && names.contains(p + "attn_v.weight"))
      guard names.contains(p + "attn_norm.weight"), hasQKV,
        names.contains(p + "attn_output.weight"),
        names.contains(p + "attn_q_norm.weight"),
        names.contains(p + "attn_k_norm.weight"),
        names.contains(p + "attn_gate.weight"),
        names.contains(p + "ffn_norm.weight") else {
        throw invalid("Laguna layer \(layer) is missing required attention, QK-norm, attention-gate or FFN-norm tensors.")
      }
      // Mirrors `laguna.cpp:116-121`: attn_gate width must be EXACTLY per-head (n_head) or per-element (n_head * head_dim).
      let nHead = perLayerHeads[layer]
      let expectedPerHead = nHead
      let expectedPerElem = try LocalMLXModel.checkedProduct([nHead, keyLength])
      guard let gateDims = dimensions[p + "attn_gate.weight"], gateDims.count == 2,
        gateDims[0] == embedding, (gateDims[1] == expectedPerHead || gateDims[1] == expectedPerElem) else {
        throw invalid("Laguna layer \(layer) attn_gate.weight must have shape [\(embedding), \(expectedPerHead)] (per-head) or [\(embedding), \(expectedPerElem)] (per-element).")
      }
      if UInt64(layer) < leadingDense {
        guard names.contains(p + "ffn_gate.weight"),
          names.contains(p + "ffn_up.weight"),
          names.contains(p + "ffn_down.weight") else {
          throw invalid("Laguna leading dense layer \(layer) is missing FFN tensors.")
        }
      } else {
        guard names.contains(p + "ffn_gate_inp.weight"),
          names.contains(p + "exp_probs_b.bias"),
          names.contains(p + "ffn_gate_exps.weight"),
          names.contains(p + "ffn_up_exps.weight"),
          names.contains(p + "ffn_down_exps.weight"),
          names.contains(p + "ffn_gate_shexp.weight"),
          names.contains(p + "ffn_up_shexp.weight"),
          names.contains(p + "ffn_down_shexp.weight") else {
          throw invalid("Laguna MoE layer \(layer) is missing required router, bias, routed-expert or shared-expert tensors.")
        }
      }
    }

    var fullHeadSum: UInt64 = 0
    var swaHeadSum: UInt64 = 0
    for layer in 0..<Int(layers) {
      if isSWA[layer] {
        swaHeadSum += perLayerKV[layer]
      } else {
        fullHeadSum += perLayerKV[layer]
      }
    }
    let fullKVBytes = try LocalMLXModel.checkedProduct([fullHeadSum, keyLength + valueLength, 2])
    let slidingKVBytes = swaHeadSum > 0
      ? try LocalMLXModel.checkedProduct([swaHeadSum, keyLength + valueLength, 2])
      : 0
    return (fullKVBytes, slidingKVBytes, swaHeadSum > 0 ? Int(window) : 0)
  }

  /// Validates and prices Thinking Machines `inkling2` and `inkling2_loop` GGUFs (`llama.cpp/src/models/inkling2.cpp`,
  /// `specs/orvlet-engine-inkling-family.md`), accounting for hybrid iSWA + full attention across loop passes plus
  /// per-logical-layer causal short-convolution recurrent state.
  static func validateAndPriceInkling(
    architecture: String, artifacts: GGUFArtifactSet, kvHeadArray: [UInt64]?,
    layers: UInt64, draft: UInt64, embedding: UInt64, heads: UInt64,
    keyLength: UInt64, valueLength: UInt64
  ) throws -> (fullKVBytesPerToken: UInt64, slidingKVBytesPerCell: UInt64, slidingWindow: Int, shortConvStateBytes: UInt64) {
    let numbers = artifacts.numbers, arrays = artifacts.architectureArrays
    let prefix = architecture + "."
    guard draft == 0 else {
      throw invalid("Inkling GGUF checkpoints do not support embedded nextn_predict_layers.")
    }
    guard let pattern = arrays[prefix + "attention.sliding_window_pattern"],
      pattern.count == Int(layers), pattern.allSatisfy({ $0 <= 1 }) else {
      throw invalid("Inkling requires a per-layer attention.sliding_window_pattern array matching block_count.")
    }
    guard let window = numbers[prefix + "attention.sliding_window"], window > 0, window <= 1_048_576 else {
      throw invalid("Inkling requires a positive attention.sliding_window.")
    }
    guard let shortConvCache = numbers[prefix + "shortconv.l_cache"], (2...64).contains(shortConvCache) else {
      throw invalid("Inkling requires shortconv.l_cache in 2...64.")
    }
    let perLayerKV: [UInt64]
    if let kvHeadArray {
      guard kvHeadArray.count == Int(layers) else {
        throw invalid("Inkling per-layer attention.head_count_kv must match block_count.")
      }
      perLayerKV = kvHeadArray
    } else if let scalar = numbers[prefix + "attention.head_count_kv"], scalar > 0, scalar <= 4096 {
      perLayerKV = Array(repeating: scalar, count: Int(layers))
    } else {
      throw invalid("Inkling requires a scalar or per-layer attention.head_count_kv.")
    }
    let keyLengthSWA = numbers[prefix + "attention.key_length_swa"] ?? keyLength
    let valueLengthSWA = numbers[prefix + "attention.value_length_swa"] ?? valueLength
    let loopStart = numbers[prefix + "loop.start", default: 0]
    let loopEnd = numbers[prefix + "loop.end", default: 0]
    let loopCount = max(UInt64(1), numbers[prefix + "loop.count", default: 1])
    guard loopEnd <= layers, loopStart <= loopEnd, loopCount <= 32 else {
      throw invalid("Invalid Inkling loop range or loop count.")
    }
    var fullHeadSum: UInt64 = 0
    var swaHeadSum: UInt64 = 0
    var logicalLayers: UInt64 = 0
    var maxSconvChannels: UInt64 = 0
    for layer in 0..<Int(layers) {
      let il = UInt64(layer)
      let passes: UInt64 = (loopCount > 1 && il >= loopStart && il < loopEnd) ? loopCount : 1
      logicalLayers += passes
      let kvH = perLayerKV[layer]
      if pattern[layer] != 0 {
        swaHeadSum += kvH * passes
        let ch = kvH * (keyLengthSWA + valueLengthSWA)
        if ch > maxSconvChannels { maxSconvChannels = ch }
      } else {
        fullHeadSum += kvH * passes
        let ch = kvH * (keyLength + valueLength) + embedding
        if ch > maxSconvChannels { maxSconvChannels = ch }
      }
    }
    let fullKVBytes = fullHeadSum > 0
      ? try LocalMLXModel.checkedProduct([fullHeadSum, keyLength + valueLength, 2])
      : 0
    let slidingKVBytes = swaHeadSum > 0
      ? try LocalMLXModel.checkedProduct([swaHeadSum, keyLengthSWA + valueLengthSWA, 2])
      : 0
    // Mirrors llama.cpp inkling2.cpp: co-located shortconv history is (l_cache - 1) x n_sconv_channels floats per logical layer.
    let shortConvBytes = try LocalMLXModel.checkedProduct([logicalLayers, shortConvCache - 1, maxSconvChannels, 4])
    return (fullKVBytes, slidingKVBytes, swaHeadSum > 0 ? Int(window) : 0, shortConvBytes)
  }

  /// Mirrors llama-memory-hybrid-idx and the independent PLE row in llama-memory-recurrent.
  /// Compression pools keys when reading; it does not reduce the one-key-per-token allocation.
  private static func qwen4ExpMemory(artifacts: GGUFArtifactSet, mask: [UInt64],
    layers: UInt64, trunk: UInt64, embedding: UInt64, attention: UInt64
  ) throws -> (indexerBytesPerToken: UInt64, pleHistoryBytes: UInt64) {
    let numbers = artifacts.numbers, arrays = artifacts.architectureArrays, names = artifacts.tensorNames
    let prefix = "qwen4exp."
    func positive(_ key: String) throws -> UInt64 {
      guard let value = numbers[prefix + key], value > 0, value <= 1_048_576 else {
        throw invalid("Missing or invalid Qwen Flash-Next geometry: " + key)
      }
      return value
    }
    let connections = try positive("hyper_connection.count")
    _ = try positive("hyper_connection.low_rank")
    let indexWidth = try positive("attention.indexer.key_length")
    _ = try positive("attention.indexer.head_count")
    _ = try positive("attention.indexer.top_k")
    guard connections > 1,
      try LocalMLXModel.checkedProduct([connections, embedding]) <= UInt32.max else {
      throw invalid("Invalid Qwen Flash-Next hyper-connection dimensions.")
    }
    if let ratios = arrays[prefix + "attention.compress_ratios"] {
      guard ratios.count == Int(layers), ratios.allSatisfy({ $0 <= 1_048_576 }) else {
        throw invalid("Qwen Flash-Next compression ratios must match the complete layer count.")
      }
    } else if let ratio = numbers[prefix + "attention.compress_ratios"], ratio > 1_048_576 {
      throw invalid("Invalid Qwen Flash-Next attention compression ratio.")
    }
    guard names.contains("output_hc_norm.weight"), names.contains("token_embd.weight") else {
      throw invalid("Qwen Flash-Next requires its embedding and final hyper-connection tensors.")
    }
    for layer in 0..<Int(trunk) {
      guard names.contains("blk.\(layer).hc_attn_norm.weight"), names.contains("blk.\(layer).hc_ffn_norm.weight"),
        mask[layer] == 1 || names.contains("blk.\(layer).indexer.k_proj.weight") else {
        throw invalid("Qwen Flash-Next trunk or sparse-attention indexer tensors are incomplete.")
      }
    }
    let indexerBytes = try LocalMLXModel.checkedProduct([attention, indexWidth, 2])
    guard let pleLayers = arrays[prefix + "ple.layers"], !pleLayers.isEmpty else {
      return (indexerBytes, 0)
    }
    guard pleLayers.count == 1, let layer = pleLayers.first, layer < trunk, mask[Int(layer)] == 1 else {
      throw invalid("Qwen Flash-Next requires one PLE module on an existing recurrent trunk layer.")
    }
    let ngram = try positive("ple.ngram_size"), headsPerNgram = try positive("ple.heads_per_ngram")
    let kernel = try positive("ple.conv_kernel")
    _ = try positive("embedding_length_per_layer_input")
    guard (2...8).contains(ngram), let eos = numbers[prefix + "ple.eos_token_id"], eos <= UInt32.max else {
      throw invalid("Invalid Qwen Flash-Next PLE n-gram or reset-token metadata.")
    }
    let heads = try LocalMLXModel.checkedProduct([ngram - 1, headsPerNgram])
    guard heads <= 64,
      let multipliers = arrays[prefix + "ple.layer_multipliers"], multipliers.count >= Int(ngram),
      let offsets = arrays[prefix + "ple.head_offsets"], offsets.count >= Int(heads),
      let sizes = arrays[prefix + "ple.head_vocab_sizes"], sizes.count >= Int(heads) else {
      throw invalid("Qwen Flash-Next PLE hash constants must cover every n-gram and head.")
    }
    for head in 0..<Int(heads) {
      guard offsets[head] <= Int32.max, sizes[head] > 0, sizes[head] <= Int32.max,
        offsets[head] + sizes[head] <= Int32.max else {
        throw invalid("Qwen Flash-Next PLE head ranges exceed the runtime's integer row indexes.")
      }
    }
    guard names.contains("per_layer_token_embd.weight"), names.contains("blk.\(layer).ple_conv1d.weight") else {
      throw invalid("Qwen Flash-Next PLE embedding or convolution tensors are missing.")
    }
    let historyElements = try LocalMLXModel.checkedProduct([kernel - 1, ngram, connections, embedding])
    guard historyElements <= UInt32.max else { throw invalid("Qwen Flash-Next PLE history is too large.") }
    return (indexerBytes, try LocalMLXModel.checkedProduct([historyElements, 4]))
  }

  private static func readUIntArray(key targetKey: String, from url: URL) -> [UInt64]? {
    guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
    defer { try? handle.close() }
    guard let before = try? LocalMLXModel.fileIdentity(url),
          let data = try? handle.read(upToCount: Int(min(before.size, 64 << 20))),
          data.count >= 24,
          data.prefix(4) == Data("GGUF".utf8) else { return nil }
    var offset = 4
    func readUInt(_ count: Int) -> UInt64? {
      guard count >= 0, offset + count <= data.count else { return nil }
      var value: UInt64 = 0
      for i in 0..<count { value |= UInt64(data[offset + i]) << (8 * i) }
      offset += count
      return value
    }
    func skip(_ count: Int) -> Bool {
      guard count >= 0, offset + count <= data.count else { return false }
      offset += count
      return true
    }
    func skipString(limit: Int) -> String? {
      guard let len = readUInt(8), len <= UInt64(limit), offset + Int(len) <= data.count else { return nil }
      let str = String(data: data.subdata(in: offset..<(offset + Int(len))), encoding: .utf8)
      offset += Int(len)
      return str
    }
    func skipValue(_ type: UInt32, inArray: Bool = false) -> Bool {
      switch type {
      case 0, 1, 7: return skip(1)
      case 2, 3: return skip(2)
      case 4, 5, 6: return skip(4)
      case 10, 11, 12: return skip(8)
      case 8:
        guard let len = readUInt(8), len <= (1 << 20) else { return false }
        return skip(Int(len))
      case 9:
        guard !inArray, let elem = readUInt(4), let count = readUInt(8), count <= 2_000_000 else { return false }
        for _ in 0..<count { if !skipValue(UInt32(elem), inArray: true) { return false } }
        return true
      default: return false
      }
    }
    guard let version = readUInt(4), version == 2 || version == 3,
          let _ = readUInt(8),
          let entries = readUInt(8), entries <= 100_000 else { return nil }
    for _ in 0..<entries {
      guard let key = skipString(limit: 4096), let type = readUInt(4) else { return nil }
      if key == targetKey, type == 9 {
        guard let elem = readUInt(4), let count = readUInt(8), count > 0, count <= 512,
              [UInt64(0), 1, 2, 3, 4, 5, 7, 10, 11].contains(elem) else { return nil }
        var values: [UInt64] = []
        values.reserveCapacity(Int(count))
        for _ in 0..<count {
          let val: UInt64?
          switch elem {
          case 0, 1, 7: val = readUInt(1)
          case 2, 3: val = readUInt(2)
          case 4, 5: val = readUInt(4)
          case 10, 11: val = readUInt(8)
          default: val = nil
          }
          guard let val else { return nil }
          values.append(val)
        }
        return values
      }
      if !skipValue(UInt32(type)) { return nil }
    }
    return nil
  }

  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }
}
