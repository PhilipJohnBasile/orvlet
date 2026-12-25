// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation

/// A bounded data-only adapter for the published Qwen3 decoder embedding geometries.
struct NativeDecoderEmbeddingSelection: Sendable {
  enum Geometry: String, CaseIterable, Sendable {
    case small = "06b", medium = "4b", large = "8b"
    var dimensions: Int { switch self { case .small: 1024; case .medium: 2560; case .large: 4096 } }
    var layers: Int { self == .small ? 28 : 36 }
    var attentionHeads: Int { self == .small ? 16 : 32 }
    var intermediate: Int { switch self { case .small: 3072; case .medium: 9728; case .large: 12288 } }
    var vocabulary: Int { self == .small ? 151669 : 151665 }
    var positions: Int { self == .small ? 32768 : 40960 }
    var tiedEmbeddings: Bool { self != .large }
    var label: String { self == .small ? "0.6B" : rawValue.uppercased() }
  }

  static let dimensions = Geometry.small.dimensions
  static let maximumWeightsBytes: UInt64 = 20 << 30
  static let maximumTokens = 8192
  static let runtime = NativeEmbeddingRuntime.mlx
  static let requiredFiles = ["config.json", "modules.json", "1_Pooling/config.json", "config_sentence_transformers.json", "tokenizer.json", "tokenizer_config.json"]
  static let optionalFiles = ["special_tokens_map.json", "added_tokens.json", "vocab.json", "merges.txt", "tokenizer.model", "generation_config.json"]
  let directory: URL
  let files: [(String, LocalMLXModel.FileIdentity)]
  let weightsBytes: UInt64
  let geometry: Geometry
  let weightFiles: [String]
  let identity: KnowledgeEmbeddingIdentity

  @concurrent
  static func readiness(_ directory: URL) async -> NativeModelReadiness? {
    do {
      try Task.checkCancellation()
      guard let config = try await json(directory, "config.json") as? [String: Any],
        config["model_type"] as? String == "qwen3",
        config["architectures"] as? [String] == ["Qwen3ForCausalLM"],
        let modules = try await json(directory, "modules.json") as? [[String: Any]],
        recognizesEmbeddingModules(modules) else { return nil }
      do {
        let geometry = try await validateMetadata(directory)
        try Task.checkCancellation()
        return .init(loader: nil, reason: "Qwen3 \(geometry.label) decoder sentence encoder (BF16); files are validated when selected for embeddings.", embeddingCandidate: true, notForChat: true)
      } catch {
        return .init(loader: nil, reason: error.localizedDescription, embeddingCandidate: true, notForChat: true)
      }
    } catch { return nil }
  }

  static func recognizesEmbeddingModules(_ modules: [[String: Any]]) -> Bool {
    modules.contains { module in
      guard let type = module["type"] as? String else { return false }
      return ["sentence_transformers.models.Pooling", "sentence_transformers.models.Normalize"].contains(type)
    }
  }

  @concurrent
  static func json(_ directory: URL, _ name: String, maximumBytes: UInt64 = 1 << 20) async throws -> Any {
    try Task.checkCancellation()
    let url = directory.appendingPathComponent(name)
    let before = try LocalMLXModel.fileIdentity(url)
    guard maximumBytes > 0, maximumBytes <= 32 << 20, before.size > 0, before.size <= maximumBytes else {
      throw invalid("Model metadata exceeds its \(maximumBytes)-byte bound: \(name).")
    }
    let data = try Data(contentsOf: url)
    guard try LocalMLXModel.fileIdentity(url) == before else { throw invalid("Decoder embedding metadata changed during inspection.") }
    return try JSONSerialization.jsonObject(with: data)
  }

  @concurrent
  static func validateMetadata(_ directory: URL) async throws -> Geometry {
    guard let config = try await json(directory, "config.json") as? [String: Any],
      let modules = try await json(directory, "modules.json") as? [[String: Any]],
      let pooling = try await json(directory, "1_Pooling/config.json") as? [String: Any],
      let prompts = try await json(directory, "config_sentence_transformers.json") as? [String: Any] else { throw invalid("Complete decoder embedding metadata is required.") }
    return try validateConfiguration(config, modules: modules, pooling: pooling, prompts: prompts)
  }

