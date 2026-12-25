// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the Computer Use takeover shield, per-agent CUA
// model precedence, AX-first input-rung planning, cached per-bundle
// grounding profiles, and the source-only macOS deployment-floor auditor
// in `packages/shared/src/wave-a/cua-shield-and-macos-floor.ts` (row 3374),
// including the Swift-source tokenizer, manifest-floor parser,
// `@available` declaration discovery and `#available` scope scanner.
// No networking or I/O. Lease and prepared-action identity is preserved
// with classes, mirroring the TypeScript object-identity checks.

import Foundation

private let maxSafeInteger3374 = 9_007_199_254_740_991

private func isSafeInteger3374(_ value: Int) -> Bool {
  value >= 0 && value <= maxSafeInteger3374
}

private func regexMatches3374(_ pattern: String, _ string: String,
                              options: NSRegularExpression.Options = []) -> Bool {
  guard let regex = try? NSRegularExpression(pattern: pattern, options: options) else { return false }
  return regex.firstMatch(in: string, range: NSRange(string.startIndex..., in: string)) != nil
}

private func regexCapture3374(_ pattern: String, _ string: String,
                              options: NSRegularExpression.Options = []) -> String? {
  guard let regex = try? NSRegularExpression(pattern: pattern, options: options),
        let match = regex.firstMatch(in: string, range: NSRange(string.startIndex..., in: string)),
        match.numberOfRanges > 1, match.range(at: 1).location != NSNotFound else { return nil }
  return (string as NSString).substring(with: match.range(at: 1))
}

private func captureNumber3374(_ pattern: String, _ string: String) -> Int? {
  guard let capture = regexCapture3374(pattern, string) else { return nil }
  return Int(capture)
}

// MARK: - CUA model selection and input rungs

func selectComputerUseModel3374(agent: String?, global: String?, chat: String,
                                available: Set<String>) throws -> String {
  let model = agent ?? global ?? chat
  if model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !available.contains(model) {
    throw CoreFailure(code: "invalid_input", message: "Selected Computer Use model is unavailable.")
  }
  return model
}

struct InputCapability3374: Equatable, Sendable {
  let accessibility: Bool
  let keyboard: Bool
  let pointerHitsTarget: Bool
}

enum GroundingRung3374: String, Equatable, Sendable {
  case accessibility
  case keyboardShortcut = "keyboard_shortcut"
  case syntheticPointer = "synthetic_pointer"
}

func planInputRung3374(_ capability: InputCapability3374) throws -> GroundingRung3374 {
  if capability.accessibility { return .accessibility }
  if capability.keyboard { return .keyboardShortcut }
  if capability.pointerHitsTarget { return .syntheticPointer }
  throw CoreFailure(code: "invalid_input", message: "No verified input path to the target.")
}

// MARK: - Cached per-bundle grounding profiles

struct BundleGroundingProfile3374: Equatable, Sendable {
  let bundleId: String
  let bundleVersion: String
  let rung: GroundingRung3374
  let verifiedAt: Int
}

private func groundingIdentity3374(_ value: String, _ label: String) throws -> String {
  if value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
    throw CoreFailure(code: "invalid_input", message: "A \(label) is required.")
  }
  return value
}

final class BundleGroundingProfileCache3374 {
  private let ttlMs: Int
  private let capacity: Int
  private var entries: [(key: String, profile: BundleGroundingProfile3374)] = []
  private var last = 0

  init(ttlMs: Int, capacity: Int = 64) throws {
    guard isSafeInteger3374(ttlMs), ttlMs > 0 else {
      throw CoreFailure(code: "invalid_input", message: "A positive grounding-profile TTL is required.")
    }
    guard isSafeInteger3374(capacity), capacity > 0 else {
      throw CoreFailure(code: "invalid_input", message: "A positive grounding-profile capacity is required.")
    }
    self.ttlMs = ttlMs
    self.capacity = capacity
  }

  var size: Int { entries.count }

