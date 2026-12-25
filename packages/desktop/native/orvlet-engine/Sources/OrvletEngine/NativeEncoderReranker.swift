// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXEmbedders

/// Stateless encoder execution behind the existing native reranker request owner.
enum NativeEncoderReranker {
  static let prefix = "bert-reranker:"

  static func directory(model: String) throws -> URL {
    guard model.hasPrefix(prefix) else { throw invalid("Choose a bert-reranker: model selector.") }
    let path = String(model.dropFirst(prefix.count))
    guard path.hasPrefix("/"), path.utf8.count <= 2000,
      !path.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else {
      throw invalid("BERT reranking requires an absolute local checkpoint folder.")
    }
    return URL(fileURLWithPath: path, isDirectory: true).standardizedFileURL
  }

  static func score(logit: Double, activation: NativeEncoderRerankerSelection.Activation) throws -> Double {
    guard logit.isFinite else { throw invalid("The BERT classifier returned a non-finite logit.") }
    if activation == .identity { return logit }
    if logit >= 0 { return 1 / (1 + exp(-logit)) }
    let numerator = exp(logit)
    return numerator / (1 + numerator)
  }

  static func pair(query: [Int], document: [Int], boundaries: [Int], maximum: Int, vocabulary: Int,
    doubleSeparator: Bool = false, segmentId: Int = 1)
    throws -> (ids: [Int], segments: [Int]) {
    let overhead = doubleSeparator ? 4 : 3
    guard boundaries.count == 2, query.count + document.count + overhead <= maximum,
      (boundaries + query + document).allSatisfy({ (0..<vocabulary).contains($0) }) else {
      throw invalid("The complete query/document pair exceeds this encoder checkpoint's token window or has invalid token boundaries. Use shorter text.")
    }
    let first = doubleSeparator
      ? [boundaries[0]] + query + [boundaries[1], boundaries[1]]
      : [boundaries[0]] + query + [boundaries[1]]
    let second = document + [boundaries[1]]
    return (first + second, Array(repeating: 0, count: first.count) + Array(repeating: segmentId, count: second.count))
  }

  @concurrent
  static func execute(directory: URL, query: String, documents: [String], governor: EngineGovernor)
    async throws -> NativeQwenRerankResult {
    let selection = try await NativeEncoderRerankerSelection.inspect(directory)
    let resident = try governor.reserveModelMemory(.init(weightsBytes: selection.weightsBytes, overheadBytes: 128 << 20), job: UUID().uuidString)
    let pool = EngineMLXMemoryPool.shared.acquire()
    defer { withExtendedLifetime((resident, pool)) {} }
    let transient = try governor.reserveModelMemory(.init(scratchBytes: selection.weightsBytes, overheadBytes: 128 << 20), job: UUID().uuidString)
    let container = try await Device.withDefaultDevice(.gpu) {
      try await EmbedderModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    }
    withExtendedLifetime(transient) {}
    try await selection.validate(); try Task.checkCancellation()
    let result = try await container.perform { context in
      try Device.withDefaultDevice(.gpu) {
        let scoreForward: (MLXArray, MLXArray, MLXArray) -> MLXArray
        if let model = context.model as? BertSequenceClassificationRerankerModel {
          scoreForward = { input, segments, mask in
            model.score(input, positionIds: nil, tokenTypeIds: segments, attentionMask: mask)
          }
        } else if let model = context.model as? BertRerankerModel {
          scoreForward = { input, segments, mask in
            model.score(input, positionIds: nil, tokenTypeIds: segments, attentionMask: mask)
          }
        } else {
          throw invalid("The loaded checkpoint does not expose its encoder classification head.")
        }
        let boundaries = context.tokenizer.encode(text: "", addSpecialTokens: true)
        let queryTokens = context.tokenizer.encode(text: query, addSpecialTokens: false)
        guard boundaries.count == 2,
          context.tokenizer.encode(text: query, addSpecialTokens: true) == [boundaries[0]] + queryTokens + [boundaries[1]] else {
          throw invalid("This checkpoint needs a different encoder tokenizer boundary adapter.")
        }
        let doubleSeparator = selection.family != "bert"
        let segmentId = selection.typeVocabSize > 1 ? 1 : 0
        var scores: [Double] = [], total = 0
        for document in documents {
          try Task.checkCancellation(); try selection.validateFiles()
          let tokens = try pair(query: queryTokens,
            document: context.tokenizer.encode(text: document, addSpecialTokens: false),
            boundaries: boundaries, maximum: selection.maximumTokens, vocabulary: selection.vocabulary,
            doubleSeparator: doubleSeparator, segmentId: segmentId)
          total += tokens.ids.count
          guard total <= NativeQwenReranker.maximumBatchTokens else {
            throw invalid("Encoder reranking exceeds its 32,768-token request limit. Use fewer or shorter documents.")
          }
          let scratch = try governor.reserveModelMemory(.init(scratchBytes: selection.scratchBytes), job: UUID().uuidString)
          defer { withExtendedLifetime(scratch) {} }
          let input = MLXArray(tokens.ids.map(Int32.init)).reshaped(1, tokens.ids.count)
          let segments = MLXArray(tokens.segments.map(Int32.init)).reshaped(1, tokens.ids.count)
          let logits = scoreForward(input, segments, MLXArray.ones([1, tokens.ids.count], dtype: .int32))
          guard logits.shape == [1, 1] else { throw invalid("The encoder reranker returned an unexpected classification-head shape.") }
          logits.eval()
          scores.append(try score(logit: Double(logits.asType(.float32).item(Float.self)), activation: selection.activation))
        }
        return NativeQwenRerankResult(scores: scores, promptTokens: total,
          scoring: selection.activation == .identity ? .bertLogit : .bertSigmoid)
      }
    }
    try Task.checkCancellation(); try await selection.validate()
    return result
  }

