// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// A regular expression compiled for constrained generation (specs/orvlet-engine-structured-output.md,
/// "Regular-expression output"): a byte-level deterministic automaton over UTF-8 for MLX, and a
/// llama.cpp grammar (GBNF) for GGUF. Compilation is bounded in pattern size, automaton positions,
/// deterministic states, work steps and wall time, and runs on its own queue, never on Swift's
/// cooperative pool. Compiled patterns and refused patterns are cached, keyed by the pattern.
final class RegexGrammar: @unchecked Sendable {
  static let maximumPatternBytes = 1024
  static let maximumPositions = 10_000
  static let maximumStates = 2048
  static let maximumRepeat = 100
  /// Work steps one compilation may take (closure visits, edge and hashing work), and its wall time.
  static let workBudget = 8_000_000
  static let compileMilliseconds = 500
  /// llama.cpp's own limit on rules a repeat multiplies (`MAX_REPETITION_THRESHOLD`), and the size of
  /// the grammar the engine hands it.
  static let llamaRepetitionThreshold: UInt64 = 2000
  static let maximumGrammarSymbols = 10_000
  static let maximumGrammarBytes = 256 * 1024

  let pattern: String
  /// `transitions[state * 256 + byte]`: the next state, or -1.
  let transitions: [Int32]
  let accepting: [Bool]
  /// The llama.cpp grammar, or why llama.cpp could not take it. Only GGUF models need it, so only
  /// they are refused over llama.cpp's rule limits.
  private let grammarResult: Result<String, LocalAPIInputError>

  var stateCount: Int { accepting.count }
  var bytes: Int {
    transitions.count * 4 + accepting.count + ((try? grammarResult.get())?.utf8.count ?? 0) + pattern.utf8.count
  }

  /// The GBNF for a GGUF model; throws (400) when llama.cpp's limits refuse this pattern.
  func ggufGrammar() throws -> String { try grammarResult.get() }

  private init(pattern: String, transitions: [Int32], accepting: [Bool], grammarResult: Result<String, LocalAPIInputError>) {
    self.pattern = pattern; self.transitions = transitions; self.accepting = accepting; self.grammarResult = grammarResult
  }

  /// A compilation stopped by the wall-time cap. It depends on this Mac's load, so it is never cached.
  struct TimedOut: Error {}

  func next(_ state: Int32, _ byte: UInt8) -> Int32 {
    guard state >= 0 else { return -1 }
    return transitions[Int(state) * 256 + Int(byte)]
  }

  func isAccepting(_ state: Int32) -> Bool { state >= 0 && accepting[Int(state)] }

  /// Whether `text` matches the whole pattern.
  func matches(_ text: String) -> Bool {
    var state: Int32 = 0
    for byte in text.utf8 {
      state = next(state, byte)
      if state < 0 { return false }
    }
    return isAccepting(state)
  }

  // MARK: Cache

  private static let lock = NSLock()
  nonisolated(unsafe) private static var cache: [String: RegexGrammar] = [:]  // guarded by `lock`
  nonisolated(unsafe) private static var order: [String] = []  // guarded by `lock`
  /// Patterns refused by compilation, so a repeated attempt costs nothing (guarded by `lock`).
  nonisolated(unsafe) private static var refused: [String: LocalAPIInputError] = [:]
  nonisolated(unsafe) private static var refusedOrder: [String] = []
  static let maximumCachedPatterns = 32
  static let maximumCachedBytes = 16 * 1024 * 1024
  static let maximumCachedRefusals = 64
  /// Compilation runs here, one at a time, off the cooperative pool.
  private static let queue = DispatchQueue(label: "orvlet-engine.regex-compile", qos: .userInitiated)

  /// The compiled pattern (or its refusal), compiled on the compile queue when it is not cached.
  /// Generation calls this before any model work; later synchronous lookups hit the cache.
  static func prepare(_ pattern: String) async throws -> RegexGrammar {
    if let known = try cached(pattern) { return known }
    return try await withCheckedThrowingContinuation { continuation in
      queue.async { continuation.resume(with: Result { try compiled(pattern) }) }
    }
  }