  private func checkNow3374(_ now: Int) throws {
    guard isSafeInteger3374(now), now >= last else {
      throw CoreFailure(code: "invalid_input", message: "Invalid monotonic timestamp.")
    }
    last = now
  }

  private static func key3374(_ bundleId: String, _ bundleVersion: String) -> String {
    bundleId + "\0" + bundleVersion
  }

  func record(bundleId: String, bundleVersion: String, capability: InputCapability3374,
              now: Int) throws -> BundleGroundingProfile3374 {
    let id = try groundingIdentity3374(bundleId, "bundle identifier")
    let version = try groundingIdentity3374(bundleVersion, "bundle version")
    try checkNow3374(now)
    let profile = BundleGroundingProfile3374(
      bundleId: id, bundleVersion: version, rung: try planInputRung3374(capability), verifiedAt: now)
    let key = Self.key3374(id, version)
    entries.removeAll { $0.key == key }
    entries.append((key, profile))
    while entries.count > capacity { entries.removeFirst() }
    return profile
  }

  func lookup(bundleId: String, bundleVersion: String, now: Int) throws -> BundleGroundingProfile3374? {
    let key = Self.key3374(try groundingIdentity3374(bundleId, "bundle identifier"),
                           try groundingIdentity3374(bundleVersion, "bundle version"))
    try checkNow3374(now)
    guard let index = entries.firstIndex(where: { $0.key == key }) else { return nil }
    if now - entries[index].profile.verifiedAt >= ttlMs {
      entries.remove(at: index)
      return nil
    }
    return entries[index].profile
  }

  func invalidate(_ bundleId: String) throws {
    let id = try groundingIdentity3374(bundleId, "bundle identifier")
    entries.removeAll { $0.profile.bundleId == id }
  }

  func clear() { entries.removeAll() }
}

// MARK: - Computer Use takeover shield

struct WindowTarget3374: Equatable, Sendable {
  let agent: String
  let windowId: String
  let settled: Bool
  let captureExcluded: Bool
  let frontmostFallback: Bool
  let confirmed: Bool
  let lockApp: Bool
}

struct Action3374: Equatable, Sendable {
  let accessibility: Bool
  let keyboard: Bool
  let pointerHitsTarget: Bool
  let key: String?
  let modifiers: [String]?
  let menu: String?
  let needsApproval: Bool
}

final class PreparedAction3374 {
  let rung: GroundingRung3374
  let windowId: String
  let approvalRequired: Bool
  let input: Action3374
  init(rung: GroundingRung3374, windowId: String, approvalRequired: Bool, input: Action3374) {
    self.rung = rung
    self.windowId = windowId
    self.approvalRequired = approvalRequired
    self.input = input
  }
}

final class ComputerUseLease3374 {
  let agent: String
  let windowId: String
  let locked: Bool
  let captureExcluded: Bool
  init(agent: String, windowId: String, locked: Bool, captureExcluded: Bool) {
    self.agent = agent
    self.windowId = windowId
    self.locked = locked
    self.captureExcluded = captureExcluded
  }
}

