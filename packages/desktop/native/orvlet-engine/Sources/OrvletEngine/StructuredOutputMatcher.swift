// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// A pushdown automaton over UTF-8 bytes that accepts exactly the JSON documents a
/// `StructuredSchema` can generate (specs/orvlet-engine-structured-output.md). `advance` answers
/// whether a byte keeps the output a prefix of such a document; `canEnd` whether the output may stop.
///
/// A state is a set of alternative stacks, because `anyOf` (and a list of types) is followed in
/// parallel until the bytes decide. States are values: equal states have equal futures, which lets
/// the token masks be cached per state.
struct StructuredOutputMatcher: Sendable {
  let schema: StructuredSchema
  /// Consecutive whitespace allowed at a structural position.
  static let maximumWhitespace: UInt8 = 32
  static let maximumNumberBytes: UInt8 = 32
  static let maximumAlternatives = 64

  enum ObjectPhase: UInt8, Hashable, Sendable { case open, key, colon, afterValue }
  enum ArrayPhase: UInt8, Hashable, Sendable { case open, afterValue }
  enum NumberPhase: UInt8, Hashable, Sendable {
    case start, minus, zero, integer, dot, fraction, exponent, exponentSign, exponentDigits, exponentDigits2
  }

  enum Frame: Hashable, Sendable {
    /// The bottom of every stack; `done` once the root value is complete.
    case root(done: Bool)
    /// A value of `node` is expected; `ws` whitespace bytes seen before it.
    case value(node: Int32, ws: UInt8)
    /// `pending` is the property whose value follows the colon (-1: an undeclared key).
    case object(node: Int32, phase: ObjectPhase, used: [UInt64], pending: Int32, ws: UInt8)
    /// Matching a declared key's encoding; `candidates` are property indexes still possible.
    case key(object: Int32, candidates: [Int16], position: Int16)
    case array(node: Int32, phase: ArrayPhase, count: Int32, ws: UInt8)
    /// `node` -1 is an undeclared object key. `escape`: 0 none, 1 after `\`, 2…5 hex digits
    /// expected (5 = first). `continuation`: UTF-8 bytes still expected; `next` the range code of
    /// the next one. `count` stops at the bound it is checked against.
    case string(node: Int32, count: Int32, escape: UInt8, surrogateLead: Bool, continuation: UInt8, next: UInt8)
    case number(node: Int32, phase: NumberPhase, length: UInt8, negative: Bool, magnitude: Int64, overflow: Bool)
    case literal(node: Int32, candidates: [Int16], position: Int16)
    /// A regular-expression answer: the automaton's state.
    case regex(state: Int32)
  }

  struct State: Hashable, Sendable {
    var paths: [[Frame]]
  }

  /// For every union node, the non-union nodes it stands for (computed once; see `unionLeaves`).
  private let leavesOfUnion: [Int: [Int]]

  /// Set for a regular-expression answer instead of JSON.
  let regex: RegexGrammar?

  init(regex: RegexGrammar) {
    self.regex = regex
    schema = StructuredSchema.anyObject
    leavesOfUnion = [:]
  }

  init(schema: StructuredSchema) {
    regex = nil
    self.schema = schema
    var leaves: [Int: [Int]] = [:]
    for (index, node) in schema.nodes.enumerated() {
      if case .union = node { leaves[index] = schema.unionLeaves(of: index) }
    }
    leavesOfUnion = leaves
  }

  var initial: State {
    if regex != nil { return State(paths: [[.regex(state: 0)]]) }
    return State(paths: [[.root(done: false), .value(node: Int32(schema.root), ws: 0)]])
  }

  /// The state before a value of schema node `node` (a constrained tool-call parameter written
  /// outside a JSON document; `ToolCallXMLEnvelope`).
  func initial(node: Int) -> State {
    State(paths: [[.root(done: false), .value(node: Int32(node), ws: 0)]])
  }

  // MARK: Public operations

