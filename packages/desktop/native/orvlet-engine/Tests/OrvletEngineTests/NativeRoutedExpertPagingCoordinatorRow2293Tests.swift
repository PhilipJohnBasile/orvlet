// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2293 (specs/routed-expert-paging-prefetch-row-2293.md): the Engram co-budget, the next-layer
// prefetch coordinator, fail-closed integrity, the deterministic LRU order and the resident/paged
// output-parity proof. Foundation and real files only: no weights and no GPU.

import Darwin
import Foundation
import Testing
@testable import OrvletEngine

@Suite struct NativeRoutedExpertPagingCoordinatorRow2293Tests {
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

  static func floats(_ data: Data) -> [Float] {
    let bytes = [UInt8](data)
    var values: [Float] = []
    values.reserveCapacity(bytes.count / 4)
    for index in stride(from: 0, to: bytes.count - 3, by: 4) {
      let bits =
        UInt32(bytes[index]) | UInt32(bytes[index + 1]) << 8
        | UInt32(bytes[index + 2]) << 16 | UInt32(bytes[index + 3]) << 24
      values.append(Float(bitPattern: bits))
    }
    return values
  }

  /// Three experts in two shards. Each expert is 36 floats: gate [4,3], up [4,3], down [3,4].
  struct Fixture {
    static let hidden = 3
    static let intermediate = 4
    static let experts = 3

    let directory: URL
    let layout: NativeRoutedExpertLayout
    let expertWeights: [Int: [Float]]
    let integrity: NativeRoutedExpertIntegrity

    init() throws {
      directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("row2293-paging-\(UUID().uuidString)", isDirectory: true)
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      var groups: [[(name: String, shape: [Int], values: [Float])]] = [[], []]
      var weightMap: [String: String] = [:]
      var payloads: [Int: Data] = [:]
      var weights: [Int: [Float]] = [:]
      let count = 3 * Self.intermediate * Self.hidden
      for expert in 0..<Self.experts {
        var values: [Float] = []
        for index in 0..<count {
          values.append(Float((expert * 37 + index * 13) % 29) / 7 - 2)
        }
        weights[expert] = values
        let bytes = values.withUnsafeBufferPointer { Data(buffer: $0) }
        payloads[expert] = bytes
        let name = "model.layers.1.experts.\(expert).weight"
        let shard = "model-0000\(expert % 2 + 1)-of-00000002.safetensors"
        groups[expert % 2].append((name, [count], values))
        weightMap[name] = shard
      }
      for (index, tensors) in groups.enumerated() where !tensors.isEmpty {
        try NativeRoutedExpertPagingCoordinatorRow2293Tests.writeShard(
          at: directory.appendingPathComponent(
            "model-0000\(index + 1)-of-00000002.safetensors"),
          tensors: tensors)
      }
      try JSONSerialization.data(withJSONObject: ["weight_map": weightMap]).write(
        to: directory.appendingPathComponent("model.safetensors.index.json"))
      layout = try NativeRoutedExpertLayout.read(directory: directory)
      expertWeights = weights
      let records = (0..<Self.experts).map { expert in
        NativeRoutedExpertIntegrityManifest.Record(
          layer: 1, expert: expert, bytes: payloads[expert]!.count,
          digest: NativeRoutedExpertIntegrity.digestHex(payloads[expert]!))
      }
      let manifest = NativeRoutedExpertIntegrityManifest(
        version: 1, algorithm: "sha256", experts: records)
      integrity = try NativeRoutedExpertIntegrity(manifest: manifest, layout: layout)
    }

    func remove() { try? FileManager.default.removeItem(at: directory) }

    /// Overwrites the first payload byte of one expert after its layout was read.
    func corrupt(expert: Int) {
      guard let segment = layout.segments[.init(layer: 1, expert: expert)]?.first else { return }
      let descriptor = open(layout.files[segment.fileIndex].path, O_WRONLY)
      guard descriptor >= 0 else { return }
      var byte: UInt8 = 0xFF
      _ = pwrite(descriptor, &byte, 1, off_t(segment.offset))
      close(descriptor)
    }
  }

  @Test func theCoBudgetSplitsEngramStagingAndWholeExpertSlots() throws {
    let budget = try NativeRoutedExpertPagingBudget.read(
      totalBytes: 1_000, engramMappedBytes: 300, engramStagingRows: 10,
      engramRowBytes: 10, denseAndWorkingBytes: 100, expertBytes: 200)
    #expect(budget.engramStagingBytes == 100)
    #expect(budget.reservedBytes == 500)
    #expect(budget.routedCapacityBytes == 400)
    #expect(budget.residentSlots == 2)
  }

