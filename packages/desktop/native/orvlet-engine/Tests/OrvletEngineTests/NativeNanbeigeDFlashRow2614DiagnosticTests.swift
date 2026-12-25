// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2614 diagnostic (opt-in; the row 2156 env plus `ORVLET_ENGINE_TEST_NANBEIGE_DIAG=1`):
/// teacher-forced draft accuracy per block position against plain greedy decoding, split into the
/// draft's own top-1 and the selector's chosen path, so a wiring mismatch (hidden state, tap, mask)
/// is told apart from a weak selector or a hard prompt.
@Suite(.serialized)
struct NativeNanbeigeDFlashRow2614DiagnosticTests {
  init() { MetalLibraryAnchor.register }

  private static var enabled: Bool {
    let env = ProcessInfo.processInfo.environment
    return env["ORVLET_ENGINE_TEST_NANBEIGE_TARGET"] != nil && env["ORVLET_ENGINE_TEST_NANBEIGE_DRAFT"] != nil
      && env["ORVLET_ENGINE_TEST_NANBEIGE_DIAG"] == "1"
  }

  private static let prompts: [(name: String, text: String, thinking: Bool)] = [
    ("chat", "Write one short paragraph of about 60 words about the ocean at night.", false),
    ("math", "Explain step by step why the sum of two odd integers is always even.", false),
    ("code", "Write a Python function that returns the n-th Fibonacci number using memoization, with a docstring.", false),
  ]

  /// Per-component cost of one speculative round on the real weights: the target's 1-row forward,
  /// its k-row verify forward (with and without feature capture), the draft's propose and commit.
  @Test(.enabled(if: NativeNanbeigeDFlashRow2614DiagnosticTests.enabled))
  func roundCostBreakdown() async throws {
    let env = ProcessInfo.processInfo.environment
    let targetURL = URL(fileURLWithPath: env["ORVLET_ENGINE_TEST_NANBEIGE_TARGET"]!, isDirectory: true)
    let draftURL = URL(fileURLWithPath: env["ORVLET_ENGINE_TEST_NANBEIGE_DRAFT"]!, isDirectory: true)
    let configuration = try NativeDFlashDraftConfiguration.parse(
      Data(contentsOf: draftURL.appendingPathComponent("config.json")),
      target: try NativeDFlashDraftPackage.targetShape(targetURL))
    let target = try await LocalMLXModel.inspect(targetURL)
    let draft = try await LocalMLXModel.inspectDraftPackage(draftURL)
    let package = try await NativeDFlashDraftPackage.load(draft, id: "diag", main: target,
      core: EngineGovernor(observeSystem: false))
    let container = try await LLMModelFactory.shared.loadContainer(from: targetURL, using: NativeMLXTokenizerLoader())
    let report = try await container.perform { context -> String in
      let prompt = Array(repeating: [3, 1500, 22, 91, 5000, 17, 830, 42], count: 8).flatMap { $0 }
      let pair = try NativeDFlashMLXTarget(model: context.model, cache: try context.model.newCache(parameters: nil),
        layerIDs: configuration.targetLayerIDs)
      let drafter = NativeDFlashDraftRuntime(weights: package.weights)
      let (_, features) = try pair.forward(prompt)
      try drafter.commit(features!, tokens: prompt)
      func time(_ label: String, repeats: Int = 12, _ body: () throws -> Void) rethrows -> String {
        try body()
        var samples: [Double] = []
        for _ in 0 ..< repeats {
          let start = Date.timeIntervalSinceReferenceDate
          try body()
          samples.append((Date.timeIntervalSinceReferenceDate - start) * 1000)
        }
        samples.sort()
        return String(format: "  %@: median %.1f ms (min %.1f)", label, samples[samples.count / 2], samples[0])
      }
      var lines: [String] = []
      for rows in 1 ... 8 {
        let tokens = Array(repeating: 1500, count: rows)
        lines.append(try time("target forward \(rows) row(s) + capture + rollback") {
          _ = try pair.forward(tokens)
          try pair.rollback(keeping: 0)
        })
      }
      // The same without the capture norms' extra outputs: the plain model call and a sync.
      let plainCache = try context.model.newCache(parameters: nil)
      _ = context.model(MLXArray(prompt.map(Int32.init), [1, prompt.count]), cache: plainCache)
      eval(plainCache.flatMap { $0.state })
      for rows in [1, 8] {
        lines.append(try time("plain model call \(rows) row(s) (no capture) + trim") {
          let logits = context.model(MLXArray([Int32](repeating: 1500, count: rows), [1, rows]), cache: plainCache)
          eval(logits)
          for layer in plainCache { _ = layer.trim(rows) }
        })
      }
      lines.append(try time("draft propose") { _ = try drafter.propose(anchor: 1500, target: pair) })
      lines.append(try time("draft blockHidden only") { eval(drafter.blockHidden(anchor: 1500, target: pair)) })
      let rows3 = (0 ..< 3 * 7168).map { Float($0 % 7) * 0.01 }
      let sample = MLXArray(rows3, [1, 3 * 7168]).asType(.bfloat16)
      lines.append(try time("draft commit 3 rows (+ context grows)") {
        try drafter.commit(concatenated([sample, sample, sample], axis: 0))
      })
      lines.append(try time("target head 7 rows") { eval(pair.head(MLXArray.zeros([7, 7168], dtype: .bfloat16))) })
      return lines.joined(separator: "\n")
    }
    print("ROW2614 COST\n\(report)")
  }

