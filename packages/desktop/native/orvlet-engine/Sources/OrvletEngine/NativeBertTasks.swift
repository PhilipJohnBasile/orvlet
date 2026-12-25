// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Hub
import MLX
import MLXLMCommon
import MLXNN
import Tokenizers

enum NativeBertTask: String, Sendable { case fillMask = "fill-mask", nextSentence = "next-sentence", classify = "classify", detectReplaced = "detect-replaced", tokenClassify = "token-classify" }

struct NativeBertTaskRequest: Sendable {
  let model: String
  let task: NativeBertTask
  let text: String
  let textPair: String?
  let topK: Int

  func validate() throws {
    _ = try NativeBertTasks.directory(model)
    guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.utf8.count <= 65_536,
      (1...50).contains(topK) else { throw NativeEncoderReranker.invalid("Enter nonempty text of at most 64 KiB and choose 1–50 word predictions.") }
    if task == .fillMask || task == .detectReplaced || task == .tokenClassify {
      guard textPair == nil else { throw NativeEncoderReranker.invalid("text_pair is not supported by word prediction, replaced-token detection or token classification.") }
    } else if task == .nextSentence {
      guard let textPair, !textPair.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
        textPair.utf8.count <= 65_536, topK == 2 else {
        throw NativeEncoderReranker.invalid("Next-sentence prediction requires two nonempty texts of at most 64 KiB each.")
      }
    } else if let textPair {
      guard !textPair.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, textPair.utf8.count <= 65_536 else {
        throw NativeEncoderReranker.invalid("The optional classification text must be nonempty and at most 64 KiB.")
      }
    }
  }
}

struct NativeBertWord: Sendable {
  let tokenID: Int
  let token: String
  let logit: Double
  let probability: Double
  let text: String
}
struct NativeBertMask: Sendable { let position: Int; let candidates: [NativeBertWord] }
struct NativeBertRelationship: Sendable { let index: Int; let logit: Double; let probability: Double }
struct NativeBertTokenDetection: Sendable {
  let position: Int; let tokenID: Int; let token: String; let special: Bool; let logit: Double; let probability: Double
}
struct NativeBertTaskResult: Sendable {
  let task: NativeBertTask
  let ids: [Int]
  let segments: [Int]
  let masks: [NativeBertMask]
  let relationships: [NativeBertRelationship]
  var classifications: [NativeBertClass] = []
  var classificationMode: NativeBertClassificationMode? = nil
  var replacedTokens: [NativeBertTokenDetection] = []
  var tokenLabels: [NativeBertTokenLabel] = []
  var tokenClassLabels: [String] = []
}
protocol LocalBertPredicting: Sendable {
  func predictBert(_ request: NativeBertTaskRequest) async throws -> NativeBertTaskResult
}

/// Stateless task adapter. NativeQwenReranker owns admission and turn lifetime.
enum NativeBertTasks {
  static let prefix = "bert-task:"

  static func directory(_ model: String) throws -> URL {
    guard model.hasPrefix(prefix) else { throw NativeEncoderReranker.invalid("Choose a bert-task: checkpoint selector.") }
    let path = String(model.dropFirst(prefix.count))
    guard path.hasPrefix("/"), path.utf8.count <= 2000,
      !path.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else {
      throw NativeEncoderReranker.invalid("BERT text analysis requires an absolute local checkpoint folder.")
    }
    return URL(fileURLWithPath: path, isDirectory: true).standardizedFileURL
  }

  static func ranked(logits: [Float], probabilities: [Float], count: Int, normalized: Bool = true) throws -> [Int] {
    guard logits.count == probabilities.count, !logits.isEmpty, (1...logits.count).contains(count),
      logits.allSatisfy(\.isFinite), probabilities.allSatisfy({ $0.isFinite && (0...1).contains($0) }),
      (!normalized || abs(probabilities.reduce(Double(0)) { $0 + Double($1) } - 1) < 0.0001) else {
      throw NativeEncoderReranker.invalid("The BERT task returned invalid logits or probabilities.")
    }
    return Array(logits.indices.sorted {
      probabilities[$0] != probabilities[$1] ? probabilities[$0] > probabilities[$1] : $0 < $1
    }.prefix(count))
  }

