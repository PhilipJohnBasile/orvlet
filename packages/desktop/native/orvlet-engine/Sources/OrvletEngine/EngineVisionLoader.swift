// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLLM
import MLXLMCommon
import MLXVLM

/// Which loader serves an MLX model, and loading it (specs/orvlet-engine-vision.md, "Which models
/// accept images").
enum EngineVisionLoader {
  /// Whether the linked MLXVLM implements the family.
  static func registered(_ family: String) async -> Bool {
    await VLMTypeRegistry.shared.contains(family)
  }

  /// The readiness of a family the vision loader serves, or nil when the text loader serves it.
  /// A family with a text implementation too uses the vision loader only when the folder carries
  /// a `vision_config` and a processor configuration.
  static func readiness(family: String, config: [String: Any], hasProcessor: Bool, llm: Bool) async -> NativeModelReadiness? {
    guard NativeModelFamilies.vision.contains(family), await registered(family) else { return nil }
    guard !llm || (config["vision_config"] != nil && hasProcessor) else { return nil }
    return .init(loader: .vision, reason: "MLX vision model: accepts images and text. Files and memory are checked when loading.")
  }

  /// Whether `directory`'s `model.safetensors.index.json` isolates every embedded `mtp.*` tensor
  /// into dedicated MTP-only shard(s) disjoint from all trunk and vision shards (as LayerFit
  /// `model-mtp.safetensors` checkpoints do).
  static func hasDedicatedEmbeddedMTPShards(directory: URL) -> Bool {
    let indexURL = directory.appendingPathComponent("model.safetensors.index.json")
    guard let data = try? Data(contentsOf: indexURL),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let weightMap = root["weight_map"] as? [String: String], !weightMap.isEmpty
    else { return false }
    var mtpShards = Set<String>()
    var baseShards = Set<String>()
    for (tensor, shard) in weightMap {
      guard NativeSafetensorsIndex.isSafeShardPath(shard) else { return false }
      if NativeMTPModel.normalizedEmbeddedMTPName(tensor) != nil {
        mtpShards.insert(shard)
      } else {
        baseShards.insert(shard)
      }
    }
    return !mtpShards.isEmpty && !baseShards.isEmpty && mtpShards.isDisjoint(with: baseShards)
  }

  /// Whether this VLM family cleanly excludes embedded `mtp.*` tensors during `.vision` loading
  /// (either via its own native VLM sanitizer or, for `qwen3_5`/`qwen3_5_moe`, via
  /// `VLMStagingExcludingEmbeddedMTP` when embedded MTP tensors live in dedicated shard(s)).
  static func visionLoaderSkipsEmbeddedMTP(family: String?, directory: URL? = nil) -> Bool {
    guard let family else { return false }
    if ["qwen4_exp", "nemotron_h_omni", "inkling2_loop", "inkling2"].contains(family) {
      return true
    }
    if family == "qwen3_5" || family == "qwen3_5_moe" {
      guard let directory else { return true }
      return hasDedicatedEmbeddedMTPShards(directory: directory)
    }
    return false
  }

  /// Zero-copy temporary staging directory that symlinks a VLM checkpoint's non-MTP files and
  /// rewrites `model.safetensors.index.json` without embedded `mtp.*` entries so stock
  /// `VLMModelFactory.shared._load` loads BF16 `vision_tower` + mixed-precision `language_model`
  /// cleanly without opening `model-mtp.safetensors` or hitting `Qwen35.sanitize`'s MLX early return.
  final class VLMStagingExcludingEmbeddedMTP {
    let directory: URL
    let excludedShards: [String]
    let excludedTensorCount: Int

