// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The flash-attention load setting (specs/orvlet-engine-runtime-parity.md, "Flash attention").
/// The model tests run only with `ORVLET_ENGINE_TEST_MODEL_HOME` (read-only Hugging Face cache links).
@Suite(.serialized) struct FlashAttentionModelTests {
  init() { MetalLibraryAnchor.register }

  static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]

  private func host() -> EngineModelHost? {
    guard let home = Self.home else { return nil }
    var options = EngineOptions()
    options.home = home
    return EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
  }

  private func id(_ host: EngineModelHost, _ repository: String) async -> String? {
    await host.models().filter { $0.kind == "chat" }.first { $0.id == repository || $0.id.hasPrefix(repository + "/") }?.id
  }

  private func params(_ json: String) throws -> EngineControl.Params {
    try JSONDecoder().decode(EngineControl.Params.self, from: Data(json.utf8))
  }

  @Test func theSettingIsValidatedInLoadsPresetsAndTheBenchCommand() throws {
    #expect(try EngineControl.loadProfile(params(#"{"flashAttention":"off"}"#)).flashAttention == .off)
    #expect(try EngineControl.loadProfile(params(#"{"flashAttention":"auto"}"#)).flashAttention == nil)
    #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(params(#"{"flashAttention":"fast"}"#)) }
    var preset = EngineModelPreset(model: "m")
    preset.flashAttention = "on"
    #expect(preset.profile.flashAttention == .on)
    preset.flashAttention = "maybe"
    #expect(preset.problem != nil)
    #expect(try EngineBenchCommand.parse(["--model", "m", "--flash-attention", "off"]).flashAttention == "off")
    #expect(try EngineBenchCommand.parse(["--model", "m", "--flash-attention", "compare"]).flashAttention == "compare")
    #expect(throws: CoreFailure.self) { try EngineBenchCommand.parse(["--model", "m", "--flash-attention", "fast"]) }
  }

  /// The probe's node counts name the kernel (specs/metal-flash-attention-toggle.md).
  @Test func theProbeClassifiesTheExecutedKernel() {
    func kernel(_ fused: Int, _ metal: Int, _ cpu: Int, recurrent: Bool = false) -> String? {
      NativeAttentionKernel(probe: ["fusedNodes": fused, "metalNodes": metal, "cpuNodes": cpu, "otherNodes": fused - metal - cpu,
        "headDim": 64, "recurrent": recurrent])?.kernel
    }
    #expect(kernel(16, 16, 0) == "metal")
    #expect(kernel(16, 0, 16) == "cpu")
    #expect(kernel(16, 8, 8) == "mixed")
    #expect(kernel(0, 0, 0) == "unfused")
    #expect(kernel(0, 0, 0, recurrent: true) == "none")
    #expect(NativeAttentionKernel(probe: ["fusedNodes": 1]) == nil)
    // Whether Metal supports the fused nodes names the reason a CPU kernel ran.
    func supported(_ fused: Int, capable: Int?) -> Bool? {
      var probe: [String: Any] = ["fusedNodes": fused, "metalNodes": 0, "cpuNodes": fused, "headDim": 64]
      if let capable { probe["metalCapableNodes"] = capable }
      return NativeAttentionKernel(probe: probe)?.metalSupported
    }
    #expect(supported(16, capable: 16) == true)
    #expect(supported(16, capable: 0) == false)
    #expect(supported(16, capable: 8) == false)
    #expect(supported(16, capable: -1) == nil)
    #expect(supported(16, capable: nil) == nil)
    #expect(supported(0, capable: 0) == nil)
    #expect(supported(16, capable: 17) == nil)
    // Partial support keeps its count, so it is never reported as "no Metal kernel" (row 1105 g1).
    func capable(_ fused: Int, metal: Int = 0, cpu: Int? = nil, capable: Int?) -> NativeAttentionKernel? {
      var probe: [String: Any] = ["fusedNodes": fused, "metalNodes": metal, "cpuNodes": cpu ?? fused - metal, "headDim": 64]
      if let capable { probe["metalCapableNodes"] = capable }
      return NativeAttentionKernel(probe: probe)
    }
    #expect(capable(16, capable: 8)?.metalCapableNodes == 8)
    #expect(capable(16, capable: 8)?.kernel == "cpu")
    let mixed = capable(16, metal: 8, capable: 8)
    #expect(mixed?.kernel == "mixed")
    #expect(mixed?.metalSupported == false)
    #expect(mixed?.metalCapableNodes == 8)
    #expect(capable(16, capable: 0)?.metalCapableNodes == 0)
    #expect(capable(16, capable: 16)?.metalCapableNodes == 16)
    #expect(capable(16, capable: nil)?.metalCapableNodes == nil)
    #expect(capable(16, capable: -1)?.metalCapableNodes == nil)
    // The field round-trips through the receipt JSON, and receipts without it still decode.
    let partial = NativeAttentionKernel(kernel: "cpu", fusedNodes: 16, headDim: 64, metalSupported: false, metalCapableNodes: 8)
    let encoded = try? JSONEncoder().encode(partial)
    #expect(encoded.flatMap { try? JSONDecoder().decode(NativeAttentionKernel.self, from: $0) } == partial)
    let older = #"{"kernel":"cpu","fusedNodes":5,"headDim":8,"metalSupported":false}"#
    #expect((try? JSONDecoder().decode(NativeAttentionKernel.self, from: Data(older.utf8)))?.metalCapableNodes == nil)
    #expect(EngineFlashAttentionComparison.matchingPrefix([1, 2, 3, 4], [1, 2, 9]) == 2)
    #expect(EngineFlashAttentionComparison.matchingPrefix(Array("Paris."), Array("Paris!")) == 5)
    #expect(EngineFlashAttentionComparison.matchingPrefix([Int](), [1]) == 0)
  }

  @Test func ggufLoadsWithEachSettingAndBenchmarksNameIt() async throws {
    guard let host = host(), let model = await id(host, "bartowski/Llama-3.2-1B-Instruct-GGUF") else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with the Llama 3.2 1B GGUF"); return
    }
    let request = LocalInferenceRequest(messages: [.init(role: .user, content: "What is the capital of France? One word.")],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: 8, temperature: 0)
    var settings = EngineBenchmark.Settings()
    settings.promptTokens = 512; settings.maxTokens = 64; settings.runs = 2
    for mode in NativeFlashAttention.allCases {
      let status = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096), flashAttention: mode == .auto ? nil : mode))
      #expect(status.model?.flashAttention == mode.rawValue)
      // On Apple Silicon Metal supports this model's 64-wide heads: on and auto run fused Metal flash
      // attention, off the unfused path.
      let kernel = status.model?.attentionKernel
      #expect(kernel?.kernel == (mode == .off ? "unfused" : "metal"), "\(mode): \(String(describing: kernel))")
      #expect(kernel?.headDim == 64)
      let answer = try await host.complete(model: model, request: request).text
      #expect(answer.lowercased().contains("paris"), "\(mode): \(answer)")
      let receipt = try await EngineBenchmark.run(host: host, model: model, settings: settings)
      #expect(receipt.model.flashAttention == mode.rawValue)
      #expect(receipt.model.attentionKernel == kernel)
      #expect((receipt.summary.peakProcessFootprintBytes ?? 0) > 0)
      #expect(receipt.machine.gpuFamily?.hasPrefix("apple") == true)
      print("flash attention \(mode.rawValue): time to first token \(receipt.summary.medianTimeToFirstTokenMs) ms, "
        + "prompt \(receipt.summary.medianPromptTokensPerSecond.map { "\($0)" } ?? "-") tok/s, generation \(receipt.summary.medianGenerationTokensPerSecond.map { "\($0)" } ?? "-") tok/s")
    }
    // The batched context takes the setting too.
    let batched = try await host.load(model, profile: NativeLoadProfile(context: .tokens(2048), parallel: 2, flashAttention: .off))
    #expect(batched.model?.flashAttention == "off" && batched.batching?.slots == 2)
    #expect(try await host.complete(model: model, request: request).text.lowercased().contains("paris"))
    await host.shutdown()
  }

  /// The one-command comparison another Mac repeats: every setting loads, the kernel is the observed
  /// one, and greedy output is checked against the unfused reference.
  @Test func ggufComparisonReportsKernelCorrectnessMemoryAndSpeed() async throws {
    guard let host = host(), let model = await id(host, "bartowski/Llama-3.2-1B-Instruct-GGUF") else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with the Llama 3.2 1B GGUF"); return
    }
    var settings = EngineBenchmark.Settings()
    settings.promptTokens = 2048; settings.maxTokens = 64; settings.runs = 2
    let receipt = try await EngineFlashAttentionComparison.run(host: host, model: model,
      base: NativeLoadProfile(context: .tokens(8192)), settings: settings)
    #expect(receipt.reference == "off")
    #expect(receipt.modes.map(\.flashAttention) == ["off", "on", "auto"])
    #expect(receipt.modes.allSatisfy { $0.accepted })
    #expect(receipt.modes.map { $0.attentionKernel?.kernel } == ["unfused", "metal", "metal"])
    #expect(receipt.modes.map { $0.attentionKernel?.metalSupported } == [nil, true, true])
    #expect(receipt.modes.map { $0.attentionKernel?.metalCapableNodes } == [nil, 16, 16])
    for mode in receipt.modes {
      #expect((mode.outputTokens ?? 0) > 0)
      #expect((mode.benchmark?.peakProcessFootprintBytes ?? 0) > 0)
    }
    print("comparison receipt:\n" + String(decoding: try EngineFlashAttentionComparison.encoded(receipt), as: UTF8.self))
    await host.shutdown()
  }

  /// A head size Metal's flash-attention kernel does not support (8, in the 260K-parameter
  /// TinyStories llama): auto resolves to the unfused path, on still runs flash attention but on the
  /// CPU backend, and every setting answers.
  @Test func unsupportedMetalHeadSizeIsReportedNotHidden() async throws {
    guard let host = host(), let model = await id(host, "lmstudio/ggml-org/tinyllamas-stories260K-chatml-GGUF") else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with ggml-org/tinyllamas-stories260K-chatml-GGUF (see the row 1105 receipt)"); return
    }
    var settings = EngineBenchmark.Settings()
    settings.promptTokens = 128; settings.maxTokens = 32; settings.runs = 2
    let receipt = try await EngineFlashAttentionComparison.run(host: host, model: model,
      base: NativeLoadProfile(context: .tokens(512)), settings: settings)
    #expect(receipt.modes.allSatisfy { $0.accepted })
    #expect(receipt.modes.map { $0.attentionKernel?.kernel } == ["unfused", "cpu", "unfused"])
    #expect(receipt.modes.allSatisfy { $0.attentionKernel?.headDim == 8 })
    // The CPU kernel is there because Metal has none for head size 8, not because of placement.
    #expect(receipt.modes.map { $0.attentionKernel?.metalSupported } == [nil, false, nil])
    #expect(receipt.modes.map { $0.attentionKernel?.metalCapableNodes } == [nil, 0, nil])
    #expect(receipt.modes.allSatisfy { ($0.outputTokens ?? 0) > 0 })
    print("unsupported comparison receipt:\n" + String(decoding: try EngineFlashAttentionComparison.encoded(receipt), as: UTF8.self))
    await host.shutdown()
  }

  /// Attention the user placed on the CPU (no layers on Metal) runs the CPU kernel although Metal
  /// supports the head size; the reason must not claim a missing Metal kernel.
  @Test func cpuPlacementIsNotReportedAsAMissingMetalKernel() async throws {
    guard let host = host(), let model = await id(host, "bartowski/Llama-3.2-1B-Instruct-GGUF") else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with the Llama 3.2 1B GGUF"); return
    }
    var profile = NativeLoadProfile(context: .tokens(2048), flashAttention: .on)
    profile.gpuLayers = 0
    let status = try await host.load(model, profile: profile)
    let kernel = status.model?.attentionKernel
    #expect(kernel?.kernel == "cpu", "\(String(describing: kernel))")
    #expect(kernel?.headDim == 64)
    #expect(kernel?.metalSupported == true)
    #expect(kernel?.metalCapableNodes == kernel?.fusedNodes)
    await host.shutdown()
  }

  @Test func mlxRefusesOffAndLoadsWithOn() async throws {
    guard let host = host(), let model = await id(host, "mlx-community/Qwen3-0.6B-4bit") else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with Qwen3-0.6B-4bit"); return
    }
    await #expect(throws: CoreFailure.self) { _ = try await host.load(model, profile: NativeLoadProfile(flashAttention: .off)) }
    let status = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096), flashAttention: .on))
    #expect(status.model?.flashAttention == "on")
    // The kernel probe is GGUF only; MLX does not claim one.
    #expect(status.model?.attentionKernel == nil)
    var settings = EngineBenchmark.Settings()
    settings.promptTokens = 128; settings.maxTokens = 16; settings.runs = 1
    let receipt = try await EngineFlashAttentionComparison.run(host: host, model: model,
      base: NativeLoadProfile(context: .tokens(4096)), settings: settings)
    #expect(receipt.modes.first?.flashAttention == "off" && receipt.modes.first?.accepted == false)
    #expect(receipt.modes.first?.error?.contains("GGUF models only") == true)
    #expect(receipt.reference == "on" && receipt.modes.dropFirst().allSatisfy { $0.accepted })
    await host.shutdown()
  }
}
