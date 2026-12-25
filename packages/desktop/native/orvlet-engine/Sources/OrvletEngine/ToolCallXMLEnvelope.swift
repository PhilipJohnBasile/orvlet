// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The bytes of one tool call between its opener and closer tokens, for the `qwen3_5` and
/// `xml_function` tool-call families (specs/orvlet-engine-structured-output.md, "Envelope (`qwen3_5`
/// and `xml_function` families)"):
///
///     <function=NAME>
///     <parameter=KEY>
///     VALUE
///     </parameter>
///     </function>
///
/// A parameter whose schema is a set of strings (`enum`/`const`) is written as one of them; any other
/// parameter whose schema admits a string has a free-text value up to the first `</parameter>`, as
/// `QwenXMLPayloadScanner` reads it; every other value is JSON matching the parameter's schema.
struct ToolCallXMLEnvelope: TokenByteMatcher, Sendable {
  struct Tool: Sendable {
    let name: String
    /// Any parameter names with free-text values (the arguments schema is not a closed object).
    let open: Bool
    /// Per declared parameter: the schema node of a JSON value, or -1 for free text.
    let valueNodes: [Int32]
    /// Per declared parameter whose schema is only string literals: a trie of its allowed values,
    /// each with the optional newlines the parser trims and `</parameter>` (empty otherwise).
    let literalChildren: [[[UInt8: Int32]]]
    let literalEnds: [[Bool]]
    let requiredMask: UInt64
    /// The parameter-name trie: children per node, the parameter whose name ends at a node (-1:
    /// none), and the parameters reachable from a node.
    let children: [[UInt8: Int32]]
    let parameterAt: [Int32]
    let reachable: [UInt64]
  }

  enum State: Hashable, Sendable {
    /// Writing `<function=`; `ws` leading whitespace bytes, `position` bytes of the literal.
    case lead(ws: UInt8, position: UInt8)
    /// Writing the function name; `node` is a node of the tool-name trie.
    case name(node: Int32)
    /// Between parameters; `used` holds the parameters already written.
    case between(tool: Int32, used: UInt64, ws: UInt8)
    /// After `<`: `literal` 0 undecided, 1 `</function>`, 2 `<parameter=`.
    case tag(tool: Int32, used: UInt64, literal: UInt8, position: UInt8)
    case parameterName(tool: Int32, used: UInt64, node: Int32)
    /// A parameter name of an open tool; `length` bytes so far.
    case openName(tool: Int32, length: UInt8)
    case json(tool: Int32, used: UInt64, inner: StructuredOutputMatcher.State)
    case afterJSON(tool: Int32, used: UInt64, ws: UInt8)
    /// `position` bytes of `</parameter>` after a JSON value.
    case closeTag(tool: Int32, used: UInt64, position: UInt8)
    /// Free text; `matched` bytes of `</parameter>` seen at its end.
    case text(tool: Int32, used: UInt64, matched: UInt8)
    /// One of a parameter's literal values, then `</parameter>`; `node` is a node of its trie.
    case literal(tool: Int32, used: UInt64, parameter: Int16, node: Int32)
    /// `</function>` is written; `ws` whitespace bytes after it.
    case closed(ws: UInt8)
  }

  enum Style: Sendable {
    case qwen
    case minimaxM2

    var functionOpen: [UInt8] {
      switch self {
      case .qwen: Array("<function=".utf8)
      case .minimaxM2: Array("<invoke name=\"".utf8)
      }
    }
    var functionClose: [UInt8] {
      switch self {
      case .qwen: Array("</function>".utf8)
      case .minimaxM2: Array("</invoke>".utf8)
      }
    }
    var parameterOpen: [UInt8] {
      switch self {
      case .qwen: Array("<parameter=".utf8)
      case .minimaxM2: Array("<parameter name=\"".utf8)
      }
    }
    var quotedNames: Bool { self == .minimaxM2 }
  }

