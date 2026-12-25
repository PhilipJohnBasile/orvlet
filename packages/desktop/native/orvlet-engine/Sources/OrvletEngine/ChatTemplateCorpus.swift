// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Jinja
import OrderedCollections

/// One JSON value in **document order**: the key order of the object as it was written.
///
/// `JSONSerialization` and `JSONDecoder` hand Swift `Dictionary`s over, and a Swift dictionary has
/// no observable order, so a template that serialises an object (`{{ tools | tojson }}`) would see
/// whatever order the hash table happens to produce. The Hugging Face reference renderer keeps the
/// order the JSON was written in, so the render corpus compares bytes only when this side keeps it
/// too (specs/chat-template-render-corpus-row-2255.md).
indirect enum ChatTemplateJSON: Sendable {
  case object([(String, ChatTemplateJSON)])
  case array([ChatTemplateJSON])
  case string(String)
  case integer(Int)
  case number(Double)
  case boolean(Bool)
  case null

  subscript(key: String) -> ChatTemplateJSON? {
    guard case .object(let pairs) = self else { return nil }
    return pairs.first(where: { $0.0 == key })?.1
  }

  var keys: [String] {
    guard case .object(let pairs) = self else { return [] }
    return pairs.map(\.0)
  }

  var string: String? {
    if case .string(let value) = self { return value }
    return nil
  }

  var boolean: Bool? {
    if case .boolean(let value) = self { return value }
    return nil
  }

  /// The rendered JSON this value would produce through `tojson`, in document order. Used by tests
  /// to assert the order the renderer sees.
  var debugJSON: String {
    switch self {
    case .object(let pairs):
      return "{" + pairs.map { "\(String(reflecting: $0.0)): \($0.1.debugJSON)" }.joined(separator: ", ") + "}"
    case .array(let items):
      return "[" + items.map(\.debugJSON).joined(separator: ", ") + "]"
    case .string(let value): return String(reflecting: value)
    case .integer(let value): return String(value)
    case .number(let value): return String(value)
    case .boolean(let value): return value ? "true" : "false"
    case .null: return "null"
    }
  }

  /// Valid RFC 8259 compact JSON preserving exact object key order (no spaces, `/` unescaped).
  var compactJSON: String {
    var out = ""
    appendCompactJSON(into: &out)
    return out
  }

  func validDepth(maximum: Int = 32, depth: Int = 0) -> Bool {
    guard depth <= maximum else { return false }
    switch self {
    case .object(let pairs): return pairs.allSatisfy { $0.1.validDepth(maximum: maximum, depth: depth + 1) }
    case .array(let items): return items.allSatisfy { $0.validDepth(maximum: maximum, depth: depth + 1) }
    default: return true
    }
  }

  private func appendCompactJSON(into out: inout String) {
    switch self {
    case .object(let pairs):
      out.append("{")
      for (index, (key, value)) in pairs.enumerated() {
        if index > 0 { out.append(",") }
        Self.appendEscapedString(key, into: &out)
        out.append(":")
        value.appendCompactJSON(into: &out)
      }
      out.append("}")
    case .array(let items):
      out.append("[")
      for (index, item) in items.enumerated() {
        if index > 0 { out.append(",") }
        item.appendCompactJSON(into: &out)
      }
      out.append("]")
    case .string(let text):
      Self.appendEscapedString(text, into: &out)
    case .integer(let value):
      out.append(String(value))
    case .number(let value):
      out.append(value.isFinite ? String(value) : "null")
    case .boolean(let flag):
      out.append(flag ? "true" : "false")
    case .null:
      out.append("null")
    }
  }

  static func appendEscapedString(_ text: String, into out: inout String) {
    out.append("\"")
    for scalar in text.unicodeScalars {
      switch scalar {
      case "\"": out.append("\\\"")
      case "\\": out.append("\\\\")
      case "\n": out.append("\\n")
      case "\r": out.append("\\r")
      case "\t": out.append("\\t")
      case "\u{08}": out.append("\\b")
      case "\u{0C}": out.append("\\f")
      default:
        if scalar.value < 0x20 {
          out.append(String(format: "\\u%04x", scalar.value))
        } else {
          out.unicodeScalars.append(scalar)
        }
      }
    }
    out.append("\"")
  }
}