  /// The cached compilation, nil when the pattern was never compiled; a cached refusal is thrown.
  private static func cached(_ pattern: String) throws -> RegexGrammar? {
    try lock.withLock { () throws -> RegexGrammar? in
      if let failure = refused[pattern] { throw failure }
      guard let hit = cache[pattern] else { return nil }
      order.removeAll { $0 == pattern }; order.append(pattern)
      return hit
    }
  }

  /// The compiled pattern, from the cache when it was compiled (or refused) before.
  static func compiled(_ pattern: String) throws -> RegexGrammar {
    if let hit = try cached(pattern) { return hit }
    let grammar: RegexGrammar
    do { grammar = try build(tree: syntax(pattern), pattern: pattern) }
    catch is TimedOut { throw tooComplex() }
    catch let failure as LocalAPIInputError {
      lock.withLock {
        if refused.updateValue(failure, forKey: pattern) == nil { refusedOrder.append(pattern) }
        while refusedOrder.count > maximumCachedRefusals { refused.removeValue(forKey: refusedOrder.removeFirst()) }
      }
      throw failure
    }
    lock.withLock {
      cache[pattern] = grammar
      order.removeAll { $0 == pattern }; order.append(pattern)
      var total = cache.values.reduce(0) { $0 + $1.bytes }
      while (cache.count > maximumCachedPatterns || total > maximumCachedBytes), order.count > 1 {
        let oldest = order.removeFirst()
        total -= cache.removeValue(forKey: oldest)?.bytes ?? 0
      }
    }
    return grammar
  }

  static var cachedPatterns: Int { lock.withLock { cache.count } }

  // MARK: Compilation

  static func invalid(_ message: String) -> LocalAPIInputError { .invalid("guided_regex: \(message)") }

  static func tooComplex() -> LocalAPIInputError {
    invalid("the pattern is too complex to compile within the engine's limits (\(workBudget) steps or \(compileMilliseconds) ms). Simplify its nested or repeated parts.")
  }

  /// The syntax tree, checked for the supported subset (linear in the pattern). Request parsing uses
  /// this; the automaton is built by `prepare` before generation.
  static func syntax(_ pattern: String) throws -> Node {
    guard !pattern.isEmpty else { throw invalid("the pattern is empty.") }
    guard pattern.utf8.count <= maximumPatternBytes else { throw invalid("the pattern exceeds \(maximumPatternBytes) bytes.") }
    var parser = Parser(scalars: Array(pattern.unicodeScalars))
    return try parser.parse()
  }

  static func compile(_ pattern: String) throws -> RegexGrammar {
    try compile(tree: syntax(pattern), pattern: pattern)
  }

  static func compile(tree: Node, pattern: String) throws -> RegexGrammar {
    do { return try build(tree: tree, pattern: pattern) } catch is TimedOut { throw tooComplex() }
  }

  /// Compiles; a wall-time stop is `TimedOut` (the caller decides not to cache it).
  private static func build(tree: Node, pattern: String) throws -> RegexGrammar {
    var budget = Budget()
    var nfa = NFA()
    let fragment = try nfa.build(tree)
    nfa.accept = fragment.end
    let dfa = try nfa.determinize(start: fragment.start, budget: &budget)
    let grammarResult: Result<String, LocalAPIInputError>
    do { grammarResult = .success(try grammar(for: tree)) } catch let failure as LocalAPIInputError { grammarResult = .failure(failure) }
    return RegexGrammar(pattern: pattern, transitions: dfa.transitions, accepting: dfa.accepting, grammarResult: grammarResult)
  }

  /// Steps and wall time one compilation may spend.
  struct Budget {
    private(set) var work = 0
    private var nextClockCheck = 1 << 15
    private let deadline: ContinuousClock.Instant

    init(milliseconds: Int = RegexGrammar.compileMilliseconds) {
      deadline = ContinuousClock.now.advanced(by: .milliseconds(milliseconds))
    }

    mutating func charge(_ steps: Int) throws {
      work += steps
      guard work <= RegexGrammar.workBudget else { throw RegexGrammar.tooComplex() }
      if work >= nextClockCheck {
        nextClockCheck = work + (1 << 15)
        guard ContinuousClock.now < deadline else { throw RegexGrammar.TimedOut() }
      }
    }
  }

