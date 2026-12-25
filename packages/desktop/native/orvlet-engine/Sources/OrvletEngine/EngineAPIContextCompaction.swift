// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Automatic context-overflow compaction for local API chat requests
/// (specs/orvlet-engine.md, "Automatic context-overflow compaction (row 2017)").
struct EngineAPICompactionOptions: Sendable, Equatable {
  var enabled = false
  /// Turns kept verbatim besides the system messages.
  var keepRecentTurns = 2
  /// Upper bound of the memory note, in bytes.
  var noteByteLimit = 3072
  /// Conversations whose note and count are remembered.
  var maximumConversations = 64
}

/// What a compacted reply reports (`orvlet_compaction`).
struct EngineAPICompactionReport: Sendable, Equatable {
  let note: String
  let compactions: Int
  let foldedTurns: Int
  let contextWindow: Int
  var contextUsed: Int

  var wire: [String: Any] {
    ["note": note, "compactions": compactions, "folded_turns": foldedTurns,
      "context_window": contextWindow, "context_used": contextUsed]
  }
}

/// One progress step of a compaction that is still running, streamed as `orvlet_compaction_progress`
/// (specs/orvlet-engine.md, "Streamed compaction progress and overflow retry (row 2638)"). The note is
/// never part of a progress event: it is only delivered with the reply.
struct EngineAPICompactionProgress: Sendable, Equatable {
  enum Phase: String, Sendable {
    /// The rendered prompt was measured and does not fit.
    case measuring
    /// Older turns were folded and the rewritten prompt is being measured.
    case folding
    /// The first reply failed with an overflow and the request is being compacted again.
    case retrying
    /// A compacted prompt now fits and generation continues.
    case compacted
  }

  let phase: Phase
  /// 1 for the first compaction of this request, 2 for the recovery attempt.
  let attempt: Int
  let foldedTurns: Int
  let contextWindow: Int
  /// Prompt tokens after this step, when it measured one.
  var contextUsed: Int?

  var wire: [String: Any] {
    var value: [String: Any] = ["phase": phase.rawValue, "attempt": attempt,
      "folded_turns": foldedTurns, "context_window": contextWindow]
    if let contextUsed { value["context_used"] = contextUsed }
    return value
  }
}

/// The deterministic memory of a compacted conversation. No model, clock or randomness takes part;
/// the same folded history renders byte-identical text.
struct EngineAPIMemoryNote: Sendable, Equatable {
  var goal = ""
  var constraints: [String] = []
  var progress: [String] = []
  var decisions: [String] = []
  var names: [String] = []
  var numbers: [String] = []
  var files: [String] = []

  static let maximumConstraints = 8
  static let maximumProgress = 12
  static let maximumDecisions = 6
  static let maximumNames = 24
  static let maximumNumbers = 16
  static let maximumFiles = 16

  /// Appends what is new, keeping the most recent progress and a stable sorted order for sets.
  mutating func merge(_ newer: EngineAPIMemoryNote) {
    if !newer.goal.isEmpty { goal = newer.goal }
    constraints = Self.appended(constraints, newer.constraints, limit: Self.maximumConstraints)
    progress = Self.appended(progress, newer.progress, limit: Self.maximumProgress)
    decisions = Self.appended(decisions, newer.decisions, limit: Self.maximumDecisions)
    names = Self.union(names, newer.names, limit: Self.maximumNames)
    numbers = Self.union(numbers, newer.numbers, limit: Self.maximumNumbers, numeric: true)
    files = Self.union(files, newer.files, limit: Self.maximumFiles)
  }

  private static func appended(_ old: [String], _ new: [String], limit: Int) -> [String] {
    var result = old
    for item in new where !result.contains(item) { result.append(item) }
    return Array(result.suffix(limit))
  }

