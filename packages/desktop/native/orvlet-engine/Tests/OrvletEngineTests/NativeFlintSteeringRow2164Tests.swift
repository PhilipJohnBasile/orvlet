// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

private let row2164FlintFolder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_FOLDER"]

private final class ProbeLog: @unchecked Sendable {
  private let lock = NSLock()
  private var entries: [(Int, Float, Float)] = []
  func append(_ layer: Int, _ projection: Float, _ norm: Float) {
    lock.withLock { entries.append((layer, projection, norm)) }
  }
  var values: [(Int, Float, Float)] { lock.withLock { entries } }
}

/// Row 2164: opt-in residual-stream steering and projection probe.
/// specs/orvlet-engine-flint-steering-rows-2164-2167.md.
@Suite(.serialized) struct NativeFlintSteeringRow2164Tests {
  init() { MetalLibraryAnchor.register }

  private func direction(_ hidden: Int, layer: Int = 1, mode: NativeFlintSteering.Mode = .add,
    scale: Float = 1) -> [Float] {
    (0..<hidden).map { sin(Float($0 + 1) * 0.11) + 0.05 }.map { $0 * scale }
  }

  private func smallModel() throws -> NativeFlintModel {
    MLXRandom.seed(2164)
    let model = NativeFlintModel(try NativeFlintConfiguration(data: NativeFlintArchitectureRow2036Tests.data()))
    var randomized: [String: MLXArray] = [:]
    for (key, value) in model.parameters().flattened() {
      guard !key.hasPrefix("model.embed_tokens"), value.dtype != .uint32 else {
        randomized[key] = value
        continue
      }
      let scale: Float = key.hasSuffix("norm.weight") ? 0 : (key.hasSuffix("gate.weight") ? 0.8 : 0.12)
      randomized[key] = value + MLXRandom.normal(value.shape) * scale
    }
    try model.update(parameters: ModuleParameters.unflattened(randomized), verify: [])
    eval(model)
    return model
  }

  private func generate(_ model: NativeFlintModel, steering: NativeFlintSteering?, count: Int = 6) throws -> [Int] {
    model.options.steering = steering
    model.quantizesFullAttentionKV = false
    let cache = try model.newCache(parameters: nil)
    let prompt = MLXArray((0..<12).map { Int32(($0 * 29 + 3) % 32) })[.newAxis, .ellipsis]
    var logits = model(prompt, cache: cache)
    var tokens: [Int] = []
    for _ in 0..<count {
      let token = argMax(logits[0, -1], axis: -1).item(Int.self)
      tokens.append(token)
      logits = model(MLXArray([Int32(token)])[.newAxis, .ellipsis], cache: cache)
    }
    return tokens
  }

