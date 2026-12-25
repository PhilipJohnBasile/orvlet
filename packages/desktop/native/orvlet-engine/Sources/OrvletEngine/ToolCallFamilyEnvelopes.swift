// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The bytes of one Mistral V11/V13 tool call after `[TOOL_CALLS]`:
///
///     NAME[ARGS]<JSON>
///
/// The dedicated `[ARGS]` token is represented by the reserved byte
/// `StructuredOutputVocabulary.mistralArgsMarkerByte` (`0xFC`). The JSON payload must match the
/// declared tool's compiled schema. Multiple calls chain via repeated `[TOOL_CALLS]` openers.
struct ToolCallMistralEnvelope: TokenByteMatcher, Sendable {
  static let argsMarker = StructuredOutputVocabulary.mistralArgsMarkerByte
  static let maximumLeadingWhitespace: UInt8 = 1
  static let maximumTrailingWhitespace: UInt8 = 2

  enum State: Hashable, Sendable {
    /// Writing the declared tool name (`node` in the name trie; optional 1 space before name).
    case name(ws: UInt8, node: Int32)
    /// Matched a declared tool name; waiting for `[ARGS]` (with optional single space).
    case beforeArgs(tool: Int32, ws: UInt8)
    /// Inside the JSON arguments of `tool`.
    case arguments(tool: Int32, inner: StructuredOutputMatcher.State)
    /// Arguments are complete; optional trailing whitespace before EOS or next `[TOOL_CALLS]`.
    case closed(ws: UInt8)
  }

  let names: [String]
  let matchers: [StructuredOutputMatcher]
  private let children: [[UInt8: Int32]]
  private let toolAt: [Int32]

  init(names: [String], schemas: [StructuredSchema]) {
    precondition(names.count == schemas.count && !names.isEmpty)
    self.names = names
    self.matchers = schemas.map { StructuredOutputMatcher(schema: $0) }
    var children: [[UInt8: Int32]] = [[:]], toolAt: [Int32] = [-1]
    for (index, name) in names.enumerated() {
      var node = 0
      for byte in name.utf8 {
        if let next = children[node][byte] { node = Int(next); continue }
        children.append([:]); toolAt.append(-1)
        children[node][byte] = Int32(children.count - 1)
        node = children.count - 1
      }
      toolAt[node] = Int32(index)
    }
    self.children = children
    self.toolAt = toolAt
  }

  var initial: State { .name(ws: 0, node: 0) }

  private static func isWhitespace(_ byte: UInt8) -> Bool {
    byte == 0x20 || byte == 0x0A || byte == 0x0D || byte == 0x09
  }

  func advance(_ state: State, byte: UInt8) -> State? {
    switch state {
    case .name(let ws, let node):
      if node == 0, byte == 0x20, ws < Self.maximumLeadingWhitespace {
        return .name(ws: ws + 1, node: 0)
      }
      if let child = children[Int(node)][byte] {
        return .name(ws: 0, node: child)
      }
      let tool = toolAt[Int(node)]
      guard tool >= 0 else { return nil }
      if byte == Self.argsMarker {
        return .arguments(tool: tool, inner: matchers[Int(tool)].initial)
      }
      if byte == 0x20 {
        return .beforeArgs(tool: tool, ws: 1)
      }
      return nil
    case .beforeArgs(let tool, let ws):
      if byte == Self.argsMarker {
        return .arguments(tool: tool, inner: matchers[Int(tool)].initial)
      }
      if byte == 0x20, ws < 1 {
        return .beforeArgs(tool: tool, ws: ws + 1)
      }
      return nil
    case .arguments(let tool, let inner):
      let matcher = matchers[Int(tool)]
      if let next = matcher.advance(inner, byte: byte) {
        return .arguments(tool: tool, inner: next)
      }
      guard matcher.canEnd(inner), Self.isWhitespace(byte) else { return nil }
      return .closed(ws: 1)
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
    guard case .arguments(let tool, let inner) = state else { return nil }
    return matchers[Int(tool)].plainStringBudget(inner)
  }

  func isComplete(_ state: State) -> Bool {
    switch state {
    case .arguments(let tool, let inner):
      return matchers[Int(tool)].canEnd(inner)
    case .closed:
      return true
    case .name, .beforeArgs:
      return false
    }
  }
}

/// The bytes of one Gemma / Gemma 4 function call between its opener and closer tokens:
///
///     call:NAME{key1:value1,key2:<MARKER>string<MARKER>}
///
/// Matches `GemmaFunctionParser` (`mlx-swift-lm/Libraries/MLXLMCommon/Tool/Parsers/GemmaFunctionParser.swift`).
/// For Gemma 4, `<MARKER>` is `<|"|>` (`0xFD`); for Gemma 2/3/FunctionGemma, `<MARKER>` is `<escape>` (`0xFE`).
/// String parameters are wrapped in `<MARKER>…<MARKER>` (or constrained to enum literals inside `<MARKER>…<MARKER>`);
/// non-string parameters (numbers, booleans, null, arrays, objects) follow their compiled JSON schema.
struct ToolCallGemmaEnvelope: TokenByteMatcher, Sendable {
  static let maximumParameters = 64
  static let maximumOpenKeyBytes: UInt8 = 64
  static let maximumTrailingWhitespace: UInt8 = 2