  private static func union(_ old: [String], _ new: [String], limit: Int, numeric: Bool = false) -> [String] {
    var seen = Set(old)
    var result = old
    for item in new where seen.insert(item).inserted { result.append(item) }
    let sorted = numeric
      ? result.sorted { (Double($0) ?? 0, $0) < (Double($1) ?? 0, $1) }
      : result.sorted()
    return Array(sorted.prefix(limit))
  }

  /// The note text, bounded to `byteLimit` bytes. Sections are budgeted in order, so a small window
  /// still keeps the goal, the newest progress and at least one name, number and file.
  func text(byteLimit: Int) -> String {
    let header = "[orvlet memory]", marker = "\n[/orvlet memory]"
    guard byteLimit > header.utf8.count + marker.utf8.count + 30 else {
      return Self.utf8Prefix(header + marker, byteLimit)
    }
    var lines = [header]
    var used = header.utf8.count + marker.utf8.count + 1
    let goalRoom = max(0, min(200, byteLimit - used - 20))
    lines.append("goal: " + Self.utf8Prefix(goal, goalRoom))
    used += lines[1].utf8.count + 1
    func addLine(_ line: String) -> Bool {
      let cost = line.utf8.count + 1
      guard used + cost <= byteLimit else { return false }
      lines.append(line); used += cost; return true
    }
    func addSection(_ title: String, _ items: [String], kept: Int, itemLimit: Int) {
      let selected = Array(items.suffix(kept)).map { Self.utf8Prefix($0, itemLimit) }
      guard !selected.isEmpty, addLine(title + ":") else { return }
      for item in selected { _ = addLine("- " + item) }
    }
    addSection("constraints", constraints, kept: 3, itemLimit: 120)
    addSection("progress", progress, kept: 4, itemLimit: 120)
    addSection("decisions", decisions, kept: 2, itemLimit: 120)
    if !names.isEmpty { _ = addLine("names: " + names.prefix(8).joined(separator: ", ")) }
    if !numbers.isEmpty { _ = addLine("numbers: " + numbers.prefix(8).joined(separator: ", ")) }
    if !files.isEmpty { _ = addLine("files: " + files.prefix(6).joined(separator: ", ")) }
    let body = lines.joined(separator: "\n")
    return body.utf8.count + marker.utf8.count <= byteLimit
      ? body + marker
      : Self.utf8Prefix(body, byteLimit - marker.utf8.count) + marker
  }

  static func utf8Prefix(_ text: String, _ limit: Int) -> String {
    guard text.utf8.count > limit, limit > 0 else { return limit > 0 ? text : "" }
    var result = ""
    for character in text {
      if result.utf8.count + character.utf8.count > limit { break }
      result.append(character)
    }
    return result
  }

  /// Extracts the note of one group of folded messages.
  static func extract(goal: String, messages: [LocalChatMessage]) -> EngineAPIMemoryNote {
    var note = EngineAPIMemoryNote()
    note.goal = utf8Prefix(normalized(goal), 200)
    var text: [String] = []
    for message in messages {
      let content = message.content
      if !content.isEmpty { text.append(content) }
      for call in message.toolCalls { text.append("\(call.name) \(call.arguments)") }
      if message.role == .user {
        for line in content.split(separator: "\n") {
          let value = normalized(String(line))
          guard !value.isEmpty else { continue }
          if matches(value, cues: ["must", "never", "always", "only", "do not", "don't", "cannot", "can't", "required", "ensure"]) {
            note.constraints.append(utf8Prefix(value, 160))
          }
        }
      }
      if message.role == .assistant {
        for line in content.split(separator: "\n") {
          let value = normalized(String(line))
          guard !value.isEmpty else { continue }
          if matches(value, cues: ["decided", "decision", "chose", "chosen", "will use", "switched to", "agreed"]) {
            note.decisions.append(utf8Prefix(value, 160))
          }
        }
      }
    }
    note.constraints = Array(dedup(note.constraints).suffix(maximumConstraints))
    note.decisions = Array(dedup(note.decisions).suffix(maximumDecisions))
    note.progress = progressLines(messages)
    let tokens = words(text.joined(separator: "\n"))
    note.numbers = Array(Set(tokens.filter(isNumber))).sorted {
      (Double($0) ?? 0, $0) < (Double($1) ?? 0, $1)
    }.prefix(maximumNumbers).map { $0 }
    note.files = Array(Set(tokens.filter(isFile))).sorted().prefix(maximumFiles).map { $0 }
    note.names = Array(Set(tokens.filter { isName($0) && !isFile($0) })).sorted().prefix(maximumNames).map { $0 }
    return note
  }