  /// Real-prompt end-to-end speed by proposal count: the iterator's tokens/s against plain greedy on
  /// the same prompt, with token identity checked. Run through `lane.sh run` for a quiet machine.
  @Test(.enabled(if: NativeNanbeigeDFlashRow2614DiagnosticTests.enabled))
  func proposalCountSweep() async throws {
    let env = ProcessInfo.processInfo.environment
    let targetURL = URL(fileURLWithPath: env["ORVLET_ENGINE_TEST_NANBEIGE_TARGET"]!, isDirectory: true)
    let draftURL = URL(fileURLWithPath: env["ORVLET_ENGINE_TEST_NANBEIGE_DRAFT"]!, isDirectory: true)
    let configuration = try NativeDFlashDraftConfiguration.parse(
      Data(contentsOf: draftURL.appendingPathComponent("config.json")),
      target: try NativeDFlashDraftPackage.targetShape(targetURL))
    let target = try await LocalMLXModel.inspect(targetURL)
    let draft = try await LocalMLXModel.inspectDraftPackage(draftURL)
    let package = try await NativeDFlashDraftPackage.load(draft, id: "diag", main: target,
      core: EngineGovernor(observeSystem: false))
    let container = try await LLMModelFactory.shared.loadContainer(from: targetURL, using: NativeMLXTokenizerLoader())
    let count = Int(env["ORVLET_ENGINE_TEST_NANBEIGE_DIAG_STEPS"] ?? "") ?? 64
    let depths = (env["ORVLET_ENGINE_TEST_NANBEIGE_DEPTHS"] ?? "1,2,3,4,5,7").split(separator: ",").compactMap { Int($0) }
    for prompt in Self.prompts {
      let request: LocalInferenceRequest = {
        var request = LocalInferenceRequest(messages: [LocalChatMessage(role: .user, content: prompt.text)], tools: [],
          toolChoice: .none, parallelTools: false, maxTokens: count, temperature: 0)
        request.thinking = prompt.thinking
        return request
      }()
      let report = try await container.perform { context -> String in
        let (input, _) = try await NativeChatInput.prepare(context: context, request: request)
        let promptTokens = input.text.tokens.asArray(Int.self)
        func median(_ values: [Double]) -> Double { values.sorted()[values.count / 2] }
        // Decode-only time: the clock starts after prefill (first token drawn) in both modes.
        var plainRates: [Double] = [], plain: [Int] = []
        for _ in 0 ..< 3 {
          let cache = try context.model.newCache(parameters: nil)
          var logits = context.model(MLXArray(promptTokens.map(Int32.init), [1, promptTokens.count]), cache: cache)
          var token = argMax(logits[0, -1], axis: -1).item(Int.self)
          plain = [token]
          let start = Date.timeIntervalSinceReferenceDate
          while plain.count < count {
            logits = context.model(MLXArray([Int32(token)], [1, 1]), cache: cache)
            token = argMax(logits[0, -1], axis: -1).item(Int.self)
            plain.append(token)
          }
          plainRates.append(Double(count - 1) / (Date.timeIntervalSinceReferenceDate - start))
        }
        var lines = [String(format: "prompt=%@ promptTokens=%d tokens=%d plain=%.1f tok/s (sync loop)", prompt.name,
          promptTokens.count, count, median(plainRates))]
        // Depth 0 stands for the adaptive depth policy (the production setting for a dense Llama target).
        for depth in depths + [0] {
          var rates: [Double] = [], accepted = 0, proposed = 0, rounds = 0, identical = true
          for _ in 0 ..< 3 {
            let pair = try NativeDFlashMLXTarget(model: context.model, cache: try context.model.newCache(parameters: nil),
              layerIDs: configuration.targetLayerIDs)
            var iterator = try NativeDFlashIterator(prompt: promptTokens, target: pair,
              drafter: NativeDFlashDraftRuntime(weights: package.weights), temperature: 0, seed: 1, maxTokens: count,
              maximumProposals: depth == 0 ? configuration.proposals : depth,
              depthPolicy: depth == 0 ? NativeDFlashDepthPolicy.denseLlama : nil)
            var tokens: [Int] = []
            let first = iterator.next()
            tokens.append(first!)
            let start = Date.timeIntervalSinceReferenceDate
            while let token = iterator.next() { tokens.append(token) }
            rates.append(Double(tokens.count - 1) / (Date.timeIntervalSinceReferenceDate - start))
            identical = identical && tokens == plain
            let telemetry = iterator.speculativeDecodingTelemetry
            accepted = telemetry?.acceptedDraftTokenCount ?? 0
            proposed = telemetry?.draftTokenCount ?? 0
            rounds = telemetry?.roundCount ?? 0
          }
          lines.append(String(format: "  depth %@: %.1f tok/s (x%.2f) accepted %d/%d in %d rounds identical=%@",
            depth == 0 ? "adaptive" : String(depth),
            median(rates), median(rates) / median(plainRates), accepted, proposed, rounds, identical ? "yes" : "NO"))
        }
        return lines.joined(separator: "\n")
      }
      print("ROW2614 SWEEP \(report)")
    }
  }