  static func maskPositions(_ ids: [Int], mask: Int, maximum: Int, vocabulary: Int) throws -> [Int] {
    let positions = ids.indices.filter { ids[$0] == mask }
    guard ids.count <= maximum, ids.allSatisfy({ (0..<vocabulary).contains($0) }),
      (1...8).contains(positions.count) else {
      throw NativeEncoderReranker.invalid("Use 1–8 [MASK] tokens within the checkpoint's complete token window. Text is never truncated.")
    }
    return positions
  }

  @concurrent
  static func execute(_ request: NativeBertTaskRequest, governor: EngineGovernor) async throws -> NativeBertTaskResult {
    let selection = try await NativeBertTaskSelection.inspect(directory(request.model), task: request.task)
    if request.task == .nextSentence, !selection.hasRelationship {
      throw NativeEncoderReranker.invalid("This checkpoint has no complete next-sentence head. Choose word prediction or a checkpoint that publishes that head.")
    }
    let resident = try governor.reserveModelMemory(.init(weightsBytes: selection.weightsBytes, overheadBytes: 128 << 20), job: UUID().uuidString)
    let pool = EngineMLXMemoryPool.shared.acquire()
    defer { withExtendedLifetime((resident, pool)) {} }
    let tokenizer: any MLXLMCommon.Tokenizer
    if selection.classification?.distil == true || selection.electra != nil {
      tokenizer = try NativeBertWordPiece(data: JSONSerialization.jsonObject(with: selection.tokenizerData) as? [String: Any] ?? [:],
        count: selection.geometry.vocabulary)
    } else {
      tokenizer = NativeMLXTokenizer(upstream: try PreTrainedTokenizer(
        tokenizerConfig: Config(try JSONSerialization.jsonObject(with: selection.tokenizerConfiguration) as? [NSString: Any] ?? [:]),
        tokenizerData: Config(try JSONSerialization.jsonObject(with: selection.tokenizerData) as? [NSString: Any] ?? [:])))
    }
    try await selection.validate()
    let boundaries = tokenizer.encode(text: "", addSpecialTokens: true)
    let raw = tokenizer.encode(text: request.text, addSpecialTokens: false)
    guard boundaries.count == 2, boundaries[0] != boundaries[1],
      tokenizer.encode(text: request.text, addSpecialTokens: true) == [boundaries[0]] + raw + [boundaries[1]] else {
      throw NativeEncoderReranker.invalid("This BERT checkpoint needs a different tokenizer boundary adapter.")
    }
    let tokens: (ids: [Int], segments: [Int])
    if let second = request.textPair {
      tokens = try NativeEncoderReranker.pair(query: raw, document: tokenizer.encode(text: second, addSpecialTokens: false),
        boundaries: boundaries, maximum: selection.geometry.positions, vocabulary: selection.geometry.vocabulary)
    } else {
      let ids = [boundaries[0]] + raw + [boundaries[1]]
      tokens = (ids, Array(repeating: 0, count: ids.count))
    }
    guard (3...selection.geometry.positions).contains(tokens.ids.count),
      tokens.ids.allSatisfy({ (0..<selection.geometry.vocabulary).contains($0) }) else {
      throw NativeEncoderReranker.invalid("Text exceeds the checkpoint's complete token window or vocabulary. Text is never truncated.")
    }
    let positions: [Int]
    if request.task == .fillMask {
      guard let mask = tokenizer.convertTokenToId("[MASK]"), !boundaries.contains(mask) else {
        throw NativeEncoderReranker.invalid("This tokenizer does not declare the BERT [MASK] token.")
      }
      positions = try maskPositions(tokens.ids, mask: mask, maximum: selection.geometry.positions, vocabulary: selection.geometry.vocabulary)
    } else { positions = [] }
    let transient = try governor.reserveModelMemory(.init(scratchBytes: selection.weightsBytes, overheadBytes: 128 << 20), job: UUID().uuidString)
    defer { withExtendedLifetime(transient) {} }
    let scratch = try governor.reserveModelMemory(.init(scratchBytes: selection.scratchBytes), job: UUID().uuidString)
    defer { withExtendedLifetime(scratch) {} }
    let result = try Device.withDefaultDevice(.gpu) {
      let loaded = try MLX.loadArrays(url: selection.directory.appendingPathComponent("model.safetensors"))
      let weights = try NativeBertTaskSelection.normalized(loaded).mapValues { $0.asType(.float32) }
      try selection.validateFiles(); try Task.checkCancellation()
      func tensor(_ name: String) throws -> MLXArray {
        guard let value = weights[name] else { throw NativeEncoderReranker.invalid("Missing BERT task tensor: \(name).") }
        return value
      }
      let hidden = try NativeBertHiddenStates.evaluate(tokens.ids, segments: tokens.segments, selection: selection, weights: weights)
      guard hidden.shape == [1, tokens.ids.count, selection.geometry.dimensions] else {
        throw NativeEncoderReranker.invalid("The BERT encoder returned an unexpected hidden-state shape.")
      }
      var masks: [NativeBertMask] = [], relationships: [NativeBertRelationship] = []
      var classifications: [NativeBertClass] = []
      var replacedTokens: [NativeBertTokenDetection] = []
      var tokenLabels: [NativeBertTokenLabel] = []
      if request.task == .tokenClassify {
        guard let head = selection.tokenClassification else {
          throw NativeEncoderReranker.invalid("Token classification requires an admitted BERT token classifier.")
        }
        // Per-token linear head over the final hidden states (no pooler, dropout inactive).
        let output = try matmul(hidden[0], tensor("classifier.weight").T) + tensor("classifier.bias")
        guard output.shape == [tokens.ids.count, head.labels.count] else {
          throw NativeEncoderReranker.invalid("The token classifier returned an unexpected label shape.")
        }
        let probability = softmax(output, axis: -1)
        eval(output, probability)
        let probabilities = probability.asArray(Float.self)
        guard probabilities.allSatisfy({ $0.isFinite && (0...1).contains($0) }) else {
          throw NativeEncoderReranker.invalid("The token classifier returned invalid probabilities.")
        }
        let specials = Set(["[CLS]", "[SEP]", "[PAD]", "[MASK]"].compactMap { tokenizer.convertTokenToId($0) })
        tokenLabels = try tokens.ids.enumerated().map { position, id in
          let row = probabilities[(position * head.labels.count)..<((position + 1) * head.labels.count)]
          var best = row.startIndex
          for index in row.indices where row[index] > row[best] { best = index }
          let labelIndex = best - row.startIndex
          guard let token = tokenizer.convertIdToToken(id) else { throw NativeEncoderReranker.invalid("A classified token is missing from the checkpoint vocabulary.") }
          return NativeBertTokenLabel(position: position, tokenID: id, token: token, special: specials.contains(id),
            labelIndex: labelIndex, label: head.labels[labelIndex], probability: Double(row[best]))
        }
      } else if request.task == .fillMask {
        let embedding = try tensor("bert.embeddings.word_embeddings.weight")
        let decoder = weights["cls.predictions.decoder.weight"] ?? embedding
        let bias = try tensor("cls.predictions.bias")
        if selection.tiedDecoder, weights["cls.predictions.decoder.weight"] != nil,
          !MLX.all(decoder .== embedding).item(Bool.self) {
          throw NativeEncoderReranker.invalid("The published BERT decoder alias differs from its tied word embeddings.")
        }
        if let alias = weights["cls.predictions.decoder.bias"], !MLX.all(alias .== bias).item(Bool.self) {
          throw NativeEncoderReranker.invalid("The published BERT decoder bias alias differs from its prediction bias.")
        }
        for position in positions {
          try Task.checkCancellation()
          let dense = try matmul(hidden[0, position], tensor("cls.predictions.transform.dense.weight").T) + tensor("cls.predictions.transform.dense.bias")
          let normalized = try MLXFast.layerNorm(gelu(dense), weight: tensor("cls.predictions.transform.LayerNorm.weight"),
            bias: tensor("cls.predictions.transform.LayerNorm.bias"), eps: selection.epsilon)
          let output = matmul(normalized, decoder.T) + bias
          guard output.shape == [selection.geometry.vocabulary] else { throw NativeEncoderReranker.invalid("The BERT word head returned an unexpected vocabulary shape.") }
          let probability = softmax(output, axis: -1)
          eval(output, probability)
          let logits = output.asArray(Float.self), probabilities = probability.asArray(Float.self)
          let indices = try ranked(logits: logits, probabilities: probabilities, count: request.topK)
          let candidates = try indices.map { index -> NativeBertWord in
            guard let token = tokenizer.convertIdToToken(index) else { throw NativeEncoderReranker.invalid("A predicted token is missing from the checkpoint vocabulary.") }
            var filled = tokens.ids; filled[position] = index
            return NativeBertWord(tokenID: index, token: token, logit: Double(logits[index]), probability: Double(probabilities[index]),
              text: tokenizer.decode(tokenIds: filled, skipSpecialTokens: true))
          }
          masks.append(.init(position: position, candidates: candidates))
        }
      } else if request.task == .detectReplaced {
        guard selection.electra != nil, let words = tokenizer as? NativeBertWordPiece else {
          throw NativeEncoderReranker.invalid("Replaced-token detection requires an admitted ELECTRA discriminator.")
        }
        let dense = try matmul(hidden, tensor("discriminator_predictions.dense.weight").T) + tensor("discriminator_predictions.dense.bias")
        let output = try (matmul(NativeStableGELU.apply(dense), tensor("discriminator_predictions.dense_prediction.weight").T)
          + tensor("discriminator_predictions.dense_prediction.bias")).reshaped(tokens.ids.count)
        let probability = sigmoid(output)
        eval(output, probability)
        let logits = output.asArray(Float.self), probabilities = probability.asArray(Float.self)
        guard logits.allSatisfy(\.isFinite), probabilities.allSatisfy({ $0.isFinite && (0...1).contains($0) }) else {
          throw NativeEncoderReranker.invalid("The ELECTRA head returned invalid logits or probabilities.")
        }
        replacedTokens = try tokens.ids.enumerated().map { position, id in
          guard let token = words.convertIdToToken(id) else { throw NativeEncoderReranker.invalid("An ELECTRA input token is missing from its vocabulary.") }
          return NativeBertTokenDetection(position: position, tokenID: id, token: token, special: words.specialIDs.contains(id),
            logit: Double(logits[position]), probability: Double(probabilities[position]))
        }
      } else if let classifier = selection.classification {
        let pooled = try classifier.distil
          ? relu(matmul(hidden[0, 0], tensor("pre_classifier.weight").T) + tensor("pre_classifier.bias"))
          : tanh(matmul(hidden[0, 0], tensor("bert.pooler.dense.weight").T) + tensor("bert.pooler.dense.bias"))
        let output = try matmul(pooled, tensor("classifier.weight").T) + tensor("classifier.bias")
        guard output.shape == [classifier.labels.count] else { throw NativeEncoderReranker.invalid("The classifier returned an unexpected label shape.") }
        let probability = classifier.mode == .multiLabel ? sigmoid(output) : softmax(output, axis: -1)
        eval(output, probability)
        let logits = output.asArray(Float.self), probabilities = probability.asArray(Float.self)
        classifications = try ranked(logits: logits, probabilities: probabilities, count: classifier.labels.count,
          normalized: classifier.mode == .singleLabel).map {
          .init(index: $0, label: classifier.labels[$0], logit: Double(logits[$0]), probability: Double(probabilities[$0]))
        }
      } else {
        let pooled = try tanh(matmul(hidden[0, 0], tensor("bert.pooler.dense.weight").T) + tensor("bert.pooler.dense.bias"))
        let output = try matmul(pooled, tensor("cls.seq_relationship.weight").T) + tensor("cls.seq_relationship.bias")
        guard output.shape == [2] else { throw NativeEncoderReranker.invalid("The BERT sentence head returned an unexpected label shape.") }
        let probability = softmax(output, axis: -1)
        eval(output, probability)
        let logits = output.asArray(Float.self), probabilities = probability.asArray(Float.self)
        relationships = try ranked(logits: logits, probabilities: probabilities, count: 2).map {
          .init(index: $0, logit: Double(logits[$0]), probability: Double(probabilities[$0]))
        }
      }
      try Task.checkCancellation(); try selection.validateFiles()
      return NativeBertTaskResult(task: request.task, ids: tokens.ids, segments: tokens.segments, masks: masks, relationships: relationships,
        classifications: classifications, classificationMode: selection.classification?.mode, replacedTokens: replacedTokens,
        tokenLabels: tokenLabels, tokenClassLabels: selection.tokenClassification?.labels ?? [])
    }
    try await selection.validate()
    return result
  }
}