  static func invalid(_ message: String) -> CoreFailure { .init(code: "invalid_input", message: message) }
}

struct NativeEncoderRerankerSelection: Sendable {
  enum Activation: String, Sendable { case identity, sigmoid }
  struct Geometry: Sendable {
    let dimensions: Int, heads: Int, layers: Int, intermediate: Int, positions: Int, vocabulary: Int, types: Int
  }
  let directory: URL
  let family: String
  let typeVocabSize: Int
  let maximumTokens: Int
  let vocabulary: Int
  let activation: Activation
  let weightsBytes: UInt64
  let scratchBytes: UInt64
  let files: [(String, LocalMLXModel.FileIdentity)]
  static let supportedFamilies: [String: String] = [
    "bert": "BertForSequenceClassification",
    "roberta": "RobertaForSequenceClassification",
    "xlm-roberta": "XLMRobertaForSequenceClassification",
  ]
  static let required = ["config.json", "model.safetensors", "tokenizer.json", "tokenizer_config.json"]
  static let optional = ["special_tokens_map.json", "added_tokens.json", "vocab.txt", "sentencepiece.bpe.model", "merges.txt"]
  static let unsupportedMetadata = ["model.safetensors.index.json", "adapter_config.json", "modules.json", "config_sentence_transformers.json"]

  static func metadata(_ config: [String: Any]) throws -> (Geometry, Activation) {
    let family = config["model_type"] as? String ?? ""
    let labels = config["num_labels"] as? Int ?? (config["id2label"] as? [String: String])?.count
    guard let expectedArch = supportedFamilies[family],
      config["architectures"] as? [String] == [expectedArch], labels == 1 else {
      throw NativeEncoderReranker.invalid("Choose a dense single-logit BERT, RoBERTa or XLM-RoBERTa relevance checkpoint. Other task heads require their own adapters.")
    }
    let geometry = try denseGeometry(config)
    let activation: Activation
    switch config["sbert_ce_default_activation_function"] as? String {
    case nil, "torch.nn.modules.activation.Sigmoid": activation = .sigmoid
    case "torch.nn.modules.linear.Identity": activation = .identity
    default: throw NativeEncoderReranker.invalid("This encoder reranker declares an unsupported score activation.")
    }
    return (geometry, activation)
  }