  func advance(_ state: State, byte: UInt8) -> State? {
    // Fast path: plain text inside a string with nothing to count leaves the state as it is.
    if state.paths.count == 1, let top = state.paths[0].last,
      case .string(let node, _, 0, _, 0, _) = top, !countsLength(node),
      byte >= 0x20, byte < 0x80, byte != 0x22, byte != 0x5C {
      return state
    }
    var next: [[Frame]] = []
    for path in state.paths {
      feed(path, byte, into: &next)
      if next.count > Self.maximumAlternatives { break }
    }
    guard !next.isEmpty else { return nil }
    if next.count > 1 {
      var seen = Set<[Frame]>(), unique: [[Frame]] = []
      for path in next where seen.insert(path).inserted { unique.append(path) }
      next = Array(unique.prefix(Self.maximumAlternatives))
    }
    return State(paths: next)
  }

  func advance(_ state: State, bytes: some Sequence<UInt8>) -> State? {
    var current = state
    for byte in bytes {
      guard let next = advance(current, byte: byte) else { return nil }
      current = next
    }
    return current
  }

  /// Whether the output may end here: the root value is complete (a trailing number or literal
  /// counts as complete when it could end).
  func canEnd(_ state: State) -> Bool {
    state.paths.contains { path in
      var path = path
      while let top = path.last {
        switch top {
        case .root(let done): return done
        case .regex(let state): return regex?.isAccepting(state) == true
        case .number(let node, let phase, _, let negative, let magnitude, let overflow):
          guard numberComplete(node: node, phase: phase, negative: negative, magnitude: magnitude, overflow: overflow) else { return false }
          path.removeLast(); completeValue(&path)
        case .literal(let node, let candidates, let position):
          guard literalComplete(node: node, candidates: candidates, position: position) else { return false }
          path.removeLast(); completeValue(&path)
        default: return false
        }
      }
      return false
    }
  }

  /// Inside a string between characters (no escape or UTF-8 sequence open), the characters that
  /// may still be added (Int.max when unbounded); nil in every other state. Plain string content
  /// is then allowed exactly when it fits.
  /// With several paths (a union not yet decided), every path must be between characters of a
  /// string: a plain token keeps the state alive exactly when it fits the largest budget.
  func plainStringBudget(_ state: State) -> Int? {
    var largest: Int?
    for path in state.paths {
      guard case .string(let node, let count, 0, _, 0, _) = path.last else { return nil }
      var budget = Int.max
      if node >= 0, case .string(_, let maximum) = schema.nodes[Int(node)], let maximum { budget = max(0, maximum - Int(count)) }
      largest = max(largest ?? budget, budget)
    }
    return largest
  }

  /// Whether nothing but the end may follow.
  func isFinished(_ state: State) -> Bool {
    state.paths.allSatisfy { $0.count == 1 && $0.last == .root(done: true) }
  }

  // MARK: Transitions

  private func isWhitespace(_ byte: UInt8) -> Bool { byte == 0x20 || byte == 0x0A || byte == 0x0D || byte == 0x09 }
  private func isDigit(_ byte: UInt8) -> Bool { byte >= 0x30 && byte <= 0x39 }

  private func countsLength(_ node: Int32) -> Bool {
    guard node >= 0, case .string(let minimum, let maximum) = schema.nodes[Int(node)] else { return false }
    return minimum > 0 || maximum != nil
  }

  private func depth(_ path: [Frame]) -> Int {
    path.reduce(0) { count, frame in
      switch frame { case .object, .array: count + 1; default: count }
    }
  }

  /// Pops a finished value: the root is then done; containers already expect what follows.
  private func completeValue(_ path: inout [Frame]) {
    if case .root = path.last { path[path.count - 1] = .root(done: true) }
  }

