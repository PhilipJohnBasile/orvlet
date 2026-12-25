// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
import dnssd
@testable import OrvletEngine

/// The cluster worker's Bonjour record (row 583, specs/orvlet-engine-cluster-discovery-v153-row-583.md).
/// The real advertise → browse → sharded load run is packages/services/test/ggufClusterRealModel.test.ts.
struct DistributedClusterAdvertisementRow583Tests {
  private static let key = String(repeating: "cd", count: 32)

  @Test func theRecordCarriesPublicFactsOnlyInWireFormat() throws {
    let record = try ClusterWorkerAdvertisement.txtRecord(identity: "pair-1", address: "192.168.1.20")
    var entries: [String] = []
    var index = record.startIndex
    while index < record.endIndex {
      let length = Int(record[index])
      let start = record.index(after: index)
      let end = record.index(start, offsetBy: length)
      entries.append(String(decoding: record[start..<end], as: UTF8.self))
      index = end
    }
    #expect(entries == ["proto=llama-rpc", "auth=tls-psk", "v=1", "identity=pair-1", "addr=192.168.1.20"])
    #expect(!String(decoding: record, as: UTF8.self).contains(Self.key))
  }

  @Test func loopbackIsAnnouncedOnTheLocalOnlyInterface() throws {
    #expect(try ClusterWorkerAdvertisement.interfaceIndex(for: "127.0.0.1") == kDNSServiceInterfaceIndexLocalOnly)
    // An address this Mac does not own is never announced anywhere.
    #expect(throws: CoreFailure.self) { try ClusterWorkerAdvertisement.interfaceIndex(for: "10.255.254.253") }
    #expect(throws: CoreFailure.self) { try ClusterWorkerAdvertisement.interfaceIndex(for: "not-an-address") }
  }

  @Test func theWorkerValidatesItsAdvertisedName() throws {
    let base = ["--listen", "192.168.1.20", "--port", "42511", "--identity", "pair-1"]
    let environment = ["ORVLET_CLUSTER_PSK": Self.key]
    #expect(try ClusterWorkerCommand.parse(base, environment: environment).advertise == nil)
    #expect(try ClusterWorkerCommand.parse(base + ["--advertise", "Studio worker"], environment: environment).advertise == "Studio worker")
    #expect(throws: CoreFailure.self) { try ClusterWorkerCommand.parse(base + ["--advertise"], environment: environment) }
    #expect(throws: CoreFailure.self) {
      try ClusterWorkerCommand.parse(base + ["--advertise", String(repeating: "n", count: 64)], environment: environment)
    }
    #expect(throws: CoreFailure.self) { try ClusterWorkerCommand.parse(base + ["--advertise", "bad\nname"], environment: environment) }
  }
}
