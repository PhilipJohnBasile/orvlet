// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: admitted by the engine governor.

import CryptoKit
import Foundation
import MLX
import MLXEmbedders
import MLXLMCommon

enum NativeEmbeddingBackend: String, Codable, Equatable, Sendable {
  case mlx
  case coreML
}

/// Dense sentence encoders have their own model, pooling, token and memory
/// contracts. They must never be admitted through the conversational decoder.
struct NativeEmbeddingSelection: Sendable {
  struct Choice: Codable, Equatable, Sendable {
    let directory: URL
    let label: String
    let identity: KnowledgeEmbeddingIdentity
    let maximumTokens: Int
    let pooling: String
    let backend: NativeEmbeddingBackend
    let lowercase: Bool
    var checkpointNormalize: Bool? = nil
    var checkpointTruncationSide: String? = nil
  }
  let choice: Choice
  let files: [(String, LocalMLXModel.FileIdentity)]
  let weightsBytes: UInt64
  let scratchBytes: UInt64
  let mpnet: NativeMPNetGeometry?
  let bert: NativeBertSentenceGeometry?
  static let runtime = NativeEmbeddingRuntime.mlx
  static let families: Set<String> = [
    "bert", "roberta", "xlm-roberta", "mpnet",
    "nomic_bert", "distilbert", "lfm2", "gemma3", "gemma3_text", "gemma3n",
  ]
  private static let optionalFiles = ["config_sentence_transformers.json", "special_tokens_map.json", "added_tokens.json", "vocab.txt", "merges.txt", "tokenizer.model", "sentencepiece.bpe.model"]

  static func isCandidate(family: String, architectures: [String], config: [String: Any]) -> Bool {
    guard families.contains(family) else { return false }
    switch family {
    case "mpnet":
      return architectures.contains(where: { ["MPNetModel", "MPNetForMaskedLM"].contains($0) })
    case "bert", "roberta", "xlm-roberta":
      return architectures.contains(where: { ["BertModel", "RobertaModel", "XLMRobertaModel"].contains($0) })
    case "distilbert":
      return architectures.contains(where: { ["DistilBertModel", "DistilBertForMaskedLM"].contains($0) })
    case "nomic_bert":
      return architectures.contains(where: { ["NomicBertModel", "NomicBertForMaskedLM"].contains($0) })
    case "lfm2":
      return architectures.contains("LFM2ForEmbedding")
        || (architectures.contains("LFM2Model") && config["mlx"] != nil)
    case "gemma3", "gemma3_text", "gemma3n":
      if architectures.contains("Gemma3ForEmbedding") || architectures.contains("EmbeddingGemmaModel") {
        return true
      }
      return architectures.contains("Gemma3TextModel")
        && config["quantization"] == nil
        && config["quantization_config"] == nil
    default:
      return false
    }
  }

