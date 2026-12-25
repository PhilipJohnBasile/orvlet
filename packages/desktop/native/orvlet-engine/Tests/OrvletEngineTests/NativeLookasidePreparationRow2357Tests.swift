// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Foundation
import Testing
@testable import OrvletEngine

struct NativeLookasidePreparationRow2357Tests {
  @Test func leaseBindsRequestTargetAndActualPromptAndIsSingleUse() async {
    let owner = NativeLookasidePreparationAuthority()
    let lease = await owner.issue(target: "model", request: "body", promptTokens: [1, 2, 3], now: 0)
    #expect(await owner.consume(lease, target: "model", request: "body", promptTokens: [1, 2, 3], now: 1))
    #expect(await !owner.consume(lease, target: "model", request: "body", promptTokens: [1, 2, 3], now: 2))
    let changed = await owner.issue(target: "model", request: "body", promptTokens: [1, 2, 3], now: 3)
    #expect(await !owner.consume(changed, target: "model", request: "other", promptTokens: [1, 2, 3], now: 4))
    let prompt = await owner.issue(target: "model", request: "body", promptTokens: [1, 2, 3], now: 5)
    #expect(await !owner.consume(prompt, target: "model", request: "body", promptTokens: [1, 2, 4], now: 6))
  }
  @Test func expirationEvictionAndUnloadNeverResurrectLeases() async {
    let owner = NativeLookasidePreparationAuthority(capacity: 2, lifetime: 10)
    let first = await owner.issue(target: "one", request: "b", promptTokens: [1], now: 0)
    let second = await owner.issue(target: "two", request: "b", promptTokens: [1], now: 1)
    let third = await owner.issue(target: "one", request: "b", promptTokens: [1], now: 2)
    #expect(await !owner.consume(first, target: "one", request: "b", promptTokens: [1], now: 3))
    await owner.invalidate(target: "one")
    #expect(await !owner.consume(third, target: "one", request: "b", promptTokens: [1], now: 4))
    #expect(await owner.consume(second, target: "two", request: "b", promptTokens: [1], now: 4))
    let expired = await owner.issue(target: "one", request: "b", promptTokens: [1], now: 5)
    #expect(await !owner.consume(expired, target: "one", request: "b", promptTokens: [1], now: 15))
  }
  @Test func canonicalBodyIgnoresOnlyPreparationTransportFields() throws {
    let original: [String: Any] = ["model": "m", "messages": [["role": "user", "content": "hello"]], "temperature": 0]
    var proposed = original
    proposed["approved_text"] = ["approved"]
    proposed["orvlet_lookaside_candidates"] = [[1, 2, 3, 4]]
    proposed["orvlet_lookaside_preparation"] = "lease"
    #expect(try NativeLookasidePreparationAuthority.requestBinding(original) == NativeLookasidePreparationAuthority.requestBinding(proposed))
    proposed["temperature"] = 1
    #expect(try NativeLookasidePreparationAuthority.requestBinding(original) != NativeLookasidePreparationAuthority.requestBinding(proposed))
    #expect(NativeLookasidePreparationAuthority.revision(target: "a", template: "one") != NativeLookasidePreparationAuthority.revision(target: "a", template: "two"))
  }
  @Test func wireLeaseIsBoundedAndMissingLeaseCannotAuthorizeCandidates() throws {
    let body: [String: Any] = ["model": "m", "messages": [["role": "user", "content": "hello"]], "orvlet_lookaside_preparation": "lease", "orvlet_lookaside_candidates": [[1, 2, 3, 4]]]
    let request = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body), anthropic: false)
    #expect(request.inference.lookasidePreparationLease == "lease")
    #expect(try request.inference.lookasideRequestBinding == NativeLookasidePreparationAuthority.requestBinding(body))
    var invalid = body; invalid["orvlet_lookaside_preparation"] = String(repeating: "x", count: 4097)
    let dropped = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: invalid), anthropic: false)
    #expect(dropped.inference.lookasidePreparationLease == nil)
    #expect(EngineUtilityAPI.route(for: "/v1/lookaside/prepare") != nil)
  }
}