struct NativeBertTaskSelection: Sendable {
  let directory: URL
  let geometry: NativeEncoderRerankerSelection.Geometry
  let configuration: Data
  let tokenizerConfiguration: Data
  let tokenizerData: Data
  let epsilon: Float
  let tiedDecoder: Bool
  let hasRelationship: Bool
  let classification: NativeBertClassification?
  var tokenClassification: NativeBertTokenClassification? = nil
  let electra: NativeElectra?
  let weightsBytes: UInt64
  let scratchBytes: UInt64
  let files: [(String, LocalMLXModel.FileIdentity)]

  static func normalized<T>(_ values: [String: T]) throws -> [String: T] {
    var result: [String: T] = [:]
    for (key, value) in values {
      let name = key.replacingOccurrences(of: ".LayerNorm.gamma", with: ".LayerNorm.weight")
        .replacingOccurrences(of: ".LayerNorm.beta", with: ".LayerNorm.bias")
      guard result[name] == nil else { throw NativeEncoderReranker.invalid("The BERT checkpoint publishes conflicting LayerNorm aliases.") }
      result[name] = value
    }
    return result
  }

  static func metadata(_ config: [String: Any]) throws -> NativeEncoderRerankerSelection.Geometry {
    guard let architectures = config["architectures"] as? [String], architectures.count == 1,
      ["BertForMaskedLM", "BertForPreTraining"].contains(architectures[0]),
      config["tie_word_embeddings"] == nil || (config["tie_word_embeddings"] as? NSNumber).map({ CFGetTypeID($0) == CFBooleanGetTypeID() }) == true else {
      throw NativeEncoderReranker.invalid("Choose a BERT masked-language or pretraining checkpoint. Other task heads need their own adapter.")
    }
    return try NativeEncoderRerankerSelection.denseGeometry(config)
  }