  /// Dense encoder geometry is shared; every caller still admits its own actual task head.
  static func denseGeometry(_ config: [String: Any]) throws -> Geometry {
    let family = config["model_type"] as? String ?? ""
    guard supportedFamilies.keys.contains(family),
      config["auto_map"] == nil, config["quantization"] == nil, config["quantization_config"] == nil,
      config["is_decoder"] as? Bool != true, config["add_cross_attention"] as? Bool != true,
      config["hidden_act"] as? String == "gelu",
      (config["position_embedding_type"] as? String ?? "absolute") == "absolute",
      let epsilon = config["layer_norm_eps"] as? Double, epsilon.isFinite, epsilon > 0, epsilon <= 0.01 else {
      throw NativeEncoderReranker.invalid("Choose a dense BERT, RoBERTa or XLM-RoBERTa checkpoint with GELU and absolute positions. Custom code, quantization and other graphs require their own adapters.")
    }
    func integer(_ name: String, _ range: ClosedRange<Int>) throws -> Int {
      guard let number = config[name] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        number.doubleValue.rounded() == number.doubleValue, let value = config[name] as? Int, range.contains(value) else {
        throw NativeEncoderReranker.invalid("Invalid encoder geometry: \(name).")
      }
      return value
    }
    let maxPositions = family == "bert" ? 512 : 8194
    let minTypes = family == "bert" ? 2 : 1
    let geometry = try Geometry(dimensions: integer("hidden_size", 4...4096), heads: integer("num_attention_heads", 1...64),
      layers: integer("num_hidden_layers", 1...64), intermediate: integer("intermediate_size", 4...32768),
      positions: integer("max_position_embeddings", 4...maxPositions), vocabulary: integer("vocab_size", 4...262144),
      types: integer("type_vocab_size", minTypes...16))
    guard geometry.dimensions.isMultiple(of: geometry.heads), let pad = config["pad_token_id"] as? Int,
      (0..<geometry.vocabulary).contains(pad) else { throw NativeEncoderReranker.invalid("Invalid encoder attention or padding geometry.") }
    return geometry
  }

  static func expectedTensors(_ g: Geometry, family: String = "bert") -> [String: [Int]] {
    let basePrefix = family == "bert" ? "bert." : "roberta."
    var tensors: [String: [Int]] = [
      basePrefix + "embeddings.word_embeddings.weight": [g.vocabulary, g.dimensions],
      basePrefix + "embeddings.position_embeddings.weight": [g.positions, g.dimensions],
      basePrefix + "embeddings.token_type_embeddings.weight": [g.types, g.dimensions],
      basePrefix + "embeddings.LayerNorm.weight": [g.dimensions], basePrefix + "embeddings.LayerNorm.bias": [g.dimensions],
    ]
    if family == "bert" {
      tensors["bert.pooler.dense.weight"] = [g.dimensions, g.dimensions]
      tensors["bert.pooler.dense.bias"] = [g.dimensions]
      tensors["classifier.weight"] = [1, g.dimensions]
      tensors["classifier.bias"] = [1]
    } else {
      tensors["classifier.dense.weight"] = [g.dimensions, g.dimensions]
      tensors["classifier.dense.bias"] = [g.dimensions]
      tensors["classifier.out_proj.weight"] = [1, g.dimensions]
      tensors["classifier.out_proj.bias"] = [1]
    }
    for layer in 0..<g.layers {
      let prefix = basePrefix + "encoder.layer.\(layer)."
      for projection in ["attention.self.query", "attention.self.key", "attention.self.value", "attention.output.dense"] {
        tensors[prefix + projection + ".weight"] = [g.dimensions, g.dimensions]
        tensors[prefix + projection + ".bias"] = [g.dimensions]
      }
      tensors[prefix + "intermediate.dense.weight"] = [g.intermediate, g.dimensions]
      tensors[prefix + "intermediate.dense.bias"] = [g.intermediate]
      tensors[prefix + "output.dense.weight"] = [g.dimensions, g.intermediate]
      tensors[prefix + "output.dense.bias"] = [g.dimensions]
      for norm in ["attention.output.LayerNorm", "output.LayerNorm"] {
        tensors[prefix + norm + ".weight"] = [g.dimensions]; tensors[prefix + norm + ".bias"] = [g.dimensions]
      }
    }
    return tensors
  }

