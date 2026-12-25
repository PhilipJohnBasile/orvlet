// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Row 2140: the reasoning the engine generated for a turn, kept so a later request that resends the
/// assistant turn without its `reasoning_content` renders the same prompt the engine rendered before
/// (specs/orvlet-engine-reasoning-memory-row-2140.md).
///
/// A turn's prompt is only reusable when every token in front of it re-renders identically. Clients
/// differ on whether they send an assistant turn's reasoning back: Orvlet's own agent does, most
/// generic ones strip it. Without a memory the engine renders what the client sent, so the same
/// conversation renders two ways and the cached prefix stops at the first assistant turn. This store
/// remembers the reasoning the engine produced for each answer it returned, per partition, and fills
/// it back in when a later request omits it.
///
/// The reasoning is data the client already holds; it is kept in memory only, never logged, never
/// written to disk and dropped with the process.
enum NativeReasoningMemory {
  /// Remembered answers; the oldest is dropped first.
  static let maximumEntries = 256

  private struct Entry {
    let key: String
    let reasoning: String
  }

  private static let state = LockedBox<[Entry]>([])

  /// The identity of an assistant turn: the partition it belongs to, the loaded model, the answer text
  /// and the calls it proposed. Nothing here is logged or returned.
  static func key(partition: PromptCachePartition, model: String?, message: LocalChatMessage) -> String {
    let calls = message.toolCalls.map { "\($0.id)\u{1}\($0.name)\u{1}\($0.arguments)" }.joined(separator: "\u{2}")
    return [partition.id, model ?? "", message.role.rawValue, message.content, calls].joined(separator: "\u{0}")
  }

  /// Remembers the reasoning a completed turn generated for its answer.
  static func record(partition: PromptCachePartition, model: String?, completion: LocalChatCompletion) {
    let reasoning = completion.reasoning ?? ""
    guard !reasoning.isEmpty else { return }
    let message = LocalChatMessage(role: .assistant, content: completion.text, toolCalls: completion.toolCalls)
    let entry = key(partition: partition, model: model, message: message)
    var entries = state.value
    entries.removeAll { $0.key == entry }
    entries.append(Entry(key: entry, reasoning: reasoning))
    if entries.count > maximumEntries { entries.removeFirst(entries.count - maximumEntries) }
    state.value = entries
  }

  /// The same messages with the remembered reasoning filled into assistant turns that arrived without
  /// it. A message the store never saw, one that already carries reasoning, and every non-assistant
  /// message come back unchanged, in order.
  static func restored(_ messages: [LocalChatMessage], partition: PromptCachePartition, model: String?) -> [LocalChatMessage] {
    let entries = state.value
    guard !entries.isEmpty else { return messages }
    let remembered = Dictionary(entries.map { ($0.key, $0.reasoning) }, uniquingKeysWith: { _, last in last })
    return messages.map { message in
      guard message.role == .assistant, message.reasoning?.isEmpty != false else { return message }
      guard let reasoning = remembered[key(partition: partition, model: model, message: message)] else { return message }
      var restored = message
      restored.reasoning = reasoning
      return restored
    }
  }

  /// The history a chat render uses: remembered reasoning restored first, then the request's "Exclude
  /// Thinking Blocks" policy applied to the result, so a remembered span can never re-enter a completed
  /// conversational turn the policy excluded. Raw completions and FIM bypass the policy (row 3332).
  static func history(for request: LocalInferenceRequest, model: String?) -> [LocalChatMessage] {
    let restored = restored(request.messages, partition: request.cachePartition, model: model)
    guard request.excludeThinkingBlocks == true, request.rawPrompt == nil, request.fimPrompt == nil else { return restored }
    return HistoricalThinking.excluding(from: restored)
  }

  /// Whether the store holds anything (tests and diagnostics).
  static var count: Int { state.value.count }

  static func reset() { state.value = [] }
}
