// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2972 identity half: on the Qwen3.8 27B 4-bit package, temperature-0 answers at batch
/// width 4 and 8 must match the serial load's answers token for token (same text), with the
/// coordinator reporting shared forward steps (weights read once per shared step). Rates are
/// printed for diagnosis only; the row's speed comparison against oMLX is the timed
/// perf-matrix run recorded in the row's receipt, never this shared-lane test.
///
/// Opt-in only, never downloads:
///   ORVLET_ENGINE_TEST_QWEN38_27B_FOLDER=<mlx-community--Qwen3.8-27B-4bit folder>
///   ORVLET_ENGINE_TEST_QWEN38_27B_RECEIPT=<optional JSON path>
@Suite(.serialized)
struct NativeBatchedDecodeRow2972RealTests {
  init() { MetalLibraryAnchor.register }

  private static var folder: String? {
    ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN38_27B_FOLDER"]
  }

  static let prompts = [
    "Write a Python function that returns the nth Fibonacci number using iteration. Only code.",
    "Explain in three sentences why the sky appears blue.",
    "Write a haiku about autumn rain on a tin roof.",
    "List the prime numbers below 50 separated by commas.",
    "Write a JavaScript function that reverses the words in a sentence. Only code.",
    "Translate 'the library closes at nine in the evening' into French.",
    "Give the SQL to find duplicate email addresses in a users table. Only SQL.",
    "Write four lines of a children's song about a curious fox.",
  ]

  private func request(_ prompt: String) -> LocalInferenceRequest {
    var request = LocalInferenceRequest(messages: [.init(role: .user, content: prompt)], tools: [],
      toolChoice: .none, parallelTools: false, maxTokens: 100, temperature: 0)
    request.thinking = false
    return request
  }

  @Test(.enabled(if: NativeBatchedDecodeRow2972RealTests.folder != nil))
  func batchedAnswersMatchTheSerialLoadAtWidthsFourAndEight() async throws {
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.idleUnloadSeconds = 0
    options.promptReuse = false
    options.libraryFolders = [.init(id: "qwen", path: try #require(Self.folder))]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    var receipt: [String: Any] = ["object": "orvlet.row2972.qwen38-27b-batched", "prompts": Self.prompts.count]
    do {
      let model = try #require(await host.models().first { $0.kind == "chat" && $0.libraryFolderId == "qwen" })
      func load(parallel: Int) async throws {
        var profile = NativeLoadProfile()
        profile.parallel = parallel
        _ = try await host.load(model.id, profile: profile)
      }
      try await load(parallel: 1)
      var serial: [String] = []
      for prompt in Self.prompts {
        serial.append(try await host.complete(model: model.id, request: request(prompt)).text)
      }
      for width in [4, 8] {
        try await load(parallel: width)
        let prompts = Array(Self.prompts.prefix(width))
        let started = ContinuousClock.now
        let batched = await withTaskGroup(of: (Int, String?).self) { group in
          for (index, prompt) in prompts.enumerated() {
            group.addTask { (index, try? await host.complete(model: model.id, request: self.request(prompt)).text) }
          }
          var out: [Int: String] = [:]
          for await (index, text) in group { out[index] = text ?? "<failed>" }
          return prompts.indices.map { out[$0] ?? "<missing>" }
        }
        let seconds = Double(started.duration(to: ContinuousClock.now).components.seconds)
          + Double(started.duration(to: ContinuousClock.now).components.attoseconds) / 1e18
        // The driver's counters publish after the last step lands; poll like the batching suites do.
        var batching = await host.status().batching
        let deadline = ContinuousClock.now + .seconds(30)
        while ContinuousClock.now < deadline,
          (batching?.sharedSteps ?? 0) + (batching?.sharedVerifySteps ?? 0) == 0 {
          try await Task.sleep(for: .milliseconds(20))
          batching = await host.status().batching
        }
        let identical = batched == Array(serial.prefix(width))
        print("ROW2972 width \(width): identical=\(identical) sharedSteps=\(batching?.sharedSteps ?? -1) "
          + "steps=\(batching?.steps ?? -1) decodeRows=\(batching?.decodeRows ?? -1) "
          + "sharedVerifySteps=\(batching?.sharedVerifySteps ?? -1) verifyRows=\(batching?.verifyRows ?? -1) "
          + "peakVerifyRows=\(batching?.peakVerifyRows ?? -1) peak=\(batching?.peak ?? -1) "
          + "seconds=\(String(format: "%.1f", seconds))")
        if !identical {
          for (index, pair) in zip(batched, serial).enumerated() where pair.0 != pair.1 {
            let common = zip(Array(pair.0), Array(pair.1)).prefix { $0 == $1 }.count
            print("ROW2972 width \(width) prompt \(index) first differs at char \(common)")
          }
        }
        receipt["width\(width)Identical"] = identical
        receipt["width\(width)SharedSteps"] = batching?.sharedSteps ?? 0
        receipt["width\(width)Steps"] = batching?.steps ?? 0
        receipt["width\(width)DecodeRows"] = batching?.decodeRows ?? 0
        receipt["width\(width)SharedVerifySteps"] = batching?.sharedVerifySteps ?? 0
        receipt["width\(width)VerifyRows"] = batching?.verifyRows ?? 0
        receipt["width\(width)PeakVerifyRows"] = batching?.peakVerifyRows ?? 0
        #expect(identical, "batch width \(width) answers differ from the serial load")
        // A hybrid model's shared decode runs as shared verify forwards; a dense model's as
        // shared decode steps. Either counter proves weights were read once per shared step.
        let sharedForwards = (batching?.sharedSteps ?? 0) + (batching?.sharedVerifySteps ?? 0)
        let widest = max(batching?.peak ?? 0, batching?.peakVerifyRows ?? 0)
        #expect(sharedForwards > 0, "no shared forward step was recorded at width \(width)")
        #expect(widest >= width, "the batch never reached width \(width)")
      }
      _ = try await host.unload()
    } catch {
      await host.shutdown()
      throw error
    }
    await host.shutdown()
    if let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN38_27B_RECEIPT"],
      let data = try? JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys]) {
      try? data.write(to: URL(fileURLWithPath: path))
    }
  }
}