  @discardableResult
  static func validateConfiguration(_ config: [String: Any], modules: [[String: Any]], pooling: [String: Any], prompts: [String: Any]) throws -> Geometry {
    guard let geometry = Geometry.allCases.first(where: { candidate in
      let fields = ["hidden_size": candidate.dimensions, "num_hidden_layers": candidate.layers,
        "num_attention_heads": candidate.attentionHeads, "num_key_value_heads": 8, "head_dim": 128,
        "intermediate_size": candidate.intermediate, "vocab_size": candidate.vocabulary,
        "max_position_embeddings": candidate.positions]
      return fields.allSatisfy { config[$0.key] as? Int == $0.value }
        && config["tie_word_embeddings"] as? Bool == candidate.tiedEmbeddings
    }) else { throw invalid("Choose a published Qwen3-Embedding 0.6B, 4B, or 8B geometry; mixed or custom geometries are not supported.") }
    guard config["model_type"] as? String == "qwen3", config["architectures"] as? [String] == ["Qwen3ForCausalLM"],
      config["hidden_act"] as? String == "silu", config["rms_norm_eps"] as? Double == 0.000001,
      config["rope_theta"] as? Double == 1_000_000, config["attention_bias"] as? Bool == false,
      config["use_sliding_window"] as? Bool == false,
      config["torch_dtype"] as? String == "bfloat16", config["auto_map"] == nil,
      config["quantization"] == nil, config["quantization_config"] == nil,
      config["rope_scaling"] == nil || config["rope_scaling"] is NSNull else {
      throw invalid("Choose a data-only BF16 Qwen3-Embedding checkpoint. Custom-code and quantized decoder embeddings require separate adapters.")
    }
    let types = ["sentence_transformers.models.Transformer", "sentence_transformers.models.Pooling", "sentence_transformers.models.Normalize"]
    let paths = ["", "1_Pooling", "2_Normalize"]
    guard modules.count == 3, modules.enumerated().allSatisfy({ index, module in
      module["idx"] as? Int == index && module["path"] as? String == paths[index] && module["type"] as? String == types[index]
    }), pooling["word_embedding_dimension"] as? Int == geometry.dimensions,
      pooling["include_prompt"] as? Bool == true,
      pooling.filter({ $0.key.hasPrefix("pooling_mode_") && $0.value as? Bool == true }).map(\.key) == ["pooling_mode_lasttoken"] else {
      throw invalid("Decoder embeddings require exactly Transformer, last-token pooling with the prompt included, and Normalize.")
    }
    guard let namedPrompts = prompts["prompts"] as? [String: String], Set(namedPrompts.keys).isSubset(of: ["query", "document"]),
      namedPrompts.values.allSatisfy({ $0.utf8.count <= 4096 }), namedPrompts["document"] == "",
      prompts["default_prompt_name"] == nil || prompts["default_prompt_name"] is NSNull,
      prompts["similarity_fn_name"] as? String == "cosine" else {
      throw invalid("Decoder embeddings accept raw caller-supplied instructions; automatic default prompts need a separate adapter.")
    }
    return geometry
  }

  static func expectedTensors(geometry: Geometry = .small) -> [String: [Int]] {
    let hidden = geometry.dimensions, query = geometry.attentionHeads * 128, intermediate = geometry.intermediate
    var shapes = ["embed_tokens.weight": [geometry.vocabulary, hidden], "norm.weight": [hidden]]
    for layer in 0..<geometry.layers {
      let prefix = "layers.\(layer)."
      for (name, shape) in ["self_attn.q_proj.weight": [query, hidden], "self_attn.k_proj.weight": [1024, hidden],
        "self_attn.v_proj.weight": [1024, hidden], "self_attn.o_proj.weight": [hidden, query],
        "self_attn.q_norm.weight": [128], "self_attn.k_norm.weight": [128],
        "mlp.gate_proj.weight": [intermediate, hidden], "mlp.up_proj.weight": [intermediate, hidden], "mlp.down_proj.weight": [hidden, intermediate],
        "input_layernorm.weight": [hidden], "post_attention_layernorm.weight": [hidden]] { shapes[prefix + name] = shape }
    }
    return shapes
  }

