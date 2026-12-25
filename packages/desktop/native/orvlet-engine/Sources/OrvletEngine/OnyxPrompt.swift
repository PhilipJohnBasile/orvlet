// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// Muse Glimmer's Onyx response protocol on MLX (specs/meta-open-models.md, "Muse Glimmer"). Written
/// from Meta's published `chat_template.jinja` and model card: every assistant message is a frame
/// `<|start|>assistant to=<recipient><|message|>…`, reasoning goes `to=self` and ends with `<|eom|>`,
/// the answer goes `to=user` and ends with `<|eot|>`, and a tool call is a frame addressed to the
/// tool. How much the model reasons is the system prompt's `Reasoning strength: <value>` line, which
/// the template writes from its `reasoning_strength` variable (low, medium, high, xhigh; default high).
enum OnyxPrompt {
  /// The template variable that sets the reasoning strength.
  static let strengthKey = "reasoning_strength"
  /// Set by `NativeChatInput` when generation starts in the answer frame (`NativeMLXTokenizer`
  /// appends `answerHeader` to the rendered prompt). Not a template variable.
  static let answerPrefillKey = "orvlet_onyx_answer_prefill"
  /// What follows the template's generation prompt (`<|start|>assistant`) to open the answer frame.
  static let answerRecipient = " to=user"
  static let message = "<|message|>"
  /// The answer frame's header as it appears in decoded text after a reasoning frame.
  static let answerFrame = "<|start|>assistant to=user<|message|>"

  enum Strength: String, Sendable, CaseIterable { case low, medium, high, xhigh }

  /// Whether a model uses the Onyx protocol (Muse Glimmer's ATEM tool-call format).
  static func applies(toolCallFormat: ToolCallFormat?) -> Bool { toolCallFormat == .atem }

  /// The strength for a request. Thinking off renders `low` (the template has no "none"); with
  /// thinking on, `reasoning_effort` picks it and the default is the template's own `high`, which
  /// Meta recommends for coding and agentic work.
  static func strength(thinking: Bool, requested: String?) -> Strength {
    guard thinking else { return .low }
    switch requested?.lowercased() {
    case "low", "minimal": return .low
    case "medium": return .medium
    case "xhigh", "max", "maximum": return .xhigh
    default: return .high
    }
  }

  /// The chat template context for a request. With thinking off and no tool the model could call,
  /// generation starts in the answer frame, so the reply has no reasoning frame at all (and structured
  /// output can constrain the answer from its first token). A request with tools keeps the model free
  /// to address a tool; its reasoning frame, if any, is not part of the answer.
  static func context(thinking: Bool, effort: String?, toolsEnabled: Bool) -> [String: any Sendable] {
    var context: [String: any Sendable] = [strengthKey: strength(thinking: thinking, requested: effort).rawValue]
    if !thinking, !toolsEnabled { context[answerPrefillKey] = true }
    return context
  }

  /// The tokens that open the answer frame, or nil when the tokenizer has no `<|message|>` token.
  static func answerHeaderTokens(encode: (String) -> [Int], tokenID: (String) -> Int?) -> [Int]? {
    guard let message = tokenID(message) else { return nil }
    return encode(answerRecipient) + [message]
  }

  /// The reasoning protocol the engine reports for an Onyx model (`GET /orvlet/parsers`).
  static let reasoning = ReasoningConfig(startDelimiter: "to=self<|message|>", endDelimiter: "<|eom|>",
    promptStrategy: .none, isSpecialToken: true)
}

/// Removes the Onyx answer-frame header from streamed answer text: after a reasoning frame the
/// decoded text continues with `<|start|>assistant to=user<|message|>`, which is protocol framing,
/// never answer text. A partial header at the end of a chunk is held until the next one.
struct OnyxAnswerFilter: Sendable {
  private var held = ""

  mutating func append(_ chunk: String) -> String {
    var text = held + chunk
    held = ""
    while let range = text.range(of: OnyxPrompt.answerFrame) { text.removeSubrange(range) }
    let keep = ReasoningTextSplitter.partialSuffix(of: text, marker: OnyxPrompt.answerFrame)
    held = String(text.suffix(keep))
    return String(text.dropLast(keep))
  }

  /// Text still held when generation ends: a partial header is answer text.
  mutating func finish() -> String {
    defer { held = "" }
    return held
  }
}
