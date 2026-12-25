// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import XCTest
import Testing
@testable import OrvletEngine

final class DistributedShardRecoveryPolicyV153Row1278Tests: XCTestCase {
  func testLostPeerIsRemovedAndEveryLayerIsReplannedOnLiveApprovedPeers() throws {
    let current = try placement()
    let candidates = [
      candidate("mac-a", capacity: 20),
      candidate("mac-b", capacity: 20, live: false),
      candidate("mac-c", capacity: 20),
      candidate("not-approved", capacity: 100),
      candidate("wrong-snapshot", capacity: 100, digest: String(repeating: "b", count: 64)),
    ]

    guard case let .proposed(recovered) = DistributedShardRecoveryPolicyV153Row1278.rebalance(
      current: current,
      failedPeerID: "mac-b",
      observedGeneration: current.generation,
      layerWeightBytes: layerWeights,
      candidates: candidates
    ) else { return XCTFail("Expected a complete replacement placement.") }

    XCTAssertEqual(recovered.generation, current.generation + 1)
    XCTAssertEqual(recovered.approvedPeerIDs, current.approvedPeerIDs)
    XCTAssertEqual(recovered.plan.modelDigest, current.plan.modelDigest)
    XCTAssertEqual(recovered.plan.layerCount, layerWeights.count)
    XCTAssertEqual(recovered.plan.assignments.map(\.nodeID), ["mac-a", "mac-c"])
    XCTAssertEqual(recovered.plan.assignments.map(\.firstLayer), [0, 3])
    XCTAssertEqual(recovered.plan.assignments.map(\.endLayerExclusive), [3, 6])
    try recovered.plan.validate()
  }

  func testStaleTimeoutCannotReplaceCurrentPlacement() throws {
    let current = try placement()
    let decision = DistributedShardRecoveryPolicyV153Row1278.rebalance(
      current: current,
      failedPeerID: "mac-b",
      observedGeneration: current.generation - 1,
      layerWeightBytes: layerWeights,
      candidates: [candidate("mac-a", capacity: 20), candidate("mac-c", capacity: 20)]
    )
    XCTAssertEqual(decision, .ignored(.stalePlacement))
  }

  func testPeerOutsideCurrentPlanCannotTriggerRecovery() throws {
    let current = try placement()
    let decision = DistributedShardRecoveryPolicyV153Row1278.rebalance(
      current: current,
      failedPeerID: "mac-d",
      observedGeneration: current.generation,
      layerWeightBytes: layerWeights,
      candidates: [candidate("mac-a", capacity: 20), candidate("mac-c", capacity: 20)]
    )
    XCTAssertEqual(decision, .ignored(.peerNotAssigned))
  }

  func testInsufficientMemoryFailsClosedInsteadOfPublishingAnIncompletePlan() throws {
    let current = try placement()
    let decision = DistributedShardRecoveryPolicyV153Row1278.rebalance(
      current: current,
      failedPeerID: "mac-b",
      observedGeneration: current.generation,
      layerWeightBytes: layerWeights,
      candidates: [candidate("mac-a", capacity: 10), candidate("mac-c", capacity: 10)]
    )
    XCTAssertEqual(decision, .unavailable(.insufficientCapacity))
  }

  func testModelDigestMismatchCannotBeUsedAsARecoveryCandidate() throws {
    let current = try placement()
    let decision = DistributedShardRecoveryPolicyV153Row1278.rebalance(
      current: current,
      failedPeerID: "mac-b",
      observedGeneration: current.generation,
      layerWeightBytes: layerWeights,
      candidates: [
        candidate("mac-a", capacity: 20, digest: String(repeating: "b", count: 64)),
        candidate("mac-c", capacity: 20, digest: String(repeating: "c", count: 64)),
      ]
    )
    XCTAssertEqual(decision, .unavailable(.noEligiblePeers))
  }