  static func validateShard(_ header: [String: Any], bytes: UInt64, expected: [String: [Int]],
    label: String = "BERT", positionBuffer: String = "bert.embeddings.position_ids") throws {
    var expected = expected
    if header[positionBuffer] != nil,
      let positions = expected[positionBuffer.replacingOccurrences(of: "position_ids", with: "position_embeddings.weight")]?.first {
      expected[positionBuffer] = [1, positions]
    }
    guard !expected.isEmpty, Set(header.keys.filter { $0 != "__metadata__" }) == Set(expected.keys) else {
      throw NativeEncoderReranker.invalid("The \(label) checkpoint does not contain its complete admitted encoder and task head.")
    }
    var ranges: [(UInt64, UInt64)] = []
    for (name, shape) in expected {
      let allowed = name == positionBuffer ? ["I64": UInt64(8)] : ["F32": UInt64(4), "F16": 2, "BF16": 2]
      guard let value = header[name] as? [String: Any], let dtype = value["dtype"] as? String,
        let width = allowed[dtype], value["shape"] as? [Int] == shape,
        let offsets = value["data_offsets"] as? [UInt64], offsets.count == 2, offsets[0] <= offsets[1], offsets[1] <= bytes,
        offsets[1] - offsets[0] == (try LocalMLXModel.checkedProduct(shape.map(UInt64.init) + [width])) else {
        throw NativeEncoderReranker.invalid("Invalid \(label) tensor shape, dtype or offsets: \(name).")
      }
      ranges.append((offsets[0], offsets[1]))
    }
    var cursor: UInt64 = 0
    for range in ranges.sorted(by: { $0.0 < $1.0 }) {
      guard range.0 == cursor else { throw NativeEncoderReranker.invalid("\(label) tensor ranges overlap or leave gaps.") }
      cursor = range.1
    }
    guard cursor == bytes else { throw NativeEncoderReranker.invalid("\(label) weights have unvalidated trailing bytes.") }
  }

  static func validatePositionBuffer(_ data: Data, positions: Int, maximum: Int = 512, label: String = "BERT") throws {
    guard positions > 0, positions <= maximum, maximum <= 8194, data.count == positions * 8 else {
      throw NativeEncoderReranker.invalid("Incomplete \(label) absolute position buffer.")
    }
    let bytes = [UInt8](data)
    for position in 0..<positions {
      let value = (0..<8).reduce(UInt64(0)) { $0 | UInt64(bytes[position * 8 + $1]) << ($1 * 8) }
      guard value == UInt64(position) else {
        throw NativeEncoderReranker.invalid("This \(label) checkpoint needs a different position adapter; its position buffer is not the absolute sequence.")
      }
    }
  }

