// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon
import Testing
@testable import OrvletEngine

private struct ReceiptTokenizer: Tokenizer {
  func encode(text: String, addSpecialTokens: Bool) -> [Int] { [99] }
  func decode(tokenIds: [Int], skipSpecialTokens: Bool) -> String { tokenIds.map { _ in "same " }.joined() }
  func convertTokenToId(_ token: String) -> Int? { nil }
  func convertIdToToken(_ id: Int) -> String? { "same " }
  var bosToken: String? { nil }
  var eosToken: String? { nil }
  var unknownToken: String? { nil }
  func applyChatTemplate(messages: [[String: any Sendable]], tools: [[String: any Sendable]]?,
    additionalContext: [String: any Sendable]?) throws -> [Int] { [] }
}

@Suite struct NativeEmittedTokenReceiptRow2357Tests {
  let id = UUID(uuidString: "01020304-0506-0708-090a-0b0c0d0e0f10")!
  let enabled = ["ORVLET_EMITTED_TOKEN_RECEIPTS": "1"]

  @Test func optInAndRequestCorrelationAreRequired() throws {
    #expect(NativeEmittedTokenReceipt.make(route: .serial, eligible: true, environment: [:]) == nil)
    #expect(NativeEmittedTokenReceipt.make(route: .serial, eligible: true, environment: ["ORVLET_EMITTED_TOKEN_RECEIPTS": "0"]) == nil)
    let missing = try #require(NativeEmittedTokenReceipt.make(route: .serial, eligible: true, requestID: nil, environment: enabled))
    #expect(missing.tokens == nil)
    #expect(missing.wire(outputTokens: 2, complete: true)["reason"] as? String == "unmetered_request")
    let unsupported = try #require(NativeEmittedTokenReceipt.make(route: .mtp, eligible: false, requestID: id, environment: enabled))
    #expect(unsupported.tokens == nil)
    #expect(unsupported.wire(outputTokens: 2, complete: true)["available"] as? Bool == false)
  }

  @Test func actualStreamIDsCannotBeReplacedWithRetokenizedText() async throws {
    func run(_ ids: [Int]) async throws -> (String, [String: Any]) {
      let receipt = try #require(NativeEmittedTokenReceipt.make(route: .mtp, eligible: true, requestID: id, environment: enabled))
      let input = AsyncStream<TokenGeneration> { continuation in
        for token in ids { continuation.yield(.token(token)) }
        continuation.finish()
      }
      let stream = NativeSpeculativeRawTextTask.adapt(tokens: input, producer: Task {}, tokenizer: ReceiptTokenizer(), qualificationIDs: receipt.tokens)
      var text = ""
      for await event in stream.events { if case .chunk(let delta) = event { text += delta } }
      await stream.producer.value
      return (text, receipt.wire(outputTokens: ids.count, complete: true))
    }
    let first = try await run([1, 23]), second = try await run([12, 3])
    #expect(first.0 == second.0)
    #expect(!first.0.isEmpty)
    #expect(first.1["available"] as? Bool == true)
    #expect(first.1["request_id"] as? String == id.uuidString.lowercased())
    #expect(first.1["sha256"] as? String == LocalReplyReceipt.fingerprint([1, 23]))
    #expect(first.1["sha256"] as? String != second.1["sha256"] as? String)
    #expect(first.1["token_count"] as? Int == 2)
    #expect(Set(first.1.keys) == Set(["version", "route", "available", "output_tokens", "request_id", "algorithm", "sha256", "token_count"]))
    #expect(first.1["sha256"] as? String != LocalReplyReceipt.fingerprint([99]))
  }

  @Test func incompleteOverflowAndCountMismatchCannotClaimIdentity() throws {
    let receipt = try #require(NativeEmittedTokenReceipt.make(route: .serial, eligible: true, requestID: id, environment: enabled))
    receipt.tokens?.append(5)
    #expect(receipt.wire(outputTokens: 1, complete: true)["route"] as? String == "serial")
    #expect(receipt.wire(outputTokens: 1, complete: true)["algorithm"] as? String == "sha256-int32le")
    #expect(receipt.wire(outputTokens: 1, complete: false)["available"] as? Bool == false)
    #expect(receipt.wire(outputTokens: 2, complete: true)["sha256"] == nil)
    for _ in 0..<NativeQualificationTokenIDs.maximumCount { receipt.tokens?.append(7) }
    #expect(receipt.wire(outputTokens: NativeQualificationTokenIDs.maximumCount + 1, complete: true)["available"] as? Bool == false)
    let invalid = try #require(NativeEmittedTokenReceipt.make(route: .mtp, eligible: true, requestID: id, environment: enabled))
    invalid.tokens?.append(-1)
    #expect(invalid.wire(outputTokens: 1, complete: true)["available"] as? Bool == false)
  }
}
