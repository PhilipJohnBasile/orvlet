// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2293 (specs/orvlet-engine-deepinfer-rows-1691-1694.md): routed-expert paging beside the
// memory-mapped Engram tables. These tests are Foundation-only: they page synthetic safetensors
// bytes from real files, so they need neither weights nor a GPU.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

@Suite struct NativeRoutedExpertPagerRow2293Tests {
  /// One safetensors shard: a real header and real little-endian float payload.
  static func writeShard(at url: URL, tensors: [(name: String, shape: [Int], values: [Float])]) throws {
    var header: [String: Any] = [:]
    var payload = Data()
    for tensor in tensors {
      let bytes = tensor.values.withUnsafeBufferPointer { Data(buffer: $0) }
      header[tensor.name] = [
        "dtype": "F32", "shape": tensor.shape,
        "data_offsets": [payload.count, payload.count + bytes.count],
      ]
      payload.append(bytes)
    }
    header["__metadata__"] = ["format": "pt"]
    let json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
    var length = UInt64(json.count).littleEndian
    var data = Data(bytes: &length, count: 8)
    data.append(json)
    data.append(payload)
    try data.write(to: url)
  }

  struct Fixture {
    let directory: URL
    /// Expert `e`'s payload: expert * 100 + index.
    let payloads: [[Float]]

    init(experts: Int = 4, shards: Int = 2) throws {
      directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("row2293-\(UUID().uuidString)", isDirectory: true)
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      var payloads: [[Float]] = []
      var groups: [[(name: String, shape: [Int], values: [Float])]] =
        Array(repeating: [], count: shards)
      var weightMap: [String: String] = [:]
      for expert in 0..<experts {
        let values = (0..<8).map { Float(expert * 100 + $0) }
        payloads.append(values)
        let name = "model.layers.0.experts.\(expert).gate_proj.weight"
        let shard = "model-0000\(expert % shards + 1)-of-0000\(shards).safetensors"
        groups[expert % shards].append((name, [2, 4], values))
        weightMap[name] = shard
      }
      for (index, tensors) in groups.enumerated() where !tensors.isEmpty {
        try NativeRoutedExpertPagerRow2293Tests.writeShard(
          at: directory.appendingPathComponent("model-0000\(index + 1)-of-0000\(shards).safetensors"),
          tensors: tensors)
      }
      try JSONSerialization.data(withJSONObject: ["weight_map": weightMap]).write(
        to: directory.appendingPathComponent("model.safetensors.index.json"))
      self.payloads = payloads
    }

    func layout() throws -> NativeRoutedExpertLayout {
      try NativeRoutedExpertLayout.read(directory: directory)
    }

    func remove() { try? FileManager.default.removeItem(at: directory) }
  }

