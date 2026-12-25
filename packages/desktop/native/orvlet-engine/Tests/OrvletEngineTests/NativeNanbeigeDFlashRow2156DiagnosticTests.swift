// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Temporary row-2156 diagnostic (not committed): capture-layer shift and feature-block order.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct NativeNanbeigeDFlashRow2156DiagnosticTests {
  init() { MetalLibraryAnchor.register }

  private static var enabled: Bool {
    ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_NANBEIGE_TARGET"] != nil
      && ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_NANBEIGE_DRAFT"] != nil
  }

  private static func permute(_ features: MLXArray, order: [Int], hidden: Int) -> MLXArray {
    let blocks = order.map { features[0..., ($0 * hidden) ..< (($0 + 1) * hidden)] }
    return concatenated(blocks, axis: -1)
  }

  @Test(.enabled(if: NativeNanbeigeDFlashRow2156DiagnosticTests.enabled))
  func captureAndOrder() async throws {
    let targetURL = URL(fileURLWithPath: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_NANBEIGE_TARGET"]!,
      isDirectory: true)
    let draftURL = URL(fileURLWithPath: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_NANBEIGE_DRAFT"]!,
      isDirectory: true)
    let shape = try NativeDFlashDraftPackage.targetShape(targetURL)
    let configuration = try NativeDFlashDraftConfiguration.parse(
      Data(contentsOf: draftURL.appendingPathComponent("config.json")), target: shape)
    let targetModel = try await LocalMLXModel.inspect(targetURL)
    let draftModel = try await LocalMLXModel.inspectDraftPackage(draftURL)
    let package = try await NativeDFlashDraftPackage.load(draftModel, id: "d", main: targetModel,
      core: EngineGovernor(observeSystem: false))
    let container = try await LLMModelFactory.shared.loadContainer(from: targetURL, using: NativeMLXTokenizerLoader())
    var configured = LocalInferenceRequest(
      messages: [.init(role: .user, content: "Write a short paragraph about the ocean at night.")],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: 16, temperature: 0)
    configured.thinking = false
    let request = configured
    let report = try await container.perform { context -> String in
      let (input, _) = try await NativeChatInput.prepare(context: context, request: request)
      let prompt = input.text.tokens.asArray(Int.self)
      let truth = try NativeNanbeigeDFlashRow2156RealTests.plainGreedy(context.model, prompt: prompt, count: 64)
      let h = configuration.hiddenSize
      var lines: [String] = []
      for shift in [-1, 0, 1] {
        let ids = configuration.targetLayerIDs.map { $0 + shift }
        guard ids.allSatisfy({ (0 ..< shape.layers - 1).contains($0) }) else { continue }
        for order in [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] {
          var rowHits = [Int](repeating: 0, count: 8)
          var attempts = 0
          for t in stride(from: 8, to: 44, by: 4) {
            let prefix = prompt + truth[0 ..< t]
            let contextTokens = Array(prefix.dropLast())
            let anchor = prefix.last!
            let cache = try context.model.newCache(parameters: nil)
            let target = try NativeDFlashMLXTarget(model: context.model, cache: cache, layerIDs: ids)
            let drafter = NativeDFlashDraftRuntime(weights: package.weights)
            var start = 0
            while start < contextTokens.count {
              let end = Swift.min(contextTokens.count, start + 16)
              let chunk = Array(contextTokens[start ..< end])
              let (_, features) = try target.forward(chunk)
              try drafter.commit(Self.permute(features!, order: order, hidden: h), tokens: chunk)
              start = end
            }
            let hidden = drafter.blockHidden(anchor: anchor, target: target)
            let logits = target.head(hidden)[0].asType(.float32)
            let rows = argMax(logits, axis: -1).asArray(Int.self)
            for row in 0 ..< 8 where t + row < truth.count {
              if rows[row] == truth[t + row] { rowHits[row] += 1 }
            }
            attempts += 1
          }
          lines.append("shift=\(shift) order=\(order) rows0-7=\(rowHits) attempts=\(attempts)")
        }
      }
      return lines.joined(separator: "\n")
    }
    print("ROW2156 CAPTURE DIAGNOSTIC\n" + report)
  }
}
