// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Regressions in the model host's streaming and turn-taking (specs/orvlet-engine.md).
@Suite(.serialized) struct EngineHostRegressionTests {
  init() { MetalLibraryAnchor.register }

  /// Streamed snapshots whose next text extends the last Character (a combining mark, a
  /// Devanagari vowel sign, an emoji skin-tone modifier) must still yield that delta, so the
  /// concatenated deltas equal the final text.
  @Test func snapshotDeltasKeepMarksThatJoinThePreviousCharacter() {
    for snapshots in [
      ["e", "e\u{301}", "e\u{301}t\u{e9}"],
      ["क", "कि", "किताब"],
      ["👍", "👍🏽", "👍🏽 ok"],
      ["a", "ab", "ab\u{200d}"],
    ] {
      let tracker = SnapshotDeltas()
      var streamed = ""
      for text in snapshots { streamed += tracker.delta(for: text) ?? "" }
      #expect(Array(streamed.unicodeScalars) == Array(snapshots.last!.unicodeScalars), "\(snapshots)")
    }
  }

  @Test func snapshotDeltasIgnoreRepeatsAndRestartOnDivergence() {
    let tracker = SnapshotDeltas()
    #expect(tracker.delta(for: "hello") == "hello")
    #expect(tracker.delta(for: "hello") == nil)
    #expect(tracker.delta(for: "help") == nil)
    #expect(tracker.delta(for: "help!") == "!")
  }

  /// A request that arrives while the idle unload is under way waits for the turn; the unload must
  /// hand the turn on rather than only clear its flag, or that request waits forever. Needs a real
  /// model (`ORVLET_ENGINE_TEST_MODEL_HOME` with `mlx-community/Qwen3-0.6B-4bit`) so the unload has a
  /// model to wait for.
  @Test func idleUnloadHandsTheTurnToARequestThatArrivedDuringIt() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME to run the idle unload turn test")
      return
    }
    var options = EngineOptions()
    options.home = home
    options.idleUnloadSeconds = 0
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let id = await host.models().first(where: { $0.kind == "chat" && $0.id.hasPrefix("mlx-community/Qwen3-0.6B-4bit") })?.id
    else {
      print("skipped: mlx-community/Qwen3-0.6B-4bit is not in \(home)")
      return
    }
    _ = try await host.load(id)
    let identity = try #require(await host.loaded?.identity)
    // Keep the engine busy outside the host's turn, so the unload waits inside its window.
    let request = LocalInferenceRequest(
      messages: [.init(role: .user, content: "Write a long story about a lighthouse keeper.")],
      tools: [], toolChoice: .none, parallelTools: true, maxTokens: 160, temperature: 0)
    let engine = await host.engine
    let generation = Task { try await engine.respondToAPI(request, expectedModelID: identity, onSnapshot: { _ in }) }
    while !(await engine.status().busy) { try await Task.sleep(for: .milliseconds(2)) }
    let unloading = Task { await host.unloadIfIdle() }
    while !(await host.gateBusy) { try await Task.sleep(for: .milliseconds(2)) }
    let waiter = Task { try await host.acquire() }
    while await host.status().requestsWaiting == 0 { try await Task.sleep(for: .milliseconds(2)) }
    _ = try await generation.value
    await unloading.value
    let turned = await withTaskGroup(of: Bool.self) { group in
      group.addTask { (try? await waiter.value) != nil }
      group.addTask { try? await Task.sleep(for: .seconds(10)); return false }
      let first = await group.next() ?? false
      group.cancelAll()
      return first
    }
    #expect(turned, "the request that waited during the idle unload never got the turn")
    #expect(await host.loaded == nil)
    // Hand back the waiter's turn (or unblock it, when it never got one).
    await host.release()
    _ = try? await waiter.value
    await host.shutdown()
  }
}