  @concurrent
  static func inspect(_ directory: URL) async throws -> Self {
    guard ProcessInfo.processInfo.environment["MLX_ENABLE_TF32"] == "0" else {
      throw NativeEncoderReranker.invalid("Encoder relevance scoring requires full float32 precision. Restart Orvlet Engine with MLX_ENABLE_TF32=0 set before MLX initializes.")
    }
    let names = required + optional.filter { FileManager.default.fileExists(atPath: directory.appendingPathComponent($0).path) }
    let files = try names.map { ($0, try LocalMLXModel.fileIdentity(directory.appendingPathComponent($0))) }
    guard files.allSatisfy({ $0.1.size <= ($0.0 == "model.safetensors" ? 4 << 30 : 128 << 20) }),
      !unsupportedMetadata.contains(where: { FileManager.default.fileExists(atPath: directory.appendingPathComponent($0).path) }),
      try FileManager.default.contentsOfDirectory(atPath: directory.path).filter({ $0.hasSuffix(".safetensors") }) == ["model.safetensors"] else {
      throw NativeEncoderReranker.invalid("Choose one complete bounded encoder safetensors checkpoint. Shards and adapters need their own admission paths.")
    }
    let config = try await NativeDecoderEmbeddingSelection.json(directory, "config.json") as? [String: Any] ?? [:]
    let family = config["model_type"] as? String ?? "bert"
    let (geometry, activation) = try metadata(config)
    let tokenizer = try await NativeDecoderEmbeddingSelection.json(directory, "tokenizer_config.json") as? [String: Any] ?? [:]
    let tokenData = try await NativeDecoderEmbeddingSelection.json(directory, "tokenizer.json") as? [String: Any] ?? [:]
    let tokenizerClass = tokenizer["tokenizer_class"] as? String ?? ""
    let tokenModel = (tokenData["model"] as? [String: Any])?["type"] as? String ?? ""
    let validTokenizer: Bool
    switch family {
    case "bert":
      validTokenizer = ["BertTokenizer", "BertTokenizerFast"].contains(tokenizerClass) && tokenModel == "WordPiece"
    case "roberta":
      validTokenizer = ["RobertaTokenizer", "RobertaTokenizerFast"].contains(tokenizerClass) && tokenModel == "BPE"
    case "xlm-roberta":
      validTokenizer = ["XLMRobertaTokenizer", "XLMRobertaTokenizerFast", "RobertaTokenizer", "RobertaTokenizerFast"].contains(tokenizerClass)
        && ["Unigram", "BPE"].contains(tokenModel)
    default:
      validTokenizer = false
    }
    guard validTokenizer, tokenizer["auto_map"] == nil else {
      throw NativeEncoderReranker.invalid("Encoder reranking requires a matching data-only tokenizer for \(family).")
    }
    let weightURL = directory.appendingPathComponent("model.safetensors")
    let weightIdentity = try LocalMLXModel.fileIdentity(weightURL)
    let input = try FileHandle(forReadingFrom: weightURL)
    defer { try? input.close() }
    guard let first = try input.read(upToCount: 8), first.count == 8 else { throw NativeEncoderReranker.invalid("Incomplete encoder safetensors header.") }
    let length = first.enumerated().reduce(UInt64(0)) { $0 | UInt64($1.element) << ($1.offset * 8) }
    guard length > 0, length <= 4 << 20, weightIdentity.size >= 8 + length,
      let data = try input.read(upToCount: Int(length)), data.count == Int(length),
      let header = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw NativeEncoderReranker.invalid("Invalid encoder safetensors header.")
    }
    let label = family == "bert" ? "BERT" : family.uppercased()
    let positionBuffer = family == "bert" ? "bert.embeddings.position_ids" : "roberta.embeddings.position_ids"
    try validateShard(header, bytes: weightIdentity.size - 8 - length,
      expected: expectedTensors(geometry, family: family), label: label, positionBuffer: positionBuffer)
    if let buffer = header[positionBuffer] as? [String: Any],
      let offsets = buffer["data_offsets"] as? [UInt64] {
      try input.seek(toOffset: 8 + length + offsets[0])
      guard let data = try input.read(upToCount: geometry.positions * 8) else {
        throw NativeEncoderReranker.invalid("Incomplete \(label) absolute position buffer.")
      }
      try validatePositionBuffer(data, positions: geometry.positions,
        maximum: family == "bert" ? 512 : 8194, label: label)
    }
    let attention = try LocalMLXModel.checkedProduct([UInt64(geometry.positions), UInt64(geometry.positions), UInt64(geometry.heads), 32])
    let padOffset = family == "bert" ? 0 : (config["pad_token_id"] as? Int ?? 1) + 1
    let selection = Self(directory: directory, family: family, typeVocabSize: geometry.types,
      maximumTokens: max(4, geometry.positions - padOffset), vocabulary: geometry.vocabulary,
      activation: activation, weightsBytes: weightIdentity.size,
      scratchBytes: max(128 << 20, attention + UInt64(geometry.positions * geometry.intermediate * 32)), files: files)
    try await selection.validate()
    return selection
  }

  func validateFiles() throws {
    for (name, identity) in files {
      guard try LocalMLXModel.fileIdentity(directory.appendingPathComponent(name)) == identity else {
        throw NativeEncoderReranker.invalid("BERT reranker artifacts changed during the request.")
      }
    }
    for name in Self.optional where FileManager.default.fileExists(atPath: directory.appendingPathComponent(name).path) != files.contains(where: { $0.0 == name }) {
      throw NativeEncoderReranker.invalid("BERT tokenizer artifacts changed during the request.")
    }
    guard !Self.unsupportedMetadata.contains(where: { FileManager.default.fileExists(atPath: directory.appendingPathComponent($0).path) }) else {
      throw NativeEncoderReranker.invalid("BERT pipeline metadata changed during the request.")
    }
  }

  @concurrent func validate() async throws { try Task.checkCancellation(); try validateFiles() }
}