  struct Tool: Sendable {
    let name: String
    let open: Bool
    /// Per declared parameter: schema node id for JSON values, or -1 for escaped string text.
    let valueNodes: [Int32]
    /// Per declared string-enum parameter: trie of allowed literal bytes followed by `escapeByte`.
    let literalChildren: [[[UInt8: Int32]]]
    let literalEnds: [[Bool]]
    let requiredMask: UInt64
    let keyChildren: [[UInt8: Int32]]
    let parameterAt: [Int32]
    let reachable: [UInt64]
  }

  enum State: Hashable, Sendable {
    /// Matching `call:NAME{` via the head trie.
    case head(node: Int32)
    /// Ready for the first parameter key or `}` (if all required params are satisfied).
    case braceOpen(tool: Int32)
    /// After a completed parameter value: expects `,` (if another param can follow) or `}` (if required satisfied).
    case afterValue(tool: Int32, used: UInt64)
    /// After `,` (optional single space before next parameter key).
    case afterComma(tool: Int32, used: UInt64, ws: UInt8)
    /// Matching a declared parameter key in `tool.keyChildren`.
    case keyName(tool: Int32, used: UInt64, node: Int32)
    /// Matching an arbitrary identifier key for an open-schema tool.
    case openKey(tool: Int32, length: UInt8)
    /// After `:` — waiting for `<escapeByte>` (for strings/open keys) or JSON start.
    case valueStart(tool: Int32, used: UInt64, parameter: Int16, ws: UInt8)
    /// Inside an escaped string value `<escapeByte>…<escapeByte>`.
    case escapedText(tool: Int32, used: UInt64)
    /// Inside a string-enum literal value `<escapeByte>LITERAL<escapeByte>`.
    case escapedLiteral(tool: Int32, used: UInt64, parameter: Int16, node: Int32)
    /// Inside a typed JSON value (`number`, `integer`, `boolean`, `null`, `array`, `object`).
    case jsonValue(tool: Int32, used: UInt64, inner: StructuredOutputMatcher.State)
    /// Closed `}`; optional trailing whitespace before closer token.
    case closed(ws: UInt8)
  }

  let escapeByte: UInt8
  let tools: [Tool]
  let matchers: [StructuredOutputMatcher]
  private let headChildren: [[UInt8: Int32]]
  private let headToolAt: [Int32]

