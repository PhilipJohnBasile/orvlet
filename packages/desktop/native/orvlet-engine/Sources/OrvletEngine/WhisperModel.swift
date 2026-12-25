// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The Whisper encoder-decoder (OpenAI Whisper's architecture, MIT) over CTranslate2 checkpoint
// or original dense Hugging Face Safetensors weights, with greedy decoding (specs/voice-silero-whisper-v153-row1124.md, "Engine processing").
// It holds MLX arrays and is evaluated only while its caller holds the engine's model turn.

import Foundation
import MLX
import MLXNN

/// What one 30 s segment decoded to.
struct WhisperSegmentResult: Sendable, Equatable {
  let text: String
  let tokens: [Int]
  let language: String?
  let noSpeechProbability: Double
  let averageLogProbability: Double
  /// Whisper's no-speech rule: the segment yields no text.
  var isSilence: Bool { noSpeechProbability > 0.6 && averageLogProbability < -1 }
}

final class WhisperModel: @unchecked Sendable {
  static let maximumNewTokens = 224

  private struct Norm { let gamma: MLXArray; let beta: MLXArray }
  private struct Projection { let weight: MLXArray; let bias: MLXArray? }
  private struct FeedForward { let norm: Norm; let up: Projection; let down: Projection }
  private struct EncoderLayer {
    let norm: Norm; let qkv: Projection; let output: Projection; let feedForward: FeedForward
  }
  private struct DecoderLayer {
    let selfNorm: Norm; let selfQKV: Projection; let selfOutput: Projection
    let crossNorm: Norm; let crossQuery: Projection; let crossKV: Projection; let crossOutput: Projection
    let feedForward: FeedForward
  }

  /// Decoder self-attention keys and values, and the encoder's cross-attention keys and values.
  final class DecoderState {
    var keys: [MLXArray?]
    var values: [MLXArray?]
    let crossKeys: [MLXArray]
    let crossValues: [MLXArray]
    var length = 0
    init(layers: Int, crossKeys: [MLXArray], crossValues: [MLXArray]) {
      keys = Array(repeating: nil, count: layers); values = keys
      self.crossKeys = crossKeys; self.crossValues = crossValues
    }
  }

  /// The governor reservation for these weights; it ends when the last user releases the model.
  var memoryLease: NativeMemoryLease?
  let geometry: WhisperCheckpoint.Geometry
  let vocabulary: WhisperVocabulary
  let directory: URL
  let identity: [String]
  private let conv1: Projection, conv2: Projection
  private let audioPositions: MLXArray
  private let encoderLayers: [EncoderLayer]
  private let encoderNorm: Norm
  private let embeddings: MLXArray
  private let textPositions: MLXArray
  private let decoderLayers: [DecoderLayer]
  private let decoderNorm: Norm
  /// Additive logit mask: tokens that greedy decoding never emits.
  private let alwaysSuppressed: MLXArray
  private let suppressedAtBegin: MLXArray