  static func validateTensorHeader(_ header: [String: Any], dataBytes: UInt64,
    geometry: Geometry = .small, names: Set<String>? = nil) throws {
    let entries = header.filter { $0.key != "__metadata__" }
    let all = expectedTensors(geometry: geometry)
    if let names, names.isEmpty || !names.isSubset(of: Set(all.keys)) { throw invalid("Invalid decoder embedding shard tensor assignment.") }
    let expected = names.map { assigned in all.filter { assigned.contains($0.key) } } ?? all
    guard Set(entries.keys) == Set(expected.keys) else { throw invalid("Decoder embedding tensor names do not match the reviewed backbone.") }
    var ranges: [(UInt64, UInt64)] = []
    for (name, shape) in expected {
      guard let tensor = entries[name] as? [String: Any], tensor["dtype"] as? String == "BF16",
        tensor["shape"] as? [Int] == shape, let offsets = tensor["data_offsets"] as? [UInt64], offsets.count == 2,
        offsets[0] <= offsets[1], offsets[1] <= dataBytes,
        offsets[1] - offsets[0] == (try LocalMLXModel.checkedProduct(shape.map(UInt64.init) + [2])) else {
        throw invalid("Invalid BF16 decoder embedding tensor geometry or offsets: \(name).")
      }
      ranges.append((offsets[0], offsets[1]))
    }
    ranges.sort { $0.0 < $1.0 }
    var end: UInt64 = 0
    for range in ranges {
      guard range.0 == end else { throw invalid("Decoder embedding tensor offsets overlap or leave unvalidated bytes.") }
      end = range.1
    }
    guard end == dataBytes else { throw invalid("Decoder embedding weights contain unvalidated trailing bytes.") }
  }

