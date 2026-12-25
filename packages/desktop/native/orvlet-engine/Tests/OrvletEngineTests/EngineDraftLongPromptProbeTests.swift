// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Opt-in probe: a draft model with a long prompt (tv2-spec2). `ORVLET_ENGINE_TEST_TUNE_FOLDER` is the target,
/// `ORVLET_ENGINE_TEST_TUNE_EXTRA_FOLDERS` the drafter folder.
@Suite(.serialized) struct EngineDraftLongPromptProbeTests {
  init() { MetalLibraryAnchor.register }

  @Test func aDraftModelServesALongPrompt() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let folder = env["ORVLET_ENGINE_TEST_TUNE_FOLDER"], let extra = env["ORVLET_ENGINE_TEST_TUNE_EXTRA_FOLDERS"]?.split(separator: ",").first else { print("skipped"); return }
    let tokens = Int(env["ORVLET_ENGINE_TEST_PROBE_TOKENS"] ?? "") ?? 16_384
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [EngineLibraryFolder(id: "tune", path: folder), EngineLibraryFolder(id: "extra", path: String(extra))]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models(refresh: true)
    let target = try #require(models.first { $0.path.hasSuffix(URL(fileURLWithPath: folder).lastPathComponent) || URL(fileURLWithPath: $0.path).resolvingSymlinksInPath().path == URL(fileURLWithPath: folder).resolvingSymlinksInPath().path })
    let drafter = try #require(models.first { $0.id != target.id && URL(fileURLWithPath: $0.path).resolvingSymlinksInPath().path == URL(fileURLWithPath: String(extra)).resolvingSymlinksInPath().path })
    var profile = NativeLoadProfile(context: .tokens(Int(env["ORVLET_ENGINE_TEST_TUNE_CONTEXT"] ?? "") ?? tokens + 512))
    profile.draftModel = drafter.id
    profile.draftTokens = 2
    _ = try await host.load(target.id, profile: profile)
    print("PROBE loaded with draft \(drafter.id)")
    do {
      let run = try await EngineBenchmark.measure(host: host, model: target.id, messages: [LocalChatMessage(role: .user, content: EngineModelHost.tuningEditPrompt)], maxTokens: 160, qualificationTokenIDs: true, thinking: false, cachePartitionKey: UUID().uuidString).run
      print("PROBE edit ids \(run.qualificationTokenIDs?.count ?? -1) generation \(run.generationTokensPerSecond ?? 0)")
    } catch { print("PROBE edit threw \(error)") }
    for count in [1_024, 1_024, tokens] {
      let text = EngineBenchmark.prompt(tokens: count, nonce: UUID().uuidString)
      let run = try await EngineBenchmark.measure(host: host, model: target.id, messages: [LocalChatMessage(role: .user, content: text)], maxTokens: 64, cachePartitionKey: UUID().uuidString).run
      print("PROBE \(count) tokens: ttft \(run.timeToFirstTokenMs) ms generation \(run.generationTokensPerSecond ?? 0) prefill \(run.promptTokensPerSecond ?? 0) decode \(run.decodeTokensPerSecond ?? 0)")
    }
  }
}
