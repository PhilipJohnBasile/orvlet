// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Owner-enabled local metadata only; the request's actual raw stream owns token ordering.
final class NativeEmittedTokenReceipt: @unchecked Sendable {
  enum Route: String { case serial, mtp }
  let tokens: NativeQualificationTokenIDs?
  private let route: Route
  private let requestID: UUID?
  private let eligible: Bool

  private init(route: Route, eligible: Bool, requestID: UUID?) {
    self.route = route; self.eligible = eligible; self.requestID = requestID
    tokens = eligible && requestID != nil ? NativeQualificationTokenIDs() : nil
  }

  static func make(route: Route, eligible: Bool,
    requestID: UUID? = EngineRequestMeter.current?.id,
    environment: [String: String] = ProcessInfo.processInfo.environment) -> NativeEmittedTokenReceipt? {
    guard environment["ORVLET_EMITTED_TOKEN_RECEIPTS"] == "1" else { return nil }
    return NativeEmittedTokenReceipt(route: route, eligible: eligible, requestID: requestID)
  }

  func wire(outputTokens: Int, complete: Bool) -> [String: Any] {
    var value: [String: Any] = ["version": 1, "route": route.rawValue, "available": false, "output_tokens": outputTokens]
    if let requestID { value["request_id"] = requestID.uuidString.lowercased() }
    else { value["request_id"] = NSNull() }
    guard requestID != nil else { value["reason"] = "unmetered_request"; return value }
    guard eligible else { value["reason"] = "unsupported_route"; return value }
    guard complete else { value["reason"] = "incomplete_generation"; return value }
    guard let ids = tokens?.completed(outputTokens: outputTokens) else {
      value["reason"] = "token_count_mismatch_or_bound"; return value
    }
    value["available"] = true
    value["algorithm"] = LocalReplyReceipt.algorithm
    value["sha256"] = LocalReplyReceipt.fingerprint(ids)
    value["token_count"] = ids.count
    return value
  }

  private actor Writer {
    static let shared = Writer()
    private nonisolated let queue = DispatchSerialQueue(label: "com.orvlet.engine.emitted-token-receipt")
    nonisolated var unownedExecutor: UnownedSerialExecutor { queue.asUnownedSerialExecutor() }
    func write(_ data: Data) { try? FileHandle.standardError.write(contentsOf: data) }
  }

  func emit(outputTokens: Int, complete: Bool) async {
    guard let data = try? JSONSerialization.data(withJSONObject: wire(outputTokens: outputTokens, complete: complete), options: [.sortedKeys]) else { return }
    await Writer.shared.write(Data("[orvlet-engine] emitted_token_receipt: ".utf8) + data + Data("\n".utf8))
  }
}