  static let maximumLeadingWhitespace: UInt8 = 2
  static let maximumInnerWhitespace: UInt8 = 8
  static let maximumTrailingWhitespace: UInt8 = 2
  static let maximumParameters = 64
  static let maximumOpenNameBytes: UInt8 = 64
  static let functionOpen = Array("<function=".utf8)
  static let functionClose = Array("</function>".utf8)
  static let parameterOpen = Array("<parameter=".utf8)
  static let parameterClose = Array("</parameter>".utf8)

  let style: Style
  let openTag: [UInt8]
  let closeTag: [UInt8]
  let paramOpenTag: [UInt8]
  let tools: [Tool]
  let matchers: [StructuredOutputMatcher]
  private let nameChildren: [[UInt8: Int32]]
  private let toolAt: [Int32]

  /// Nil when a tool declares more parameters than the constraint tracks.
  init?(names: [String], schemas: [StructuredSchema], style: Style = .qwen) {
    precondition(names.count == schemas.count && !names.isEmpty)
    self.style = style
    self.openTag = style.functionOpen
    self.closeTag = style.functionClose
    self.paramOpenTag = style.parameterOpen
    var tools: [Tool] = []
    for (name, schema) in zip(names, schemas) {
      guard let tool = Self.tool(name: name, schema: schema, quotedNames: style.quotedNames) else { return nil }
      tools.append(tool)
    }
    self.tools = tools
    matchers = schemas.map { StructuredOutputMatcher(schema: $0) }
    let trie = Self.trie(style.quotedNames ? names.map { $0 + "\"" } : names)
    nameChildren = trie.children
    toolAt = trie.terminal
  }

  private static func trie(_ words: [String]) -> (children: [[UInt8: Int32]], terminal: [Int32]) {
    var children: [[UInt8: Int32]] = [[:]], terminal: [Int32] = [-1]
    for (index, word) in words.enumerated() {
      var node = 0
      for byte in word.utf8 {
        if let next = children[node][byte] { node = Int(next); continue }
        children.append([:]); terminal.append(-1)
        children[node][byte] = Int32(children.count - 1)
        node = children.count - 1
      }
      terminal[node] = Int32(index)
    }
    return (children, terminal)
  }

  /// The leaves a node stands for (itself unless it is a union).
  private static func leaves(_ schema: StructuredSchema, _ node: Int) -> [Int] {
    if case .union = schema.nodes[node] { return schema.unionLeaves(of: node) }
    return [node]
  }

  /// Whether a value of `node` may be a string, so the parser keeps its text as written.
  static func admitsString(_ schema: StructuredSchema, _ node: Int) -> Bool {
    leaves(schema, node).contains { leaf in
      switch schema.nodes[leaf] {
      case .string: return true
      case .literals(let encodings): return encodings.contains { $0.first == 0x22 }
      default: return false
      }
    }
  }

  private static func tool(name: String, schema: StructuredSchema, quotedNames: Bool = false) -> Tool? {
    let roots = leaves(schema, schema.root)
    guard roots.count == 1, case .object(let properties, .forbidden, false) = schema.nodes[roots[0]] else {
      return Tool(name: name, open: true, valueNodes: [], literalChildren: [], literalEnds: [], requiredMask: 0, children: [[:]],
        parameterAt: [-1], reachable: [0])
    }
    guard properties.count <= maximumParameters else { return nil }
    let trie = trie(quotedNames ? properties.map { $0.name + "\"" } : properties.map(\.name))
    var reachable = [UInt64](repeating: 0, count: trie.children.count)
    func fill(_ node: Int) -> UInt64 {
      var mask: UInt64 = trie.terminal[node] >= 0 ? 1 << UInt64(trie.terminal[node]) : 0
      for child in trie.children[node].values { mask |= fill(Int(child)) }
      reachable[node] = mask
      return mask
    }
    _ = fill(0)
    var required: UInt64 = 0
    for (index, property) in properties.enumerated() where property.required { required |= 1 << UInt64(index) }
    var literalChildren: [[[UInt8: Int32]]] = [], literalEnds: [[Bool]] = []
    for property in properties {
      let words = (stringLiterals(schema, property.node) ?? []).flatMap { value in
        ["", "\n"].flatMap { lead in ["", "\n"].map { trail in Array((lead + value + trail).utf8) + parameterClose } }
      }
      let literalTrie = Self.trie(words.map { String(decoding: $0, as: UTF8.self) })
      literalChildren.append(words.isEmpty ? [] : literalTrie.children)
      literalEnds.append(words.isEmpty ? [] : literalTrie.terminal.map { $0 >= 0 })
    }
    return Tool(name: name, open: false,
      valueNodes: properties.map { admitsString(schema, $0.node) ? -1 : Int32($0.node) },
      literalChildren: literalChildren, literalEnds: literalEnds,
      requiredMask: required, children: trie.children, parameterAt: trie.terminal, reachable: reachable)
  }