  @Test func theLayoutReadsHeadersOnlyAndSplitsAcrossShards() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let layout = try fixture.layout()
    #expect(layout.files.count == 2)
    #expect(layout.expertCount(layer: 0) == 4)
    #expect(layout.expertBytes == 32)
    #expect(layout.layerBytes(0) == 128)
    #expect(layout.segments[.init(layer: 0, expert: 3)]?.count == 1)
  }

  @Test func aMissingIndexRefuses() throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("row2293-empty-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    #expect(throws: NativeRoutedExpertLayout.LayoutError.noIndex) {
      try NativeRoutedExpertLayout.read(directory: directory)
    }
  }

  @Test func thePagerReturnsTheCheckpointBytesAndStaysBounded() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let pager = try NativeRoutedExpertPager(layout: fixture.layout(), capacityBytes: 64)
    #expect(pager.slots == 2)
    func check(_ layer: Int, _ expert: Int) throws {
      let data = try pager.expert(layer: layer, expert: expert)
      let expected = fixture.payloads[expert].withUnsafeBufferPointer { Data(buffer: $0) }
      #expect(data == expected, "expert \(expert)'s bytes are the checkpoint's bytes")
    }
    try check(0, 0)
    try check(0, 0)
    try check(0, 1)
    try check(0, 2)
    try check(0, 0)
    let telemetry = pager.telemetry
    #expect(telemetry.hits == 1)
    #expect(telemetry.misses == 4)
    #expect(telemetry.evictions == 2)
    #expect(pager.residentExperts <= pager.slots)
  }

  @Test func aPrefetchedExpertIsAHitAndTheCacheNeverExceedsItsSlots() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let pager = try NativeRoutedExpertPager(layout: fixture.layout(), capacityBytes: 64, prefetchDepth: 2)
    pager.prefetch(layer: 0, experts: [2, 3, 0])
    // The expert call waits for an in-flight read; it is a hit, not a stall.
    _ = try pager.expert(layer: 0, expert: 2)
    let telemetry = pager.telemetry
    #expect(telemetry.hits == 1)
    #expect(telemetry.misses == 0)
    #expect(telemetry.stalls == 0)
    #expect(telemetry.prefetchHits == 1)
    #expect(telemetry.prefetched >= 1)
    #expect(pager.residentExperts <= pager.slots)
  }

  @Test func aCacheSmallerThanOneExpertOrAMissingExpertRefuses() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let layout = try fixture.layout()
    #expect(throws: NativeRoutedExpertPager.PagerError.self) {
      _ = try NativeRoutedExpertPager(layout: layout, capacityBytes: 16)
    }
    let pager = try NativeRoutedExpertPager(layout: layout, capacityBytes: 64)
    #expect(throws: NativeRoutedExpertPager.PagerError.expertNotFound(layer: 0, expert: 9)) {
      _ = try pager.expert(layer: 0, expert: 9)
    }
  }

  @Test func anExpertOutsideItsFileRefusesInsteadOfReturningZeros() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    // Shrink a shard after the layout was read: the pager's range check refuses.
    let layout = try fixture.layout()
    let pager = try NativeRoutedExpertPager(layout: layout, capacityBytes: 64)
    let descriptor = open(layout.files[0].path, O_WRONLY)
    #expect(descriptor >= 0)
    #expect(ftruncate(descriptor, 12) == 0)
    close(descriptor)
    #expect(throws: NativeRoutedExpertPager.PagerError.self) {
      _ = try pager.expert(layer: 0, expert: 0)
    }
  }

  static func deepseekConfig(_ edit: (inout [String: Any]) -> Void = { _ in }) -> Data {
    var text: [String: Any] = [
      "num_hidden_layers": 8, "hidden_size": 64, "vocab_size": 1000,
      "n_routed_experts": 64, "num_experts_per_tok": 6,
      "moe_layer_ids": [1, 3, 5],
      "engram_layer_ids": [1], "engram_num_embeddings": 16, "engram_n_heads": 2,
      "engram_head_dim": 4,
    ]
    edit(&text)
    return try! JSONSerialization.data(withJSONObject: ["model_type": "deepseek_v41", "text_config": text])
  }

  @Test func thePlanPricesPagedExpertsBesideTheMappedEngramTables() throws {
    let plan = try NativeDeepseekRoutedExpertPagingPlan.read(
      configuration: Self.deepseekConfig(), expertBytes: 1_000_000_000, budgetBytes: 8_000_000_000)
    #expect(plan.routedExperts == 64)
    #expect(plan.topK == 6)
    #expect(plan.moeLayers == [1, 3, 5])
    #expect(plan.residentSlots == 8)
    #expect(plan.capacityBytes == 8_000_000_000)
    #expect(plan.prefetchDepth == 4)
    // 1 layer × 16 rows × 2 heads × 4 dims × 4 bytes.
    #expect(plan.engramMappedBytes == 512)
    #expect(plan.prefillExperts(layer: 1).count == 64)
  }

  @Test func aPlanWithoutExpertsOrWithTooSmallABudgetRefuses() {
    #expect(throws: NativeDeepseekRoutedExpertPagingPlan.PlanError.noRoutedExperts) {
      try NativeDeepseekRoutedExpertPagingPlan.read(
        configuration: Self.deepseekConfig { $0["n_routed_experts"] = nil },
        expertBytes: 1_000, budgetBytes: 8_000)
    }
    #expect(throws: NativeDeepseekRoutedExpertPagingPlan.PlanError.capacityBelowOneExpert(
      capacity: 500, expert: 1_000)) {
      try NativeDeepseekRoutedExpertPagingPlan.read(
        configuration: Self.deepseekConfig(), expertBytes: 1_000, budgetBytes: 500)
    }
    #expect(throws: NativeDeepseekRoutedExpertPagingPlan.PlanError.notDeepseekV41) {
      try NativeDeepseekRoutedExpertPagingPlan.read(
        configuration: Data(#"{"model_type":"deepseek_v4"}"#.utf8),
        expertBytes: 1_000, budgetBytes: 8_000)
    }
  }
}
