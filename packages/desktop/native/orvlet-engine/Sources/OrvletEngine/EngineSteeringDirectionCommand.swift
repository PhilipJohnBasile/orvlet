// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon

/// `orvlet-engine steering-direction --model <flint-folder> --pairs <contrast.jsonl>
///   --output <direction.json> --layer <N> [--mode add|ablate|probe] [--scale <float>]`
///
/// Row 2167 (specs/orvlet-engine-flint-steering-rows-2164-2167.md): turns positive/negative chat
/// pairs into the single-slot direction file the Flint load setting `steeringFile` consumes. The
/// command prints one JSON receipt and downloads nothing.
enum EngineSteeringDirectionCommand {
  struct Options: Equatable {
    var model: String
    var pairs: String
    var output: String
    var layer: Int
    var mode: NativeFlintSteering.Mode = .add
    var scale: Float = 1
  }

  static func parse(_ arguments: [String]) throws -> Options {
    var values: [String: String] = [:]
    var index = 0
    while index < arguments.count {
      let flag = arguments[index]
      guard ["--model", "--pairs", "--output", "--layer", "--mode", "--scale"].contains(flag),
        index + 1 < arguments.count else {
        throw CoreFailure(code: "invalid_input",
          message: "Usage: orvlet-engine steering-direction --model <folder> --pairs <contrast.jsonl> --output <direction.json> --layer <N> [--mode add|ablate|probe] [--scale <float>]")
      }
      values[flag] = arguments[index + 1]
      index += 2
    }
    guard let model = values["--model"], let pairs = values["--pairs"], let output = values["--output"],
      let layer = values["--layer"].flatMap(Int.init), layer >= 0 else {
      throw CoreFailure(code: "invalid_input", message: "steering-direction needs --model, --pairs, --output and a non-negative --layer.")
    }
    guard model.hasPrefix("/"), pairs.hasPrefix("/"), output.hasPrefix("/") else {
      throw CoreFailure(code: "invalid_input", message: "--model, --pairs and --output must be absolute paths.")
    }
    let mode = try values["--mode"].map { raw -> NativeFlintSteering.Mode in
      guard let mode = NativeFlintSteering.Mode(rawValue: raw) else {
        throw CoreFailure(code: "invalid_input", message: "--mode must be add, ablate or probe.")
      }
      return mode
    } ?? .add
    var scale: Float = 1
    if let text = values["--scale"] {
      guard let parsed = Float(text), parsed.isFinite, parsed > 0, parsed <= 1_000 else {
        throw CoreFailure(code: "invalid_input", message: "--scale must be a finite positive number up to 1000.")
      }
      scale = parsed
    }
    return Options(model: model, pairs: pairs, output: output, layer: layer, mode: mode, scale: scale)
  }

  static func tokens(_ text: String, tokenizer: any Tokenizer) -> [Int] {
    if let chat = try? tokenizer.applyChatTemplate(messages: [["role": "user", "content": text]]), !chat.isEmpty {
      return chat
    }
    return tokenizer.encode(text: text)
  }

  static func run(_ arguments: [String], write: @escaping @Sendable (String) -> Void) async -> Int32 {
    let started = Date()
    do {
      let options = try parse(arguments)
      let pairs = try NativeFlintSteeringBuilder.readPairs(at: URL(fileURLWithPath: options.pairs))
      guard !pairs.isEmpty else { throw CoreFailure(code: "invalid_input", message: "The contrast file contains no pairs.") }
      await NativeQwenArchitectureRegistration.register()
      let directory = URL(fileURLWithPath: options.model, isDirectory: true)
      guard FileManager.default.fileExists(atPath: directory.appendingPathComponent("config.json").path) else {
        throw CoreFailure(code: "model_not_found", message: "\(options.model) has no config.json.")
      }
      let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
      let built = try await container.perform { context -> (NativeFlintSteeringBuilder.Receipt, Int) in
        guard let model = context.model as? NativeFlintModel else {
          throw CoreFailure(code: "invalid_input", message: "steering-direction supports Flint checkpoints only.")
        }
        let encoded = pairs.map { pair -> NativeFlintSteeringBuilder.Pair in
          if let prompt = pair.prompt {
            return NativeFlintSteeringBuilder.Pair(
              prompt: tokens(prompt, tokenizer: context.tokenizer),
              positive: context.tokenizer.encode(text: pair.positive, addSpecialTokens: false),
              negative: context.tokenizer.encode(text: pair.negative, addSpecialTokens: false))
          }
          return NativeFlintSteeringBuilder.Pair(
            positive: tokens(pair.positive, tokenizer: context.tokenizer),
            negative: tokens(pair.negative, tokenizer: context.tokenizer))
        }
        let (file, receipt) = try NativeFlintSteeringBuilder.build(model: model, pairs: encoded,
          layer: options.layer, mode: options.mode, scale: options.scale, output: options.output)
        try NativeFlintSteering.write(file, to: URL(fileURLWithPath: options.output))
        return (receipt, model.configuration.hiddenLayers)
      }
      let receipt: [String: Any] = [
        "object": "orvlet.steering-direction", "model": options.model, "pairs": options.pairs,
        "output": options.output, "layer": built.0.layer, "layers": built.1,
        "mode": built.0.mode.rawValue, "scale": Double(built.0.scale), "pairCount": built.0.pairs,
        "milliseconds": Int((Date().timeIntervalSince(started) * 1000).rounded()),
      ]
      let data = try JSONSerialization.data(withJSONObject: receipt, options: [.sortedKeys, .withoutEscapingSlashes])
      write(String(decoding: data, as: UTF8.self))
      return 0
    } catch {
      try? FileHandle.standardError.write(contentsOf: Data(
        "[orvlet-engine] steering-direction: \(LocalModelServer.message(for: error))\n".utf8))
      return 1
    }
  }
}