    init(directory source: URL) throws {
      let indexURL = source.appendingPathComponent("model.safetensors.index.json")
      guard let indexData = try? Data(contentsOf: indexURL),
        var root = try? JSONSerialization.jsonObject(with: indexData) as? [String: Any],
        let weightMap = root["weight_map"] as? [String: String], !weightMap.isEmpty
      else {
        throw CoreFailure(
          code: "invalid_model",
          message: "VLM staging excluding embedded MTP requires model.safetensors.index.json.")
      }
      var filteredMap: [String: String] = [:]
      var mtpShards = Set<String>()
      var baseShards = Set<String>()
      var dropped = 0
      for (tensor, shard) in weightMap {
        guard NativeSafetensorsIndex.isSafeShardPath(shard) else {
          throw CoreFailure(code: "invalid_model", message: "Index names an unsafe shard '\(shard)'.")
        }
        if NativeMTPModel.normalizedEmbeddedMTPName(tensor) != nil {
          mtpShards.insert(shard)
          dropped += 1
        } else {
          baseShards.insert(shard)
          filteredMap[tensor] = shard
        }
      }
      guard dropped > 0, !filteredMap.isEmpty, mtpShards.isDisjoint(with: baseShards) else {
        throw CoreFailure(
          code: "invalid_model",
          message: "Embedded MTP tensors must live in dedicated shard(s) to stage VLM loading cleanly.")
      }
      let fm = FileManager.default
      let staged = fm.temporaryDirectory.appendingPathComponent(
        "orvlet-vlm-no-mtp-\(UUID().uuidString)", isDirectory: true)
      try fm.createDirectory(at: staged, withIntermediateDirectories: true)
      do {
        let entries = try fm.contentsOfDirectory(
          at: source, includingPropertiesForKeys: nil, options: [])
        for entry in entries {
          let name = entry.lastPathComponent
          if name == "model.safetensors.index.json" || mtpShards.contains(name) { continue }
          try fm.createSymbolicLink(
            at: staged.appendingPathComponent(name),
            withDestinationURL: entry.standardizedFileURL)
        }
        root["weight_map"] = filteredMap
        let rewritten = try JSONSerialization.data(withJSONObject: root, options: [.sortedKeys])
        try rewritten.write(to: staged.appendingPathComponent("model.safetensors.index.json"), options: .atomic)
      } catch {
        try? fm.removeItem(at: staged)
        throw error
      }
      self.directory = staged
      self.excludedShards = mtpShards.sorted()
      self.excludedTensorCount = dropped
    }

    func cleanup() {
      try? FileManager.default.removeItem(at: directory)
    }

    deinit {
      cleanup()
    }
  }

  /// Pure-CPU layout summary for LayerFit mixed-precision VLM checkpoints
  /// (4-bit mixed-precision trunk + unquantized BF16 `vision_tower` + 8-bit embedded `mtp.*`,
  /// `specs/qwen-execution-hardening.md` §17).
  struct LayerFitLayoutSummary: Sendable, Equatable {
    let configSummary: Qwen38ServingGuards.LayerFitMixedPrecisionSummary
    let trunkQuantizedModules: Int
    let visionTensorCount: Int
    let embeddedMTPTensorCount: Int
    let embeddedMTPQuantizedModules: Int
    let stagedMTPBits: Int
    let stagedMTPGroupSize: Int
  }

