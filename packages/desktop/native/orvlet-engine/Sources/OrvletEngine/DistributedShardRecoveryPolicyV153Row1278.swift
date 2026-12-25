// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

/// Produces a complete replacement pipeline plan after an approved worker is lost.
///
/// The live cluster owner supplies only peers that are reachable, already approved for the same
/// cluster, and have verified local model files matching the plan's digest. This policy does not
/// admit peers or move model files. The caller prepares the proposed plan on every worker and
/// publishes it only after all workers acknowledge the same plan and generation.
struct DistributedShardRecoveryPolicyV153Row1278: Sendable {
  struct Placement: Equatable, Sendable {
    let generation: UInt64
    let approvedPeerIDs: Set<String>
    let plan: DistributedPipelinePlan
  }

  struct Candidate: Equatable, Sendable {
    let node: DistributedPipelinePlan.Node
    let verifiedModelDigest: String
    let isLive: Bool
  }

  enum IgnoreReason: Equatable, Sendable {
    case stalePlacement
    case peerNotAssigned
  }

  enum UnavailableReason: Equatable, Sendable {
    case invalidCurrentPlacement
    case invalidCandidates
    case generationExhausted
    case noEligiblePeers
    case insufficientCapacity
    case peerRejected
  }

  enum Decision: Equatable, Sendable {
    case proposed(Placement)
    case ignored(IgnoreReason)
    case unavailable(UnavailableReason)
  }

  /// Replans the full model over live, approved workers holding the same verified model snapshot.
  /// Stale loss notifications and infeasible capacity never produce a partial layer map.
  static func rebalance(
    current: Placement,
    failedPeerID: String,
    observedGeneration: UInt64,
    layerWeightBytes: [UInt64],
    candidates: [Candidate]
  ) -> Decision {
    guard observedGeneration == current.generation else { return .ignored(.stalePlacement) }
    guard isValidPlacement(current, layerWeightBytes: layerWeightBytes) else {
      return .unavailable(.invalidCurrentPlacement)
    }
    guard current.plan.assignments.contains(where: { $0.nodeID == failedPeerID }) else {
      return .ignored(.peerNotAssigned)
    }
    guard candidatesHaveUniqueIDs(candidates) else { return .unavailable(.invalidCandidates) }
    guard current.generation < UInt64.max else { return .unavailable(.generationExhausted) }

    let eligible = candidates
      .filter {
        $0.isLive && $0.node.id != failedPeerID && current.approvedPeerIDs.contains($0.node.id)
          && $0.verifiedModelDigest == current.plan.modelDigest
      }
      // Survivors keep their order from the invalidated plan (its rank 0 is the coordinator that
      // embeds and samples); approved peers outside that plan follow by id. Deterministic either way.
      .sorted { left, right in
        let order = current.plan.assignments.map(\.nodeID)
        switch (order.firstIndex(of: left.node.id), order.firstIndex(of: right.node.id)) {
        case let (l?, r?): return l < r
        case (.some, nil): return true
        case (nil, .some): return false
        case (nil, nil): return left.node.id < right.node.id
        }
      }

    guard !eligible.isEmpty else { return .unavailable(.noEligiblePeers) }
    guard (2...64).contains(eligible.count) else { return .unavailable(.insufficientCapacity) }

    do {
      let nextPlan = try DistributedPipelinePlan.make(
        modelDigest: current.plan.modelDigest,
        layerWeightBytes: layerWeightBytes,
        nodes: eligible.map(\.node)
      )
      return .proposed(Placement(
        generation: current.generation + 1,
        approvedPeerIDs: current.approvedPeerIDs,
        plan: nextPlan
      ))
    } catch DistributedPipelinePlan.Failure.noContiguousPlanFits {
      return .unavailable(.insufficientCapacity)
    } catch DistributedPipelinePlan.Failure.invalidLayerWeights {
      return .unavailable(.insufficientCapacity)
    } catch DistributedPipelinePlan.Failure.modelWeightsOverflow {
      return .unavailable(.invalidCurrentPlacement)
    } catch {
      return .unavailable(.invalidCandidates)
    }
  }

  static func isValidPlacement(_ placement: Placement, layerWeightBytes: [UInt64]) -> Bool {
    do { try placement.plan.validate() } catch { return false }
    guard (2...4096).contains(layerWeightBytes.count), layerWeightBytes.allSatisfy({ $0 > 0 }),
      layerWeightBytes.count == placement.plan.layerCount,
      !placement.plan.assignments.isEmpty else { return false }

    var nextLayer = 0
    var assignedPeerIDs = Set<String>()
    for assignment in placement.plan.assignments {
      guard placement.approvedPeerIDs.contains(assignment.nodeID),
        assignedPeerIDs.insert(assignment.nodeID).inserted,
        assignment.firstLayer == nextLayer,
        assignment.endLayerExclusive <= layerWeightBytes.count else { return false }
      var expectedWeightBytes: UInt64 = 0
      for layer in layerWeightBytes[assignment.firstLayer..<assignment.endLayerExclusive] {
        let (sum, overflow) = expectedWeightBytes.addingReportingOverflow(layer)
        guard !overflow else { return false }
        expectedWeightBytes = sum
      }
      guard expectedWeightBytes == assignment.weightBytes else { return false }
      nextLayer = assignment.endLayerExclusive
    }
    return nextLayer == placement.plan.layerCount
  }

  private static func candidatesHaveUniqueIDs(_ candidates: [Candidate]) -> Bool {
    guard candidates.count <= 64 else { return false }
    var seen = Set<String>()
    return candidates.allSatisfy { candidate in
      let nodeID = candidate.node.id
      return !nodeID.isEmpty && nodeID.utf8.count <= 128
        && candidate.node.layerCapacityBytes > 0
        && DistributedPipelinePlan.validDigest(candidate.verifiedModelDigest)
        && seen.insert(nodeID).inserted
    }
  }
}