  static func tokenizerConfiguration(_ config: [String: Any], data: [String: Any], vocabulary: Int, distil: Bool = false, electra: Bool = false) throws -> [String: Any] {
    let classes = ["BertTokenizer", "BertTokenizerFast"] + (distil ? ["DistilBertTokenizer", "DistilBertTokenizerFast"] : []) + (electra ? ["ElectraTokenizer", "ElectraTokenizerFast"] : [])
    if distil || electra {
      let tokenizer = try NativeBertWordPiece(data: data, count: vocabulary)
      guard config["auto_map"] == nil,
        config["tokenizer_class"] == nil || classes.contains(config["tokenizer_class"] as? String ?? ""),
        config["do_lower_case"] == nil || NativeBertWordPiece.boolean(config["do_lower_case"]) == tokenizer.lowercase,
        config["tokenize_chinese_chars"] == nil || NativeBertWordPiece.boolean(config["tokenize_chinese_chars"]) == tokenizer.chinese,
        config["strip_accents"] == nil || config["strip_accents"] is NSNull
          || NativeBertWordPiece.boolean(config["strip_accents"]) == tokenizer.stripAccents else {
        throw NativeEncoderReranker.invalid("The checkpoint tokenizer configuration conflicts with its WordPiece graph.")
      }
      return config
    }
    guard config["auto_map"] == nil,
      config["tokenizer_class"] == nil || classes.contains(config["tokenizer_class"] as? String ?? ""),
      let model = data["model"] as? [String: Any], model["type"] == nil || model["type"] as? String == "WordPiece",
      model["continuing_subword_prefix"] as? String == "##", model["max_input_chars_per_word"] as? Int == 100,
      let values = model["vocab"] as? [String: Int], values.count == vocabulary,
      Set(values.values).count == vocabulary, values.values.allSatisfy({ (0..<vocabulary).contains($0) }),
      values["[MASK]"] != nil, values["[CLS]"] != nil, values["[SEP]"] != nil,
      let unknown = model["unk_token"] as? String, values[unknown] != nil,
      let decoder = data["decoder"] as? [String: Any], decoder["type"] as? String == "WordPiece", decoder["prefix"] as? String == "##",
      let normalizer = data["normalizer"] as? [String: Any], normalizer["type"] as? String == "BertNormalizer",
      let lower = normalizer["lowercase"] as? Bool,
      (data["pre_tokenizer"] as? [String: Any])?["type"] as? String == "BertPreTokenizer",
      let processor = data["post_processor"] as? [String: Any], ["TemplateProcessing", "BertProcessing"].contains(processor["type"] as? String ?? "") else {
      throw NativeEncoderReranker.invalid("BERT text analysis requires its complete data-only WordPiece vocabulary and BERT processors.")
    }
    guard config["do_lower_case"] == nil || config["do_lower_case"] as? Bool == lower else {
      throw NativeEncoderReranker.invalid("The BERT tokenizer declares conflicting lowercase behavior.")
    }
    guard config["clean_up_tokenization_spaces"] == nil
      || NativeBertWordPiece.boolean(config["clean_up_tokenization_spaces"]) != nil else {
      throw NativeEncoderReranker.invalid("The BERT tokenizer requires a boolean final decoding cleanup setting.")
    }
    var result = config
    // Final decoded-string cleanup is separate from the original WordPiece decoder stage.
    result["clean_up_tokenization_spaces"] = NativeBertWordPiece.boolean(config["clean_up_tokenization_spaces"]) ?? false
    result["tokenizer_class"] = "BertTokenizer"
    result["do_lower_case"] = lower
    result["unk_token"] = unknown
    if let added = data["added_tokens"] as? [[String: Any]] {
      guard added.allSatisfy({ token in
        guard let content = token["content"] as? String, let id = token["id"] as? Int else { return false }
        return values[content] == id
      }) else { throw NativeEncoderReranker.invalid("BERT added tokens conflict with the complete checkpoint vocabulary.") }
    }
    return result
  }