  /// Inspects a LayerFit mixed-precision checkpoint folder using only `config.json`,
  /// `model.safetensors.index.json`, and safetensors headers (0% GPU, zero weight bytes read).
  static func inspectLayerFitMixedPrecisionLayout(directory: URL) throws -> LayerFitLayoutSummary {
    let configURL = directory.appendingPathComponent("config.json")
    guard let configData = try? Data(contentsOf: configURL),
      let configRoot = (try? JSONSerialization.jsonObject(with: configData)) as? [String: Any]
    else {
      throw CoreFailure(code: "invalid_model", message: "LayerFit layout inspection requires a readable config.json.")
    }
    let configSummary: Qwen38ServingGuards.LayerFitMixedPrecisionSummary
    switch Qwen38ServingGuards.inspectLayerFitMixedPrecisionConfig(configRoot) {
    case .valid(let summary):
      configSummary = summary
    case .invalid(let code, let message):
      throw CoreFailure(code: code, message: message)
    }
    let indexURL = directory.appendingPathComponent("model.safetensors.index.json")
    guard let indexData = try? Data(contentsOf: indexURL),
      let indexRoot = (try? JSONSerialization.jsonObject(with: indexData)) as? [String: Any],
      let weightMap = indexRoot["weight_map"] as? [String: String], !weightMap.isEmpty
    else {
      throw CoreFailure(code: "invalid_model", message: "LayerFit layout inspection requires model.safetensors.index.json.")
    }
    var shardHeadersCache: [String: [String: Any]] = [:]
    var trunkQuantizedModules = 0
    var visionTensorCount = 0
    var embeddedMTPTensorCount = 0
    var embeddedMTPQuantizedModules = 0
    for (tensor, shard) in weightMap {
      guard NativeSafetensorsIndex.isSafeShardPath(shard) else {
        throw CoreFailure(code: "invalid_model", message: "LayerFit index names an unsafe shard '\(shard)'.")
      }
      let headers: [String: Any]
      if let cached = shardHeadersCache[shard] {
        headers = cached
      } else {
        let loaded = try NativeSafetensorsIndex.shardHeaders(directory: directory, file: shard)
        shardHeadersCache[shard] = loaded
        headers = loaded
      }
      guard let entry = headers[tensor] as? [String: Any],
        let dtype = entry["dtype"] as? String
      else {
        throw CoreFailure(code: "invalid_model", message: "LayerFit shard '\(shard)' is missing header metadata for '\(tensor)'.")
      }
      if NativeSafetensorsIndex.isVisionTensor(tensor) {
        guard !tensor.hasSuffix(".scales"), !tensor.hasSuffix(".biases"),
          ["BF16", "F16", "F32"].contains(dtype)
        else {
          throw CoreFailure(
            code: "invalid_layerfit_vision_tower_precision",
            message: "LayerFit vision tensor '\(tensor)' must remain unquantized floating-point (found \(dtype)).")
        }
        visionTensorCount += 1
      } else if NativeMTPModel.normalizedEmbeddedMTPName(tensor) != nil {
        embeddedMTPTensorCount += 1
        if tensor.hasSuffix(".scales") {
          embeddedMTPQuantizedModules += 1
        }
      } else if tensor.hasSuffix(".scales") {
        trunkQuantizedModules += 1
      }
    }
    guard visionTensorCount > 0 else {
      throw CoreFailure(code: "missing_layerfit_bf16_vision_tower", message: "LayerFit checkpoint has no BF16 vision_tower tensors.")
    }
    guard trunkQuantizedModules > 0 else {
      throw CoreFailure(code: "invalid_layerfit_trunk_quantization", message: "LayerFit checkpoint has no quantized trunk projections.")
    }
    guard embeddedMTPTensorCount > 0, embeddedMTPQuantizedModules > 0 else {
      throw CoreFailure(code: "missing_or_inconsistent_layerfit_mtp_quantization", message: "LayerFit checkpoint has no prequantized embedded mtp.* tensors.")
    }
    guard let staged = NativeMTPModel.resolvedStagingQuantization(
      configRoot: configRoot, hasPrequantizedTensors: embeddedMTPQuantizedModules > 0),
      let stagedBits = staged.quantization["bits"] as? Int,
      let stagedGroup = staged.quantization["group_size"] as? Int,
      stagedBits == 8, stagedGroup == configSummary.mtpGroupSize
    else {
      throw CoreFailure(
        code: "invalid_layerfit_mtp_quantization",
        message: "LayerFit embedded MTP staging quantization did not resolve to 8-bit group \(configSummary.mtpGroupSize).")
    }
    return LayerFitLayoutSummary(
      configSummary: configSummary,
      trunkQuantizedModules: trunkQuantizedModules,
      visionTensorCount: visionTensorCount,
      embeddedMTPTensorCount: embeddedMTPTensorCount,
      embeddedMTPQuantizedModules: embeddedMTPQuantizedModules,
      stagedMTPBits: stagedBits,
      stagedMTPGroupSize: stagedGroup)
  }