extension ChatTemplateJSON: ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral,
  ExpressibleByStringLiteral, ExpressibleByBooleanLiteral, ExpressibleByIntegerLiteral,
  ExpressibleByFloatLiteral, ExpressibleByNilLiteral {
  init(arrayLiteral elements: ChatTemplateJSON...) { self = .array(elements) }
  init(dictionaryLiteral elements: (String, ChatTemplateJSON)...) { self = .object(elements) }
  init(stringLiteral value: String) { self = .string(value) }
  init(booleanLiteral value: Bool) { self = .boolean(value) }
  init(integerLiteral value: Int) { self = .integer(value) }
  init(floatLiteral value: Double) { self = .number(value) }
  init(nilLiteral: ()) { self = .null }
}

/// A recursive-descent JSON reader that keeps object key order. It reads exactly the JSON grammar
/// (RFC 8259): no comments, no trailing commas, `\uXXXX` escapes including surrogate pairs, and
/// integers that fit `Int` kept as integers so `tojson` writes `600` and never `600.0`.
enum ChatTemplateJSONReader {
  static func parse(_ data: Data) throws -> ChatTemplateJSON {
    try parse(bytes: Array(data))
  }

  static func parse(_ text: String) throws -> ChatTemplateJSON {
    try parse(bytes: Array(text.utf8))
  }

  private static func parse(bytes: [UInt8]) throws -> ChatTemplateJSON {
    var reader = Reader(bytes: bytes)
    let value = try reader.value(depth: 0)
    reader.skipWhitespace()
    guard reader.atEnd else { throw error("trailing content", reader.offset) }
    return value
  }

