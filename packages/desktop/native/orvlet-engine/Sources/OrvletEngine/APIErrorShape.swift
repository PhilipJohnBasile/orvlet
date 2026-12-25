// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Which API's error body a route must speak (row 2538; specs/orvlet-engine-connection-pool-row-2538.md).
enum APIErrorFamily: Equatable {
  /// `{"error":{"message","type",...}}` for /v1/chat/completions, /v1/responses and the other /v1 routes.
  case openAI
  /// `{"type":"error","error":{"type","message"}}` for /v1/messages.
  case anthropic
  /// `{"error":"message"}` for /api/*.
  case ollama

  init(route: String) {
    let path = route.split(separator: "?", maxSplits: 1).first.map(String.init) ?? route
    if path == "/v1/messages" || path.hasPrefix("/v1/messages/") { self = .anthropic }
    else if path.hasPrefix("/api/") { self = .ollama }
    else { self = .openAI }
  }

  /// Rewrites an OpenAI-shaped `{"error":{...}}` body into this family's shape. Bodies that are already
  /// in the family's shape, or carry no `error` object, pass through unchanged.
  func reshape(status: Int, _ object: [String: Any]) -> [String: Any] {
    guard let details = object["error"] as? [String: Any] else { return object }
    switch self {
    case .openAI:
      return object
    case .anthropic:
      guard object["type"] == nil else { return object }
      var mapped = details
      let type = details["type"] as? String
      mapped["type"] = status == 503 || status == 529 ? "overloaded_error"
        : status == 429 ? "rate_limit_error"
        : status == 401 ? "authentication_error"
        : status == 403 ? "permission_error"
        : status == 404 ? "not_found_error"
        : status == 413 ? "request_too_large"
        : (type == nil || type == "server_error") && status >= 500 ? "api_error"
        : (type ?? "invalid_request_error")
      mapped["message"] = details["message"] ?? ""
      return ["type": "error", "error": mapped]
    case .ollama:
      return ["error": (details["message"] as? String) ?? ""]
    }
  }

  /// A complete overload body for connections refused before their request was read.
  func overloadBody(message: String) -> [String: Any] {
    reshape(status: 503, ["error": ["type": "server_error", "code": "engine_busy", "message": message]])
  }
}
