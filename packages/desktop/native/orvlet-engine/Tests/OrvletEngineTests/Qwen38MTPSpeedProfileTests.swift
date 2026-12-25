// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Opt-in real-checkpoint MTP speed profile for Qwen3.8-27B (rows 2310/2311).
/// `ORVLET_ENGINE_TEST_QWEN38_MTP_FOLDER` is the 4-bit target folder carrying the
/// `mtp.safetensors` sidecar; the test never downloads anything and skips without it.
/// `ORVLET_ENGINE_TEST_QWEN38_MTP_PROFILE_RECEIPT` (optional) receives the numbers.
/// Measures ordinary decoding against unseeded MTP at depths 1-3 (the batched verify
/// path) and one seeded depth (the sequential verify path), one warm-up per load.
@Suite(.serialized) struct Qwen38MTPSpeedProfileTests {
  init() { MetalLibraryAnchor.register }

  @Test func profilePlainAndMTPDepths() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let folder = environment["ORVLET_ENGINE_TEST_QWEN38_MTP_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_QWEN38_MTP_FOLDER")
      return
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.idleUnloadSeconds = 0
    options.libraryFolders = [.init(id: "qwen38-mtp", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    var receipt: [String: Any] = ["folder": folder]
    do {
      let target = try #require(await host.models().first { $0.libraryFolderId == "qwen38-mtp" })
      let prompts = [
        "Write a Python function that returns the n-th Fibonacci number iteratively, then explain it in two sentences.",
        "List the planets of the solar system in order from the Sun, one per line, with one fact each.",
      ]
      func request(_ prompt: String, maxTokens: Int, seed: UInt64?) -> LocalInferenceRequest {
        var request = LocalInferenceRequest(messages: [.init(role: .user, content: prompt)],
          tools: [], toolChoice: .none, parallelTools: false, maxTokens: maxTokens, temperature: 0)
        request.thinking = false
        request.sampling.seed = seed
        // Pin the penalty the model-card instruct defaults would otherwise supply (1.5):
        // this suite asserts exact greedy identity of the iterator, and a presence penalty
        // makes near-tie flips between one-row and multi-row forwards likely.
        request.sampling.presencePenalty = 0
        return request
      }
      func run(_ profile: NativeLoadProfile, _ label: String, seed: UInt64?) async throws {
        _ = try await host.load(target.id, profile: profile)
        _ = try await host.complete(model: target.id,
          request: request("Say hello in one short sentence.", maxTokens: 32, seed: seed))
        var rows: [[String: Any]] = []
        var texts: [String] = []
        for prompt in prompts {
          let started = ContinuousClock.now
          let reply = try await host.complete(model: target.id,
            request: request(prompt, maxTokens: 256, seed: seed))
          let elapsed = started.duration(to: .now)
          let seconds = Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
          let status = await host.status()
          let verification = status.model?.speculativeVerification
          var row: [String: Any] = ["label": label, "finish": reply.finishReason,
            "outputTokens": reply.outputTokens, "seconds": seconds,
            "tokensPerSecond": Double(reply.outputTokens) / seconds]
          row["seed"] = seed.map { Int($0) } ?? NSNull()
          row["requestedDepth"] = profile.mtpDepth ?? NSNull()
          row["mtpDepth"] = status.model?.mtpDepth ?? NSNull()
          row["mtpAcceptance"] = status.model?.mtpAcceptance ?? NSNull()
          row["rounds"] = verification?.roundCount ?? NSNull()
          row["proposed"] = verification?.draftTokenCount ?? NSNull()
          row["accepted"] = verification?.acceptedDraftTokenCount ?? NSNull()
          row["targetCalls"] = verification?.targetModelCallCount ?? NSNull()
          row["draftCalls"] = verification?.draftModelCallCount ?? NSNull()
          row["verified"] = verification?.targetVerifiedTokenCount ?? NSNull()
          row["emitted"] = verification?.emittedTokenCount ?? NSNull()
          rows.append(row)
          texts.append(reply.text)
        }
        receipt[label] = rows
        receipt[label + "Texts"] = texts
        _ = try await host.unload()
      }
      try await run(NativeLoadProfile(), "plain", seed: nil)
      for depth in 1...3 {
        var profile = NativeLoadProfile()
        profile.mtpDepth = depth
        try await run(profile, "mtp\(depth)", seed: nil)
      }
      var seeded = NativeLoadProfile()
      seeded.mtpDepth = 2
      try await run(seeded, "mtp2seeded", seed: 42)
      let plainTexts = try #require(receipt["plainTexts"] as? [String])
      for depth in 1...3 {
        #expect(receipt["mtp\(depth)Texts"] as? [String] == plainTexts,
          "greedy output differs at MTP depth \(depth)")
      }
      #expect(receipt["mtp2seededTexts"] as? [String] == plainTexts,
        "greedy output differs for seeded MTP")
      if let path = environment["ORVLET_ENGINE_TEST_QWEN38_MTP_PROFILE_RECEIPT"] {
        try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
          .write(to: URL(fileURLWithPath: path))
      }
      await host.shutdown()
    } catch {
      await host.shutdown()
      throw error
    }
  }
}