  private func feed(_ path: [Frame], _ byte: UInt8, into results: inout [[Frame]], expansion: Int = 0) {
    guard let top = path.last else { return }
    var path = path
    switch top {
    case .root:
      return
    case .regex(let state):
      guard let regex else { return }
      let next = regex.next(state, byte)
      if next >= 0 { results.append([.regex(state: next)]) }
    case .value(let node, let ws):
      if isWhitespace(byte) {
        guard ws < Self.maximumWhitespace else { return }
        path[path.count - 1] = .value(node: node, ws: ws + 1)
        results.append(path)
        return
      }
      startValue(path, node: Int(node), byte, into: &results, expansion: expansion)
    case .object(let node, let phase, let used, let pending, let ws):
      feedObject(&path, node: node, phase: phase, used: used, pending: pending, ws: ws, byte, into: &results)
    case .key(let object, let candidates, let position):
      guard case .object(let properties, _, _) = schema.nodes[Int(object)] else { return }
      let remaining = candidates.filter {
        let key = properties[Int($0)].encodedKey
        return Int(position) < key.count && key[Int(position)] == byte
      }
      guard !remaining.isEmpty else { return }
      if remaining.count == 1, properties[Int(remaining[0])].encodedKey.count == Int(position) + 1 {
        // The key's closing quote: the object now expects a colon.
        path.removeLast()
        guard case .object(let node, _, var used, _, _) = path.last else { return }
        let property = Int(remaining[0])
        used[property / 64] |= UInt64(1) << UInt64(property % 64)
        path[path.count - 1] = .object(node: node, phase: .colon, used: used, pending: Int32(property), ws: 0)
      } else {
        path[path.count - 1] = .key(object: object, candidates: remaining, position: position + 1)
      }
      results.append(path)
    case .array(let node, let phase, let count, let ws):
      guard case .array(let items, let minimum, let maximum) = schema.nodes[Int(node)] else { return }
      if isWhitespace(byte) {
        guard ws < Self.maximumWhitespace else { return }
        path[path.count - 1] = .array(node: node, phase: phase, count: count, ws: ws + 1)
        results.append(path)
        return
      }
      if byte == 0x5D {  // ]
        guard Int(count) >= minimum else { return }
        path.removeLast(); completeValue(&path); results.append(path)
        return
      }
      if phase == .afterValue {
        guard byte == 0x2C, maximum.map({ Int(count) < $0 }) ?? true else { return }  // ,
        path[path.count - 1] = .array(node: node, phase: .afterValue, count: count + 1, ws: 0)
        path.append(.value(node: Int32(items), ws: 0))
        results.append(path)
        return
      }
      guard maximum.map({ $0 > 0 }) ?? true else { return }
      path[path.count - 1] = .array(node: node, phase: .afterValue, count: 1, ws: 0)
      path.append(.value(node: Int32(items), ws: 0))
      feed(path, byte, into: &results, expansion: expansion)
    case .string(let node, let count, let escape, let surrogateLead, let continuation, let next):
      feedString(&path, node: node, count: count, escape: escape, surrogateLead: surrogateLead,
        continuation: continuation, next: next, byte, into: &results)
    case .number(let node, let phase, let length, let negative, let magnitude, let overflow):
      if let advanced = advanceNumber(node: node, phase: phase, length: length, negative: negative,
        magnitude: magnitude, overflow: overflow, byte) {
        path[path.count - 1] = advanced
        results.append(path)
        return
      }
      guard numberComplete(node: node, phase: phase, negative: negative, magnitude: magnitude, overflow: overflow) else { return }
      path.removeLast(); completeValue(&path)
      feed(path, byte, into: &results, expansion: expansion)
    case .literal(let node, let candidates, let position):
      guard case .literals(let encodings) = schema.nodes[Int(node)] else { return }
      let remaining = candidates.filter {
        let bytes = encodings[Int($0)]
        return Int(position) < bytes.count && bytes[Int(position)] == byte
      }
      if !remaining.isEmpty {
        path[path.count - 1] = .literal(node: node, candidates: remaining, position: position + 1)
        results.append(path)
        return
      }
      guard literalComplete(node: node, candidates: candidates, position: position) else { return }
      path.removeLast(); completeValue(&path)
      feed(path, byte, into: &results, expansion: expansion)
    }
  }