  // MARK: The GGUF grammar

  /// The GBNF llama.cpp gets: written from the tree with the constructs llama.cpp refuses rewritten
  /// to the same language (an unbounded repeat of something that can be empty is left-recursive
  /// there; an empty repeat is nothing), and checked against llama.cpp's own rule limits, so a pattern
  /// llama.cpp would refuse is a 400 here, not a failed generation.
  static func grammar(for tree: Node) throws -> String {
    let normalized = tree.forGrammar()
    var accounting = LlamaGrammarAccounting()
    _ = try accounting.symbol(normalized)
    let text = "root ::= " + normalized.gbnf
    guard text.utf8.count <= maximumGrammarBytes else {
      throw invalid("the pattern's grammar exceeds \(maximumGrammarBytes / 1024) KiB for GGUF models.")
    }
    return text
  }

  /// Mirrors how llama.cpp's grammar parser (`llama_grammar_parser::parse_sequence`) expands what
  /// `Node.gbnf` writes: groups become rules, repeats add rules, and a repeat may multiply the rules
  /// of the symbol before it by at most `MAX_REPETITION_THRESHOLD`.
  struct LlamaGrammarAccounting {
    private(set) var symbols = 0

    /// Adds `node`'s rules; returns llama.cpp's `n_prev_rules` for the symbol it writes.
    mutating func symbol(_ node: Node) throws -> UInt64 {
      switch node {
      case .empty, .chars: return 1
      case .sequence(let items): return items.isEmpty ? 1 : try group(items.map { [$0] }, alternatives: false)
      case .alternation(let items): return try group(items.map { [$0] }, alternatives: true)
      case .repetition(let inner, let minimum, let maximum):
        // A repeat of a repeat is written as a group, so it does not multiply the inner count.
        let previous: UInt64
        if case .repetition = inner { previous = try group([[inner]], alternatives: true) } else { previous = try symbol(inner) }
        let total: UInt64 = maximum.map { $0 > 0 ? UInt64($0) : 1 } ?? (minimum > 0 ? UInt64(minimum) : 1)
        guard previous * total <= RegexGrammar.llamaRepetitionThreshold else {
          throw RegexGrammar.invalid("nested repeats multiply to more than \(RegexGrammar.llamaRepetitionThreshold) grammar rules, which GGUF models refuse. Simplify the nested repeats.")
        }
        symbols += maximum.map { $0 - minimum } ?? 1
        try checkSize()
        return previous * total
      }
    }

    private mutating func group(_ parts: [[Node]], alternatives: Bool) throws -> UInt64 {
      let before = symbols
      symbols += 1
      if alternatives { for part in parts { for item in part { _ = try symbol(item) } } }
      else { for item in parts.flatMap({ $0 }) { _ = try symbol(item) } }
      try checkSize()
      return UInt64(max(1, symbols - before))
    }

    private func checkSize() throws {
      guard symbols <= RegexGrammar.maximumGrammarSymbols else {
        throw RegexGrammar.invalid("the pattern expands to more than \(RegexGrammar.maximumGrammarSymbols) grammar rules for GGUF models.")
      }
    }
  }

  // MARK: Syntax tree

  /// Unicode scalar ranges, sorted and merged.
  struct CharSet: Equatable {
    var ranges: [ClosedRange<UInt32>]

    init(_ ranges: [ClosedRange<UInt32>]) {
      let sorted = ranges.sorted { $0.lowerBound < $1.lowerBound }
      var merged: [ClosedRange<UInt32>] = []
      for range in sorted {
        if let last = merged.last, range.lowerBound <= last.upperBound &+ 1 {
          merged[merged.count - 1] = last.lowerBound...max(last.upperBound, range.upperBound)
        } else { merged.append(range) }
      }
      self.ranges = merged
    }

    static let digits = CharSet([48...57])
    static let word = CharSet([48...57, 65...90, 95...95, 97...122])
    static let space = CharSet([9...13, 32...32])

