// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Real-model acceptance for adaptive draft depth (specs/orvlet-engine-draft-depth-autotuning-v153-row-1347.md):
/// a loaded MLX target with a same-family draft changes the depth used by later requests from the
/// measured decode rate, reports it in status, keeps the target's greedy answer unchanged, honours an
/// explicit depth exactly, and keeps seeded requests reproducible.
/// Fixtures are explicit local folders; this suite never downloads models.
@Suite(.serialized) struct NativeDraftDepthAutotuneModelTestsRow1347 {
  @Test func measuredAcceptanceMovesTheActiveDepthAndKeepsTheTargetAnswer() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let mainPath = env["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"], let draftPath = env["ORVLET_ENGINE_TEST_DRAFT_FOLDER"] else {
      print("skipped: row-1347 depth acceptance needs explicit main and draft MLX fixture folders")
      return
    }
    MetalLibraryAnchor.register
    var options = EngineOptions(); options.home = "/nonexistent"; options.idleUnloadSeconds = 0
    options.promptReuse = false
    options.libraryFolders = [.init(id: "main", path: mainPath), .init(id: "draft", path: draftPath)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models()
    let main = try #require(models.first { $0.libraryFolderId == "main" && $0.kind == "chat" })
    let draft = try #require(models.first { $0.libraryFolderId == "draft" && $0.kind == "chat" })

    func request(_ content: String) -> LocalInferenceRequest {
      let request = LocalInferenceRequest(messages: [.init(role: .user, content: content)], tools: [], toolChoice: .none,
        parallelTools: false, maxTokens: 48, temperature: 0)
      // Unseeded: a seeded request always uses the starting depth and never feeds the tuner.
      return request
    }
    let predictable = request("Repeat the word red forty times, separated by single spaces, and nothing else.")

    // Reference: the target alone.
    _ = try await host.load(main.id, profile: NativeLoadProfile(context: .tokens(4096)))
    let reference = try await host.complete(model: main.id, request: predictable)

    // Adaptive: no explicit draftTokens. The depth starts at 3 and moves by measured decode rate.
    var adaptive = NativeLoadProfile(context: .tokens(4096))
    adaptive.draftModel = draft.id
    let loaded = try await host.load(main.id, profile: adaptive)
    try #require(loaded.model?.draftModel == draft.id)
    #expect(await host.status().model?.draftTokens == 3, "the default depth is the starting depth")

    var depths: [Int] = []
    for _ in 0..<6 {
      let result = try await host.complete(model: main.id, request: predictable)
      #expect(result.text == reference.text, "speculation must not change the target's greedy answer")
      depths.append(await host.status().model?.draftTokens ?? -1)
    }
    print("[row-1347] adaptive depths after each request: \(depths); acceptance \(await host.status().model?.draftAcceptance ?? -1)")
    #expect(depths.allSatisfy { NativeDraftDepthAutotuner.depthRange.contains($0) })
    #expect(depths.contains { $0 != 3 }, "measured rates must move the active depth")
    #expect(zip([3] + depths, depths).allSatisfy { abs($0.0 - $0.1) <= 1 }, "depth moves one step per decision")

    // A seeded request always uses the starting depth and repeats exactly, whatever the tuner did.
    var seeded = request("Write one short sentence about the sea.")
    seeded.temperature = 0.8
    seeded.sampling.seed = 42
    let firstSeeded = try await host.complete(model: main.id, request: seeded)
    for _ in 0..<2 { _ = try await host.complete(model: main.id, request: predictable) }
    let secondSeeded = try await host.complete(model: main.id, request: seeded)
    #expect(firstSeeded.text == secondSeeded.text, "seeded output is reproducible across tuner moves")

    // Pinned: an explicit draftTokens is honoured exactly.
    var pinned = adaptive
    pinned.draftTokens = 5
    _ = try await host.load(main.id, profile: pinned)
    for _ in 0..<4 {
      let result = try await host.complete(model: main.id, request: predictable)
      #expect(result.text == reference.text)
      #expect(await host.status().model?.draftTokens == 5, "an explicit depth is never tuned")
    }

    // Reloading the adaptive draft returns to the starting depth: tuning is session-local.
    _ = try await host.load(main.id, profile: NativeLoadProfile(context: .tokens(4096)))
    _ = try await host.load(main.id, profile: adaptive)
    #expect(await host.status().model?.draftTokens == 3)
    await host.shutdown()
  }

  /// Real model-native MTP head: the adaptive MTP depth stays inside the runtime's supported depths,
  /// the target's greedy answer is unchanged across repeated requests, and acceptance is reported.
  /// Needs `ORVLET_ENGINE_TEST_MTP_TARGET_FOLDER` (an installed target folder with an MTP sidecar).
  @Test func nativeMTPHeadKeepsAdaptiveDepthSupportedAndTheTargetAnswer() async throws {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MTP_TARGET_FOLDER"] else {
      print("skipped: row-1347 MTP depth run needs ORVLET_ENGINE_TEST_MTP_TARGET_FOLDER")
      return
    }
    MetalLibraryAnchor.register
    var options = EngineOptions(); options.home = "/nonexistent"; options.idleUnloadSeconds = 0
    options.promptReuse = false
    options.libraryFolders = [.init(id: "row-1347-mtp", path: path)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let target = try #require(await host.models().first { $0.libraryFolderId == "row-1347-mtp" })
    let request = LocalInferenceRequest(messages: [.init(role: .user, content: "Repeat the word red forty times, separated by single spaces, and nothing else.")],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: 64, temperature: 0)
    _ = try await host.load(target.id, profile: NativeLoadProfile())
    let reference = try await host.complete(model: target.id, request: request)
    var profile = NativeLoadProfile(); profile.mtpDepth = 1
    let loaded = try await host.load(target.id, profile: profile)
    try #require(loaded.model?.mtpDepth == 1)
    var depths: [Int] = []
    for _ in 0..<6 {
      let result = try await host.complete(model: target.id, request: request)
      #expect(result.text == reference.text, "MTP speculation must not change the greedy answer")
      depths.append(await host.status().model?.mtpDepth ?? -1)
    }
    let status = await host.status()
    print("[row-1347-mtp] depths \(depths); acceptance \(status.model?.mtpAcceptance ?? -1)")
    #expect(depths.allSatisfy { $0 == 1 }, "the Qwen sidecar advertises only depth 1, so the tuner stays there")
    #expect(status.model?.mtpAcceptance != nil)
    await host.shutdown()
  }
}
