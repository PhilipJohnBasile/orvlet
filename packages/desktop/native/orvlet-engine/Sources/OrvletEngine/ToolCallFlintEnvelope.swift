// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The bytes of one Flint tool call between its `<tool_call>` and `</tool_call>` tokens
/// (specs/orvlet-engine-flint-grammar-row-2041.md):
///
///     NAME<arg_key>KEY</arg_key><arg_value>VALUE</arg_value>…
///
/// The four argument tags are dedicated tokens with no text of their own, so they are matched as the reserved bytes
/// `StructuredOutputVocabulary.structuralMarkerBytes`. A parameter whose schema is a set of strings is written as one of
/// them; any other parameter whose schema admits a string has free text up to the value-close tag, as the template and
/// rec's parser read it; every other value is JSON matching the parameter's schema. The model writes no whitespace
/// inside a call, so none is allowed.
struct ToolCallFlintEnvelope: TokenByteMatcher, Sendable {
  static let keyOpen = StructuredOutputVocabulary.structuralMarkerBytes[0]
  static let keyClose = StructuredOutputVocabulary.structuralMarkerBytes[1]
  static let valueOpen = StructuredOutputVocabulary.structuralMarkerBytes[2]
  static let valueClose = StructuredOutputVocabulary.structuralMarkerBytes[3]
  static let maximumParameters = 64
  static let maximumOpenNameBytes: UInt8 = 64

  struct Tool: Sendable {
    let name: String
    /// Any parameter names with free-text values (the arguments schema is not a closed object).
    let open: Bool
    /// Per declared parameter: the schema node of a JSON value, or -1 for free text.
    let valueNodes: [Int32]
    /// Per declared parameter whose schema is only string literals: a trie of its allowed values, each followed by the
    /// value-close marker (empty otherwise).
    let literalChildren: [[[UInt8: Int32]]]
    let literalEnds: [[Bool]]
    let requiredMask: UInt64
    let children: [[UInt8: Int32]]
    let parameterAt: [Int32]
    let reachable: [UInt64]
  }

  enum State: Hashable, Sendable {
    /// Writing the tool name; `node` is a node of the tool-name trie.
    case name(node: Int32)
    /// Between arguments (or after the name); `used` holds the parameters already written.
    case between(tool: Int32, used: UInt64)
    case keyName(tool: Int32, used: UInt64, node: Int32)
    case openKey(tool: Int32, length: UInt8)
    /// After the key-close tag: the value-open tag comes next (`parameter` -1 for an open tool's free key).
    case keyClosed(tool: Int32, used: UInt64, parameter: Int16)
    /// `closer` counts how many bytes of the literal text `</tool_call>` the value just wrote (row 2211): the whole
    /// spelling is never allowed inside a string argument, so no argument can carry a second call's closer.
    case json(tool: Int32, used: UInt64, inner: StructuredOutputMatcher.State, closer: UInt8)
    case text(tool: Int32, used: UInt64, closer: UInt8)
    case literal(tool: Int32, used: UInt64, parameter: Int16, node: Int32)
  }

  /// The text a string argument may never contain.
  static let forbiddenCloser: [UInt8] = Array("</tool_call>".utf8)

  /// How much of the forbidden closer a value has written after `byte`, or nil when it just completed it.
  static func closerProgress(_ matched: UInt8, byte: UInt8) -> UInt8? {
    let next: UInt8 = byte == forbiddenCloser[Int(matched)] ? matched + 1 : (byte == forbiddenCloser[0] ? 1 : 0)
    return Int(next) == forbiddenCloser.count ? nil : next
  }

  let tools: [Tool]
  let matchers: [StructuredOutputMatcher]
  private let nameChildren: [[UInt8: Int32]]
  private let toolAt: [Int32]

  /// Nil when a tool declares more parameters than the constraint tracks.
  init?(names: [String], schemas: [StructuredSchema]) {
    precondition(names.count == schemas.count && !names.isEmpty)
    var tools: [Tool] = []
    for (name, schema) in zip(names, schemas) {
      guard let tool = Self.tool(name: name, schema: schema) else { return nil }
      tools.append(tool)
    }
    self.tools = tools
    matchers = schemas.map { StructuredOutputMatcher(schema: $0) }
    let trie = Self.trie(names.map { Array($0.utf8) })
    nameChildren = trie.children
    toolAt = trie.terminal
  }

  private static func trie(_ words: [[UInt8]]) -> (children: [[UInt8: Int32]], terminal: [Int32]) {
    var children: [[UInt8: Int32]] = [[:]], terminal: [Int32] = [-1]
    for (index, word) in words.enumerated() {
      var node = 0
      for byte in word {
        if let next = children[node][byte] { node = Int(next); continue }
        children.append([:]); terminal.append(-1)
        children[node][byte] = Int32(children.count - 1)
        node = children.count - 1
      }
      terminal[node] = Int32(index)
    }
    return (children, terminal)
  }