  private func startValue(_ path: [Frame], node: Int, _ byte: UInt8, into results: inout [[Frame]], expansion: Int) {
    var path = path
    switch schema.nodes[node] {
    case .union:
      // References and nested unions stand for their distinct leaves, each expanded once: a union
      // DAG (anyOf of references to anyOf …) costs its size, never its number of paths, and a
      // reference cycle without a container between stops.
      for leaf in leavesOfUnion[node] ?? [] {
        path[path.count - 1] = .value(node: Int32(leaf), ws: 0)
        startValue(path, node: leaf, byte, into: &results, expansion: expansion + 1)
      }
    case .object(let properties, _, _):
      guard byte == 0x7B, depth(path) < StructuredSchema.maximumDepth else { return }  // {
      path[path.count - 1] = .object(node: Int32(node), phase: .open, used: Array(repeating: 0, count: max(1, (properties.count + 63) / 64)),
        pending: -1, ws: 0)
      results.append(path)
    case .array:
      guard byte == 0x5B, depth(path) < StructuredSchema.maximumDepth else { return }  // [
      path[path.count - 1] = .array(node: Int32(node), phase: .open, count: 0, ws: 0)
      results.append(path)
    case .string:
      guard byte == 0x22 else { return }
      path[path.count - 1] = .string(node: Int32(node), count: 0, escape: 0, surrogateLead: false, continuation: 0, next: 0)
      results.append(path)
    case .number, .integer:
      guard let started = advanceNumber(node: Int32(node), phase: .start, length: 0, negative: false, magnitude: 0, overflow: false, byte)
      else { return }
      path[path.count - 1] = started
      results.append(path)
    case .literals(let encodings):
      let candidates = encodings.indices.filter { !encodings[$0].isEmpty && encodings[$0][0] == byte }.map { Int16($0) }
      guard !candidates.isEmpty else { return }
      path[path.count - 1] = .literal(node: Int32(node), candidates: candidates, position: 1)
      results.append(path)
    }
  }

  private func feedObject(_ path: inout [Frame], node: Int32, phase: ObjectPhase, used: [UInt64], pending: Int32, ws: UInt8,
    _ byte: UInt8, into results: inout [[Frame]]) {
    guard case .object(let properties, let extra, let generatesExtra) = schema.nodes[Int(node)] else { return }
    if isWhitespace(byte) {
      guard ws < Self.maximumWhitespace else { return }
      path[path.count - 1] = .object(node: node, phase: phase, used: used, pending: pending, ws: ws + 1)
      results.append(path)
      return
    }
    func isUsed(_ index: Int) -> Bool { used[index / 64] & (UInt64(1) << UInt64(index % 64)) != 0 }
    let unused = properties.indices.filter { !isUsed($0) }
    let requiredDone = !unused.contains { properties[$0].required }
    let canAddKey = generatesExtra ? extra != .forbidden : !unused.isEmpty
    func startKey() {
      if generatesExtra {
        path[path.count - 1] = .object(node: node, phase: .colon, used: used, pending: -1, ws: 0)
        path.append(.string(node: -1, count: 0, escape: 0, surrogateLead: false, continuation: 0, next: 0))
      } else {
        path.append(.key(object: node, candidates: unused.map { Int16($0) }, position: 1))
      }
      results.append(path)
    }
    switch phase {
    case .open:
      if byte == 0x7D, requiredDone { path.removeLast(); completeValue(&path); results.append(path) }  // }
      else if byte == 0x22, canAddKey { startKey() }
    case .key:
      if byte == 0x22, canAddKey { startKey() }
    case .colon:
      guard byte == 0x3A else { return }  // :
      let valueNode: Int
      if pending >= 0 { valueNode = properties[Int(pending)].node }
      else if case .schema(let extraNode) = extra { valueNode = extraNode }
      else { return }
      path[path.count - 1] = .object(node: node, phase: .afterValue, used: used, pending: -1, ws: 0)
      path.append(.value(node: Int32(valueNode), ws: 0))
      results.append(path)
    case .afterValue:
      if byte == 0x7D, requiredDone { path.removeLast(); completeValue(&path); results.append(path) }
      else if byte == 0x2C, canAddKey {  // ,
        path[path.count - 1] = .object(node: node, phase: .key, used: used, pending: -1, ws: 0)
        results.append(path)
      }
    }
  }