  static func expectedTensors(_ g: NativeEncoderRerankerSelection.Geometry, header: [String: Any], tied: Bool) throws -> (tensors: [String: [Int]], relationship: Bool) {
    var tensors = NativeEncoderRerankerSelection.expectedTensors(g).filter { $0.key.hasPrefix("bert.embeddings.") || $0.key.hasPrefix("bert.encoder.") }
    tensors["cls.predictions.transform.dense.weight"] = [g.dimensions, g.dimensions]
    tensors["cls.predictions.transform.dense.bias"] = [g.dimensions]
    tensors["cls.predictions.transform.LayerNorm.weight"] = [g.dimensions]
    tensors["cls.predictions.transform.LayerNorm.bias"] = [g.dimensions]
    tensors["cls.predictions.bias"] = [g.vocabulary]
    if !tied || header["cls.predictions.decoder.weight"] != nil { tensors["cls.predictions.decoder.weight"] = [g.vocabulary, g.dimensions] }
    if header["cls.predictions.decoder.bias"] != nil { tensors["cls.predictions.decoder.bias"] = [g.vocabulary] }
    let pooler = ["bert.pooler.dense.weight", "bert.pooler.dense.bias"]
    let relationship = ["cls.seq_relationship.weight", "cls.seq_relationship.bias"]
    let hasPooler = pooler.contains { header[$0] != nil }
    let hasRelationship = relationship.contains { header[$0] != nil }
    guard (!hasPooler || pooler.allSatisfy({ header[$0] != nil })),
      (!hasRelationship || (hasPooler && relationship.allSatisfy({ header[$0] != nil }))) else {
      throw NativeEncoderReranker.invalid("The BERT checkpoint publishes an incomplete pooler or next-sentence head.")
    }
    if hasPooler { tensors[pooler[0]] = [g.dimensions, g.dimensions]; tensors[pooler[1]] = [g.dimensions] }
    if hasRelationship { tensors[relationship[0]] = [2, g.dimensions]; tensors[relationship[1]] = [2] }
    return (tensors, hasRelationship)
  }

