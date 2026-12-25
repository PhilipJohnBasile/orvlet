// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing
@testable import OrvletEngine

struct DistributedInferenceTopologyV153Row1197Tests {
  private func node(_ id: String, _ memory: UInt64, address: String? = nil,
    port: Int = 52_000) -> DistributedInferenceNode {
    DistributedInferenceNode(id: id, displayName: id, address: address ?? "192.168.1.\(id == "leader" ? "10" : "11")",
      port: port, availableMemoryBytes: memory)
  }

  @Test func acceptsOnlyPrivateAndTailscaleIPv4() {
    #expect(DistributedInferenceNode.isAllowedLocalIPv4("10.0.0.3"))
    #expect(DistributedInferenceNode.isAllowedLocalIPv4("172.16.1.2"))
    #expect(DistributedInferenceNode.isAllowedLocalIPv4("172.31.255.254"))
    #expect(DistributedInferenceNode.isAllowedLocalIPv4("192.168.1.20"))
    #expect(DistributedInferenceNode.isAllowedLocalIPv4("100.64.0.1"))
    #expect(DistributedInferenceNode.isAllowedLocalIPv4("100.127.255.254"))
    #expect(DistributedInferenceNode.isAllowedLocalIPv4("169.254.1.1"))
    #expect(!DistributedInferenceNode.isAllowedLocalIPv4("0.0.0.0"))
    #expect(!DistributedInferenceNode.isAllowedLocalIPv4("127.0.0.1"))
    #expect(!DistributedInferenceNode.isAllowedLocalIPv4("169.255.1.1"))
    #expect(!DistributedInferenceNode.isAllowedLocalIPv4("172.32.0.1"))
    #expect(!DistributedInferenceNode.isAllowedLocalIPv4("100.128.0.1"))
    #expect(!DistributedInferenceNode.isAllowedLocalIPv4("8.8.8.8"))
    #expect(!DistributedInferenceNode.isAllowedLocalIPv4("192.168.001.1"))
  }

  @Test func balancesContiguousLayerRangesByMemoryInStableNodeOrder() throws {
    let nodes = [node("leader", 8), node("worker-a", 16), node("worker-b", 8, address: "10.0.0.12")]
    let plan = try DistributedInferenceLayerPlan.make(nodes: nodes, layerCount: 24)

    #expect(plan.allocations.map(\.nodeID) == ["leader", "worker-a", "worker-b"])
    #expect(plan.allocations.map(\.firstLayer) == [0, 6, 18])
    #expect(plan.allocations.map(\.layerCount) == [6, 12, 6])
    #expect(plan.allocations.last?.endLayer == 24)
    #expect(abs(plan.memoryShares.reduce(0, +) - 1) < 0.0001)
  }

