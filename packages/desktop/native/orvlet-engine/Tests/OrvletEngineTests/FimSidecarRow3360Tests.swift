// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests for Row 3360 (6x6 M9a): Dual-slot co-resident pinned FIM sidecar
// (`fimSidecar`) alongside primary 26–35B local coding agent (`specs/orvlet-engine.md`, "FIM sidecar slot").
// Runs strictly under `Device.withDefaultDevice(.cpu)` with zero GPU/Metal allocations or model weight loads.

import Darwin
import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct FimSidecarRow3360Tests {
  private let gib: UInt64 = 1 << 30
  private let mib: UInt64 = 1 << 20

  // MARK: - Helpers

  private func makeEntry(id: String, sizeBytes: UInt64) -> EngineCatalogEntry {
    EngineCatalogEntry(
      id: id,
      name: id,
      source: "orvlet",
      format: "mlx",
      path: "/tmp/synthetic-row3360/\(id)",
      sizeBytes: Int64(sizeBytes),
      quantization: "4bit",
      kind: "chat",
      readiness: "ready",
      contextTokens: 32_768,
      extendedContextTokens: nil,
      repository: nil,
      license: nil,
      capabilities: ["text", "tools"]
    )
  }

  private func makeSlot(
    id: String,
    sizeBytes: UInt64,
    governor: EngineGovernor,
    revision: UInt64,
    prefillChunk: Int? = 2048,
    lastUsed: ContinuousClock.Instant = .now,
    residency: EngineSlotResidency = EngineSlotResidency(),
    role: EngineSlotRole = .primary
  ) -> EngineModelSlot {
    var profile = NativeLoadProfile()
    profile.prefillChunk = prefillChunk
    return EngineModelSlot(
      entry: makeEntry(id: id, sizeBytes: sizeBytes),
      engine: NativeMLXEngine(core: governor),
      identity: "synthetic-\(id)",
      at: Date(),
      seconds: 0.01,
      profile: profile,
      callerProfile: profile,
      catalogRevision: revision,
      artifactPath: "/tmp/synthetic-row3360/\(id)",
      draftPath: nil,
      draftFingerprint: nil,
      alias: nil,
      lastUsed: lastUsed,
      idleSince: Date(),
      idleDeadline: nil,
      expiryGeneration: 1,
      activeRequests: 0,
      residency: residency,
      topologySignature: nil,
      role: role
    )
  }

  private func sendFIMRequest(
    _ api: FIMCompletionsAPI,
    body object: [String: Any],
    allowsModelLoad: Bool = true
  ) async throws -> (status: Int, json: [String: Any]) {
    var sockets = [Int32](repeating: -1, count: 2)
    guard socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0 else {
      throw CoreFailure(code: "test_error", message: "socketpair failed")
    }
    defer {
      close(sockets[0])
      close(sockets[1])
    }
    let data = try JSONSerialization.data(withJSONObject: object)
    let outcome = await api.serve(sockets[0], method: "POST", body: data, allowsModelLoad: allowsModelLoad)
    shutdown(sockets[0], SHUT_WR)
    var raw = Data()
    var buffer = [UInt8](repeating: 0, count: 4096)
    while true {
      let n = recv(sockets[1], &buffer, buffer.count, 0)
      if n <= 0 { break }
      raw.append(contentsOf: buffer.prefix(n))
    }
    let text = String(decoding: raw, as: UTF8.self)
    let payload = text.components(separatedBy: "\r\n\r\n").dropFirst().joined(separator: "\r\n\r\n")
    let parsed = (try? JSONSerialization.jsonObject(with: Data(payload.utf8))) as? [String: Any] ?? [:]
    return (outcome.status, parsed)
  }

  private actor StubDualSlotResponder: LocalModelResponding {
    let primaryID: String
    var sidecarID: String?
    var receivedModels: [String] = []
    var receivedFIMFlags: [Bool] = []

    init(primaryID: String, sidecarID: String?) {
      self.primaryID = primaryID
      self.sidecarID = sidecarID
    }

    func setSidecar(_ id: String?) { sidecarID = id }

    func modelIdentifiers() async -> [String] {
      if let sidecarID { return [primaryID, sidecarID] }
      return [primaryID]
    }

    func modelListing() async -> [LocalModelListing] {
      var list = [LocalModelListing(id: primaryID, loaded: true, format: "mlx", contextTokens: 32_768)]
      if let sidecarID {
        list.append(LocalModelListing(id: sidecarID, loaded: true, format: "mlx", contextTokens: 16_384))
      }
      return list
    }

    func fimSidecarModelIdentifier() async -> String? { sidecarID }

    func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws
      -> LocalChatCompletion {
      receivedModels.append(model)
      return LocalChatCompletion(text: "ok", promptTokens: 4, outputTokens: 1, finishReason: "stop")
    }

    func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws
      -> LocalModelStream {
      throw CoreFailure(code: "unsupported", message: "unused")
    }

    func complete(model: String, request: LocalInferenceRequest) async throws -> LocalChatCompletion {
      receivedModels.append(model)
      receivedFIMFlags.append(request.fimPrompt != nil)
      return LocalChatCompletion(
        text: "return x + 1",
        promptTokens: 12,
        outputTokens: 4,
        finishReason: "stop",
        cachedPromptTokens: 8
      )
    }

    func stream(model: String, request: LocalInferenceRequest) async throws -> LocalModelStream {
      throw CoreFailure(code: "unsupported", message: "unused")
    }
  }

  // MARK: - 1. Headroom Admission (<= 80% recommendedMaxWorkingSetSize)

  @Test func coResidencyAdmitsAtOrBelow80PercentWorkingSetAndMountsPinnedSidecar() async throws {
    // 128 GiB M5 Max with 96 GiB recommended working set -> 80% ceiling = 76.8 GiB.
    let workingSet = 96 * gib
    let expectedCeiling = (workingSet / 5) * 4 + ((workingSet % 5) * 4) / 5
    let governor = EngineGovernor(
      budget: NativeMemoryBudget(physical: 128 * gib, recommended: workingSet),
      observeSystem: false,
      systemAvailable: { 84 * self.gib }
    )
    let host = EngineModelHost(governor: governor, options: EngineOptions())
    defer { Task { await host.shutdown() } }

    let primaryID = "orvlet/qwen3-32b-4bit"
    let sidecarID = "orvlet/wisp-2.1-1.5b-pro-mlx"
    let revision = await host.currentLibraryRevisionForTesting()

    // Reserve a primary coding agent lease (~20 GiB weights) and install its primary slot.
    let primaryLease = try governor.reserveModelMemory(.init(weightsBytes: 20 * gib), job: primaryID)
    defer { withExtendedLifetime(primaryLease) {} }
    await host.installSlotForTesting(
      makeSlot(id: primaryID, sizeBytes: 20 * gib, governor: governor, revision: revision, prefillChunk: 2048)
    )
    #expect(await host.activeModelID == primaryID)
    #expect(await host.cooperativePrefillChunkCeiling == nil)

    // Admit pinned FIM sidecar alongside primary (20 + 8 + 2 + 1 = 31 GiB <= 76.8 GiB).
    let request = EngineFIMSidecarSlot.Request(
      agentWeightsBytes: 20 * gib,
      agentKVBytes: 8 * gib,
      sidecarBytes: 2 * gib,
      metalOverheadBytes: 1 * gib,
      prefillChunk: 2048 // must clamp to <= 512
    )
    let decision = try await host.installFIMSidecarForTesting(
      makeSlot(id: sidecarID, sizeBytes: 2 * gib, governor: governor, revision: revision, role: .fimSidecar),
      request: request
    )
    #expect(decision.admitted)
    #expect(decision.mode == .coResident)
    #expect(decision.ceilingBytes == expectedCeiling)
    #expect(decision.requiredBytes == 31 * gib)
    #expect(decision.prefillChunk == 512)
    #expect(decision.disclosure == nil)

    // Verify slot isolation: primary stays activeModelID, sidecar is pinned with role .fimSidecar.
    #expect(await host.activeModelID == primaryID)
    #expect(await host.fimSidecarModelID == sidecarID)
    #expect(await host.fimSidecarModelIdentifier() == sidecarID)
    #expect(await host.cooperativePrefillChunkCeiling == 512)
    #expect(governor.reservedBytes == 22 * gib)

    let status = await host.status()
    #expect(status.fimSidecar?.mode == .coResident)
    #expect(status.fimSidecar?.modelId == sidecarID)
    #expect(status.fimSidecar?.prefillChunk == 512)
    #expect(status.fimSidecar?.residentBytes == 2 * gib)
    let residentByID = Dictionary(uniqueKeysWithValues: (status.residentSlots ?? []).map { ($0.id, $0) })
    #expect(residentByID[primaryID]?.slotRole == .primary)
    #expect(residentByID[primaryID]?.selected == true)
    #expect(residentByID[sidecarID]?.slotRole == .fimSidecar)
    #expect(residentByID[sidecarID]?.selected == false)
    #expect(residentByID[sidecarID]?.keepLoaded == true)
    #expect(residentByID[sidecarID]?.idleUnloadSeconds == 0)

    // Exact 80% byte boundary check: required == ceiling admits, ceiling + 1 refuses cleanly.
    let exactAtCeiling = EngineFIMSidecarSlot.admit(
      .init(agentWeightsBytes: expectedCeiling - 2 * gib, agentKVBytes: 0, sidecarBytes: 2 * gib, metalOverheadBytes: 0),
      budget: governor.budget,
      pressure: .normal
    )
    #expect(exactAtCeiling.admitted && exactAtCeiling.mode == .coResident)

    let oneByteOver = EngineFIMSidecarSlot.admit(
      .init(agentWeightsBytes: expectedCeiling - 2 * gib + 1, agentKVBytes: 0, sidecarBytes: 2 * gib, metalOverheadBytes: 0),
      budget: governor.budget,
      pressure: .normal
    )
    #expect(!oneByteOver.admitted && oneByteOver.mode == .singleSlot)
    #expect(oneByteOver.disclosure?.contains("80%") == true)

    // Overflowing byte counts saturate safely without trapping and refuse.
    let overflowDecision = EngineFIMSidecarSlot.admit(
      .init(agentWeightsBytes: .max, agentKVBytes: 1, sidecarBytes: 2 * gib, metalOverheadBytes: 0),
      budget: governor.budget,
      pressure: .normal
    )
    #expect(!overflowDecision.admitted && overflowDecision.mode == .singleSlot && overflowDecision.requiredBytes == .max)
  }

  // MARK: - 2. Single-Slot Fallback on 16 GB Profiles, >80% Working Set, and Pressure

  @Test func singleSlotFallbackOn16GBProfileAndHeadroomOverflowPreservesPrimaryModel() async throws {
    // (a) 16 GB hardware profile: always single-slot, zero sidecar memory reserved, primary intact.
    let gov16 = EngineGovernor(
      budget: NativeMemoryBudget(physical: 16 * gib, recommended: 12 * gib),
      observeSystem: false,
      systemAvailable: { 10 * self.gib }
    )
    let host16 = EngineModelHost(governor: gov16, options: EngineOptions())
    defer { Task { await host16.shutdown() } }

    let primaryID = "orvlet/qwen3-8b-4bit"
    let sidecarID = "orvlet/wisp-2.1-0.5b-fast-mlx"
    let rev16 = await host16.currentLibraryRevisionForTesting()
    let primaryLease16 = try gov16.reserveModelMemory(.init(weightsBytes: 5 * gib), job: primaryID)
    defer { withExtendedLifetime(primaryLease16) {} }
    await host16.installSlotForTesting(makeSlot(id: primaryID, sizeBytes: 5 * gib, governor: gov16, revision: rev16))

    let decision16 = try await host16.installFIMSidecarForTesting(
      makeSlot(id: sidecarID, sizeBytes: 1 * gib, governor: gov16, revision: rev16, role: .fimSidecar),
      request: .init(agentWeightsBytes: 5 * gib, agentKVBytes: 1 * gib, sidecarBytes: 1 * gib, metalOverheadBytes: 0)
    )
    #expect(!decision16.admitted)
    #expect(decision16.mode == .singleSlot)
    #expect(decision16.disclosure?.contains("16 GB Mac") == true)
    #expect(await host16.fimSidecarModelID == nil)
    #expect(await host16.fimSidecarModelIdentifier() == nil)
    #expect(await host16.activeModelID == primaryID)
    #expect(await host16.slots[primaryID] != nil)
    #expect(await host16.slots[sidecarID] == nil)
    #expect(await host16.cooperativePrefillChunkCeiling == nil)
    #expect(gov16.reservedBytes == 5 * gib, "single-slot refusal must reserve zero sidecar bytes")

    // (b) 36 GB Mac where primary + KV + sidecar exceeds 80% of 27 GiB working set (21.6 GiB ceiling).
    let gov36 = EngineGovernor(
      budget: NativeMemoryBudget(physical: 36 * gib, recommended: 27 * gib),
      observeSystem: false,
      systemAvailable: { 24 * self.gib }
    )
    let host36 = EngineModelHost(governor: gov36, options: EngineOptions())
    defer { Task { await host36.shutdown() } }

    let rev36 = await host36.currentLibraryRevisionForTesting()
    let primaryLease36 = try gov36.reserveModelMemory(.init(weightsBytes: 18 * gib), job: primaryID)
    defer { withExtendedLifetime(primaryLease36) {} }
    await host36.installSlotForTesting(makeSlot(id: primaryID, sizeBytes: 18 * gib, governor: gov36, revision: rev36))

    let over80 = try await host36.installFIMSidecarForTesting(
      makeSlot(id: sidecarID, sizeBytes: 2 * gib, governor: gov36, revision: rev36, role: .fimSidecar),
      request: .init(agentWeightsBytes: 18 * gib, agentKVBytes: 3 * gib, sidecarBytes: 2 * gib, metalOverheadBytes: 1 * gib)
    )
    #expect(!over80.admitted)
    #expect(over80.mode == .singleSlot)
    #expect(over80.disclosure?.contains("80%") == true)
    #expect(await host36.fimSidecarModelID == nil)
    #expect(await host36.activeModelID == primaryID)
    #expect(gov36.reservedBytes == 18 * gib, "headroom refusal must neither reserve sidecar nor evict primary")

    // (c) Elevated memory pressure refuses co-residency with mode .evicted.
    gov36.record(NativeSystemConditions(memoryPressure: 1, thermalState: 0, lowPowerMode: false))
    let underPressure = gov36.fimSidecarDecision(
      .init(agentWeightsBytes: 8 * gib, agentKVBytes: 1 * gib, sidecarBytes: 1 * gib)
    )
    #expect(!underPressure.admitted && underPressure.mode == .evicted)

    // (d) Control protocol `slotRole` validation fails closed on unknown roles.
    let validSidecar = try JSONDecoder().decode(
      EngineControl.Request.self,
      from: Data(#"{"type":"request","id":"1","method":"load","params":{"model":"wisp","slotRole":"fimSidecar"}}"#.utf8)
    )
    #expect(try EngineControl.loadSlotRole(validSidecar.params) == .fimSidecar)
    let defaultRole = try JSONDecoder().decode(
      EngineControl.Request.self,
      from: Data(#"{"type":"request","id":"2","method":"load","params":{"model":"qwen"}}"#.utf8)
    )
    #expect(try EngineControl.loadSlotRole(defaultRole.params) == .primary)
    let invalidRole = try JSONDecoder().decode(
      EngineControl.Request.self,
      from: Data(#"{"type":"request","id":"3","method":"load","params":{"model":"wisp","slotRole":"bogus"}}"#.utf8)
    )
    #expect(throws: CoreFailure.self) { _ = try EngineControl.loadSlotRole(invalidRole.params) }
  }

  // MARK: - 3. Eviction Priority: fimSidecar Evicted BEFORE Primary Agent KV and Primary Model

  @Test func warningPressureEvictsFIMSidecarAndPreservesPrimaryAgentKV() async throws {
    let governor = EngineGovernor(
      budget: NativeMemoryBudget(physical: 128 * gib, recommended: 96 * gib),
      observeSystem: false,
      systemAvailable: { 80 * self.gib }
    )
    let host = EngineModelHost(governor: governor, options: EngineOptions())
    defer { Task { await host.shutdown() } }

    let primaryID = "orvlet/qwen3-32b-4bit"
    let sidecarID = "orvlet/wisp-2.1-1.5b-pro-mlx"
    let revision = await host.currentLibraryRevisionForTesting()

    let primaryLease = try governor.reserveModelMemory(.init(weightsBytes: 20 * gib), job: primaryID)
    defer { withExtendedLifetime(primaryLease) {} }
    let primarySlot = makeSlot(id: primaryID, sizeBytes: 20 * gib, governor: governor, revision: revision)
    await host.installSlotForTesting(primarySlot)

    // Populate primary coding agent's MLX KV prompt-reuse entries strictly on CPU, plus a kept GGUF KV lease.
    let primaryStore = await primarySlot.engine.promptReuseForTesting
    let p1 = PromptCachePartition(key: "agent-turn-1", salt: nil)
    let p2 = PromptCachePartition(key: "agent-turn-2", salt: nil)
    Device.withDefaultDevice(.cpu) {
      _ = CacheAndReasoningTests.turn(primaryStore, p1, Array(1...16), governor: governor)
      _ = CacheAndReasoningTests.turn(primaryStore, p2, Array(1...24), governor: governor)
    }
    await primarySlot.engine.setGGUFKeptForTesting(
      partition: "default", tokens: 256,
      lease: try governor.reserveModelMemory(.init(cacheBytes: 64 * mib), job: "primary-gguf-kv")
    )
    let kvLeaseBefore = governor.reservedBytes - 20 * gib
    #expect(primaryStore.retained(p1) != nil && primaryStore.retained(p2) != nil)
    #expect(await primarySlot.engine.ggufKeptForTesting().tracked)

    // Mount pinned FIM sidecar (2 GiB).
    let decision = try await host.installFIMSidecarForTesting(
      makeSlot(id: sidecarID, sizeBytes: 2 * gib, governor: governor, revision: revision, role: .fimSidecar),
      request: .init(agentWeightsBytes: 20 * gib, agentKVBytes: 4 * gib, sidecarBytes: 2 * gib)
    )
    #expect(decision.admitted)
    #expect(governor.reservedBytes == 20 * gib + kvLeaseBefore + 2 * gib)

    // Trigger macOS `.warning` memory pressure through EngineGovernor.record:
    // FIM sidecar MUST evict, while BOTH primary agent MLX KV entries AND kept GGUF KV stay 100% intact!
    governor.record(NativeSystemConditions(memoryPressure: 1, thermalState: 0, lowPowerMode: false))

    // Wait briefly for async sidecar slot drain triggered by onEvictModel.
    for _ in 0..<50 where await host.slots[sidecarID] != nil {
      try await Task.sleep(for: .milliseconds(5))
    }

    #expect(await host.fimSidecarDecision?.mode == .evicted)
    #expect(await host.fimSidecarModelID == nil)
    #expect(await host.slots[sidecarID] == nil, "evicted FIM sidecar slot must be drained")
    #expect(await host.activeModelID == primaryID)
    #expect(await host.slots[primaryID] != nil, "primary coding agent slot must stay resident")
    #expect(primaryStore.retained(p1) != nil && primaryStore.retained(p2) != nil,
      "primary agent KV entries must remain untouched when warning pressure is satisfied by FIM sidecar eviction")
    #expect(await primarySlot.engine.ggufKeptForTesting().tracked,
      "primary agent kept KV lease must remain untouched on warning pressure")
    #expect(governor.reservedBytes == 20 * gib + kvLeaseBefore,
      "only the 2 GiB FIM sidecar lease should be released on warning")
    #expect(await host.cooperativePrefillChunkCeiling == nil,
      "cooperative prefill ceiling must lift once FIM sidecar is evicted")
  }

  @Test func criticalPressureAndDirectHostPressureEvictFIMSidecarStrictlyBeforeAgentKV() async throws {
    // Part A: verify exact synchronous eviction ordering under `.critical` pressure on EngineGovernor.
    let governor = EngineGovernor(
      budget: NativeMemoryBudget(physical: 128 * gib, recommended: 96 * gib),
      observeSystem: false,
      systemAvailable: { 80 * self.gib }
    )
    let evictionOrder = LockedBox<[String]>([])
    let residency = EngineFIMSidecarResidency(governor: governor) {
      evictionOrder.value = evictionOrder.value + ["fimSidecar"]
    }
    let agentKVReleaserID = governor.addPressureReleaser { level in
      evictionOrder.value = evictionOrder.value + ["agentKV:\(level.rawValue)"]
      return 1 * self.gib
    }
    defer { governor.removePressureReleaser(agentKVReleaserID) }

    let admitted = try residency.admit(
      .init(agentWeightsBytes: 20 * gib, agentKVBytes: 4 * gib, sidecarBytes: 2 * gib),
      modelID: "wisp-2.1-1.5b"
    )
    #expect(admitted.admitted)
    #expect(EngineFIMSidecarSlot.evictionOrder(for: .warning) == [.fimSidecar])
    #expect(EngineFIMSidecarSlot.evictionOrder(for: .critical) == [.fimSidecar, .agentKV])

    governor.record(NativeSystemConditions(memoryPressure: 2, thermalState: 0, lowPowerMode: false))
    #expect(evictionOrder.value == ["fimSidecar", "agentKV:2"],
      "critical pressure must evict fimSidecar strictly before primary agent KV")
    #expect(!residency.isResident && residency.decision?.mode == .evicted)

    // Part B: direct EngineModelHost.handleMemoryPressure(.warning) evicts FIM sidecar only;
    // direct handleMemoryPressure(.critical) evicts FIM sidecar first and then agent KV.
    let hostGov = EngineGovernor(
      budget: NativeMemoryBudget(physical: 128 * gib, recommended: 96 * gib),
      observeSystem: false,
      systemAvailable: { 80 * self.gib }
    )
    let host = EngineModelHost(governor: hostGov, options: EngineOptions())
    defer { Task { await host.shutdown() } }

    let primaryID = "orvlet/qwen3-32b-4bit"
    let sidecarID = "orvlet/wisp-2.1-1.5b-pro-mlx"
    let rev = await host.currentLibraryRevisionForTesting()
    let primarySlot = makeSlot(id: primaryID, sizeBytes: 20 * gib, governor: hostGov, revision: rev)
    await host.installSlotForTesting(primarySlot)

    let store = await primarySlot.engine.promptReuseForTesting
    let p1 = PromptCachePartition(key: "p1", salt: nil)
    let p2 = PromptCachePartition(key: "p2", salt: nil)
    Device.withDefaultDevice(.cpu) {
      _ = CacheAndReasoningTests.turn(store, p1, Array(1...16), governor: hostGov)
      _ = CacheAndReasoningTests.turn(store, p2, Array(1...32), governor: hostGov)
    }

    _ = try await host.installFIMSidecarForTesting(
      makeSlot(id: sidecarID, sizeBytes: 2 * gib, governor: hostGov, revision: rev, role: .fimSidecar),
      request: .init(agentWeightsBytes: 20 * gib, agentKVBytes: 4 * gib, sidecarBytes: 2 * gib)
    )

    let warnReport = await host.handleMemoryPressure(level: .warning)
    #expect(warnReport.fimSidecarEvicted && warnReport.fimSidecarBytesFreed == 2 * gib)
    #expect(warnReport.mlxEntriesEvicted == 0, "warning satisfied by FIM sidecar must spare primary MLX KV")
    #expect(store.retained(p1) != nil && store.retained(p2) != nil)
    #expect(await host.fimSidecarModelID == nil)

    // Re-admit sidecar and verify direct critical pressure evicts both sidecar and primary KV.
    _ = try await host.installFIMSidecarForTesting(
      makeSlot(id: sidecarID, sizeBytes: 2 * gib, governor: hostGov, revision: rev, role: .fimSidecar),
      request: .init(agentWeightsBytes: 20 * gib, agentKVBytes: 4 * gib, sidecarBytes: 2 * gib)
    )
    let critReport = await host.handleMemoryPressure(level: .critical)
    #expect(critReport.fimSidecarEvicted && critReport.fimSidecarBytesFreed == 2 * gib)
    #expect(critReport.mlxEntriesEvicted == 2)
    #expect(store.retained(p1) == nil && store.retained(p2) == nil)
    #expect(await host.fimSidecarModelID == nil)
  }

  @Test func primaryLoadMarginEvictionEvictsPinnedFIMSidecarBeforePrimaryModel() async throws {
    let governor = EngineGovernor(
      budget: NativeMemoryBudget(physical: 128 * gib, recommended: 96 * gib),
      observeSystem: false,
      systemAvailable: { 10 * self.gib }
    )
    var options = EngineOptions()
    options.freeMemoryMarginBytes = 8 * gib
    let host = EngineModelHost(governor: governor, options: options)
    defer { Task { await host.shutdown() } }

    let primaryID = "orvlet/qwen3-32b-4bit"
    let sidecarID = "orvlet/wisp-2.1-1.5b-pro-mlx"
    let rev = await host.currentLibraryRevisionForTesting()
    let earlier = ContinuousClock.now

    // Install an unpinned primary slot (older) and a pinned FIM sidecar (newer, keepLoaded: true).
    await host.installSlotForTesting(
      makeSlot(id: primaryID, sizeBytes: 20 * gib, governor: governor, revision: rev, lastUsed: earlier)
    )
    let decision = try await host.installFIMSidecarForTesting(
      makeSlot(id: sidecarID, sizeBytes: 2 * gib, governor: governor, revision: rev, lastUsed: .now, role: .fimSidecar),
      request: .init(agentWeightsBytes: 20 * gib, agentKVBytes: 2 * gib, sidecarBytes: 2 * gib)
    )
    #expect(decision.admitted)

    // Incoming primary load needs 6 GiB + 8 GiB margin = 14 GiB (> 10 GiB available).
    // Even though FIM sidecar is newer and pinned (`keepLoaded`), it MUST evict FIRST before the primary slot!
    let evicted = await host.evictForPrimaryLoadMarginForTesting(incomingID: "orvlet/new-primary", incomingBytes: 6 * gib)
    #expect(evicted.first == sidecarID, "FIM sidecar must always be evicted before any primary slot")
  }

  // MARK: - 4. `/v1/fim/completions` Routing & Concurrent Dual-Slot Turns

  @Test func fimCompletionsEndpointRoutesToPinnedSidecarWithoutEvictingOrTouchingPrimary() async throws {
    let primaryID = "orvlet/qwen3-32b-4bit"
    let sidecarID = "orvlet/wisp-2.1-1.5b-pro-mlx"
    let responder = StubDualSlotResponder(primaryID: primaryID, sidecarID: sidecarID)
    let api = FIMCompletionsAPI(responder: responder)

    // 1. Omitted `model` routes automatically to pinned `fimSidecar`, never hitting primary.
    let (status1, json1) = try await sendFIMRequest(api, body: [
      "prefix": "func add(_ x: Int) -> Int {\n  ",
      "suffix": "\n}",
      "stop_mode": "line",
    ])
    #expect(status1 == 200)
    #expect(json1["model"] as? String == sidecarID)
    #expect(await responder.receivedModels == [sidecarID])
    #expect(await responder.receivedFIMFlags == [true])

    // 2. Explicit `model: sidecarID` also routes to `fimSidecar`.
    let (status2, json2) = try await sendFIMRequest(api, body: [
      "model": sidecarID,
      "prefix": "let y = ",
      "suffix": "\n",
    ])
    #expect(status2 == 200)
    #expect(json2["model"] as? String == sidecarID)
    #expect(await responder.receivedModels == [sidecarID, sidecarID])

    // 3. Single-slot fallback (e.g. 16 GB Mac or after sidecar eviction): omitted `model` falls back to primary.
    await responder.setSidecar(nil)
    let (status3, json3) = try await sendFIMRequest(api, body: [
      "prefix": "let z = ",
      "suffix": "\n",
    ])
    #expect(status3 == 200)
    #expect(json3["model"] as? String == primaryID)
    #expect(await responder.receivedModels == [sidecarID, sidecarID, primaryID])
  }

  @Test func hostDualSlotTurnsRunConcurrentlyWithoutOverwritingActivePrimaryModel() async throws {
    let governor = EngineGovernor(
      budget: NativeMemoryBudget(physical: 128 * gib, recommended: 96 * gib),
      observeSystem: false,
      systemAvailable: { 80 * self.gib }
    )
    let host = EngineModelHost(governor: governor, options: EngineOptions())
    defer { Task { await host.shutdown() } }

    let primaryID = "orvlet/qwen3-32b-4bit"
    let sidecarID = "orvlet/wisp-2.1-1.5b-pro-mlx"
    let rev = await host.currentLibraryRevisionForTesting()

    await host.installSlotForTesting(makeSlot(id: primaryID, sizeBytes: 20 * gib, governor: governor, revision: rev))
    let admitted = try await host.installFIMSidecarForTesting(
      makeSlot(id: sidecarID, sizeBytes: 2 * gib, governor: governor, revision: rev, role: .fimSidecar),
      request: .init(agentWeightsBytes: 20 * gib, agentKVBytes: 4 * gib, sidecarBytes: 2 * gib)
    )
    #expect(admitted.admitted)

    // Primary takes its model lane turn.
    let primaryTurn = try await host.prepareTurn(model: primaryID, allowsLoad: false, isFIMRequest: false)
    #expect(primaryTurn.lane == primaryID)
    #expect(primaryTurn.slotRole == .primary)
    #expect(await host.activeModelID == primaryID)

    // While primary turn is STILL ACTIVE, FIM sidecar enters its own lane immediately without blocking!
    let fimTurn = try await host.prepareTurn(model: sidecarID, allowsLoad: false, isFIMRequest: true)
    #expect(fimTurn.lane == sidecarID)
    #expect(fimTurn.slotRole == .fimSidecar)
    #expect(await host.activeModelID == primaryID, "FIM sidecar turn must never hijack activeModelID")
    #expect(await host.modelIdentifiers().first == primaryID)
    #expect(await host.fimSidecarModelIdentifier() == sidecarID)

    await host.finishRequest(fimTurn)
    #expect(await host.activeModelID == primaryID)
    #expect(await host.gateBusy, "primary turn is still active")

    await host.finishRequest(primaryTurn)
    #expect(await !host.gateBusy)
    #expect(await host.activeModelID == primaryID)
  }

  // MARK: - 5. Cooperative prefillChunk <= 512 Metal Preemption

  @Test func cooperativePrefillClampsTo512AndPreemptsAtChunkBoundaryForInteractiveFIM() async throws {
    // Part A: pure prefill chunk ceiling clamping via EnginePrefillChunk + NativePromptBoundary.prefill.
    #expect(EngineFIMSidecarSlot.preemptionChunk(requested: nil) == 512)
    #expect(EngineFIMSidecarSlot.preemptionChunk(requested: 2048) == 512)
    #expect(EngineFIMSidecarSlot.preemptionChunk(requested: 1024) == 512)
    #expect(EngineFIMSidecarSlot.preemptionChunk(requested: 500) == 480)
    #expect(EngineFIMSidecarSlot.preemptionChunk(requested: 256) == 256)
    #expect(EngineFIMSidecarSlot.preemptionChunk(requested: 16) == 32)

    // Without cooperative ceiling (single-slot): 2048 stays 2048.
    EnginePrefillChunk.$current.withValue(2048) {
      #expect(EnginePrefillChunk.effective() == 2048)
      #expect(NativePromptBoundary.prefill.resolvedStepSize() == 2048)
    }

    // With cooperative ceiling 512 (dual-slot co-resident): 2048 clamps to 512 and schedule chunks stay <= 512.
    Device.withDefaultDevice(.cpu) {
      EnginePrefillChunk.$cooperativeCeiling.withValue(512) {
        EnginePrefillChunk.$current.withValue(2048) {
          #expect(EnginePrefillChunk.effective() == 512)
          #expect(NativePromptBoundary.prefill.resolvedStepSize() == 512)
          let schedule = NativePromptSchedule.standard(tokens: 1600, prefill: NativePromptBoundary.prefill)
          #expect(schedule?.chunks == [512, 512, 512, 64])
          #expect(schedule?.chunks.allSatisfy { $0 <= 512 } == true)
        }
      }
    }

    // Part B: live cooperative chunk-boundary preemption on EngineGPUStepArbiter.
    let arbiter = EngineGPUStepArbiter()
    let timeline = LockedBox<[String]>([])
    let chunk0Started = AsyncStream<Void>.makeStream()
    let fimQueued = AsyncStream<Void>.makeStream()

    let primaryPrefillTask = Task {
      try await arbiter.withCooperativePrefill(
        lane: "qwen3-32b",
        totalTokens: 2048,
        requestedChunk: 2048,
        priority: .interactive
      ) { range in
        #expect(range.count <= EngineFIMSidecarSlot.maxPrefillChunk)
        timeline.value = timeline.value + ["primary:\(range.lowerBound)-\(range.upperBound)"]
        if range.lowerBound == 0 {
          chunk0Started.continuation.yield()
          chunk0Started.continuation.finish()
          for await _ in fimQueued.stream { break }
        }
      }
    }

    // Wait until primary chunk 0 (0..<512) is in flight on the arbiter.
    for await _ in chunk0Started.stream { break }

    // Interactive FIM keystroke arrives mid-prefill.
    let fimTask = Task {
      try await arbiter.withStep(lane: "wisp-2.1-1.5b", kind: .fimChunk, priority: .interactive) {
        #expect(arbiter.isFIMActiveSync)
        timeline.value = timeline.value + ["fim:interactive"]
      }
    }

    // Wait until FIM waiter is registered on the arbiter (lock-free sync flag also flips true).
    while !arbiter.hasPendingInteractiveFIMSync {
      try await Task.sleep(for: .milliseconds(2))
    }
    fimQueued.continuation.yield()
    fimQueued.continuation.finish()

    let receipt = try await primaryPrefillTask.value
    try await fimTask.value

    #expect(receipt.totalTokens == 2048)
    #expect(receipt.maxChunkTokens == 512)
    #expect(receipt.chunks == [0..<512, 512..<1024, 1024..<1536, 1536..<2048])
    #expect(receipt.preemptions == 1)
    #expect(await arbiter.preemptionCount == 1)
    #expect(!arbiter.hasPendingInteractiveFIMSync)
    #expect(!arbiter.isFIMActiveSync)

    // Interactive FIM MUST have preempted immediately after chunk 0 (<= 512 tokens), BEFORE chunks 1..3!
    #expect(timeline.value == [
      "primary:0-512",
      "fim:interactive",
      "primary:512-1024",
      "primary:1024-1536",
      "primary:1536-2048",
    ])
    let executed = await arbiter.executedSteps
    #expect(executed.map(\.kind) == [.prefill, .fimChunk, .prefill])
  }

  // MARK: - 6. Clean Unload & Lifecycle Cleanup Without Disrupting Primary Lease

  @Test func unloadFIMSidecarAndFullShutdownCleanUpWithoutLeakingOrDisruptingPrimary() async throws {
    let governor = EngineGovernor(
      budget: NativeMemoryBudget(physical: 128 * gib, recommended: 96 * gib),
      observeSystem: false,
      systemAvailable: { 80 * self.gib }
    )
    let host = EngineModelHost(governor: governor, options: EngineOptions())

    let primaryID = "orvlet/qwen3-32b-4bit"
    let sidecarID = "orvlet/wisp-2.1-1.5b-pro-mlx"
    let rev = await host.currentLibraryRevisionForTesting()

    // Primary slot holds a 20 GiB lease + retained KV cache.
    let primaryLease = try governor.reserveModelMemory(.init(weightsBytes: 20 * gib), job: primaryID)
    let primarySlot = makeSlot(id: primaryID, sizeBytes: 20 * gib, governor: governor, revision: rev)
    await host.installSlotForTesting(primarySlot)
    let primaryStore = await primarySlot.engine.promptReuseForTesting
    let partition = PromptCachePartition(key: "primary-conv", salt: nil)
    Device.withDefaultDevice(.cpu) {
      _ = CacheAndReasoningTests.turn(primaryStore, partition, Array(1...20), governor: governor)
    }
    let primaryPlusKVBytes = governor.reservedBytes

    // Mount pinned FIM sidecar (2 GiB).
    let admitted = try await host.installFIMSidecarForTesting(
      makeSlot(id: sidecarID, sizeBytes: 2 * gib, governor: governor, revision: rev, role: .fimSidecar),
      request: .init(agentWeightsBytes: 20 * gib, agentKVBytes: 4 * gib, sidecarBytes: 2 * gib)
    )
    #expect(admitted.admitted)
    #expect(governor.reservedBytes == primaryPlusKVBytes + 2 * gib)

    // 1. Explicit `unloadFIMSidecar()`: drops sidecar lease & state, preserves primary lease + KV + activeModelID!
    let statusAfterSidecarUnload = try await host.unloadFIMSidecar()
    #expect(statusAfterSidecarUnload.fimSidecar == nil)
    #expect(await host.fimSidecarModelID == nil)
    #expect(await host.fimSidecarModelIdentifier() == nil)
    #expect(await host.fimSidecarDecision == nil)
    #expect(await host.slots[sidecarID] == nil)
    #expect(await host.cooperativePrefillChunkCeiling == nil)
    #expect(await host.activeModelID == primaryID)
    #expect(await host.slots[primaryID] != nil)
    #expect(primaryStore.retained(partition) != nil, "unloading FIM sidecar must keep primary KV intact")
    #expect(governor.reservedBytes == primaryPlusKVBytes, "sidecar unload must free exact sidecar bytes")

    // 2. Re-admit sidecar and unload via `unload(model: sidecarID)`: same clean primary preservation.
    _ = try await host.installFIMSidecarForTesting(
      makeSlot(id: sidecarID, sizeBytes: 2 * gib, governor: governor, revision: rev, role: .fimSidecar),
      request: .init(agentWeightsBytes: 20 * gib, agentKVBytes: 4 * gib, sidecarBytes: 2 * gib)
    )
    let statusAfterNamedUnload = try await host.unload(model: sidecarID)
    #expect(statusAfterNamedUnload.fimSidecar == nil)
    #expect(await host.fimSidecarModelID == nil)
    #expect(await host.activeModelID == primaryID)
    #expect(governor.reservedBytes == primaryPlusKVBytes)

    // 3. Re-admit sidecar, then unload primary: FIM sidecar must NOT be promoted to `activeModelID`.
    _ = try await host.installFIMSidecarForTesting(
      makeSlot(id: sidecarID, sizeBytes: 2 * gib, governor: governor, revision: rev, role: .fimSidecar),
      request: .init(agentWeightsBytes: 20 * gib, agentKVBytes: 4 * gib, sidecarBytes: 2 * gib)
    )
    _ = try await host.unload(model: primaryID)
    #expect(await host.activeModelID == nil, "unloading primary must never promote fimSidecar to activeModelID")
    #expect(await host.fimSidecarModelID == sidecarID)

    // 4. Full shutdown releases all sidecar state and leases to zero.
    withExtendedLifetime(primaryLease) {}
    await host.shutdown()
    #expect(await host.slots.isEmpty)
    #expect(await host.fimSidecarModelID == nil)
    #expect(await host.fimSidecarDecision == nil)
    #expect(await host.activeModelID == nil)
    // Only our test-local primaryLease (20 GiB) remains until it goes out of scope.
    #expect(governor.reservedBytes == 20 * gib)
  }
}