    /// Every scalar except these ASCII ranges (and the surrogates, which are not scalars).
    static func allExcept(_ excluded: CharSet) -> CharSet {
      var ranges: [ClosedRange<UInt32>] = []
      var start: UInt32 = 0
      for range in excluded.ranges where range.upperBound <= 0x7F {
        if range.lowerBound > start { ranges.append(start...(range.lowerBound - 1)) }
        start = range.upperBound + 1
      }
      if start <= 0x7F { ranges.append(start...0x7F) }
      ranges += [0x80...0xD7FF, 0xE000...0x10FFFF]
      return CharSet(ranges)
    }

    var gbnf: String {
      func escape(_ value: UInt32) -> String {
        if value <= 0xFF { return String(format: "\\x%02X", value) }
        if value <= 0xFFFF { return String(format: "\\u%04X", value) }
        return String(format: "\\U%08X", value)
      }
      return "[" + ranges.map { $0.lowerBound == $0.upperBound ? escape($0.lowerBound) : escape($0.lowerBound) + "-" + escape($0.upperBound) }
        .joined() + "]"
    }
  }

  indirect enum Node: Equatable {
    case empty
    case chars(CharSet)
    case sequence([Node])
    case alternation([Node])
    case repetition(Node, minimum: Int, maximum: Int?)

    /// Whether the empty string matches.
    var nullable: Bool {
      switch self {
      case .empty: true
      case .chars: false
      case .sequence(let items): items.allSatisfy(\.nullable)
      case .alternation(let items): items.contains(where: \.nullable)
      case .repetition(let inner, let minimum, _): minimum == 0 || inner.nullable
      }
    }

    /// The same language without the empty string; nil when nothing else is left.
    var nonEmpty: Node? {
      switch self {
      case .empty: return nil
      case .chars: return self
      case .alternation(let items):
        let rest = items.compactMap(\.nonEmpty)
        return rest.isEmpty ? nil : rest.count == 1 ? rest[0] : .alternation(rest)
      case .repetition(let inner, let minimum, let maximum):
        if maximum == 0 { return nil }
        if !inner.nullable, minimum >= 1 { return self }
        // Empty pieces pad any count, so Y{m,n} is Y'{0,n} and without the empty string Y'{1,n}.
        guard let part = inner.nonEmpty else { return nil }
        return .repetition(part, minimum: 1, maximum: maximum)
      case .sequence(let items):
        if !nullable { return self }
        // Every item can be empty: the first non-empty piece comes from item i.
        var branches: [Node] = []
        for (index, item) in items.enumerated() {
          guard let part = item.nonEmpty else { continue }
          let rest = Array(items[(index + 1)...])
          branches.append(rest.isEmpty ? part : .sequence([part] + rest))
        }
        return branches.isEmpty ? nil : branches.count == 1 ? branches[0] : .alternation(branches)
      }
    }

    /// The tree the GBNF is written from: the same language without an unbounded repeat of something
    /// that can be empty, or a repeat of nothing.
    func forGrammar() -> Node {
      switch self {
      case .empty, .chars: return self
      case .sequence(let items): return .sequence(items.map { $0.forGrammar() })
      case .alternation(let items): return .alternation(items.map { $0.forGrammar() })
      case .repetition(let inner, let minimum, let maximum):
        let body = inner.forGrammar()
        if maximum == 0 { return .empty }
        if case .empty = body { return .empty }
        if maximum == nil, body.nullable {
          guard let part = body.nonEmpty else { return .empty }
          return .repetition(part, minimum: 0, maximum: nil)
        }
        return .repetition(body, minimum: minimum, maximum: maximum)
      }
    }

    var gbnf: String {
      switch self {
      case .empty: return "\"\""
      case .chars(let set): return set.gbnf
      case .sequence(let items): return items.isEmpty ? "\"\"" : "(" + items.map(\.gbnf).joined(separator: " ") + ")"
      case .alternation(let items): return "(" + items.map(\.gbnf).joined(separator: " | ") + ")"
      case .repetition(let node, let minimum, let maximum):
        // A repeat of a repeat is grouped (llama.cpp would multiply chained repeats' rules).
        let inner: String
        if case .repetition = node { inner = "(" + node.gbnf + ")" } else { inner = node.gbnf }
        switch (minimum, maximum) {
        case (0, nil): return inner + "*"
        case (1, nil): return inner + "+"
        case (0, 1?): return inner + "?"
        case (let low, nil): return inner + "{\(low),}"
        case (let low, let high?) where low == high: return inner + "{\(low)}"
        case (let low, let high?): return inner + "{\(low),\(high)}"
        }
      }
    }
  }