  /// The loader a load uses. A quantized key/value cache and load-time weight quantization
  /// (specs/orvlet-engine-in-situ-quantization-row-1207.md) are text-loader features: a vision model
  /// with a text implementation then loads as text (and refuses images); a vision-only family is refused.
  /// A DFlash 2 draft (`textOnly`) is a text-loader feature too: it captures hidden states from the
  /// text implementation's layers (specs/dflash2-speculation.md, "Hidden-state capture").
  static func effectiveLoader(_ model: LocalMLXModel, precision: KVCachePrecision,
    weightQuantization: Bool = false, textOnly: Bool = false) async throws -> NativeModelLoader {
    let config = HubModelFiles.json(model.directory.appendingPathComponent("config.json")) ?? [:]
    let family = config["model_type"] as? String
    // An oQ or LayerFit pack can embed its MTP head in the indexed shards (`mtp.*` / `model-mtp.safetensors`).
    // Families covered by `visionLoaderSkipsEmbeddedMTP(family:directory:)` exclude `mtp.*` before
    // `Module.update` (native sanitizer or `VLMStagingExcludingEmbeddedMTP` for dedicated shards),
    // preserving BF16 `vision_tower` residency at full-precision KV cache. Shared-shard embedded MTP
    // packs and other VLM families honestly fall back to `.language`.
    let embeddedMTP = !visionLoaderSkipsEmbeddedMTP(family: family, directory: model.directory)
      && NativeMTPModel.hasEmbeddedHead(model.directory)
    guard model.loader == .vision,
      precision != .float16 || weightQuantization || textOnly || embeddedMTP
    else { return model.loader }
    if NativeNemotronSuperVLModel.layout(config) != nil {
      throw CoreFailure(code: "unavailable_capability",
        message: "Raw ModelOpt Super-VL requires the packed vision loader and full-precision KV cache. This request requires the language loader.")
    }
    await NativeQwenArchitectureRegistration.register()
    await NativeNaiveN05ArchitectureRegistration.register()
    await NativeSpark25ArchitectureRegistration.register()
    await NativeDeepseekV4ArchitectureRegistration.register()
    await NativeQwen4ExpArchitectureRegistration.register()
    await NativeCloverMoeArchitectureRegistration.register()
    await NativeDreamDiffusionArchitectureRegistration.register()
    await NativeGlm5NextArchitectureRegistration.register()
    await NativePrismHadamardRegistration.register()
    await NativeDoryArchitectureRegistration.register()
    await NativeMiniMaxM2ArchitectureRegistration.register()
    await NativeLagunaArchitectureRegistration.register()
    await NativeHy4FlashArchitectureRegistration.register()
    await NativePopularModelFamiliesRegistration.registerAll()
    if let family = config["model_type"] as? String, await LLMTypeRegistry.shared.contains(family) { return .language }
    throw CoreFailure(code: "unavailable_capability", message: textOnly
      ? "This vision model has no text-only implementation, so it cannot take a DFlash 2 draft."
      : embeddedMTP
      ? "This vision model has no text-only implementation, so its embedded MTP head cannot load."
      : weightQuantization
      ? "This vision model has no text-only implementation, so its weights load at their own precision."
      : "This vision model runs only with a 16-bit key/value cache. Load it at full precision.")
  }

  /// Whether a multimodal MLX model can load its text trunk via the `.language` loader (skipping
  /// vision tensors via `OrvletSkippedWeights`) while deferring vision tower residency until the
  /// first image arrives (`specs/on-demand-vision-residency.md`).
  static func canLoadLanguageTrunk(_ model: LocalMLXModel) async -> Bool {
    guard model.loader == .vision, model.visionWeightsBytes > 0,
      let config = HubModelFiles.json(model.directory.appendingPathComponent("config.json")),
      let family = config["model_type"] as? String,
      NativeNemotronSuperVLModel.layout(config) == nil else { return false }
    await NativeQwenArchitectureRegistration.register()
    await NativeNaiveN05ArchitectureRegistration.register()
    await NativeSpark25ArchitectureRegistration.register()
    await NativeDeepseekV4ArchitectureRegistration.register()
    await NativeQwen4ExpArchitectureRegistration.register()
    await NativeCloverMoeArchitectureRegistration.register()
    await NativeDreamDiffusionArchitectureRegistration.register()
    await NativeGlm5NextArchitectureRegistration.register()
    await NativePrismHadamardRegistration.register()
    await NativeDoryArchitectureRegistration.register()
    await NativeMiniMaxM2ArchitectureRegistration.register()
    await NativeLagunaArchitectureRegistration.register()
    await NativeHy4FlashArchitectureRegistration.register()
    await NativePopularModelFamiliesRegistration.registerAll()
    return await LLMTypeRegistry.shared.contains(family)
  }