  init(_ checkpoint: WhisperCheckpoint) throws {
    let file = checkpoint.file, g = checkpoint.geometry
    geometry = g; vocabulary = checkpoint.vocabulary; directory = checkpoint.directory; identity = checkpoint.identity
    func norm(_ prefix: String, _ width: Int) throws -> Norm {
      Norm(gamma: try file.tensor("\(prefix)/gamma", shape: [width]), beta: try file.tensor("\(prefix)/beta", shape: [width]))
    }
    func projection(_ prefix: String, _ outputs: Int, _ inputs: Int, bias: Bool = true) throws -> Projection {
      Projection(weight: try file.tensor("\(prefix)/weight", shape: [outputs, inputs]),
        bias: bias ? try file.tensor("\(prefix)/bias", shape: [outputs]) : nil)
    }
    func feedForward(_ prefix: String, _ width: Int) throws -> FeedForward {
      let hidden = try file.variable("\(prefix)/linear_0/weight").shape.first ?? 0
      guard hidden > 0 else { throw speechModelRefusal("The Whisper feed-forward layer \(prefix) is empty.") }
      return FeedForward(norm: try norm("\(prefix)/layer_norm", width),
        up: try projection("\(prefix)/linear_0", hidden, width), down: try projection("\(prefix)/linear_1", width, hidden))
    }
    let width = g.audioWidth
    // Convolution weights are stored [out, in, kernel]; MLX wants [out, kernel, in].
    conv1 = Projection(weight: try file.tensor("encoder/conv1/weight", shape: [width, g.mels, 3]).transposed(0, 2, 1),
      bias: try file.tensor("encoder/conv1/bias", shape: [width]))
    conv2 = Projection(weight: try file.tensor("encoder/conv2/weight", shape: [width, width, 3]).transposed(0, 2, 1),
      bias: try file.tensor("encoder/conv2/bias", shape: [width]))
    audioPositions = try file.tensor("encoder/position_encodings/encodings", shape: [g.audioContext, width])
    encoderLayers = try (0..<g.audioLayers).map { index in
      let prefix = "encoder/layer_\(index)"
      return EncoderLayer(norm: try norm("\(prefix)/self_attention/layer_norm", width),
        qkv: try projection("\(prefix)/self_attention/linear_0", 3 * width, width),
        output: try projection("\(prefix)/self_attention/linear_1", width, width),
        feedForward: try feedForward("\(prefix)/ffn", width))
    }
    encoderNorm = try norm("encoder/layer_norm", width)
    let textWidth = g.textWidth
    embeddings = try file.tensor("decoder/embeddings/weight", shape: [g.vocabularySize, textWidth])
    textPositions = try file.tensor("decoder/position_encodings/encodings", shape: [g.textContext, textWidth])
    decoderLayers = try (0..<g.textLayers).map { index in
      let prefix = "decoder/layer_\(index)"
      return DecoderLayer(
        selfNorm: try norm("\(prefix)/self_attention/layer_norm", textWidth),
        selfQKV: try projection("\(prefix)/self_attention/linear_0", 3 * textWidth, textWidth),
        selfOutput: try projection("\(prefix)/self_attention/linear_1", textWidth, textWidth),
        crossNorm: try norm("\(prefix)/attention/layer_norm", textWidth),
        crossQuery: try projection("\(prefix)/attention/linear_0", textWidth, textWidth),
        crossKV: try projection("\(prefix)/attention/linear_1", 2 * textWidth, width),
        crossOutput: try projection("\(prefix)/attention/linear_2", textWidth, textWidth),
        feedForward: try feedForward("\(prefix)/ffn", textWidth))
    }
    decoderNorm = try norm("decoder/layer_norm", textWidth)

    var always = [Float](repeating: 0, count: g.vocabularySize)
    for token in vocabulary.suppress { always[token] = -.infinity }
    // Without timestamps nothing past <|endoftext|> is text: special, language and timestamp tokens.
    for token in (vocabulary.endOfText + 1)..<g.vocabularySize { always[token] = -.infinity }
    var begin = always
    for token in vocabulary.suppressAtBegin { begin[token] = -.infinity }
    alwaysSuppressed = MLXArray(always)
    suppressedAtBegin = MLXArray(begin)
    eval(conv1.weight, conv2.weight, embeddings)
  }

  private func linear(_ x: MLXArray, _ projection: Projection) -> MLXArray {
    let y = matmul(x, projection.weight.transposed())
    return projection.bias.map { y + $0 } ?? y
  }

  private func layerNorm(_ x: MLXArray, _ norm: Norm) -> MLXArray {
    MLX.layerNorm(x, weight: norm.gamma, bias: norm.beta, eps: 1e-5)
  }

  private func heads(_ x: MLXArray, _ count: Int) -> MLXArray {
    x.reshaped(x.dim(0), x.dim(1), count, x.dim(2) / count).transposed(0, 2, 1, 3)
  }

  private func merge(_ x: MLXArray) -> MLXArray {
    let merged = x.transposed(0, 2, 1, 3)
    return merged.reshaped(merged.dim(0), merged.dim(1), merged.dim(2) * merged.dim(3))
  }

  private func attention(_ queries: MLXArray, _ keys: MLXArray, _ values: MLXArray, mask: MLXArray?) -> MLXArray {
    let headWidth = queries.dim(3)
    return scaledDotProductAttention(
      queries: queries, keys: keys, values: values, scale: 1 / Float(headWidth).squareRoot(), mask: mask)
  }

  private func feedForward(_ x: MLXArray, _ block: FeedForward) -> MLXArray {
    linear(gelu(linear(layerNorm(x, block.norm), block.up)), block.down)
  }