  struct Parser {
    let scalars: [Unicode.Scalar]
    var position = 0

    init(scalars: [Unicode.Scalar]) { self.scalars = scalars }

    mutating func parse() throws -> Node {
      var start = 0, end = scalars.count
      if scalars.first == "^" { start = 1 }
      if end > start, scalars[end - 1] == "$", !(end >= 2 && scalars[end - 2] == "\\") { end -= 1 }
      let body = Array(scalars[start..<end])
      var inner = Parser(scalars: body)
      let node = try inner.alternation()
      guard inner.position == body.count else { throw RegexGrammar.invalid("unexpected '\(body[inner.position])' at position \(inner.position + start).") }
      return node
    }

    private var atEnd: Bool { position >= scalars.count }
    private func peek() -> Unicode.Scalar? { atEnd ? nil : scalars[position] }

    private mutating func alternation() throws -> Node {
      var branches = [try sequence()]
      while peek() == "|" { position += 1; branches.append(try sequence()) }
      return branches.count == 1 ? branches[0] : .alternation(branches)
    }

    private mutating func sequence() throws -> Node {
      var items: [Node] = []
      while let next = peek(), next != "|", next != ")" { items.append(try quantified()) }
      if items.isEmpty { return .empty }
      return items.count == 1 ? items[0] : .sequence(items)
    }

    private mutating func quantified() throws -> Node {
      var node = try atom()
      while let next = peek(), "*+?{".unicodeScalars.contains(next) {
        let (minimum, maximum) = try quantifier()
        if let next = peek(), next == "?" || next == "+" {
          throw RegexGrammar.invalid("lazy and possessive quantifiers are not supported.")
        }
        node = .repetition(node, minimum: minimum, maximum: maximum)
      }
      return node
    }