  private static func tool(name: String, schema: StructuredSchema) -> Tool? {
    let roots: [Int] = {
      if case .union = schema.nodes[schema.root] { return schema.unionLeaves(of: schema.root) }
      return [schema.root]
    }()
    guard roots.count == 1, case .object(let properties, .forbidden, false) = schema.nodes[roots[0]] else {
      return Tool(name: name, open: true, valueNodes: [], literalChildren: [], literalEnds: [], requiredMask: 0, children: [[:]],
        parameterAt: [-1], reachable: [0])
    }
    guard properties.count <= maximumParameters else { return nil }
    let names = trie(properties.map { Array($0.name.utf8) })
    var reachable = [UInt64](repeating: 0, count: names.children.count)
    func fill(_ node: Int) -> UInt64 {
      var mask: UInt64 = names.terminal[node] >= 0 ? 1 << UInt64(names.terminal[node]) : 0
      for child in names.children[node].values { mask |= fill(Int(child)) }
      reachable[node] = mask
      return mask
    }
    _ = fill(0)
    var required: UInt64 = 0
    for (index, property) in properties.enumerated() where property.required { required |= 1 << UInt64(index) }
    var literalChildren: [[[UInt8: Int32]]] = [], literalEnds: [[Bool]] = []
    for property in properties {
      let words = (ToolCallXMLEnvelope.stringLiterals(schema, property.node) ?? [])
        .filter { !$0.utf8.contains(where: { $0 >= 0xF8 }) }.map { Array($0.utf8) + [valueClose] }
      let literalTrie = Self.trie(words)
      literalChildren.append(words.isEmpty ? [] : literalTrie.children)
      literalEnds.append(words.isEmpty ? [] : literalTrie.terminal.map { $0 >= 0 })
    }
    return Tool(name: name, open: false,
      valueNodes: properties.map { ToolCallXMLEnvelope.admitsString(schema, $0.node) ? -1 : Int32($0.node) },
      literalChildren: literalChildren, literalEnds: literalEnds,
      requiredMask: required, children: names.children, parameterAt: names.terminal, reachable: reachable)
  }

  var initial: State { .name(node: 0) }

  /// Whether `used` leaves a declared parameter to write.
  private func remaining(_ tool: Tool, _ used: UInt64) -> Bool { tool.open || tool.reachable[0] & ~used != 0 }

  private func startValue(tool: Int32, used: UInt64, parameter: Int) -> State {
    let definition = tools[Int(tool)]
    if !definition.literalChildren[parameter].isEmpty { return .literal(tool: tool, used: used, parameter: Int16(parameter), node: 0) }
    let node = definition.valueNodes[parameter]
    if node < 0 { return .text(tool: tool, used: used, closer: 0) }
    return .json(tool: tool, used: used, inner: matchers[Int(tool)].initial(node: Int(node)), closer: 0)
  }

  func advance(_ state: State, byte: UInt8) -> State? {
    switch state {
    case .name(let node):
      if byte == Self.keyOpen {
        let tool = toolAt[Int(node)]
        guard tool >= 0, remaining(tools[Int(tool)], 0) else { return nil }
        return tools[Int(tool)].open ? .openKey(tool: tool, length: 0) : .keyName(tool: tool, used: 0, node: 0)
      }
      return nameChildren[Int(node)][byte].map { .name(node: $0) }
    case .between(let tool, let used):
      let definition = tools[Int(tool)]
      guard byte == Self.keyOpen, remaining(definition, used) else { return nil }
      return definition.open ? .openKey(tool: tool, length: 0) : .keyName(tool: tool, used: used, node: 0)
    case .keyName(let tool, let used, let node):
      let definition = tools[Int(tool)]
      if byte == Self.keyClose {
        let parameter = definition.parameterAt[Int(node)]
        guard parameter >= 0, used & (1 << UInt64(parameter)) == 0 else { return nil }
        return .keyClosed(tool: tool, used: used | (1 << UInt64(parameter)), parameter: Int16(parameter))
      }
      guard let child = definition.children[Int(node)][byte], definition.reachable[Int(child)] & ~used != 0 else { return nil }
      return .keyName(tool: tool, used: used, node: child)
    case .openKey(let tool, let length):
      if byte == Self.keyClose { return length > 0 ? .keyClosed(tool: tool, used: 0, parameter: -1) : nil }
      guard byte < 0xF8, byte != 0x0A, byte != 0x20, length < Self.maximumOpenNameBytes else { return nil }
      return .openKey(tool: tool, length: length + 1)
    case .keyClosed(let tool, let used, let parameter):
      guard byte == Self.valueOpen else { return nil }
      return parameter < 0 ? .text(tool: tool, used: used, closer: 0) : startValue(tool: tool, used: used, parameter: Int(parameter))
    case .json(let tool, let used, let inner, let closer):
      let matcher = matchers[Int(tool)]
      if let next = matcher.advance(inner, byte: byte) {
        guard let progress = Self.closerProgress(closer, byte: byte) else { return nil }
        return .json(tool: tool, used: used, inner: next, closer: progress)
      }
      guard matcher.canEnd(inner), byte == Self.valueClose else { return nil }
      return .between(tool: tool, used: used)
    case .text(let tool, let used, let closer):
      if byte == Self.valueClose { return .between(tool: tool, used: used) }
      guard byte < 0xF8, let progress = Self.closerProgress(closer, byte: byte) else { return nil }
      return .text(tool: tool, used: used, closer: progress)
    case .literal(let tool, let used, let parameter, let node):
      let definition = tools[Int(tool)]
      guard let child = definition.literalChildren[Int(parameter)][Int(node)][byte] else { return nil }
      return definition.literalEnds[Int(parameter)][Int(child)]
        ? .between(tool: tool, used: used) : .literal(tool: tool, used: used, parameter: parameter, node: child)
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
    guard case .json(let tool, _, let inner, _) = state else { return nil }
    return matchers[Int(tool)].plainStringBudget(inner)
  }

  /// Whether the closer may follow: a complete name or argument, with every required parameter written.
  func isComplete(_ state: State) -> Bool {
    switch state {
    case .name(let node):
      let tool = toolAt[Int(node)]
      return tool >= 0 && tools[Int(tool)].requiredMask == 0
    case .between(let tool, let used):
      return tools[Int(tool)].requiredMask & ~used == 0
    default:
      return false
    }
  }
}
