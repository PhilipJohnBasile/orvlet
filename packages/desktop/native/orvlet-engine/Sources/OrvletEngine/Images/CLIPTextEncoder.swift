// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The CLIP text encoder (Hugging Face transformers `CLIPTextModel` parameter names, Apache-2.0) and
// CLIP's byte-level BPE tokenizer, for FLUX's pooled prompt embedding and Stable Diffusion's
// prompt conditioning.

import Foundation
import MLX
import MLXNN

struct CLIPTextConfiguration: Sendable, Equatable {
  var vocabularySize: Int
  var hiddenSize: Int
  var intermediateSize: Int
  var heads: Int
  var layers: Int
  var maxPositions: Int
  var layerNormEps: Float
  var quickGELU: Bool

  init(json: [String: Any]) throws {
    let text = json["text_config"] as? [String: Any] ?? json
    vocabularySize = text["vocab_size"] as? Int ?? 49_408
    hiddenSize = text["hidden_size"] as? Int ?? 768
    intermediateSize = text["intermediate_size"] as? Int ?? 3072
    heads = text["num_attention_heads"] as? Int ?? 12
    layers = text["num_hidden_layers"] as? Int ?? 12
    maxPositions = text["max_position_embeddings"] as? Int ?? 77
    layerNormEps = Float(text["layer_norm_eps"] as? Double ?? 1e-5)
    let activation = text["hidden_act"] as? String ?? "quick_gelu"
    guard ["quick_gelu", "gelu"].contains(activation) else {
      throw ImageModelFailure.invalidModel("The CLIP text encoder uses the activation \(activation), which the Orvlet Engine does not implement.")
    }
    quickGELU = activation == "quick_gelu"
    guard hiddenSize % heads == 0, (1...64).contains(layers), (1...1024).contains(maxPositions) else {
      throw ImageModelFailure.invalidModel("The CLIP text encoder configuration is outside what the Orvlet Engine supports.")
    }
  }
}

final class CLIPEncoderLayer: Module {
  let heads: Int
  let quickGELU: Bool
  @ModuleInfo(key: "self_attn") var attention: CLIPAttention
  @ModuleInfo(key: "layer_norm1") var layerNorm1: LayerNorm
  @ModuleInfo(key: "mlp") var mlp: CLIPMLP
  @ModuleInfo(key: "layer_norm2") var layerNorm2: LayerNorm

  init(_ configuration: CLIPTextConfiguration) {
    heads = configuration.heads
    quickGELU = configuration.quickGELU
    _attention.wrappedValue = CLIPAttention(configuration.hiddenSize, heads: configuration.heads)
    _layerNorm1.wrappedValue = LayerNorm(dimensions: configuration.hiddenSize, eps: configuration.layerNormEps)
    _mlp.wrappedValue = CLIPMLP(configuration.hiddenSize, configuration.intermediateSize, quickGELU: configuration.quickGELU)
    _layerNorm2.wrappedValue = LayerNorm(dimensions: configuration.hiddenSize, eps: configuration.layerNormEps)
  }

  func callAsFunction(_ x: MLXArray, mask: MLXArray) -> MLXArray {
    let h = x + attention(layerNorm1(x), mask: mask)
    return h + mlp(layerNorm2(h))
  }
}

final class CLIPAttention: Module {
  let heads: Int
  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "out_proj") var outProj: Linear

  init(_ channels: Int, heads: Int) {
    self.heads = heads
    _qProj.wrappedValue = Linear(channels, channels)
    _kProj.wrappedValue = Linear(channels, channels)
    _vProj.wrappedValue = Linear(channels, channels)
    _outProj.wrappedValue = Linear(channels, channels)
  }

  func callAsFunction(_ x: MLXArray, mask: MLXArray) -> MLXArray {
    let (batch, length, channels) = (x.dim(0), x.dim(1), x.dim(2))
    let headChannels = channels / heads
    func split(_ t: MLXArray) -> MLXArray { t.reshaped(batch, length, heads, headChannels).transposed(0, 2, 1, 3) }
    let attended = MLXFast.scaledDotProductAttention(
      queries: split(qProj(x)), keys: split(kProj(x)), values: split(vProj(x)),
      scale: 1 / Float(headChannels).squareRoot(), mask: .array(mask))
    return outProj(attended.transposed(0, 2, 1, 3).reshaped(batch, length, channels))
  }
}