private func consequential3374(_ action: Action3374) -> Bool {
  let chord = (action.key ?? "")
    .replacingOccurrences(of: "⌘", with: "cmd+")
    .replacingOccurrences(of: "⌥", with: "opt+")
    .replacingOccurrences(of: "⇧", with: "shift+")
    .replacingOccurrences(of: "⌃", with: "ctrl+")
    .lowercased()
  let parts: [String]
  if chord.isEmpty {
    parts = [""]
  } else {
    parts = chord.split(separator: "+", omittingEmptySubsequences: false)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
  }
  let key = parts.last ?? ""
  let modifiers = Set(parts.dropLast()
    .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
    + (action.modifiers ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() })
  let command = ["command", "cmd", "meta", "super", "⌘"].contains { modifiers.contains($0) }
  let option = ["option", "opt", "alt", "⌥"].contains { modifiers.contains($0) }
  let menuHit = regexMatches3374(#"^(?:force\s+quit|quit|restart)\b"#,
                                 (action.menu ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
                                 options: [.caseInsensitive])
  return action.needsApproval != false
    || (command && (["enter", "return", "delete", "backspace", "q"].contains(key)
                    || (option && ["escape", "esc"].contains(key))))
    || menuHit
}

private func timestamp3374(_ value: Int) throws -> Int {
  guard isSafeInteger3374(value) else {
    throw CoreFailure(code: "invalid_input", message: "Invalid monotonic timestamp.")
  }
  return value
}

final class ComputerUseController3374 {
  private let timeout: Int
  private var deadline = 0
  private var last = 0
  private var lease: ComputerUseLease3374?
  private var action: PreparedAction3374?
  private var phase: String?

  init(timeoutMs: Int) throws {
    let value = try timestamp3374(timeoutMs)
    guard value > 0 else {
      throw CoreFailure(code: "invalid_input", message: "A positive watchdog interval is required.")
    }
    self.timeout = value
  }

  func start(_ target: WindowTarget3374, now: Int) throws -> ComputerUseLease3374 {
    guard lease == nil,
          !target.agent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          !target.windowId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          target.settled, target.captureExcluded,
          !(target.frontmostFallback && !target.confirmed) else {
      throw CoreFailure(code: "invalid_input", message: "Target shield cannot be acquired.")
    }
    let base = try timestamp3374(now)
    guard base <= maxSafeInteger3374 - timeout else {
      throw CoreFailure(code: "invalid_input", message: "Invalid monotonic timestamp.")
    }
    deadline = try timestamp3374(base + timeout)
    last = now
    let newLease = ComputerUseLease3374(agent: target.agent, windowId: target.windowId,
                                        locked: target.lockApp, captureExcluded: true)
    lease = newLease
    return newLease
  }

  var state: (lease: ComputerUseLease3374?, action: PreparedAction3374?, phase: String?) {
    (lease, action, phase)
  }

  func watchdog(_ now: Int) -> Bool {
    guard lease != nil else { return false }
    if !isSafeInteger3374(now) || now < last || now >= deadline {
      stop()
      return true
    }
    last = now
    return false
  }

  private func check3374(_ lease: ComputerUseLease3374?, _ now: Int) throws {
    guard self.lease === lease, lease != nil, !watchdog(now) else {
      throw CoreFailure(code: "invalid_input", message: "Stale Computer Use lease.")
    }
  }

  func heartbeat(_ lease: ComputerUseLease3374?, now: Int) throws {
    try check3374(lease, now)
    guard now <= maxSafeInteger3374 - timeout else {
      throw CoreFailure(code: "invalid_input", message: "Invalid monotonic timestamp.")
    }
    deadline = try timestamp3374(now + timeout)
  }

  func prepare(_ lease: ComputerUseLease3374?, _ action: Action3374, now: Int) throws -> PreparedAction3374 {
    try check3374(lease, now)
    guard self.action == nil else {
      throw CoreFailure(code: "invalid_input", message: "Finish the previous action first.")
    }
    let rung = try planInputRung3374(InputCapability3374(
      accessibility: action.accessibility, keyboard: action.keyboard,
      pointerHitsTarget: action.pointerHitsTarget))
    let approvalRequired = consequential3374(action)
    let frozen = Action3374(accessibility: action.accessibility, keyboard: action.keyboard,
                            pointerHitsTarget: action.pointerHitsTarget, key: action.key,
                            modifiers: action.modifiers ?? [], menu: action.menu,
                            needsApproval: action.needsApproval)
    let prepared = PreparedAction3374(rung: rung, windowId: lease!.windowId,
                                       approvalRequired: approvalRequired, input: frozen)
    self.action = prepared
    phase = approvalRequired ? "approval" : "ready"
    return prepared
  }

  func approve(_ lease: ComputerUseLease3374?, _ action: PreparedAction3374?, now: Int) throws {
    try check3374(lease, now)
    guard self.action === action, phase == "approval" else {
      throw CoreFailure(code: "invalid_input", message: "Stale approval.")
    }
    phase = "ready"
  }

  func dispatch(_ lease: ComputerUseLease3374?, _ action: PreparedAction3374?, now: Int) throws -> PreparedAction3374 {
    try check3374(lease, now)
    guard self.action === action, phase == "ready" else {
      throw CoreFailure(code: "invalid_input", message: "Input has no current approval.")
    }
    phase = "working"
    return self.action!
  }

  func verified(_ lease: ComputerUseLease3374?, _ action: PreparedAction3374?, _ success: Bool, now: Int) throws {
    try check3374(lease, now)
    guard self.action === action, phase == "working" else {
      throw CoreFailure(code: "invalid_input", message: "Stale action result.")
    }
    if !success { stop(); return }
    self.action = nil
    phase = nil
  }

  func targetLost(_ lease: ComputerUseLease3374?) {
    if lease === self.lease { stop() }
  }

  func stop() {
    action = nil
    phase = nil
    lease = nil
  }
}

// MARK: - Swift-source tokenizer

struct FloorToken3374: Equatable, Sendable {
  let value: String
  let line: Int
}

private enum FloorMode3374 {
  case code(interpolationDepth: Int, line: Int)
  case text(kind: String, close: String, escape: String, multiline: Bool, line: Int)
}

func tokenizeSwiftFloor3374(_ source: String) -> (tokens: [FloorToken3374], review: Set<Int>) {
  let chars = Array(source)
  var tokens: [FloorToken3374] = []
  var review = Set<Int>()
  var stack: [FloorMode3374] = [.code(interpolationDepth: 0, line: 1)]
  var line = 1
  var offset = 0

  func advance(_ end: Int) {
    var index = offset
    while index < end {
      if chars[index] == "\n" { line += 1 }
      index += 1
    }
    offset = end
  }

  func startsWith(_ needle: String, at position: Int) -> Bool {
    let needleChars = Array(needle)
    guard position + needleChars.count <= chars.count else { return false }
    for (j, char) in needleChars.enumerated() where chars[position + j] != char { return false }
    return true
  }

  func matchToken(at position: Int) -> (value: String, end: Int) {
    let char = chars[position]
    if char.isWhitespace {
      var end = position
      while end < chars.count, chars[end].isWhitespace { end += 1 }
      return (String(chars[position..<end]), end)
    }
    if startsWith("//", at: position) {
      var end = position
      while end < chars.count, chars[end] != "\n" { end += 1 }
      return (String(chars[position..<end]), end)
    }
    if startsWith("/*", at: position) { return ("/*", position + 2) }
    if startsWith("\"\"\"", at: position) { return ("\"\"\"", position + 3) }
    if char == "#" {
      var end = position
      while end < chars.count, chars[end] == "#" { end += 1 }
      if end < chars.count, chars[end] == "/" { return (String(chars[position...end]), end + 1) }
      if startsWith("\"\"\"", at: end) { return (String(chars[position..<end + 3]), end + 3) }
      if end < chars.count, chars[end] == "\"" { return (String(chars[position...end]), end + 1) }
      return ("#", position + 1)
    }
    if char.isLetter || char == "_" {
      var end = position
      while end < chars.count, chars[end].isLetter || chars[end].isNumber || chars[end] == "_" { end += 1 }
      return (String(chars[position..<end]), end)
    }
    if char.isNumber {
      var end = position
      while end < chars.count, chars[end].isNumber { end += 1 }
      while end + 1 < chars.count, chars[end] == ".", chars[end + 1].isNumber {
        end += 1
        while end < chars.count, chars[end].isNumber { end += 1 }
      }
      return (String(chars[position..<end]), end)
    }
    return (String(char), position + 1)
  }

  func findCommentEdge(from start: Int) -> (value: String, end: Int)? {
    var index = start
    while index + 1 < chars.count {
      let pair = String(chars[index...index + 1])
      if pair == "/*" || pair == "*/" { return (pair, index + 2) }
      index += 1
    }
    return nil
  }

  func matchNumericLiteral(at position: Int) -> Int? {
    guard position < chars.count, chars[position] == "\"" else { return nil }
    var end = position + 1
    guard end < chars.count, chars[end].isNumber else { return nil }
    while end < chars.count, chars[end].isNumber { end += 1 }
    while end + 1 < chars.count, chars[end] == ".", chars[end + 1].isNumber {
      end += 1
      while end < chars.count, chars[end].isNumber { end += 1 }
    }
    guard end < chars.count, chars[end] == "\"" else { return nil }
    return end + 1
  }

  while offset < chars.count {
    guard let mode = stack.last else { break }
    switch mode {
    case .text(let kind, let close, let escape, let multiline, let modeLine):
      if startsWith(close, at: offset) {
        advance(offset + close.count)
        stack.removeLast()
        continue
      }
      if !multiline, chars[offset] == "\r" || chars[offset] == "\n" {
        review.insert(modeLine)
        stack.removeLast()
        continue
      }
      if startsWith(escape, at: offset) {
        let escaped = offset + escape.count
        if kind == "string", escaped < chars.count, chars[escaped] == "(" {
          tokens.append(FloorToken3374(value: "(", line: line))
          stack.append(.code(interpolationDepth: 1, line: line))
        }
        advance(min(escaped + 1, chars.count))
      } else {
        if chars[offset] == "\n" { line += 1 }
        offset += 1
      }
      continue
    case .code:
      let matched = matchToken(at: offset)
      var end = matched.end
      let value = matched.value
      if value == "/*" {
        var depth = 1
        var searchFrom = end
        while depth > 0 {
          guard let edge = findCommentEdge(from: searchFrom) else {
            review.insert(line)
            end = chars.count
            break
          }
          depth += edge.value == "/*" ? 1 : -1
          end = edge.end
          searchFrom = edge.end
        }
      } else if value == "\"" || value == "\"\"\"" {
        if value == "\"", let numericEnd = matchNumericLiteral(at: offset) {
          tokens.append(FloorToken3374(value: String(chars[offset..<numericEnd]), line: line))
          end = numericEnd
        } else {
          tokens.append(FloorToken3374(value: "<string>", line: line))
          stack.append(.text(kind: "string", close: value, escape: "\\", multiline: value != "\"", line: line))
        }
      } else if value.count >= 2, value.first == "#", value.last == "\"" || value.last == "/" {
        var hashes = 0
        while hashes < value.count, value[value.index(value.startIndex, offsetBy: hashes)] == "#" { hashes += 1 }
        let delimiter = String(value.dropFirst(hashes))
        if value == "\"", let numericEnd = matchNumericLiteral(at: offset) {
          tokens.append(FloorToken3374(value: String(chars[offset..<numericEnd]), line: line))
          end = numericEnd
        } else {
          let isRegex = delimiter == "/"
          tokens.append(FloorToken3374(value: isRegex ? "<regex>" : "<string>", line: line))
          stack.append(.text(kind: isRegex ? "regex" : "string", close: delimiter + String(repeating: "#", count: hashes),
                             escape: isRegex ? "\\" : "\\" + String(repeating: "#", count: hashes),
                             multiline: delimiter != "\"", line: line))
        }
      } else if !value.hasPrefix("//"), !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        tokens.append(FloorToken3374(value: value, line: line))
        if case .code(let depth, let depthLine) = stack.last, depth > 0 {
          if value == "(" {
            stack[stack.count - 1] = .code(interpolationDepth: depth + 1, line: depthLine)
          } else if value == ")" {
            if depth - 1 == 0 { stack.removeLast() }
            else { stack[stack.count - 1] = .code(interpolationDepth: depth - 1, line: depthLine) }
          }
        }
      }
      advance(end)
    }
  }
  for mode in stack.dropFirst() {
    switch mode {
    case .code(_, let modeLine): review.insert(modeLine)
    case .text(_, _, _, _, let modeLine): review.insert(modeLine)
    }
  }
  return (tokens, review)
}

