// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// ModelOpt stores the reconstruction multiplier, whereas MLX's globalScale argument
/// expects the tensor amax. Apply the original float32 multiplier once per selected
/// expert without rounding it into an E4M3 block scale or materializing dense banks.
final class NativeNVFP4ExpertProjection: Module, NativeNemotronExpertProjection {
  @ParameterInfo var weight: MLXArray
  @ParameterInfo var scales: MLXArray
  @ParameterInfo var multiplier: MLXArray

  init(weight: MLXArray, scales: MLXArray, multiplier: MLXArray) {
    self.weight = weight
    self.scales = scales
    self.multiplier = multiplier
    super.init()
  }

  func callAsFunction(_ x: MLXArray, _ indices: MLXArray, sortedIndices: Bool) -> MLXArray {
    let lhsIdx = sortedIndices ? nil : NativeHotPathLHSIndexCache.indices(
      lhsBatchDims: Array(x.shape.dropLast(2)), rhsDims: indices.shape)
    let product = gatherQuantizedMM(x.asType(.float32), weight, scales: scales,
      lhsIndices: lhsIdx, rhsIndices: indices, groupSize: 16, bits: 4, mode: .nvfp4, sortedIndices: sortedIndices)
    return (product * multiplier[indices].expandedDimensions(axes: [-1, -2])).asType(x.dtype)
  }
}

/// Dense ModelOpt projections use the same multiplier convention. An FP8 weight
/// is an MXFP8 matrix with unit E8M0 group scales (byte 127).
final class NativeNemotronPackedLinear: Linear {
  @ParameterInfo var scales: MLXArray
  @ParameterInfo var multiplier: MLXArray
  let mode: QuantizationMode

  init(weight: MLXArray, scales: MLXArray, multiplier: MLXArray, mode: QuantizationMode, bias: MLXArray?) {
    self.scales = scales
    self.multiplier = multiplier
    self.mode = mode
    super.init(weight: weight, bias: bias)
  }

  override func callAsFunction(_ x: MLXArray) -> MLXArray {
    let nvfp4 = mode == .nvfp4
    let dot = quantizedMM(x.asType(.float32), weight, scales: scales, biases: nil,
      groupSize: nvfp4 ? 16 : 32, bits: nvfp4 ? 4 : 8, mode: mode)
    let result = (dot * multiplier).asType(x.dtype)
    return bias.map { result + $0 } ?? result
  }
}

enum NativeNemotronSuperVLModel {
  static func layout(_ config: [String: Any]) -> NativeModelOptImport.Layout? {
    let architectures = config["architectures"] as? [String] ?? []
    guard config["model_type"] as? String == "nemotron_h_omni", config["vision_config"] != nil,
      architectures.isEmpty || architectures == ["NemotronH_Omni_Reasoning_V3"],
      let llm = (config["llm_config"] ?? config["text_config"]) as? [String: Any],
      llm["model_type"] as? String == "nemotron_h",
      (llm["n_group"] as? Int ?? 1) == 1, (llm["topk_group"] as? Int ?? 1) == 1,
      (llm["mlp_hidden_act"] as? String ?? "relu2") == "relu2",
      let layout = NativeModelOptImport.layout(config), layout.groupSize == 16,
      ["modelopt", "modelopt_mixed", "nvfp4"].contains(layout.method),
      layout.algorithms.contains(.nvfp4), !layout.algorithms.contains(.fp8Block)
    else { return nil }
    return layout
  }

  /// Direct packed ModelOpt NVFP4/FP8 admission for text-only `nemotron_h` (`NemotronHForCausalLM`)
  /// checkpoints such as `nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-NVFP4` (row #2549).
  static func languageLayout(_ config: [String: Any], sidecar: [String: Any]? = nil) -> NativeModelOptImport.Layout? {
    let architectures = config["architectures"] as? [String] ?? []
    guard config["model_type"] as? String == "nemotron_h", config["vision_config"] == nil,
      architectures.isEmpty || architectures == ["NemotronHForCausalLM"],
      (config["n_group"] as? Int ?? 1) == 1, (config["topk_group"] as? Int ?? 1) == 1,
      (config["mlp_hidden_act"] as? String ?? "relu2") == "relu2",
      let layout = NativeModelOptImport.layout(config, sidecar: sidecar), layout.groupSize == 16,
      ["modelopt", "modelopt_mixed", "nvfp4"].contains(layout.method),
      layout.algorithms.contains(.nvfp4), !layout.algorithms.contains(.fp8Block)
    else { return nil }
    return layout
  }

