// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct Row603TurboQuantLoadTests {
  private func params(_ json: String) throws -> EngineControl.Params {
    try JSONDecoder().decode(EngineControl.Params.self, from: Data(json.utf8))
  }

  @Test func turboQuantIsExplicitAndRejectsConflictingLoadSettings() throws {
    let selected = try EngineControl.loadProfile(params(#"{"kvCacheMode":"turbo-quant-balanced"}"#))
    #expect(selected.kvCacheMode == .turboQuantBalanced)
    #expect(selected.kvPrecision == .float16, "the existing full-precision memory estimate remains conservative")

    for json in [
      #"{"kvCacheMode":"unknown"}"#,
      #"{"kvCacheMode":"turbo-quant-balanced","kvBits":4}"#,
      #"{"kvCacheMode":"turbo-quant-balanced","draftModel":"small"}"#,
      #"{"kvCacheMode":"turbo-quant-balanced","mtpDepth":2}"#,
    ] {
      #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(params(json)) }
    }
  }

  @Test func presetResolvesTurboQuantModeWithoutChangingLegacyPresets() {
    var turbo = EngineModelPreset(model: "mlx/model", alias: "turbo")
    turbo.kvCacheMode = "turbo-quant-balanced"
    let table = EnginePresetTable([turbo, EngineModelPreset(model: "mlx/legacy")], modelIDs: ["mlx/model", "mlx/legacy"])

    #expect(table.errors.isEmpty)
    #expect(table.preset(model: "mlx/model", alias: "turbo")?.profile.kvCacheMode == .turboQuantBalanced)
    #expect(table.preset(model: "mlx/legacy", alias: nil)?.profile.kvCacheMode == nil)
    #expect(table.preset(model: "mlx/legacy", alias: nil)?.profile.kvPrecision == .float16)
  }

  @Test func turboQuantRunsOnAnInstalledMLXFixture() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME")
      return
    }
    var options = EngineOptions()
    options.home = home
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let model = await host.models().first(where: {
      $0.kind == "chat" && ($0.id == "mlx-community/Qwen3-0.6B-4bit" || $0.id.hasPrefix("mlx-community/Qwen3-0.6B-4bit/"))
    }) else {
      print("skipped: mlx-community/Qwen3-0.6B-4bit is not in the test home")
      await host.shutdown()
      return
    }
    let loaded = try await host.load(model.id, profile: NativeLoadProfile(
      kvCacheMode: .turboQuantBalanced, context: .tokens(2048)))
    #expect(loaded.model?.kvCacheMode == NativeKVCacheMode.turboQuantBalanced.rawValue)
    let request = LocalInferenceRequest(messages: [.init(role: .user, content: "Say hello briefly.")],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: 8, temperature: 0)
    let answer = try await host.complete(model: model.id, request: request)
    #expect(!answer.text.isEmpty)
    #expect(await host.status().model?.kvCacheMode == NativeKVCacheMode.turboQuantBalanced.rawValue)
    await host.shutdown()
  }
}