final class CLIPMLP: Module, UnaryLayer {
  let quickGELU: Bool
  @ModuleInfo(key: "fc1") var fc1: Linear
  @ModuleInfo(key: "fc2") var fc2: Linear

  init(_ channels: Int, _ hidden: Int, quickGELU: Bool) {
    self.quickGELU = quickGELU
    _fc1.wrappedValue = Linear(channels, hidden)
    _fc2.wrappedValue = Linear(hidden, channels)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let h = fc1(x)
    return fc2(quickGELU ? h * sigmoid(1.702 * h) : gelu(h))
  }
}

final class CLIPEmbeddings: Module {
  @ModuleInfo(key: "token_embedding") var tokenEmbedding: Embedding
  @ModuleInfo(key: "position_embedding") var positionEmbedding: Embedding

  init(_ configuration: CLIPTextConfiguration) {
    _tokenEmbedding.wrappedValue = Embedding(embeddingCount: configuration.vocabularySize, dimensions: configuration.hiddenSize)
    _positionEmbedding.wrappedValue = Embedding(embeddingCount: configuration.maxPositions, dimensions: configuration.hiddenSize)
  }
}

final class CLIPEncoder: Module {
  @ModuleInfo(key: "layers") var layers: [CLIPEncoderLayer]
  init(_ configuration: CLIPTextConfiguration) {
    _layers.wrappedValue = (0 ..< configuration.layers).map { _ in CLIPEncoderLayer(configuration) }
  }
}

final class CLIPTextTransformer: Module {
  @ModuleInfo(key: "embeddings") var embeddings: CLIPEmbeddings
  @ModuleInfo(key: "encoder") var encoder: CLIPEncoder
  @ModuleInfo(key: "final_layer_norm") var finalLayerNorm: LayerNorm

  init(_ configuration: CLIPTextConfiguration) {
    _embeddings.wrappedValue = CLIPEmbeddings(configuration)
    _encoder.wrappedValue = CLIPEncoder(configuration)
    _finalLayerNorm.wrappedValue = LayerNorm(dimensions: configuration.hiddenSize, eps: configuration.layerNormEps)
  }
}

/// `CLIPTextModel`: the last hidden state (Stable Diffusion) and the pooled output at the first
/// end-of-text token (FLUX).
final class CLIPTextEncoder: Module {
  let configuration: CLIPTextConfiguration
  @ModuleInfo(key: "text_model") var textModel: CLIPTextTransformer

  init(_ configuration: CLIPTextConfiguration) {
    self.configuration = configuration
    _textModel.wrappedValue = CLIPTextTransformer(configuration)
  }

  /// - Parameters:
  ///   - tokens: `[B, T]` token ids.
  ///   - endOfText: the end-of-text id; the pooled output is taken at its first position.
  func callAsFunction(_ tokens: MLXArray, endOfText: Int) -> (hidden: MLXArray, pooled: MLXArray) {
    let length = tokens.dim(1)
    var h = textModel.embeddings.tokenEmbedding(tokens)
      + textModel.embeddings.positionEmbedding(MLXArray(0 ..< length))[.newAxis]
    // Causal: each position sees itself and earlier ones.
    let positions = MLXArray(0 ..< length)
    let mask = MLX.which(
      positions.expandedDimensions(axis: 0) .> positions.expandedDimensions(axis: 1),
      MLXArray(-Float.infinity), MLXArray(Float(0))).asType(h.dtype)
    for layer in textModel.encoder.layers { h = layer(h, mask: mask) }
    h = textModel.finalLayerNorm(h)
    let end = argMax((tokens .== endOfText).asType(.int32), axis: 1)
    let index = broadcast(end.reshaped(-1, 1, 1), to: [h.dim(0), 1, h.dim(2)])
    let pooled = takeAlong(h, index, axis: 1).squeezed(axis: 1)
    return (h, pooled)
  }

  /// `position_ids` is a buffer some checkpoints carry; it is not a parameter here. transformers 5
  /// saves the text model without its `text_model.` prefix.
  static func keep(_ key: String) -> Bool {
    !key.hasSuffix("position_ids")
      && ["text_model.", "embeddings.", "encoder.", "final_layer_norm."].contains(where: key.hasPrefix)
  }

  static func rename(_ key: String) -> String { key.hasPrefix("text_model.") ? key : "text_model." + key }
}