  @concurrent static func inspect(_ directory: URL, task: NativeBertTask = .fillMask) async throws -> Self {
    guard ProcessInfo.processInfo.environment["MLX_ENABLE_TF32"] == "0" else {
      throw NativeEncoderReranker.invalid("BERT text analysis requires full float32 precision. Restart the engine with MLX_ENABLE_TF32=0 before MLX initializes.")
    }
    let names = NativeEncoderRerankerSelection.required + NativeEncoderRerankerSelection.optional.filter {
      FileManager.default.fileExists(atPath: directory.appendingPathComponent($0).path)
    }
    let files = try names.map { ($0, try LocalMLXModel.fileIdentity(directory.appendingPathComponent($0))) }
    guard files.allSatisfy({ $0.1.size <= ($0.0 == "model.safetensors" ? 4 << 30 : 128 << 20) }),
      !NativeEncoderRerankerSelection.unsupportedMetadata.contains(where: { FileManager.default.fileExists(atPath: directory.appendingPathComponent($0).path) }),
      try FileManager.default.contentsOfDirectory(atPath: directory.path).filter({ $0.hasSuffix(".safetensors") }) == ["model.safetensors"] else {
      throw NativeEncoderReranker.invalid("Choose one complete bounded BERT safetensors checkpoint. Shards, adapters and pipelines need their own admission paths.")
    }
    let config = try await NativeDecoderEmbeddingSelection.json(directory, "config.json") as? [String: Any] ?? [:]
    let classification = task == .classify ? try NativeBertClassification.inspect(config) : nil
    let tokenClassification = task == .tokenClassify ? try NativeBertTokenClassification.inspect(config) : nil
    let electra = task == .detectReplaced ? try NativeElectra.inspect(config) : nil
    let geometry = try electra?.geometry ?? classification?.geometry(config)
      ?? (tokenClassification == nil ? metadata(config) : NativeEncoderRerankerSelection.denseGeometry(config))
    let configuration = try JSONSerialization.data(withJSONObject: config)
    let tokenizer = try await NativeDecoderEmbeddingSelection.json(directory, "tokenizer_config.json") as? [String: Any] ?? [:]
    let data = try await NativeDecoderEmbeddingSelection.json(directory, "tokenizer.json", maximumBytes: 32 << 20) as? [String: Any] ?? [:]
    let fixedTokenizer = try tokenizerConfiguration(tokenizer, data: data, vocabulary: geometry.vocabulary, distil: classification?.distil == true, electra: electra != nil)
    let url = directory.appendingPathComponent("model.safetensors")
    let identity = try LocalMLXModel.fileIdentity(url)
    let input = try FileHandle(forReadingFrom: url)
    defer { try? input.close() }
    guard let first = try input.read(upToCount: 8), first.count == 8 else { throw NativeEncoderReranker.invalid("Incomplete BERT safetensors header.") }
    let length = first.enumerated().reduce(UInt64(0)) { $0 | UInt64($1.element) << ($1.offset * 8) }
    guard length > 0, length <= 4 << 20, identity.size >= 8 + length,
      let bytes = try input.read(upToCount: Int(length)), bytes.count == Int(length),
      let rawHeader = try JSONSerialization.jsonObject(with: bytes) as? [String: Any] else {
      throw NativeEncoderReranker.invalid("Invalid BERT safetensors header.")
    }
    let header = try normalized(rawHeader)
    let tied = config["tie_word_embeddings"] as? Bool ?? true
    let expected = try electra.map { (tensors: $0.tensors(includeInactiveProjection:
      header.keys.contains(where: { $0.hasPrefix("electra.embeddings_project.") })), relationship: false) } ?? classification.map { (tensors: $0.tensors(geometry), relationship: false) }
      ?? tokenClassification.map { (tensors: $0.tensors(geometry), relationship: false) }
      ?? expectedTensors(geometry, header: header, tied: tied)
    let positionBuffer = electra == nil ? "bert.embeddings.position_ids" : "electra.embeddings.position_ids"
    try NativeEncoderRerankerSelection.validateShard(header, bytes: identity.size - 8 - length, expected: expected.tensors,
      label: electra == nil ? "BERT" : "ELECTRA", positionBuffer: positionBuffer)
    let float32Bytes = try expected.tensors.values.reduce(UInt64(0)) {
      $0 + (try LocalMLXModel.checkedProduct($1.map(UInt64.init) + [4]))
    }
    if let position = header[positionBuffer] as? [String: Any], let offsets = position["data_offsets"] as? [UInt64] {
      try input.seek(toOffset: 8 + length + offsets[0])
      guard let bytes = try input.read(upToCount: geometry.positions * 8) else { throw NativeEncoderReranker.invalid("Incomplete BERT position buffer.") }
      try NativeEncoderRerankerSelection.validatePositionBuffer(bytes, positions: geometry.positions)
    }
    let attention = try LocalMLXModel.checkedProduct([UInt64(geometry.positions), UInt64(geometry.positions), UInt64(geometry.heads), 32])
    var selection = Self(directory: directory, geometry: geometry, configuration: configuration,
      tokenizerConfiguration: try JSONSerialization.data(withJSONObject: fixedTokenizer), tokenizerData: try JSONSerialization.data(withJSONObject: data),
      epsilon: Float(config["layer_norm_eps"] as? Double ?? 1e-12), tiedDecoder: tied,
      hasRelationship: expected.relationship, classification: classification, electra: electra, weightsBytes: max(identity.size, float32Bytes),
      scratchBytes: max(128 << 20, attention + UInt64(geometry.positions * geometry.intermediate * 32)), files: files)
    selection.tokenClassification = tokenClassification
    try await selection.validate()
    return selection
  }

  func validateFiles() throws {
    for (name, identity) in files {
      guard try LocalMLXModel.fileIdentity(directory.appendingPathComponent(name)) == identity else {
        throw NativeEncoderReranker.invalid("BERT prediction artifacts changed during the request.")
      }
    }
    for name in NativeEncoderRerankerSelection.optional where FileManager.default.fileExists(atPath: directory.appendingPathComponent(name).path) != files.contains(where: { $0.0 == name }) {
      throw NativeEncoderReranker.invalid("BERT tokenizer artifacts changed during the request.")
    }
    guard !NativeEncoderRerankerSelection.unsupportedMetadata.contains(where: { FileManager.default.fileExists(atPath: directory.appendingPathComponent($0).path) }),
      try FileManager.default.contentsOfDirectory(atPath: directory.path).filter({ $0.hasSuffix(".safetensors") }) == ["model.safetensors"] else {
      throw NativeEncoderReranker.invalid("BERT pipeline artifacts changed during the request.")
    }
  }
  @concurrent func validate() async throws { try Task.checkCancellation(); try validateFiles() }
}
