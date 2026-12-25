// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of row 3399's MSL preprocessor and lexer in
// `packages/shared/src/wave-a4/msl-preprocessor-and-lexer.ts`:
// branch overlap, type-alias resolution, storage-size accounting, constant
// expression evaluation, macro expansion, conditional preprocessing and
// top-level declaration scanning. No networking or I/O.

import Foundation

enum MslTokenKind3399: String, Equatable, Sendable {
  case id, num, str, punct
}

struct MslToken3399: Equatable, Sendable {
  var text: String
  var line: Int
  var kind: MslTokenKind3399
  var branch: [MslBranchCoord3399]
}

struct MslDiagnostic3399: Equatable, Sendable {
  var line: Int
  var precision: String
  var reason: String
  var kernel: String?
}

struct MslTemplateParam3399: Equatable, Sendable {
  var name: String
  var isType: Bool
  var defaultTokens: [MslToken3399]
}

struct MslHeaderAttr3399: Equatable, Sendable {
  var tokens: [MslToken3399]
  var line: Int
  var branch: [MslBranchCoord3399]
}

struct MslRawKernelDef3399: Equatable, Sendable {
  var name: String
  var line: Int
  var branch: [MslBranchCoord3399]
  var templateParams: [MslTemplateParam3399]?
  var headerAttrs: [MslHeaderAttr3399]
  var paramTokens: [MslToken3399]
  var bodyTokens: [MslToken3399]
}

struct MslKernelInstantiation3399: Equatable, Sendable {
  var hostName: String
  var target: String
  var args: [[MslToken3399]]
  var line: Int
  var branch: [MslBranchCoord3399]
}

struct MslPreprocessOptions3399 {
  var filePath: String? = nil
  var resolveInclude: ((String, String?) -> (path: String, content: String)?)? = nil
}

struct MslUnreferencedMacro3399: Equatable, Sendable {
  var name: String
  var line: Int
}

struct MslPreprocessResult3399: Equatable, Sendable {
  var tokens: [MslToken3399]
  var includedTokens: [MslToken3399]
  var diagnostics: [MslDiagnostic3399]
  var firstSpliceLine: Int?
  var hasNonDefineDirectives: Bool
  var unreferencedMacros: [MslUnreferencedMacro3399]
}

struct MslScanResult3399: Equatable, Sendable {
  var tokens: [MslToken3399]
  var includedTokens: [MslToken3399]
  var diagnostics: [MslDiagnostic3399]
  var firstSpliceLine: Int?
  var hasNonDefineDirectives: Bool
  var unreferencedMacros: [MslUnreferencedMacro3399]
  var globalInts: [String: Int]
  var globalAliases: [String: String]
  var knownTypes: Set<String>
  var templateMap: [String: [MslRawKernelDef3399]]
  var primaryDefs: [MslRawKernelDef3399]
  var instantiations: [MslKernelInstantiation3399]
}

func branchesOverlap3399(_ left: [MslBranchCoord3399], _ right: [MslBranchCoord3399]) -> Bool {
  for a in left {
    for b in right where a.forkId == b.forkId && a.arm != b.arm { return false }
  }
  return true
}

func resolveTypeAlias3399(_ raw: String, _ typeEnv: [String: String]) -> String {
  var cur = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  var hop = 0
  while hop < 6, let next = typeEnv[cur] {
    cur = next.trimmingCharacters(in: .whitespacesAndNewlines)
    hop += 1
  }
  return cur
}

private let scalarBytes3399: [String: Int] = {
  var table: [String: Int] = [:]
  for (size, names) in [(1, "bool,char,uchar,int8_t,uint8_t"),
                        (2, "short,ushort,int16_t,uint16_t,half,float16_t,bfloat,bfloat16_t,ggml_half"),
                        (4, "int,uint,int32_t,uint32_t,float,ggml_half2,atomic_int,atomic_uint"),
                        (8, "long,ulong,int64_t,uint64_t,size_t,ptrdiff_t,intptr_t,uintptr_t,complex64_t,atomic_ulong")] {
    for name in names.split(separator: ",") { table[String(name)] = size }
  }
  return table
}()

private func regexGroups3399(_ pattern: String, _ input: String) -> [String]? {
  guard let regex = try? NSRegularExpression(pattern: pattern),
        let match = regex.firstMatch(in: input, range: NSRange(input.startIndex..., in: input)),
        match.range == NSRange(input.startIndex..., in: input) else { return nil }
  var groups: [String] = []
  for index in 1..<match.numberOfRanges {
    let range = match.range(at: index)
    groups.append(range.location == NSNotFound ? "" : String(input[Range(range, in: input)!]))
  }
  return groups
}

