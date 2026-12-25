// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Foundation

/// Calibration text made from the user's own task traces (row 2803, specs/orvlet-engine-imatrix-quantization-row-2805.md,
/// "Calibrating on your own traces"). A trace file is JSON Lines; each line is `{"messages":[{"role","content"}, …]}`. Every
/// conversation is rendered with the model's own chat template, so the importance matrix is built from text shaped as the
/// model will see it. The file is read from disk and the rendered text stays in a local file; nothing is sent anywhere.
enum EngineTraceCorpus {
  struct Rendered: Equatable {
    var text: String
    var conversations: Int
    var skipped: Int
    /// "template" when the model's chat template was applied, "plain" when it has none llama.cpp can run.
    var format: String
  }

  static let maximumConversations = 5_000
  static let maximumCharacters = 4_000_000
  private static let roles: Set<String> = ["system", "user", "assistant"]

  /// The text of one message `content`: a string, or the text parts of a list of parts.
  static func text(of content: Any?) -> String? {
    if let string = content as? String { return string }
    if let parts = content as? [[String: Any]] {
      let texts = parts.compactMap { $0["type"] as? String == "text" ? $0["text"] as? String : nil }
      return texts.isEmpty ? nil : texts.joined(separator: "\n")
    }
    return nil
  }

  /// The `(role, content)` pairs of one JSON line, or nil when the line is not a usable conversation. A `tool` message is
  /// kept as a user turn (llama.cpp's built-in templates have no tool role); empty turns are dropped.
  static func conversation(from line: Substring) -> [(role: String, content: String)]? {
    guard let data = line.data(using: .utf8),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let messages = root["messages"] as? [[String: Any]] else { return nil }
    let pairs: [(role: String, content: String)] = messages.compactMap { message in
      guard var role = message["role"] as? String, let content = text(of: message["content"]),
        !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
      if role == "tool" { role = "user" }
      return roles.contains(role) ? (role, content) : nil
    }
    return pairs.contains(where: { $0.role == "assistant" }) ? pairs : nil
  }

  static func render(jsonl: String, template: String) -> Rendered {
    var out = "", rendered = 0, skipped = 0
    var usedTemplate = !template.isEmpty
    for line in jsonl.split(whereSeparator: \.isNewline) where !line.trimmingCharacters(in: .whitespaces).isEmpty {
      guard rendered < maximumConversations, out.count < maximumCharacters else { break }
      guard let pairs = conversation(from: line) else { skipped += 1; continue }
      var piece: String?
      if usedTemplate { piece = apply(template, pairs) }
      if piece == nil {
        usedTemplate = false
        piece = pairs.map { "\($0.role): \($0.content)" }.joined(separator: "\n")
      }
      out += piece! + "\n"
      rendered += 1
    }
    return Rendered(text: out, conversations: rendered, skipped: skipped, format: usedTemplate ? "template" : "plain")
  }

  private static func apply(_ template: String, _ pairs: [(role: String, content: String)]) -> String? {
    var capacity = Int32(max(4_096, pairs.reduce(0) { $0 + $1.content.utf8.count + $1.role.utf8.count + 64 } * 2))
    for _ in 0..<2 {
      var buffer = [CChar](repeating: 0, count: Int(capacity))
      let written = withCStrings(pairs.map(\.role)) { roles in
        withCStrings(pairs.map(\.content)) { contents in
          lab_gguf_apply_template(template, roles, contents, Int32(pairs.count), &buffer, capacity)
        }
      }
      if written > 0 { return String(decoding: buffer.prefix(Int(written)).map { UInt8(bitPattern: $0) }, as: UTF8.self) }
      if written == 0 { return nil }
      capacity = -written + 16
    }
    return nil
  }

  /// The model's chat template, or "" when it has none or cannot be read.
  static func template(modelPath: String) -> String {
    var buffer = [CChar](repeating: 0, count: 64 * 1024), error = [CChar](repeating: 0, count: 256)
    guard lab_gguf_chat_template(modelPath, &buffer, buffer.count, &error, error.count) == 0 else { return "" }
    return String(cString: buffer)
  }

  /// The C strings of `values` for the length of `body`.
  static func withCStrings<R>(_ values: [String], _ body: (UnsafePointer<UnsafePointer<CChar>?>?) -> R) -> R {
    var pointers: [UnsafePointer<CChar>?] = []
    var owned: [UnsafeMutablePointer<CChar>] = []
    defer { owned.forEach { free($0) } }
    for value in values {
      let copy = strdup(value)!
      owned.append(copy)
      pointers.append(UnsafePointer(copy))
    }
    return pointers.withUnsafeBufferPointer { body($0.baseAddress) }
  }
}
