// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

/// Builds a single-slot steering direction from contrast chats (row 2167,
/// specs/orvlet-engine-flint-steering-rows-2164-2167.md).
///
/// Each pair's positive and negative prompt is run through the target; the direction is the mean
/// last-token residual at `layer` over the positive prompts minus the negative mean, normalised to
/// length one. The written file is the version-1 format `NativeFlintSteering` reads.
enum NativeFlintSteeringBuilder {
  struct Pair: Sendable, Equatable {
    /// The shared chat prompt. Empty means each side is a whole chat and the last token is read.
    let prompt: [Int]
    let positive: [Int]
    let negative: [Int]

    init(prompt: [Int] = [], positive: [Int], negative: [Int]) {
      self.prompt = prompt
      self.positive = positive
      self.negative = negative
    }
  }

  struct Receipt: Codable, Equatable, Sendable {
    let pairs: Int
    let layer: Int
    let mode: NativeFlintSteering.Mode
    let scale: Float
    let directionNorm: Float
    let output: String
  }

  /// Mean(positive) − mean(negative) over last-token residuals. Refuses mismatched widths, no pairs
  /// and a zero difference.
  static func direction(positive: [[Float]], negative: [[Float]], hiddenSize: Int) throws -> [Float] {
    guard positive.count == negative.count, !positive.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "A steering direction needs at least one positive/negative pair.")
    }
    func mean(_ rows: [[Float]]) throws -> [Float] {
      guard rows.allSatisfy({ $0.count == hiddenSize }) else {
        throw CoreFailure(code: "invalid_input", message: "Every captured residual must be \(hiddenSize) wide.")
      }
      var sum = [Float](repeating: 0, count: hiddenSize)
      for row in rows { for index in 0..<hiddenSize { sum[index] += row[index] } }
      let count = Float(rows.count)
      return sum.map { $0 / count }
    }
    let positiveMean = try mean(positive), negativeMean = try mean(negative)
    var difference = zip(positiveMean, negativeMean).map(-)
    let norm = sqrt(difference.reduce(0) { $0 + $1 * $1 })
    guard norm > 1e-6 else {
      throw CoreFailure(code: "invalid_input", message: "The positive and negative residuals are identical; there is no direction.")
    }
    for index in difference.indices { difference[index] /= norm }
    return difference
  }

  /// The residual at `layer` for `prompt + completion`: the mean over the completion positions when
  /// a prompt is present, otherwise the last token of the whole chat.
  static func residual(model: NativeFlintModel, prompt: [Int], completion: [Int], layer: Int) throws -> [Float] {
    guard layer >= 0, layer < model.configuration.hiddenLayers else {
      throw CoreFailure(code: "invalid_input",
        message: "Steering layer \(layer) is outside 0..<\(model.configuration.hiddenLayers).")
    }
    guard !completion.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "A contrast completion cannot be empty.")
    }
    let tokens = prompt + completion
    let cache = try model.newCache(parameters: nil)
    var captured: MLXArray?
    model.layerObserver = { index, hidden in if index == layer { captured = hidden } }
    defer { model.layerObserver = nil }
    _ = model(MLXArray(tokens.map(Int32.init)).reshaped(1, tokens.count), cache: cache)
    guard let captured else {
      throw CoreFailure(code: "provider_failure", message: "The model produced no residual at layer \(layer).")
    }
    let row: MLXArray
    if prompt.isEmpty {
      row = captured[0, -1].asType(.float32)
    } else {
      row = MLX.mean(captured[0, prompt.count...].asType(.float32), axis: 0)
    }
    eval(row)
    return row.asArray(Float.self)
  }

  /// Captures both sides of every pair, computes the direction and returns the file and receipt.
  static func build(model: NativeFlintModel, pairs: [Pair], layer: Int,
    mode: NativeFlintSteering.Mode = .add, scale: Float = 1, output: String) throws -> (NativeFlintSteering.File, Receipt) {
    guard !pairs.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "The contrast file contains no pairs.")
    }
    let hidden = model.configuration.hiddenSize
    var positive: [[Float]] = [], negative: [[Float]] = []
    for pair in pairs {
      positive.append(try residual(model: model, prompt: pair.prompt, completion: pair.positive, layer: layer))
      negative.append(try residual(model: model, prompt: pair.prompt, completion: pair.negative, layer: layer))
    }
    let direction = try direction(positive: positive, negative: negative, hiddenSize: hidden)
    let file = NativeFlintSteering.File(version: NativeFlintSteering.currentVersion,
      directions: [.init(layer: layer, vector: direction, mode: mode, scale: scale)])
    return (file, Receipt(pairs: pairs.count, layer: layer, mode: mode, scale: scale,
      directionNorm: 1, output: output))
  }

  /// Reads `{"prompt": "...", "positive": "...", "negative": "..."}` lines; without a prompt, the
  /// positive and negative strings are whole chats. Blank lines are ignored.
  static func readPairs(at url: URL) throws -> [(prompt: String?, positive: String, negative: String)] {
    let data = try Data(contentsOf: url)
    guard data.count <= 64 * 1024 * 1024 else {
      throw CoreFailure(code: "invalid_input", message: "The contrast file is larger than 64 MiB.")
    }
    var pairs: [(String?, String, String)] = []
    for line in String(decoding: data, as: UTF8.self).split(separator: "\n") {
      let trimmed = line.trimmingCharacters(in: .whitespaces)
      if trimmed.isEmpty { continue }
      guard let object = try JSONSerialization.jsonObject(with: Data(trimmed.utf8)) as? [String: Any],
        let positive = object["positive"] as? String, let negative = object["negative"] as? String,
        !positive.isEmpty, !negative.isEmpty else {
        throw CoreFailure(code: "invalid_input", message: "Every contrast line needs non-empty positive and negative strings.")
      }
      pairs.append((object["prompt"] as? String, positive, negative))
    }
    return pairs
  }
}
