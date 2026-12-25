// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Unit contracts for row 1113's partition and activation wire primitives. These do not qualify
/// multi-Mac inference; runtime and physical-link gates are specified separately.
@Suite struct DistributedPipelineTests {
  private static let digest = String(repeating: "a", count: 64)
  private static let planDigest = String(repeating: "b", count: 64)

  @Test func plannerProducesOrderedCompleteCapacityWeightedRanges() throws {
    let plan = try DistributedPipelinePlan.make(modelDigest: Self.digest,
      layerWeightBytes: Array(repeating: 10, count: 8),
      nodes: [.init(id: "host", layerCapacityBytes: 60), .init(id: "peer", layerCapacityBytes: 20)])

    #expect(plan.layerCount == 8)
    #expect(plan.assignments == [
      .init(nodeID: "host", firstLayer: 0, endLayerExclusive: 6, weightBytes: 60),
      .init(nodeID: "peer", firstLayer: 6, endLayerExclusive: 8, weightBytes: 20),
    ])
    let forward = DistributedActivationFrame.Header(clusterID: "cluster-1", generationID: "run-2",
      modelDigest: plan.modelDigest, planDigest: plan.planDigest, sequence: 1, fromRank: 0, toRank: 1,
      firstLayer: 0, endLayerExclusive: 6, dtype: .float16, shape: [2, 4], payloadByteCount: 16)
    #expect(plan.validates(forward))
    #expect(!plan.validates(.init(clusterID: "cluster-1", generationID: "run-2",
      modelDigest: plan.modelDigest, planDigest: Self.planDigest, sequence: 1, fromRank: 0, toRank: 1,
      firstLayer: 0, endLayerExclusive: 4, dtype: .float16, shape: [2, 4], payloadByteCount: 16)))
  }

  @Test func plannerRefusesDuplicateNodesInvalidDigestsAndImpossibleRanges() {
    let nodes = [DistributedPipelinePlan.Node(id: "a", layerCapacityBytes: 20),
      DistributedPipelinePlan.Node(id: "b", layerCapacityBytes: 20)]

    #expect(throws: DistributedPipelinePlan.Failure.invalidModelDigest) {
      try DistributedPipelinePlan.make(modelDigest: "sha256", layerWeightBytes: [10, 10], nodes: nodes)
    }
    #expect(throws: DistributedPipelinePlan.Failure.invalidNodes) {
      try DistributedPipelinePlan.make(modelDigest: Self.digest, layerWeightBytes: [10, 10],
        nodes: [nodes[0], nodes[0]])
    }
    #expect(throws: DistributedPipelinePlan.Failure.noContiguousPlanFits) {
      try DistributedPipelinePlan.make(modelDigest: Self.digest, layerWeightBytes: [30, 10, 10],
        nodes: [.init(id: "a", layerCapacityBytes: 20), .init(id: "b", layerCapacityBytes: 40)])
    }
  }

  @Test func activationFrameRoundTripsBoundedTensorMetadataAndPayload() throws {
    let payload = Data((0..<16).map(UInt8.init))
    let frame = DistributedActivationFrame(header: .init(clusterID: "cluster-1", generationID: "run_2",
      modelDigest: Self.digest, planDigest: Self.planDigest, sequence: 1, fromRank: 0, toRank: 1, firstLayer: 0,
      endLayerExclusive: 4, dtype: .float16, shape: [2, 4], payloadByteCount: 16), payload: payload)

    let decoded = try DistributedActivationFrame.decode(frame.encoded())
    #expect(decoded == frame)
    #expect(decoded.payload == payload)
  }

  @Test func activationFrameRejectsInvalidRoutesShapesAndPayloadLengths() throws {
    let validHeader = DistributedActivationFrame.Header(clusterID: "cluster-1", generationID: "run-2",
      modelDigest: Self.digest, planDigest: Self.planDigest, sequence: 1, fromRank: 0, toRank: 1, firstLayer: 0,
      endLayerExclusive: 4, dtype: .float16, shape: [2, 4], payloadByteCount: 16)

    #expect(throws: DistributedActivationFrame.Failure.payloadLengthMismatch) {
      try DistributedActivationFrame(header: validHeader, payload: Data(repeating: 0, count: 15)).encoded()
    }
    #expect(throws: DistributedActivationFrame.Failure.invalidRoute) {
      try DistributedActivationFrame(header: .init(clusterID: "cluster-1", generationID: "run-2",
        modelDigest: Self.digest, planDigest: Self.planDigest, sequence: 0, fromRank: 0, toRank: 2, firstLayer: 0,
        endLayerExclusive: 4, dtype: .float16, shape: [2, 4], payloadByteCount: 16),
        payload: Data(repeating: 0, count: 16)).encoded()
    }
    #expect(throws: DistributedActivationFrame.Failure.invalidRoute) {
      try DistributedActivationFrame(header: .init(clusterID: "cluster-1", generationID: "run-2",
        modelDigest: Self.digest, planDigest: Self.planDigest, sequence: 1, fromRank: .max, toRank: .max,
        firstLayer: 0, endLayerExclusive: 4, dtype: .float16, shape: [2, 4], payloadByteCount: 16),
        payload: Data(repeating: 0, count: 16)).encoded()
    }
    #expect(throws: DistributedActivationFrame.Failure.invalidShape) {
      try DistributedActivationFrame(header: .init(clusterID: "cluster-1", generationID: "run-2",
        modelDigest: Self.digest, planDigest: Self.planDigest, sequence: 1, fromRank: 0, toRank: 1, firstLayer: 0,
        endLayerExclusive: 4, dtype: .float16, shape: [0], payloadByteCount: 2),
        payload: Data(repeating: 0, count: 2)).encoded()
    }
  }

  @Test func activationDecoderRejectsMalformedHeaderAndTruncatedBody() throws {
    #expect(throws: DistributedActivationFrame.Failure.malformedFrame) {
      try DistributedActivationFrame.decode(Data([0, 0, 0]))
    }

    let frame = DistributedActivationFrame(header: .init(clusterID: "cluster-1", generationID: "run-2",
      modelDigest: Self.digest, planDigest: Self.planDigest, sequence: 1, fromRank: 0, toRank: 1, firstLayer: 0,
      endLayerExclusive: 4, dtype: .float16, shape: [2, 4], payloadByteCount: 16),
      payload: Data(repeating: 0, count: 16))
    let encoded = try frame.encoded()
    #expect(throws: DistributedActivationFrame.Failure.payloadLengthMismatch) {
      try DistributedActivationFrame.decode(encoded.dropLast())
    }
  }

  @Test func admissionWaitsForEveryPeerAndRejectsDuplicateOrStaleActivations() async throws {
    let plan = try DistributedPipelinePlan.make(modelDigest: Self.digest, layerWeightBytes: [10, 10], nodes: [
      .init(id: "host", layerCapacityBytes: 10), .init(id: "peer", layerCapacityBytes: 10),
    ])
    let admission = try DistributedPipelineAdmission(plan: plan, clusterID: "cluster-1", generationID: "run-2")
    var beginFailure: DistributedPipelineAdmission.Failure?
    do { try await admission.begin() } catch let error as DistributedPipelineAdmission.Failure { beginFailure = error }
    #expect(beginFailure == .peersNotReady)

    try await admission.acknowledge(nodeID: "peer", modelDigest: Self.digest, planDigest: plan.planDigest)
    try await admission.begin()
    let frame = DistributedActivationFrame(header: .init(clusterID: "cluster-1", generationID: "run-2",
      modelDigest: Self.digest, planDigest: plan.planDigest, sequence: 1, fromRank: 0, toRank: 1,
      firstLayer: 0, endLayerExclusive: 1, dtype: .float16, shape: [2, 4], payloadByteCount: 16),
      payload: Data(repeating: 0, count: 16))
    try await admission.admit(frame)
    var duplicateFailure: DistributedPipelineAdmission.Failure?
    do { try await admission.admit(frame) } catch let error as DistributedPipelineAdmission.Failure { duplicateFailure = error }
    #expect(duplicateFailure == .outOfOrderActivation)
    let staleCancel = await admission.cancel(generationID: "old-run")
    let currentCancel = await admission.cancel(generationID: "run-2")
    #expect(!staleCancel)
    #expect(currentCancel)
    var cancelledFailure: DistributedPipelineAdmission.Failure?
    do { try await admission.admit(frame) } catch let error as DistributedPipelineAdmission.Failure { cancelledFailure = error }
    #expect(cancelledFailure == .notRunning)
  }

  @Test func validationRejectsNoncontiguousPlanAssignments() throws {
    let plan = try DistributedPipelinePlan.make(modelDigest: Self.digest, layerWeightBytes: [10, 10], nodes: [
      .init(id: "host", layerCapacityBytes: 10), .init(id: "peer", layerCapacityBytes: 10),
    ])
    let first = plan.assignments[0]
    let overlappingFirst = DistributedPipelinePlan.Assignment(nodeID: first.nodeID,
      firstLayer: first.firstLayer, endLayerExclusive: first.endLayerExclusive + 1, weightBytes: first.weightBytes)
    let invalid = DistributedPipelinePlan(modelDigest: plan.modelDigest, planDigest: plan.planDigest,
      layerCount: plan.layerCount, assignments: [overlappingFirst, plan.assignments[1]])
    #expect(throws: DistributedPipelinePlan.Failure.self) { try invalid.validate() }
  }

  // Row 1102: the user's own per-peer layer allocation (custom splitter) over the same contract.
  @Test func explicitLayerCountsProduceTheRequestedContiguousRangesAndAFreshPlanDigest() throws {
    let nodes: [DistributedPipelinePlan.Node] = [
      .init(id: "host", layerCapacityBytes: 60), .init(id: "peer", layerCapacityBytes: 60),
    ]
    let weights: [UInt64] = Array(repeating: 10, count: 8)
    let balanced = try DistributedPipelinePlan.make(modelDigest: Self.digest, layerWeightBytes: weights, nodes: nodes)
    let custom = try DistributedPipelinePlan.make(modelDigest: Self.digest, layerWeightBytes: weights, nodes: nodes,
      layerCounts: [3, 5])

    #expect(balanced.assignments.map(\.endLayerExclusive) == [4, 8])
    #expect(custom.assignments == [
      .init(nodeID: "host", firstLayer: 0, endLayerExclusive: 3, weightBytes: 30),
      .init(nodeID: "peer", firstLayer: 3, endLayerExclusive: 8, weightBytes: 50),
    ])
    #expect(custom.planDigest != balanced.planDigest)
    #expect(DistributedPipelinePlan.validDigest(custom.planDigest))
    try custom.validate()
    // Peers acknowledge the custom plan's digest, so a stale balanced-plan frame is rejected.
    let header = DistributedActivationFrame.Header(clusterID: "cluster-1", generationID: "run-1",
      modelDigest: custom.modelDigest, planDigest: balanced.planDigest, sequence: 1, fromRank: 0, toRank: 1,
      firstLayer: 0, endLayerExclusive: 4, dtype: .float16, shape: [1, 4], payloadByteCount: 8)
    #expect(!custom.validates(header))
    // The same counts give the same digest: an allocation is reproducible across peers.
    let again = try DistributedPipelinePlan.make(modelDigest: Self.digest, layerWeightBytes: weights, nodes: nodes,
      layerCounts: [3, 5])
    #expect(again == custom)
  }

  @Test func explicitLayerCountsFailClosedInsteadOfRebalancing() {
    let nodes: [DistributedPipelinePlan.Node] = [
      .init(id: "host", layerCapacityBytes: 40), .init(id: "peer", layerCapacityBytes: 60),
    ]
    let weights: [UInt64] = Array(repeating: 10, count: 8)

    // Wrong count of entries, a zero range, and a total that misses or overshoots the model.
    for counts in [[8], [0, 8], [3, 4], [5, 5], [2, 2, 4]] {
      #expect(throws: DistributedPipelinePlan.Failure.invalidLayerCounts) {
        try DistributedPipelinePlan.make(modelDigest: Self.digest, layerWeightBytes: weights, nodes: nodes,
          layerCounts: counts)
      }
    }
    // Absurd counts throw too: a count beyond the model, or one whose sum would overflow `Int`,
    // is rejected before any arithmetic can trap (verifier finding, row 1102).
    for counts in [[Int.max, 1], [1, Int.max], [Int.max, Int.max], [9, -1], [4097, 4]] {
      #expect(throws: DistributedPipelinePlan.Failure.invalidLayerCounts) {
        try DistributedPipelinePlan.make(modelDigest: Self.digest, layerWeightBytes: weights, nodes: nodes,
          layerCounts: counts)
      }
    }
    // A range heavier than that peer's capacity names the peer and the bytes; it is not trimmed.
    #expect(throws: DistributedPipelinePlan.Failure.layerCountsExceedCapacity(nodeID: "host", weightBytes: 50,
      layerCapacityBytes: 40)) {
      try DistributedPipelinePlan.make(modelDigest: Self.digest, layerWeightBytes: weights, nodes: nodes,
        layerCounts: [5, 3])
    }
    // Membership and digest rules are unchanged by the explicit path.
    #expect(throws: DistributedPipelinePlan.Failure.invalidModelDigest) {
      try DistributedPipelinePlan.make(modelDigest: "x", layerWeightBytes: weights, nodes: nodes, layerCounts: [4, 4])
    }
    #expect(throws: DistributedPipelinePlan.Failure.invalidNodes) {
      try DistributedPipelinePlan.make(modelDigest: Self.digest, layerWeightBytes: weights,
        nodes: [nodes[0], nodes[0]], layerCounts: [4, 4])
    }
  }
}