  private static func error(_ reason: String, _ offset: Int) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: "The chat-template fixture is not valid JSON at byte \(offset): \(reason).")
  }

  private struct Reader {
    let bytes: [UInt8]
    var offset = 0
    var atEnd: Bool { self.offset >= self.bytes.count }

    mutating func skipWhitespace() {
      while !self.atEnd, self.bytes[self.offset] == 0x20 || self.bytes[self.offset] == 0x09
        || self.bytes[self.offset] == 0x0A || self.bytes[self.offset] == 0x0D {
        self.offset += 1
      }
    }

    mutating func value(depth: Int) throws -> ChatTemplateJSON {
      guard depth <= 64 else { throw ChatTemplateJSONReader.error("nested deeper than 64 levels", self.offset) }
      self.skipWhitespace()
      guard !self.atEnd else { throw ChatTemplateJSONReader.error("the document ended early", self.offset) }
      switch self.bytes[self.offset] {
      case UInt8(ascii: "{"): return try self.object(depth: depth)
      case UInt8(ascii: "["): return try self.array(depth: depth)
      case UInt8(ascii: "\""): return .string(try self.string())
      case UInt8(ascii: "t"): try self.literal("true"); return .boolean(true)
      case UInt8(ascii: "f"): try self.literal("false"); return .boolean(false)
      case UInt8(ascii: "n"): try self.literal("null"); return .null
      default: return try self.number()
      }
    }

    mutating func literal(_ word: String) throws {
      let bytes = Array(word.utf8)
      guard self.offset + bytes.count <= self.bytes.count,
        Array(self.bytes[self.offset..<self.offset + bytes.count]) == bytes else {
        throw ChatTemplateJSONReader.error("expected \(word)", self.offset)
      }
      self.offset += bytes.count
    }

    mutating func object(depth: Int) throws -> ChatTemplateJSON {
      self.offset += 1 // {
      var pairs: [(String, ChatTemplateJSON)] = []
      self.skipWhitespace()
      if !self.atEnd, self.bytes[self.offset] == UInt8(ascii: "}") { self.offset += 1; return .object(pairs) }
      while true {
        self.skipWhitespace()
        guard !self.atEnd, self.bytes[self.offset] == UInt8(ascii: "\"") else {
          throw ChatTemplateJSONReader.error("expected an object key", self.offset)
        }
        let key = try self.string()
        self.skipWhitespace()
        guard !self.atEnd, self.bytes[self.offset] == UInt8(ascii: ":") else {
          throw ChatTemplateJSONReader.error("expected ':' after an object key", self.offset)
        }
        self.offset += 1
        pairs.append((key, try self.value(depth: depth + 1)))
        self.skipWhitespace()
        guard !self.atEnd else { throw ChatTemplateJSONReader.error("the object ended early", self.offset) }
        if self.bytes[self.offset] == UInt8(ascii: ",") { self.offset += 1; continue }
        if self.bytes[self.offset] == UInt8(ascii: "}") { self.offset += 1; return .object(pairs) }
        throw ChatTemplateJSONReader.error("expected ',' or '}'", self.offset)
      }
    }

    mutating func array(depth: Int) throws -> ChatTemplateJSON {
      self.offset += 1 // [
      var items: [ChatTemplateJSON] = []
      self.skipWhitespace()
      if !self.atEnd, self.bytes[self.offset] == UInt8(ascii: "]") { self.offset += 1; return .array(items) }
      while true {
        items.append(try self.value(depth: depth + 1))
        self.skipWhitespace()
        guard !self.atEnd else { throw ChatTemplateJSONReader.error("the array ended early", self.offset) }
        if self.bytes[self.offset] == UInt8(ascii: ",") { self.offset += 1; continue }
        if self.bytes[self.offset] == UInt8(ascii: "]") { self.offset += 1; return .array(items) }
        throw ChatTemplateJSONReader.error("expected ',' or ']'", self.offset)
      }
    }

    mutating func string() throws -> String {
      self.offset += 1 // opening quote
      var out = [UInt8]()
      while true {
        guard !self.atEnd else { throw ChatTemplateJSONReader.error("the string ended early", self.offset) }
        let byte = self.bytes[self.offset]
        if byte == UInt8(ascii: "\"") { self.offset += 1; return String(decoding: out, as: UTF8.self) }
        if byte == UInt8(ascii: "\\") {
          self.offset += 1
          guard !self.atEnd else { throw ChatTemplateJSONReader.error("the escape ended early", self.offset) }
          let escape = self.bytes[self.offset]; self.offset += 1
          switch escape {
          case UInt8(ascii: "\""): out.append(0x22)
          case UInt8(ascii: "\\"): out.append(0x5C)
          case UInt8(ascii: "/"): out.append(0x2F)
          case UInt8(ascii: "b"): out.append(0x08)
          case UInt8(ascii: "f"): out.append(0x0C)
          case UInt8(ascii: "n"): out.append(0x0A)
          case UInt8(ascii: "r"): out.append(0x0D)
          case UInt8(ascii: "t"): out.append(0x09)
          case UInt8(ascii: "u"):
            let unit = try self.hex4()
            if (0xD800...0xDBFF).contains(unit) {
              // A high surrogate is only valid followed by its low surrogate.
              guard self.offset + 1 < self.bytes.count, self.bytes[self.offset] == UInt8(ascii: "\\"),
                self.bytes[self.offset + 1] == UInt8(ascii: "u") else {
                throw ChatTemplateJSONReader.error("a high surrogate was not followed by a low surrogate", self.offset)
              }
              self.offset += 2
              let low = try self.hex4()
              guard (0xDC00...0xDFFF).contains(low) else {
                throw ChatTemplateJSONReader.error("a high surrogate was followed by an invalid code unit", self.offset)
              }
              let combined = 0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00)
              out.append(contentsOf: String(UnicodeScalar(combined)!).utf8)
            } else {
              guard let scalar = UnicodeScalar(unit) else {
                throw ChatTemplateJSONReader.error("invalid \\u escape", self.offset)
              }
              out.append(contentsOf: String(scalar).utf8)
            }
          default: throw ChatTemplateJSONReader.error("invalid escape", self.offset)
          }
          continue
        }
        if byte < 0x20 { throw ChatTemplateJSONReader.error("a raw control character in a string", self.offset) }
        out.append(byte); self.offset += 1
      }
    }

    mutating func hex4() throws -> Int {
      guard self.offset + 4 <= self.bytes.count else {
        throw ChatTemplateJSONReader.error("a \\u escape needs four hex digits", self.offset)
      }
      var value = 0
      for _ in 0..<4 {
        let byte = self.bytes[self.offset]; self.offset += 1
        let digit: Int
        switch byte {
        case UInt8(ascii: "0")...UInt8(ascii: "9"): digit = Int(byte - 0x30)
        case UInt8(ascii: "a")...UInt8(ascii: "f"): digit = Int(byte - 0x61) + 10
        case UInt8(ascii: "A")...UInt8(ascii: "F"): digit = Int(byte - 0x41) + 10
        default: throw ChatTemplateJSONReader.error("invalid hex digit in a \\u escape", self.offset - 1)
        }
        value = (value << 4) + digit
      }
      return value
    }

    mutating func number() throws -> ChatTemplateJSON {
      let start = self.offset
      if !self.atEnd, self.bytes[self.offset] == UInt8(ascii: "-") { self.offset += 1 }
      var digits = 0
      while !self.atEnd, self.bytes[self.offset] >= 0x30, self.bytes[self.offset] <= 0x39 {
        self.offset += 1; digits += 1
      }
      guard digits > 0 else { throw ChatTemplateJSONReader.error("expected a value", start) }
      var integral = digits > 0
      if !self.atEnd, self.bytes[self.offset] == UInt8(ascii: ".") {
        self.offset += 1; integral = false
        var fraction = 0
        while !self.atEnd, self.bytes[self.offset] >= 0x30, self.bytes[self.offset] <= 0x39 {
          self.offset += 1; fraction += 1
        }
        guard fraction > 0 else { throw ChatTemplateJSONReader.error("a fraction needs digits", self.offset) }
      }
      if !self.atEnd, self.bytes[self.offset] == UInt8(ascii: "e") || self.bytes[self.offset] == UInt8(ascii: "E") {
        self.offset += 1; integral = false
        if !self.atEnd, self.bytes[self.offset] == UInt8(ascii: "+") || self.bytes[self.offset] == UInt8(ascii: "-") {
          self.offset += 1
        }
        var exponent = 0
        while !self.atEnd, self.bytes[self.offset] >= 0x30, self.bytes[self.offset] <= 0x39 {
          self.offset += 1; exponent += 1
        }
        guard exponent > 0 else { throw ChatTemplateJSONReader.error("an exponent needs digits", self.offset) }
      }
      let text = String(decoding: self.bytes[start..<self.offset], as: UTF8.self)
      if integral, let integer = Int(text) { return .integer(integer) }
      guard let real = Double(text) else { throw ChatTemplateJSONReader.error("invalid number", start) }
      return .number(real)
    }
  }
}