  static func inspect(_ directory: URL) async throws -> Self {
    let root = directory.standardizedFileURL
    guard root.isFileURL, root.path.hasPrefix("/") else { throw invalid("Choose a local embedding model folder.") }
    var identities: [(String, LocalMLXModel.FileIdentity)] = []
    func json(_ name: String) throws -> Any {
      let url = root.appendingPathComponent(name)
      let identity = try LocalMLXModel.fileIdentity(url)
      guard identity.size <= 1_048_576 else { throw invalid("Embedding configuration exceeds 1 MB: \(name)") }
      let value = try JSONSerialization.jsonObject(with: Data(contentsOf: url))
      guard try LocalMLXModel.fileIdentity(url) == identity else { throw invalid("Embedding files changed during inspection.") }
      identities.append((name, identity))
      return value
    }
    guard let rawConfig = try json("config.json") as? [String: Any],
      let family = rawConfig["model_type"] as? String, families.contains(family),
      let architectures = rawConfig["architectures"] as? [String], architectures.count == 1,
      isCandidate(family: family, architectures: architectures, config: rawConfig),
      rawConfig["auto_map"] == nil, rawConfig["quantization_config"] == nil, rawConfig["quantization"] == nil else {
      throw invalid("Choose a dense BERT, RoBERTa, DistilBERT, NomicBERT, LFM2, Gemma3 or MPNet sentence encoder with unquantized safetensors or its validated Core ML export. Classification, sparse, custom-code and quantized models need their own adapters.")
    }
    let config: [String: Any]
    if ["gemma3", "gemma3_text", "gemma3n"].contains(family),
       let textConfig = rawConfig["text_config"] as? [String: Any] {
      config = rawConfig.merging(textConfig) { _, text in text }
    } else {
      config = rawConfig
    }
    let mpnet = family == "mpnet" ? try NativeMPNetGeometry.inspect(config) : nil
    func integer(_ keys: [String], range: ClosedRange<Int>, fallback: Int? = nil) throws -> Int {
      for key in keys {
        if let value = config[key] as? Int {
          guard range.contains(value) else { throw invalid("Invalid embedding geometry: \(key)") }
          return value
        }
      }
      if let fallback, range.contains(fallback) { return fallback }
      throw invalid("Invalid embedding geometry: \(keys[0])")
    }
    let dimension = try integer(
      family == "distilbert" ? ["dim", "hidden_size"] : family == "nomic_bert" ? ["n_embd", "hidden_size"] : ["hidden_size"],
      range: 1...4096)
    let heads = try integer(
      family == "distilbert" ? ["n_heads", "num_attention_heads"] : family == "nomic_bert" ? ["n_head", "num_attention_heads"] : ["num_attention_heads"],
      range: 1...64)
    let layers = try integer(
      family == "distilbert" ? ["n_layers", "num_hidden_layers"] : family == "nomic_bert" ? ["n_layer", "num_hidden_layers"] : ["num_hidden_layers"],
      range: 1...64)
    let intermediate = try integer(
      family == "distilbert" ? ["hidden_dim", "intermediate_size"]
        : family == "nomic_bert" ? ["n_inner", "intermediate_size"]
        : family == "lfm2" ? ["block_ff_dim", "intermediate_size"]
        : ["intermediate_size"],
      range: 1...32_768)
    let positions = try integer(
      family == "nomic_bert" ? ["n_positions", "max_position_embeddings"] : ["max_position_embeddings"],
      range: 4...131_072,
      fallback: family == "lfm2" ? 32_768 : nil)
    let vocabulary = try integer(["vocab_size"], range: 2...262_144)
    let typeVocabulary: Int
    switch family {
    case "mpnet", "distilbert", "lfm2", "gemma3", "gemma3_text", "gemma3n":
      typeVocabulary = 0
    case "nomic_bert":
      typeVocabulary = try integer(["type_vocab_size"], range: 0...16, fallback: 2)
    default:
      typeVocabulary = try integer(["type_vocab_size"], range: 1...16)
    }
    let pad = (config["pad_token_id"] as? Int) ?? (["lfm2", "gemma3", "gemma3_text", "gemma3n"].contains(family) ? 0 : -1)
    guard dimension.isMultiple(of: heads), (0..<vocabulary).contains(pad) else {
      throw invalid("Invalid embedding attention or padding geometry.")
    }
    let activation = (config["hidden_act"] as? String)
      ?? (config["hidden_activation"] as? String)
      ?? (config["activation"] as? String)
      ?? (config["activation_function"] as? String)
      ?? (family == "lfm2" ? "silu" : "")
    let allowedActivations: Set<String>
    switch family {
    case "nomic_bert": allowedActivations = ["gelu", "swiglu", "silu"]
    case "lfm2": allowedActivations = ["silu", "swiglu"]
    case "gemma3", "gemma3_text", "gemma3n": allowedActivations = ["gelu", "gelu_pytorch_tanh", "gelu_new"]
    default: allowedActivations = ["gelu"]
    }
    let positionType = config["position_embedding_type"] as? String ?? "absolute"
    let allowedPositionTypes: Set<String> = ["nomic_bert", "lfm2", "gemma3", "gemma3_text", "gemma3n"].contains(family)
      ? ["absolute", "rope", "rotary"] : ["absolute"]
    guard allowedActivations.contains(activation), allowedPositionTypes.contains(positionType) else {
      throw invalid("This encoder needs a different activation or position adapter.")
    }
    let parameterCount = UInt64((vocabulary + min(positions, 16_384) + typeVocabulary) * dimension
      + layers * (4 * dimension * dimension + 2 * dimension * intermediate + 16 * dimension + intermediate)
      + dimension * dimension + 8 * dimension)
    let parameterBytes = try LocalMLXModel.checkedProduct([parameterCount, 4])
    guard parameterBytes <= 4 << 30 else { throw invalid("This dense encoder exceeds the 4 GB parameter admission limit.") }
    let sentence = try json("sentence_bert_config.json") as? [String: Any]
    let maxWindow = ["nomic_bert", "lfm2", "gemma3", "gemma3_text", "gemma3n"].contains(family)
      ? min(positions, 8192) : 512
    guard let sentence,
      let maximum = sentence["max_seq_length"] as? Int, (4...maxWindow).contains(maximum),
      sentence["do_lower_case"] == nil || (sentence["do_lower_case"] as? NSNumber).map({ CFGetTypeID($0) == CFBooleanGetTypeID() }) == true,
      ["bert", "nomic_bert", "lfm2", "gemma3", "gemma3_text", "gemma3n"].contains(family) || maximum <= positions - (pad + 1) else {
      throw invalid("The sentence encoder must declare a valid max_seq_length of at most \(maxWindow) tokens.")
    }
    let lowercase = sentence["do_lower_case"] as? Bool ?? false
    guard let modules = try json("modules.json") as? [[String: Any]], (2...3).contains(modules.count),
      modules[0]["type"] as? String == "sentence_transformers.models.Transformer",
      modules[0]["path"] as? String == "",
      modules[1]["type"] as? String == "sentence_transformers.models.Pooling",
      modules[1]["path"] as? String == "1_Pooling",
      modules.count == 2 || modules[2]["type"] as? String == "sentence_transformers.models.Normalize" else {
      throw invalid("This sentence-transformers pipeline needs an adapter for its extra modules. Dense projections and sparse heads are not silently ignored.")
    }
    guard let pooling = try json("1_Pooling/config.json") as? [String: Any],
      pooling["word_embedding_dimension"] as? Int == dimension else { throw invalid("Missing or inconsistent sentence pooling configuration.") }
    let enabled = pooling.filter { $0.key.hasPrefix("pooling_mode_") && ($0.value as? Bool) == true }.map(\.key)
    let supported = ["pooling_mode_mean_tokens": "mean", "pooling_mode_cls_token": "first", "pooling_mode_lasttoken": "last"]
    guard enabled.count == 1, let strategy = supported[enabled[0]] else {
      throw invalid("This pooling mode needs an explicit native adapter. Mean, CLS and last-token dense pooling are available.")
    }
    guard let tokenizerSettings = try json("tokenizer_config.json") as? [String: Any] else {
      throw invalid("The sentence encoder requires tokenizer settings.")
    }
    let truncationSide = tokenizerSettings["truncation_side"] as? String ?? "right"
    let checkpointSide = tokenizerSettings["truncation_side"] == nil || tokenizerSettings["truncation_side"] as? String != nil
      ? (["left", "right"].contains(truncationSide) ? truncationSide : nil) : nil
    let coreMLDirectory = root.appendingPathComponent(CoreMLEmbeddingEncoderRow1122.modelName, isDirectory: true)
    let coreMLExists = FileManager.default.fileExists(atPath: coreMLDirectory.path)
    let coreML = (try? coreMLDirectory.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]).isDirectory) == true
    guard !coreMLExists || coreML else { throw invalid("model.mlmodelc must be a compiled Core ML model directory.") }
    let weightFiles = try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
      .filter { $0.pathExtension == "safetensors" }
    var bert: NativeBertSentenceGeometry?
    if coreML {
      guard mpnet == nil else { throw invalid("MPNet Core ML exports require their own compute-plan and checkpoint qualification. Choose its original safetensors encoder.") }
      guard weightFiles.isEmpty,
        !FileManager.default.fileExists(atPath: root.appendingPathComponent("model.safetensors.index.json").path) else {
        throw invalid("Choose either one Core ML model.mlmodelc or one model.safetensors encoder, not both.")
      }
    } else {
      guard weightFiles.count == 1, weightFiles[0].lastPathComponent == "model.safetensors",
        !FileManager.default.fileExists(atPath: root.appendingPathComponent("model.safetensors.index.json").path) else {
        throw invalid("Choose a complete single-file model.safetensors sentence encoder. Sharded embeddings need a separate admission path.")
      }
      if family == "bert" { bert = try await NativeBertSentenceAdmission.inspect(root, config: config) }
      if let mpnet { try await mpnet.admit(root) }
    }
    // Hash every artifact consumed by the local tokenizer and model. Unknown
    // executable files are never imported or executed by this loader.
    // Keep the existing artifact digest order when validating the newly inspected setting.
    var names = identities.map(\.0).filter { $0 != "tokenizer_config.json" } + ["tokenizer.json", "tokenizer_config.json"]
    if coreML { names += try Self.coreMLArtifactNames(in: root) }
    else { names.append("model.safetensors") }
    if FileManager.default.fileExists(atPath: root.appendingPathComponent("config_sentence_transformers.json").path) {
      guard let settings = try json("config_sentence_transformers.json") as? [String: Any],
        (settings["prompts"] as? [String: String] ?? [:]).isEmpty,
        settings["default_prompt_name"] == nil || settings["default_prompt_name"] is NSNull else {
        throw invalid("This encoder requires query or document prompts. A prompt-aware adapter is required.")
      }
      names.append("config_sentence_transformers.json")
    }
    for name in optionalFiles where name != "config_sentence_transformers.json"
      && FileManager.default.fileExists(atPath: root.appendingPathComponent(name).path) { names.append(name) }
    var digest = SHA256(), files: [(String, LocalMLXModel.FileIdentity)] = [], weightBytes: UInt64 = 0
    for name in names.sorted() {
      try Task.checkCancellation()
      let url = root.appendingPathComponent(name), before = try LocalMLXModel.fileIdentity(url)
      if let parsed = identities.first(where: { $0.0 == name })?.1, parsed != before { throw invalid("Embedding configuration changed.") }
      let isWeight = name == "model.safetensors" || name.hasPrefix(CoreMLEmbeddingEncoderRow1122.modelName + "/")
      guard before.size <= (isWeight ? 2 << 30 : 128 << 20) else { throw invalid("Embedding artifact exceeds its bounded load size: \(name)") }
      if isWeight {
        let sum = weightBytes.addingReportingOverflow(before.size)
        guard !sum.overflow, sum.partialValue <= 4 << 30 else { throw invalid("Core ML embedding artifacts exceed the 4 GB admission limit.") }
        weightBytes = sum.partialValue
      }
      digest.update(data: Data((name + "\0" + String(before.size) + "\0").utf8))
      let handle = try FileHandle(forReadingFrom: url)
      do {
        while let block = try handle.read(upToCount: 4 << 20), !block.isEmpty {
          try Task.checkCancellation(); digest.update(data: block); await Task.yield()
        }
        try handle.close()
      } catch { try? handle.close(); throw error }
      guard try LocalMLXModel.fileIdentity(url) == before else { throw invalid("Embedding artifacts changed during hashing.") }
      files.append((name, before))
    }
    let hash = digest.finalize().map { String(format: "%02x", $0) }.joined()
    let identity = KnowledgeEmbeddingIdentity(provider: coreML ? "coreml-sentence-embedding-v1" : "mlx-swift-embedding-v1",
      model: hash, language: "und", revision: 1, dimension: dimension,
      systemVersion: coreML ? NativeEmbeddingRuntime.coreML : runtime, strategy: strategy, normalization: "l2-v1",
      pipeline: "dense-sentence-v1/\(coreML ? "coreml-cpuAndNeuralEngine" : family)/\(strategy)/tokens\(maximum)/complete-token-windows-weighted-mean"
        + (lowercase ? "/sentence-lowercase-v1" : "") + (bert != nil ? "/\(NativeStableGELU.pipelineRevision)" : ""))
    let attention = try LocalMLXModel.checkedProduct([UInt64(maximum), UInt64(maximum), UInt64(heads), 16])
    let scratch = max(256 << 20, attention + UInt64(maximum * dimension * 64))
    let result = Self(choice: .init(directory: root, label: root.lastPathComponent, identity: identity,
      maximumTokens: maximum, pooling: strategy, backend: coreML ? .coreML : .mlx, lowercase: lowercase,
      checkpointNormalize: modules.count == 3, checkpointTruncationSide: checkpointSide),
      files: files, weightsBytes: max(weightBytes, parameterBytes), scratchBytes: scratch, mpnet: mpnet, bert: bert)
    try result.validate()
    return result
  }

  private static func coreMLArtifactNames(in root: URL) throws -> [String] {
    let package = root.appendingPathComponent(CoreMLEmbeddingEncoderRow1122.modelName, isDirectory: true)
    guard let packageValues = try? package.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
      packageValues.isDirectory == true, packageValues.isSymbolicLink != true,
      let enumerator = FileManager.default.enumerator(at: package,
        includingPropertiesForKeys: [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey], options: []) else {
      throw invalid("A compiled model.mlmodelc package is required.")
    }
    var names: [String] = [], entryCount = 0
    for case let file as URL in enumerator {
      entryCount += 1
      guard entryCount <= 1024 else { throw invalid("Core ML model package exceeds the 1,024-entry admission limit.") }
      let values = try file.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey])
      guard values.isSymbolicLink != true else { throw invalid("Core ML model packages cannot contain symbolic links.") }
      if values.isDirectory == true { continue }
      guard values.isRegularFile == true else { throw invalid("Core ML model packages may contain only directories and regular files.") }
      let relative = String(file.standardizedFileURL.path.dropFirst(package.standardizedFileURL.path.count + 1))
      guard !relative.isEmpty, !relative.split(separator: "/").contains(".."),
        file.resolvingSymlinksInPath().path.hasPrefix(root.standardizedFileURL.path + "/") else {
        throw invalid("Core ML model artifacts must stay inside the selected encoder folder.")
      }
      names.append(CoreMLEmbeddingEncoderRow1122.modelName + "/" + relative)
      guard names.count <= 512 else { throw invalid("Core ML model package exceeds the 512-file admission limit.") }
    }
    guard !names.isEmpty else { throw invalid("The Core ML model package is empty.") }
    return names.sorted()
  }

  func validate() throws {
    for (name, identity) in files where try LocalMLXModel.fileIdentity(choice.directory.appendingPathComponent(name)) != identity {
      throw Self.invalid("Embedding model changed: \(name). Choose and verify the model again.")
    }
    for name in Self.optionalFiles {
      guard FileManager.default.fileExists(atPath: choice.directory.appendingPathComponent(name).path) == files.contains(where: { $0.0 == name }) else {
        throw Self.invalid("Embedding tokenizer or preprocessing files changed. Select the model again.")
      }
    }
    let weights = try FileManager.default.contentsOfDirectory(at: choice.directory, includingPropertiesForKeys: nil)
      .filter { $0.pathExtension == "safetensors" }
    switch choice.backend {
    case .mlx:
      guard weights.count == 1, weights[0].lastPathComponent == "model.safetensors",
        !FileManager.default.fileExists(atPath: choice.directory.appendingPathComponent("model.safetensors.index.json").path),
        !FileManager.default.fileExists(atPath: choice.directory.appendingPathComponent(CoreMLEmbeddingEncoderRow1122.modelName).path) else {
        throw Self.invalid("Embedding weight selection changed.")
      }
    case .coreML:
      guard weights.isEmpty, !FileManager.default.fileExists(atPath: choice.directory.appendingPathComponent("model.safetensors.index.json").path),
        try Self.coreMLArtifactNames(in: choice.directory) == files.map(\.0).filter({ $0.hasPrefix(CoreMLEmbeddingEncoderRow1122.modelName + "/") }) else {
        throw Self.invalid("The Core ML embedding model package changed.")
      }
    }
  }
  static func invalid(_ message: String) -> CoreFailure { .init(code: "invalid_input", message: message) }
}

