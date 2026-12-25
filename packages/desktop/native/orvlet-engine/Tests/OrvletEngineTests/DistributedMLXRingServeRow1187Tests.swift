// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 1187 closeout source suite (specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md,
/// "Ring API server" and "First-decode stall"): the owner-only secret and token files, the
/// control words, the FIFO turn gate, streamed text deltas, the `usage.distributed` wire shape, the
/// HTTP mapping of ring failures, and the warm-up and per-op profiler over a tiny random Qwen3 stage.
/// The two-process HTTP runs are `orvlet-engine mlx-ring-serve` (one MLX group per process).
@Suite struct DistributedMLXRingServeRow1187Tests {
  init() { MetalLibraryAnchor.register }

  private static func directory() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("ring-serve-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  private static func write(_ text: String, mode: Int16, in directory: URL, name: String = "secret.hex") throws -> String {
    let url = directory.appendingPathComponent(name)
    try Data(text.utf8).write(to: url)
    try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: url.path)
    return url.path
  }

  @Test func pairingSecretMustBeOwnerOnlyRegularFile() throws {
    let folder = try Self.directory()
    defer { try? FileManager.default.removeItem(at: folder) }
    let key = String(repeating: "ab", count: 32)
    let good = try Self.write(key + "\n", mode: 0o600, in: folder)
    #expect(try DistributedMLXRingSecretFile.read(path: good, identity: "ring-test").key.count == 32)
    let readable = try Self.write(key, mode: 0o644, in: folder, name: "open.hex")
    #expect(throws: CoreFailure.self) { try DistributedMLXRingSecretFile.read(path: readable, identity: "ring-test") }
    let group = try Self.write(key, mode: 0o640, in: folder, name: "group.hex")
    #expect(throws: CoreFailure.self) { try DistributedMLXRingSecretFile.read(path: group, identity: "ring-test") }
    let link = folder.appendingPathComponent("link.hex").path
    try FileManager.default.createSymbolicLink(atPath: link, withDestinationPath: good)
    #expect(throws: CoreFailure.self) { try DistributedMLXRingSecretFile.read(path: link, identity: "ring-test") }
    #expect(throws: CoreFailure.self) { try DistributedMLXRingSecretFile.read(path: folder.path, identity: "ring-test") }
    let large = try Self.write(String(repeating: "a", count: 300), mode: 0o600, in: folder, name: "large.hex")
    #expect(throws: CoreFailure.self) { try DistributedMLXRingSecretFile.read(path: large, identity: "ring-test") }
    let short = try Self.write("abcd", mode: 0o600, in: folder, name: "short.hex")
    #expect(throws: CoreFailure.self) { try DistributedMLXRingSecretFile.read(path: short, identity: "ring-test") }
    #expect(throws: CoreFailure.self) {
      try DistributedMLXRingSecretFile.read(path: folder.appendingPathComponent("missing").path, identity: "ring-test")
    }
    // The failure names the problem, never the bytes.
    do { _ = try DistributedMLXRingSecretFile.read(path: readable, identity: "ring-test") } catch let failure as CoreFailure {
      #expect(failure.message.contains("chmod 600"))
      #expect(!failure.message.contains(key))
    }
  }

  @Test func apiTokenIsReadFromAnOwnerOnlyFileAndValidated() throws {
    let folder = try Self.directory()
    defer { try? FileManager.default.removeItem(at: folder) }
    let token = String(repeating: "0f", count: 32)
    #expect(try EngineMLXRingServeCommandRow1187.readToken(try Self.write(token + "\n", mode: 0o600, in: folder)) == token)
    #expect(throws: CoreFailure.self) {
      try EngineMLXRingServeCommandRow1187.readToken(try Self.write(token, mode: 0o604, in: folder, name: "open"))
    }
    #expect(throws: CoreFailure.self) {
      try EngineMLXRingServeCommandRow1187.readToken(try Self.write(token.uppercased(), mode: 0o600, in: folder, name: "upper"))
    }
    #expect(throws: CoreFailure.self) {
      try EngineMLXRingServeCommandRow1187.readToken(try Self.write("abc", mode: 0o600, in: folder, name: "short"))
    }
  }

  @Test func controlWordsAreDistinctAndModelIDNamesTheGroup() {
    typealias Control = DistributedMLXRingGenerationRow1187.Control
    #expect(Set([Control.stop, Control.forward, Control.endTurn]).count == 3)
    // A stage rank's idle all_sum contributes zeros, so "stop" must be 0 and every live word non-zero.
    #expect(Control.stop == 0 && Control.forward != 0 && Control.endTurn != 0)
    let id = DistributedMLXRingServerRow1187.modelID(groupID: "one-mac",
      modelDirectory: URL(fileURLWithPath: "/models/mlx-community--Qwen3-0.6B-bf16"))
    #expect(id == "ring:one-mac/mlx-community--Qwen3-0.6B-bf16")
  }

  @Test func turnGateAdmitsInOrderAndBoundsTheQueue() async throws {
    let gate = DistributedMLXRingTurnGateRow1187(limit: 1)
    try await gate.acquire()
    let order = DistributedMLXRingTextRow1187()
    let waiter = Task {
      try await gate.acquire()
      _ = order.delta("a")
      await gate.release()
    }
    // Let the waiter queue, then a second waiter exceeds the bound.
    try await Task.sleep(for: .milliseconds(300))
    await #expect(throws: CoreFailure.self) { try await gate.acquire() }
    await gate.release()
    try await waiter.value
    #expect(order.delta("ab") == "b")
    try await gate.acquire()
    await gate.release()
  }

  @Test func streamedDeltasWaitForCompleteCharacters() {
    let text = DistributedMLXRingTextRow1187()
    #expect(text.delta("Hel") == "Hel")
    #expect(text.delta("Hel") == nil)
    #expect(text.delta("Hello\u{FFFD}") == nil)
    #expect(text.delta("Hello é") == "lo é")
    #expect(text.delta("Different") == nil)
    #expect(text.delta("Hello é!", final: true) == "!")
  }

  @Test func distributedUsageWireShapeAndRingFailureMapping() {
    var usage = LocalDistributedUsage(backend: "ring", channel: DistributedMLXRingRow1187.channel, groupID: "g", configurationDigest: "c",
      modelDigest: "m", placementDigest: "p", size: 2, turn: 3,
      ranks: [.init(rank: 0, firstLayer: 0, endLayerExclusive: 14, stepsServed: 9), .init(rank: 1, firstLayer: 14, endLayerExclusive: 28, stepsServed: 9)],
      sampling: "greedy", timeToFirstTokenSeconds: 0.1, decodeTokensPerSecond: 50)
    usage.reference = .init(tokensCompared: 9, tokensMatched: 9, maximumLogitDifference: 0.0625)
    var completion = LocalChatCompletion(text: "x", promptTokens: 4, outputTokens: 9)
    completion.distributedUsage = usage
    let wire = completion.openAIUsage()
    let distributed = wire["distributed"] as? [String: Any]
    #expect(distributed?["backend"] as? String == "ring")
    #expect(distributed?["size"] as? Int == 2)
    let ranks = distributed?["ranks"] as? [[String: Any]]
    #expect(ranks?.count == 2)
    #expect(ranks?[1]["first_layer"] as? Int == 14 && ranks?[0]["holds_embedding_and_head"] as? Bool == true)
    #expect((distributed?["reference"] as? [String: Any])?["tokens_matched"] as? Int == 9)
    #expect(LocalChatCompletion(text: "y", promptTokens: 1, outputTokens: 1).openAIUsage()["distributed"] == nil)
    for code in ["peer_lost", "rank_mismatch", "config_mismatch"] {
      let failure = CoreFailure(code: code, message: "m")
      #expect(LocalModelServer.status(for: failure) == 503)
      #expect(LocalModelServer.wireCode(for: failure) == code)
    }
    #expect(LocalModelServer.status(for: CoreFailure(code: "context_too_large", message: "m")) == 400)
    // MLX's failure text carries a build path; no client or status line sees it.
    let lost = DistributedMLXRingGroupRow1187.collectiveFailureMessage(
      "caught(\"[ring] connection to a peer was lost at /Users/x/.build/checkouts/mlx-swift/Source/Cmlx/mlx-c/mlx/c/transforms.cpp:73\")")
    #expect(lost == "A ring collective failed: the connection to a peer was lost.")
    let other = DistributedMLXRingGroupRow1187.collectiveFailureMessage("[ring] recv failed at /tmp/a.cpp:9")
    #expect(other == "A ring collective failed: [ring] recv failed." && !other.contains("/tmp"))
  }

  private static func tinyStage(coordinator: Bool) throws -> (DistributedQwen3Stage, DistributedQwen3StageConfiguration) {
    let configuration = DistributedQwen3StageConfiguration(hiddenSize: 64, hiddenLayers: 3, intermediateSize: 128, attentionHeads: 4,
      kvHeads: 2, headDim: 16, vocabularySize: 32, maxPositionEmbeddings: 512, rmsNormEps: 1e-6, ropeTheta: 1_000_000,
      ropeScaling: nil, tieWordEmbeddings: true, quantization: nil)
    let stage = try DistributedQwen3Stage(configuration: configuration, firstLayer: 0, endLayerExclusive: 3, coordinator: coordinator)
    eval(stage)
    return (stage, configuration)
  }

  @Test func warmupRunsRankLocallyOnEveryRole() throws {
    for coordinator in [true, false] {
      let (stage, configuration) = try Self.tinyStage(coordinator: coordinator)
      let times = DistributedMLXRingStageWarmupRow1187.run(stage: stage, configuration: configuration)
      #expect(times.count == DistributedMLXRingStageWarmupRow1187.labels.count)
      #expect(times.allSatisfy { $0 >= 0 })
      if !coordinator { #expect(times[1] < 50) }
    }
  }

  @Test func profiledForwardEqualsTheStageForwardOverPrefillAndDecode() throws {
    let (stage, _) = try Self.tinyStage(coordinator: true)
    let plain = stage.newCaches()
    let profiled = stage.newCaches()
    for tokens in [[1, 5, 7, 2, 9], [4], [11]] {
      let expected = stage(stage.embed(MLXArray(tokens.map { Int32($0) })[.newAxis, .ellipsis]), caches: plain)
      let (actual, row) = DistributedMLXRingStageProfilerRow1187.forward(stage: stage, tokens: tokens, caches: profiled)
      #expect(row.count == DistributedMLXRingStageProfilerRow1187.labels(layers: stage.layerCount).count)
      #expect(actual.shape == expected.shape && actual.dtype == expected.dtype)
      #expect(arrayEqual(actual, expected).item(Bool.self))
    }
  }
}