/// The frozen chat-template render corpus and the Hugging Face reference render it is checked
/// against (row 2255, specs/chat-template-render-corpus-row-2255.md).
///
/// `promptText` is the engine's template path as bytes: the same context `Tokenizer.applyChatTemplate`
/// builds — `messages`, `add_generation_prompt`, `tools` only when the request has tools, the
/// request's `additionalContext` and the eight special-token attributes swift-transformers reads
/// from `tokenizer_config.json` — compiled by the same pinned Jinja with the same options
/// (`lstripBlocks: true, trimBlocks: true`) and returned **before** tokenization, with the JSON key
/// order of the conversation it was given. The comparison never runs a model: the fixture carries
/// each shipped model's template source, the corpus and the frozen reference output of
/// `scripts/chat-template-corpus-reference.py`.
enum ChatTemplateCorpus {
  struct Case: Sendable {
    let id: String
    let description: String
    let messages: ChatTemplateJSON
    let tools: ChatTemplateJSON?
    let additionalContext: ChatTemplateJSON?
    var hasTools: Bool { self.tools != nil }
  }

  struct Model: Sendable {
    let id: String
    let sources: EngineChatTemplateSources
    let specialTokens: ChatTemplateJSON
  }

  /// One (model, case) comparison. `kind` is `bytes-differ`, `engine-refused` or
  /// `reference-refused`; both sides refusing the same conversation is a match, not a mismatch.
  struct Mismatch: Sendable, Equatable {
    let model: String
    let caseID: String
    let kind: String
    let detail: String
  }

