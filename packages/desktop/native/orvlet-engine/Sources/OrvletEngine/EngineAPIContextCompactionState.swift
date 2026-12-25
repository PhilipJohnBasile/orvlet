// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation

/// Per-conversation memory notes and compaction counts for the local API
/// (specs/orvlet-engine.md, "Automatic context-overflow compaction (row 2017)").
///
/// The note is rebuilt from the history the client resends, so a client that never carries it still
/// gets an updated note. State is in memory only and bounded: a note is never written to disk or
/// logged.
actor EngineAPIContextCompactor {
  private struct Entry {
    var note: EngineAPIMemoryNote
    var compactions: Int
    var used: UInt64
  }

  struct Prepared {
    var request: LocalInferenceRequest
    var report: EngineAPICompactionReport
  }

  private let options: EngineAPICompactionOptions
  private var entries: [String: Entry] = [:]
  private var clock: UInt64 = 0

  init(options: EngineAPICompactionOptions) { self.options = options }

  /// Folds older turns until the prompt fits with `reserve` tokens left for the answer. Returns nil
  /// when compaction cannot help (nothing older to fold, or the system prompt alone is too large).
  ///
  /// `keepRecentTurns` overrides the configured count for one call: the overflow recovery passes 0
  /// so the retry folds every older turn before it gives up. `onProgress` receives each step while
  /// the request is still being rewritten; the note itself is never reported here.
  func prepare(_ request: LocalInferenceRequest, contextTokens: Int, reserve: Int,
    keepRecentTurns: Int? = nil, attempt: Int = 1, force: Bool = false, noteByteLimit: Int? = nil,
    onProgress: (@Sendable (EngineAPICompactionProgress) -> Void)? = nil,
    measure: @Sendable (LocalInferenceRequest) async throws -> Int) async throws -> Prepared? {
    guard options.enabled || request.compactionRequested else { return nil }
    let units = Self.turns(of: request.messages)
    guard units.count > 1 else { return nil }
    let before = try await measure(request)
    // A forced pass is the overflow recovery: the model refused this prompt even though this Mac's
    // measurement said it fits, so fold older turns again instead of trusting the same measurement.
    guard force || before + reserve > contextTokens else { return nil }
    onProgress?(EngineAPICompactionProgress(phase: .measuring, attempt: attempt, foldedTurns: 0,
      contextWindow: contextTokens, contextUsed: before))
    let key = Self.conversationKey(request.messages)
    let previous = entries[key]?.note
    let configured = keepRecentTurns ?? options.keepRecentTurns
    var keep = min(max(0, configured), units.count - 1)
    while true {
      let foldedEntries = units.prefix(units.count - keep).flatMap { $0 }
      let folded = foldedEntries.map(\.message)
      let note = EngineAPIMemoryNote.extract(goal: Self.goal(of: request.messages), messages: folded)
      var merged = previous ?? EngineAPIMemoryNote()
      merged.merge(note)
      // A small window cannot hold the configured note: keep at least 512 bytes (256 for a forced
      // recovery, which must shrink the note) and at most half the window's bytes, so the note
      // cannot itself overflow the context.
      let requested = noteByteLimit ?? options.noteByteLimit
      let floor = noteByteLimit == nil ? 512 : 256
      let limit = min(requested, max(floor, (contextTokens / 2) * 4))
      let text = merged.text(byteLimit: limit)
      guard let candidate = Self.rewrite(request.messages, dropping: Set(foldedEntries.map(\.index)), note: text) else {
        return nil
      }
      var trial = request
      trial.messages = candidate
      let used = try await measure(trial)
      onProgress?(EngineAPICompactionProgress(phase: .folding, attempt: attempt,
        foldedTurns: units.count - keep, contextWindow: contextTokens, contextUsed: used))
      if used + reserve <= contextTokens {
        clock += 1
        let count = (entries[key]?.compactions ?? 0) + 1
        entries[key] = Entry(note: merged, compactions: count, used: clock)
        evictIfNeeded()
        onProgress?(EngineAPICompactionProgress(phase: .compacted, attempt: attempt,
          foldedTurns: units.count - keep, contextWindow: contextTokens, contextUsed: used))
        return Prepared(request: trial, report: EngineAPICompactionReport(note: text, compactions: count,
          foldedTurns: units.count - keep, contextWindow: contextTokens, contextUsed: used))
      }
      guard keep > 0 else { return nil }
      keep -= 1
    }
  }

  private func evictIfNeeded() {
    while entries.count > max(1, options.maximumConversations) {
      guard let oldest = entries.min(by: { $0.value.used < $1.value.used })?.key else { return }
      entries.removeValue(forKey: oldest)
    }
  }

  /// A turn starts at a user message; its assistant message, tool calls and tool results stay with it.
  static func turns(of messages: [LocalChatMessage]) -> [[(index: Int, message: LocalChatMessage)]] {
    var turns: [[(index: Int, message: LocalChatMessage)]] = []
    for (index, message) in messages.enumerated() where message.role != .system {
      if message.role == .user || turns.isEmpty { turns.append([]) }
      turns[turns.count - 1].append((index, message))
    }
    return turns
  }

  /// Drops the folded turns and places the note after the leading system messages.
  static func rewrite(_ messages: [LocalChatMessage], dropping folded: Set<Int>, note: String) -> [LocalChatMessage]? {
    var kept = messages.enumerated().filter { !folded.contains($0.offset) }.map(\.element)
    let noteMessage = LocalChatMessage(role: .system, content: note)
    let leadingSystems = kept.prefix { $0.role == .system }.count
    kept.insert(noteMessage, at: leadingSystems)
    return kept.isEmpty ? nil : kept
  }

  static func goal(of messages: [LocalChatMessage]) -> String {
    messages.first(where: { $0.role == .user })?.content ?? ""
  }

  /// Stable across the turns of one conversation because agent clients resend the opening messages.
  static func conversationKey(_ messages: [LocalChatMessage]) -> String {
    let system = messages.first(where: { $0.role == .system })?.content ?? ""
    let user = goal(of: messages)
    let digest = SHA256.hash(data: Data((system + "\u{0}" + user).utf8))
    return digest.prefix(16).map { String(format: "%02x", $0) }.joined()
  }
}