/// CLIP's tokenizer: lower-cased text, CLIP's word pattern, byte-level BPE with `</w>` word ends,
/// `<|startoftext|>` … `<|endoftext|>` and padding to the model's length.
final class CLIPTokenizer: Sendable {
  let startOfText: Int
  let endOfText: Int
  let padding: Int
  let maxLength: Int
  private let vocabulary: [String: Int]
  private let ranks: [Pair: Int]
  private static let byteUnicode: [UInt8: Character] = {
    // GPT-2's reversible mapping from bytes to printable characters.
    var bytes = Array(33...126) + Array(161...172) + Array(174...255)
    var characters = bytes
    var extra = 0
    for byte in 0 ... 255 where !bytes.contains(byte) {
      bytes.append(byte)
      characters.append(256 + extra)
      extra += 1
    }
    var map: [UInt8: Character] = [:]
    for (byte, character) in zip(bytes, characters) {
      map[UInt8(byte)] = Character(UnicodeScalar(UInt32(character))!)
    }
    return map
  }()

  struct Pair: Hashable, Sendable { let first: String, second: String }

  init(directory: URL, maxLength: Int = 77) throws {
    let vocabulary: [String: Int]
    var mergeLines: [Substring] = []
    if let vocabularyData = try? Data(contentsOf: directory.appendingPathComponent("vocab.json")),
      let parsed = (try? JSONSerialization.jsonObject(with: vocabularyData)) as? [String: Int],
      let merges = try? String(contentsOf: directory.appendingPathComponent("merges.txt"), encoding: .utf8) {
      vocabulary = parsed
      // transformers reads merges lines 1 ..< 48_895 (the first line is a version comment).
      mergeLines = Array(merges.split(separator: "\n", omittingEmptySubsequences: false).dropFirst().prefix(49_152 - 256 - 2))
    } else if let data = try? Data(contentsOf: directory.appendingPathComponent("tokenizer.json")),
      let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let model = json["model"] as? [String: Any], model["type"] as? String == "BPE",
      let parsed = model["vocab"] as? [String: Int], let merges = model["merges"] as? [Any] {
      // The fast tokenizer's file: merges are "a b" strings or [a, b] pairs.
      vocabulary = parsed
      mergeLines = merges.compactMap { merge in
        if let text = merge as? String { return Substring(text) }
        if let pair = merge as? [String], pair.count == 2 { return Substring(pair.joined(separator: " ")) }
        return nil
      }
    } else {
      throw ImageModelFailure.invalidModel("The CLIP tokenizer needs vocab.json and merges.txt, or tokenizer.json.")
    }
    var ranks: [Pair: Int] = [:]
    for line in mergeLines {
      let parts = line.split(separator: " ")
      guard parts.count == 2 else { continue }
      ranks[Pair(first: String(parts[0]), second: String(parts[1]))] = ranks.count
    }
    guard let start = vocabulary["<|startoftext|>"], let end = vocabulary["<|endoftext|>"] else {
      throw ImageModelFailure.invalidModel("The CLIP vocabulary has no start or end token.")
    }
    self.vocabulary = vocabulary
    self.ranks = ranks
    startOfText = start
    endOfText = end
    padding = Self.paddingToken(directory: directory, vocabulary: vocabulary) ?? end
    self.maxLength = maxLength
  }

  /// The pad token the tokenizer configuration names (Stable Diffusion 2 pads with `!`).
  private static func paddingToken(directory: URL, vocabulary: [String: Int]) -> Int? {
    for name in ["special_tokens_map.json", "tokenizer_config.json"] {
      guard let data = try? Data(contentsOf: directory.appendingPathComponent(name)),
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { continue }
      if let pad = json["pad_token"] as? String, let id = vocabulary[pad] { return id }
      if let pad = (json["pad_token"] as? [String: Any])?["content"] as? String, let id = vocabulary[pad] { return id }
    }
    return nil
  }

  /// Token ids for one prompt, truncated and padded to `maxLength`.
  func encode(_ text: String) -> [Int] {
    var ids = [startOfText]
    for word in Self.words(Self.clean(text)) {
      // The special tokens are not split (transformers treats them as added tokens).
      if word == "<|startoftext|>" { ids.append(startOfText); continue }
      if word == "<|endoftext|>" { ids.append(endOfText); continue }
      let characters = word.utf8.map { Self.byteUnicode[$0]! }
      ids += bpe(characters.map(String.init)).compactMap { vocabulary[$0] }
    }
    ids = Array(ids.prefix(maxLength - 1)) + [endOfText]
    ids += Array(repeating: padding, count: maxLength - ids.count)
    return ids
  }