  /// Loads the model's container with the given loader.
  static func load(_ model: LocalMLXModel, loader: NativeModelLoader) async throws -> ModelContainer {
    switch loader {
    case .vision:
      await NativeQwenArchitectureRegistration.register()
      await NativePopularModelFamiliesRegistration.registerAll()
      if let glm5Next = try await NativeGlm5NextVisionRegistration.load(model) { return glm5Next }
      if let qwen4Exp = try await NativeQwen4ExpVisionRegistration.load(model) { return qwen4Exp }
      if let nemotronOmni = try await NativeNemotronHOmniRegistration.load(model) { return nemotronOmni }
      if let inklingVLM = try await NativeInkling2VisionRegistration.load(model) { return inklingVLM }
      if let bonsaiVLM = try await NativePrismHadamardBonsai25VLM.load(model) { return bonsaiVLM }
      // Exclude dedicated embedded MTP shards (e.g. LayerFit `model-mtp.safetensors`) via a
      // zero-copy symlink staging directory with a filtered `model.safetensors.index.json`, so
      // `VLMModelFactory` keeps BF16 `vision_tower` + mixed-precision `language_model` without
      // opening `model-mtp.safetensors` or hitting `Qwen35.sanitize`'s MLX early return.
      let visionConfig = HubModelFiles.json(model.directory.appendingPathComponent("config.json"))
      let visionFamily = visionConfig?["model_type"] as? String
      var loadConfig = model.loadConfiguration.resolved
      let mtpExcludedStaging: VLMStagingExcludingEmbeddedMTP? =
        (visionFamily == "qwen3_5" || visionFamily == "qwen3_5_moe")
        && hasDedicatedEmbeddedMTPShards(directory: model.directory)
        ? try VLMStagingExcludingEmbeddedMTP(directory: model.directory)
        : nil
      defer { mtpExcludedStaging?.cleanup() }
      if let mtpExcludedStaging {
        loadConfig.modelDirectory = mtpExcludedStaging.directory
      }
      var context = try await VLMModelFactory.shared._load(
        configuration: loadConfig, tokenizerLoader: NativeMLXTokenizerLoader(templates: model.chatTemplate?.sources, isolated: model.chatTemplate?.custom == true))
      if mtpExcludedStaging != nil {
        let loaded = context.configuration
        context.configuration = ModelConfiguration(
          directory: model.directory,
          tokenizerSource: loaded.tokenizerSource,
          defaultPrompt: loaded.defaultPrompt,
          extraEOSTokens: loaded.extraEOSTokens,
          stopStrings: loaded.stopStrings,
          eosTokenIds: loaded.eosTokenIds,
          toolCallFormat: loaded.toolCallFormat,
          reasoningConfig: loaded.reasoningConfig,
          messageGenerator: loaded.messageGenerator)
      }
      context.processor = try await NativeCheckpointImageProcessor.wrap(context.processor, directory: model.directory,
        tokenizer: context.tokenizer, idefics: (context.model as? Idefics3)?.config,
        pixtral: NativePixtralImageProcessor.Geometry(context.model))
      return ModelContainer(context: context)
    case .language:
      await NativeQwenArchitectureRegistration.register()
      await NativeNaiveN05ArchitectureRegistration.register()
      await NativeSpark25ArchitectureRegistration.register()
      await NativeDeepseekV4ArchitectureRegistration.register()
      await NativeQwen4ExpArchitectureRegistration.register()
      await NativeCloverMoeArchitectureRegistration.register()
    await NativeDreamDiffusionArchitectureRegistration.register()
      await NativeGlm5NextArchitectureRegistration.register()
      await NativePrismHadamardRegistration.register()
      await NativeDoryArchitectureRegistration.register()
      await NativeMiniMaxM2ArchitectureRegistration.register()
      await NativeLagunaArchitectureRegistration.register()
      await NativeHy4FlashArchitectureRegistration.register()
      await NativePopularModelFamiliesRegistration.registerAll()
      // JANGH2 packs: cross-check packed bank headers against the architecture
      // contract before any weight byte is loaded (specs/naive-n05-flash-architecture.md).
      try NativeNaiveN05Preflight.inspect(directory: model.directory)
      // qwen4_exp: bank headers and the file-backed PLE tables are admitted and bound
      // for this load only (specs/qwen4-exp-architecture.md).
      // glm5_next: bank headers and the JANGH sidecar are admitted and bound for
      // this load only (specs/glm5-next-architecture.md).
      // prism_hadamard_qwen35: the transform contract, packed tensor headers and sign vectors are
      // admitted and bound for this load only (specs/orvlet-engine-prism-hadamard-qwen35.md).
      // Text-only loads of multimodal checkpoints skip vision-only tensors as each shard opens so
      // their mapped buffers are never held alongside the text trunk (rows 2013/2616).
      let existingSkip = OrvletSkippedWeights.predicate(for: model.directory)
      let skipVision = model.visionWeightsBytes > 0
      if skipVision {
        OrvletSkippedWeights.register(directory: model.directory) { name in
          if NativeSafetensorsIndex.isVisionTensor(name) { return true }
          return existingSkip?(name) ?? false
        }
      }
      defer {
        if skipVision {
          if let existingSkip {
            OrvletSkippedWeights.register(directory: model.directory, skip: existingSkip)
          } else {
            OrvletSkippedWeights.unregister(directory: model.directory)
          }
        }
      }
      return try await NativePrismHadamardPreflight.loading(directory: model.directory) {
        try await NativeGlm5NextPreflight.loading(directory: model.directory) {
          try await NativeQwen4ExpPreflight.loading(directory: model.directory) {
            if let wisp21 = try await NativeWisp21TargetLoader.loadIfApplicable(model) {
              return wisp21
            }
            if let hy4 = try await NativeHy4FlashPreflight.loadIfApplicable(model) {
              return hy4
            }
            if let inklingPacked = try await NativeInklingPackedLoader.loadIfApplicable(model) {
              return inklingPacked
            }
            if let nemotronPacked = try await NativeNemotronSuperVLModel.loadLanguageIfApplicable(model) {
              return nemotronPacked
            }
            let loadLanguage: () async throws -> ModelContainer = {
              let factory = NativeSnapMLAFactory.forLanguageModel(family: model.loadConfiguration.family)
              return ModelContainer(context: try await factory._load(
                configuration: model.loadConfiguration.resolved,
                tokenizerLoader: NativeMLXTokenizerLoader(
                  templates: model.chatTemplate?.sources, isolated: model.chatTemplate?.custom == true)))
            }
            if model.loadConfiguration.family == "maxwell_moe" {
              guard LLMModelFactory.orvletWeightLoading == nil else {
                throw CoreFailure(code: "unavailable_capability",
                  message: "Maxwell requires its original weights and does not support load-time weight transforms.")
              }
              return try await LLMModelFactory.$orvletWeightLoading.withValue(MaxwellWeightPlan.loading, operation: loadLanguage)
            }
            if LLMModelFactory.orvletWeightLoading == nil,
              let customLoading = NativeQwen35MoEPerExpertStacker.weightLoading(
                directory: model.directory, skipVision: skipVision)
                ?? NativeFalconH1LegacyMultiplierFix.weightLoading(directory: model.directory)
                ?? NativeNVFP4GlobalScaleMoELoader.weightLoading(
                  directory: model.directory, skipVision: skipVision) {
              return try await LLMModelFactory.$orvletWeightLoading.withValue(customLoading, operation: loadLanguage)
            }
            return try await loadLanguage()
          }
        }
      }
    case .gguf:
      throw CoreFailure(code: "invalid_input", message: "A GGUF model loads with llama.cpp, not MLX.")
    }
  }

