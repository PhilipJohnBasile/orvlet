// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation
import Testing
@testable import OrvletEngine

/// Installed assets only. Root coordinates these separately from pure protocol tests.
@Suite(.serialized) struct ContextExpansionModelTests {
  init() { MetalLibraryAnchor.register }
  private func host(_ governor: EngineGovernor = EngineGovernor(observeSystem: false)) -> EngineModelHost? {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else { return nil }
    var options = EngineOptions(); options.home = home
    return EngineModelHost(governor: governor, options: options)
  }
  private func model(_ host: EngineModelHost) async -> String? {
    await host.models().first { $0.kind == "chat" && $0.id.hasPrefix("bartowski/Llama-3.2-1B-Instruct-GGUF") }?.id
  }

  @Test func automaticGGUFGrowsAndAdmitsAPromptBeyondItsInitialWindow() async throws {
    guard let host = host(), let id = await model(host) else { print("skipped: installed Llama 3.2 1B GGUF required"); return }
    let initial = try await host.load(id)
    #expect(initial.model?.contextTokens == 32768)
    let expanded = try await host.admitContext(.init(model: id, requiredContextTokens: 60000))
    #expect(expanded.outcome == "expanded" && expanded.contextTokens == 65536)
    #expect((try await host.admitContext(.init(model: id, requiredContextTokens: 60000))).outcome == "unchanged")
    let text = "Remember the animal in this list. " + String(repeating: "The red fox runs across the green field. ", count: 4000)
      + "What animal appears in the list? Reply in one word."
    let answer = try await host.complete(model: id, messages: [.init(role: .user, content: text)], maxTokens: 16, temperature: 0)
    #expect(answer.promptTokens > 32768 && answer.promptTokens < 65536)
    #expect(answer.contextShift == nil)
    #expect(!answer.text.isEmpty)
    #expect(await host.status().model?.requestedContextTokens == nil)
    print("row601 GGUF: initial=32768 expanded=\(expanded.contextTokens) trained=\(expanded.trainedContextTokens) prompt=\(answer.promptTokens) output=\(answer.outputTokens)")
    await host.shutdown()
  }

  @Test func explicitCapsAndMemoryRefusalLeaveTheExistingModelUsable() async throws {
    let available = AvailableMemory()
    guard let host = host(EngineGovernor(observeSystem: false, systemAvailable: { available.read() })),
      let id = await model(host) else { print("skipped: installed Llama 3.2 1B GGUF required"); return }
    _ = try await host.load(id, profile: .init(context: .tokens(512)))
    let capped = try await host.admitContext(.init(model: id, requiredContextTokens: 1024))
    #expect(capped.outcome == "refused" && capped.contextTokens == 512)
    _ = try await host.load(id)
    var preset = EngineModelPreset(model: id, alias: "small-context"); preset.contextTokens = 512
    var options = await host.options; options.presets = [preset]
    try await host.configure(options)
    await #expect(throws: EngineAPIFailure.self) {
      try await host.admitContext(.init(model: "small-context", requiredContextTokens: 256))
    }
    #expect(await host.status().model?.contextTokens == 32768)
    _ = try await host.prepare(model: id, alias: "small-context")
    await host.finishRequest()
    let presetCap = try await host.admitContext(.init(model: "small-context", requiredContextTokens: 1024))
    #expect(presetCap.outcome == "refused" && presetCap.contextTokens == 512)
    _ = try await host.load(id)
    available.set(1)
    let refused = try await host.admitContext(.init(model: id, requiredContextTokens: 60000))
    #expect(refused.outcome == "refused" && refused.contextTokens == 32768)
    #expect(await host.status().model?.contextTokens == 32768)
    available.set(64 << 30)
    let answer = try await host.complete(model: id, messages: [.init(role: .user, content: "Say hello.")], maxTokens: 16, temperature: 0)
    #expect(!answer.text.isEmpty)
    await host.shutdown()
  }

  @Test func batchReplacementRefusalPreservesOriginalSlotsAndConcurrentRequestsCoalesce() async throws {
    let available = AvailableMemory()
    guard let host = host(EngineGovernor(observeSystem: false, systemAvailable: { available.read() })),
      let id = await model(host) else { print("skipped: installed Llama 3.2 1B GGUF required"); return }
    _ = try await host.load(id, profile: .init(parallel: 2))
    available.set(1)
    let refused = try await host.admitContext(.init(model: id, requiredContextTokens: 60000))
    #expect(refused.outcome == "refused")
    #expect(await host.status().model?.contextTokens == 32768)
    #expect(await host.status().model?.parallel == 2)
    available.set(64 << 30)
    async let first = host.admitContext(.init(model: id, requiredContextTokens: 60000))
    async let second = host.admitContext(.init(model: id, requiredContextTokens: 60000))
    let outcomes = try await [first, second]
    #expect(outcomes.filter { $0.outcome == "expanded" }.count == 1)
    #expect(outcomes.allSatisfy { $0.contextTokens == 65536 })
    #expect(await host.status().model?.parallel == 2)
    await host.shutdown()
  }

  @Test func automaticMLXGrowsAfterMemoryBecomesAvailable() async throws {
    let governor = EngineGovernor(observeSystem: false)
    guard let host = host(governor),
      let entry = await host.models().first(where: { $0.id == "mlx-community/Qwen3-0.6B-4bit" }) else {
      print("skipped: installed Qwen3 0.6B MLX required"); return
    }
    let inspected = try await LocalMLXModel.inspect(entry.location)
    let cache = try #require(inspected.cacheGeometry).cost(.float16)
    // An isolated governor budget models competing residency; no process-wide setting changes.
    governor.configureWiredLimit(bytes: inspected.weightsBytes + (512 << 20)
      + NativeTurnAdmissionPlan.workingBytes + (try cache.bytes(tokens: 8192)))
    let initial = try await host.load(entry.id)
    #expect(initial.model?.contextTokens == 8192)
    governor.configureWiredLimit(bytes: nil)
    let expanded = try await host.admitContext(.init(model: entry.id, requiredContextTokens: 12000))
    #expect(expanded.outcome == "expanded" && expanded.contextTokens == 16384)
    #expect(expanded.trainedContextTokens == 40960)
    let text = String(repeating: "The red fox runs across the green field. ", count: 1000)
      + "What animal appears in the list? Reply in one word."
    let answer = try await host.complete(model: entry.id, messages: [.init(role: .user, content: text)], maxTokens: 16, temperature: 0)
    #expect(answer.promptTokens > 8192 && answer.promptTokens < 16384)
    #expect(!answer.text.isEmpty)
    #expect(await host.status().model?.requestedContextTokens == nil)
    print("row601 MLX: initial=8192 expanded=\(expanded.contextTokens) trained=\(expanded.trainedContextTokens) prompt=\(answer.promptTokens) output=\(answer.outputTokens)")
    await host.shutdown()
  }
}

private final class AvailableMemory: @unchecked Sendable {
  private let lock = NSLock()
  private var bytes: UInt64 = 64 << 30
  func set(_ value: UInt64) { lock.withLock { bytes = value } }
  func read() -> UInt64 { lock.withLock { bytes } }
}