  private func feedString(_ path: inout [Frame], node: Int32, count: Int32, escape: UInt8, surrogateLead: Bool,
    continuation: UInt8, next: UInt8, _ byte: UInt8, into results: inout [[Frame]]) {
    var minimum = 0, maximum: Int?
    if node >= 0, case .string(let low, let high) = schema.nodes[Int(node)] { minimum = low; maximum = high }
    // The count only matters up to the larger bound; it stops there so states repeat.
    let cap = Int32(max(minimum, maximum.map { $0 + 1 } ?? 0))
    func counted() -> Int32? {
      let value = count + 1
      if let maximum, Int(value) > maximum { return nil }
      return min(value, cap)
    }
    func set(_ count: Int32, _ escape: UInt8 = 0, _ lead: Bool = false, _ continuation: UInt8 = 0, _ next: UInt8 = 0) {
      path[path.count - 1] = .string(node: node, count: count, escape: escape, surrogateLead: lead, continuation: continuation, next: next)
      results.append(path)
    }
    if continuation > 0 {
      let range: ClosedRange<UInt8> = switch next {
      case 1: 0xA0...0xBF
      case 2: 0x80...0x9F
      case 3: 0x90...0xBF
      case 4: 0x80...0x8F
      default: 0x80...0xBF
      }
      guard range.contains(byte) else { return }
      set(count, 0, false, continuation - 1, 0)
      return
    }
    if escape == 1 {
      switch byte {
      case 0x22, 0x5C, 0x2F, 0x62, 0x66, 0x6E, 0x72, 0x74: set(count)
      case 0x75: set(count, 5)  // \u
      default: return
      }
      return
    }
    if escape >= 2 {
      let isHex = isDigit(byte) || (0x61...0x66).contains(byte) || (0x41...0x46).contains(byte)
      guard isHex else { return }
      // No escaped UTF-16 surrogates (D800–DFFF): the character itself is written instead.
      if escape == 5 { set(count, 4, byte == 0x64 || byte == 0x44); return }
      if escape == 4, surrogateLead { guard isDigit(byte) && byte < 0x38 else { return } }
      set(count, escape == 2 ? 0 : escape - 1)
      return
    }
    switch byte {
    case 0x22:
      guard Int(count) >= minimum else { return }
      path.removeLast()
      if node >= 0 { completeValue(&path) }
      results.append(path)
    case 0x5C:
      guard let value = counted() else { return }
      set(value, 1)
    case 0x00..<0x20: return
    case 0x20..<0x80:
      guard let value = counted() else { return }
      set(value)
    case 0xC2...0xDF:
      guard let value = counted() else { return }
      set(value, 0, false, 1, 0)
    case 0xE0:
      guard let value = counted() else { return }
      set(value, 0, false, 2, 1)
    case 0xED:
      guard let value = counted() else { return }
      set(value, 0, false, 2, 2)
    case 0xE1...0xEC, 0xEE...0xEF:
      guard let value = counted() else { return }
      set(value, 0, false, 2, 0)
    case 0xF0:
      guard let value = counted() else { return }
      set(value, 0, false, 3, 3)
    case 0xF1...0xF3:
      guard let value = counted() else { return }
      set(value, 0, false, 3, 0)
    case 0xF4:
      guard let value = counted() else { return }
      set(value, 0, false, 3, 4)
    default: return
    }
  }

  // MARK: Numbers

  private func integerBounds(_ node: Int32) -> (isInteger: Bool, minimum: Int64?, maximum: Int64?) {
    if case .integer(let minimum, let maximum) = schema.nodes[Int(node)] { return (true, minimum, maximum) }
    return (false, nil, nil)
  }

