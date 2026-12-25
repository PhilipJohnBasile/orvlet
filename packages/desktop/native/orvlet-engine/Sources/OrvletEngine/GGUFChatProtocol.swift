// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: only the response parser is kept (from GGUFSessionModel.swift),
// with limits sized for agent clients.

import Foundation

/// Parser/protocol checks are independent of model quality and run before tool
/// dispatch. Tool implementations retain path, authority and approval checks.
enum GGUFChatProtocol {
  struct Call: Sendable { let id: String; let name: String; let arguments: String }
  struct Response: Sendable { var content: String; var calls: [Call]; var reasoning: String? = nil }

  static func response(_ data: Data, enabledNames: Set<String>) throws -> Response {
    guard data.count <= 5 * 1024 * 1024, let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      let content = object["content"] as? String, content.utf8.count <= 4 * 1024 * 1024 else { throw invalid("Invalid GGUF response.") }
    let raw: [[String: Any]]
    if let value = object["tool_calls"] { guard let calls = value as? [[String: Any]] else { throw invalid("Invalid GGUF tool calls.") }; raw = calls }
    else { raw = [] }
    guard raw.count <= 64 else { throw invalid("GGUF returned too many tool calls.") }
    var ids = Set<String>()
    let calls = try raw.map { call -> Call in
      guard call["type"] as? String == "function", let function = call["function"] as? [String: Any],
        let name = function["name"] as? String, enabledNames.contains(name),
        let arguments = function["arguments"] as? String else { throw invalid("GGUF proposed an unavailable or malformed tool.") }
      try validateArguments(arguments)
      let id: String
      if let rawID = call["id"] {
        guard let value = rawID as? String else { throw invalid("Invalid GGUF call identity.") }
        id = value.isEmpty ? UUID().uuidString : value
      } else { id = UUID().uuidString }
      guard id.utf8.count <= 128, !id.contains("\0"), ids.insert(id).inserted else { throw invalid("Duplicate or invalid GGUF call identity.") }
      return Call(id: id, name: name, arguments: arguments)
    }
    var response = Response(content: content, calls: calls)
    if let reasoning = object["reasoning_content"] {
      guard let text = reasoning as? String, text.utf8.count <= 4 * 1024 * 1024 else { throw invalid("Invalid GGUF reasoning.") }
      response.reasoning = text
    }
    return response
  }

  private static func validName(_ name: String) -> Bool {
    !name.isEmpty && name.utf8.count <= 128 && name.utf8.allSatisfy {
      (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || [45, 46, 95].contains($0)
    }
  }
  private static func validateArguments(_ text: String) throws {
    guard text.utf8.count <= 1024 * 1024, (try JSONSerialization.jsonObject(with: Data(text.utf8))) is [String: Any] else {
      throw invalid("GGUF tool arguments must be a complete JSON object of at most 1 MiB.")
    }
  }
  private static func invalid(_ message: String) -> CoreFailure { .init(code: "invalid_tool_arguments", message: message) }
}