    private mutating func quantifier() throws -> (Int, Int?) {
      let symbol = scalars[position]
      position += 1
      switch symbol {
      case "*": return (0, nil)
      case "+": return (1, nil)
      case "?": return (0, 1)
      default:
        var text = ""
        while let next = peek(), next != "}" { text.unicodeScalars.append(next); position += 1 }
        guard peek() == "}" else { throw RegexGrammar.invalid("an unterminated {n,m} repeat.") }
        position += 1
        let parts = text.split(separator: ",", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
        guard (1...2).contains(parts.count), let low = Int(parts[0]) else { throw RegexGrammar.invalid("a malformed {n,m} repeat.") }
        let high: Int? = parts.count == 1 ? low : parts[1].isEmpty ? nil : Int(parts[1])
        if parts.count == 2, !parts[1].isEmpty, high == nil { throw RegexGrammar.invalid("a malformed {n,m} repeat.") }
        guard low <= RegexGrammar.maximumRepeat, (high ?? low) <= RegexGrammar.maximumRepeat, low <= (high ?? low) else {
          throw RegexGrammar.invalid("a repeat count is at most \(RegexGrammar.maximumRepeat).")
        }
        return (low, high)
      }
    }

    private mutating func atom() throws -> Node {
      guard let next = peek() else { throw RegexGrammar.invalid("the pattern ends early.") }
      position += 1
      switch next {
      case "(":
        if peek() == "?" {
          guard position + 1 < scalars.count, scalars[position + 1] == ":" else {
            throw RegexGrammar.invalid("lookaround and named groups are not supported; use ( ) or (?: ).")
          }
          position += 2
        }
        let inner = try alternation()
        guard peek() == ")" else { throw RegexGrammar.invalid("an unclosed group.") }
        position += 1
        return inner
      case ".": return .chars(.allExcept(CharSet([10...10])))
      case "[": return .chars(try characterClass())
      case "\\": return .chars(try escape(inClass: false))
      case "*", "+", "?", "{": throw RegexGrammar.invalid("a quantifier with nothing to repeat.")
      case "^", "$": throw RegexGrammar.invalid("anchors are allowed only at the start and end.")
      default: return .chars(CharSet([next.value...next.value]))
      }
    }

    private mutating func characterClass() throws -> CharSet {
      var negated = false
      if peek() == "^" { negated = true; position += 1 }
      var ranges: [ClosedRange<UInt32>] = []
      var first = true
      while let next = peek(), next != "]" || first {
        first = false
        position += 1
        var low: UInt32
        if next == "\\" {
          let set = try escape(inClass: true)
          if set.ranges.count != 1 || set.ranges[0].lowerBound != set.ranges[0].upperBound { ranges += set.ranges; continue }
          low = set.ranges[0].lowerBound
        } else { low = next.value }
        if peek() == "-", position + 1 < scalars.count, scalars[position + 1] != "]" {
          position += 1
          guard let end = peek() else { break }
          position += 1
          var high = end.value
          if end == "\\" {
            let set = try escape(inClass: true)
            guard set.ranges.count == 1, set.ranges[0].lowerBound == set.ranges[0].upperBound else {
              throw RegexGrammar.invalid("a class range must end in one character.")
            }
            high = set.ranges[0].lowerBound
          }
          guard low <= high else { throw RegexGrammar.invalid("a class range runs backwards.") }
          ranges.append(low...high)
        } else { ranges.append(low...low) }
      }
      guard peek() == "]" else { throw RegexGrammar.invalid("an unclosed character class.") }
      position += 1
      let set = CharSet(ranges)
      if negated {
        guard set.ranges.allSatisfy({ $0.upperBound <= 0x7F }) else {
          throw RegexGrammar.invalid("a negated class may list ASCII characters only.")
        }
        return .allExcept(set)
      }
      return set
    }

    private mutating func escape(inClass: Bool) throws -> CharSet {
      guard let next = peek() else { throw RegexGrammar.invalid("the pattern ends with a backslash.") }
      position += 1
      switch next {
      case "d": return .digits
      case "w": return .word
      case "s": return .space
      case "D": return .allExcept(.digits)
      case "W": return .allExcept(.word)
      case "S": return .allExcept(.space)
      case "n": return CharSet([10...10])
      case "t": return CharSet([9...9])
      case "r": return CharSet([13...13])
      default:
        guard next.value < 0x80, !CharacterSet.alphanumerics.contains(next) else {
          throw RegexGrammar.invalid("the escape \\\(next) is not supported (backreferences, \\b and the like).")
        }
        return CharSet([next.value...next.value])
      }
    }
  }

  // MARK: Byte-level automata

  struct NFA {
    /// Per position: byte-range edges and empty edges.
    var edges: [[(ClosedRange<UInt8>, Int)]] = []
    var empty: [[Int]] = []
    var accept = 0

    mutating func newPosition() throws -> Int {
      guard edges.count < RegexGrammar.maximumPositions else {
        throw RegexGrammar.invalid("the pattern expands to more than \(RegexGrammar.maximumPositions) automaton positions.")
      }
      edges.append([]); empty.append([])
      return edges.count - 1
    }

    mutating func build(_ node: Node) throws -> (start: Int, end: Int) {
      switch node {
      case .empty:
        let start = try newPosition(), end = try newPosition()
        empty[start].append(end)
        return (start, end)
      case .chars(let set):
        let start = try newPosition(), end = try newPosition()
        for sequence in RegexGrammar.utf8Sequences(set) {
          var current = start
          for (index, range) in sequence.enumerated() {
            let target = index == sequence.count - 1 ? end : try newPosition()
            edges[current].append((range, target))
            current = target
          }
        }
        return (start, end)
      case .sequence(let items):
        var first: (start: Int, end: Int)?
        var previous: Int?
        for item in items {
          let part = try build(item)
          if let previous { empty[previous].append(part.start) } else { first = part }
          previous = part.end
        }
        return (first!.start, previous!)
      case .alternation(let items):
        let start = try newPosition(), end = try newPosition()
        for item in items {
          let part = try build(item)
          empty[start].append(part.start); empty[part.end].append(end)
        }
        return (start, end)
      case .repetition(let inner, let minimum, let maximum):
        let start = try newPosition()
        var current = start
        for _ in 0..<minimum {
          let part = try build(inner)
          empty[current].append(part.start); current = part.end
        }
        if let maximum {
          let end = try newPosition()
          empty[current].append(end)
          for _ in minimum..<maximum {
            let part = try build(inner)
            empty[current].append(part.start); current = part.end
            empty[current].append(end)
          }
          return (start, end)
        }
        let loop = try build(inner)
        let end = try newPosition()
        empty[current].append(loop.start); empty[current].append(end)
        empty[loop.end].append(loop.start); empty[loop.end].append(end)
        return (start, end)
      }
    }