  /// `[frames, mels]` log-mel → `[1, audioContext, width]` encoder states.
  func encode(_ mel: MLXArray) -> MLXArray {
    let dtype = conv1.weight.dtype
    var x = mel.expandedDimensions(axis: 0).asType(dtype)
    x = gelu(conv1d(x, conv1.weight, padding: 1) + conv1.bias!)
    x = gelu(conv1d(x, conv2.weight, stride: 2, padding: 1) + conv2.bias!)
    x = x + audioPositions[0..<x.dim(1)]
    for layer in encoderLayers {
      let qkv = linear(layerNorm(x, layer.norm), layer.qkv).split(parts: 3, axis: -1)
      let attended = attention(heads(qkv[0], geometry.audioHeads), heads(qkv[1], geometry.audioHeads),
        heads(qkv[2], geometry.audioHeads), mask: nil)
      x = x + linear(merge(attended), layer.output)
      x = x + feedForward(x, layer.feedForward)
    }
    return layerNorm(x, encoderNorm)
  }

  func decoderState(encoded: MLXArray) -> DecoderState {
    var keys: [MLXArray] = [], values: [MLXArray] = []
    for layer in decoderLayers {
      let kv = linear(encoded, layer.crossKV).split(parts: 2, axis: -1)
      keys.append(heads(kv[0], geometry.textHeads)); values.append(heads(kv[1], geometry.textHeads))
    }
    return DecoderState(layers: decoderLayers.count, crossKeys: keys, crossValues: values)
  }

  /// Logits `[tokens, vocabulary]` (float32) for `tokens` appended to `state`.
  func decode(_ tokens: [Int], state: DecoderState) -> MLXArray {
    let offset = state.length, count = tokens.count
    var x = embeddings[MLXArray(tokens.map(Int32.init))].expandedDimensions(axis: 0)
    x = x + textPositions[offset..<(offset + count)]
    var mask: MLXArray?
    if count > 1 {
      var values = [Float](repeating: 0, count: count * (offset + count))
      for row in 0..<count { for column in (offset + row + 1)..<(offset + count) { values[row * (offset + count) + column] = -.infinity } }
      mask = MLXArray(values, [count, offset + count]).asType(x.dtype)
    }
    for (index, layer) in decoderLayers.enumerated() {
      let qkv = linear(layerNorm(x, layer.selfNorm), layer.selfQKV).split(parts: 3, axis: -1)
      var keys = heads(qkv[1], geometry.textHeads), values = heads(qkv[2], geometry.textHeads)
      if let previous = state.keys[index], let previousValues = state.values[index] {
        keys = concatenated([previous, keys], axis: 2); values = concatenated([previousValues, values], axis: 2)
      }
      state.keys[index] = keys; state.values[index] = values
      x = x + linear(merge(attention(heads(qkv[0], geometry.textHeads), keys, values, mask: mask)), layer.selfOutput)
      let query = heads(linear(layerNorm(x, layer.crossNorm), layer.crossQuery), geometry.textHeads)
      x = x + linear(merge(attention(query, state.crossKeys[index], state.crossValues[index], mask: nil)), layer.crossOutput)
      x = x + feedForward(x, layer.feedForward)
    }
    state.length += count
    let hidden = layerNorm(x, decoderNorm)
    return matmul(hidden, embeddings.transposed()).squeezed(axis: 0).asType(.float32)
  }

  /// One teacher-forced pass over `tokens` (specs/local-transcript-alignment.md, "Whisper forced
  /// alignment"): float32 logits `[tokens, vocabulary]` and the scaled cross-attention scores
  /// `[heads, tokens, audioContext]` (before softmax) of every head in the upper half of the decoder, which is OpenAI
  /// Whisper's default alignment-head set (MIT) when a checkpoint names no tuned heads.
  func forcedPass(_ tokens: [Int], encoded: MLXArray) -> (logits: MLXArray, crossScores: MLXArray) {
    let state = decoderState(encoded: encoded)
    let count = tokens.count
    var x = embeddings[MLXArray(tokens.map(Int32.init))].expandedDimensions(axis: 0)
    x = x + textPositions[0..<count]
    var values = [Float](repeating: 0, count: count * count)
    for row in 0..<count { for column in (row + 1)..<count { values[row * count + column] = -.infinity } }
    let mask = MLXArray(values, [count, count]).asType(x.dtype)
    var weights: [MLXArray] = []
    for (index, layer) in decoderLayers.enumerated() {
      let qkv = linear(layerNorm(x, layer.selfNorm), layer.selfQKV).split(parts: 3, axis: -1)
      x = x + linear(merge(attention(heads(qkv[0], geometry.textHeads), heads(qkv[1], geometry.textHeads),
        heads(qkv[2], geometry.textHeads), mask: mask)), layer.selfOutput)
      let query = heads(linear(layerNorm(x, layer.crossNorm), layer.crossQuery), geometry.textHeads)
      if index >= decoderLayers.count / 2 {
        let scale = 1 / Float(query.dim(3)).squareRoot()
        let scores = matmul(query.asType(.float32), state.crossKeys[index].asType(.float32).transposed(0, 1, 3, 2)) * scale
        weights.append(scores.squeezed(axis: 0))
      }
      x = x + linear(merge(attention(query, state.crossKeys[index], state.crossValues[index], mask: nil)), layer.crossOutput)
      x = x + feedForward(x, layer.feedForward)
    }
    let hidden = layerNorm(x, decoderNorm)
    let logits = matmul(hidden, embeddings.transposed()).squeezed(axis: 0).asType(.float32)
    return (logits, concatenated(weights, axis: 0))
  }