  init?(names: [String], schemas: [StructuredSchema], escapeByte: UInt8) {
    precondition(names.count == schemas.count && !names.isEmpty)
    self.escapeByte = escapeByte
    var tools: [Tool] = []
    for (name, schema) in zip(names, schemas) {
      guard let tool = Self.makeTool(name: name, schema: schema, escapeByte: escapeByte) else { return nil }
      tools.append(tool)
    }
    self.tools = tools
    self.matchers = schemas.map { StructuredOutputMatcher(schema: $0) }
    let heads = names.map { Array("call:\($0){".utf8) }
    let trie = Self.trie(heads)
    self.headChildren = trie.children
    self.headToolAt = trie.terminal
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

  private static func isKeyByte(_ byte: UInt8) -> Bool {
    (byte >= 0x30 && byte <= 0x39)
      || (byte >= 0x41 && byte <= 0x5A)
      || (byte >= 0x61 && byte <= 0x7A)
      || byte == 0x5F || byte == 0x2D || byte == 0x2E
  }

  private static func isWhitespace(_ byte: UInt8) -> Bool {
    byte == 0x20 || byte == 0x0A || byte == 0x0D || byte == 0x09
  }

  private static func stringLiterals(in schema: StructuredSchema, node: Int) -> [String]? {
    let leaves: [Int] = {
      if case .union = schema.nodes[node] { return schema.unionLeaves(of: node) }
      return [node]
    }()
    var values: [String] = []
    for leaf in leaves {
      guard case .literals(let encodings) = schema.nodes[leaf] else { return nil }
      for raw in encodings {
        guard raw.first == 0x22,
          let decoded = try? JSONSerialization.jsonObject(with: Data(raw), options: [.fragmentsAllowed]) as? String
        else { return nil }
        values.append(decoded)
      }
    }
    return values.isEmpty ? nil : values
  }

  private static func acceptsString(in schema: StructuredSchema, node: Int) -> Bool {
    let leaves: [Int] = {
      if case .union = schema.nodes[node] { return schema.unionLeaves(of: node) }
      return [node]
    }()
    for leaf in leaves {
      switch schema.nodes[leaf] {
      case .string: return true
      case .literals(let encodings):
        if encodings.contains(where: { $0.first == 0x22 }) { return true }
      default: break
      }
    }
    return false
  }

  private static func makeTool(name: String, schema: StructuredSchema, escapeByte: UInt8) -> Tool? {
    let roots: [Int] = {
      if case .union = schema.nodes[schema.root] { return schema.unionLeaves(of: schema.root) }
      return [schema.root]
    }()
    guard roots.count == 1, case .object(let properties, .forbidden, false) = schema.nodes[roots[0]] else {
      return Tool(
        name: name, open: true, valueNodes: [], literalChildren: [], literalEnds: [],
        requiredMask: 0, keyChildren: [[:]], parameterAt: [-1], reachable: [0]
      )
    }
    guard properties.count <= maximumParameters else { return nil }
    let keyTrie = trie(properties.map { Array($0.name.utf8) })
    var reachable = [UInt64](repeating: 0, count: keyTrie.children.count)
    func fill(_ node: Int) -> UInt64 {
      var mask: UInt64 = keyTrie.terminal[node] >= 0 ? (1 << UInt64(keyTrie.terminal[node])) : 0
      for child in keyTrie.children[node].values { mask |= fill(Int(child)) }
      reachable[node] = mask
      return mask
    }
    _ = fill(0)

    var required: UInt64 = 0
    var valueNodes: [Int32] = []
    var literalChildren: [[[UInt8: Int32]]] = []
    var literalEnds: [[Bool]] = []
    for (index, property) in properties.enumerated() {
      if property.required { required |= 1 << UInt64(index) }
      if let literals = stringLiterals(in: schema, node: property.node) {
        let words = literals.map { Array($0.utf8) + [escapeByte] }
        let litTrie = trie(words)
        valueNodes.append(-1)
        literalChildren.append(litTrie.children)
        literalEnds.append(litTrie.terminal.map { $0 >= 0 })
      } else if acceptsString(in: schema, node: property.node) {
        valueNodes.append(-1)
        literalChildren.append([])
        literalEnds.append([])
      } else {
        valueNodes.append(Int32(property.node))
        literalChildren.append([])
        literalEnds.append([])
      }
    }

    return Tool(
      name: name, open: false, valueNodes: valueNodes,
      literalChildren: literalChildren, literalEnds: literalEnds,
      requiredMask: required, keyChildren: keyTrie.children,
      parameterAt: keyTrie.terminal, reachable: reachable
    )
  }

  var initial: State { .head(node: 0) }

  private func hasUnusedParameter(tool: Tool, used: UInt64) -> Bool {
    if tool.open { return true }
    guard !tool.valueNodes.isEmpty else { return false }
    let all: UInt64 = tool.valueNodes.count == 64 ? .max : ((1 << UInt64(tool.valueNodes.count)) - 1)
    return (all & ~used) != 0
  }

  private func startParameterKey(toolIndex: Int32, used: UInt64, byte: UInt8) -> State? {
    let tool = tools[Int(toolIndex)]
    if tool.open {
      guard Self.isKeyByte(byte) else { return nil }
      return .openKey(tool: toolIndex, length: 1)
    }
    guard let child = tool.keyChildren[0][byte], (tool.reachable[Int(child)] & ~used) != 0 else { return nil }
    return .keyName(tool: toolIndex, used: used, node: child)
  }

  func advance(_ state: State, byte: UInt8) -> State? {
    switch state {
    case .head(let node):
      guard let child = headChildren[Int(node)][byte] else { return nil }
      let tool = headToolAt[Int(child)]
      if tool >= 0 { return .braceOpen(tool: tool) }
      return .head(node: child)

    case .braceOpen(let toolIndex):
      let tool = tools[Int(toolIndex)]
      if byte == 0x7D {  // }
        return tool.requiredMask == 0 ? .closed(ws: 0) : nil
      }
      return startParameterKey(toolIndex: toolIndex, used: 0, byte: byte)

    case .afterValue(let toolIndex, let used):
      let tool = tools[Int(toolIndex)]
      if byte == 0x7D {  // }
        return (used & tool.requiredMask) == tool.requiredMask ? .closed(ws: 0) : nil
      }
      if byte == 0x2C, hasUnusedParameter(tool: tool, used: used) {  // ,
        return .afterComma(tool: toolIndex, used: used, ws: 0)
      }
      return nil

    case .afterComma(let toolIndex, let used, let ws):
      if byte == 0x20, ws == 0 {
        return .afterComma(tool: toolIndex, used: used, ws: 1)
      }
      return startParameterKey(toolIndex: toolIndex, used: used, byte: byte)

    case .keyName(let toolIndex, let used, let node):
      let tool = tools[Int(toolIndex)]
      if let child = tool.keyChildren[Int(node)][byte], (tool.reachable[Int(child)] & ~used) != 0 {
        return .keyName(tool: toolIndex, used: used, node: child)
      }
      let param = tool.parameterAt[Int(node)]
      if byte == 0x3A, param >= 0, (used & (1 << UInt64(param))) == 0 {  // :
        return .valueStart(tool: toolIndex, used: used | (1 << UInt64(param)), parameter: Int16(param), ws: 0)
      }
      return nil

    case .openKey(let toolIndex, let length):
      if byte == 0x3A {  // :
        return .valueStart(tool: toolIndex, used: 0, parameter: -1, ws: 0)
      }
      if Self.isKeyByte(byte), length < Self.maximumOpenKeyBytes {
        return .openKey(tool: toolIndex, length: length + 1)
      }
      return nil

    case .valueStart(let toolIndex, let used, let param, let ws):
      if byte == 0x20, ws == 0 {
        return .valueStart(tool: toolIndex, used: used, parameter: param, ws: 1)
      }
      let tool = tools[Int(toolIndex)]
      if param < 0 {
        // Open-schema tool: accept either escaped string or any JSON value.
        if byte == escapeByte { return .escapedText(tool: toolIndex, used: used) }
        let matcher = matchers[Int(toolIndex)]
        if let inner = matcher.advance(matcher.initial, byte: byte) {
          return .jsonValue(tool: toolIndex, used: used, inner: inner)
        }
        return nil
      }
      let valueNode = tool.valueNodes[Int(param)]
      if valueNode < 0 {
        guard byte == escapeByte else { return nil }
        if !tool.literalChildren[Int(param)].isEmpty {
          return .escapedLiteral(tool: toolIndex, used: used, parameter: param, node: 0)
        }
        return .escapedText(tool: toolIndex, used: used)
      }
      let matcher = matchers[Int(toolIndex)]
      let initial = matcher.initial(node: Int(valueNode))
      guard let inner = matcher.advance(initial, byte: byte) else { return nil }
      return .jsonValue(tool: toolIndex, used: used, inner: inner)

    case .escapedText(let toolIndex, let used):
      if byte == escapeByte {
        return .afterValue(tool: toolIndex, used: used)
      }
      // Reject other reserved protocol bytes (>= 0xF8).
      if byte >= 0xF8 { return nil }
      return .escapedText(tool: toolIndex, used: used)

    case .escapedLiteral(let toolIndex, let used, let param, let node):
      let tool = tools[Int(toolIndex)]
      guard let child = tool.literalChildren[Int(param)][Int(node)][byte] else { return nil }
      if tool.literalEnds[Int(param)][Int(child)] {
        return .afterValue(tool: toolIndex, used: used)
      }
      return .escapedLiteral(tool: toolIndex, used: used, parameter: param, node: child)

    case .jsonValue(let toolIndex, let used, let inner):
      let matcher = matchers[Int(toolIndex)]
      if let next = matcher.advance(inner, byte: byte) {
        return .jsonValue(tool: toolIndex, used: used, inner: next)
      }
      guard matcher.canEnd(inner) else { return nil }
      return advance(.afterValue(tool: toolIndex, used: used), byte: byte)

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
    switch state {
    case .jsonValue(let toolIndex, _, let inner):
      return matchers[Int(toolIndex)].plainStringBudget(inner)
    case .escapedText:
      // Any valid UTF-8 plain token (which never contains >= 0xF8 escape bytes) is allowed.
      return Int(Int32.max - 1)
    default:
      return nil
    }
  }

  func isComplete(_ state: State) -> Bool {
    if case .closed = state { return true }
    return false
  }
}

/// The bytes of one Kimi K2 / K2.5 tool call between `<|tool_call_begin|>` and `<|tool_call_end|>`:
///
///     functions.NAME:0<|tool_call_argument_begin|><JSON>
///
/// Matches `KimiK2ToolCallParser` (`mlx-swift-lm/Libraries/MLXLMCommon/Tool/Parsers/KimiK2ToolCallParser.swift`).
/// The dedicated `<|tool_call_argument_begin|>` token is represented by the reserved byte
/// `StructuredOutputVocabulary.kimiK2ArgsMarkerByte` (`0xFF`).
struct ToolCallKimiK2Envelope: TokenByteMatcher, Sendable {
  static let argsMarker = StructuredOutputVocabulary.kimiK2ArgsMarkerByte
  static let maximumLeadingWhitespace: UInt8 = 2
  static let maximumIndexDigits: UInt8 = 6
  static let maximumTrailingWhitespace: UInt8 = 2

  enum State: Hashable, Sendable {
    /// Matching `functions.NAME:` (or `NAME:`) via the head trie.
    case head(ws: UInt8, node: Int32)
    /// Matching 1..6 decimal call-index digits after `:`.
    case index(tool: Int32, digits: UInt8)
    /// Optional whitespace before `<|tool_call_argument_begin|>`.
    case beforeArgs(tool: Int32, ws: UInt8)
    /// Inside the JSON arguments of `tool`.
    case arguments(tool: Int32, inner: StructuredOutputMatcher.State)
    /// Arguments are complete; optional trailing whitespace before `<|tool_call_end|>`.
    case closed(ws: UInt8)
  }

  let names: [String]
  let matchers: [StructuredOutputMatcher]
  private let children: [[UInt8: Int32]]
  private let toolAt: [Int32]

  init(names: [String], schemas: [StructuredSchema]) {
    precondition(names.count == schemas.count && !names.isEmpty)
    self.names = names
    self.matchers = schemas.map { StructuredOutputMatcher(schema: $0) }
    var children: [[UInt8: Int32]] = [[:]], toolAt: [Int32] = [-1]
    for (index, name) in names.enumerated() {
      for head in ["functions.\(name):", "\(name):"] {
        var node = 0
        for byte in head.utf8 {
          if let next = children[node][byte] { node = Int(next); continue }
          children.append([:]); toolAt.append(-1)
          children[node][byte] = Int32(children.count - 1)
          node = children.count - 1
        }
        toolAt[node] = Int32(index)
      }
    }
    self.children = children
    self.toolAt = toolAt
  }

  var initial: State { .head(ws: 0, node: 0) }

  private static func isWhitespace(_ byte: UInt8) -> Bool {
    byte == 0x20 || byte == 0x0A || byte == 0x0D || byte == 0x09
  }

  private static func isDigit(_ byte: UInt8) -> Bool {
    byte >= 0x30 && byte <= 0x39
  }

  func advance(_ state: State, byte: UInt8) -> State? {
    switch state {
    case .head(let ws, let node):
      if node == 0, Self.isWhitespace(byte) {
        return ws < Self.maximumLeadingWhitespace ? .head(ws: ws + 1, node: 0) : nil
      }
      guard let child = children[Int(node)][byte] else { return nil }
      let tool = toolAt[Int(child)]
      if tool >= 0 { return .index(tool: tool, digits: 0) }
      return .head(ws: 0, node: child)

    case .index(let tool, let digits):
      if Self.isDigit(byte) {
        return digits < Self.maximumIndexDigits ? .index(tool: tool, digits: digits + 1) : nil
      }
      guard digits > 0 else { return nil }
      if byte == Self.argsMarker {
        return .arguments(tool: tool, inner: matchers[Int(tool)].initial)
      }
      if Self.isWhitespace(byte) {
        return .beforeArgs(tool: tool, ws: 1)
      }
      return nil

    case .beforeArgs(let tool, let ws):
      if byte == Self.argsMarker {
        return .arguments(tool: tool, inner: matchers[Int(tool)].initial)
      }
      if Self.isWhitespace(byte), ws < 2 {
        return .beforeArgs(tool: tool, ws: ws + 1)
      }
      return nil

    case .arguments(let tool, let inner):
      let matcher = matchers[Int(tool)]
      if let next = matcher.advance(inner, byte: byte) {
        return .arguments(tool: tool, inner: next)
      }
      guard matcher.canEnd(inner), Self.isWhitespace(byte) else { return nil }
      return .closed(ws: 1)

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
    guard case .arguments(let tool, let inner) = state else { return nil }
    return matchers[Int(tool)].plainStringBudget(inner)
  }

  func isComplete(_ state: State) -> Bool {
    switch state {
    case .arguments(let tool, let inner):
      return matchers[Int(tool)].canEnd(inner)
    case .closed:
      return true
    case .head, .index, .beforeArgs:
      return false
    }
  }
}