  /// One line per folded turn: what the user asked and what the assistant answered.
  private static func progressLines(_ messages: [LocalChatMessage]) -> [String] {
    var lines: [String] = []
    for message in messages {
      let value = firstLine(message.content)
      guard !value.isEmpty else { continue }
      switch message.role {
      case .user: lines.append("user: " + utf8Prefix(value, 120))
      case .assistant: lines.append("assistant: " + utf8Prefix(value, 120))
      case .tool: lines.append("tool: " + utf8Prefix(value, 120))
      case .system: break
      }
    }
    return Array(dedup(lines).suffix(maximumProgress))
  }

  private static func dedup(_ values: [String]) -> [String] {
    var seen = Set<String>()
    return values.filter { !$0.isEmpty && seen.insert($0).inserted }
  }

  private static func normalized(_ value: String) -> String {
    value.split(whereSeparator: \.isWhitespace).joined(separator: " ")
  }

  private static func firstLine(_ value: String) -> String {
    for line in value.split(separator: "\n") {
      let text = normalized(String(line))
      if !text.isEmpty { return text }
    }
    return ""
  }

  private static func matches(_ value: String, cues: [String]) -> Bool {
    let lower = value.lowercased()
    return cues.contains { lower.contains($0) }
  }

  /// Word-like tokens with surrounding punctuation removed, so `schema_validation_1.` keeps its name.
  private static func words(_ text: String) -> [String] {
    text.split { !($0.isLetter || $0.isNumber || $0 == "_" || $0 == "." || $0 == "/" || $0 == "-") }
      .map { token -> String in
        var value = Substring(token)
        while let first = value.first, !(first.isLetter || first.isNumber || first == "_" || first == "/") { value = value.dropFirst() }
        while let last = value.last, !(last.isLetter || last.isNumber || last == "_") { value = value.dropLast() }
        return String(value)
      }
      .filter { !$0.isEmpty }
  }

  private static let fileExtensions: Set<String> = [
    "swift", "ts", "tsx", "js", "mjs", "json", "md", "py", "rs", "go", "sh", "yml", "yaml", "toml",
    "txt", "html", "css", "sql", "c", "h", "cpp", "hpp", "rb", "java", "kt", "patch", "diff",
  ]

  static func isFile(_ token: String) -> Bool {
    guard !token.contains("://"), !token.hasPrefix(".") else { return false }
    if token.hasPrefix("/") || token.contains("/") { return true }
    guard let dot = token.lastIndex(of: "."), dot != token.startIndex else { return false }
    let suffix = token[token.index(after: dot)...].lowercased()
    return fileExtensions.contains(suffix)
  }

  static func isNumber(_ token: String) -> Bool {
    let digits = token.replacingOccurrences(of: ",", with: "")
    guard !digits.isEmpty else { return false }
    return digits.allSatisfy { $0.isNumber || $0 == "." } && digits.contains(where: \.isNumber)
      && Double(digits) != nil
  }

  static func isName(_ token: String) -> Bool {
    guard token.count >= 3, !isNumber(token), !token.hasPrefix("/"), !token.contains("://") else { return false }
    return token.contains("_") || token.contains("-") || token.contains(".")
      || token.dropFirst().contains(where: \.isUppercase)
  }
}
