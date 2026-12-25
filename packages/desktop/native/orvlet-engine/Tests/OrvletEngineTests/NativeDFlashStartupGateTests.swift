// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// The DFlash 2 startup gate (row 1976): a draft is served only after a measured win, and every
/// other outcome falls back to plain decoding. Synthetic models prove the rule and the measurement;
/// one opt-in real-target run records this Mac's numbers without downloading anything.
@Suite(.serialized) struct NativeDFlashStartupGateTests {
  init() { MetalLibraryAnchor.register }

  private static func samples(_ seconds: [Double], tokens: Int = 12)
    -> NativeDFlashStartupGate.Samples
  {
    .init(seconds: seconds, tokens: tokens)
  }

  @Test func decisionRuleEnablesOnlyAMeasuredWin() {
    let win = NativeDFlashStartupGate.decide(plain: Self.samples([1, 1, 1]),
      speculative: Self.samples([0.5, 0.6, 0.4]))
    #expect(win.isEnabled)
    #expect(win.generatedTokens == 12)
    #expect(win.plainTokensPerSecond == 12)
    #expect(win.speculativeTokensPerSecond == 24)
    #expect(win.reason.contains("x plain decoding"))

    // At the 5% boundary the win counts; one hundredth of a second slower does not.
    #expect(NativeDFlashStartupGate.decide(plain: Self.samples([1, 1, 1]),
      speculative: Self.samples([0.95, 0.95, 0.95])).isEnabled)
    #expect(!NativeDFlashStartupGate.decide(plain: Self.samples([1, 1, 1]),
      speculative: Self.samples([0.96, 0.96, 0.96])).isEnabled)

    let tie = NativeDFlashStartupGate.decide(plain: Self.samples([1, 1, 1]),
      speculative: Self.samples([1, 1, 1]))
    #expect(!tie.isEnabled)
    #expect(tie.reason.contains("1.00x"))
    #expect(!NativeDFlashStartupGate.decide(plain: Self.samples([1, 1, 1]),
      speculative: Self.samples([1.4, 1.4, 1.4])).isEnabled)

    // The median absorbs one noisy run; a single fast outlier cannot carry three slow ones.
    #expect(NativeDFlashStartupGate.decide(plain: Self.samples([1, 1, 1]),
      speculative: Self.samples([0.5, 0.5, 2.0])).isEnabled)
    #expect(!NativeDFlashStartupGate.decide(plain: Self.samples([1, 1, 1]),
      speculative: Self.samples([0.5, 2.0, 2.0])).isEnabled)
  }

  @Test func decisionRuleRefusesIncompleteOrInvalidSamples() {
    let valid = Self.samples([1, 1, 1])
    for invalid in [Self.samples([1]), Self.samples([1, .infinity, 1]), Self.samples([1, 0, 1]),
      Self.samples([1, 1, 1], tokens: 7), Self.samples([1, 1, 1], tokens: 0)]
    {
      let gate = NativeDFlashStartupGate.decide(plain: invalid, speculative: valid)
      #expect(!gate.isEnabled && gate.plainTokensPerSecond == nil)
    }
    #expect(!NativeDFlashStartupGate.decide(plain: valid, speculative: Self.samples([0.5, 0.5, 0.5], tokens: 11)).isEnabled)
    #expect(!NativeDFlashStartupGate.disabled("no target").isEnabled)
  }

  @Test func admissionRefusesAnUnmeasuredOrDisabledGate() {
    let request = LocalInferenceRequest(messages: [.init(role: .user, content: "Write one sentence.")],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: 8, temperature: 0)
    let enabled = NativeDFlashStartupGate.decide(plain: Self.samples([1, 1, 1]),
      speculative: Self.samples([0.5, 0.5, 0.5]))
    #expect(enabled.isEnabled)
    #expect(NativeDFlashAdmission.serves(gate: enabled, harmony: false, returnProgress: false, request: request))
    #expect(!NativeDFlashAdmission.serves(gate: nil, harmony: false, returnProgress: false, request: request))
    let slower = NativeDFlashStartupGate.disabled("slower")
    #expect(!slower.isEnabled)
    #expect(!NativeDFlashAdmission.serves(gate: slower, harmony: false,
      returnProgress: false, request: request))
    #expect(!NativeDFlashAdmission.serves(gate: enabled, harmony: true, returnProgress: false, request: request))
    #expect(!NativeDFlashAdmission.serves(gate: enabled, harmony: false, returnProgress: true, request: request))
  }

  @Test func theBenchmarkMeasuresBothPathsAndRefusesASlowDrafter() throws {
    let model = try NativeDFlashTests.targetModel()
    let configuration = try NativeDFlashDraftConfiguration.parse(NativeDFlashTests.draftConfig(),
      target: NativeDFlashTests.targetShape)
    let weights = try NativeDFlashDraftWeights(arrays: NativeDFlashTests.randomWeights(configuration, seed: 29),
      configuration: configuration)

    let measured = NativeDFlashStartupBenchmark.measure(model: model, weights: weights,
      configuration: configuration, proposals: configuration.proposals)
    #expect(measured.plainTokensPerSecond != nil, "the plain path produced no timing: \(measured.reason)")
    #expect(measured.speculativeTokensPerSecond != nil, "the draft path produced no timing: \(measured.reason)")
    #expect(measured.generatedTokens == NativeDFlashStartupBenchmark.generatedTokens)

    final class SlowDrafter: NativeDFlashDrafter {
      let base: NativeDFlashDraftRuntime
      init(weights: NativeDFlashDraftWeights) { base = NativeDFlashDraftRuntime(weights: weights) }
      var blockSize: Int { base.blockSize }
      var contextLength: Int { base.contextLength }
      func commit(_ features: MLXArray) throws { try base.commit(features) }
      func commit(_ features: MLXArray, tokens: [Int]) throws { try base.commit(features, tokens: tokens) }
      func propose(anchor: Int, target: NativeDFlashTarget) throws -> NativeDFlashProposalScores {
        Thread.sleep(forTimeInterval: 0.03)
        return try base.propose(anchor: anchor, target: target)
      }
    }
    let refused = NativeDFlashStartupBenchmark.measure(model: model, configuration: configuration,
      proposals: configuration.proposals) { SlowDrafter(weights: weights) }
    #expect(!refused.isEnabled, "a draft that takes 30 ms per block must lose on this target: \(refused.reason)")
    #expect(refused.plainTokensPerSecond != nil && refused.speculativeTokensPerSecond != nil)
    #expect(refused.speculativeMedianSeconds! > refused.plainMedianSeconds!)
  }

  /// Opt-in: `ORVLET_ENGINE_TEST_QWEN3_0_6B_FOLDER` names a local Qwen3-0.6B folder. A synthetic
  /// DFlash 2 draft with matching geometry (not a released checkpoint) measures the gate on real
  /// target weights; `ORVLET_ENGINE_TEST_DFLASH_GATE_RECEIPT` optionally receives the numbers.
  @Test func realTargetWeightsMeasureTheGateAndFallBack() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN3_0_6B_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_QWEN3_0_6B_FOLDER")
      return
    }
    let directory = URL(fileURLWithPath: folder, isDirectory: true)
    let target = try NativeDFlashDraftPackage.targetShape(directory)
    var config: [String: Any] = [
      "architectures": ["DFlash2DraftModel"], "model_type": "qwen3", "is_causal": false,
      "attention_bias": false, "hidden_act": "silu", "hidden_size": target.hiddenSize,
      "intermediate_size": target.hiddenSize * 2, "num_attention_heads": 8, "num_key_value_heads": 2,
      "head_dim": 128, "num_hidden_layers": 2, "num_target_layers": target.layers,
      "layer_types": ["sliding_attention", "sliding_attention"], "rms_norm_eps": 1e-6,
      "sliding_window": 2048, "use_sliding_window": true, "tie_word_embeddings": false,
      "vocab_size": target.vocabularySize,
      "rope_parameters": ["rope_theta": 1_000_000, "rope_type": "default"],
      "dflash_config": ["block_size": 8, "conv_group_size": 16, "conv_kernel_size": 2,
        "mask_token_id": target.vocabularySize - 1, "selector_rank": 64, "selector_top_k": 16,
        "target_layer_ids": [1, 10, 20]],
    ]
    if target.layers <= 21 { config["dflash_config"] = (config["dflash_config"] as! [String: Any]).merging(
      ["target_layer_ids": [1, max(2, target.layers / 2)]]) { _, new in new } }
    let configuration = try NativeDFlashDraftConfiguration.parse(
      try JSONSerialization.data(withJSONObject: config), target: target)
    let weights = try NativeDFlashDraftWeights(
      arrays: NativeDFlashTests.randomWeights(configuration, seed: 1976), configuration: configuration)
    let container = try await LLMModelFactory.shared.loadContainer(from: directory,
      using: NativeMLXTokenizerLoader())
    let gate = await container.perform { context in
      NativeDFlashStartupBenchmark.measure(model: context.model, weights: weights,
        configuration: configuration, proposals: configuration.proposals)
    }
    print("ROW1976 target=\(folder) verdict=\(gate.verdict.rawValue) reason=\(gate.reason) "
      + "plain=\(gate.plainTokensPerSecond.map { String(format: "%.2f", $0) } ?? "-") tok/s "
      + "dflash=\(gate.speculativeTokensPerSecond.map { String(format: "%.2f", $0) } ?? "-") tok/s")
    #expect(gate.plainTokensPerSecond != nil)
    #expect(gate.speculativeTokensPerSecond != nil)
    if let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_DFLASH_GATE_RECEIPT"] {
      let receipt: [String: Any] = ["target": folder, "draft": "synthetic DFlash2, not a released checkpoint",
        "verdict": gate.verdict.rawValue, "reason": gate.reason,
        "plainTokensPerSecond": gate.plainTokensPerSecond ?? 0,
        "speculativeTokensPerSecond": gate.speculativeTokensPerSecond ?? 0,
        "generatedTokens": gate.generatedTokens, "runs": gate.runs]
      try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
        .write(to: URL(fileURLWithPath: path))
    }
  }
}