  @Test func rejectsDuplicateNodesBadEndpointsAndTooFewLayers() {
    #expect(throws: CoreFailure.self) {
      try DistributedInferenceLayerPlan.make(nodes: [node("leader", 8), node("leader", 8, address: "10.0.0.12")], layerCount: 8)
    }
    #expect(throws: CoreFailure.self) {
      try DistributedInferenceLayerPlan.make(nodes: [node("leader", 8), node("worker", 8, address: "192.168.1.10")], layerCount: 8)
    }
    #expect(throws: CoreFailure.self) {
      try DistributedInferenceLayerPlan.make(nodes: [node("leader", 8), node("worker", 8, address: "8.8.8.8")], layerCount: 8)
    }
    #expect(throws: CoreFailure.self) {
      try DistributedInferenceLayerPlan.make(nodes: [node("leader", 8), node("worker", 8, address: "10.0.0.12")], layerCount: 1)
    }
    #expect(throws: CoreFailure.self) {
      try DistributedInferenceLayerPlan.make(nodes: (0..<9).map { index in
        node("node-\(index)", 8, address: "10.0.0.\(index + 1)")
      }, layerCount: 16)
    }
    #expect(throws: CoreFailure.self) {
      try DistributedInferenceLayerPlan.make(nodes: [node("leader", 8), node("worker", 8, port: 80)], layerCount: 8)
    }
    #expect(throws: CoreFailure.self) {
      try DistributedInferenceLayerPlan.make(nodes: [node("leader", UInt64.max), node("worker", 1, address: "10.0.0.12")], layerCount: 8)
    }
  }

  // Row 1197 capacity admission: weight bytes against each node's advertised memory.
  @Test func movesLayersAwayFromANodeWhoseMemoryCannotHoldItsShare() throws {
    // 22 layers of 100 bytes. Memory-weighted counts are 9/9/4, but worker-b holds only 3 layers;
    // its extra layer moves to the node with the most room left (the leader on a tie).
    let nodes = [node("leader", 1_000), node("worker-a", 1_000), node("worker-b", 300, address: "10.0.0.12")]
    #expect(try DistributedInferenceLayerPlan.make(nodes: nodes, layerCount: 22).allocations.map(\.layerCount) == [9, 9, 4])
    let plan = try DistributedInferenceLayerPlan.make(nodes: nodes, layerCount: 22, modelWeightBytes: 2_200)
    #expect(plan.allocations.map(\.layerCount) == [10, 9, 3])
    #expect(plan.allocations.map(\.firstLayer) == [0, 10, 19])
    #expect(plan.allocations.last?.endLayer == 22)
    for (allocation, node) in zip(plan.allocations, nodes) {
      #expect(UInt64(allocation.layerCount) * 100 <= node.availableMemoryBytes)
    }
    // The tensor split follows the capacity-checked counts.
    #expect(plan.memoryShares.map { ($0 * 22).rounded() } == [10, 9, 3])
    #expect(try DistributedInferenceLayerPlan.make(nodes: nodes, layerCount: 22, modelWeightBytes: 2_200) == plan)
  }

  @Test func keepsTheMemoryWeightedPlanWhenEveryShareFits() throws {
    let nodes = [node("leader", 8_000), node("worker-a", 16_000), node("worker-b", 8_000, address: "10.0.0.12")]
    let plan = try DistributedInferenceLayerPlan.make(nodes: nodes, layerCount: 24, modelWeightBytes: 2_400)
    #expect(plan.allocations.map(\.layerCount) == [6, 12, 6])
  }

  @Test func reportsPlacementUnavailableNamingTheUnplaceableRemainder() throws {
    // 32 layers of 1,000 bytes; the nodes hold 10 + 12 = 22 layers, so 10 layers cannot be placed.
    let nodes = [node("leader", 10_500), node("worker-a", 12_999)]
    do {
      _ = try DistributedInferenceLayerPlan.make(nodes: nodes, layerCount: 32, modelWeightBytes: 32_000)
      Issue.record("an over-capacity model must not be planned")
    } catch let failure as CoreFailure {
      #expect(failure.code == "resource_pressure")
      #expect(failure.message.hasPrefix("Placement unavailable:"))
      #expect(failure.message.contains("hold only 22 layers"))
      #expect(failure.message.contains("10 layers (10000 bytes) cannot be placed"))
    }
    // A paired node that cannot hold a single layer is named, not silently dropped.
    do {
      _ = try DistributedInferenceLayerPlan.make(nodes: [node("leader", 100_000), node("worker-a", 999)],
        layerCount: 32, modelWeightBytes: 32_000)
      Issue.record("a node without room for one layer must be refused")
    } catch let failure as CoreFailure {
      #expect(failure.message.contains("cluster node worker-a"))
      #expect(failure.message.contains("less than one layer"))
    }
    // Exactly enough room is a complete placement.
    let exact = try DistributedInferenceLayerPlan.make(nodes: [node("leader", 16_000), node("worker-a", 16_000)],
      layerCount: 32, modelWeightBytes: 32_000)
    #expect(exact.allocations.map(\.layerCount) == [16, 16])
    #expect(throws: CoreFailure.self) {
      try DistributedInferenceLayerPlan.make(nodes: [node("leader", 16_000), node("worker-a", 16_000)],
        layerCount: 32, modelWeightBytes: 0)
    }
  }
}