// MARK: - Manifest floor and @available declarations

struct ManifestFloor3374: Equatable, Sendable {
  let normalized: String
  let clause: String
}

func manifestFloor3374(_ tokens: [FloorToken3374]) -> ManifestFloor3374? {
  let constructors = tokens.indices.filter { tokens[$0].value == "Package" && tokens.indices.contains($0 + 1)
                                            && tokens[$0 + 1].value == "(" }
  guard constructors.count == 1 else { return nil }
  var depth = 1
  var declarations: [Int] = []
  var k = constructors[0] + 2
  while k < tokens.count, depth > 0 {
    let value = tokens[k].value
    if depth == 1, value == "platforms", k + 1 < tokens.count, tokens[k + 1].value == ":" {
      declarations.append(k)
    }
    if ["(", "[", "{"].contains(value) { depth += 1 }
    if [")", "]", "}"].contains(value) { depth -= 1 }
    k += 1
  }
  guard depth == 0, declarations.count == 1 else { return nil }
  var i = declarations[0] + 2
  guard i < tokens.count, tokens[i].value == "[" else { return nil }
  i += 1
  var floors: [ManifestFloor3374] = []
  while i < tokens.count, tokens[i].value != "]" {
    guard i < tokens.count, tokens[i].value == "." else { return nil }
    i += 1
    guard i < tokens.count else { return nil }
    let platform = tokens[i].value
    i += 1
    guard i < tokens.count, tokens[i].value == "(" else { return nil }
    i += 1
    let namedFloor = i < tokens.count && tokens[i].value == "."
    if namedFloor { i += 1 }
    guard i < tokens.count else { return nil }
    let value = tokens[i].value
    i += 1
    guard i < tokens.count, tokens[i].value == ")" else { return nil }
    i += 1
    if platform == "macOS" {
      let pattern = namedFloor ? #"^v(\d+(?:_\d+)*)$"# : #"^"(\d+(?:\.\d+)*)"$"#
      guard let capture = regexCapture3374(pattern, value) else { return nil }
      floors.append(ManifestFloor3374(
        normalized: capture.replacingOccurrences(of: "_", with: "."),
        clause: ".macOS(\(namedFloor ? "." : "")\(value))"))
    }
    if i < tokens.count, tokens[i].value != "]" {
      guard tokens[i].value == "," else { return nil }
      i += 1
    }
  }
  guard i < tokens.count, tokens[i].value == "]", floors.count == 1 else { return nil }
  return floors[0]
}

