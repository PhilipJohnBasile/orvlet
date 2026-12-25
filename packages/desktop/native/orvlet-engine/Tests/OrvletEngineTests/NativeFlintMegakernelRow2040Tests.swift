// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// The resident decode kernel against the native path (specs/orvlet-engine-flint-megakernel-row-2040.md). Real-weight tests are
/// opt-in (`ORVLET_ENGINE_TEST_FLINT_FOLDER`) and run only on the verified chip.
@Suite(.serialized) struct NativeFlintMegakernelRow2040Tests {
  init() { MetalLibraryAnchor.register }

  @Test func theKernelRefusesAnyChipItWasNotVerifiedOn() {
    let reason = NativeFlintMegakernel.unsupportedReason()
    print("FLINT_MEGAKERNEL_CHIP \(reason ?? "supported")")
    #expect(reason == nil || reason!.contains("M5 Max"))
  }

  /// Greedy tokens and per-step logits from the native path and from the kernel, after the same prefill, teacher-forced on rec's tokens.
  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil && NativeFlintMegakernel.unsupportedReason() == nil), .flintCheckpoint)
  func theKernelStepMatchesTheNativeStepOnTheRealWeights() async throws {
    let directory = URL(fileURLWithPath: try #require(NativeFlintLongContextRow2037Tests.folder))
    let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("fixtures/flint-greedy-reference.row2036.json")
    let root = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: fixture)) as? [String: Any])
    let raw = try #require(root["cases"] as? [[String: Any]])
    let cases: [(ids: [Int], expected: [Int])] = try raw.map { (try #require($0["inputIds"] as? [Int]), try #require($0["greedy"] as? [Int])) }
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let report: [String] = try await container.perform { context in
      let model = try #require(context.model as? NativeFlintModel)
      model.quantizesFullAttentionKV = false
      var lines: [String] = []
      // Native path first (before the weights are packed), then the kernel on the same prompts.
      var native: [[[Float]]] = []
      for item in cases {
        let ids = item.ids, expected = item.expected
        let cache = try model.newCache(parameters: nil)
        var logits = model(MLXArray(ids.map(Int32.init))[.newAxis, .ellipsis], cache: cache)[0, -1].asType(.float32)
        var rows: [[Float]] = []
        for token in expected.prefix(24) {
          eval(logits); rows.append(logits.asArray(Float.self).prefix(64).map { $0 })
          logits = model(MLXArray([Int32(token)])[.newAxis, .ellipsis], cache: cache)[0, -1].asType(.float32)
        }
        native.append(rows)
      }
      try model.enableMegakernel()
      var agree = 0, total = 0
      for (caseIndex, item) in cases.enumerated() {
        let ids = item.ids, expected = item.expected
        let cache = try model.newCache(parameters: nil)
        var logits = model(MLXArray(ids.map(Int32.init))[.newAxis, .ellipsis], cache: cache)[0, -1].asType(.float32)
        for (step, token) in expected.prefix(24).enumerated() {
          eval(logits)
          let kernelRow = logits.asArray(Float.self)
          let reference = native[caseIndex][step]
          let difference = zip(reference, kernelRow.prefix(64)).map { abs($0 - $1) }.max() ?? 0
          let scale = (reference.map { abs($0) }.max() ?? 1) + 1e-6
          if difference / scale > 0.25 { lines.append("case \(caseIndex) step \(step): difference \(difference) scale \(scale)") }
          if (kernelRow.indices.max { kernelRow[$0] < kernelRow[$1] } ?? -1) == expected[min(step, expected.count - 1)] { agree += 1 }
          total += 1
          logits = model(MLXArray([Int32(token)])[.newAxis, .ellipsis], cache: cache)[0, -1].asType(.float32)
        }
      }
      lines.append("kernel top-1 agreement with rec's greedy tokens (teacher-forced, first 24 steps): \(agree)/\(total)")
      return lines
    }
    print("FLINT_MEGAKERNEL \(report)")
    #expect(!report.contains { $0.hasPrefix("case") }, "\(report)")
  }
  /// Kernel-only decode rate at several contexts, with a host sync per token (what the engine does) and without (chained on the GPU).
  /// Opt-in: `ORVLET_ENGINE_TEST_FLINT_TIMING=1` besides the checkpoint folder.
  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil && NativeFlintMegakernel.unsupportedReason() == nil && ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_FLINT_TIMING"] == "1"), .flintCheckpoint)
  func theKernelStepRateAtLongContexts() async throws {
    let directory = URL(fileURLWithPath: try #require(NativeFlintLongContextRow2037Tests.folder))
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let lines: [String] = try await container.perform { context in
      let model = try #require(context.model as? NativeFlintModel)
      try model.enableMegakernel()
      var lines: [String] = []
      for contextTokens in [1_000, 21_000, 87_000] {
        let cache = try model.newCache(parameters: nil)
        let vocabulary = model.configuration.vocabularySize
        var logits = MLXArray.zeros([1])
        var fed = 0
        while fed < contextTokens {
          let size = min(2048, contextTokens - fed)
          let ids = (0..<size).map { Int32((($0 + fed) * 7919 + 13) % (vocabulary - 2) + 1) }
          logits = model(MLXArray(ids)[.newAxis, .ellipsis], cache: cache)[0, -1]
          eval(logits); fed += size
        }
        var token = MLXArray([Int32(argMax(logits, axis: -1).item(Int.self))])
        _ = model(token[.newAxis, .ellipsis], cache: cache)  // adopts and takes the first step
        for mode in ["synced", "chained"] {
          let steps = 64
          let start = Date()
          for _ in 0..<steps {
            let out = model(token[.newAxis, .ellipsis], cache: cache)[0, -1]
            token = argMax(out, axis: -1).reshaped(1).asType(.int32)
            if mode == "synced" { eval(token); _ = token.item(Int.self) }
          }
          eval(token)
          let seconds = Date().timeIntervalSince(start)
          lines.append("context \(contextTokens) \(mode): \(String(format: "%.1f", Double(steps) / seconds)) tok/s")
        }
      }
      return lines
    }
    print("FLINT_MEGAKERNEL_RATE \(lines)")
  }
}
