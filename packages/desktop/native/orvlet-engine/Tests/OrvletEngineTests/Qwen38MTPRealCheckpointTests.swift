// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Opt-in real-checkpoint MTP acceptance for Qwen3.8-27B (specs/orvlet-engine-qwen38-27b-mlx-4bit.md,
/// "Native MTP"). `ORVLET_ENGINE_TEST_QWEN38_MTP_FOLDER` is the 4-bit target folder that carries the
/// `mtp.safetensors` sidecar built from `mlx-community/Qwen3.8-27B-MTP-4bit`; the test never downloads
/// anything and skips without it. `ORVLET_ENGINE_TEST_QWEN38_MTP_RECEIPT` (optional) receives the numbers.
@Suite(.serialized) struct Qwen38MTPRealCheckpointTests {
  init() { MetalLibraryAnchor.register }

  @Test func nativeMTPMatchesGreedyDecodingAndReportsSpeed() async throws {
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
      func run(_ profile: NativeLoadProfile, _ label: String) async throws -> [[String: Any]] {
        _ = try await host.load(target.id, profile: profile)
        var rows: [[String: Any]] = []
        var texts: [String] = []
        for prompt in prompts {
          var request = LocalInferenceRequest(messages: [.init(role: .user, content: prompt)],
            tools: [], toolChoice: .none, parallelTools: false, maxTokens: 160, temperature: 0)
          request.thinking = false
          request.sampling.seed = 42
          // Pin the penalty the model-card instruct defaults would otherwise supply (1.5):
          // this suite asserts exact greedy identity of the iterator, and a presence penalty
          // makes near-tie flips between one-row and multi-row forwards likely.
          request.sampling.presencePenalty = 0
          let started = ContinuousClock.now
          let reply = try await host.complete(model: target.id, request: request)
          let elapsed = started.duration(to: .now)
          let seconds = Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
          let status = await host.status()
          rows.append(["label": label, "outputTokens": reply.outputTokens, "seconds": seconds,
            "tokensPerSecond": Double(reply.outputTokens) / seconds,
            "mtpDepth": status.model?.mtpDepth ?? NSNull(), "mtpAcceptance": status.model?.mtpAcceptance ?? NSNull(),
            "finish": reply.finishReason])
          texts.append(reply.text)
        }
        receipt[label + "Texts"] = texts
        _ = try await host.unload()
        return rows
      }
      var mtp = NativeLoadProfile()
      mtp.mtpDepth = 1
      let speculative = try await run(mtp, "mtp1")
      let ordinary = try await run(NativeLoadProfile(), "ordinary")
      receipt["mtp1"] = speculative
      receipt["ordinary"] = ordinary
      #expect(receipt["mtp1Texts"] as? [String] == receipt["ordinaryTexts"] as? [String], "greedy output differs with MTP")
      #expect(speculative.allSatisfy { $0["mtpAcceptance"] is Double }, "MTP reported no acceptance")
      if let path = environment["ORVLET_ENGINE_TEST_QWEN38_MTP_RECEIPT"] {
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
