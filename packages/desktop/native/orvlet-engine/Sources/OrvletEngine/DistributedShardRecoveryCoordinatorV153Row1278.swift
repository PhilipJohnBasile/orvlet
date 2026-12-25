// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/// Owns the active and proposed shard maps while an external cluster host prepares peer loads.
///
/// The cluster host reports its 30-second liveness decision here. It must cancel the failed
/// generation and release reachable workers' KV state before proposing a replacement. This actor
/// keeps inference unavailable until every peer in the replacement plan acknowledges readiness.
actor DistributedShardRecoveryCoordinatorV153Row1278 {
  enum InitializationFailure: Error, Equatable {
    case invalidInitialPlacement
  }

  enum ReadinessResult: Equatable, Sendable {
    case ignored
    case accepted
    case committed
    case rejected
  }

  enum Status: Equatable, Sendable {
    case available(DistributedShardRecoveryPolicyV153Row1278.Placement)
    case preparing(DistributedShardRecoveryPolicyV153Row1278.Placement, acknowledgements: Set<String>)
    case unavailable(DistributedShardRecoveryPolicyV153Row1278.UnavailableReason)
  }

  private let layerWeightBytes: [UInt64]
  private var activePlacement: DistributedShardRecoveryPolicyV153Row1278.Placement?
  private var proposedPlacement: DistributedShardRecoveryPolicyV153Row1278.Placement?
  private var readyPeerIDs = Set<String>()
  private var unavailableReason: DistributedShardRecoveryPolicyV153Row1278.UnavailableReason?

  init(
    initialPlacement: DistributedShardRecoveryPolicyV153Row1278.Placement,
    layerWeightBytes: [UInt64]
  ) throws {
    guard DistributedShardRecoveryPolicyV153Row1278.isValidPlacement(
      initialPlacement, layerWeightBytes: layerWeightBytes
    ) else { throw InitializationFailure.invalidInitialPlacement }
    self.activePlacement = initialPlacement
    self.layerWeightBytes = layerWeightBytes
  }

  func status() -> Status {
    if let proposedPlacement { return .preparing(proposedPlacement, acknowledgements: readyPeerIDs) }
    if let activePlacement { return .available(activePlacement) }
    return .unavailable(unavailableReason ?? .noEligiblePeers)
  }

  /// The active map is unavailable as soon as a peer is lost. A replacement remains pending until
  /// its full prepare barrier commits. Another peer loss during preparation invalidates that
  /// proposal and derives a new complete proposal from its survivors.
  func peerTimedOut(
    peerID: String,
    observedGeneration: UInt64,
    candidates: [DistributedShardRecoveryPolicyV153Row1278.Candidate]
  ) -> DistributedShardRecoveryPolicyV153Row1278.Decision {
    guard let basis = proposedPlacement ?? activePlacement else {
      return .unavailable(unavailableReason ?? .noEligiblePeers)
    }

    let decision = DistributedShardRecoveryPolicyV153Row1278.rebalance(
      current: basis,
      failedPeerID: peerID,
      observedGeneration: observedGeneration,
      layerWeightBytes: layerWeightBytes,
      candidates: candidates
    )
    switch decision {
    case let .proposed(placement):
      activePlacement = nil
      proposedPlacement = placement
      readyPeerIDs.removeAll(keepingCapacity: true)
      unavailableReason = nil
    case let .unavailable(reason):
      activePlacement = nil
      proposedPlacement = nil
      readyPeerIDs.removeAll(keepingCapacity: true)
      unavailableReason = reason
    case .ignored:
      break
    }
    return decision
  }

  /// Records a peer's response for exactly the pending generation, plan, range, and capacity.
  /// Digest or range mismatch by an assigned peer fails recovery closed; stale replies are ignored.
  func acknowledgeReady(
    peerID: String,
    generation: UInt64,
    modelDigest: String,
    planDigest: String,
    firstLayer: Int,
    endLayerExclusive: Int,
    loadedWeightBytes: UInt64,
    layerCapacityBytes: UInt64
  ) -> ReadinessResult {
    guard let pending = proposedPlacement, generation == pending.generation,
      let assignment = pending.plan.assignments.first(where: { $0.nodeID == peerID }) else { return .ignored }

    guard modelDigest == pending.plan.modelDigest, planDigest == pending.plan.planDigest else {
      activePlacement = nil
      proposedPlacement = nil
      readyPeerIDs.removeAll(keepingCapacity: true)
      unavailableReason = .peerRejected
      return .rejected
    }

    guard firstLayer == assignment.firstLayer,
      endLayerExclusive == assignment.endLayerExclusive,
      loadedWeightBytes == assignment.weightBytes,
      layerCapacityBytes >= assignment.weightBytes else {
      activePlacement = nil
      proposedPlacement = nil
      readyPeerIDs.removeAll(keepingCapacity: true)
      unavailableReason = .peerRejected
      return .rejected
    }

    readyPeerIDs.insert(peerID)
    let requiredPeerIDs = Set(pending.plan.assignments.map(\.nodeID))
    guard readyPeerIDs == requiredPeerIDs else { return .accepted }

    activePlacement = pending
    proposedPlacement = nil
    readyPeerIDs.removeAll(keepingCapacity: true)
    unavailableReason = nil
    return .committed
  }

  /// A peer that cannot load its assigned range aborts the whole proposal; the old topology has
  /// already been invalidated and is never silently resumed.
  @discardableResult
  func rejectReady(peerID: String, generation: UInt64) -> Bool {
    guard let pending = proposedPlacement, generation == pending.generation,
      pending.plan.assignments.contains(where: { $0.nodeID == peerID }) else { return false }
    activePlacement = nil
    proposedPlacement = nil
    readyPeerIDs.removeAll(keepingCapacity: true)
    unavailableReason = .peerRejected
    return true
  }
}