extension NativeDFlashStartupGateTests {
  /// Opt-in end-to-end fallback: a real Qwen3-0.6B target with a synthetic DFlash 2 package that
  /// loses the startup benchmark. A request through `EngineModelHost` must produce the same greedy
  /// text as plain decoding and report the draft loaded with no acceptance (it was not served).
  @Test func aLosingDraftFallsBackToPlainDecodeThroughTheEngine() async throws {
    guard let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_QWEN3_0_6B_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_QWEN3_0_6B_FOLDER")
      return
    }
    let targetDirectory = URL(fileURLWithPath: folder, isDirectory: true)
    let shape = try NativeDFlashDraftPackage.targetShape(targetDirectory)
    let draftDirectory = FileManager.default.temporaryDirectory.appendingPathComponent(
      "orvlet-gate-draft-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: draftDirectory, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: draftDirectory) }
    var config: [String: Any] = [
      "architectures": ["DFlash2DraftModel"], "model_type": "qwen3", "is_causal": false,
      "attention_bias": false, "hidden_act": "silu", "hidden_size": shape.hiddenSize,
      "intermediate_size": shape.hiddenSize * 2, "num_attention_heads": 8, "num_key_value_heads": 2,
      "head_dim": 128, "num_hidden_layers": 2, "num_target_layers": shape.layers,
      "layer_types": ["sliding_attention", "sliding_attention"], "rms_norm_eps": 1e-6,
      "sliding_window": 2048, "use_sliding_window": true, "tie_word_embeddings": false,
      "vocab_size": shape.vocabularySize,
      "rope_parameters": ["rope_theta": 1_000_000, "rope_type": "default"],
      "dflash_config": ["block_size": 8, "conv_group_size": 16, "conv_kernel_size": 2,
        "mask_token_id": shape.vocabularySize - 1, "selector_rank": 64, "selector_top_k": 16,
        "target_layer_ids": [1, 10, 20]],
    ]
    let configuration = try NativeDFlashDraftConfiguration.parse(
      try JSONSerialization.data(withJSONObject: config), target: shape)
    let arrays = NativeDFlashTests.randomWeights(configuration, seed: 1976)
    try JSONSerialization.data(withJSONObject: config, options: [.sortedKeys])
      .write(to: draftDirectory.appendingPathComponent("config.json"))
    try MLX.save(arrays: arrays, metadata: ["format": "mlx"],
      url: draftDirectory.appendingPathComponent("model.safetensors"))

    var options = EngineOptions()
    options.home = "/nonexistent"
    options.idleUnloadSeconds = 0
    options.libraryFolders = [.init(id: "target", path: folder), .init(id: "draft", path: draftDirectory.path)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    do {
      let models = await host.models()
      let target = try #require(models.first { $0.kind == "chat" && $0.libraryFolderId == "target" })
      let draft = try #require(models.first { $0.libraryFolderId == "draft" })
      var request = LocalInferenceRequest(messages: [.init(role: .user, content: "Name the first three planets.")],
        tools: [], toolChoice: .none, parallelTools: false, maxTokens: 16, temperature: 0)
      request.thinking = false
      let plain = try await host.complete(model: target.id, request: request)
      var profile = NativeLoadProfile()
      profile.draftModel = draft.id
      _ = try await host.load(target.id, profile: profile)
      let drafted = try await host.complete(model: target.id, request: request)
      let status = await host.status()
      print("ROW1976 end-to-end fallback: plain=\(plain.outputTokens) drafted=\(drafted.outputTokens) "
        + "sameText=\(plain.text == drafted.text) draftModel=\(status.model?.draftModel ?? "-") "
        + "acceptance=\(status.model?.draftAcceptance.map { String($0) } ?? "-")")
      #expect(drafted.text == plain.text)
      #expect(status.model?.draftModel == draft.id)
      #expect(status.model?.draftAcceptance == nil)
      _ = try await host.unload()
    } catch {
      await host.shutdown()
      throw error
    }
    await host.shutdown()
  }
}