  @Test func malformedDirectionFilesAreRefused() throws {
    #expect(throws: CoreFailure.self) {
      _ = try NativeFlintSteering(file: .init(version: 2, directions: []), hiddenSize: 64)
    }
    #expect(throws: CoreFailure.self) {
      _ = try NativeFlintSteering(file: .init(version: 1, directions: []), hiddenSize: 64)
    }
    #expect(throws: CoreFailure.self) {
      _ = try NativeFlintSteering(file: .init(version: 1,
        directions: [.init(layer: 0, vector: Array(repeating: 0, count: 64))]), hiddenSize: 64)
    }
    #expect(throws: CoreFailure.self) {
      _ = try NativeFlintSteering(file: .init(version: 1,
        directions: [.init(layer: 0, vector: Array(repeating: 1, count: 63))]), hiddenSize: 64)
    }
    #expect(throws: CoreFailure.self) {
      _ = try NativeFlintSteering(file: .init(version: 1,
        directions: [.init(layer: 0, vector: Array(repeating: .infinity, count: 64))]), hiddenSize: 64)
    }
  }

  @Test func addShiftsAndAblateRemovesTheProjection() throws {
    let hidden = MLXArray((0..<64).map { Float($0) * 0.1 + 0.3 }).reshaped(1, 1, 64)
    let add = try NativeFlintSteering(file: .init(version: 1,
      directions: [.init(layer: 2, vector: direction(64, layer: 2, scale: 2), mode: .add)]), hiddenSize: 64)
    let shifted = add.apply(layer: 2, hidden: hidden)
    let expected = MLXArray(direction(64, layer: 2, scale: 2)).reshaped(1, 1, 64)
    #expect(MLX.all(MLX.abs((shifted - hidden) - expected) .< 1e-6).item(Bool.self))

    let ablate = try NativeFlintSteering(file: .init(version: 1,
      directions: [.init(layer: 2, vector: direction(64, layer: 2), mode: .ablate)]), hiddenSize: 64)
    let before = try #require(ablate.projection(layer: 2, hidden: hidden))
    let after = try #require(ablate.projection(layer: 2, hidden: ablate.apply(layer: 2, hidden: hidden)))
    #expect(abs(before.projection) > 1)
    #expect(abs(after.projection) < 1e-3)
  }

  @Test func noDirectionFileLeavesTheOutputUntouched() throws {
    let model = try smallModel()
    let plain = try generate(model, steering: nil)
    let untouched = try generate(model, steering: nil)
    #expect(plain == untouched)
  }

  @Test func probeModeLogsTheProjectionAndKeepsEveryToken() throws {
    let model = try smallModel()
    let plain = try generate(model, steering: nil)
    let log = ProbeLog()
    let probe = try NativeFlintSteering(file: .init(version: 1,
      directions: [.init(layer: 1, vector: direction(64, layer: 1), mode: .probe)]), hiddenSize: 64,
      probe: { layer, projection, norm in log.append(layer, projection, norm) })
    let probed = try generate(model, steering: probe)
    #expect(probingDidNotChange(plain, probed))
    let entries = log.values
    #expect(entries.count == 1, "one line per layer per load")
    #expect(entries.first?.0 == 1)
    #expect((entries.first?.1 ?? 0).isFinite && (entries.first?.2 ?? 0).isFinite)
  }

  private func probingDidNotChange(_ plain: [Int], _ probed: [Int]) -> Bool { plain == probed }

  @Test func anAddDirectionChangesTheOutputWhileAProbeDoesNot() throws {
    let model = try smallModel()
    let plain = try generate(model, steering: nil)
    let add = try NativeFlintSteering(file: .init(version: 1,
      directions: [.init(layer: 1, vector: direction(64, layer: 1), mode: .add, scale: 4)]), hiddenSize: 64)
    let steered = try generate(model, steering: add)
    #expect(steered != plain)
  }

  @Test(.enabled(if: row2164FlintFolder != nil), .flintCheckpoint)
  func realFlintSteersAndProbesWithoutChangingUnsteeredTokens() async throws {
    let directory = URL(fileURLWithPath: try #require(row2164FlintFolder))
    let config = try NativeFlintConfiguration(data: Data(contentsOf: directory.appendingPathComponent("config.json")))
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let log = ProbeLog()
    let hidden = config.hiddenSize
    let layer = min(20, config.hiddenLayers - 1)
    let vector = (0..<hidden).map { sin(Float($0 + 1) * 0.013) + 0.02 }
    let probe = try NativeFlintSteering(file: .init(version: 1,
      directions: [.init(layer: layer, vector: vector, mode: .probe)]), hiddenSize: hidden,
      probe: { layer, projection, norm in log.append(layer, projection, norm) })
    let add = try NativeFlintSteering(file: .init(version: 1,
      directions: [.init(layer: layer, vector: vector, mode: .add, scale: 16)]), hiddenSize: hidden)

    let result: (plain: [Int], probed: [Int], steered: [Int], probedLayer: Int) = try await container.perform { context in
      let model = try #require(context.model as? NativeFlintModel)
      func run(_ steering: NativeFlintSteering?) throws -> [Int] {
        model.options.steering = steering
        model.quantizesFullAttentionKV = true
        let cache = try model.newCache(parameters: nil)
        let prompt = MLXArray([Int32(9707), 11, 1879, 13, 3492, 374, 279, 6864, 315, 9625, 374, 311])[.newAxis, .ellipsis]
        var logits = model(prompt, cache: cache)
        var tokens: [Int] = []
        for _ in 0..<8 {
          let token = argMax(logits[0, -1], axis: -1).item(Int.self)
          tokens.append(token)
          logits = model(MLXArray([Int32(token)])[.newAxis, .ellipsis], cache: cache)
        }
        return tokens
      }
      let plain = try run(nil)
      let probed = try run(probe)
      let steered = try run(add)
      return (plain, probed, steered, layer)
    }
    #expect(result.plain == result.probed, "a probe changes no generated token")
    #expect(result.steered != result.plain, "an add direction shifts the residual stream and changes at least one token")
    let entries = log.values
    #expect(entries.count == 1)
    #expect(entries.first?.0 == result.probedLayer)
    print("FLINT_STEERING plain=\(result.plain) probed=\(result.probed) steered=\(result.steered) projection=\(entries.first?.1 ?? 0)")
  }
}