  /// The most likely language code of encoded audio (multilingual checkpoints).
  func detectLanguage(encoded: MLXArray) -> String? {
    guard !vocabulary.languages.isEmpty else { return nil }
    let logits = decode([vocabulary.startOfTranscript], state: decoderState(encoded: encoded))[0]
    let codes = vocabulary.languages.sorted { $0.value < $1.value }
    let scores = logits[MLXArray(codes.map { Int32($0.value) })]
    return codes[argMax(scores).item(Int.self)].key
  }

  /// Greedy decoding of one 30 s log-mel segment.
  func transcribe(mel: MLXArray, language requested: String?, cancelled: () -> Bool = { false }) throws -> WhisperSegmentResult {
    let encoded = encode(mel)
    var language: String?
    var prompt = [vocabulary.startOfTranscript]
    if !vocabulary.languages.isEmpty {
      if let requested {
        guard vocabulary.languages[requested] != nil else {
          throw LocalAPIInputError.invalid("This Whisper checkpoint does not know the language code \(requested).")
        }
        language = requested
      } else {
        language = detectLanguage(encoded: encoded)
      }
      prompt += [vocabulary.languages[language ?? "en"] ?? vocabulary.languages.values.min()!, vocabulary.transcribe]
    } else if let requested, requested != "en" {
      throw LocalAPIInputError.invalid("This Whisper checkpoint transcribes English only.")
    } else {
      language = "en"
    }
    prompt.append(vocabulary.noTimestamps)
    let state = decoderState(encoded: encoded)
    let promptLogits = decode(prompt, state: state)
    let noSpeech = softmax(promptLogits[0], axis: -1)[vocabulary.noSpeech].item(Float.self)
    var logits = promptLogits[prompt.count - 1]
    var tokens: [Int] = []
    var logProbability = 0.0
    let limit = min(Self.maximumNewTokens, geometry.textContext - prompt.count)
    for step in 0..<limit {
      if cancelled() { throw CancellationError() }
      let masked = logits + (step == 0 ? suppressedAtBegin : alwaysSuppressed)
      let logProbabilities = masked - masked.logSumExp(axis: -1, keepDims: true)
      let next = argMax(masked).item(Int.self)
      logProbability += Double(logProbabilities[next].item(Float.self))
      if next == vocabulary.endOfText { break }
      tokens.append(next)
      if step + 1 < limit { logits = decode([next], state: state)[0] }
    }
    let average = logProbability / Double(tokens.count + 1)
    let text = vocabulary.decode(tokens).trimmingCharacters(in: .whitespacesAndNewlines)
    return WhisperSegmentResult(text: text, tokens: tokens, language: language,
      noSpeechProbability: Double(noSpeech), averageLogProbability: average)
  }

  /// Transcribes 16 kHz mono samples in consecutive 30 s segments.
  func transcribe(samples: [Float], language: String?, cancelled: () -> Bool = { false }) throws -> (text: String, language: String?) {
    var texts: [String] = []
    var detected = language
    var start = 0
    repeat {
      if cancelled() { throw CancellationError() }
      let mel = WhisperFeatures.segment(samples, start: start, mels: geometry.mels)
      let result = try transcribe(mel: mel, language: detected, cancelled: cancelled)
      if detected == nil { detected = result.language }
      if !result.isSilence, !result.text.isEmpty { texts.append(result.text) }
      start += WhisperFeatures.segmentSamples
    } while start < samples.count
    return (texts.joined(separator: " "), detected)
  }
}
