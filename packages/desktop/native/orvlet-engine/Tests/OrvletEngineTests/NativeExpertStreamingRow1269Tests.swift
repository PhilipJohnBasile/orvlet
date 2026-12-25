// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Admission beyond the resident budget (row 1269,
/// specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md, "Beyond the resident budget").
struct NativeExpertStreamingRow1269Tests {
  private let gib: UInt64 = 1 << 30

  @Test func streamingReservesDenseWeightsAndAQuarterOfTheExperts() {
    #expect(NativeExpertStreaming.streamingWeightBytes(weights: 100 * gib, streamable: 80 * gib) == 40 * gib)
    // Never more experts than weights.
    #expect(NativeExpertStreaming.streamingWeightBytes(weights: 8 * gib, streamable: 12 * gib) == 2 * gib)
    #expect(NativeExpertStreaming.streamingWeightBytes(weights: 8 * gib, streamable: 0) == 8 * gib)
  }

  @Test func streamableBytesCountOnlyRoutedExpertTensorsFromHeaders() throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row1269-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let tensors: [(String, Int)] = [
      ("model.layers.0.self_attn.q_proj.weight", 64),
      ("model.layers.0.mlp.switch_mlp.gate_proj.weight", 256),
      ("model.layers.0.mlp.experts.0.down_proj.weight", 128),
      ("model.layers.0.mlp.gate.weight", 32),
    ]
    var header: [String: Any] = [:]
    var offset = 0
    for (name, bytes) in tensors {
      header[name] = ["dtype": "U8", "shape": [bytes], "data_offsets": [offset, offset + bytes]]
      offset += bytes
    }
    var json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
    while json.count % 8 != 0 { json.append(0x20) }
    var file = Data()
    var length = UInt64(json.count).littleEndian
    withUnsafeBytes(of: &length) { file.append(contentsOf: $0) }
    file.append(json)
    file.append(Data(count: offset))
    try file.write(to: directory.appendingPathComponent("model-00001-of-00001.safetensors"))
    let index: [String: Any] = [
      "weight_map": Dictionary(uniqueKeysWithValues: tensors.map { ($0.0, "model-00001-of-00001.safetensors") })
    ]
    try JSONSerialization.data(withJSONObject: index)
      .write(to: directory.appendingPathComponent("model.safetensors.index.json"))
    #expect(NativeExpertStreaming.streamableBytes(directory: directory) == 384)
    // Without an index nothing is treated as streamable.
    try FileManager.default.removeItem(at: directory.appendingPathComponent("model.safetensors.index.json"))
    #expect(NativeExpertStreaming.streamableBytes(directory: directory) == 0)
  }

  @Test func aMixtureOfExpertsWithoutAnIndexIsStillKnownToHaveRoutedExperts() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-experts-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    func config(_ value: [String: Any]) throws { try JSONSerialization.data(withJSONObject: value).write(to: directory.appendingPathComponent("config.json")) }
    try config(["model_type": "flint", "num_experts": 256, "num_experts_per_tok": 6])
    #expect(NativeExpertStreaming.declaresRoutedExperts(directory: directory))
    try config(["text_config": ["n_routed_experts": 64]])
    #expect(NativeExpertStreaming.declaresRoutedExperts(directory: directory))
    try config(["model_type": "llama", "hidden_size": 8])
    #expect(!NativeExpertStreaming.declaresRoutedExperts(directory: directory))
    try config(["num_experts": 1])
    #expect(!NativeExpertStreaming.declaresRoutedExperts(directory: directory))
  }

  @Test func aResidentBudgetBelowThePackAdmitsOnlyTheStreamingReservation() throws {
    let governor = EngineGovernor(
      budget: NativeMemoryBudget(physical: 128 * gib, recommended: 120 * gib), observeSystem: false,
      systemAvailable: { 100 * (1 << 30) })
    governor.configureWiredLimit(bytes: 40 * gib)
    let full = NativeMemoryEstimate(weightsBytes: 96 * gib, overheadBytes: 512 << 20)
    #expect(throws: CoreFailure.self) { _ = try governor.reserveModelMemory(full, job: "full") }
    let streaming = NativeMemoryEstimate(
      weightsBytes: NativeExpertStreaming.streamingWeightBytes(weights: 96 * gib, streamable: 90 * gib),
      overheadBytes: 512 << 20)
    let lease = try governor.reserveModelMemory(streaming, job: "streaming")
    #expect(lease.bytes == 6 * gib + 90 * gib / 4 + (512 << 20))
    #expect(governor.reservedBytes == lease.bytes)
    withExtendedLifetime(lease) {}
  }

  @Test func aDenseModelBeyondTheBudgetIsRefusedWithTheReason() {
    let governor = EngineGovernor(
      budget: NativeMemoryBudget(physical: 128 * gib, recommended: 120 * gib), observeSystem: false,
      systemAvailable: { 100 * (1 << 30) })
    governor.configureWiredLimit(bytes: 8 * gib)
    do {
      _ = try governor.reserveModelMemory(
        NativeMemoryEstimate(weightsBytes: 16 * gib, overheadBytes: 0), job: "dense",
        advice: NativeExpertStreaming.denseRefusalAdvice)
      Issue.record("a dense model above the budget was admitted")
    } catch let failure as CoreFailure {
      #expect(failure.code == "resource_pressure")
      #expect(failure.message.contains("only by streaming routed experts from SSD"))
    } catch {
      Issue.record("unexpected error \(error)")
    }
    #expect(governor.reservedBytes == 0)
  }

  @Test func processIOCountersAreCumulative() throws {
    let first = try #require(EngineProcessIO.current())
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row1269-io-\(UUID().uuidString)")
    try Data(count: 1 << 20).write(to: url)
    defer { try? FileManager.default.removeItem(at: url) }
    _ = try Data(contentsOf: url)
    let second = try #require(EngineProcessIO.current())
    #expect(second.diskReadBytes >= first.diskReadBytes)
    #expect(second.pageIns >= first.pageIns)
  }

  @Test func statusEncodesResidencyAndIOFields() throws {
    var model = EngineStatus.LoadedModel(
      id: "m", name: "m", format: "mlx", contextTokens: 4096, trainedContextTokens: nil, weightsBytes: 100,
      loadedAt: 0, loadSeconds: 0, supportsTools: false)
    model.weightResidency = NativeWeightResidency.streamingRoutedExperts
    model.reservedWeightBytes = 40
    model.streamableExpertBytes = 80
    let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(model)) as? [String: Any]
    #expect(encoded?["weightResidency"] as? String == "streaming-routed-experts")
    #expect(encoded?["reservedWeightBytes"] as? Int == 40)
    #expect(encoded?["streamableExpertBytes"] as? Int == 80)
    var memory = EngineStatus.Memory(
      budgetBytes: 1, availableBytes: 1, reservedBytes: 0, mlxActiveBytes: 0, mlxCacheBytes: 0, mlxPeakBytes: 0,
      processFootprintBytes: nil, physicalBytes: 1)
    memory.processDiskReadBytes = 7
    memory.processPageIns = 3
    let memoryJSON = try JSONSerialization.jsonObject(with: JSONEncoder().encode(memory)) as? [String: Any]
    #expect(memoryJSON?["processDiskReadBytes"] as? Int == 7)
    #expect(memoryJSON?["processPageIns"] as? Int == 3)
  }
}