  @Test func theCoBudgetRefusesOverEngramSubExpertAndOverflow() throws {
    #expect(throws: NativeRoutedExpertPagingBudget.BudgetError.engramExceedsBudget(
      total: 1_000, engram: 1_100)) {
      try NativeRoutedExpertPagingBudget.read(
        totalBytes: 1_000, engramMappedBytes: 1_100, engramStagingRows: 0,
        engramRowBytes: 0, denseAndWorkingBytes: 0, expertBytes: 100)
    }
    #expect(throws: NativeRoutedExpertPagingBudget.BudgetError.workingSetExceedsBudget(
      required: 1_100, total: 1_000)) {
      try NativeRoutedExpertPagingBudget.read(
        totalBytes: 1_000, engramMappedBytes: 400, engramStagingRows: 0,
        engramRowBytes: 0, denseAndWorkingBytes: 700, expertBytes: 100)
    }
    #expect(throws: NativeRoutedExpertPagingBudget.BudgetError.capacityBelowOneExpert(
      capacity: 500, expert: 600)) {
      try NativeRoutedExpertPagingBudget.read(
        totalBytes: 1_000, engramMappedBytes: 400, engramStagingRows: 0,
        engramRowBytes: 0, denseAndWorkingBytes: 100, expertBytes: 600)
    }
    #expect(throws: NativeRoutedExpertPagingBudget.BudgetError.self) {
      try NativeRoutedExpertPagingBudget.read(
        totalBytes: UInt64.max, engramMappedBytes: 0, engramStagingRows: Int.max,
        engramRowBytes: Int.max, denseAndWorkingBytes: 0, expertBytes: 100)
    }
  }

  @Test func readAheadNormalisesDuplicateAndOutOfRangeIds() {
    #expect(
      NativeRoutedExpertPrefetchCoordinator.normalized(
        experts: [5, 5, 70, -1, 7, 6], count: 64, depth: 2) == [5, 7])
    #expect(
      NativeRoutedExpertPrefetchCoordinator.normalized(
        experts: [1, 2], count: 0, depth: 4).isEmpty)
    #expect(
      NativeRoutedExpertPrefetchCoordinator.normalized(
        experts: [1, 2], count: 8, depth: 0).isEmpty)
  }

  @Test func theCoordinatorSchedulesTheNextMoeLayerWithinTheBudget() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let pager = try NativeVerifiedRoutedExpertPager(
      layout: fixture.layout, integrity: fixture.integrity,
      capacityBytes: UInt64(fixture.layout.expertBytes) * 2, prefetchDepth: 2)
    let plan = NativeDeepseekRoutedExpertPagingPlan(
      routedExperts: 64, topK: 6, moeLayers: [1, 3, 5],
      expertBytes: UInt64(fixture.layout.expertBytes),
      capacityBytes: UInt64(fixture.layout.expertBytes) * 4, residentSlots: 4,
      prefetchDepth: 4, engramMappedBytes: 512)
    let budget = try NativeRoutedExpertPagingBudget.read(
      totalBytes: 10_000, engramMappedBytes: 512, engramStagingRows: 10,
      engramRowBytes: 10, denseAndWorkingBytes: 4_000,
      expertBytes: UInt64(fixture.layout.expertBytes))
    let coordinator = try NativeRoutedExpertPrefetchCoordinator(
      pager: pager.pager, plan: plan, budget: budget, prefetchDepth: 2)
    #expect(coordinator.prefetch(layer: 1, experts: [2, 2, 99, 0]) == [2, 0])
    let next = coordinator.prefetchNextLayer(after: 1, predicted: [2, 0, 2])
    #expect(next?.layer == 3)
    #expect(next?.experts == [2, 0])
    #expect(coordinator.prefetchNextLayer(after: 5, predicted: [1]) == nil)
    #expect(coordinator.telemetry.issued == 4)
    #expect(coordinator.telemetry.nextLayerIssued == 2)
    #expect(coordinator.canStageEngram(rows: 5, dimension: 5))
    #expect(!coordinator.canStageEngram(rows: 6, dimension: 5))
  }

  @Test func theLRUEvictsReadAheadBeforeDemandAndThenOldestDemand() {
    var policy = NativeExpertLRUPolicy(capacity: 2)
    let first = NativeExpertLRUPolicy.Key(layer: 0, expert: 0)
    let readAhead = NativeExpertLRUPolicy.Key(layer: 0, expert: 1)
    let second = NativeExpertLRUPolicy.Key(layer: 0, expert: 2)
    #expect(policy.insert(first, prefetched: false).isEmpty)
    #expect(policy.insert(readAhead, prefetched: true).isEmpty)
    // The newer read-ahead entry leaves before the older demand entry.
    #expect(policy.insert(second, prefetched: false) == [readAhead])
    #expect(policy.resident == [first, second])
    #expect(policy.insert(.init(layer: 1, expert: 0), prefetched: false) == [first])
    // Touching the remaining entry makes the other the least recently used.
    policy.touch(second)
    #expect(policy.evictionCandidate == .init(layer: 1, expert: 0))

    // A consumed read-ahead entry is promoted: it no longer leaves before demand entries.
    var promoted = NativeExpertLRUPolicy(capacity: 2)
    let a = NativeExpertLRUPolicy.Key(layer: 0, expert: 0)
    let b = NativeExpertLRUPolicy.Key(layer: 0, expert: 1)
    let c = NativeExpertLRUPolicy.Key(layer: 0, expert: 2)
    #expect(promoted.insert(a, prefetched: true).isEmpty)
    #expect(promoted.insert(b, prefetched: false).isEmpty)
    promoted.promote(a)
    #expect(promoted.insert(c, prefetched: false) == [b])
  }

  @Test func residentAndSSDPagedRoutedExpertsProduceBitIdenticalOutput() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let verified = try NativeVerifiedRoutedExpertPager(
      layout: fixture.layout, integrity: fixture.integrity,
      capacityBytes: UInt64(fixture.layout.expertBytes), prefetchDepth: 2)
    let token: [Float] = [0.5, -1.25, 2.0]
    let routing = [
      NativeRoutedExpertForward.Routing(expert: 2, weight: 0.75),
      NativeRoutedExpertForward.Routing(expert: 0, weight: 0.25),
    ]
    let resident = try NativeRoutedExpertForward.run(
      hidden: Fixture.hidden, intermediate: Fixture.intermediate, token: token, routing: routing
    ) { expert in
      fixture.expertWeights[expert]!
    }
    let paged = try NativeRoutedExpertForward.run(
      hidden: Fixture.hidden, intermediate: Fixture.intermediate, token: token, routing: routing
    ) { expert in
      Self.floats(try verified.expert(layer: 1, expert: expert))
    }
    #expect(resident.map(\.bitPattern) == paged.map(\.bitPattern))
    #expect(resident != [Float](repeating: 0, count: Fixture.hidden))
    // One slot and two experts: the second read evicted the first, so the bytes came from SSD again.
    #expect(verified.pager.telemetry.misses >= 2)
    #expect(verified.telemetry.reads == 2)
    #expect(verified.telemetry.integrityFailures == 0)
  }

  @Test func aChangedExpertByteIsRefusedByDigestInsteadOfServed() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    fixture.corrupt(expert: 0)
    let verified = try NativeVerifiedRoutedExpertPager(
      layout: fixture.layout, integrity: fixture.integrity,
      capacityBytes: UInt64(fixture.layout.expertBytes))
    #expect(throws: NativeRoutedExpertIntegrity.IntegrityError.digestMismatch(layer: 1, expert: 0)) {
      _ = try verified.expert(layer: 1, expert: 0)
    }
    #expect(verified.telemetry.integrityFailures == 1)
    #expect(verified.telemetry.verified == 0)
  }

  @Test func theIntegrityManifestMustCoverEveryExpertExactly() throws {
    let fixture = try Fixture()
    defer { fixture.remove() }
    let records = fixture.integrity.entries.map { key, entry in
      NativeRoutedExpertIntegrityManifest.Record(
        layer: key.layer, expert: key.expert, bytes: entry.bytes, digest: entry.digest)
    }
    let missing = NativeRoutedExpertIntegrityManifest(
      version: 1, algorithm: "sha256", experts: records.filter { $0.expert != 2 })
    #expect(throws: NativeRoutedExpertIntegrity.IntegrityError.missingRecord(layer: 1, expert: 2)) {
      try NativeRoutedExpertIntegrity(manifest: missing, layout: fixture.layout)
    }
    let unknown = NativeRoutedExpertIntegrityManifest(
      version: 1, algorithm: "sha256",
      experts: records + [
        .init(layer: 1, expert: 9, bytes: records[0].bytes, digest: records[0].digest)
      ])
    #expect(throws: NativeRoutedExpertIntegrity.IntegrityError.unknownRecord(layer: 1, expert: 9)) {
      try NativeRoutedExpertIntegrity(manifest: unknown, layout: fixture.layout)
    }
  }

  @Test func theForwardRefusesBadGeometryAndWeights() throws {
    #expect(throws: NativeRoutedExpertForward.ForwardError.shapeMismatch(expected: 3, found: 2)) {
      try NativeRoutedExpertForward.run(
        hidden: 3, intermediate: 4, token: [1, 2],
        routing: [.init(expert: 0, weight: 1)]) { _ in [] }
    }
    #expect(throws: NativeRoutedExpertForward.ForwardError.emptyRouting) {
      try NativeRoutedExpertForward.run(
        hidden: 3, intermediate: 4, token: [1, 2, 3], routing: []) { _ in [] }
    }
    #expect(throws: NativeRoutedExpertForward.ForwardError.expertWeightsMismatch(
      expert: 0, expected: 36, found: 3)) {
      try NativeRoutedExpertForward.run(
        hidden: 3, intermediate: 4, token: [1, 2, 3],
        routing: [.init(expert: 0, weight: 1)]) { _ in [1, 2, 3] }
    }
  }
}