    func closure(_ positions: [Int], budget: inout Budget) throws -> [Int] {
      var seen = Set(positions), stack = positions
      while let position = stack.popLast() {
        try budget.charge(1 + empty[position].count)
        for next in empty[position] where seen.insert(next).inserted { stack.append(next) }
      }
      try budget.charge(seen.count)
      return seen.sorted()
    }

    func determinize(start: Int, budget: inout Budget) throws -> (transitions: [Int32], accepting: [Bool]) {
      var states: [[Int]] = [try closure([start], budget: &budget)]
      var index: [[Int]: Int32] = [states[0]: 0]
      var transitions: [Int32] = []
      var accepting: [Bool] = []
      var current = 0
      while current < states.count {
        let set = states[current]
        accepting.append(set.contains(accept))
        var targets = [[Int]](repeating: [], count: 256)
        for position in set {
          for (range, target) in edges[position] {
            try budget.charge(range.count)
            for byte in range { targets[Int(byte)].append(target) }
          }
        }
        var row = [Int32](repeating: -1, count: 256)
        // Bytes with the same targets (a class's bytes, usually) share one closure.
        var seenTargets: [[Int]: Int32] = [:]
        for byte in 0..<256 where !targets[byte].isEmpty {
          try budget.charge(targets[byte].count)
          if let known = seenTargets[targets[byte]] { row[byte] = known; continue }
          let next = try closure(targets[byte], budget: &budget)
          try budget.charge(next.count)
          let state: Int32
          if let known = index[next] { state = known } else {
            guard states.count < RegexGrammar.maximumStates else {
              throw RegexGrammar.invalid("the pattern needs more than \(RegexGrammar.maximumStates) automaton states.")
            }
            state = Int32(states.count)
            index[next] = state
            states.append(next)
          }
          seenTargets[targets[byte]] = state
          row[byte] = state
        }
        transitions += row
        current += 1
      }
      return (transitions, accepting)
    }
  }

  /// UTF-8 byte-range sequences covering a set of scalars (the standard range split: by encoded
  /// length, then so that each sequence's leading bytes are fixed while its trailing bytes span).
  static func utf8Sequences(_ set: CharSet) -> [[ClosedRange<UInt8>]] {
    var result: [[ClosedRange<UInt8>]] = []
    var stack = set.ranges.reversed().map { ($0.lowerBound, $0.upperBound) }
    split: while let (low, high) = stack.popLast() {
      if low > high { continue }
      if low <= 0xDFFF, high >= 0xD800 {
        if high > 0xDFFF { stack.append((0xE000, high)) }
        if low < 0xD800 { stack.append((low, 0xD7FF)) }
        continue
      }
      for boundary: UInt32 in [0x7F, 0x7FF, 0xFFFF] where low <= boundary && boundary < high {
        stack.append((boundary + 1, high)); stack.append((low, boundary))
        continue split
      }
      if high <= 0x7F { result.append([UInt8(low)...UInt8(high)]); continue }
      for shift: UInt32 in [6, 12, 18] {
        let mask: UInt32 = (1 << shift) - 1
        if low & ~mask != high & ~mask {
          if low & mask != 0 {
            stack.append(((low | mask) + 1, high)); stack.append((low, low | mask))
            continue split
          }
          if high & mask != mask {
            stack.append((high & ~mask, high)); stack.append((low, (high & ~mask) - 1))
            continue split
          }
        }
      }
      let lowBytes = Array(String(Character(Unicode.Scalar(low)!)).utf8)
      let highBytes = Array(String(Character(Unicode.Scalar(high)!)).utf8)
      result.append(zip(lowBytes, highBytes).map { $0...$1 })
    }
    return result
  }
}