/// The container serializes Metal work; leases remain owned until every in-flight
/// encode releases this object, including cancellation and model replacement.
final class NativeEmbeddingModel: Sendable {
  let selection: NativeEmbeddingSelection
  private enum Runtime: Sendable {
    case mlx(EmbedderModelContainer)
    case mpnet(NativeMPNetEncoder)
    case bert(NativeBertSentenceEncoder)
    case coreML(CoreMLEmbeddingEncoderRow1122)
  }
  private let runtime: Runtime
  /// Nil for Core ML; retained with the encoder through each in-flight encode.
  private let mlxPoolLease: EngineMLXMemoryPool.Lease?
  private let resident: NativeMemoryLease
  private let core: EngineGovernor

  private init(selection: NativeEmbeddingSelection, runtime: Runtime, resident: NativeMemoryLease, core: EngineGovernor, mlxPoolLease: EngineMLXMemoryPool.Lease?) {
    self.selection = selection; self.runtime = runtime; self.resident = resident; self.core = core
    self.mlxPoolLease = mlxPoolLease
  }
  static func load(_ selection: NativeEmbeddingSelection, core: EngineGovernor) async throws -> NativeEmbeddingModel {
    try Task.checkCancellation(); try selection.validate()
    let resident = try core.reserveModelMemory(.init(weightsBytes: selection.weightsBytes, overheadBytes: 128 << 20),
      job: UUID().uuidString)
    let transient = try core.reserveModelMemory(.init(scratchBytes: selection.weightsBytes, overheadBytes: 128 << 20),
      job: UUID().uuidString)
    defer { withExtendedLifetime(transient) {} }
    let mlxPoolLease = selection.choice.backend == .mlx ? EngineMLXMemoryPool.shared.acquire() : nil
    defer { withExtendedLifetime(mlxPoolLease) {} }
    let runtime: Runtime
    switch selection.choice.backend {
    case .mlx:
      if let mpnet = selection.mpnet {
        runtime = .mpnet(try await NativeMPNetEncoder.load(selection, geometry: mpnet))
      } else if let bert = selection.bert {
        runtime = .bert(try await NativeBertSentenceEncoder.load(selection, geometry: bert))
      } else {
        let container = try await Device.withDefaultDevice(.gpu) {
          try await EmbedderModelFactory.shared.loadContainer(from: selection.choice.directory, using: NativeMLXTokenizerLoader())
        }
        runtime = .mlx(container)
      }
    case .coreML:
      let configURL = selection.choice.directory.appendingPathComponent("config.json")
      guard let config = (try? JSONSerialization.jsonObject(with: Data(contentsOf: configURL))) as? [String: Any],
        let padToken = config["pad_token_id"] as? Int else {
        throw NativeEmbeddingSelection.invalid("Core ML embedding configuration has no valid padding token.")
      }
      runtime = .coreML(try await CoreMLEmbeddingEncoderRow1122.load(directory: selection.choice.directory,
        maximumTokens: selection.choice.maximumTokens, dimensions: selection.choice.identity.dimension,
        pooling: selection.choice.pooling, padToken: padToken))
    }
    try selection.validate(); try Task.checkCancellation()
    return .init(selection: selection, runtime: runtime, resident: resident, core: core, mlxPoolLease: mlxPoolLease)
  }
  var computePlanReport: CoreMLComputePlanReportRow1122? {
    guard case .coreML(let model) = runtime else { return nil }
    return model.computePlan
  }
  func encode(_ text: String, policy: NativeEmbeddingInputPolicy = .completeWindows, contextTokens: Int? = nil,
    checkpointPipeline: Bool = false) async throws -> KnowledgeEmbeddingValue? {
    if checkpointPipeline {
      guard self.checkpointPipeline != nil, policy == .completeWindows, contextTokens == nil else {
        throw CoreFailure(code: "unavailable_capability", message: "This encoder has no admitted original sentence pipeline.")
      }
    }
    let effectivePolicy: NativeEmbeddingInputPolicy = checkpointPipeline ? .truncate : policy
    let trimmed = policy == .completeWindows ? text.trimmingCharacters(in: .whitespacesAndNewlines) : text
    let clean = selection.choice.lowercase ? trimmed.lowercased() : trimmed
    guard !clean.isEmpty || policy != .completeWindows else { return nil }
    guard clean.utf8.count <= 65_536 else { throw NativeEmbeddingSelection.invalid("Embedding input exceeds 64 KB. Use a smaller excerpt.") }
    try selection.validate(); try Task.checkCancellation()
    let lease = try core.reserveModelMemory(.init(scratchBytes: selection.scratchBytes), job: UUID().uuidString)
    defer { withExtendedLifetime((resident, lease, mlxPoolLease)) {} }
    let selected = selection.choice
    if case .coreML(let model) = runtime {
      guard let result = try await model.encode(clean, policy: policy, contextTokens: contextTokens) else { return nil }
      try Task.checkCancellation(); try selection.validate()
      return .init(vector: result.vector, identity: vectorIdentity(policy: policy, contextTokens: contextTokens, checkpoint: false),
        promptTokens: result.promptTokens)
    }
    let result: (vector: [Double], promptTokens: Int)
    switch runtime {
    case .mpnet(let encoder): result = try await encoder.encode(clean, policy: effectivePolicy,
      contextTokens: contextTokens, checkpointPipeline: checkpointPipeline)
    case .bert(let encoder): result = try await encoder.encode(clean, policy: effectivePolicy,
      contextTokens: contextTokens, checkpointPipeline: checkpointPipeline)
    case .mlx(let container):
      result = try await container.perform { context in
        try Device.withDefaultDevice(.gpu) {
          try NativeSentenceEmbeddingEvaluation.encode(clean, tokenizer: context.tokenizer, selected: selected,
            policy: policy, contextTokens: contextTokens) { tokens in
            let input = MLXArray(tokens).reshaped(1, tokens.count)
            let output = context.model(input, positionIds: nil, tokenTypeIds: MLXArray.zeros(like: input),
              attentionMask: MLXArray.ones([1, tokens.count], dtype: .int32))
            guard let hidden = output.hiddenStates else { throw NativeEmbeddingSelection.invalid("Embedding model returned no hidden states.") }
            return hidden
          }
        }
      }
    case .coreML: throw NativeEmbeddingSelection.invalid("Unsupported embedding backend.")
    }
    try Task.checkCancellation(); try selection.validate()
    return .init(vector: result.vector, identity: vectorIdentity(policy: policy, contextTokens: contextTokens, checkpoint: checkpointPipeline),
      promptTokens: result.promptTokens)
  }