func declared27Symbols3374(_ tokens: [FloorToken3374]) -> [Int: String] {
  var declared: [Int: String] = [:]
  for i in tokens.indices where tokens[i].value == "@" {
    guard i + 1 < tokens.count, tokens[i + 1].value == "available" else { continue }
    let annotation = tokens[i + 2..<min(i + 8, tokens.count)].map(\.value).joined(separator: " ")
    guard regexMatches3374(#"^\( macOS 27(?:\.\d+)* , \* \)$"#, annotation) else { continue }
    var j = i + 8
    while j < tokens.count, ["public", "private", "internal", "static", "final", "open"].contains(tokens[j].value) {
      j += 1
    }
    guard j < tokens.count,
          ["func", "struct", "class", "enum", "protocol", "var", "let"].contains(tokens[j].value) else { continue }
    guard j + 1 < tokens.count, regexMatches3374(#"^[A-Za-z_][A-Za-z0-9_]*$"#, tokens[j + 1].value) else { continue }
    declared[j + 1] = tokens[j + 1].value
  }
  return declared
}

// MARK: - Reference scanning

struct FloorSource3374: Equatable, Sendable {
  let path: String
  let text: String
}

struct FloorFinding3374: Equatable, Sendable {
  let path: String
  let line: Int
  let symbol: String
}

private let annotatedDeclPattern3374 =
  #"(?:^| )@ available \( macOS (\d+)(?:\.\d+)* , \* \) (?:(?:private|public|internal|static|final|open) )*(?:func|class|struct|enum|extension|protocol|actor|var|let|init|subscript) [^@{};=]+$"#

func scanReferences3374(_ source: FloorSource3374, _ tokens: [FloorToken3374],
                        _ symbols: [String], _ review: Set<Int>,
                        _ declarations: [Int: String], _ introducedIn: Int)
  -> (guarded: [FloorFinding3374], unguarded: [FloorFinding3374]) {
  var review = review
  let patterns = symbols.map { symbol -> (symbol: String, parts: [String]) in
    var parts: [String] = []
    for piece in symbol.split(separator: ".", omittingEmptySubsequences: false) {
      parts.append(String(piece))
      parts.append(".")
    }
    parts.removeLast()
    return (symbol, parts)
  }
  var unguarded: [FloorFinding3374] = []
  var guarded: [FloorFinding3374] = []
  var scopes: [(available: Bool, guardElse: Bool)] = [(false, false)]
  var conditionals: [(available: [Bool], canImport: String?)] = []
  var start = 0

  func prefix3374(_ index: Int) -> String {
    tokens[max(start, index - 80)..<index].map(\.value).joined(separator: " ")
  }

  for i in tokens.indices {
    let scope = scopes.last!
    if tokens[i].value == "#", i + 1 < tokens.count,
       ["if", "else", "elseif", "endif"].contains(tokens[i + 1].value) {
      let directive = tokens[i + 1].value
      if directive == "if" {
        var canImport: String?
        if i + 5 < tokens.count, tokens[i + 2].value == "canImport", tokens[i + 3].value == "(",
           regexMatches3374(#"^[A-Za-z_][A-Za-z0-9_]*$"#, tokens[i + 4].value), tokens[i + 5].value == ")" {
          canImport = tokens[i + 4].value
        }
        conditionals.append((scopes.map(\.available), canImport))
      } else {
        var saved: (available: [Bool], canImport: String?)?
        if directive == "endif" { saved = conditionals.popLast() }
        else { saved = conditionals.last }
        if directive != "endif", var lastConditional = conditionals.last {
          lastConditional.canImport = nil
          conditionals[conditionals.count - 1] = lastConditional
        }
        if saved?.available.count != scopes.count { review.insert(tokens[i].line) }
        for j in scopes.indices { scopes[j].available = saved?.available[j] ?? false }
      }
      start = i + 2
    } else if tokens[i].value == "{" {
      let prefix = prefix3374(i)
      let check = captureNumber3374(#"(?:^| )if # available \( macOS (\d+)(?:\.\d+)* , \* \)$"#, prefix)
      let guardVersion = captureNumber3374(#"(?:^| )guard # available \( macOS (\d+)(?:\.\d+)* , \* \) else$"#, prefix)
      let annotated = captureNumber3374(annotatedDeclPattern3374, prefix)
      scopes.append((scope.available || (check ?? annotated ?? 0) >= introducedIn,
                     (guardVersion ?? 0) >= introducedIn))
      start = i + 1
    } else if tokens[i].value == "}" {
      if scopes.count == 1 {
        review.insert(tokens[i].line)
      } else if scopes.popLast()!.guardElse {
        scopes[scopes.count - 1].available = true
      }
      start = i + 1
    } else if tokens[i].value == ";" {
      start = i + 1
    } else if declarations[i] == nil {
      var isCanImportProbe = false
      if i >= 4, tokens[i - 4].value == "#", ["if", "elseif"].contains(tokens[i - 3].value),
         tokens[i - 2].value == "canImport", tokens[i - 1].value == "(",
         i + 1 < tokens.count, tokens[i + 1].value == ")" {
        isCanImportProbe = true
      }
      if isCanImportProbe { continue }
      for pattern in patterns {
        guard pattern.parts.indices.allSatisfy({ j in
          i + j < tokens.count && tokens[i + j].value == pattern.parts[j]
        }) else { continue }
        let isGuardedImport = pattern.parts.count == 1
          && i >= 1 && tokens[i - 1].value == "import"
          && conditionals.contains { $0.canImport == pattern.symbol }
        let headerPrefix = (!scope.available && !isGuardedImport) ? prefix3374(i) : ""
        let headerAnnotated = headerPrefix.isEmpty ? nil : captureNumber3374(annotatedDeclPattern3374, headerPrefix)
        let isGuardedHeader = (headerAnnotated ?? 0) >= introducedIn
        let finding = FloorFinding3374(path: source.path, line: tokens[i].line, symbol: pattern.symbol)
        if scope.available || isGuardedImport || isGuardedHeader { guarded.append(finding) }
        else { unguarded.append(finding) }
      }
    }
  }
  if scopes.count != 1 || !conditionals.isEmpty {
    review.insert(tokens.last?.line ?? 1)
  }
  return (guarded, unguarded)
}

// MARK: - macOS floor audit

struct FloorTarget3374: Equatable, Sendable {
  let target: Int
  let belowFloor: Bool
  let status: String
}

struct MacOSFloorReport3374: Equatable, Sendable {
  let floor: String?
  let floorClause: String?
  let targets: [FloorTarget3374]
  let unguarded: [FloorFinding3374]
  let guarded: [FloorFinding3374]
  let review: [FloorFinding3374]
}

func auditMacOSFloor3374(_ manifest: FloorSource3374, _ sources: [FloorSource3374],
                         _ symbols: [String] = ["variant.displayName"], _ introducedIn: Int = 27)
  throws -> MacOSFloorReport3374 {
  var catalog = Set(symbols)
  for symbol in catalog {
    guard regexMatches3374(#"^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$"#, symbol) else {
      throw CoreFailure(code: "invalid_input", message: "Invalid Swift API symbol.")
    }
  }
  let inputs = ([manifest] + sources).sorted { $0.path < $1.path }
  guard Set(inputs.map(\.path)).count == inputs.count else {
    throw CoreFailure(code: "invalid_input", message: "Duplicate Swift source path.")
  }
  var unguarded: [FloorFinding3374] = []
  var guarded: [FloorFinding3374] = []
  var review: [FloorFinding3374] = []
  var platform: ManifestFloor3374?
  var parsedSources: [(source: FloorSource3374, tokens: [FloorToken3374], review: Set<Int>, declarations: [Int: String])] = []
  for source in inputs {
    let parsed = tokenizeSwiftFloor3374(source.text)
    let declarations = introducedIn == 27 ? declared27Symbols3374(parsed.tokens) : [:]
    for name in declarations.values { catalog.insert(name) }
    parsedSources.append((source, parsed.tokens, parsed.review, declarations))
  }
  let sortedCatalog = catalog.sorted()
  for parsedSource in parsedSources {
    if parsedSource.source.path == manifest.path { platform = manifestFloor3374(parsedSource.tokens) }
    let findings = scanReferences3374(parsedSource.source, parsedSource.tokens, sortedCatalog,
                                      parsedSource.review, parsedSource.declarations, introducedIn)
    unguarded.append(contentsOf: findings.unguarded)
    guarded.append(contentsOf: findings.guarded)
    for line in parsedSource.review.sorted() {
      review.append(FloorFinding3374(path: parsedSource.source.path, line: line, symbol: ""))
    }
  }
  let floor = platform?.normalized
  let parts = (floor ?? "").split(separator: ".", omittingEmptySubsequences: false).map { Int($0) ?? 0 }
  let major = parts.first ?? 0
  let minor = Array(parts.dropFirst())
  let targets: [FloorTarget3374] = [15, 26, 27].map { target in
    let belowFloor = major > target || (major == target && minor.contains { $0 > 0 })
    let status: String
    if belowFloor || (target < introducedIn && !unguarded.isEmpty) { status = "blocked" }
    else if floor == nil || !review.isEmpty { status = "review" }
    else { status = "clear-for-scanned-inputs" }
    return FloorTarget3374(target: target, belowFloor: belowFloor, status: status)
  }
  return MacOSFloorReport3374(floor: floor, floorClause: platform?.clause, targets: targets,
                              unguarded: unguarded, guarded: guarded, review: review)
}