  static func load(_ selected: LocalMLXModel, config: [String: Any], layout: NativeModelOptImport.Layout) async throws -> ModelContainer {
    let directory = selected.directory
    let data = try JSONSerialization.data(withJSONObject: config)
    let resolved = selected.loadConfiguration.resolved
    let tokenizer = try await NativeMLXTokenizerLoader(templates: selected.chatTemplate?.sources,
      isolated: selected.chatTemplate?.custom == true).load(from: resolved.tokenizerDirectory)
    let processorData = try await NativeCheckpointImageProcessor.readMetadata(directory, names: ["preprocessor_config.json"]) ?? data
    let processor = try NativeNemotronHOmniProcessor(configuration: processorData, tokenizer: tokenizer)
    let generationData = try await NativeCheckpointImageProcessor.readMetadata(directory, names: ["generation_config.json"])
    let generation = try generationData.flatMap { try JSONSerialization.jsonObject(with: $0) as? [String: Any] }
    let loadTask = Task.detached(priority: Task.currentPriority) {
      let model = try NativeNemotronHOmniVLM(configurationData: data)
      try install(directory: directory, layout: layout, into: model)
      return NativeUncheckedBox(value: model)
    }
    let model = try await withTaskCancellationHandler {
      try await loadTask.value.value
    } onCancel: { loadTask.cancel() }
    let eos = generation?["eos_token_id"] ?? config["eos_token_id"]
    var eosIDs = resolved.eosTokenIds
    if let ids = eos as? [Int] { eosIDs.formUnion(ids) }
    if let id = eos as? Int { eosIDs.insert(id) }
    let configuration = ModelConfiguration(directory: directory, defaultPrompt: resolved.defaultPrompt,
      extraEOSTokens: resolved.extraEOSTokens, stopStrings: resolved.stopStrings, eosTokenIds: eosIDs,
      toolCallFormat: resolved.toolCallFormat ?? model.toolCallFormat,
      reasoningConfig: resolved.reasoningConfig, messageGenerator: resolved.messageGenerator)
    return ModelContainer(context: ModelContext(configuration: configuration, model: model, processor: processor, tokenizer: tokenizer))
  }

  /// Loads a text-only `nemotron_h` ModelOpt NVFP4/FP8 checkpoint directly on the `.language` path
  /// without BF16 expansion; returns `nil` for non-matching checkpoints.
  static func loadLanguageIfApplicable(_ selected: LocalMLXModel) async throws -> ModelContainer? {
    let configURL = selected.directory.appendingPathComponent("config.json")
    guard let config = HubModelFiles.json(configURL) else { return nil }
    let sidecar = HubModelFiles.json(selected.directory.appendingPathComponent("hf_quant_config.json"))
    guard let layout = languageLayout(config, sidecar: sidecar) else { return nil }
    return try await loadLanguage(selected, config: config, layout: layout)
  }

