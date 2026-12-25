// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// The spelling of tool-call argument values exactly as the model wrote them in `<parameter=…>`
/// frames (specs/orvlet-engine-cache-and-reasoning.md, "Tool-call argument spelling"). The parser
/// turns `True` into a boolean and the chat template writes it back as `true`, so the next request's
/// prompt would differ from the tokens the model emitted and the prompt cache would miss from that
/// point. The store remembers the raw text per call and the next render substitutes it.
final class ToolArgumentSpellingStore: @unchecked Sendable {
  static let shared = ToolArgumentSpellingStore(capacity: 512)

  private let lock = NSLock()
  private let capacity: Int
  private var spellings: [String: [String: String]] = [:]
  private var order: [String] = []

  init(capacity: Int) { self.capacity = capacity }

  /// The key a call is remembered under: its name and its canonical JSON arguments.
  static func key(name: String, arguments: [String: MLXLMCommon.JSONValue]) -> String? {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    guard let data = try? encoder.encode(arguments) else { return nil }
    return name + "\u{0}" + String(decoding: data, as: UTF8.self)
  }

  func remember(name: String, arguments: [String: MLXLMCommon.JSONValue], raw: [String: String]) {
    guard !raw.isEmpty, let key = Self.key(name: name, arguments: arguments) else { return }
    lock.lock(); defer { lock.unlock() }
    if spellings.updateValue(raw, forKey: key) == nil { order.append(key) }
    while order.count > capacity { spellings.removeValue(forKey: order.removeFirst()) }
  }

  func spelling(name: String, arguments: [String: MLXLMCommon.JSONValue]) -> [String: String]? {
    guard let key = Self.key(name: name, arguments: arguments) else { return nil }
    lock.lock(); defer { lock.unlock() }
    return spellings[key]
  }

  /// `arguments` with each remembered value replaced by the model's own text. A string value is
  /// written verbatim by the XML tool templates, so the original spelling reaches the prompt.
  func respelled(name: String, arguments: [String: MLXLMCommon.JSONValue]) -> [String: MLXLMCommon.JSONValue] {
    guard let raw = spelling(name: name, arguments: arguments) else { return arguments }
    var result = arguments
    for (key, text) in raw where result[key] != nil { result[key] = .string(text) }
    return result
  }

  /// Remembers the raw spelling of every call in `rawText` against the matching parsed `calls`
  /// (same order and names). Only values whose raw text differs from the compact JSON of the parsed
  /// value are kept, so an ordinary call costs nothing.
  func record(rawText: String, calls: [(name: String, arguments: [String: MLXLMCommon.JSONValue])]) {
    let frames = ToolArgumentSpelling.frames(in: rawText)
    guard frames.count == calls.count else { return }
    for (frame, call) in zip(frames, calls) where frame.name == call.name {
      var differing: [String: String] = [:]
      for (key, text) in frame.parameters {
        guard let value = call.arguments[key] else { continue }
        if case .string(let string) = value, string == text { continue }
        if ToolArgumentSpelling.compactJSON(value) != text { differing[key] = text }
      }
      remember(name: call.name, arguments: call.arguments, raw: differing)
    }
  }
}

enum ToolArgumentSpelling {
  struct Frame: Equatable {
    var name: String
    var parameters: [String: String]
  }

  static func compactJSON(_ value: MLXLMCommon.JSONValue) -> String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes, .withoutEscapingSlashes]
    guard let data = try? encoder.encode(value) else { return "" }
    return String(decoding: data, as: UTF8.self)
  }

  /// The `<function=NAME>` frames of the Qwen-style XML tool format in `text`, each with its
  /// `<parameter=KEY>VALUE</parameter>` pairs. The value loses one leading and one trailing newline,
  /// as the parser does, and nothing else.
  static func frames(in text: String) -> [Frame] {
    var frames: [Frame] = []
    var rest = text[...]
    while let open = rest.range(of: "<function=") {
      let afterOpen = rest[open.upperBound...]
      guard let nameEnd = afterOpen.firstIndex(of: ">") else { break }
      let name = String(afterOpen[..<nameEnd])
      var body = afterOpen[afterOpen.index(after: nameEnd)...]
      let close = body.range(of: "</function>")
      let limit = close?.lowerBound ?? body.endIndex
      var parameters: [String: String] = [:]
      var cursor = body[..<limit]
      while let paramOpen = cursor.range(of: "<parameter=") {
        let afterParam = cursor[paramOpen.upperBound...]
        guard let keyEnd = afterParam.firstIndex(of: ">"),
          let paramClose = afterParam.range(of: "</parameter>") else { break }
        let key = String(afterParam[..<keyEnd])
        var value = String(afterParam[afterParam.index(after: keyEnd)..<paramClose.lowerBound])
        if value.hasPrefix("\n") { value.removeFirst() }
        if value.hasSuffix("\n") { value.removeLast() }
        parameters[key] = value
        cursor = afterParam[paramClose.upperBound...]
      }
      frames.append(.init(name: name, parameters: parameters))
      guard let close else { break }
      body = body[close.upperBound...]
      rest = body
    }
    return frames
  }
}

/// Records every token a ``ToolSpellingRecordingIterator`` yields, shared across the
/// iterator's instantiations. Everything the recording iterator sees passes through.
final class ToolSpellingSink: @unchecked Sendable {
  private let lock = NSLock()
  private var ids: [Int] = []
  func append(_ id: Int) { lock.lock(); ids.append(id); lock.unlock() }
  func drop() { lock.lock(); _ = ids.popLast(); lock.unlock() }
  var tokens: [Int] { lock.lock(); defer { lock.unlock() }; return ids }
}

/// A token iterator that records every token it yields, so the raw text of a tool call survives the
/// parser. Everything else is the wrapped iterator's.
struct ToolSpellingRecordingIterator<Base: TokenIteratorProtocol>: TokenIteratorProtocol {
  typealias Sink = ToolSpellingSink

  private var base: Base
  let sink: Sink

  init(_ base: Base, sink: Sink) { self.base = base; self.sink = sink }

  var maxTokens: Int? { base.maxTokens }
  var tokenCount: Int { base.tokenCount }
  var promptPrefillTime: TimeInterval { base.promptPrefillTime }
  var state: LMOutput.State? { base.state }
  var speculativeDecodingTelemetry: SpeculativeDecodingTelemetry? { base.speculativeDecodingTelemetry }
  mutating func discardGeneratedToken() { base.discardGeneratedToken(); sink.drop() }
  mutating func next() -> Int? {
    guard let token = base.next() else { return nil }
    sink.append(token)
    return token
  }
}
