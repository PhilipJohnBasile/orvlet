// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Later system messages (specs/system-message-prefix-stability-row2831.md): a system message that
/// arrives after the first non-system message is rendered where it sits, never hoisted, so the text
/// of every earlier message, and with it the prompt-cache prefix, stays byte-identical.
extension NativeChatInput {
  static let laterSystemOpen = "<system-notice>\n"
  static let laterSystemClose = "\n</system-notice>"

  static func taggedLaterSystem(_ text: String) -> String { laterSystemOpen + text + laterSystemClose }

  /// `request` with each later system message turned in place into a tagged user message, or nil when
  /// it has none. Used only after the chat template rejected the conversation as sent.
  static func laterSystemInPlace(_ request: LocalInferenceRequest) -> LocalInferenceRequest? {
    var seenOther = false
    var changed = false
    var messages: [LocalChatMessage] = []
    for message in request.messages {
      guard message.role == .system, seenOther else {
        if message.role != .system { seenOther = true }
        messages.append(message); continue
      }
      changed = true
      messages.append(LocalChatMessage(role: .user, content: taggedLaterSystem(message.content)))
    }
    guard changed else { return nil }
    var copy = request
    copy.messages = messages
    return copy
  }

  /// The GGUF request JSON with the same in-place conversion, or nil when nothing converts.
  static func laterSystemInPlace(json: String) -> String? {
    rewritingGGUFMessages(in: json) { messages in
      var seenOther = false
      var changed = false
      var updated = messages
      for index in updated.indices {
        guard case .object(var fields) = updated[index],
          let role = updated[index]["role"]?.string else { continue }
        if role == "system", seenOther,
          let content = updated[index]["content"]?.string,
          let roleIndex = fields.firstIndex(where: { $0.0 == "role" }),
          let contentIndex = fields.firstIndex(where: { $0.0 == "content" }) {
          fields[roleIndex] = ("role", .string("user"))
          fields[contentIndex] = ("content", .string(taggedLaterSystem(content)))
          updated[index] = .object(fields)
          changed = true
        } else if role != "system" {
          seenOther = true
        }
      }
      return changed ? updated : nil
    }
  }
}