  static func loadLanguage(_ selected: LocalMLXModel, config: [String: Any], layout: NativeModelOptImport.Layout) async throws -> ModelContainer {
    let directory = selected.directory
    let data = try JSONSerialization.data(withJSONObject: config)
    let resolved = selected.loadConfiguration.resolved
    let tokenizer = try await NativeMLXTokenizerLoader(templates: selected.chatTemplate?.sources,
      isolated: selected.chatTemplate?.custom == true).load(from: resolved.tokenizerDirectory)
    let generationData = try await NativeCheckpointImageProcessor.readMetadata(directory, names: ["generation_config.json"])
    let generation = try generationData.flatMap { try JSONSerialization.jsonObject(with: $0) as? [String: Any] }
    let loadTask = Task.detached(priority: Task.currentPriority) {
      let model = try NativeNemotronHOmniVLM(configurationData: data, includeVision: false)
      try install(directory: directory, layout: layout, into: model)
      return NativeUncheckedBox(value: model)
    }
    let model = try await withTaskCancellationHandler {
      try await loadTask.value.value
    } onCancel: { loadTask.cancel() }
    let eos = generation?["eos_token_id"] ?? config["eos_token_id"]
    var eosIDs = resolved.eosTokenIds
    if let ids = eos as? [Int] { eosIDs.formUnion(ids) }
    if let id = eos as? Int { eosIDs.insert(id) }
    let configuration = ModelConfiguration(directory: directory, defaultPrompt: resolved.defaultPrompt,
      extraEOSTokens: resolved.extraEOSTokens, stopStrings: resolved.stopStrings, eosTokenIds: eosIDs,
      toolCallFormat: resolved.toolCallFormat ?? model.toolCallFormat,
      reasoningConfig: resolved.reasoningConfig, messageGenerator: resolved.messageGenerator)
    let processor = NativeNemotronTextProcessor(tokenizer: tokenizer)
    return ModelContainer(context: ModelContext(configuration: configuration, model: model, processor: processor, tokenizer: tokenizer))
  }

  private static func modulePath(forCheckpointBase base: String) -> String {
    if base.hasPrefix("backbone.") || base == "lm_head" {
      return "language_model." + base
    }
    return base
  }

  private static func isMTPBase(_ base: String) -> Bool {
    base.hasPrefix("language_model.mtp.")
      || base.hasPrefix("mtp.")
      || base.hasPrefix("model.mtp.")
      || base.hasPrefix("model.language_model.mtp.")
  }