  func testCorruptCurrentPlanAndDuplicateCandidateIDsAreRejected() throws {
    let valid = try placement()
    var assignments = valid.plan.assignments
    assignments[1] = .init(nodeID: "mac-b", firstLayer: 3, endLayerExclusive: 4, weightBytes: 5)
    let invalidPlan = DistributedPipelinePlan(
      modelDigest: valid.plan.modelDigest,
      planDigest: valid.plan.planDigest,
      layerCount: valid.plan.layerCount,
      assignments: assignments
    )
    let invalidPlacement = DistributedShardRecoveryPolicyV153Row1278.Placement(
      generation: valid.generation,
      approvedPeerIDs: valid.approvedPeerIDs,
      plan: invalidPlan
    )
    XCTAssertEqual(
      DistributedShardRecoveryPolicyV153Row1278.rebalance(
        current: invalidPlacement,
        failedPeerID: "mac-b",
        observedGeneration: valid.generation,
        layerWeightBytes: layerWeights,
        candidates: [candidate("mac-a", capacity: 20), candidate("mac-c", capacity: 20)]
      ),
      .unavailable(.invalidCurrentPlacement)
    )

    XCTAssertEqual(
      DistributedShardRecoveryPolicyV153Row1278.rebalance(
        current: valid,
        failedPeerID: "mac-b",
        observedGeneration: valid.generation,
        layerWeightBytes: layerWeights,
        candidates: [candidate("mac-a", capacity: 20), candidate("mac-a", capacity: 20)]
      ),
      .unavailable(.invalidCandidates)
    )
  }

  /// The live owner (row 1113 session) needs its coordinator to stay rank 0: survivors keep their
  /// order from the invalidated plan instead of being re-sorted by id.
  func testSurvivorsKeepTheirPreviousRankOrder() throws {
    let nodes = [Node(id: "zz-host", layerCapacityBytes: 10), Node(id: "mac-b", layerCapacityBytes: 10),
      Node(id: "mac-a", layerCapacityBytes: 10)]
    let plan = try DistributedPipelinePlan.make(
      modelDigest: String(repeating: "a", count: 64), layerWeightBytes: layerWeights, nodes: nodes
    )
    let current = Placement(generation: 3, approvedPeerIDs: Set(nodes.map(\.id)), plan: plan)
    guard case let .proposed(recovered) = DistributedShardRecoveryPolicyV153Row1278.rebalance(
      current: current, failedPeerID: "mac-b", observedGeneration: 3, layerWeightBytes: layerWeights,
      candidates: [candidate("mac-a", capacity: 20), candidate("zz-host", capacity: 20)]
    ) else { return XCTFail("Expected a replacement placement.") }
    XCTAssertEqual(recovered.plan.assignments.map(\.nodeID), ["zz-host", "mac-a"])
    XCTAssertEqual(recovered.generation, 4)
  }

  private typealias Node = DistributedPipelinePlan.Node
  private typealias Placement = DistributedShardRecoveryPolicyV153Row1278.Placement
  private typealias Candidate = DistributedShardRecoveryPolicyV153Row1278.Candidate

  private var layerWeights: [UInt64] { Array(repeating: 5, count: 6) }

  private func placement() throws -> Placement {
    let nodes = [Node(id: "mac-a", layerCapacityBytes: 10), Node(id: "mac-b", layerCapacityBytes: 10),
      Node(id: "mac-c", layerCapacityBytes: 10)]
    let plan = try DistributedPipelinePlan.make(
      modelDigest: String(repeating: "a", count: 64), layerWeightBytes: layerWeights, nodes: nodes
    )
    return Placement(generation: 7, approvedPeerIDs: Set(nodes.map(\.id)), plan: plan)
  }

  private func candidate(
    _ peerID: String,
    capacity: UInt64,
    digest: String = String(repeating: "a", count: 64),
    live: Bool = true
  ) -> Candidate {
    Candidate(node: Node(id: peerID, layerCapacityBytes: capacity), verifiedModelDigest: digest, isLive: live)
  }
}

@Suite struct DistributedShardRecoveryCoordinatorV153Row1278Tests {
  private typealias Node = DistributedPipelinePlan.Node
  private typealias Placement = DistributedShardRecoveryPolicyV153Row1278.Placement
  private typealias Candidate = DistributedShardRecoveryPolicyV153Row1278.Candidate