  /// The identity of vectors from these options; `encode` and the API response share it.
  func vectorIdentity(policy: NativeEmbeddingInputPolicy, contextTokens: Int?, checkpoint: Bool) -> KnowledgeEmbeddingIdentity {
    let selected = selection.choice
    if checkpoint, let pipeline = checkpointPipeline {
      let original = selected.identity
      return .init(provider: original.provider, model: original.model, language: original.language,
        revision: original.revision, dimension: original.dimension, systemVersion: original.systemVersion,
        strategy: original.strategy, normalization: pipeline.normalize ? "l2-v1" : "none",
        pipeline: original.pipeline + "/checkpoint-sentence-v1/truncate-" + pipeline.truncationSide)
    }
    return policy.identity(selected.identity, contextTokens: contextTokens.map { min($0, selected.maximumTokens) })
  }
}

/// Shared synchronous token-window/pooling path, evaluated inside each encoder's sole tensor owner.
enum NativeSentenceEmbeddingEvaluation {
  static func encode(_ clean: String, tokenizer: any MLXLMCommon.Tokenizer,
    selected: NativeEmbeddingSelection.Choice, policy: NativeEmbeddingInputPolicy, contextTokens: Int?,
    checkpointPipeline: Bool = false,
    hiddenStates: ([Int]) throws -> MLXArray) throws -> (vector: [Double], promptTokens: Int) {
      try Task.checkCancellation()
      if checkpointPipeline {
        guard policy == .truncate, contextTokens == nil, selected.checkpointNormalize != nil,
          ["left", "right"].contains(selected.checkpointTruncationSide ?? "") else {
          throw NativeEmbeddingSelection.invalid("The checkpoint sentence pipeline has not been admitted.")
        }
      }
      let boundary = tokenizer.encode(text: "", addSpecialTokens: true)
      let plain = tokenizer.encode(text: clean, addSpecialTokens: false)
      let decorated = tokenizer.encode(text: clean, addSpecialTokens: true)
      guard boundary.count == 2, decorated == [boundary[0]] + plain + [boundary[1]], !plain.isEmpty || policy != .completeWindows else {
        throw NativeEmbeddingSelection.invalid("This tokenizer needs a dedicated sentence-boundary adapter.")
      }
      guard plain.count <= (selected.maximumTokens - 2) * 512 else { throw NativeEmbeddingSelection.invalid("Embedding input exceeds 512 token windows. Use smaller excerpts.") }
      let step = min(contextTokens ?? selected.maximumTokens, selected.maximumTokens) - 2
      let count = try policy.tokenCount(plain.count, capacity: step)
      let sourceTokens = checkpointPipeline && selected.checkpointTruncationSide == "left"
        ? Array(plain.suffix(count)) : plain
      var total = [Double](repeating: 0, count: selected.identity.dimension)
      var promptTokens = 0
      // Keep complete windows unless this call explicitly requests Ollama truncation/refusal.
      // Every window retains the checkpoint's real CLS/SEP boundaries and policy identity.
      for start in stride(from: 0, to: max(1, count), by: step) {
        try Task.checkCancellation()
        let end = min(count, start + step)
        let tokens = [boundary[0]] + Array(sourceTokens[start..<end]) + [boundary[1]]
        promptTokens += tokens.count
        let hidden = try hiddenStates(tokens)
        guard hidden.shape == [1, tokens.count, selected.identity.dimension] else {
          throw NativeEmbeddingSelection.invalid("Embedding model returned an unexpected tensor shape.")
        }
        let pooled: MLXArray
        switch selected.pooling {
        case "mean": pooled = mean(hidden, axis: 1)
        case "first": pooled = hidden[0..., 0, 0...]
        case "last": pooled = hidden[0..., tokens.count - 1, 0...]
        default: throw NativeEmbeddingSelection.invalid("Unsupported embedding pooling.")
        }
        let output: MLXArray
        if checkpointPipeline, selected.checkpointNormalize == true {
          let norm = MLX.maximum(MLX.sqrt(MLX.sum(pooled * pooled, axis: -1, keepDims: true)), MLXArray(Float(1e-12)))
          output = pooled / norm
        } else { output = pooled }
        output.eval()
        let values = output.asArray(Float.self).map(Double.init)
        guard values.allSatisfy(\.isFinite) else { throw NativeEmbeddingSelection.invalid("Embedding model returned non-finite values.") }
        if checkpointPipeline { return (values, promptTokens) }
        for index in total.indices { total[index] += values[index] * Double(max(1, end - start)) }
      }
      let norm = sqrt(total.reduce(0) { $0 + $1 * $1 })
      guard norm.isFinite, norm > 1e-10 else { throw NativeEmbeddingSelection.invalid("Embedding model returned an empty vector.") }
      return (total.map { $0 / norm }, promptTokens)
  }
}
