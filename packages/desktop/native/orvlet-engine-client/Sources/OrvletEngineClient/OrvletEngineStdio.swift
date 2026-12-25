// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The `orvlet-engine-client` standard-input request: one JSON object on one line
/// (specs/orvlet-engine-client-row-1193.md, "Stdio caller"). Unknown fields are refused.
public struct OrvletEngineStdioRequest: Sendable, Equatable {
  public static let maximumBytes = 2 * 1_048_576
  static let fields: Set<String> = [
    "endpoint", "apiKey", "model", "messages", "maxOutputTokens", "maxInputBytes", "temperature", "deadlineSeconds",
  ]

  public let configuration: OrvletEngineClient.Configuration
  public let request: OrvletEngineClient.Request

  public static func parse(_ data: Data) throws -> Self {
    func invalid(_ message: String) -> OrvletEngineClient.Failure { .init(.invalidRequest, message) }
    guard !data.isEmpty, data.count <= maximumBytes else {
      throw invalid("Write one JSON request of at most 2 MiB on standard input.")
    }
    guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
      throw invalid("The request must be one JSON object.")
    }
    let unknown = Set(object.keys).subtracting(fields)
    guard unknown.isEmpty else { throw invalid("Unknown request fields: \(unknown.sorted().joined(separator: ", ")).") }
    guard let endpointText = object["endpoint"] as? String, let endpoint = URL(string: endpointText) else {
      throw invalid("endpoint must be the Orvlet Engine gateway URL.")
    }
    guard let apiKey = object["apiKey"] as? String else { throw invalid("apiKey must be an Orvlet Engine gateway key.") }
    guard let model = object["model"] as? String else { throw invalid("model must name the loaded model.") }
    let configuration = try OrvletEngineClient.Configuration(endpoint: endpoint, apiKey: apiKey, model: model)

    guard let rawMessages = object["messages"] as? [Any] else { throw invalid("messages must be an array.") }
    var messages: [OrvletEngineClient.Message] = []
    for raw in rawMessages {
      guard let entry = raw as? [String: Any], Set(entry.keys) == ["role", "content"],
        let roleName = entry["role"] as? String, let role = OrvletEngineClient.Role(rawValue: roleName),
        let content = entry["content"] as? String
      else { throw invalid("Each message needs exactly a role (system, user or assistant) and a text content.") }
      messages.append(.init(role: role, content: content))
    }

    var budget = OrvletEngineClient.Budget()
    if let value = object["maxOutputTokens"] {
      guard let tokens = integer(value) else { throw invalid("maxOutputTokens must be an integer.") }
      budget.maxOutputTokens = tokens
    }
    if let value = object["maxInputBytes"] {
      guard let bytes = integer(value) else { throw invalid("maxInputBytes must be an integer.") }
      budget.maxInputBytes = bytes
    }
    if let value = object["deadlineSeconds"] {
      guard let seconds = integer(value) else { throw invalid("deadlineSeconds must be an integer.") }
      budget.deadline = .seconds(seconds)
    }
    var temperature: Double?
    if let value = object["temperature"], !(value is NSNull) {
      guard let number = jsonNumber(value) else { throw invalid("temperature must be a number.") }
      temperature = number.doubleValue
    }
    let request = OrvletEngineClient.Request(messages: messages, temperature: temperature, budget: budget)
    try OrvletEngineClient.validate(request)
    return Self(configuration: configuration, request: request)
  }

  private static func integer(_ value: Any) -> Int? {
    guard let number = jsonNumber(value) else { return nil }
    let integer = number.intValue
    return Double(integer) == number.doubleValue ? integer : nil
  }
}

/// The single JSON line `orvlet-engine-client` writes to standard output.
public enum OrvletEngineStdioResult {
  public static func success(_ completion: OrvletEngineClient.Completion) -> Data {
    line([
      "ok": true,
      "result": [
        "text": completion.text,
        "finishReason": completion.finishReason.rawValue,
        "model": completion.model,
        "usage": [
          "promptTokens": completion.usage.promptTokens,
          "completionTokens": completion.usage.completionTokens,
          "cachedPromptTokens": completion.usage.cachedPromptTokens,
        ],
      ] as [String: Any],
    ])
  }

  public static func failure(_ failure: OrvletEngineClient.Failure) -> Data {
    var error: [String: Any] = ["code": failure.code.rawValue, "message": failure.message]
    if let status = failure.status { error["status"] = status }
    return line(["ok": false, "error": error])
  }

  private static func line(_ object: [String: Any]) -> Data {
    let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]))
      ?? Data(#"{"error":{"code":"invalid_response","message":"The result could not be encoded."},"ok":false}"#.utf8)
    return data + Data([0x0A])
  }
}
