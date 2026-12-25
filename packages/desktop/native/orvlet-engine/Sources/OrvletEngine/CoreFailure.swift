// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.

import Foundation

/// A failure with the stable code the native store records and the message a
/// person reads. Foundation only, so the arithmetic that throws it can be
/// checked anywhere Swift runs.
struct CoreFailure: Decodable, Error, LocalizedError, Sendable {
  let code: String
  let message: String
  /// Set only by a prompt that overflows the context window: the prompt's size and the window's.
  var promptTokens: Int? = nil
  var contextTokens: Int? = nil
  /// Names a model proposed that the request did not declare (row 2226). A refusal still exposes no call; the wire error
  /// carries this diagnostic so a person and a log can name what the model tried.
  var undeclaredToolNames: [String] = []
  /// Extra wire fields a refusal can name without exposing a call (row 2226). Empty for every other failure.
  var wireDiagnostics: [String: Any] {
    undeclaredToolNames.isEmpty ? [:] : ["undeclared_tool_names": undeclaredToolNames]
  }
  var errorDescription: String? { message }

  init(code: String, message: String, promptTokens: Int? = nil, contextTokens: Int? = nil, undeclaredToolNames: [String] = []) {
    self.code = code
    self.message = message
    self.promptTokens = promptTokens
    self.contextTokens = contextTokens
    self.undeclaredToolNames = undeclaredToolNames
  }

  private enum CodingKeys: String, CodingKey {
    case code, message, promptTokens, contextTokens, undeclaredToolNames
  }

  init(from decoder: Decoder) throws {
    let values = try decoder.container(keyedBy: CodingKeys.self)
    code = try values.decode(String.self, forKey: .code)
    message = try values.decode(String.self, forKey: .message)
    promptTokens = try values.decodeIfPresent(Int.self, forKey: .promptTokens)
    contextTokens = try values.decodeIfPresent(Int.self, forKey: .contextTokens)
    // Records written before row 2226 have no key; they decode with no names, not as a failure.
    undeclaredToolNames = try values.decodeIfPresent([String].self, forKey: .undeclaredToolNames) ?? []
  }
}
