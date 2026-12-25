// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The local contracts of the Engine-owned GGUF cluster (row 502,
/// specs/orvlet-engine-distributed-inference-v153-row1197.md). The real two-process run is
/// packages/services/test/ggufClusterRealModel.test.ts.
struct DistributedGGUFClusterRow502Tests {
  private static let key = String(repeating: "ab", count: 32)

  @Test func theWorkerCommandTakesItsKeyFromTheEnvironmentOnly() throws {
    let arguments = ["--listen", "192.168.1.20", "--port", "42511", "--identity", "pair-1"]
    #expect(throws: CoreFailure.self) { try ClusterWorkerCommand.parse(arguments, environment: [:]) }
    let parsed = try ClusterWorkerCommand.parse(arguments, environment: ["ORVLET_CLUSTER_PSK": Self.key])
    #expect(parsed.address == "192.168.1.20" && parsed.port == 42511 && parsed.credential.identity == "pair-1")
    #expect(parsed.threads == 0)
    #expect(throws: CoreFailure.self) {
      try ClusterWorkerCommand.parse(arguments + ["--psk", Self.key], environment: ["ORVLET_CLUSTER_PSK": Self.key])
    }
    #expect(throws: CoreFailure.self) {
      try ClusterWorkerCommand.parse(["--listen", "8.8.8.8", "--port", "42511", "--identity", "pair-1"],
        environment: ["ORVLET_CLUSTER_PSK": Self.key])
    }
    #expect(throws: CoreFailure.self) {
      try ClusterWorkerCommand.parse(arguments, environment: ["ORVLET_CLUSTER_PSK": "not-hex"])
    }
  }

  @Test func aClusterProfileNeedsPrivateUniquePeers() throws {
    let good = NativeClusterProfile(peers: [.init(id: "a", address: "10.0.0.2", port: 42511), .init(id: "b", address: "10.0.0.3", port: 42511)],
      pskIdentity: "pair-1")
    try good.validate()
    let duplicateID = NativeClusterProfile(peers: [.init(id: "a", address: "10.0.0.2", port: 42511), .init(id: "a", address: "10.0.0.3", port: 42511)],
      pskIdentity: "pair-1")
    #expect(throws: CoreFailure.self) { try duplicateID.validate() }
    let duplicateEndpoint = NativeClusterProfile(peers: [.init(id: "a", address: "10.0.0.2", port: 42511), .init(id: "b", address: "10.0.0.2", port: 42511)],
      pskIdentity: "pair-1")
    #expect(throws: CoreFailure.self) { try duplicateEndpoint.validate() }
    let leaderID = NativeClusterProfile(peers: [.init(id: "leader", address: "10.0.0.2", port: 42511)], pskIdentity: "pair-1")
    #expect(throws: CoreFailure.self) { try leaderID.validate() }
    let publicAddress = NativeClusterProfile(peers: [.init(id: "a", address: "1.2.3.4", port: 42511)], pskIdentity: "pair-1")
    #expect(throws: CoreFailure.self) { try publicAddress.validate() }
    let tooMany = NativeClusterProfile(peers: (0..<8).map { .init(id: "n\($0)", address: "10.0.0.\($0 + 2)", port: 42511) }, pskIdentity: "pair-1")
    #expect(throws: CoreFailure.self) { try tooMany.validate() }
    // Loopback pairing is the opt-in test mode only; this process did not opt in.
    if !DistributedInferenceNode.loopbackAllowedForTesting {
      let loopback = NativeClusterProfile(peers: [.init(id: "a", address: "127.0.0.1", port: 42511)], pskIdentity: "pair-1")
      #expect(throws: CoreFailure.self) { try loopback.validate() }
    }
  }

  @Test func theControlLoadDepositsTheKeyAndKeepsItOutOfTheProfile() throws {
    let json = """
      {"type":"request","id":"1","method":"load","params":{"model":"m","cluster":{"peers":[{"id":"w","address":"10.0.0.9","port":42511}],
      "pskIdentity":"pair-load","pskKey":"\(Self.key)"}}}
      """
    let request = try JSONDecoder().decode(EngineControl.Request.self, from: Data(json.utf8))
    let profile = try EngineControl.loadProfile(request.params)
    #expect(profile.cluster == NativeClusterProfile(peers: [.init(id: "w", address: "10.0.0.9", port: 42511)], pskIdentity: "pair-load"))
    #expect(ClusterCredentialStore.shared.credential(for: "pair-load")?.invitationKey == Self.key)
    let encoded = String(decoding: try JSONEncoder().encode(profile), as: UTF8.self)
    #expect(!encoded.contains(Self.key), "the profile never carries the pairing key")
    ClusterCredentialStore.shared.forget("pair-load")
    #expect(ClusterCredentialStore.shared.credential(for: "pair-load") == nil)

    let parallel = """
      {"type":"request","id":"2","method":"load","params":{"model":"m","parallel":2,"cluster":{"peers":[{"id":"w","address":"10.0.0.9","port":42511}],
      "pskIdentity":"pair-load","pskKey":"\(Self.key)"}}}
      """
    let parallelRequest = try JSONDecoder().decode(EngineControl.Request.self, from: Data(parallel.utf8))
    #expect(throws: CoreFailure.self) { try EngineControl.loadProfile(parallelRequest.params) }
    let presetWithCluster = """
      {"type":"request","id":"3","method":"load","params":{"preset":"p","cluster":{"peers":[{"id":"w","address":"10.0.0.9","port":42511}],
      "pskIdentity":"pair-load","pskKey":"\(Self.key)"}}}
      """
    let presetRequest = try JSONDecoder().decode(EngineControl.Request.self, from: Data(presetWithCluster.utf8))
    #expect(throws: CoreFailure.self) { try EngineControl.validatePresetLoad(presetRequest.params) }
  }

  @Test func thePlacementReportIsDecodedAgainstThePlanInNodeOrder() throws {
    let nodes = [
      DistributedInferenceNode(id: "leader", displayName: "This Mac", address: "10.0.0.1", port: 65_535, availableMemoryBytes: 60 << 30),
      DistributedInferenceNode(id: "worker-a", displayName: "worker-a", address: "10.0.0.2", port: 42511, availableMemoryBytes: 20 << 30),
    ]
    let plan = try DistributedInferenceLayerPlan.make(nodes: nodes, layerCount: 28)
    #expect(plan.allocations.map(\.layerCount) == [21, 7])
    let json = """
      {"devices":[{"device":"MTL0","endpoint":null,"weightBytes":300,"firstLayer":0,"endLayerExclusive":21},
      {"device":"RPC0","endpoint":"127.0.0.1:50001","weightBytes":100,"firstLayer":21,"endLayerExclusive":28}],
      "hostWeightBytes":12,"assignedLayers":28}
      """
    let placement = try NativeClusterPlacement.decode(json, plan: plan, nodes: nodes, endpoints: ["127.0.0.1:50001"])
    #expect(placement.devices.map(\.nodeID) == ["leader", "worker-a"])
    #expect(placement.devices[1].endpoint == "127.0.0.1:50001" && placement.devices[1].weightBytes == 100)
    #expect(placement.devices[1].plannedFirstLayer == 21 && placement.devices[1].plannedEndLayerExclusive == 28)
    #expect(placement.devices[1].availableMemoryBytes == 20 << 30)
    #expect(placement.layerCount == 28 && placement.assignedLayers == 28 && placement.hostWeightBytes == 12)
    let misordered = json.replacingOccurrences(of: "\"endpoint\":\"127.0.0.1:50001\"", with: "\"endpoint\":\"127.0.0.1:50002\"")
    #expect(throws: CoreFailure.self) {
      try NativeClusterPlacement.decode(misordered, plan: plan, nodes: nodes, endpoints: ["127.0.0.1:50001"])
    }
  }
}