  /// A request with images needs an MLX vision model or a GGUF model with an attached `mmproj` projector.
  static func checkImages(_ request: LocalInferenceRequest, acceptsImages: Bool, gguf: Bool, acceptsVideo: Bool = false) throws {
    if EngineImageInput.hasVideo(request), acceptsImages, !acceptsVideo {
      throw CoreFailure(code: "unavailable_capability", message: gguf
        ? "The loaded GGUF vision model accepts images through llama.cpp mtmd, not video."
        : "The loaded vision model's processor does not read video. Video works with SmolVLM2 and Qwen2-VL, Qwen2.5-VL, Qwen3-VL and Qwen3.5-family vision models.")
    }
    guard EngineImageInput.hasImages(request), !acceptsImages else { return }
    throw CoreFailure(code: "unavailable_capability", message: gguf
      ? "The loaded GGUF model does not support images: no sibling mmproj*.gguf vision projector was attached. Choose an MLX vision model or a GGUF model with an mmproj projector (GET /v1/models lists \"vision\")."
      : "The loaded model does not support images: it is a text model, or a vision model loaded with a quantized key/value cache. Choose an MLX vision model loaded at full precision (GET /v1/models lists \"vision\").")
  }

  /// Discovery reports `vision` for a chat model only when this engine accepts images for it.
  static func adjustCapabilities(_ entry: inout EngineCatalogEntry, readiness: NativeModelReadiness) {
    guard entry.kind == "chat", var capabilities = entry.capabilities else { return }
    capabilities.removeAll { $0 == "vision" || $0 == "audio" }
    if readiness.loader == .vision
      || (readiness.loader == .gguf && GGUFVisionSupport.discoverProjector(for: entry.location) != nil) {
      capabilities.append("vision")
    }
    // Audio input (specs/orvlet-engine-audio-input.md): a Gemma 4 Unified checkpoint with a
    // non-empty audio_config, or a Gemma 4 checkpoint with the conformer audio tower, loaded
    // through the vision loader.
    if readiness.loader == .vision, let config = HubModelFiles.json(entry.location.appendingPathComponent("config.json")),
      (config["model_type"] as? String == "gemma4_unified"
        && (config["audio_config"] as? [String: Any]).map { !$0.isEmpty } == true)
        || EngineAudioInput.hasConformerAudio(config) {
      capabilities.append("audio")
    }
    entry.capabilities = capabilities
  }
}