  /// The values of a parameter whose every alternative is a string literal, or nil.
  static func stringLiterals(_ schema: StructuredSchema, _ node: Int) -> [String]? {
    var values: [String] = []
    for leaf in leaves(schema, node) {
      guard case .literals(let encodings) = schema.nodes[leaf] else { return nil }
      for encoding in encodings {
        guard encoding.first == 0x22,
          let value = try? JSONSerialization.jsonObject(with: Data(encoding), options: [.fragmentsAllowed]) as? String,
          !value.isEmpty, !value.contains("</parameter>") else { return nil }
        values.append(value)
      }
    }
    return values.isEmpty ? nil : values
  }

  var initial: State { .lead(ws: 0, position: 0) }

  private static func isWhitespace(_ byte: UInt8) -> Bool { byte == 0x20 || byte == 0x0A || byte == 0x0D || byte == 0x09 }

  /// Whether `used` leaves a declared parameter to write.
  private func remaining(_ tool: Tool, _ used: UInt64) -> Bool { tool.open || tool.reachable[0] & ~used != 0 }

  private func startValue(tool: Int32, used: UInt64, parameter: Int) -> State {
    let definition = tools[Int(tool)]
    if !definition.literalChildren[parameter].isEmpty { return .literal(tool: tool, used: used, parameter: Int16(parameter), node: 0) }
    let node = definition.valueNodes[parameter]
    if node < 0 { return .text(tool: tool, used: used, matched: 0) }
    return .json(tool: tool, used: used, inner: matchers[Int(tool)].initial(node: Int(node)))
  }

