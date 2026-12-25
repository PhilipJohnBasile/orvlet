// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Opt-in real-checkpoint acceptance for row 2552: a Qwen3.5 build with a parallel multi-token
/// head decodes more than one token per verification step, and its greedy output matches
/// single-token decoding.
///
/// `ORVLET_ENGINE_TEST_QWEN35_MTP_FOLDER` is a Qwen3.5 4-bit MLX build that ships the MTPLX
/// `mtp.safetensors` sidecar (for example `Youssofal/Qwen3.5-4B-MTPLX-Optimized-Speed`). It never
/// downloads anything and skips without it. `ORVLET_ENGINE_TEST_QWEN35_MTP_RECEIPT` (optional)
/// receives the JSON receipt.
@Suite(.serialized) struct Qwen35ParallelHeadRow2552Tests {
  init() { MetalLibraryAnchor.register }

  static let prompts = [
    "Write a Python function that returns the n-th Fibonacci number iteratively, then explain it in two sentences.",
    "List the planets of the solar system in order from the Sun, one per line, with one fact each.",
  ]

  @Test func parallelHeadDecodesMoreThanOneTokenPerStepAndMatchesGreedyDecoding() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let folder = environment["ORVLET_ENGINE_TEST_QWEN35_MTP_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_QWEN35_MTP_FOLDER")
      return
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.idleUnloadSeconds = 0
    options.libraryFolders = [.init(id: "qwen35-mtp", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    var receipt: [String: Any] = ["folder": folder]
    do {
      let target = try #require(await host.models().first { $0.libraryFolderId == "qwen35-mtp" })
      func run(depth: Int?, label: String) async throws -> (texts: [String], rows: [[String: Any]]) {
        var profile = NativeLoadProfile()
        profile.mtpDepth = depth
        _ = try await host.load(target.id, profile: profile)
        var rows: [[String: Any]] = []
        var texts: [String] = []
        for prompt in Self.prompts {
          var request = LocalInferenceRequest(messages: [.init(role: .user, content: prompt)],
            tools: [], toolChoice: .none, parallelTools: false, maxTokens: 96, temperature: 0)
          request.thinking = false
          request.sampling.seed = 7
          // The model-card instruct defaults would otherwise add a presence penalty, and a
          // near-tie flip between one-row and multi-row forwards would hide an identity defect.
          request.sampling.presencePenalty = 0
          let started = ContinuousClock.now
          let reply = try await host.complete(model: target.id, request: request)
          let elapsed = started.duration(to: .now).components
          let seconds = Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
          let model = await host.status().model
          var row: [String: Any] = [
            "label": label, "prompt": prompt, "outputTokens": reply.outputTokens,
            "seconds": seconds, "finish": reply.finishReason,
            "mtpDepth": model?.mtpDepth ?? NSNull(),
            "mtpAcceptance": model?.mtpAcceptance ?? NSNull(),
          ]
          if let verification = model?.speculativeVerification {
            row["verification"] = [
              "roundCount": verification.roundCount,
              "draftTokenCount": verification.draftTokenCount,
              "acceptedDraftTokenCount": verification.acceptedDraftTokenCount,
              "rejectedDraftTokenCount": verification.rejectedDraftTokenCount,
              "targetModelCallCount": verification.targetModelCallCount,
              "emittedTokenCount": verification.emittedTokenCount,
              "tokensPerRound": verification.roundCount > 0
                ? Double(verification.emittedTokenCount) / Double(verification.roundCount) : 0,
            ]
          }
          rows.append(row)
          texts.append(reply.text)
        }
        receipt[label + "Texts"] = texts
        _ = try await host.unload()
        return (texts, rows)
      }

      let parallel = try await run(depth: 3, label: "parallel")
      receipt["parallel"] = parallel.rows
      let ordinary = try await run(depth: nil, label: "ordinary")
      receipt["ordinary"] = ordinary.rows

      // 1. The build carries a parallel head and the load selected it.
      let depths = parallel.rows.compactMap { $0["mtpDepth"] as? Int }
      #expect(depths.count == parallel.rows.count && depths.allSatisfy { $0 == 3 },
        "the Qwen3.5 build did not load its parallel head: \(parallel.rows)")
      // 2. It decodes more than one token per verification step.
      for row in parallel.rows {
        let verification = try #require(row["verification"] as? [String: Any], "no verification counts: \(row)")
        let rounds = try #require(verification["roundCount"] as? Int)
        let emitted = try #require(verification["emittedTokenCount"] as? Int)
        let accepted = try #require(verification["acceptedDraftTokenCount"] as? Int)
        #expect(rounds > 0, "the head proposed nothing: \(verification)")
        #expect(emitted > rounds, "every step emitted one token: \(verification)")
        #expect(accepted > 0, "no proposed token was accepted: \(verification)")
      }
      // 3. Greedy output is the same as single-token decoding.
      #expect(parallel.texts == ordinary.texts, "greedy output differs with the parallel head")
      #expect(ordinary.rows.allSatisfy { $0["mtpDepth"] as? Int == nil }, "the ordinary load used the head")

      if let path = environment["ORVLET_ENGINE_TEST_QWEN35_MTP_RECEIPT"] {
        try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
          .write(to: URL(fileURLWithPath: path))
      }
      await host.shutdown()
    } catch {
      await host.shutdown()
      receipt["error"] = String(describing: error)
      if let path = environment["ORVLET_ENGINE_TEST_QWEN35_MTP_RECEIPT"] {
        try? JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
          .write(to: URL(fileURLWithPath: path))
      }
      throw error
    }
  }
}
