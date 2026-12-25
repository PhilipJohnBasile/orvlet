// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The per-request `ttl` extension field (specs/orvlet-engine-runtime-parity.md, "Residency set at
/// load or by a request") on the four routes that accept it.
@Suite struct LocalAPIRequestTTLTests {
  private func chat(_ extra: String, anthropic: Bool = false) throws -> LocalAPIRequest {
    let body = anthropic
      ? #"{"model":"m","max_tokens":8,"messages":[{"role":"user","content":"hi"}]\#(extra)}"#
      : #"{"model":"m","messages":[{"role":"user","content":"hi"}]\#(extra)}"#
    return try LocalAPIRequest(body: Data(body.utf8), anthropic: anthropic)
  }

  @Test func chatAndMessagesCarryAnIntegerTTL() throws {
    #expect(try chat("").inference.ttlSeconds == nil)
    #expect(try chat(#","ttl":null"#).inference.ttlSeconds == nil)
    #expect(try chat(#","ttl":300"#).inference.ttlSeconds == 300)
    #expect(try chat(#","ttl":0"#).inference.ttlSeconds == 0)
    #expect(try chat(#","ttl":86400"#, anthropic: true).inference.ttlSeconds == 86_400)
  }

  @Test func badTTLValuesAreRefused() {
    for value in [#""300""#, "true", "-1", "86401", "1.5", "[]"] {
      #expect(throws: (any Error).self) { try chat(#","ttl":\#(value)"#) }
      #expect(throws: (any Error).self) { try chat(#","ttl":\#(value)"#, anthropic: true) }
    }
  }

  @Test func responsesForwardTTLToTheChatShape() throws {
    let object: [String: Any] = ["model": "m", "input": "hi", "ttl": 120]
    let translated = try ResponsesAPI.translate(object)
    #expect(translated.body["ttl"] as? Int == 120)
    let request = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: translated.body), anthropic: false)
    #expect(request.inference.ttlSeconds == 120)
    let without = try ResponsesAPI.translate(["model": "m", "input": "hi"])
    #expect(without.body["ttl"] == nil)
  }

  @Test func lmStudioChatForwardsTTL() throws {
    let translated = try LMStudioChatAPI.translate(["model": "m", "input": "hi", "ttl": 45], previous: [])
    #expect(translated.body["ttl"] as? Int == 45)
    let request = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: translated.body), anthropic: false)
    #expect(request.inference.ttlSeconds == 45)
  }
}