  struct Divergence: Sendable {
    let model: String
    let caseID: String
    let kind: String
    let reason: String
    var key: String { "\(self.model)/\(self.caseID)" }
  }

  struct Report: Sendable {
    let models: Int
    let cases: Int
    let compared: Int
    let identical: Int
    let bothRefused: Int
    let mismatches: [Mismatch]
    /// Both renderers refused the conversation, each with its own message.
    let refusals: [String]
    /// Fixture keys the frozen reference has no render for, with the reason the generator recorded.
    let referenceUnavailable: [String: String]
    let engineUnavailable: [String: String]

    var isClean: Bool { self.mismatches.isEmpty }
    var summary: String {
      "\(self.models) models x \(self.cases) cases: \(self.compared) compared, " +
      "\(self.identical) byte-identical, " +
      "\(self.mismatches.count) mismatches, \(self.refusals.count) refused by both, " +
      "\(self.referenceUnavailable.count) without reference, " +
      "\(self.engineUnavailable.count) without a fixture template"
    }
  }

  /// The template a chat request actually renders with: the in-memory repair the engine applies to
  /// a published shape the pinned Jinja cannot run the way Jinja2 does (ChatTemplateRepairs, specs/
  /// meta-open-models.md), then the compatibility normalization the tokenizer path applies to every
  /// literal template. Neither ever writes to disk, and neither applies to a template the user saved.
  static func effectiveTemplate(_ source: String) -> (text: String, repair: String?) {
    let repaired = ChatTemplateRepairs.repair(source)
    return (TemplateCompatibility.normalizeForCompiledEnvironment(repaired.template), repaired.applied?.rawValue)
  }

  /// Renders `messages` through the engine's chat-template path and returns the prompt text.
  static func promptText(
    template: String, messages: ChatTemplateJSON, tools: ChatTemplateJSON?,
    additionalContext: ChatTemplateJSON?, specialTokens: ChatTemplateJSON
  ) throws -> String {
    let effective = self.effectiveTemplate(template).text
    var context: [String: Jinja.Value] = [
      "messages": try jinja(messages),
      "add_generation_prompt": .boolean(true),
    ]
    if let tools { context["tools"] = try jinja(tools) }
    if let additionalContext, case .object(let pairs) = additionalContext {
      for (key, value) in pairs { context[key] = try jinja(value) }
    }
    if case .object(let pairs) = specialTokens {
      for (key, value) in pairs { context[key] = try jinja(value) }
    }
    // The options `Tokenizer.applyChatTemplate` compiles every template with.
    let compiled = try Template(effective, with: .init(lstripBlocks: true, trimBlocks: true))
    return try compiled.render(context, environment: TemplateCompatibility.makeEnvironment())
  }

  /// JSON value to Jinja value, keeping the object's document order all the way to `tojson`.
  static func jinja(_ value: ChatTemplateJSON) throws -> Jinja.Value {
    switch value {
    case .object(let pairs):
      var object = OrderedDictionary<ObjectKey, Jinja.Value>(minimumCapacity: pairs.count)
      for (key, nested) in pairs { object[.string(key)] = try jinja(nested) }
      return .object(object)
    case .array(let items): return .array(try items.map { try jinja($0) })
    case .string(let text): return .string(text)
    case .integer(let integer): return .int(integer)
    case .number(let real): return .double(real)
    case .boolean(let flag): return .boolean(flag)
    case .null: return .null
    }
  }

