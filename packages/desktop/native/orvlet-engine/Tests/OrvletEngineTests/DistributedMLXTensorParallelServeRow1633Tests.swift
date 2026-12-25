// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 1633 serve-mode and baseline source tests: the request failure codes the wire names, the
/// session-ending exit statuses, streaming text deltas, step means, and row 1197's planner placement
/// for the layer-sharded baseline. The two-process runs are `mlx-tp-serve` and `mlx-ring-generate
/// --placement planner` (receipts under docs/parity-workstreams/receipts/1633-closeout-20261020/).
@Suite struct DistributedMLXTensorParallelServeRow1633Tests {
  @Test func ringFailuresReachTheWireWithTheirCode() {
    // A lost peer is the ring's 503 (row 1187, "Ring API server"); an expired step or SIGTERM during
    // the request is a 502. Every one names its code.
    for (code, status) in [("peer_lost", 503), ("timeout", 502), ("cancelled", 502)] {
      let failure = CoreFailure(code: code, message: "reason")
      #expect(LocalModelServer.wireCode(for: failure) == code)
      #expect(LocalModelServer.status(for: failure) == status)
      #expect(LocalModelServer.message(for: failure) == "reason")
    }
    #expect(LocalModelServer.wireCode(for: CoreFailure(code: "model_not_found", message: "")) == nil)
  }

  @Test func sessionEndingFailuresMapToTheCommandsExitStatuses() {
    #expect(DistributedMLXTensorParallelServeRow1633.exitStatus(for: "timeout") == 75)
    #expect(DistributedMLXTensorParallelServeRow1633.exitStatus(for: "cancelled") == 143)
    #expect(DistributedMLXTensorParallelServeRow1633.exitStatus(for: "peer_lost") == 1)
    #expect(DistributedMLXTensorParallelServeRow1633.exitStatus(for: "rank_divergence") == 1)
  }

  @Test func controlOperationsAreDistinct() {
    let operations = [DistributedMLXTensorParallelServeRow1633.Operation.end, DistributedMLXTensorParallelServeRow1633.Operation.forward,
      DistributedMLXTensorParallelServeRow1633.Operation.shutdown]
    #expect(Set(operations).count == 3)
    // `forward` keeps mlx-tp-generate's value, so both commands read the same control word.
    #expect(DistributedMLXTensorParallelServeRow1633.Operation.forward == DistributedMLXTensorParallelGenerationRow1633.Control.forward)
  }

  @Test func textDeltasHoldBackIncompleteUTF8() {
    #expect(DistributedMLXTensorParallelServeRow1633.delta(previous: "", full: "Red") == "Red")
    #expect(DistributedMLXTensorParallelServeRow1633.delta(previous: "Red", full: "Red, blue") == ", blue")
    #expect(DistributedMLXTensorParallelServeRow1633.delta(previous: "Red", full: "Red") == nil)
    #expect(DistributedMLXTensorParallelServeRow1633.delta(previous: "Red", full: "Red \u{FFFD}") == nil)
    #expect(DistributedMLXTensorParallelServeRow1633.delta(previous: "Red", full: "Rod") == nil)
  }

  @Test func stepMeansAreColumnMeans() {
    let means = DistributedMLXTensorParallelServeRow1633.meanColumns([[10, 4, 6, 58], [20, 8, 12, 58]])
    #expect(means == [15, 6, 9, 58])
    #expect(DistributedMLXTensorParallelServeRow1633.meanColumns([]).isEmpty)
  }

  @Test func servedModelIsNamedAsTensorParallel() {
    let id = DistributedMLXTensorParallelServeRow1633.modelID(directory: URL(fileURLWithPath: "/models/mlx-community--Qwen3-0.6B-bf16/"))
    #expect(id == "tensor-parallel/mlx-community--Qwen3-0.6B-bf16")
  }

  @Test func plannerPlacementIsRow1197sMemoryWeightedPlan() throws {
    let group = DistributedMLXRingConfiguration(groupID: "two-mac", ranks: [.init(host: "169.254.80.1", port: 47101),
      .init(host: "169.254.80.2", port: 47101)], allowLoopback: nil)
    // Equal memory: 28 layers split 14/14, the same as the even split.
    let even = try DistributedMLXRingGenerationRow1187.plannerPlacement(configuration: group, memory: [64 << 30, 64 << 30], layers: 28)
    #expect(even.map { [$0.0, $0.1] } == [[0, 14], [14, 28]])
    #expect(even.map { [$0.0, $0.1] } == DistributedMLXRingGenerationRow1187.placement(layers: 28, size: 2).map { [$0.0, $0.1] })
    // A Mac with three times the memory takes about three quarters of the layers.
    let weighted = try DistributedMLXRingGenerationRow1187.plannerPlacement(configuration: group, memory: [96 << 30, 32 << 30], layers: 28)
    #expect(weighted.map { [$0.0, $0.1] } == [[0, 21], [21, 28]])
    // The plan covers every layer contiguously and the planner's own validation applies.
    #expect(throws: CoreFailure.self) {
      try DistributedMLXRingGenerationRow1187.plannerPlacement(configuration: group, memory: [1 << 30], layers: 28)
    }
    let publicGroup = DistributedMLXRingConfiguration(groupID: "x", ranks: [.init(host: "10.0.0.1", port: 47101),
      .init(host: "10.0.0.2", port: 47101)], allowLoopback: nil)
    #expect(throws: CoreFailure.self) {
      try DistributedMLXRingGenerationRow1187.plannerPlacement(configuration: publicGroup, memory: [1 << 30, 1 << 30], layers: 1)
    }
  }
}