  private func advanceNumber(node: Int32, phase: NumberPhase, length: UInt8, negative: Bool, magnitude: Int64,
    overflow: Bool, _ byte: UInt8) -> Frame? {
    guard length < Self.maximumNumberBytes else { return nil }
    let (isInteger, minimum, maximum) = integerBounds(node)
    func frame(_ phase: NumberPhase, negative: Bool = negative, magnitude: Int64 = magnitude, overflow: Bool = overflow) -> Frame {
      .number(node: node, phase: phase, length: length + 1, negative: negative, magnitude: magnitude, overflow: overflow)
    }
    func digit(_ phase: NumberPhase) -> Frame? {
      // Only a bounded integer tracks its value; any other number keeps a state that repeats.
      guard isInteger, minimum != nil || maximum != nil else { return frame(phase) }
      let (product, over1) = magnitude.multipliedReportingOverflow(by: 10)
      let (sum, over2) = product.addingReportingOverflow(Int64(byte - 0x30))
      guard !over1, !over2, sum <= StructuredSchema.integerLimit,
        integerFeasible(negative: negative, magnitude: sum, minimum: minimum, maximum: maximum) else { return nil }
      return frame(phase, magnitude: sum)
    }
    switch phase {
    case .start:
      if byte == 0x2D {
        if isInteger, let minimum, minimum >= 0 { return nil }
        return frame(.minus, negative: true)
      }
      if byte == 0x30 { return digit(.zero) }
      if isDigit(byte) { return digit(.integer) }
      return nil
    case .minus:
      if byte == 0x30 { return digit(.zero) }
      if isDigit(byte) { return digit(.integer) }
      return nil
    case .zero, .integer:
      if phase == .integer, isDigit(byte) { return digit(.integer) }
      guard !isInteger else { return nil }
      if byte == 0x2E { return frame(.dot) }
      if byte == 0x65 || byte == 0x45 { return frame(.exponent) }
      return nil
    case .dot:
      return isDigit(byte) ? frame(.fraction) : nil
    case .fraction:
      if isDigit(byte) { return frame(.fraction) }
      if byte == 0x65 || byte == 0x45 { return frame(.exponent) }
      return nil
    case .exponent:
      if byte == 0x2B || byte == 0x2D { return frame(.exponentSign) }
      return isDigit(byte) ? frame(.exponentDigits) : nil
    case .exponentSign:
      return isDigit(byte) ? frame(.exponentDigits) : nil
    case .exponentDigits:
      // At most two exponent digits: larger exponents overflow a double, and JSON parsers refuse them.
      return isDigit(byte) ? frame(.exponentDigits2) : nil
    case .exponentDigits2:
      return nil
    }
  }

  /// Whether an integer that starts with these digits can still end within the bounds: appending
  /// k digits gives magnitudes in [m·10^k, m·10^k + 10^k − 1]; a leading zero takes no more digits.
  func integerFeasible(negative: Bool, magnitude: Int64, minimum: Int64?, maximum: Int64?) -> Bool {
    let low = minimum ?? Int64.min, high = maximum ?? Int64.max
    if magnitude == 0 { return low <= 0 && 0 <= high }
    var base = magnitude, span: Int64 = 0
    while base <= StructuredSchema.integerLimit {
      let (a, b) = negative ? (-(base + span), -base) : (base, base + span)
      if a <= high && b >= low { return true }
      let (nextBase, over1) = base.multipliedReportingOverflow(by: 10)
      let (nextSpan, over2) = span.multipliedReportingOverflow(by: 10)
      if over1 || over2 { return false }
      base = nextBase; span = nextSpan + 9
    }
    return false
  }

  private func numberComplete(node: Int32, phase: NumberPhase, negative: Bool, magnitude: Int64, overflow: Bool) -> Bool {
    guard [.zero, .integer, .fraction, .exponentDigits, .exponentDigits2].contains(phase) else { return false }
    let (isInteger, minimum, maximum) = integerBounds(node)
    guard isInteger, minimum != nil || maximum != nil else { return true }
    let value = negative ? -magnitude : magnitude
    return (minimum.map { value >= $0 } ?? true) && (maximum.map { value <= $0 } ?? true)
  }

  private func literalComplete(node: Int32, candidates: [Int16], position: Int16) -> Bool {
    guard case .literals(let encodings) = schema.nodes[Int(node)] else { return false }
    return candidates.contains { encodings[Int($0)].count == Int(position) }
  }
}