  // MARK: - Fixture

  static func load(directory: URL) throws -> (cases: [Case], models: [Model], reference: [String: ChatTemplateJSON]) {
    let corpus = try read(directory.appendingPathComponent("corpus.json"))
    let models = try read(directory.appendingPathComponent("models.json"))
    let reference = try read(directory.appendingPathComponent("reference-hf.json"))
    guard case .array(let rawCases) = try required(corpus["cases"], "corpus cases") else {
      throw CoreFailure(code: "invalid_input", message: "The chat-template corpus fixture has no corpus cases.")
    }
    var cases: [Case] = []
    for raw in rawCases {
      guard case .object(let fields) = raw, let id = fields.first(where: { $0.0 == "id" })?.1.string,
        let description = fields.first(where: { $0.0 == "description" })?.1.string,
        let messages = fields.first(where: { $0.0 == "messages" })?.1 else {
        throw CoreFailure(code: "invalid_input", message: "A corpus case is missing its id, description or messages.")
      }
      let carriesTools = fields.first(where: { $0.0 == "tools" })?.1.boolean ?? false
      cases.append(Case(id: id, description: description, messages: messages,
        tools: carriesTools ? try required(corpus["tools"], "the corpus tool list") : nil,
        additionalContext: fields.first(where: { $0.0 == "additionalContext" })?.1))
    }
    guard case .array(let rawModels) = try required(models["models"], "the shipped models") else {
      throw CoreFailure(code: "invalid_input", message: "The chat-template corpus fixture has no shipped models.")
    }
    var loaded: [Model] = []
    for raw in rawModels {
      guard case .object(let fields) = raw, let id = fields.first(where: { $0.0 == "id" })?.1.string,
        let sources = fields.first(where: { $0.0 == "sources" })?.1 else {
        throw CoreFailure(code: "invalid_input", message: "A shipped model is missing its id or sources.")
      }
      loaded.append(Model(id: id,
        sources: EngineChatTemplateSources(default: sources["default"]?.string, tool_use: sources["tool_use"]?.string),
        specialTokens: fields.first(where: { $0.0 == "specialTokens" })?.1 ?? .object([])))
    }
    guard case .object(let renderPairs) = try required(reference["renders"], "the reference renders") else {
      throw CoreFailure(code: "invalid_input", message: "The reference fixture has no renders.")
    }
    return (cases, loaded, Dictionary(uniqueKeysWithValues: renderPairs))
  }

  /// The declared divergences the fixture documents (`known-divergences.json`), keyed by
  /// `model/case`.
  static func declaredDivergences(directory: URL) throws -> [String: Divergence] {
    guard FileManager.default.fileExists(atPath: directory.appendingPathComponent("known-divergences.json").path) else { return [:] }
    let document = try read(directory.appendingPathComponent("known-divergences.json"))
    guard case .array(let entries) = try required(document["divergences"], "the declared divergences") else { return [:] }
    var declared: [String: Divergence] = [:]
    for entry in entries {
      guard case .object(let fields) = entry, let model = fields.first(where: { $0.0 == "model" })?.1.string,
        let caseID = fields.first(where: { $0.0 == "case" })?.1.string,
        let kind = fields.first(where: { $0.0 == "kind" })?.1.string,
        let reason = fields.first(where: { $0.0 == "reason" })?.1.string else {
        throw CoreFailure(code: "invalid_input", message: "A declared divergence needs a model, case, kind and reason.")
      }
      let divergence = Divergence(model: model, caseID: caseID, kind: kind, reason: reason)
      declared[divergence.key] = divergence
    }
    return declared
  }