  static func install(directory: URL, layout: NativeModelOptImport.Layout, into model: NativeNemotronHOmniVLM) throws {
    let index = try NativeSafetensorsHeaders.index(in: directory)
    let plan = try NativeModelOptImport.plan(layout: layout, index: index, foldScalesIn: nil)
    var source: [String: MLXArray] = [:]
    for shard in Set(index.values.map { $0.1.file }).sorted() {
      try Task.checkCancellation()
      source.merge(try loadArrays(url: directory.appendingPathComponent(shard))) { first, _ in first }
    }
    func tensor(_ key: String) throws -> MLXArray {
      guard let value = source.removeValue(forKey: key) else {
        throw CoreFailure(code: "invalid_model", message: "Missing ModelOpt tensor " + key)
      }
      return value
    }
    var weights: [String: MLXArray] = [:]
    for key in plan.copyThrough { weights[key] = try tensor(key) }
    var layers = Dictionary(uniqueKeysWithValues: plan.layers.map { ($0.base, $0) })
    func packed(_ layer: NativeModelOptImport.Layer) throws -> (MLXArray, MLXArray, MLXArray) {
      guard let key = layer.globalScaleName, !layer.globalInverse else {
        throw CoreFailure(code: "invalid_model", message: "Missing ModelOpt reconstruction scale for " + layer.base)
      }
      return (try tensor(layer.weightTensorName).view(dtype: .uint32), try tensor(layer.scaleName), try tensor(key).reshaped([]))
    }

    let modules = Dictionary(uniqueKeysWithValues: model.namedModules())
    let parameters = Dictionary(uniqueKeysWithValues: model.parameters().flattened())
    var replacements: [(String, Module)] = []
    for l in 0..<model.languageConfiguration.numHiddenLayers {
      try Task.checkCancellation()
      let targetPrefix = "language_model.backbone.layers.\(l).mixer"
      let candidatePrefixes = [targetPrefix, "backbone.layers.\(l).mixer"]
      for (projection, target) in [("up_proj", "fc1"), ("down_proj", "fc2")] {
        let path = "\(targetPrefix).switch_mlp.\(target)"
        guard let sourcePrefix = candidatePrefixes.first(where: {
          layers["\($0).experts.0.\(projection)"]?.algorithm == .nvfp4
        }) else { continue }
        var packedWeights: [MLXArray] = [], blockScales: [MLXArray] = [], globals: [MLXArray] = []
        let count = model.languageConfiguration.nRoutedExperts
        for e in 0..<count {
          let base = "\(sourcePrefix).experts.\(e).\(projection)"
          guard let layer = layers.removeValue(forKey: base), layer.algorithm == .nvfp4,
            parameters[path + ".weight"]?.shape == [count, layer.rows, layer.columns] else {
            throw CoreFailure(code: "invalid_model", message: "Incomplete or inconsistent NVFP4 bank at " + base)
          }
          let (w, s, g) = try packed(layer)
          packedWeights.append(w)
          blockScales.append(s)
          globals.append(g)
        }
        let w = stacked(packedWeights), s = stacked(blockScales), g = stacked(globals)
        eval(w, s, g)
        guard (isFinite(g) .&& (g .> 0)).all().item(Bool.self) else {
          throw CoreFailure(code: "invalid_model", message: "Invalid NVFP4 expert multiplier at " + path)
        }
        replacements.append((path, NativeNVFP4ExpertProjection(weight: w, scales: s, multiplier: g)))
        weights[path + ".weight"] = w
        weights[path + ".scales"] = s
        weights[path + ".multiplier"] = g
      }
    }
    for layer in layers.values where !isMTPBase(layer.base) {
      try Task.checkCancellation()
      let targetPath = modulePath(forCheckpointBase: layer.base)
      guard let linear = modules[targetPath] as? Linear,
        linear.weight.shape == [layer.rows, layer.columns] else {
        throw CoreFailure(code: "invalid_model", message: "Unexpected packed projection " + layer.base)
      }
      let weight: MLXArray, scales: MLXArray, multiplier: MLXArray, mode: QuantizationMode
      switch layer.algorithm {
      case .nvfp4:
        (weight, scales, multiplier) = try packed(layer)
        mode = .nvfp4
      case .fp8:
        guard index[layer.weightTensorName]?.1.dtype == "F8_E4M3", !layer.perRowScale,
          layer.columns.isMultiple(of: 32) else {
          throw CoreFailure(code: "unsupported_format", message: "Expected per-tensor E4M3 with a width divisible by 32 at " + layer.base)
        }
        weight = try tensor(layer.weightTensorName).view(dtype: .uint32)
        scales = MLXArray.full([layer.rows, layer.columns / 32], values: MLXArray(UInt8(127)), dtype: .uint8)
        multiplier = try tensor(layer.scaleName).reshaped([])
        mode = .mxfp8
      case .fp8Block:
        throw CoreFailure(code: "unsupported_format", message: "Unsupported block FP8 at " + layer.base)
      }
      let scalar = multiplier.item(Float.self)
      guard scalar.isFinite, scalar > 0 else {
        throw CoreFailure(code: "invalid_model", message: "Invalid multiplier for " + layer.base)
      }
      let packedLinear = NativeNemotronPackedLinear(weight: weight, scales: scales, multiplier: multiplier,
        mode: mode, bias: linear.bias)
      replacements.append((targetPath, packedLinear))
      weights[targetPath + ".weight"] = weight
      weights[targetPath + ".scales"] = scales
      weights[targetPath + ".multiplier"] = multiplier
    }
    try EngineOQQuantizer.replaceModules(in: model, replacements)
    let sanitized = model.sanitize(weights: weights)
    try model.update(parameters: ModuleParameters.unflattened(sanitized), verify: .all)
    eval(model)
  }
}

private struct NativeNemotronTextProcessor: UserInputProcessor {
  let tokenizer: any Tokenizer

  func prepare(input: UserInput) async throws -> LMInput {
    let messages = DefaultMessageGenerator().generate(from: input)
    let promptTokens = try tokenizer.applyChatTemplate(
      messages: messages, tools: input.tools, additionalContext: input.additionalContext)
    return LMInput(tokens: MLXArray(promptTokens))
  }
}