func mslTypeStorageBytes3399(_ rawType: String) -> Int? {
  var c = rawType
  if let regex = try? NSRegularExpression(pattern: #"\b(?:const|volatile|metal::)\b"#) {
    c = regex.stringByReplacingMatches(in: c, range: NSRange(c.startIndex..., in: c), withTemplate: "")
  }
  c = c.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
  let n: String
  switch c {
  case "signed char": n = "char"
  case "unsigned char": n = "uchar"
  case "unsigned short": n = "ushort"
  case "unsigned int", "unsigned": n = "uint"
  case "unsigned long": n = "ulong"
  default: n = c
  }
  if let size = scalarBytes3399[n] { return size }
  if let groups = regexGroups3399(#"^complex_t\s*<\s*([A-Za-z_]\w*)\s*>$"#, n), let size = scalarBytes3399[groups[0]] {
    return size * 2
  }
  if let groups = regexGroups3399(#"^vec\s*<\s*([A-Za-z_]\w*)\s*,\s*([1234])\s*>$"#, n), let size = scalarBytes3399[groups[0]] {
    return size * (groups[1] == "3" ? 4 : Int(groups[1])!)
  }
  if let groups = regexGroups3399(#"^packed_(bool|char|uchar|short|ushort|half|bfloat|int|uint|float|long|ulong)([234])$"#, n),
     let size = scalarBytes3399[groups[0]] { return size * Int(groups[1])! }
  if let groups = regexGroups3399(#"^(bool|char|uchar|short|ushort|half|bfloat|int|uint|float|long|ulong)([234])$"#, n),
     let size = scalarBytes3399[groups[0]] { return size * (groups[1] == "3" ? 4 : Int(groups[1])!) }
  if let groups = regexGroups3399(#"^(half|bfloat|float)([234])x([234])$"#, n), let size = scalarBytes3399[groups[0]] {
    return size * Int(groups[1])! * (groups[2] == "3" ? 4 : Int(groups[2])!)
  }
  return nil
}

private let binPrec3399: [String: Int] = [
  "||": 1, "&&": 2, "|": 3, "^": 4, "&": 5, "==": 6, "!=": 6,
  "<": 7, "<=": 7, ">": 7, ">=": 7, "<<": 8, ">>": 8,
  "+": 9, "-": 9, "*": 10, "/": 10, "%": 10,
]

private func binOp3399(_ op: String, _ a: Int, _ b: Int) -> Int? {
  switch op {
  case "*": return a * b
  case "/": return b == 0 ? nil : a / b
  case "%": return b == 0 ? nil : a % b
  case "+": return a + b
  case "-": return a - b
  case "<<": return a << b
  case ">>": return a >> b
  case "<": return a < b ? 1 : 0
  case "<=": return a <= b ? 1 : 0
  case ">": return a > b ? 1 : 0
  case ">=": return a >= b ? 1 : 0
  case "==": return a == b ? 1 : 0
  case "!=": return a != b ? 1 : 0
  case "&": return a & b
  case "^": return a ^ b
  case "|": return a | b
  case "&&": return a != 0 && b != 0 ? 1 : 0
  case "||": return a != 0 || b != 0 ? 1 : 0
  default: return nil
  }
}

private final class MslConstEval3399 {
  let tokens: [MslToken3399]
  let intEnv: [String: Int]
  let typeEnv: [String: String]
  var pos = 0

  init(_ tokens: [MslToken3399], _ intEnv: [String: Int], _ typeEnv: [String: String]) {
    self.tokens = tokens
    self.intEnv = intEnv
    self.typeEnv = typeEnv
  }

  func parsePrec(_ minPrec: Int) -> Int? {
    var lhs = parsePrimary()
    while lhs != nil, pos < tokens.count {
      let op = tokens[pos].text
      guard let prec = binPrec3399[op], prec >= minPrec else { break }
      pos += 1
      guard let rhs = parsePrec(prec + 1) else { return nil }
      lhs = binOp3399(op, lhs!, rhs)
    }
    if lhs != nil, minPrec <= 1, pos < tokens.count, tokens[pos].text == "?" {
      pos += 1
      guard let t = parsePrec(1), pos < tokens.count, tokens[pos].text == ":" else { return nil }
      pos += 1
      guard let f = parsePrec(1) else { return nil }
      return lhs! != 0 ? t : f
    }
    return lhs
  }

  func parsePrimary() -> Int? {
    guard pos < tokens.count else { return nil }
    let tok = tokens[pos]
    if ["+", "-", "!", "~"].contains(tok.text) {
      pos += 1
      guard let v = parsePrimary() else { return nil }
      switch tok.text {
      case "+": return v
      case "-": return -v
      case "!": return v == 0 ? 1 : 0
      default: return ~v
      }
    }
    if tok.text == "sizeof", pos + 1 < tokens.count, tokens[pos + 1].text == "(" {
      pos += 2
      var inner: [String] = []
      while pos < tokens.count, tokens[pos].text != ")" { inner.append(tokens[pos].text); pos += 1 }
      guard pos < tokens.count, tokens[pos].text == ")" else { return nil }
      pos += 1
      return mslTypeStorageBytes3399(resolveTypeAlias3399(inner.joined(separator: " "), typeEnv))
    }
    if tok.text == "static_cast", pos + 1 < tokens.count, tokens[pos + 1].text == "<" {
      pos += 2
      var depth = 1
      while pos < tokens.count, depth > 0 {
        let s = tokens[pos].text; pos += 1
        if s == "<" { depth += 1 } else if s == ">" { depth -= 1 }
      }
      guard pos < tokens.count, tokens[pos].text == "(" else { return nil }
      return parsePrimary()
    }
    if tok.text == "(" {
      pos += 1
      if pos < tokens.count, mslTypeStorageBytes3399(resolveTypeAlias3399(tokens[pos].text, typeEnv)) != nil,
         pos + 1 < tokens.count, tokens[pos + 1].text == ")" {
        pos += 2
        return parsePrimary()
      }
      guard let v = parsePrec(1), pos < tokens.count, tokens[pos].text == ")" else { return nil }
      pos += 1
      return v
    }
    pos += 1
    if tok.text == "true" { return 1 }
    if tok.text == "false" { return 0 }
    if tok.kind == .num {
      var s = tok.text.replacingOccurrences(of: "'", with: "")
      while let last = s.last, "uUlL".contains(last) { s.removeLast() }
      let value: Int?
      if s.hasPrefix("0x") || s.hasPrefix("0X") { value = Int(s.dropFirst(2), radix: 16) }
      else if s.hasPrefix("0b") || s.hasPrefix("0B") { value = Int(s.dropFirst(2), radix: 2) }
      else if !s.isEmpty, s.allSatisfy({ $0.isNumber }) { value = Int(s) }
      else { value = nil }
      guard let value, abs(value) < (1 << 53) else { return nil }
      return value
    }
    if tok.kind == .id, pos >= tokens.count || tokens[pos].text != "::" {
      return intEnv[tok.text]
    }
    return nil
  }
}

func evalMslConstInt3399(_ tokens: [MslToken3399], _ intEnv: [String: Int],
                         _ typeEnv: [String: String] = [:]) -> Int? {
  let evaluator = MslConstEval3399(tokens, intEnv, typeEnv)
  guard let value = evaluator.parsePrec(1), evaluator.pos == tokens.count, abs(value) < (1 << 53) else { return nil }
  return value
}

private func isIdStart3399(_ ch: Character) -> Bool {
  ch == "_" || ch.isLetter
}

private func isIdChar3399(_ ch: Character) -> Bool {
  ch == "_" || ch.isLetter || ch.isNumber
}

private func isDigit3399(_ ch: Character) -> Bool {
  ch.isNumber && ch.unicodeScalars.first?.value ?? 0 < 128
}

private func spliceAndClean3399(_ source: String) -> (cleaned: String, lines: [Int], firstSpliceLine: Int?, diagnostics: [MslDiagnostic3399]) {
  // Swift treats "\r\n" as a single Character; normalize line endings first
  // so backslash-newline splices and line counting match the TS reference.
  let normalized = source.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
  let chars = Array(normalized)
  var sChars: [Character] = []
  var sLines: [Int] = []
  var diagnostics: [MslDiagnostic3399] = []
  var line = 1
  var firstSpliceLine: Int? = nil
  var i = 0
  while i < chars.count {
    let ch = chars[i]
    if ch == "\\", i + 1 < chars.count, chars[i + 1] == "\n" || chars[i + 1] == "\r" {
      if firstSpliceLine == nil { firstSpliceLine = line }
      if chars[i + 1] == "\r", i + 2 < chars.count, chars[i + 2] == "\n" { i += 2 } else { i += 1 }
      line += 1
    } else if ch == "\r" || ch == "\n" {
      if ch == "\r", i + 1 < chars.count, chars[i + 1] == "\n" { i += 1 }
      sChars.append("\n"); sLines.append(line); line += 1
    } else {
      sChars.append(ch); sLines.append(line)
    }
    i += 1
  }
  sLines.append(line)
  let s = String(sChars)
  let sArr = Array(s)
  var cChars: [Character] = []
  var cLines: [Int] = []
  var atStart = true
  var skipQuotes = false
  i = 0
  while i < sArr.count {
    let ch = sArr[i]
    let ln = sLines[i]
    if ch == "/", i + 1 < sArr.count, sArr[i + 1] == "/" {
      while i < sArr.count, sArr[i] != "\n" { i += 1 }
      i -= 1
      i += 1
      continue
    }
    if ch == "/", i + 1 < sArr.count, sArr[i + 1] == "*" {
      var end = -1
      var j = i + 2
      while j + 1 < sArr.count {
        if sArr[j] == "*", sArr[j + 1] == "/" { end = j; break }
        j += 1
      }
      if end < 0 {
        diagnostics.append(MslDiagnostic3399(line: ln, precision: "line", reason: "Unterminated comment"))
        break
      }
      cChars.append(" "); cLines.append(ln)
      i = end + 1
      i += 1
      continue
    }
    if (ch == "\"" || ch == "'"), !skipQuotes,
       !(ch == "'" && i > 0 && isIdChar3399(sArr[i - 1]) && i + 1 < sArr.count && isIdChar3399(sArr[i + 1])) {
      var j = i + 1
      while j < sArr.count, sArr[j] != "\n", sArr[j] != ch {
        j += sArr[j] == "\\" ? 2 : 1
      }
      guard j < sArr.count, sArr[j] == ch else {
        diagnostics.append(MslDiagnostic3399(line: ln, precision: "line", reason: "Unterminated literal"))
        break
      }
      var k = i
      while k <= j { cChars.append(sArr[k]); cLines.append(sLines[k]); k += 1 }
      i = j
      atStart = false
      i += 1
      continue
    }
    cChars.append(ch); cLines.append(ln)
    if ch == "\n" { atStart = true; skipQuotes = false }
    else if ch != " ", ch != "\t" {
      if atStart, ch == "#" {
        let tail = String(sArr[i + 1..<min(i + 24, sArr.count)]).trimmingCharacters(in: .whitespaces)
        if tail.hasPrefix("error") || tail.hasPrefix("warning") { skipQuotes = true }
      }
      atStart = false
    }
    i += 1
  }
  cLines.append(line)
  return (String(cChars), cLines, firstSpliceLine, diagnostics)
}

private func lexLine3399(_ text: String, _ lineMap: [Int], _ base: Int, _ branch: [MslBranchCoord3399]) -> [MslToken3399] {
  let chars = Array(text)
  var out: [MslToken3399] = []
  var i = 0
  func lineAt(_ index: Int) -> Int { lineMap.indices.contains(base + index) ? lineMap[base + index] : 1 }
  func push(_ start: Int, _ end: Int, _ kind: MslTokenKind3399) {
    out.append(MslToken3399(text: String(chars[start..<end]), line: lineAt(start), kind: kind, branch: branch))
  }
  while i < chars.count {
    let ch = chars[i]
    if ch.isWhitespace { i += 1; continue }
    let start = i
    let two = i + 1 < chars.count ? String([ch, chars[i + 1]]) : ""
    let three = i + 2 < chars.count ? String([ch, chars[i + 1], chars[i + 2]]) : ""
    if ["[[", "]]", "::", "##", "...", "<<", ">>", "<=", ">=", "==", "!=", "&&", "||", "->"].contains(three) || ["[[", "]]", "::", "##", "...", "<<", ">>", "<=", ">=", "==", "!=", "&&", "||", "->"].contains(two) {
      let len = ["[[", "]]", "::", "##", "...", "<<", ">>", "<=", ">=", "==", "!=", "&&", "||", "->"].contains(three) ? 3 : 2
      push(start, start + len, .punct)
      i += len
      continue
    }
    if ch == "\"" || ch == "'" {
      i += 1
      while i < chars.count, chars[i] != "\n", chars[i] != ch {
        i += chars[i] == "\\" ? 2 : 1
      }
      if i < chars.count, chars[i] == ch { i += 1 }
      push(start, i, .str)
      continue
    }
    if isDigit3399(ch) {
      if ch == "0", i + 1 < chars.count, chars[i + 1] == "x" || chars[i + 1] == "X" {
        i += 2
        while i < chars.count, chars[i].isHexDigit || chars[i] == "'" { i += 1 }
      } else if ch == "0", i + 1 < chars.count, chars[i + 1] == "b" || chars[i + 1] == "B" {
        i += 2
        while i < chars.count, chars[i] == "0" || chars[i] == "1" || chars[i] == "'" { i += 1 }
      } else {
        while i < chars.count, isDigit3399(chars[i]) || chars[i] == "." || chars[i] == "'" || chars[i] == "e" || chars[i] == "E" || chars[i] == "+" || chars[i] == "-" || "fFhHuUlL".contains(chars[i]) { i += 1 }
      }
      push(start, i, .num)
      continue
    }
    if isIdStart3399(ch) {
      while i < chars.count, isIdChar3399(chars[i]) { i += 1 }
      push(start, i, .id)
      continue
    }
    push(start, start + 1, .punct)
    i += 1
  }
  return out
}

struct MacroDef3399 {
  var params: [String]?
  var variadic: Bool
  var body: [MslToken3399]
  var line: Int
}

private func expandMacros3399(_ input: [MslToken3399], _ macros: [String: MacroDef3399],
                              _ ref: inout Set<String>, _ exp: Set<String>, _ depth: Int = 0) -> [MslToken3399] {
  if depth > 24 { return input }
  var out: [MslToken3399] = []
  var i = 0
  while i < input.count {
    let tok = input[i]
    let def = tok.kind == .id && !exp.contains(tok.text) ? macros[tok.text] : nil
    guard let def else { out.append(tok); i += 1; continue }
    if def.params == nil {
      ref.insert(tok.text)
      for var t in expandMacros3399(def.body, macros, &ref, exp.union([tok.text]), depth + 1) {
        t.line = tok.line; t.branch = tok.branch; out.append(t)
      }
      i += 1
      continue
    }
    guard i + 1 < input.count, input[i + 1].text == "(" else { out.append(tok); i += 1; continue }
    ref.insert(tok.text)
    var args: [[MslToken3399]] = [[]]
    var j = i + 2
    var pd = 1
    while j < input.count, pd > 0 {
      let t = input[j]
      if t.text == "(" { pd += 1 } else if t.text == ")", pd > 0 { pd -= 1; if pd == 0 { break } }
      if t.text == ",", pd == 1 { args.append([]) } else { args[args.count - 1].append(t) }
      j += 1
    }
    if pd != 0 { out.append(tok); i += 1; continue }
    i = j
    var argMap: [String: [MslToken3399]] = [:]
    for (idx, param) in def.params!.enumerated() { argMap[param] = idx < args.count ? args[idx] : [] }
    if def.variadic {
      var va: [MslToken3399] = []
      for (idx, chunk) in args.dropFirst(def.params!.count).enumerated() {
        if idx > 0 { va.append(MslToken3399(text: ",", line: tok.line, kind: .punct, branch: tok.branch)) }
        va.append(contentsOf: chunk)
      }
      argMap["__VA_ARGS__"] = va
    }
    var sub: [MslToken3399] = []
    var k = 0
    while k < def.body.count {
      let b = def.body[k]
      if b.text == "#", k + 1 < def.body.count, argMap[def.body[k + 1].text] != nil {
        let joined = argMap[def.body[k + 1].text]!.map(\.text).joined()
        sub.append(MslToken3399(text: "\"\(joined)\"", line: tok.line, kind: .str, branch: tok.branch))
        k += 2
      } else if b.text == "##", !sub.isEmpty, k + 1 < def.body.count {
        let prev = sub.removeLast()
        let nxt = def.body[k + 1]
        let pasted = prev.text + (argMap[nxt.text]?.map(\.text).joined() ?? nxt.text)
        let kind: MslTokenKind3399 = isIdStart3399(pasted.first!) ? .id : isDigit3399(pasted.first!) ? .num : .punct
        sub.append(MslToken3399(text: pasted, line: tok.line, kind: kind, branch: tok.branch))
        k += 2
      } else if argMap[b.text] != nil {
        sub.append(contentsOf: expandMacros3399(argMap[b.text]!, macros, &ref, exp, depth + 1))
        k += 1
      } else {
        sub.append(b)
        k += 1
      }
    }
    for var t in expandMacros3399(sub, macros, &ref, exp.union([tok.text]), depth + 1) {
      t.line = tok.line; t.branch = tok.branch; out.append(t)
    }
    i += 1
  }
  var merged: [MslToken3399] = []
  for t in out {
    if var prev = merged.last, prev.kind == .str, t.kind == .str, prev.text.hasPrefix("\""), t.text.hasPrefix("\"") {
      prev.text = "\"\(String(prev.text.dropFirst().dropLast()))\(String(t.text.dropFirst().dropLast()))\""
      merged[merged.count - 1] = prev
    } else {
      merged.append(t)
    }
  }
  return merged
}

private func evalCond3399(_ raw: [MslToken3399], _ macros: [String: MacroDef3399],
                          _ undef: Set<String>, _ ref: inout Set<String>) -> Bool? {
  var unknown = false
  var res: [MslToken3399] = []
  var i = 0
  while i < raw.count {
    let t = raw[i]
    if t.text != "defined" { res.append(t); i += 1; continue }
    let paren = i + 1 < raw.count && raw[i + 1].text == "("
    let idIndex = paren ? i + 2 : i + 1
    guard idIndex < raw.count, raw[idIndex].kind == .id else { return nil }
    let id = raw[idIndex]
    ref.insert(id.text)
    if paren, idIndex + 1 < raw.count, raw[idIndex + 1].text == ")" { i = idIndex + 2 } else { i = idIndex + 1 }
    if macros[id.text] != nil || undef.contains(id.text) {
      var copy = t; copy.text = macros[id.text] != nil ? "1" : "0"; copy.kind = .num; res.append(copy)
    } else {
      unknown = true
      var copy = t; copy.text = "__U__"; copy.kind = .id; res.append(copy)
    }
  }
  var expSet = Set<String>()
  let exp = expandMacros3399(res, macros, &ref, expSet)
  if !unknown, !exp.contains(where: { $0.kind == .id && $0.text != "true" && $0.text != "false" }) {
    guard let v = evalMslConstInt3399(exp, [:]) else { return nil }
    return v != 0
  }
  for idx in exp.indices where exp[idx].text == "&&" {
    if evalMslConstInt3399(Array(exp[..<idx]), [:]) == 0 { return false }
  }
  for idx in exp.indices where exp[idx].text == "||" {
    if let v = evalMslConstInt3399(Array(exp[..<idx]), [:]), v != 0 { return true }
  }
  return nil
}

func preprocessAndLexMsl3399(_ source: String, _ options: MslPreprocessOptions3399 = MslPreprocessOptions3399()) -> MslPreprocessResult3399 {
  func mkNum(_ text: String) -> [MslToken3399] { [MslToken3399(text: text, line: 0, kind: .num, branch: [])] }
  var macros: [String: MacroDef3399] = [
    "__METAL__": MacroDef3399(params: nil, variadic: false, body: mkNum("1"), line: 0),
    "__cplusplus": MacroDef3399(params: nil, variadic: false, body: mkNum("201402"), line: 0),
    "__METAL_VERSION__": MacroDef3399(params: nil, variadic: false, body: mkNum("320"), line: 0),
  ]
  var defined: [String: Int] = [:]
  var ref = Set<String>()
  var undef = Set<String>()
  var seenInc: Set<String> = options.filePath.map { [$0] } ?? []
  var diagnostics: [MslDiagnostic3399] = []
  var tokens: [MslToken3399] = []
  var includedTokens: [MslToken3399] = []
  var forks = 0
  var hasNonDefineDirectives = false
  var firstSpliceLine: Int? = nil

  struct Frame3399 { var forkId: Int; var arm: Int; var line: Int; var pDead: Bool; var dead: Bool; var hit: Bool; var elseSeen: Bool }

  func run(_ content: String, _ fromPath: String?, _ primary: Bool, _ depth: Int) {
    let cleanedResult = spliceAndClean3399(content)
    if primary {
      firstSpliceLine = cleanedResult.firstSpliceLine
      diagnostics.append(contentsOf: cleanedResult.diagnostics)
    }
    let cleanedChars = Array(cleanedResult.cleaned)
    var stack: [Frame3399] = []
    var off = 0
    for rawLine in cleanedResult.cleaned.split(separator: "\n", omittingEmptySubsequences: false) {
      let start = off
      off += rawLine.count + 1
      let dead = stack.contains { $0.dead }
      let branch = stack.map { MslBranchCoord3399(forkId: $0.forkId, arm: $0.arm) }
      let lineChars = Array(rawLine)
      var p = 0
      while p < lineChars.count, lineChars[p] == " " || lineChars[p] == "\t" { p += 1 }
      guard p < lineChars.count, lineChars[p] == "#" else {
        if !dead {
          let lexed = lexLine3399(String(rawLine), cleanedResult.lines, start, branch)
          if primary { tokens.append(contentsOf: expandMacros3399(lexed, macros, &ref, Set())) }
          else { includedTokens.append(contentsOf: expandMacros3399(lexed, macros, &ref, Set())) }
        }
        continue
      }
      p += 1
      while p < lineChars.count, lineChars[p] == " " || lineChars[p] == "\t" { p += 1 }
      let dirStart = p
      while p < lineChars.count, isIdChar3399(lineChars[p]) { p += 1 }
      let dir = String(lineChars[dirStart..<p])
      let rest = String(lineChars[p...])
      let ln = cleanedResult.lines[start + dirStart] ?? 1
      let rBase = start + dirStart + dir.count
      if dir.isEmpty { continue }
      if dir != "define", primary { hasNonDefineDirectives = true }
      if dir == "ifdef" || dir == "ifndef" || dir == "if" {
        let ct = lexLine3399(rest, cleanedResult.lines, rBase, branch)
        let id = ct.first?.text
        var r: Bool? = nil
        if !dead {
          if dir == "ifdef" || dir == "ifndef" {
            if let id { ref.insert(id) }
            if id == nil { r = false }
            else if macros[id!] != nil { r = dir == "ifdef" }
            else if undef.contains(id!) { r = dir == "ifndef" }
            else { r = nil }
          } else {
            r = evalCond3399(ct, macros, undef, &ref)
          }
        }
        forks += 1
        stack.append(Frame3399(forkId: forks, arm: 0, line: ln, pDead: dead, dead: dead || r == false, hit: r == true, elseSeen: false))
      } else if dir == "elif" || dir == "else" {
        guard var top = stack.last else {
          if primary { diagnostics.append(MslDiagnostic3399(line: ln, precision: "line", reason: "Unmatched preprocessor directive")) }
          continue
        }
        if top.elseSeen {
          if primary { diagnostics.append(MslDiagnostic3399(line: ln, precision: "line", reason: "Unmatched preprocessor directive")) }
          continue
        }
        top.arm += 1
        if dir == "else" {
          top.elseSeen = true
          top.dead = top.pDead || top.hit
        } else if top.pDead || top.hit {
          top.dead = true
        } else {
          let r = evalCond3399(lexLine3399(rest, cleanedResult.lines, rBase, branch), macros, undef, &ref)
          top.dead = r == false
          if r == true { top.hit = true }
        }
        stack[stack.count - 1] = top
      } else if dir == "endif" {
        if stack.popLast() == nil, primary {
          diagnostics.append(MslDiagnostic3399(line: ln, precision: "line", reason: "Unmatched preprocessor directive"))
        }
      } else if !dead, dir == "define" {
        let restChars = Array(rest)
        var q = 0
        while q < restChars.count, restChars[q] == " " || restChars[q] == "\t" { q += 1 }
        guard q < restChars.count, isIdStart3399(restChars[q]) else { continue }
        let nameStart = q
        while q < restChars.count, isIdChar3399(restChars[q]) { q += 1 }
        let name = String(restChars[nameStart..<q])
        var rawParts: [String]? = nil
        if q < restChars.count, restChars[q] == "(" {
          var close = q
          while close < restChars.count, restChars[close] != ")" { close += 1 }
          guard close < restChars.count else { continue }
          rawParts = String(restChars[q + 1..<close]).split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
          q = close + 1
        }
        let bodyStr = String(restChars[q...])
        let bodyBase = rBase + rest.count - bodyStr.count
        macros[name] = MacroDef3399(
          params: rawParts?.filter { $0 != "..." },
          variadic: rawParts?.contains("...") ?? false,
          body: lexLine3399(bodyStr, cleanedResult.lines, bodyBase, branch),
          line: ln)
        undef.remove(name)
        if primary, defined[name] == nil { defined[name] = ln }
      } else if !dead, dir == "undef" {
        let restChars = Array(rest)
        var q = 0
        while q < restChars.count, restChars[q] == " " || restChars[q] == "\t" { q += 1 }
        guard q < restChars.count, isIdStart3399(restChars[q]) else { continue }
        let nameStart = q
        while q < restChars.count, isIdChar3399(restChars[q]) { q += 1 }
        let id = String(restChars[nameStart..<q])
        ref.insert(id); macros.removeValue(forKey: id); undef.insert(id)
      } else if !dead, dir == "include", depth < 12, let resolver = options.resolveInclude {
        let restChars = Array(rest)
        var q = 0
        while q < restChars.count, restChars[q] == " " || restChars[q] == "\t" { q += 1 }
        guard q < restChars.count, restChars[q] == "\"" else { continue }
        var close = q + 1
        while close < restChars.count, restChars[close] != "\"" { close += 1 }
        guard close < restChars.count else { continue }
        let specifier = String(restChars[q + 1..<close])
        if let inc = resolver(specifier, fromPath), !seenInc.contains(inc.path) {
          seenInc.insert(inc.path)
          run(inc.content, inc.path, false, depth + 1)
        }
      }
    }
    if !stack.isEmpty, primary {
      diagnostics.append(MslDiagnostic3399(line: stack[stack.count - 1].line, precision: "line", reason: "Unterminated preprocessor conditional"))
    }
  }

  run(source, options.filePath, true, 0)
  let unreferenced = defined.filter { !ref.contains($0.key) }.map { MslUnreferencedMacro3399(name: $0.key, line: $0.value) }
    .sorted { $0.line < $1.line }
  return MslPreprocessResult3399(tokens: tokens, includedTokens: includedTokens, diagnostics: diagnostics,
                                 firstSpliceLine: firstSpliceLine, hasNonDefineDirectives: hasNonDefineDirectives,
                                 unreferencedMacros: unreferenced)
}

func splitMslTopLevel3399(_ tokens: [MslToken3399], _ sep: String = ",") -> [[MslToken3399]] {
  var parts: [[MslToken3399]] = [[]]
  var pd = 0, bd = 0, ad = 0
  for t in tokens {
    if t.text == "(" { pd += 1 } else if t.text == ")" { pd = max(0, pd - 1) }
    else if t.text == "[" || t.text == "[[" { bd += 1 } else if t.text == "]" || t.text == "]]" { bd = max(0, bd - 1) }
    else if pd == 0, bd == 0, t.text == "<" { ad += 1 } else if pd == 0, bd == 0, t.text == ">" { ad = max(0, ad - 1) }
    else if pd == 0, bd == 0, ad > 0, t.text == ">>" { ad = max(0, ad - 2) }
    if t.text == sep, pd == 0, bd == 0, ad == 0 { parts.append([]) } else { parts[parts.count - 1].append(t) }
  }
  return parts
}

private func parseExplicitInstantiation3399(_ stmt: [MslToken3399], _ line: Int, _ branch: [MslBranchCoord3399]) -> MslKernelInstantiation3399? {
  var hostName = ""
  var stripped: [MslToken3399] = []
  var k = 0
  while k < stmt.count {
    if stmt[k].text == "[[" {
      var aToks: [MslToken3399] = []
      k += 1
      while k < stmt.count, stmt[k].text != "]]" { aToks.append(stmt[k]); k += 1 }
      for item in splitMslTopLevel3399(aToks) where (item.first?.text == "host_name" && item.count > 2 && item[2].kind == .str) {
        hostName = String(item[2].text.dropFirst().dropLast())
      }
    } else if stmt[k].text == "decltype", k + 1 < stmt.count, stmt[k + 1].text == "(" {
      k += 2
      var depth = 1
      while k < stmt.count, depth > 0 {
        if stmt[k].text == "(" { depth += 1 } else if stmt[k].text == ")" { depth -= 1 }
        k += 1
      }
      k -= 1
    } else {
      stripped.append(stmt[k])
    }
    k += 1
  }
  if stripped.last?.text == ")" {
    var depth = 0
    while !stripped.isEmpty {
      let popped = stripped.removeLast()
      if popped.text == ")" { depth += 1 } else if popped.text == "(", depth > 0 { depth -= 1; if depth == 0 { break } }
    }
  }
  var args: [[MslToken3399]] = []
  if stripped.last?.text == ">" || stripped.last?.text == ">>" {
    let close = stripped.removeLast()
    var ang: [MslToken3399] = []
    var ad = close.text == ">>" ? 2 : 1
    if ad == 2 { ang.append(MslToken3399(text: ">", line: close.line, kind: .punct, branch: close.branch)) }
    while !stripped.isEmpty, ad > 0 {
      let popped = stripped.removeLast()
      if popped.text == ">" { ad += 1 } else if popped.text == ">>" { ad += 2 }
      else if popped.text == "<" { ad -= 1; if ad <= 0 { break } }
      ang.insert(popped, at: 0)
    }
    args = splitMslTopLevel3399(ang).filter { !$0.isEmpty }
  }
  guard !hostName.isEmpty, let target = stripped.last?.text else { return nil }
  return MslKernelInstantiation3399(hostName: hostName, target: target, args: args, line: line, branch: branch)
}

func scanMslDeclarations3399(_ source: String, _ options: MslPreprocessOptions3399 = MslPreprocessOptions3399()) -> MslScanResult3399 {
  let pre = preprocessAndLexMsl3399(source, options)
  var diagnostics = pre.diagnostics
  var globalInts: [String: Int] = [:]
  var globalAliases: [String: String] = [:]
  var knownTypes = Set<String>()
  var templateMap: [String: [MslRawKernelDef3399]] = [:]
  var primaryDefs: [MslRawKernelDef3399] = []
  var instantiations: [MslKernelInstantiation3399] = []

  func scan(_ toks: [MslToken3399], _ primary: Bool) {
    var i = 0
    func readAttrs() -> [MslHeaderAttr3399]? {
      var attrs: [MslHeaderAttr3399] = []
      while i < toks.count, toks[i].text == "[[" {
        let start = toks[i]; i += 1
        var inner: [MslToken3399] = []
        while i < toks.count, toks[i].text != "]]" { inner.append(toks[i]); i += 1 }
        guard i < toks.count, toks[i].text == "]]" else {
          if primary { diagnostics.append(MslDiagnostic3399(line: start.line, precision: "line", reason: "Unterminated kernel attribute")) }
          return nil
        }
        i += 1
        attrs.append(MslHeaderAttr3399(tokens: inner, line: start.line, branch: start.branch))
      }
      return attrs
    }
    while i < toks.count {
      let t0 = toks[i]
      if t0.text == ";" || t0.text == "}" { i += 1; continue }
      if t0.text == "namespace" {
        while i < toks.count, toks[i].text != "{" && toks[i].text != ";" { i += 1 }
        if i < toks.count, toks[i].text == "{" { i += 1 }
        continue
      }
      if t0.text == "instantiate_kernel", i + 1 < toks.count, toks[i + 1].text == "(" {
        i += 2
        var inner: [MslToken3399] = []
        var pd = 1
        while i < toks.count, pd > 0 {
          let x = toks[i]; i += 1
          if x.text == "(" { pd += 1 } else if x.text == ")", pd > 0 { pd -= 1; if pd == 0 { break } }
          inner.append(x)
        }
        let parts = splitMslTopLevel3399(inner)
        if primary, let hn = parts.first?.first?.text, hn.hasPrefix("\""), let tg = parts.count > 1 ? parts[1].first?.text : nil {
          instantiations.append(MslKernelInstantiation3399(hostName: String(hn.dropFirst().dropLast()), target: tg,
                                                            args: parts.dropFirst(2).filter { !$0.isEmpty }, line: t0.line, branch: t0.branch))
        }
        continue
      }
      if t0.text == "template", i + 1 < toks.count, toks[i + 1].text == "[[" {
        i += 1
        var stmt: [MslToken3399] = []
        var pd = 0, bd = 0
        while i < toks.count {
          let x = toks[i]; i += 1
          if x.text == "(" { pd += 1 } else if x.text == ")" { pd = max(0, pd - 1) }
          else if x.text == "[" || x.text == "[[" { bd += 1 } else if x.text == "]" || x.text == "]]" { bd = max(0, bd - 1) }
          if x.text == ";", pd == 0, bd == 0 { break }
          stmt.append(x)
        }
        if primary, let parsed = parseExplicitInstantiation3399(stmt, t0.line, t0.branch) {
          instantiations.append(parsed)
        }
        continue
      }
      var tplParams: [MslTemplateParam3399]? = nil
      if t0.text == "template", i + 1 < toks.count, toks[i + 1].text == "<" {
        i += 2
        var rawTpl: [MslToken3399] = []
        var ad = 1, pd = 0
        while i < toks.count, ad > 0 {
          let t = toks[i]; i += 1
          if t.text == "(" { pd += 1 } else if t.text == ")" { pd = max(0, pd - 1) }
          else if pd == 0, t.text == "<" { ad += 1 }
          else if pd == 0, t.text == ">" { ad -= 1; if ad == 0 { break } }
          else if pd == 0, t.text == ">>" {
            ad -= 2
            if ad <= 0 { if ad == -1 { rawTpl.append(MslToken3399(text: ">", line: t.line, kind: .punct, branch: t.branch)) }; break }
          }
          rawTpl.append(t)
        }
        if ad > 0 {
          if primary { diagnostics.append(MslDiagnostic3399(line: t0.line, precision: "line", reason: "Unterminated template header")) }
          break
        }
        tplParams = rawTpl.isEmpty ? [] : splitMslTopLevel3399(rawTpl).map { seg in
          let eq = seg.firstIndex { $0.text == "=" }
          let decl = eq.map { Array(seg[..<$0]) } ?? seg
          let fp = decl.indices.first(where: { idx in decl[idx].text == "*" && idx > 0 && decl[idx - 1].text == "(" && idx + 1 < decl.count && decl[idx + 1].kind == .id })
          return MslTemplateParam3399(
            name: fp.map { decl[$0 + 1].text } ?? decl.last?.text ?? "",
            isType: decl.first?.text == "typename" || decl.first?.text == "class",
            defaultTokens: eq.map { Array(seg[seg.index(after: $0)...]) } ?? [])
        }
      }
      let save = i
      guard let preAttrs = readAttrs() else { break }
      let kwKernel = i < toks.count && toks[i].text == "kernel"
      let hasKernelAttr = preAttrs.contains { splitMslTopLevel3399($0.tokens).contains { $0.first?.text == "kernel" } }
      if kwKernel || hasKernelAttr {
        let kLine = preAttrs.first?.line ?? toks[i].line
        let kBranch = toks[i].branch
        if kwKernel { i += 1 }
        guard let midAttrs = readAttrs() else { break }
        guard i < toks.count, toks[i].text == "void" else {
          if primary { diagnostics.append(MslDiagnostic3399(line: kLine, precision: "line", reason: "Unsupported translation unit")) }
          continue
        }
        i += 1
        guard i < toks.count, toks[i].kind == .id, i + 1 < toks.count, toks[i + 1].text == "(" else {
          if primary { diagnostics.append(MslDiagnostic3399(line: kLine, precision: "line", reason: "Invalid or duplicate kernel owner")) }
          continue
        }
        let nameTok = toks[i]; i += 2
        var paramTokens: [MslToken3399] = []
        var pd = 1, bad = false
        while i < toks.count, pd > 0 {
          let x = toks[i]; i += 1
          if x.text == "{" || (pd == 1 && (x.text == ";" || x.text == "kernel")) { bad = true; break }
          if x.text == "(" { pd += 1 } else if x.text == ")", pd > 0 { pd -= 1; if pd == 0 { break } }
          paramTokens.append(x)
        }
        guard !bad, pd == 0 else {
          if primary { diagnostics.append(MslDiagnostic3399(line: kLine, precision: "line", reason: bad ? "Unsupported kernel syntax" : "Unterminated kernel")) }
          continue
        }
        guard let postAttrs = readAttrs() else { break }
        if i < toks.count, toks[i].text == ";" {
          if primary { diagnostics.append(MslDiagnostic3399(line: kLine, precision: "line", reason: "Unsupported kernel syntax")) }
          i += 1; continue
        }
        guard i < toks.count, toks[i].text == "{" else {
          if primary { diagnostics.append(MslDiagnostic3399(line: kLine, precision: "line", reason: "Unterminated kernel")) }
          continue
        }
        i += 1
        var bodyTokens: [MslToken3399] = []
        var stk = ["}"]
        let open: [String: String] = ["(": ")", "[": "]", "[[": "]]", "{": "}"]
        var unbal = false
        while i < toks.count, !stk.isEmpty {
          let x = toks[i]; i += 1
          if let closing = open[x.text] { stk.append(closing) }
          else if x.text == "]]", stk.last == "]", stk.count > 1, stk[stk.count - 2] == "]" { stk.removeLast(2) }
          else if x.text == ")" || x.text == "]" || x.text == "]]" || x.text == "}" {
            if stk.popLast() != x.text {
              if primary { diagnostics.append(MslDiagnostic3399(line: x.line, precision: "line", reason: "Unbalanced kernel", kernel: nameTok.text)) }
              unbal = true; break
            }
            if stk.isEmpty { break }
          }
          bodyTokens.append(x)
        }
        if !unbal, !stk.isEmpty {
          if primary { diagnostics.append(MslDiagnostic3399(line: kLine, precision: "line", reason: "Unterminated kernel", kernel: nameTok.text)) }
          break
        }
        if !unbal {
          let rawDef = MslRawKernelDef3399(name: nameTok.text, line: kLine, branch: kBranch, templateParams: tplParams,
                                          headerAttrs: preAttrs + midAttrs + postAttrs, paramTokens: paramTokens, bodyTokens: bodyTokens)
          if tplParams != nil { templateMap[rawDef.name, default: []].append(rawDef) }
          if primary { primaryDefs.append(rawDef) }
        }
        continue
      }
      i = save
      let cur = toks[i]
      if (cur.text == "struct" || cur.text == "union" || cur.text == "enum"), i + 1 < toks.count, toks[i + 1].kind == .id {
        knownTypes.insert(toks[i + 1].text)
      }
      var stmt: [MslToken3399] = []
      var bd = 0
      while i < toks.count {
        let x = toks[i]; i += 1
        if x.text == "{" { bd += 1 }
        else if x.text == "}" { bd -= 1; if bd <= 0 { if i < toks.count, toks[i].text == ";" { i += 1 }; break } }
        else if x.text == ";", bd == 0 { break }
        stmt.append(x)
      }
      if stmt.first?.text == "typedef", stmt.count >= 3, stmt.last?.kind == .id {
        let alias = stmt[stmt.count - 1].text
        knownTypes.insert(alias)
        if !stmt.contains(where: { $0.text == "(" || $0.text == "{" }) {
          globalAliases[alias] = stmt.dropFirst().dropLast().map(\.text).joined(separator: " ")
        }
      } else if stmt.first?.text == "using", stmt.count > 2, stmt[1].kind == .id, stmt[2].text == "=" {
        knownTypes.insert(stmt[1].text)
        globalAliases[stmt[1].text] = stmt.dropFirst(3).map(\.text).joined(separator: " ")
      } else if !stmt.contains(where: { $0.text == "function_constant" }),
                stmt.contains(where: { $0.text == "constexpr" || $0.text == "constant" || $0.text == "const" }) {
        if let eq = stmt.firstIndex(where: { $0.text == "=" }), eq > 0, stmt[eq - 1].kind == .id,
           let value = evalMslConstInt3399(Array(stmt[stmt.index(after: eq)...]), globalInts, globalAliases) {
          globalInts[stmt[eq - 1].text] = value
        }
      }
    }
  }
  scan(pre.includedTokens, false)
  scan(pre.tokens, true)
  return MslScanResult3399(tokens: pre.tokens, includedTokens: pre.includedTokens, diagnostics: diagnostics,
                           firstSpliceLine: pre.firstSpliceLine, hasNonDefineDirectives: pre.hasNonDefineDirectives,
                           unreferencedMacros: pre.unreferencedMacros, globalInts: globalInts, globalAliases: globalAliases,
                           knownTypes: knownTypes, templateMap: templateMap, primaryDefs: primaryDefs,
                           instantiations: instantiations)
}