  /// Compares every (model, case) pair against the frozen reference render.
  static func compare(cases: [Case], models: [Model], reference: [String: ChatTemplateJSON]) -> Report {
    var mismatches: [Mismatch] = []
    var referenceUnavailable: [String: String] = [:]
    var engineUnavailable: [String: String] = [:]
    var refusals: [String] = []
    var compared = 0, identical = 0, bothRefused = 0
    for model in models {
      for item in cases {
        let key = "\(model.id)/\(item.id)"
        guard let source = model.sources.source(hasTools: item.hasTools) else {
          engineUnavailable[key] = "the fixture carries no \(item.hasTools ? "tool_use" : "default") template for this model"
          continue
        }
        guard let expected = reference[key] else {
          referenceUnavailable[key] = "the reference renderer recorded no render for this key"
          continue
        }
        let rendered = Result {
          try promptText(template: source, messages: item.messages, tools: item.tools,
            additionalContext: item.additionalContext, specialTokens: model.specialTokens)
        }
        compared += 1
        if let referenceText = expected["text"]?.string {
          switch rendered {
          case .success(let text):
            if text == referenceText {
              identical += 1
            } else {
              mismatches.append(.init(model: model.id, caseID: item.id, kind: "bytes-differ",
                detail: difference(engine: text, reference: referenceText)))
            }
          case .failure(let error):
            mismatches.append(.init(model: model.id, caseID: item.id, kind: "engine-refused",
              detail: "the engine's Jinja refused the conversation (\(message(error))) while the reference rendered " +
                "\(referenceText.utf8.count) bytes"))
          }
        } else if let referenceError = expected["error"]?.string {
          switch rendered {
          case .failure(let error):
            // Both renderers refuse the conversation: the corpus reports both messages, never
            // counts it as byte-identical output.
            bothRefused += 1
            refusals.append("\(key): engine \(message(error)); reference \(referenceError)")
          case .success(let text):
            mismatches.append(.init(model: model.id, caseID: item.id, kind: "reference-refused",
              detail: "the reference renderer refused (\(referenceError)) while the engine rendered " +
                "\(text.utf8.count) bytes"))
          }
        }
      }
    }
    return .init(models: models.count, cases: cases.count, compared: compared, identical: identical,
      bothRefused: bothRefused, mismatches: mismatches, refusals: refusals,
      referenceUnavailable: referenceUnavailable, engineUnavailable: engineUnavailable)
  }

  /// The first differing byte and a bounded window of both sides, so a mismatch names where to look.
  static func difference(engine: String, reference: String) -> String {
    let left = Array(engine.utf8), right = Array(reference.utf8)
    var index = 0
    while index < left.count && index < right.count && left[index] == right[index] { index += 1 }
    guard index < left.count || index < right.count else { return "the renders differ only in how they decode" }
    return "first differing byte at \(index): engine \(window(left, from: index)) " +
      "(\(left.count) bytes) vs reference \(window(right, from: index)) (\(right.count) bytes)"
  }

  private static func window(_ bytes: [UInt8], from index: Int) -> String {
    let start = max(0, index - 8), end = min(bytes.count, index + 16)
    guard start < end else { return "<end of a \(bytes.count)-byte render>" }
    let hex = bytes[start..<end].map { String(format: "%02x", $0) }.joined(separator: " ")
    let text = String(decoding: bytes[start..<end], as: UTF8.self)
      .replacingOccurrences(of: "\n", with: "\\n").replacingOccurrences(of: "\r", with: "\\r")
    return "0x[\(hex)] \"\(text)\""
  }

  static func message(_ error: any Error) -> String {
    if let failure = error as? CoreFailure { return failure.message }
    return String(describing: error)
  }

  private static func read(_ url: URL) throws -> ChatTemplateJSON {
    try ChatTemplateJSONReader.parse(String(contentsOf: url, encoding: .utf8))
  }

  private static func required(_ value: ChatTemplateJSON?, _ label: String) throws -> ChatTemplateJSON {
    guard let value else {
      throw CoreFailure(code: "invalid_input", message: "The chat-template corpus fixture has no \(label).")
    }
    return value
  }
}