  func advance(_ state: State, byte: UInt8) -> State? {
    switch state {
    case .lead(let ws, let position):
      if position == 0, Self.isWhitespace(byte) {
        return ws < Self.maximumLeadingWhitespace ? .lead(ws: ws + 1, position: 0) : nil
      }
      guard byte == openTag[Int(position)] else { return nil }
      return Int(position) + 1 == openTag.count ? .name(node: 0) : .lead(ws: ws, position: position + 1)
    case .name(let node):
      if byte == 0x3E {  // >
        let tool = toolAt[Int(node)]
        return tool >= 0 ? .between(tool: tool, used: 0, ws: 0) : nil
      }
      return nameChildren[Int(node)][byte].map { .name(node: $0) }
    case .between(let tool, let used, let ws):
      if Self.isWhitespace(byte) { return ws < Self.maximumInnerWhitespace ? .between(tool: tool, used: used, ws: ws + 1) : nil }
      return byte == 0x3C ? .tag(tool: tool, used: used, literal: 0, position: 1) : nil  // <
    case .tag(let tool, let used, let literal, let position):
      let definition = tools[Int(tool)]
      if literal == 0 {
        if byte == closeTag[1], definition.requiredMask & ~used == 0 {
          return .tag(tool: tool, used: used, literal: 1, position: 2)
        }
        if byte == paramOpenTag[1], remaining(definition, used) {
          return .tag(tool: tool, used: used, literal: 2, position: 2)
        }
        return nil
      }
      let target = literal == 1 ? closeTag : paramOpenTag
      guard byte == target[Int(position)] else { return nil }
      guard Int(position) + 1 == target.count else { return .tag(tool: tool, used: used, literal: literal, position: position + 1) }
      if literal == 1 { return .closed(ws: 0) }
      return definition.open ? .openName(tool: tool, length: 0) : .parameterName(tool: tool, used: used, node: 0)
    case .parameterName(let tool, let used, let node):
      let definition = tools[Int(tool)]
      if byte == 0x3E {
        let parameter = definition.parameterAt[Int(node)]
        guard parameter >= 0, used & (1 << UInt64(parameter)) == 0 else { return nil }
        return startValue(tool: tool, used: used | (1 << UInt64(parameter)), parameter: Int(parameter))
      }
      guard let child = definition.children[Int(node)][byte], definition.reachable[Int(child)] & ~used != 0 else { return nil }
      return .parameterName(tool: tool, used: used, node: child)
    case .openName(let tool, let length):
      if byte == 0x3E { return length > 0 ? .text(tool: tool, used: 0, matched: 0) : nil }
      guard !Self.isWhitespace(byte), byte != 0x3C, length < Self.maximumOpenNameBytes else { return nil }
      return .openName(tool: tool, length: length + 1)
    case .json(let tool, let used, let inner):
      let matcher = matchers[Int(tool)]
      if let next = matcher.advance(inner, byte: byte) { return .json(tool: tool, used: used, inner: next) }
      guard matcher.canEnd(inner) else { return nil }
      if Self.isWhitespace(byte) { return .afterJSON(tool: tool, used: used, ws: 1) }
      return byte == 0x3C ? .closeTag(tool: tool, used: used, position: 1) : nil
    case .afterJSON(let tool, let used, let ws):
      if Self.isWhitespace(byte) { return ws < Self.maximumInnerWhitespace ? .afterJSON(tool: tool, used: used, ws: ws + 1) : nil }
      return byte == 0x3C ? .closeTag(tool: tool, used: used, position: 1) : nil
    case .closeTag(let tool, let used, let position):
      guard byte == Self.parameterClose[Int(position)] else { return nil }
      return Int(position) + 1 == Self.parameterClose.count
        ? .between(tool: tool, used: used, ws: 0) : .closeTag(tool: tool, used: used, position: position + 1)
    case .text(let tool, let used, let matched):
      // `</parameter>` has no other `<`, so a mismatch restarts at `<` or at nothing.
      if byte == Self.parameterClose[Int(matched)] {
        return Int(matched) + 1 == Self.parameterClose.count
          ? .between(tool: tool, used: used, ws: 0) : .text(tool: tool, used: used, matched: matched + 1)
      }
      return .text(tool: tool, used: used, matched: byte == 0x3C ? 1 : 0)
    case .literal(let tool, let used, let parameter, let node):
      let definition = tools[Int(tool)]
      guard let child = definition.literalChildren[Int(parameter)][Int(node)][byte] else { return nil }
      // Every allowed value ends with `</parameter>`, so reaching an end completes the parameter.
      return definition.literalEnds[Int(parameter)][Int(child)]
        ? .between(tool: tool, used: used, ws: 0) : .literal(tool: tool, used: used, parameter: parameter, node: child)
    case .closed(let ws):
      return Self.isWhitespace(byte) && ws < Self.maximumTrailingWhitespace ? .closed(ws: ws + 1) : nil
    }
  }

  func advance(_ state: State, bytes: some Sequence<UInt8>) -> State? {
    var current = state
    for byte in bytes {
      guard let next = advance(current, byte: byte) else { return nil }
      current = next
    }
    return current
  }

  func plainStringBudget(_ state: State) -> Int? {
    guard case .json(let tool, _, let inner) = state else { return nil }
    return matchers[Int(tool)].plainStringBudget(inner)
  }

  /// Whether the closer may follow.
  func isComplete(_ state: State) -> Bool {
    if case .closed = state { return true }
    return false
  }
}

/// The envelope of one tool-call family, as the constraint processor drives it.
enum ToolCallGrammar: TokenByteMatcher, Sendable {
  case json(ToolCallEnvelope)
  case xml(ToolCallXMLEnvelope)
  case flint(ToolCallFlintEnvelope)
  case mistral(ToolCallMistralEnvelope)
  case gemma(ToolCallGemmaEnvelope)
  case kimiK2(ToolCallKimiK2Envelope)