  static func validateWeightIndex(_ index: [String: Any], geometry: Geometry) throws -> [String: String] {
    let expected = expectedTensors(geometry: geometry)
    guard let map = index["weight_map"] as? [String: String], Set(map.keys) == Set(expected.keys),
      (1...8).contains(Set(map.values).count), map.values.allSatisfy({
        $0.range(of: #"^model-[0-9]{5}-of-[0-9]{5}\.safetensors$"#, options: .regularExpression) != nil
      }) else { throw invalid("Decoder embedding index must map every backbone tensor to bounded local model shards.") }
    let expectedBytes = try expected.values.reduce(UInt64(0)) { total, shape in
      total + (try LocalMLXModel.checkedProduct(shape.map(UInt64.init) + [2]))
    }
    guard let metadata = index["metadata"] as? [String: Any],
      metadata["total_size"] as? UInt64 == expectedBytes else {
      throw invalid("Decoder embedding index total size does not match its tensor geometry.")
    }
    return map
  }

  @concurrent
  static func inspect(_ directory: URL) async throws -> Self {
    try Task.checkCancellation()
    let root = directory.standardizedFileURL
    guard root.isFileURL, root.path.hasPrefix("/") else { throw invalid("Choose a local decoder embedding folder.") }
    var initial = try requiredFiles.map { ($0, try LocalMLXModel.fileIdentity(root.appendingPathComponent($0))) }
    let geometry = try await validateMetadata(root)
    guard let tokenizer = try await json(root, "tokenizer_config.json") as? [String: Any],
      tokenizer["tokenizer_class"] as? String == "Qwen2Tokenizer", tokenizer["auto_map"] == nil,
      tokenizer["add_bos_token"] as? Bool != true, tokenizer["add_eos_token"] as? Bool != true else {
      throw invalid("Decoder embeddings require the reviewed data-only Qwen tokenizer without added sentence boundaries.")
    }
    let indexName = "model.safetensors.index.json"
    let indexed = FileManager.default.fileExists(atPath: root.appendingPathComponent(indexName).path)
    var map: [String: String]? = nil
    if indexed {
      initial.append((indexName, try LocalMLXModel.fileIdentity(root.appendingPathComponent(indexName))))
      guard let index = try await json(root, indexName) as? [String: Any] else { throw invalid("Invalid decoder embedding shard index.") }
      map = try validateWeightIndex(index, geometry: geometry)
    }
    let weights = map.map { Array(Set($0.values)).sorted() } ?? ["model.safetensors"]
    try validateWeightFiles(root, expected: weights)
    var weightsBytes: UInt64 = 0
    for name in weights {
      try Task.checkCancellation()
      let weight = root.appendingPathComponent(name), before = try LocalMLXModel.fileIdentity(weight)
      guard before.size >= 8, before.size <= maximumWeightsBytes,
        weightsBytes <= maximumWeightsBytes - before.size else { throw invalid("Decoder embedding weights exceed the 20 GiB admission limit.") }
      weightsBytes += before.size
      initial.append((name, before))
      let handle = try FileHandle(forReadingFrom: weight)
      defer { try? handle.close() }
      guard let length = try handle.read(upToCount: 8), length.count == 8 else { throw invalid("Incomplete decoder embedding safetensors header.") }
      let headerBytes = length.enumerated().reduce(UInt64(0)) { $0 | (UInt64($1.element) << (8 * $1.offset)) }
      guard headerBytes > 0, headerBytes <= 8 << 20, headerBytes <= before.size - 8,
        let headerData = try handle.read(upToCount: Int(headerBytes)), headerData.count == Int(headerBytes),
        let header = try JSONSerialization.jsonObject(with: headerData) as? [String: Any] else { throw invalid("Invalid decoder embedding safetensors header.") }
      let names = map.map { Set($0.filter { $0.value == name }.keys) }
      try validateTensorHeader(header, dataBytes: before.size - 8 - headerBytes, geometry: geometry, names: names)
    }
    var files: [(String, LocalMLXModel.FileIdentity)] = [], digest = SHA256()
    let optional = optionalFiles.filter { FileManager.default.fileExists(atPath: root.appendingPathComponent($0).path) }
    initial += try optional.map { ($0, try LocalMLXModel.fileIdentity(root.appendingPathComponent($0))) }
    for (name, before) in initial.sorted(by: { $0.0 < $1.0 }) {
      try Task.checkCancellation()
      let url = root.appendingPathComponent(name), identity = try LocalMLXModel.fileIdentity(url)
      guard before == identity else { throw invalid("Decoder embedding metadata changed after validation.") }
      guard identity.size > 0, identity.size <= (weights.contains(name) ? maximumWeightsBytes : 128 << 20) else { throw invalid("Decoder embedding artifact exceeds its load bound: \(name).") }
      digest.update(data: Data((name + "\0" + String(identity.size) + "\0").utf8))
      let file = try FileHandle(forReadingFrom: url)
      do {
        while let block = try file.read(upToCount: 4 << 20), !block.isEmpty { try Task.checkCancellation(); digest.update(data: block); await Task.yield() }
        try file.close()
      } catch { try? file.close(); throw error }
      guard try LocalMLXModel.fileIdentity(url) == identity else { throw invalid("Decoder embedding artifacts changed during hashing.") }
      files.append((name, identity))
    }
    let hash = digest.finalize().map { String(format: "%02x", $0) }.joined()
    let result = Self(directory: root, files: files, weightsBytes: weightsBytes, geometry: geometry, weightFiles: weights,
      identity: .init(provider: "mlx-swift-decoder-embedding-v1", model: hash, language: "und", revision: 1,
        dimension: geometry.dimensions, systemVersion: runtime, strategy: "last", normalization: "l2-v1",
        pipeline: "qwen3-\(geometry.rawValue)-bf16/raw-tokenizer/final-token/native-cap8192/no-window-average"))
    try await result.validate()
    return result
  }

  static func validateWeightFiles(_ directory: URL, expected: [String]) throws {
    let actual = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
      .filter { $0.pathExtension == "safetensors" }.map(\.lastPathComponent)
    guard Set(actual) == Set(expected) else { throw invalid("Decoder embedding weights are missing or contain unindexed shards.") }
  }

  @concurrent
  func validate() async throws {
    try Task.checkCancellation()
    for (name, identity) in files where try LocalMLXModel.fileIdentity(directory.appendingPathComponent(name)) != identity { throw Self.invalid("Decoder embedding artifact changed: \(name).") }
    for name in Self.optionalFiles + ["model.safetensors.index.json"] where FileManager.default.fileExists(atPath: directory.appendingPathComponent(name).path) != files.contains(where: { $0.0 == name }) { throw Self.invalid("Decoder embedding tokenizer or shard index assets changed.") }
    try Self.validateWeightFiles(directory, expected: weightFiles)
  }
  static func invalid(_ message: String) -> CoreFailure { .init(code: "invalid_input", message: message) }
}
