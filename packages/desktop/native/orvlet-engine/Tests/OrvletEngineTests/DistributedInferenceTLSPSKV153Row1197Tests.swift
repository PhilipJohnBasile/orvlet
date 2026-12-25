// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing
@testable import OrvletEngine

struct DistributedInferenceTLSPSKV153Row1197Tests {
  @Test func acceptsOnlyBoundedIdentitiesAndRandomSizedLowercaseKeys() throws {
    let key = String(repeating: "ab", count: 32)
    let credential = try DistributedInferenceTLSPSK(identity: "cluster-1:worker_a", keyHex: key)
    #expect(credential.identity == "cluster-1:worker_a")
    #expect(credential.key.count == DistributedInferenceTLSPSK.byteCount)
    #expect(credential.invitationKey == key)
    #expect(credential.redactedIdentity == "cluster-pairing/cluster-1:worker_a")

    #expect(throws: CoreFailure.self) { try DistributedInferenceTLSPSK(identity: "", keyHex: key) }
    #expect(throws: CoreFailure.self) { try DistributedInferenceTLSPSK(identity: "worker/../../other", keyHex: key) }
    #expect(throws: CoreFailure.self) { try DistributedInferenceTLSPSK(identity: "worker", keyHex: String(repeating: "a", count: 63)) }
    #expect(throws: CoreFailure.self) { try DistributedInferenceTLSPSK(identity: "worker", keyHex: String(repeating: "A", count: 64)) }
    #expect(throws: CoreFailure.self) { try DistributedInferenceTLSPSK(identity: "worker", keyHex: String(repeating: "g", count: 64)) }
  }

  @Test func generatedPairingKeysAreIndependentAndWellFormed() throws {
    let first = try DistributedInferenceTLSPSK.generate(identity: "leader:worker-1")
    let second = try DistributedInferenceTLSPSK.generate(identity: "leader:worker-1")
    #expect(first.key.count == 32)
    #expect(first.invitationKey.count == 64)
    #expect(first.invitationKey.allSatisfy { "0123456789abcdef".contains($0) })
    #expect(first != second)
  }
}