  @Test func commitsOnlyAfterEverySurvivorAcknowledgesTheNewGeneration() async throws {
    let layerWeights = Array(repeating: UInt64(5), count: 6)
    let initial = try initialPlacement(layerWeights: layerWeights)
    let coordinator = try DistributedShardRecoveryCoordinatorV153Row1278(
      initialPlacement: initial, layerWeightBytes: layerWeights
    )
    let candidates = [candidate("mac-a", capacity: 20), candidate("mac-b", capacity: 20, live: false),
      candidate("mac-c", capacity: 20)]

    guard case let .proposed(proposal) = await coordinator.peerTimedOut(
      peerID: "mac-b", observedGeneration: initial.generation, candidates: candidates
    ) else { return #expect(Bool(false), "Expected the disconnected peer to be removed from a new plan.") }
    #expect(await coordinator.status() == .preparing(proposal, acknowledgements: []))

    #expect(await coordinator.acknowledgeReady(
      peerID: "mac-a", generation: proposal.generation,
      modelDigest: proposal.plan.modelDigest, planDigest: proposal.plan.planDigest,
      firstLayer: 0, endLayerExclusive: 3, loadedWeightBytes: 15, layerCapacityBytes: 20
    ) == .accepted)
    #expect(await coordinator.acknowledgeReady(
      peerID: "mac-c", generation: initial.generation,
      modelDigest: proposal.plan.modelDigest, planDigest: proposal.plan.planDigest,
      firstLayer: 3, endLayerExclusive: 6, loadedWeightBytes: 15, layerCapacityBytes: 20
    ) == .ignored)
    #expect(await coordinator.status() == .preparing(proposal, acknowledgements: ["mac-a"]))

    #expect(await coordinator.acknowledgeReady(
      peerID: "mac-c", generation: proposal.generation,
      modelDigest: proposal.plan.modelDigest, planDigest: proposal.plan.planDigest,
      firstLayer: 3, endLayerExclusive: 6, loadedWeightBytes: 15, layerCapacityBytes: 20
    ) == .committed)
    #expect(await coordinator.status() == .available(proposal))
    #expect(proposal.plan.assignments.map(\.endLayerExclusive) == [3, 6])
  }

  @Test func aPeerDigestMismatchFailsTheWholeRecoveryClosed() async throws {
    let layerWeights = Array(repeating: UInt64(5), count: 6)
    let initial = try initialPlacement(layerWeights: layerWeights)
    let coordinator = try DistributedShardRecoveryCoordinatorV153Row1278(
      initialPlacement: initial, layerWeightBytes: layerWeights
    )
    guard case let .proposed(proposal) = await coordinator.peerTimedOut(
      peerID: "mac-b", observedGeneration: initial.generation,
      candidates: [candidate("mac-a", capacity: 20), candidate("mac-c", capacity: 20)]
    ) else { return #expect(Bool(false), "Expected a complete replacement plan.") }

    #expect(await coordinator.acknowledgeReady(
      peerID: "mac-a", generation: proposal.generation,
      modelDigest: String(repeating: "b", count: 64), planDigest: proposal.plan.planDigest,
      firstLayer: 0, endLayerExclusive: 3, loadedWeightBytes: 15, layerCapacityBytes: 20
    ) == .rejected)
    #expect(await coordinator.status() == .unavailable(.peerRejected))
    #expect(await coordinator.acknowledgeReady(
      peerID: "mac-c", generation: proposal.generation,
      modelDigest: proposal.plan.modelDigest, planDigest: proposal.plan.planDigest,
      firstLayer: 3, endLayerExclusive: 6, loadedWeightBytes: 15, layerCapacityBytes: 20
    ) == .ignored)
  }

  @Test(arguments: [
    (firstLayer: 1, endLayerExclusive: 4, loadedWeightBytes: UInt64(15), layerCapacityBytes: UInt64(20)),
    (firstLayer: 0, endLayerExclusive: 3, loadedWeightBytes: UInt64(10), layerCapacityBytes: UInt64(20)),
    (firstLayer: 0, endLayerExclusive: 3, loadedWeightBytes: UInt64(15), layerCapacityBytes: UInt64(14)),
  ])
  func rejectsReadinessWithoutExactRangeAndCapacityAttestation(
    firstLayer: Int,
    endLayerExclusive: Int,
    loadedWeightBytes: UInt64,
    layerCapacityBytes: UInt64
  ) async throws {
    let layerWeights = Array(repeating: UInt64(5), count: 6)
    let initial = try initialPlacement(layerWeights: layerWeights)
    let coordinator = try DistributedShardRecoveryCoordinatorV153Row1278(
      initialPlacement: initial, layerWeightBytes: layerWeights
    )
    guard case let .proposed(proposal) = await coordinator.peerTimedOut(
      peerID: "mac-b", observedGeneration: initial.generation,
      candidates: [candidate("mac-a", capacity: 20), candidate("mac-c", capacity: 20)]
    ) else { return #expect(Bool(false), "Expected a complete replacement plan.") }

    #expect(await coordinator.acknowledgeReady(
      peerID: "mac-a", generation: proposal.generation,
      modelDigest: proposal.plan.modelDigest, planDigest: proposal.plan.planDigest,
      firstLayer: firstLayer, endLayerExclusive: endLayerExclusive,
      loadedWeightBytes: loadedWeightBytes, layerCapacityBytes: layerCapacityBytes
    ) == .rejected)
    #expect(await coordinator.status() == .unavailable(.peerRejected))
  }

  @Test func aSecondPeerLossDuringPreparationReplacesThePendingPlan() async throws {
    let layerWeights = Array(repeating: UInt64(5), count: 6)
    let nodes = [Node(id: "mac-a", layerCapacityBytes: 10), Node(id: "mac-b", layerCapacityBytes: 10),
      Node(id: "mac-c", layerCapacityBytes: 10)]
    let plan = try DistributedPipelinePlan.make(
      modelDigest: String(repeating: "a", count: 64), layerWeightBytes: layerWeights, nodes: nodes
    )
    let initial = Placement(generation: 7, approvedPeerIDs: ["mac-a", "mac-b", "mac-c", "mac-d"], plan: plan)
    let coordinator = try DistributedShardRecoveryCoordinatorV153Row1278(
      initialPlacement: initial, layerWeightBytes: layerWeights
    )
    let firstCandidates = [candidate("mac-a", capacity: 20), candidate("mac-b", capacity: 20, live: false),
      candidate("mac-c", capacity: 20), candidate("mac-d", capacity: 20)]
    guard case let .proposed(firstProposal) = await coordinator.peerTimedOut(
      peerID: "mac-b", observedGeneration: initial.generation, candidates: firstCandidates
    ) else { return #expect(Bool(false), "Expected a first replacement plan.") }

    guard case let .proposed(secondProposal) = await coordinator.peerTimedOut(
      peerID: "mac-c", observedGeneration: firstProposal.generation,
      candidates: [candidate("mac-a", capacity: 20), candidate("mac-d", capacity: 20)]
    ) else { return #expect(Bool(false), "Expected the pending plan to be replaced after another peer loss.") }
    #expect(secondProposal.generation == firstProposal.generation + 1)
    #expect(secondProposal.plan.assignments.map(\.nodeID) == ["mac-a", "mac-d"])
    #expect(await coordinator.acknowledgeReady(
      peerID: "mac-a", generation: firstProposal.generation,
      modelDigest: firstProposal.plan.modelDigest, planDigest: firstProposal.plan.planDigest,
      firstLayer: 0, endLayerExclusive: 3, loadedWeightBytes: 15, layerCapacityBytes: 20
    ) == .ignored)
    #expect(await coordinator.status() == .preparing(secondProposal, acknowledgements: []))
  }

  private func initialPlacement(layerWeights: [UInt64]) throws -> Placement {
    let nodes = [Node(id: "mac-a", layerCapacityBytes: 10), Node(id: "mac-b", layerCapacityBytes: 10),
      Node(id: "mac-c", layerCapacityBytes: 10)]
    let plan = try DistributedPipelinePlan.make(
      modelDigest: String(repeating: "a", count: 64), layerWeightBytes: layerWeights, nodes: nodes
    )
    return Placement(generation: 7, approvedPeerIDs: Set(nodes.map(\.id)), plan: plan)
  }

  private func candidate(_ peerID: String, capacity: UInt64, live: Bool = true) -> Candidate {
    Candidate(node: Node(id: peerID, layerCapacityBytes: capacity),
      verifiedModelDigest: String(repeating: "a", count: 64), isLive: live)
  }
}
