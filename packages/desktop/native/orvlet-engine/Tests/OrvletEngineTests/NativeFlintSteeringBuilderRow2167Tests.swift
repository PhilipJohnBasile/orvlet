// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2167: a local command builds a single-slot direction file from contrast chats, and its use
/// shortens reasoning on a held-out coding set. specs/orvlet-engine-flint-steering-rows-2164-2167.md.
@Suite(.serialized) struct NativeFlintSteeringBuilderRow2167Tests {
  init() { MetalLibraryAnchor.register }

  @Test func theDirectionIsTheNormalisedMeanDifference() throws {
    let direction = try NativeFlintSteeringBuilder.direction(
      positive: [[3, 0, 0], [1, 0, 0]], negative: [[0, 0, 0], [0, 0, 0]], hiddenSize: 3)
    #expect(abs(direction[0] - 1) < 1e-6 && abs(direction[1]) < 1e-6 && abs(direction[2]) < 1e-6)
    #expect(throws: CoreFailure.self) {
      _ = try NativeFlintSteeringBuilder.direction(positive: [[1, 0]], negative: [[1, 0]], hiddenSize: 2)
    }
    #expect(throws: CoreFailure.self) {
      _ = try NativeFlintSteeringBuilder.direction(positive: [[1]], negative: [[0]], hiddenSize: 2)
    }
    #expect(throws: CoreFailure.self) {
      _ = try NativeFlintSteeringBuilder.direction(positive: [], negative: [], hiddenSize: 2)
    }
  }

  @Test func contrastLinesAreReadAndMalformedLinesRefused() throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("row2167-\(UUID().uuidString).jsonl")
    try """
    {"positive":"answer directly","negative":"think step by step"}

    {"positive":"be brief","negative":"reason at length"}
    """.write(to: url, atomically: true, encoding: .utf8)
    defer { try? FileManager.default.removeItem(at: url) }
    let pairs = try NativeFlintSteeringBuilder.readPairs(at: url)
    #expect(pairs.count == 2)
    #expect(pairs[0].positive == "answer directly")
    #expect(pairs[0].prompt == nil)
    try """
    {"prompt":"What is 2 plus 2?","positive":"Answer: 4.","negative":"Let's think step by step. 2 plus 2 is 4."}
    """.write(to: url, atomically: true, encoding: .utf8)
    let withPrompt = try NativeFlintSteeringBuilder.readPairs(at: url)
    #expect(withPrompt.first?.prompt == "What is 2 plus 2?")
    try """
    {"positive":"only one side"}
    """.write(to: url, atomically: true, encoding: .utf8)
    #expect(throws: CoreFailure.self) { _ = try NativeFlintSteeringBuilder.readPairs(at: url) }
  }

  @Test func theCommandParsesItsFlagsAndRefusesBadValues() throws {
    let options = try EngineSteeringDirectionCommand.parse([
      "--model", "/tmp/model", "--pairs", "/tmp/pairs.jsonl", "--output", "/tmp/direction.json",
      "--layer", "20", "--mode", "ablate", "--scale", "2.5",
    ])
    #expect(options.layer == 20 && options.mode == .ablate && options.scale == 2.5)
    #expect(throws: CoreFailure.self) {
      _ = try EngineSteeringDirectionCommand.parse(["--model", "/tmp/model", "--pairs", "/tmp/pairs.jsonl",
        "--output", "/tmp/direction.json", "--layer", "-1"])
    }
    #expect(throws: CoreFailure.self) {
      _ = try EngineSteeringDirectionCommand.parse(["--model", "relative", "--pairs", "/tmp/pairs.jsonl",
        "--output", "/tmp/direction.json", "--layer", "1"])
    }
    #expect(throws: CoreFailure.self) {
      _ = try EngineSteeringDirectionCommand.parse(["--model", "/tmp/model", "--pairs", "/tmp/pairs.jsonl",
        "--output", "/tmp/direction.json", "--layer", "1", "--mode", "multiply"])
    }
  }

  @Test func aBuiltDirectionRoundTripsThroughTheSteeringFile() throws {
    let hidden = 64
    let positive = [[Float]](repeating: (0..<hidden).map { Float($0) / 64 }, count: 2)
    let negative = [[Float]](repeating: (0..<hidden).map { Float($0 + 1) / 64 }, count: 2)
    let vector = try NativeFlintSteeringBuilder.direction(positive: positive, negative: negative, hiddenSize: hidden)
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("row2167-dir-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: url) }
    try NativeFlintSteering.write(.init(version: 1, directions: [.init(layer: 3, vector: vector, mode: .add, scale: 2)]), to: url)
    let steering = try NativeFlintSteering(fileURL: url, hiddenSize: hidden)
    #expect(steering.layers == [3])
  }
}