  @Test(.enabled(if: NativeNanbeigeDFlashRow2614DiagnosticTests.enabled))
  func teacherForcedDraftAccuracy() async throws {
    let env = ProcessInfo.processInfo.environment
    let targetURL = URL(fileURLWithPath: env["ORVLET_ENGINE_TEST_NANBEIGE_TARGET"]!, isDirectory: true)
    let draftURL = URL(fileURLWithPath: env["ORVLET_ENGINE_TEST_NANBEIGE_DRAFT"]!, isDirectory: true)
    let configuration = try NativeDFlashDraftConfiguration.parse(
      Data(contentsOf: draftURL.appendingPathComponent("config.json")),
      target: try NativeDFlashDraftPackage.targetShape(targetURL))
    let target = try await LocalMLXModel.inspect(targetURL)
    let draft = try await LocalMLXModel.inspectDraftPackage(draftURL)
    let package = try await NativeDFlashDraftPackage.load(draft, id: "diag", main: target,
      core: EngineGovernor(observeSystem: false))
    let container = try await LLMModelFactory.shared.loadContainer(from: targetURL, using: NativeMLXTokenizerLoader())
    let steps = Int(env["ORVLET_ENGINE_TEST_NANBEIGE_DIAG_STEPS"] ?? "") ?? 96
    for prompt in Self.prompts {
      let request: LocalInferenceRequest = {
        var request = LocalInferenceRequest(messages: [LocalChatMessage(role: .user, content: prompt.text)], tools: [],
          toolChoice: .none, parallelTools: false, maxTokens: steps, temperature: 0)
        request.thinking = prompt.thinking
        return request
      }()
      let report = try await container.perform { context -> String in
        let (input, _) = try await NativeChatInput.prepare(context: context, request: request)
        let promptTokens = input.text.tokens.asArray(Int.self)
        let plain = try NativeNanbeigeDFlashRow2156RealTests.plainGreedy(context.model, prompt: promptTokens, count: steps + 8)
        let pair = try NativeDFlashMLXTarget(model: context.model, cache: try context.model.newCache(parameters: nil),
          layerIDs: configuration.targetLayerIDs)
        let drafter = NativeDFlashDraftRuntime(weights: package.weights)
        let (_, features) = try pair.forward(promptTokens)
        try drafter.commit(features!, tokens: promptTokens)
        let width = configuration.proposals
        var top1 = [Int](repeating: 0, count: width), inTop = [Int](repeating: 0, count: width)
        var chosen = [Int](repeating: 0, count: width)
        var prefixTotal = 0, top1Prefix = 0
        for k in 0 ..< steps {
          let scores = try drafter.propose(anchor: plain[k], target: pair)
          let path = NativeDFlashSelector.walk(scores, temperature: 0, uniforms: [])
          var prefix = 0, prefixOpen = true, topPrefix = 0, topOpen = true
          for p in 0 ..< width {
            let truth = plain[k + 1 + p]
            let hit1 = scores.candidates[p][0] == truth
            if hit1 { top1[p] += 1 }
            if scores.candidates[p].contains(truth) { inTop[p] += 1 }
            if path.tokens[p] == truth { chosen[p] += 1 } else { prefixOpen = false }
            if prefixOpen { prefix += 1 }
            if hit1 { if topOpen { topPrefix += 1 } } else { topOpen = false }
          }
          prefixTotal += prefix
          top1Prefix += topPrefix
          let (_, next) = try pair.forward([plain[k]])
          try drafter.commit(next!, tokens: [plain[k]])
        }
        func pct(_ values: [Int]) -> String {
          values.map { String(format: "%.0f", 100 * Double($0) / Double(steps)) }.joined(separator: " ")
        }
        return "prompt=\(prompt.name) promptTokens=\(promptTokens.count) steps=\(steps)\n"
          + "  unary-top1 hit%/pos: \(pct(top1))\n  truth-in-top32 %/pos: \(pct(inTop))\n"
          + "  selector-chosen hit%/pos: \(pct(chosen))\n"
          + String(format: "  mean accepted prefix: selector=%.2f unaryTop1=%.2f",
            Double(prefixTotal) / Double(steps), Double(top1Prefix) / Double(steps))
      }
      print("ROW2614 DIAG \(report)")
    }
  }
}
