// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// Row 2258: a model that writes complete `<tool_call>` blocks inside a reasoning block it never closes, then ends its
/// turn. The tool-call parser reads only the answer, so the calls stay in the reasoning. At the end of such a turn the
/// complete blocks are parsed with the model's own tool-call format and the request's declared tools, and returned as
/// calls (specs/orvlet-engine-reasoning-fallback-rows-2258-2261.md).
enum NativeReasoningToolCallRecovery {
  private static let opener = "<tool_call>"
  private static let closer = "</tool_call>"

  /// The calls in `reasoning`, or nil when it holds none, any block does not parse as one declared call, or there are
  /// more than `limit`. Only the families whose calls are framed by `<tool_call>` tags are read.
  static func calls(in reasoning: String, format: ToolCallFormat, tools: [[String: any Sendable]], limit: Int = 64) -> [LocalToolCall]? {
    guard [.json, .qwen35, .xmlFunction].contains(format), !tools.isEmpty else { return nil }
    var blocks: [String] = []
    var rest = reasoning[...]
    while let open = rest.range(of: opener) {
      guard let close = rest.range(of: closer, range: open.upperBound..<rest.endIndex) else { break }
      blocks.append(String(rest[open.lowerBound..<close.upperBound]))
      rest = rest[close.upperBound...]
    }
    guard !blocks.isEmpty, blocks.count <= limit else { return nil }
    var result: [LocalToolCall] = []
    for block in blocks {
      let processor = ToolCallProcessor(format: format, tools: tools)
      _ = processor.processChunk(block)
      processor.processEOS()
      let parsed = processor.drainToolCalls()
      guard parsed.count == 1, processor.rejectedToolCallCount == 0, let call = parsed.first,
        let data = try? QwenXMLToolCallNormalizer.encodedArguments(for: call, format: format),
        let arguments = try? LocalAPIRequest.arguments(String(decoding: data, as: UTF8.self)),
        LocalAPIRequest.validName(call.function.name) else { return nil }
      result.append(LocalToolCall(id: "call_" + UUID().uuidString.replacingOccurrences(of: "-", with: ""),
        name: call.function.name, arguments: arguments))
    }
    return result
  }

  /// Result of advancing a `ReasoningTextSplitter` while checking for immediate tool-call recovery
  /// on a `.reasoning -> .answer` transition.
  struct TransitionRecoveryResult: Sendable {
    let split: ReasoningTextSplitter.AppendResult
    let recoveredCalls: [LocalToolCall]?
  }

  /// Wave 4B-1: Promptly recovers complete `<tool_call>` blocks at the exact chunk where a model
  /// closes reasoning (`</think>`) with an empty/whitespace answer and no calls emitted yet.
  /// Enforces the Row 1694 dedicated-opener count gate (when provided) and Row 2258 fail-closed
  /// declared-tool validation.
  static func recoverOnAnswerTransition(
    transitionedToAnswer: Bool,
    reasoningText: String,
    answerText: String,
    existingCalls: [LocalToolCall] = [],
    format: ToolCallFormat,
    tools: [[String: any Sendable]],
    dedicatedOpenerCount: Int? = nil,
    limit: Int = 64
  ) -> [LocalToolCall]? {
    guard transitionedToAnswer,
      existingCalls.isEmpty,
      answerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { return nil }
    guard let recovered = calls(in: reasoningText, format: format, tools: tools, limit: limit),
      !recovered.isEmpty
    else { return nil }
    if let dedicatedOpenerCount, dedicatedOpenerCount < recovered.count {
      return nil
    }
    return recovered
  }

  /// Convenience pipeline step: advances `splitter`, appends to accumulated `reasoningText` and
  /// `answerText`, and immediately runs `recoverOnAnswerTransition` on the closing chunk.
  static func appendAndRecoverIfNeeded(
    chunk: String,
    splitter: inout ReasoningTextSplitter,
    reasoningText: inout String,
    answerText: inout String,
    existingCalls: [LocalToolCall] = [],
    format: ToolCallFormat,
    tools: [[String: any Sendable]],
    dedicatedOpenerCount: Int? = nil,
    limit: Int = 64
  ) -> TransitionRecoveryResult {
    let split = splitter.appendObservingTransition(chunk)
    reasoningText += split.reasoning
    answerText += split.content
    let recovered = recoverOnAnswerTransition(
      transitionedToAnswer: split.transitionedToAnswer,
      reasoningText: reasoningText,
      answerText: answerText,
      existingCalls: existingCalls,
      format: format,
      tools: tools,
      dedicatedOpenerCount: dedicatedOpenerCount,
      limit: limit)
    return TransitionRecoveryResult(split: split, recoveredCalls: recovered)
  }
}