  enum State: Hashable, Sendable {
    case json(ToolCallEnvelope.State)
    case xml(ToolCallXMLEnvelope.State)
    case flint(ToolCallFlintEnvelope.State)
    case mistral(ToolCallMistralEnvelope.State)
    case gemma(ToolCallGemmaEnvelope.State)
    case kimiK2(ToolCallKimiK2Envelope.State)
  }

  var initial: State {
    switch self {
    case .json(let envelope): .json(envelope.initial)
    case .xml(let envelope): .xml(envelope.initial)
    case .flint(let envelope): .flint(envelope.initial)
    case .mistral(let envelope): .mistral(envelope.initial)
    case .gemma(let envelope): .gemma(envelope.initial)
    case .kimiK2(let envelope): .kimiK2(envelope.initial)
    }
  }

  func advance(_ state: State, byte: UInt8) -> State? {
    switch (self, state) {
    case (.json(let envelope), .json(let inner)): envelope.advance(inner, byte: byte).map { .json($0) }
    case (.xml(let envelope), .xml(let inner)): envelope.advance(inner, byte: byte).map { .xml($0) }
    case (.flint(let envelope), .flint(let inner)): envelope.advance(inner, byte: byte).map { .flint($0) }
    case (.mistral(let envelope), .mistral(let inner)): envelope.advance(inner, byte: byte).map { .mistral($0) }
    case (.gemma(let envelope), .gemma(let inner)): envelope.advance(inner, byte: byte).map { .gemma($0) }
    case (.kimiK2(let envelope), .kimiK2(let inner)): envelope.advance(inner, byte: byte).map { .kimiK2($0) }
    default: nil
    }
  }

  func advance(_ state: State, bytes: some Sequence<UInt8>) -> State? {
    switch (self, state) {
    case (.json(let envelope), .json(let inner)): envelope.advance(inner, bytes: bytes).map { .json($0) }
    case (.xml(let envelope), .xml(let inner)): envelope.advance(inner, bytes: bytes).map { .xml($0) }
    case (.flint(let envelope), .flint(let inner)): envelope.advance(inner, bytes: bytes).map { .flint($0) }
    case (.mistral(let envelope), .mistral(let inner)): envelope.advance(inner, bytes: bytes).map { .mistral($0) }
    case (.gemma(let envelope), .gemma(let inner)): envelope.advance(inner, bytes: bytes).map { .gemma($0) }
    case (.kimiK2(let envelope), .kimiK2(let inner)): envelope.advance(inner, bytes: bytes).map { .kimiK2($0) }
    default: nil
    }
  }

  func plainStringBudget(_ state: State) -> Int? {
    switch (self, state) {
    case (.json(let envelope), .json(let inner)): envelope.plainStringBudget(inner)
    case (.xml(let envelope), .xml(let inner)): envelope.plainStringBudget(inner)
    case (.flint(let envelope), .flint(let inner)): envelope.plainStringBudget(inner)
    case (.mistral(let envelope), .mistral(let inner)): envelope.plainStringBudget(inner)
    case (.gemma(let envelope), .gemma(let inner)): envelope.plainStringBudget(inner)
    case (.kimiK2(let envelope), .kimiK2(let inner)): envelope.plainStringBudget(inner)
    default: nil
    }
  }

  func isComplete(_ state: State) -> Bool {
    switch (self, state) {
    case (.json(let envelope), .json(let inner)): envelope.isComplete(inner)
    case (.xml(let envelope), .xml(let inner)): envelope.isComplete(inner)
    case (.flint(let envelope), .flint(let inner)): envelope.isComplete(inner)
    case (.mistral(let envelope), .mistral(let inner)): envelope.isComplete(inner)
    case (.gemma(let envelope), .gemma(let inner)): envelope.isComplete(inner)
    case (.kimiK2(let envelope), .kimiK2(let inner)): envelope.isComplete(inner)
    default: false
    }
  }
}