private let row2167FlintFolder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"]

extension NativeFlintSteeringBuilderRow2167Tests {
  @Test(.enabled(if: row2167FlintFolder != nil), .flintCheckpoint)
  func realContrastBuildShortensReasoningOnAHeldOutCodingSet() async throws {
    let directory = URL(fileURLWithPath: try #require(row2167FlintFolder))
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let pairs = [
      ("What is 17 multiplied by 23?", "Answer: 391.", "Let's think step by step. 17 times 20 is 340, 17 times 3 is 51, and 340 plus 51 is 391. So the answer is 391."),
      ("Which planet is third from the Sun?", "Answer: Earth.", "Let's think step by step. Mercury is first, Venus is second, and Earth is third. So the answer is Earth."),
      ("What is the capital of France?", "Answer: Paris.", "Let's think step by step. France is a country in Europe. Its capital city is Paris. So the answer is Paris."),
      ("How many sides does a hexagon have?", "Answer: 6.", "Let's think step by step. A hexagon is a polygon. The prefix hexa means six. So it has six sides."),
      ("What is 9 plus 14?", "Answer: 23.", "Let's think step by step. 9 plus 10 is 19, and 19 plus 4 is 23. So the answer is 23."),
      ("What color is the sky on a clear day?", "Answer: Blue.", "Let's think step by step. Sunlight scatters in the atmosphere. Shorter blue wavelengths scatter most. So the sky looks blue."),
    ]
    let coding = [
      "Implement binary search in Swift and state its time complexity.",
      "Write a Python function that adds two numbers, then explain it.",
      "Write a JavaScript function that returns the sum of an array.",
      "Write a Python function that checks whether a string is a palindrome.",
      "Write a C function that returns the larger of two integers.",
    ]
    let output = FileManager.default.temporaryDirectory.appendingPathComponent("row2167-direction-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: output) }
    let result: (plain: [Int], steered: [Int], receipt: NativeFlintSteeringBuilder.Receipt) = try await container.perform { context in
      let model = try #require(context.model as? NativeFlintModel)
      let tokenizer = context.tokenizer
      func chat(_ text: String) -> [Int] {
        (try? tokenizer.applyChatTemplate(messages: [["role": "user", "content": text]])) ?? tokenizer.encode(text: text)
      }
      let encoded = pairs.map { pair in
        NativeFlintSteeringBuilder.Pair(prompt: chat(pair.0),
          positive: tokenizer.encode(text: pair.1, addSpecialTokens: false),
          negative: tokenizer.encode(text: pair.2, addSpecialTokens: false))
      }
      let (file, receipt) = try NativeFlintSteeringBuilder.build(model: model, pairs: encoded, layer: 5,
        mode: .add, scale: 0.1, output: output.path)
      try NativeFlintSteering.write(file, to: output)
      let steering = try NativeFlintSteering(fileURL: output, hiddenSize: model.configuration.hiddenSize)
      func reasoningLength(_ prompt: String, _ steering: NativeFlintSteering?) throws -> Int {
        model.options.steering = steering
        let cache = try model.newCache(parameters: nil)
        var logits = model(MLXArray(chat(prompt).map(Int32.init)).reshaped(1, -1), cache: cache)
        var out: [Int] = []
        let close = tokenizer.encode(text: "</think>", addSpecialTokens: false)
        for _ in 0..<400 {
          let token = argMax(logits[0, -1], axis: -1).item(Int.self)
          if token == 150001 { break }
          out.append(token)
          if out.count >= close.count, Array(out.suffix(close.count)) == close { return out.count - close.count }
          logits = model(MLXArray([Int32(token)]).reshaped(1, 1), cache: cache)
        }
        return out.count
      }
      let plain = try coding.map { try reasoningLength($0, nil) }
      let steered = try coding.map { try reasoningLength($0, steering) }
      return (plain, steered, receipt)
    }
    let plainMean = Double(result.plain.reduce(0, +)) / Double(result.plain.count)
    let steeredMean = Double(result.steered.reduce(0, +)) / Double(result.steered.count)
    print("ROW2167 plain=\(result.plain) steered=\(result.steered) mean \(plainMean) -> \(steeredMean) pairs=\(result.receipt.pairs) layer=\(result.receipt.layer)")
    #expect(steeredMean < plainMean, "steering must shorten the mean reasoning length on the held-out set")
  }
}