  /// Token ids with BOS and EOS but without truncation or padding. Embedding callers use this to
  /// split content into complete model windows instead of silently discarding the tail.
  func encodeUnbounded(_ text: String) throws -> [Int] {
    var ids = [startOfText]
    for word in Self.words(Self.clean(text)) {
      // The special tokens are not split (transformers treats them as added tokens).
      if word == "<|startoftext|>" { ids.append(startOfText); continue }
      if word == "<|endoftext|>" { ids.append(endOfText); continue }
      let characters = word.utf8.map { Self.byteUnicode[$0]! }
      for token in bpe(characters.map(String.init)) {
        guard let id = vocabulary[token] else {
          throw CoreFailure(code: "invalid_input", message: "The selected CLIP tokenizer is missing a token required by this text.")
        }
        ids.append(id)
      }
    }
    ids.append(endOfText)
    return ids
  }

  func validateVocabulary(size: Int) throws {
    let ids = Array(vocabulary.values)
    guard vocabulary.count == size, Set(ids).count == size, Set(ids) == Set(0..<size),
      (0..<size).contains(startOfText), (0..<size).contains(endOfText) else {
      throw CoreFailure(code: "invalid_input", message: "The selected CLIP tokenizer vocabulary does not match its text model.")
    }
  }

  /// What transformers' `CLIPTokenizer` does without ftfy: NFC, control characters removed,
  /// lower-cased, whitespace collapsed.
  static func clean(_ text: String) -> String {
    let scalars = text.precomposedStringWithCanonicalMapping.unicodeScalars.filter { scalar in
      if scalar.properties.isWhitespace { return true }
      if scalar.value == 0 || scalar.value == 0xFFFD { return false }
      let category = scalar.properties.generalCategory
      return category != .control && category != .format
    }
    return String(String.UnicodeScalarView(scalars)).lowercased().split(whereSeparator: \.isWhitespace).joined(separator: " ")
  }

  /// CLIP's pattern: `<|startoftext|>`, `<|endoftext|>`, contractions, letter runs, single digits,
  /// and runs of other non-space characters.
  static func words(_ text: String) -> [String] {
    var result: [String] = []
    let scalars = Array(text.unicodeScalars)
    var index = 0
    func isLetter(_ s: Unicode.Scalar) -> Bool {
      switch s.properties.generalCategory {
      case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter: true
      default: false
      }
    }
    func isNumber(_ s: Unicode.Scalar) -> Bool {
      switch s.properties.generalCategory {
      case .decimalNumber, .letterNumber, .otherNumber: true
      default: false
      }
    }
    while index < scalars.count {
      let scalar = scalars[index]
      if scalar.properties.isWhitespace { index += 1; continue }
      let rest = String(String.UnicodeScalarView(scalars[index...]))
      if let special = ["<|startoftext|>", "<|endoftext|>"].first(where: { rest.hasPrefix($0) }) {
        result.append(special); index += special.unicodeScalars.count; continue
      }
      if scalar == "'", let contraction = ["'s", "'t", "'re", "'ve", "'m", "'ll", "'d"].first(where: { rest.hasPrefix($0) }) {
        result.append(contraction); index += contraction.unicodeScalars.count; continue
      }
      var end = index + 1
      if isLetter(scalar) {
        while end < scalars.count, isLetter(scalars[end]) { end += 1 }
      } else if isNumber(scalar) {
        // Single digits, as CLIP's `\p{N}` alternative matches.
      } else {
        while end < scalars.count, !scalars[end].properties.isWhitespace, !isLetter(scalars[end]), !isNumber(scalars[end]) { end += 1 }
      }
      result.append(String(String.UnicodeScalarView(scalars[index ..< end])))
      index = end
    }
    return result
  }

  private func bpe(_ characters: [String]) -> [String] {
    guard !characters.isEmpty else { return [] }
    var word = characters
    word[word.count - 1] += "</w>"
    while word.count > 1 {
      var best: (rank: Int, index: Int)?
      for index in 0 ..< word.count - 1 {
        if let rank = ranks[Pair(first: word[index], second: word[index + 1])], rank < (best?.rank ?? .max) {
          best = (rank, index)
        }
      }
      guard let best else { break }
      let first = word[best.index], second = word[best.index + 1]
      var merged: [String] = []
      var index = 0
      while index < word.count {
        if index < word.count - 1, word[index] == first, word[index + 1] == second {
          merged.append(first + second); index += 2
        } else {
          merged.append(word[index]); index += 1
        }
      }
      word = merged
    }
    return word
  }
}
