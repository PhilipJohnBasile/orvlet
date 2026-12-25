// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// GGUF performance controls and adaptive draft length
/// (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md). The model tests run only with
/// `ORVLET_ENGINE_TEST_MODEL_HOME` (read-only Hugging Face cache links); nothing is downloaded.
@Suite(.serialized) struct GGUFPerformanceAndAdaptiveDraftTests {
  init() { MetalLibraryAnchor.register }

  static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]

  private func host() -> EngineModelHost? {
    guard let home = Self.home else { return nil }
    var options = EngineOptions()
    options.home = home
    options.idleUnloadSeconds = 0
    return EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
  }

  private func id(_ host: EngineModelHost, _ repository: String) async -> String? {
    await host.models().filter { $0.kind == "chat" }.first { $0.id == repository || $0.id.hasPrefix(repository + "/") }?.id
  }

  private func params(_ json: String) throws -> EngineControl.Params {
    try JSONDecoder().decode(EngineControl.Params.self, from: Data(json.utf8))
  }

  // MARK: - Validation

  @Test func performanceSettingsAreValidatedInLoadsPresetsAndBench() throws {
    let profile = try EngineControl.loadProfile(params(#"{"gpuLayers":12,"cpuThreads":2,"mmap":"off","mlock":true}"#))
    #expect(profile.gpuLayers == 12 && profile.cpuThreads == 2 && profile.mmap == .off && profile.mlock == true)
    #expect(try EngineControl.loadProfile(params(#"{"mmap":"auto","mlock":false}"#)).ggufPerformance.isDefault)
    #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(params(#"{"gpuLayers":-1}"#)) }
    #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(params(#"{"gpuLayers":1025}"#)) }
    #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(params(#"{"cpuThreads":0}"#)) }
    let tooMany = NativeGGUFPerformance.physicalCores + 1
    #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(params(#"{"cpuThreads":\#(tooMany)}"#)) }
    #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(params(#"{"mmap":"sometimes"}"#)) }

    var preset = EngineModelPreset(model: "m")
    preset.gpuLayers = 4; preset.cpuThreads = 1; preset.mmap = "on"; preset.mlock = true
    #expect(preset.problem == nil)
    #expect(preset.profile.ggufPerformance == NativeGGUFPerformance(gpuLayers: 4, cpuThreads: 1, mmap: .on, mlock: true))
    preset.mmap = "never"
    #expect(preset.problem != nil)

    let bench = try EngineBenchCommand.parse(["--model", "m", "--gpu-layers", "8", "--cpu-threads", "2", "--mmap", "off", "--mlock"])
    #expect(bench.gpuLayers == 8 && bench.cpuThreads == 2 && bench.mmap == "off" && bench.mlock)
    #expect(try EngineBenchCommand.parse(["--model", "m", "--gpu-layers", "max"]).gpuLayers == nil)
    #expect(throws: CoreFailure.self) { try EngineBenchCommand.parse(["--model", "m", "--gpu-layers", "most"]) }
  }

  @Test func ggufBatchMicrobatchAsymmetricKVAndMaxImageTokensAreValidatedAndWired() throws {
    let profile = try EngineControl.loadProfile(params(
      #"{"ggufBatchSize":2048,"ggufMicroBatchSize":512,"maxImageTokens":1024,"kvKeyBits":8,"kvValueBits":4}"#))
    #expect(profile.ggufBatchSize == 2048 && profile.ggufMicroBatchSize == 512)
    #expect(profile.maxImageTokens == 1024)
    #expect(profile.kvKeyBits == 8 && profile.kvValueBits == 4)

    let perf = profile.ggufPerformance
    #expect(perf.batchTokens == 2048 && perf.microBatchTokens == 512)
    #expect(!perf.isDefault && !perf.isDefaultExceptGPULayers)
    let native = perf.nativeOptions
    #expect(native.batch_tokens == 2048 && native.micro_batch_tokens == 512)
    #expect(native.kv_type_k == 8 && native.kv_type_v == 4)

    // Boundary and invalid values are rejected.
    for invalidJSON in [
      #"{"ggufBatchSize":16}"#,
      #"{"ggufBatchSize":16384}"#,
      #"{"ggufMicroBatchSize":16}"#,
      #"{"ggufMicroBatchSize":8192}"#,
      #"{"ggufBatchSize":256,"ggufMicroBatchSize":512}"#,
      #"{"maxImageTokens":32}"#,
      #"{"maxImageTokens":32768}"#,
    ] {
      #expect(throws: CoreFailure.self, "Expected invalid_input for \(invalidJSON)") {
        try EngineControl.loadProfile(params(invalidJSON))
      }
    }

    // Preset validation mirrors load profile validation.
    var preset = EngineModelPreset(model: "m")
    preset.ggufBatchSize = 1024; preset.ggufMicroBatchSize = 256; preset.maxImageTokens = 1024
    #expect(preset.problem == nil)
    #expect(preset.profile.ggufBatchSize == 1024 && preset.profile.ggufMicroBatchSize == 256 && preset.profile.maxImageTokens == 1024)
    preset.ggufMicroBatchSize = 2048
    #expect(preset.problem != nil, "micro-batch exceeding batch must fail preset validation")

    // LocalModelServer & LocalAPIRequest accept max_image_tokens cleanly.
    #expect(LocalModelServer.knownChatFields.contains("max_image_tokens"))
    let chatData = Data(#"{"model":"m","messages":[{"role":"user","content":"OCR"}],"max_image_tokens":1024}"#.utf8)
    let parsedChat = try LocalAPIRequest(body: chatData, anthropic: false)
    #expect(parsedChat.inference.maxImageTokens == 1024)
    let badChatData = Data(#"{"model":"m","messages":[{"role":"user","content":"OCR"}],"max_image_tokens":16}"#.utf8)
    #expect(throws: LocalAPIInputError.self) { _ = try LocalAPIRequest(body: badChatData, anthropic: false) }
  }

  @Test func draftCutoffSettingsAreValidated() throws {
    let profile = try EngineControl.loadProfile(params(
      #"{"draftModel":"d","draftTokens":5,"draftMinContinueProbability":0.4,"draftMinTokens":2}"#))
    #expect(profile.draftCutoff == NativeDraftCutoff(minContinueProbability: 0.4, minTokens: 2))
    #expect(try EngineControl.loadProfile(params(#"{"draftModel":"d","draftMinContinueProbability":0.5}"#)).draftCutoff?.minTokens == 1)
    #expect(try EngineControl.loadProfile(params(#"{"draftModel":"d"}"#)).draftCutoff == nil)
    #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(params(#"{"draftMinContinueProbability":0.5}"#)) }
    #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(params(#"{"draftModel":"d","draftMinContinueProbability":1.0}"#)) }
    #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(params(#"{"draftModel":"d","draftMinContinueProbability":0}"#)) }
    #expect(throws: CoreFailure.self) {
      try EngineControl.loadProfile(params(#"{"draftModel":"d","draftTokens":2,"draftMinTokens":3}"#))
    }
    var preset = EngineModelPreset(model: "m")
    preset.draftMinContinueProbability = 0.5
    #expect(preset.problem != nil, "a cut-off needs a draft model")
    preset.draftModel = "d"
    #expect(preset.problem == nil)
    #expect(preset.profile.draftCutoff == NativeDraftCutoff(minContinueProbability: 0.5, minTokens: 1))
    #expect(try EngineBenchCommand.parse(["--model", "m", "--draft", "d", "--draft-min-probability", "0.6",
      "--draft-min-tokens", "0"]).draftMinContinueProbability == 0.6)
  }

  @Test func theCutoffDecisionHonoursTheMinimum() {
    let cutoff = NativeDraftCutoff(minContinueProbability: 0.5, minTokens: 2)
    #expect(cutoff.continues(proposed: 0, probability: 0.01))
    #expect(cutoff.continues(proposed: 1, probability: 0.01))
    #expect(!cutoff.continues(proposed: 2, probability: 0.49))
    #expect(cutoff.continues(proposed: 2, probability: 0.5))
    let none = NativeDraftCutoff(minContinueProbability: 0.9, minTokens: 0)
    #expect(!none.continues(proposed: 0, probability: 0.2), "an empty draft is a plain decode step")
  }

  // MARK: - Pricing

  @Test func partialOffloadSplitsWeightsByLayer() {
    let weights: UInt64 = 16 << 30
    func split(_ blockCount: Int, _ gpuLayers: Int?) -> [UInt64] {
      let value = NativeGGUFPerformance.split(weightsBytes: weights, blockCount: blockCount, gpuLayers: gpuLayers)
      return [value.gpu, value.host]
    }
    #expect(split(32, nil) == [weights, 0])
    #expect(split(32, 32) == [weights, 0])
    #expect(split(32, 40) == [weights, 0])
    #expect(split(32, 0) == [0, weights])
    #expect(split(32, 8) == [4 << 30, 12 << 30])
    #expect(split(0, 8) == [weights, 0], "without a layer count everything is Metal-side")
    let huge = NativeGGUFPerformance.split(weightsBytes: .max, blockCount: 3, gpuLayers: 2)
    #expect(huge.host == UInt64.max - huge.gpu && huge.gpu > 0, "no overflow")
  }

  @Test func theGovernorPricesHostLayersOutsideTheMetalBudget() throws {
    // 32 GiB Mac whose Metal working set is 16 GiB: Metal budget 16 GiB, RAM budget 28 GiB.
    let budget = NativeMemoryBudget(physical: 32 << 30, recommended: 16 << 30)
    let governor = EngineGovernor(budget: budget, observeSystem: false, systemAvailable: { nil })
    #expect(governor.hostBudgetBytes == 28 << 30)
    // A 24 GiB model fully on Metal does not fit the 16 GiB working set...
    #expect(throws: CoreFailure.self) { try governor.reserveModelMemory(NativeMemoryEstimate(weightsBytes: 24 << 30), job: "a") }
    // ...but with half its layers on the CPU it does: 12 GiB Metal-side, 12 GiB host.
    let split = NativeGGUFPerformance.split(weightsBytes: 24 << 30, blockCount: 32, gpuLayers: 16)
    let lease = try governor.reserveModelMemory(
      NativeMemoryEstimate(weightsBytes: split.gpu, hostBytes: split.host), job: "b")
    #expect(lease.bytes == 12 << 30 && lease.hostBytes == 12 << 30)
    #expect(governor.reservedBytes == 12 << 30 && governor.reservedHostBytes == 12 << 30)
    // RAM is shared: 4 GiB of the 28 GiB remain, whichever side asks.
    #expect(throws: CoreFailure.self) {
      try governor.reserveModelMemory(NativeMemoryEstimate(hostBytes: 5 << 30), job: "c")
    }
    #expect(throws: CoreFailure.self) {
      try governor.reserveModelMemory(NativeMemoryEstimate(weightsBytes: 1 << 30, hostBytes: 4 << 30), job: "d")
    }
    let small = try governor.reserveModelMemory(NativeMemoryEstimate(hostBytes: 3 << 30), job: "e")
    // 1 GiB of RAM is left (Metal 12 + host 15 of 28): a Metal-only reservation still fits it...
    let metal = try governor.reserveModelMemory(NativeMemoryEstimate(weightsBytes: 1 << 30), job: "f")
    // ...but no more, although the Metal budget alone (3 GiB left) would admit it.
    #expect(throws: CoreFailure.self) {
      try governor.reserveModelMemory(NativeMemoryEstimate(weightsBytes: 1 << 30), job: "g")
    }
    withExtendedLifetime((small, metal)) {}
    withExtendedLifetime(lease) {}
    // Released leases free both sides.
    let empty = EngineGovernor(budget: budget, observeSystem: false, systemAvailable: { nil })
    do {
      let temporary = try empty.reserveModelMemory(NativeMemoryEstimate(weightsBytes: 1 << 30, hostBytes: 2 << 30), job: "h")
      #expect(empty.reservedHostBytes == 2 << 30)
      withExtendedLifetime(temporary) {}
    }
    #expect(empty.reservedBytes == 0 && empty.reservedHostBytes == 0)
  }

  @Test func theGovernorStillChecksWhatMacOSCanHandOut() {
    let budget = NativeMemoryBudget(physical: 64 << 30, recommended: 48 << 30)
    let governor = EngineGovernor(budget: budget, observeSystem: false, systemAvailable: { 6 << 30 })
    #expect(throws: CoreFailure.self) {
      try governor.reserveModelMemory(NativeMemoryEstimate(weightsBytes: 2 << 30, hostBytes: 5 << 30), job: "a")
    }
  }

  // MARK: - Real GGUF

  @Test func ggufLoadsWithPartialOffloadThreadsAndMappingAndBenchmarks() async throws {
    guard let host = host(), let model = await id(host, "bartowski/Llama-3.2-1B-Instruct-GGUF") else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with the Llama 3.2 1B GGUF"); return
    }
    let request = LocalInferenceRequest(messages: [.init(role: .user, content: "What is the capital of France? One word.")],
      tools: [], toolChoice: .none, parallelTools: false, maxTokens: 8, temperature: 0)
    var settings = EngineBenchmark.Settings()
    settings.promptTokens = 512; settings.maxTokens = 64; settings.runs = 2
    let threads = min(4, NativeGGUFPerformance.physicalCores)
    let cases: [(String, NativeLoadProfile)] = [
      ("all layers (default)", NativeLoadProfile(context: .tokens(4096))),
      ("8 of 16 layers", { var p = NativeLoadProfile(context: .tokens(4096)); p.gpuLayers = 8; p.cpuThreads = threads; return p }()),
      ("CPU only", { var p = NativeLoadProfile(context: .tokens(4096)); p.gpuLayers = 0; p.cpuThreads = threads; return p }()),
      ("mmap off", { var p = NativeLoadProfile(context: .tokens(4096)); p.mmap = .off; return p }()),
      ("mmap on + mlock", { var p = NativeLoadProfile(context: .tokens(4096)); p.mmap = .on; p.mlock = true; return p }()),
    ]
    var reference: String?
    for (label, profile) in cases {
      let status = try await host.load(model, profile: profile)
      let loaded = try #require(status.model)
      #expect(loaded.layerCount == 16, "\(label): \(String(describing: loaded.layerCount))")
      #expect(loaded.offloadedLayers == min(profile.gpuLayers ?? 16, 16), "\(label)")
      #expect(loaded.gpuLayers == profile.gpuLayers)
      #expect(loaded.cpuThreads == (profile.cpuThreads ?? min(8, ProcessInfo.processInfo.processorCount)), "\(label)")
      #expect(loaded.mmap == (profile.mmap ?? .auto).rawValue && loaded.mlock == (profile.mlock ?? false))
      let reserved = await host.status().memory
      if let layers = profile.gpuLayers, layers < 16 {
        #expect((reserved.reservedHostBytes ?? 0) > 0, "\(label): host layers are priced as host memory")
      } else {
        #expect(reserved.reservedHostBytes == nil, "\(label)")
      }
      let answer = try await host.complete(model: model, request: request).text
      #expect(answer.lowercased().contains("paris"), "\(label): \(answer)")
      if label == "all layers (default)" { reference = answer }
      let receipt = try await EngineBenchmark.run(host: host, model: model, settings: settings)
      #expect(receipt.model.gpuLayers == profile.gpuLayers && receipt.model.offloadedLayers == loaded.offloadedLayers)
      #expect(receipt.model.mmap == loaded.mmap && receipt.model.cpuThreads == loaded.cpuThreads)
      print("[bionic-gguf-perf] \(label): offloaded \(loaded.offloadedLayers ?? -1)/\(loaded.layerCount ?? -1), "
        + "threads \(loaded.cpuThreads ?? -1), TTFT \(receipt.summary.medianTimeToFirstTokenMs) ms, "
        + "prompt \(receipt.summary.medianPromptTokensPerSecond.map { "\($0)" } ?? "-") tok/s, "
        + "generation \(receipt.summary.medianGenerationTokensPerSecond.map { "\($0)" } ?? "-") tok/s, "
        + "reserved Metal \(reserved.reservedBytes) host \(reserved.reservedHostBytes ?? 0), answer \(answer)")
    }
    #expect(reference != nil)
    // A changed setting reloads the model with it.
    var partial = NativeLoadProfile(context: .tokens(4096)); partial.gpuLayers = 8
    #expect(try await host.load(model, profile: partial).model?.offloadedLayers == 8)
    partial.gpuLayers = 4
    let reloaded = try await host.load(model, profile: partial).model
    #expect(reloaded?.offloadedLayers == 4)
    await host.shutdown()
  }

  @Test func mlxRefusesGGUFPerformanceSettings() async throws {
    guard let host = host(), let model = await id(host, "mlx-community/Qwen3-0.6B-4bit") else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with Qwen3-0.6B-4bit"); return
    }
    var profile = NativeLoadProfile(context: .tokens(2048)); profile.gpuLayers = 4
    await #expect(throws: CoreFailure.self) { _ = try await host.load(model, profile: profile) }
    profile = NativeLoadProfile(context: .tokens(2048)); profile.mlock = true
    await #expect(throws: CoreFailure.self) { _ = try await host.load(model, profile: profile) }
    await host.shutdown()
  }

  // MARK: - Real adaptive draft

  @Test func adaptiveDraftKeepsGreedyOutputAndReportsTheMeanLength() async throws {
    guard let host = host(), let main = await id(host, "mlx-community/Qwen3-8B-4bit"),
      let draft = await id(host, "mlx-community/Qwen3-0.6B-4bit") else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with Qwen3-8B-4bit and Qwen3-0.6B-4bit"); return
    }
    let prompts = [
      "Repeat the word red twenty times, separated by single spaces, and nothing else. /no_think",
      "Write a Python function that returns the n-th Fibonacci number, with a docstring. /no_think",
      "Describe a quiet harbour town at dawn in three sentences. /no_think",
    ]
    func request(_ text: String) -> LocalInferenceRequest {
      LocalInferenceRequest(messages: [.init(role: .user, content: text)], tools: [], toolChoice: .none,
        parallelTools: false, maxTokens: 96, temperature: 0)
    }
    _ = try await host.load(main, profile: NativeLoadProfile(context: .tokens(4096)))
    var reference: [String] = []
    for prompt in prompts { reference.append(try await host.complete(model: main, request: request(prompt)).text) }

    var settings = EngineBenchmark.Settings()
    settings.promptTokens = 256; settings.maxTokens = 128; settings.runs = 2; settings.task = "copy"
    let variants: [(String, Double?, Int?)] = [("fixed 6", nil, nil), ("cut-off 0.3", 0.3, 1), ("cut-off 0.6", 0.6, 1),
      ("cut-off 0.9", 0.9, 0)]
    for (label, probability, minimum) in variants {
      var profile = NativeLoadProfile(context: .tokens(4096))
      profile.draftModel = draft; profile.draftTokens = 6
      profile.draftMinContinueProbability = probability; profile.draftMinTokens = minimum
      let status = try await host.load(main, profile: profile)
      #expect(status.model?.draftModel == draft)
      #expect(status.model?.draftMinContinueProbability == probability, "\(label)")
      for (index, prompt) in prompts.enumerated() {
        let text = try await host.complete(model: main, request: request(prompt)).text
        #expect(text == reference[index], "\(label): a draft never changes the greedy answer (prompt \(index))")
      }
      let mean = try #require(await host.status().model?.draftMeanTokens, "\(label): mean draft length")
      #expect(mean > 0, "\(label): \(mean)")
      if probability != nil { #expect(mean <= 6.0001, "\(label): an adaptive draft never exceeds the maximum, got \(mean)") }
      let receipt = try await EngineBenchmark.run(host: host, model: main, settings: settings)
      #expect(receipt.model.draftMinContinueProbability == probability)
      let after = await host.status().model
      print("[bionic-adaptive-draft] \(label): mean draft \(after?.draftMeanTokens ?? -1) tokens/round, "
        + "acceptance \(after?.draftAcceptance ?? -1), TTFT \(receipt.summary.medianTimeToFirstTokenMs) ms, "
        + "generation \(receipt.summary.medianGenerationTokensPerSecond.map { "\($0)" } ?? "-") tok/s")
    }
    await host.shutdown()
  }
}
