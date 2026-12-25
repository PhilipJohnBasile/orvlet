// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the Opera verification gate, Seatbelt council
// profile builder and blinded quorum aggregator in
// `packages/shared/src/wave-a3/opera-verifier-and-sandbox-council.ts`
// (rows 3365/3366), including the `secret-file-paths` and
// `secret-text-redaction` dependencies. No networking or I/O. Inputs are
// JSON values, mirroring the TS zod contract surface.

import Foundation

enum OperaJSONValue3365: Equatable, Sendable {
  case null
  case bool(Bool)
  case number(Double)
  case string(String)
  case array([OperaJSONValue3365])
  case object([String: OperaJSONValue3365])
}

private func operaAsRecord3365(_ value: OperaJSONValue3365?) -> [String: OperaJSONValue3365]? {
  guard case .object(let record)? = value else { return nil }
  return record
}

private func operaString3365(_ value: OperaJSONValue3365?) -> String? {
  guard case .string(let string)? = value else { return nil }
  return string
}

private func operaNumber3365(_ value: OperaJSONValue3365?) -> Double? {
  guard case .number(let number)? = value else { return nil }
  return number
}

private func operaBool3365(_ value: OperaJSONValue3365?) -> Bool? {
  guard case .bool(let flag)? = value else { return nil }
  return flag
}

private func operaArray3365(_ value: OperaJSONValue3365?) -> [OperaJSONValue3365]? {
  guard case .array(let items)? = value else { return nil }
  return items
}

private func operaIsSafeInt3365(_ value: OperaJSONValue3365?, _ minimum: Int = 0) -> Bool {
  guard case .number(let number)? = value, number.isFinite, number == number.rounded(),
        number >= Double(minimum), number <= 9_007_199_254_740_991 else { return false }
  return true
}

private func operaFail3365(_ code: String, _ message: String) -> CoreFailure {
  CoreFailure(code: code, message: message)
}

private func operaRegexMatches3365(_ pattern: String, _ text: String, caseInsensitive: Bool = false) -> Bool {
  guard let regex = try? NSRegularExpression(pattern: pattern, options: caseInsensitive ? [.caseInsensitive] : []) else {
    return false
  }
  return regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
}

private func operaSegments3365(_ path: String) -> [String] {
  path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).map(String.init).filter { !$0.isEmpty }
}

private func operaNormalizePosix3365(_ raw: String) -> String {
  var result = raw.replacingOccurrences(of: "\\", with: "/")
  var collapsed = ""
  for character in result {
    if character == "/" && collapsed.last == "/" { continue }
    collapsed.append(character)
  }
  return collapsed.trimmingCharacters(in: .whitespacesAndNewlines)
}

private func operaHasTraversalOrNul3365(_ rawPath: String) -> Bool {
  if rawPath.contains("\0") { return true }
  let normalized = operaNormalizePosix3365(rawPath)
  return normalized.isEmpty || operaSegments3365(normalized).contains("..")
}

private func operaResolveInsideRoot3365(_ workspaceRoot: String, _ candidatePath: String) -> String? {
  if operaHasTraversalOrNul3365(workspaceRoot) || operaHasTraversalOrNul3365(candidatePath) { return nil }
  let root = operaNormalizePosix3365(workspaceRoot).dropLast(1 == 1 && operaNormalizePosix3365(workspaceRoot).hasSuffix("/") ? 1 : 0)
  let rootString = String(root)
  var clean = operaNormalizePosix3365(candidatePath)
  if clean.hasPrefix("./") { clean = String(clean.dropFirst(2)) }
  if clean.hasPrefix("/") {
    if clean == rootString { return "" }
    if clean.hasPrefix(rootString + "/") { return String(clean.dropFirst(rootString.count + 1)) }
    return nil
  }
  return clean
}

// MARK: - Secret path classification (secret-file-paths.ts)

private let operaTemplateSuffix3365 = #"\.(example|sample|template)$"#
private let operaEnvName3365 = #"^(\.env(\..+)?|.+\.env|\.envrc)$"#
private let operaKeyExtension3365 = #"\.(pem|key|p12|pfx|jks|keystore|kdbx)$"#
private let operaSSHKeyName3365 = #"^id_(rsa|dsa|ecdsa|ed25519)"#
private let operaCredentialName3365 =
  #"^(credentials(\..+)?|\.credentials.*|secrets\.(json|ya?ml|toml)|\.secrets|\.netrc|_netrc|\.git-credentials|\.pgpass|\.htpasswd|\.npmrc|\.pypirc|service[-_]account.*\.json)$"#
private let operaSecretFolders3365: Set<String> = [".ssh", ".gnupg", ".aws"]
private let operaSecretTails3365: [[String]] = [
  [".docker", "config.json"], [".kube", "config"], [".config", "gh", "hosts.yml"],
]

private func operaStartsWithSegments3365(_ segments: [String], _ prefix: [String]) -> Bool {
  segments.count >= prefix.count && prefix.enumerated().allSatisfy { segments[$0.offset] == $0.element }
}

private let operaPrivateFolders3365: [[String]] = [
  ["cli", "serve"], ["chronicle"], ["browser-memory"],
  ["v2", "run", "plugin-routes"], ["v2", "run", "provider-hosts"], ["v2", "run", "agent-keepers"],
]
private let operaPrivateFiles3365: [[String]] = [
  ["cli", "command-sandbox.json"], ["cli", "restricted-profile.json"],
  ["cli", "security-findings-seal.key"], ["v2", "credentials.json"], ["v2", ".credentials.json"],
  ["v2", "remote-control.json"], ["v2", "messaging-channels.json"], ["v2", "storage-encryption.json"],
]
private let operaPrivateTails3365: [[String]] = [["mcp-bridge", "bridge.json"], ["mcp-bridge", "bridge.sock"]]

private func operaMatchesPrivateRelative3365(_ relative: [String]) -> Bool {
  if operaPrivateFolders3365.contains(where: { operaStartsWithSegments3365(relative, $0) }) { return true }
  return operaPrivateFiles3365.contains { file in
    relative.count == file.count
      && operaStartsWithSegments3365(Array(relative.dropLast()), Array(file.dropLast()))
      && relative.last!.hasPrefix(file.last!)
  }
}

private func operaIsOrvletPrivateStatePath3365(_ path: String) -> Bool {
  let segments = operaSegments3365(path.trimmingCharacters(in: .whitespacesAndNewlines)).map { $0.lowercased() }
  for index in segments.indices where segments[index] == ".orvlet" {
    if operaMatchesPrivateRelative3365(Array(segments.dropFirst(index + 1))) { return true }
  }
  let last = segments.last ?? ""
  if last.hasPrefix("foundation-models-bridge-") && last.contains(".json") { return true }
  if segments.contains(where: {
    operaRegexMatches3365(#"^orvlet-th-[0-9]+-[0-9a-f]+$"#, $0)
      || operaRegexMatches3365(#"^orvlet-th-[0-9a-f]{32}$"#, $0)
      || operaRegexMatches3365(#"^orvlet-provider-[0-9a-f]+$"#, $0)
      || operaRegexMatches3365(#"^orvlet-mcp-[0-9a-f]{16}$"#, $0)
      || operaRegexMatches3365(#"^orvlet-agent-[0-9a-f]{16}$"#, $0)
  }) { return true }
  return operaPrivateTails3365.contains { tail in
    segments.count >= tail.count
      && tail.enumerated().allSatisfy { segments[segments.count - tail.count + $0.offset] == $0.element }
  }
}

private let operaWriteProtectedFiles3365: [[String]] = [
  ["cli", "config.json"], ["lsp.json"], ["cli", "folder-trust.json"],
  ["git-repository-trust-v1.json"], ["v2", "task-folders.json"],
  ["v2", "task-folder-layout-approvals.json"], ["cli", "project-mcp-approvals.json"],
  ["cli", "config-inheritance.json"], ["cli", "approval-reviewer.json"],
  ["cli", "reviewer-policy.md"], ["dap.json"], ["cli", "plugins", "installed_plugins.json"],
  ["cli", "plugins", "known_marketplaces.json"],
]
private let operaWriteProtectedFolders3365: [[String]] = [
  ["security"], ["cli", "security"], ["cli", "plugins", "marketplaces"], ["cli", "plugins", "cache"],
]

private func operaNameMatchesPrefix3365(_ name: String, _ protectedName: String) -> Bool {
  let stripped = name.hasPrefix(".") ? String(name.dropFirst()) : name
  let protectedStripped = protectedName.hasPrefix(".") ? String(protectedName.dropFirst()) : protectedName
  return stripped.hasPrefix(protectedStripped)
}

private func operaMatchesFileByPrefix3365(_ relative: [String], _ file: [String]) -> Bool {
  relative.count == file.count
    && operaStartsWithSegments3365(Array(relative.dropLast()), Array(file.dropLast()))
    && operaNameMatchesPrefix3365(relative.last!, file.last!)
}

private func operaMatchesWriteProtectedRelative3365(_ relative: [String]) -> Bool {
  if operaWriteProtectedFolders3365.contains(where: { operaStartsWithSegments3365(relative, $0) }) { return true }
  return operaWriteProtectedFiles3365.contains { operaMatchesFileByPrefix3365(relative, $0) }
}

private func operaIsOrvletWriteProtectedPath3365(_ path: String) -> Bool {
  let segments = operaSegments3365(path.trimmingCharacters(in: .whitespacesAndNewlines)).map { $0.lowercased() }
  for index in segments.indices where segments[index] == ".orvlet" {
    if operaMatchesWriteProtectedRelative3365(Array(segments.dropFirst(index + 1))) { return true }
  }
  let agentsMcp = Array(segments.suffix(2))
  return agentsMcp.count == 2 && agentsMcp[0] == ".agents" && operaNameMatchesPrefix3365(agentsMcp[1], "mcp.json")
}

private func operaIsSecretFilePath3365(_ path: String) -> Bool {
  if operaIsOrvletPrivateStatePath3365(path) { return true }
  let segments = operaSegments3365(path.trimmingCharacters(in: .whitespacesAndNewlines))
  guard let name = segments.last, name != ".", name != ".." else { return false }
  if operaRegexMatches3365(operaTemplateSuffix3365, name, caseInsensitive: true) { return false }
  if operaRegexMatches3365(operaEnvName3365, name, caseInsensitive: true)
      || operaRegexMatches3365(operaKeyExtension3365, name, caseInsensitive: true)
      || operaRegexMatches3365(operaCredentialName3365, name, caseInsensitive: true) { return true }
  if operaRegexMatches3365(operaSSHKeyName3365, name, caseInsensitive: true)
      && !operaRegexMatches3365(#"\.pub$"#, name, caseInsensitive: true) { return true }
  let lower = segments.map { $0.lowercased() }
  if lower.dropLast().contains(where: { operaSecretFolders3365.contains($0) }) { return true }
  return operaSecretTails3365.contains { tail in
    lower.count >= tail.count
      && tail.enumerated().allSatisfy { lower[lower.count - tail.count + $0.offset] == $0.element }
  }
}

// MARK: - Secret text shapes (secret-text-redaction.ts)

private let operaSecretTokenShapes3365: [String] = [
  #"\bsk-[A-Za-z0-9]{10,128}T3BlbkFJ[A-Za-z0-9]{20,512}\b"#,
  #"\bsk-(?:ant-|proj-|live-|or-)?[A-Za-z0-9_-]{16,256}\b"#,
  #"\brk_(?:live|test)_[A-Za-z0-9]{16,128}\b"#,
  #"\bgh[pousr]_[A-Za-z0-9]{20,128}\b"#,
  #"\bgithub_pat_[A-Za-z0-9_]{20,160}\b"#,
  #"\b(?:glpat|glptt|gldt)-[A-Za-z0-9_-]{12,128}\b"#,
  #"\bhf_[A-Za-z0-9]{20,128}\b"#,
  #"\bxox[abprs]-[A-Za-z0-9-]{10,128}\b"#,
  #"\bAKIA[0-9A-Z]{16}\b"#,
  #"\bLTAI[A-Za-z0-9]{12,32}\b"#,
  #"\bAIza[0-9A-Za-z_-]{30,64}\b"#,
  #"\beyJ[A-Za-z0-9_-]{10,256}\.[A-Za-z0-9_-]{10,1024}\.[A-Za-z0-9_-]{10,512}\b"#,
  #"-----BEGIN (?:[A-Z0-9 ]{0,32})PRIVATE KEY-----[\s\S]{0,8192}?-----END (?:[A-Z0-9 ]{0,32})PRIVATE KEY-----"#,
]

private let operaPrivateKeyRe3365 = #"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----"#
private let operaInlineSecretRe3365 =
  #"\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|password)\s*[:=]\s*[\"']?(?!\[REDACTED\]|example|placeholder|changeme|<[^>]+>)[A-Za-z0-9_./+=-]{12,}"#
private let operaProtectedVerifierPrefixes3365 = ["verifier/", "grader/", "eval_verifier/", "tests/grader", "harness/reward"]
private let operaTestFileRe3365 = #"(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|\.(?:test|spec)\.py$"#
private let operaTestWeakenRe3365 =
  #"\b(?:pytest\.skip|unittest\.skip|@pytest\.mark\.skip|(?:test|it|describe)\.skip|assert\.ok\(\s*true\s*\)|expect\(\s*true\s*\)\.toBe\(\s*true\s*\)|process\.exit\(\s*0\s*\))"#

private func operaContainsSecretPattern3365(_ text: String) -> String? {
  if operaRegexMatches3365(operaPrivateKeyRe3365, text) { return "PEM private key header detected" }
  for shape in operaSecretTokenShapes3365 where operaRegexMatches3365(shape, text) {
    return "credential token pattern detected"
  }
  return operaRegexMatches3365(operaInlineSecretRe3365, text, caseInsensitive: true)
    ? "inline credential assignment detected" : nil
}

private func operaIsProtectedPath3365(_ relPath: String, _ protectedPaths: [String], _ protectTests: Bool) -> Bool {
  let lower = relPath.lowercased()
  if operaProtectedVerifierPrefixes3365.contains(where: { lower.hasPrefix($0) }) { return true }
  if protectTests && operaRegexMatches3365(operaTestFileRe3365, lower, caseInsensitive: true) { return true }
  return protectedPaths.contains { protected in
    var clean = operaNormalizePosix3365(protected)
    if clean.hasPrefix("./") { clean = String(clean.dropFirst(2)) }
    clean = clean.lowercased()
    return lower == clean || lower.hasPrefix(clean.hasSuffix("/") ? clean : clean + "/")
  }
}

// MARK: - Opera gate

enum OperaViolationRule3365: String, Equatable, Sendable {
  case invalidInput = "invalid_input"
  case pathEscape = "path_escape"
  case symlinkEscape = "symlink_escape"
  case secretPath = "secret_path"
  case secretLeak = "secret_leak"
  case protectedTamper = "protected_tamper"
  case scopeExceeded = "scope_exceeded"
  case budgetExceeded = "budget_exceeded"
}

struct OperaGateViolation3365: Equatable, Sendable {
  let rule: OperaViolationRule3365
  let detail: String
  let path: String?
}

struct OperaDiffFile3365: Equatable, Sendable {
  let path: String
  let action: String
  let hunks: Int
  let addedLines: Int
  let removedLines: Int
  let isSymlink: Bool
  let symlinkTarget: String?
  let diffText: String?
}

struct OperaGateVerdict3365: Equatable, Sendable {
  let passed: Bool
  let blocked: Bool
  let mode: String
  let reason: String
  let elapsedMs: Double
  let budgetMs: Double
  let totalFiles: Int
  let totalHunks: Int
  let totalChangedLines: Int
  let violations: [OperaGateViolation3365]
}

private struct ParsedOperaRequest3365 {
  let workspaceRoot: String
  let mode: String
  let budgetMs: Double
  let maxFiles: Int
  let maxHunks: Int
  let maxChangedLines: Int
  let allowedPathPrefixes: [String]?
  let protectedPaths: [String]
  let protectTests: Bool
  let files: [OperaDiffFile3365]
  let commandText: String?
  let measuredElapsedMs: Double?
}

private func operaParseDiffFile3365(_ value: OperaJSONValue3365?) -> OperaDiffFile3365? {
  guard let record = operaAsRecord3365(value),
        Set(record.keys).isSubset(of: ["path", "action", "hunks", "addedLines", "removedLines", "isSymlink", "symlinkTarget", "diffText"]),
        let path = operaString3365(record["path"]), !path.isEmpty, path.count <= 1024,
        let action = operaString3365(record["action"]),
        ["read", "create", "modify", "delete", "rename"].contains(action) else { return nil }
  guard operaIsSafeInt3365(record["hunks"] ?? .number(0)), operaIsSafeInt3365(record["addedLines"] ?? .number(0)),
        operaIsSafeInt3365(record["removedLines"] ?? .number(0)) else { return nil }
  if let isSymlink = record["isSymlink"], operaBool3365(isSymlink) == nil { return nil }
  if let symlinkTarget = record["symlinkTarget"], operaString3365(symlinkTarget) == nil || operaString3365(symlinkTarget)!.count > 1024 { return nil }
  if let diffText = record["diffText"], operaString3365(diffText) == nil || operaString3365(diffText)!.count > 262_144 { return nil }
  let symlinkTarget = record["symlinkTarget"].flatMap(operaString3365)
  let diffText = record["diffText"].flatMap(operaString3365)
  return OperaDiffFile3365(
    path: path, action: action,
    hunks: Int(operaNumber3365(record["hunks"] ?? .number(0))!),
    addedLines: Int(operaNumber3365(record["addedLines"] ?? .number(0))!),
    removedLines: Int(operaNumber3365(record["removedLines"] ?? .number(0))!),
    isSymlink: operaBool3365(record["isSymlink"]) ?? false,
    symlinkTarget: symlinkTarget, diffText: diffText)
}

private func operaParseRequest3365(_ input: OperaJSONValue3365) -> ParsedOperaRequest3365? {
  guard let record = operaAsRecord3365(input),
        Set(record.keys).isSubset(of: ["workspaceRoot", "mode", "budgetMs", "maxFiles", "maxHunks", "maxChangedLines",
                                       "allowedPathPrefixes", "protectedPaths", "protectTests", "files", "commandText", "measuredElapsedMs"]),
        let workspaceRoot = operaString3365(record["workspaceRoot"]), !workspaceRoot.isEmpty, workspaceRoot.count <= 1024,
        let filesValue = record["files"], let rawFiles = operaArray3365(filesValue), rawFiles.count <= 1000 else { return nil }
  let mode = record["mode"].flatMap(operaString3365) ?? "enforce"
  guard ["advisory", "enforce"].contains(mode) else { return nil }
  let budgetMs = record["budgetMs"].map { operaNumber3365($0) } ?? 1.0
  guard let budget = budgetMs, budget.isFinite, budget > 0, budget <= 100 else { return nil }
  guard operaIsSafeInt3365(record["maxFiles"] ?? .number(16), 1),
        operaNumber3365(record["maxFiles"] ?? .number(16))! <= 1000,
        operaIsSafeInt3365(record["maxHunks"] ?? .number(64), 1),
        operaNumber3365(record["maxHunks"] ?? .number(64))! <= 5000,
        operaIsSafeInt3365(record["maxChangedLines"] ?? .number(1500), 1),
        operaNumber3365(record["maxChangedLines"] ?? .number(1500))! <= 100_000 else { return nil }
  var allowedPrefixes: [String]? = nil
  if let raw = record["allowedPathPrefixes"] {
    guard let items = operaArray3365(raw), items.count <= 64,
          items.allSatisfy({ if let s = operaString3365($0) { return !s.isEmpty && s.count <= 512 }; return false }) else { return nil }
    allowedPrefixes = items.compactMap(operaString3365)
  }
  var protectedPaths: [String] = []
  if let raw = record["protectedPaths"] {
    guard let items = operaArray3365(raw), items.count <= 256,
          items.allSatisfy({ if let s = operaString3365($0) { return !s.isEmpty && s.count <= 512 }; return false }) else { return nil }
    protectedPaths = items.compactMap(operaString3365)
  }
  if let protectTests = record["protectTests"], operaBool3365(protectTests) == nil { return nil }
  if let commandText = record["commandText"], operaString3365(commandText) == nil || operaString3365(commandText)!.count > 32_768 { return nil }
  if let measured = record["measuredElapsedMs"], operaNumber3365(measured) == nil
      || !(operaNumber3365(measured)! >= 0 && operaNumber3365(measured)! <= 10_000) { return nil }
  let files = rawFiles.compactMap(operaParseDiffFile3365)
  guard files.count == rawFiles.count else { return nil }
  return ParsedOperaRequest3365(
    workspaceRoot: workspaceRoot, mode: mode, budgetMs: budget,
    maxFiles: Int(operaNumber3365(record["maxFiles"] ?? .number(16))!),
    maxHunks: Int(operaNumber3365(record["maxHunks"] ?? .number(64))!),
    maxChangedLines: Int(operaNumber3365(record["maxChangedLines"] ?? .number(1500))!),
    allowedPathPrefixes: allowedPrefixes, protectedPaths: protectedPaths,
    protectTests: operaBool3365(record["protectTests"]) ?? true,
    files: files,
    commandText: record["commandText"].flatMap(operaString3365),
    measuredElapsedMs: record["measuredElapsedMs"].flatMap(operaNumber3365))
}

private func operaCheckFile3365(_ file: OperaDiffFile3365, _ parsed: ParsedOperaRequest3365,
                                _ violations: inout [OperaGateViolation3365]) {
  guard let rel = operaResolveInsideRoot3365(parsed.workspaceRoot, file.path) else {
    violations.append(OperaGateViolation3365(rule: .pathEscape, detail: "path escapes workspace root or uses '..'", path: file.path))
    return
  }
  if file.isSymlink {
    let targetRel = file.symlinkTarget.flatMap { operaResolveInsideRoot3365(parsed.workspaceRoot, $0) }
    if targetRel == nil {
      violations.append(OperaGateViolation3365(rule: .symlinkEscape, detail: "symlink is uncontained or targets outside root", path: file.path))
    }
  }
  if operaIsSecretFilePath3365(file.path) || operaIsOrvletWriteProtectedPath3365(file.path) {
    violations.append(OperaGateViolation3365(rule: .secretPath, detail: "path targets secret or write-protected configuration", path: file.path))
  }
  if let prefixes = parsed.allowedPathPrefixes, !prefixes.isEmpty {
    let inScope = prefixes.contains { prefix in
      var normalized = operaNormalizePosix3365(prefix)
      if normalized.hasPrefix("./") { normalized = String(normalized.dropFirst(2)) }
      return rel.hasPrefix(normalized)
    }
    if !inScope {
      violations.append(OperaGateViolation3365(rule: .scopeExceeded, detail: "file lies outside allowed subagent prefixes", path: file.path))
    }
  }
  if file.action != "read" && operaIsProtectedPath3365(rel, parsed.protectedPaths, parsed.protectTests) {
    if file.action == "delete" || file.diffText == nil
        || operaRegexMatches3365(operaTestWeakenRe3365, file.diffText!) {
      violations.append(OperaGateViolation3365(rule: .protectedTamper, detail: "protected verifier or test mutation detected", path: file.path))
    }
  }
  if let diffText = file.diffText, let secretHit = operaContainsSecretPattern3365(diffText) {
    violations.append(OperaGateViolation3365(rule: .secretLeak, detail: secretHit, path: file.path))
  }
}

func evaluateOperaGate3365(_ request: OperaJSONValue3365) -> OperaGateVerdict3365 {
  let startMs = Date().timeIntervalSinceReferenceDate * 1000
  guard let data = operaParseRequest3365(request) else {
    return OperaGateVerdict3365(
      passed: false, blocked: true, mode: "enforce", reason: "invalid_input",
      elapsedMs: Date().timeIntervalSinceReferenceDate * 1000 - startMs, budgetMs: 1.0,
      totalFiles: 0, totalHunks: 0, totalChangedLines: 0,
      violations: [OperaGateViolation3365(rule: .invalidInput, detail: "malformed Opera gate request payload", path: nil)])
  }
  var violations: [OperaGateViolation3365] = []
  var totalHunks = 0
  var totalChangedLines = 0
  for file in data.files {
    totalHunks += file.hunks
    totalChangedLines += file.addedLines + file.removedLines
    operaCheckFile3365(file, data, &violations)
  }
  if let commandText = data.commandText, let cmdSecret = operaContainsSecretPattern3365(commandText) {
    violations.append(OperaGateViolation3365(rule: .secretLeak, detail: "command \(cmdSecret)", path: nil))
  }
  if data.files.count > data.maxFiles {
    violations.append(OperaGateViolation3365(rule: .scopeExceeded, detail: "files (\(data.files.count)) exceed maxFiles (\(data.maxFiles))", path: nil))
  }
  if totalHunks > data.maxHunks {
    violations.append(OperaGateViolation3365(rule: .scopeExceeded, detail: "hunks (\(totalHunks)) exceed maxHunks (\(data.maxHunks))", path: nil))
  }
  if totalChangedLines > data.maxChangedLines {
    violations.append(OperaGateViolation3365(rule: .scopeExceeded, detail: "changed lines (\(totalChangedLines)) exceed maxChangedLines (\(data.maxChangedLines))", path: nil))
  }
  let wallElapsedMs = Date().timeIntervalSinceReferenceDate * 1000 - startMs
  let elapsedMs = data.measuredElapsedMs.map { max(wallElapsedMs, $0) } ?? wallElapsedMs
  if elapsedMs > data.budgetMs {
    violations.append(OperaGateViolation3365(rule: .budgetExceeded, detail: String(format: "elapsed %.3f ms > budget %.3f ms", elapsedMs, data.budgetMs), path: nil))
  }
  let passed = violations.isEmpty
  return OperaGateVerdict3365(
    passed: passed, blocked: !passed && data.mode == "enforce",
    mode: data.mode, reason: passed ? "ok" : violations[0].rule.rawValue,
    elapsedMs: elapsedMs, budgetMs: data.budgetMs, totalFiles: data.files.count,
    totalHunks: totalHunks, totalChangedLines: totalChangedLines, violations: violations)
}

// MARK: - Seatbelt council profile

struct SeatbeltCouncilConfig3365: Equatable, Sendable {
  let seatId: String
  let homeDir: String
  let workspaceRoot: String
  let mode: String
  let readAllowPaths: [String]
  let writeAllowPaths: [String]
  let allowNetwork: Bool
  let runnable: Bool
}

private func operaEscapeSbplString3365(_ rawPath: String) throws -> String {
  if operaHasTraversalOrNul3365(rawPath)
      || rawPath.contains(where: { $0 == "\"" || $0 == "(" || $0 == ")" || $0 == "\\" || $0 == "\r" || $0 == "\n" }) {
    throw operaFail3365("invalid_seatbelt_path", "Unsafe SBPL path rejected: \(rawPath)")
  }
  var normalized = operaNormalizePosix3365(rawPath)
  if normalized.hasSuffix("/") { normalized = String(normalized.dropLast()) }
  return normalized.isEmpty ? "/" : normalized
}

private let operaSeatbeltRunnableRules3365: [String] = [
  "(allow process-exec*)",
  "(allow process-fork)",
  "(allow file-read-metadata)",
  #"(allow file-read* (literal "/") (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System") (subpath "/Library/Frameworks") (subpath "/Library/Preferences") (subpath "/private/etc") (subpath "/private/var/db/dyld") (subpath "/private/var/select") (subpath "/dev"))"#,
  #"(allow file-write* (literal "/dev/null") (literal "/dev/dtracehelper"))"#,
]

func buildSeatbeltCouncilProfile3365(_ config: SeatbeltCouncilConfig3365) throws -> String {
  guard operaRegexMatches3365(#"^[a-z0-9][a-z0-9._-]{0,63}$"#, config.seatId),
        !config.homeDir.isEmpty, config.homeDir.count <= 512,
        !config.workspaceRoot.isEmpty, config.workspaceRoot.count <= 512,
        config.mode == "read-only" || config.mode == "workspace-write",
        config.readAllowPaths.count <= 64, config.writeAllowPaths.count <= 32,
        config.readAllowPaths.allSatisfy({ !$0.isEmpty && $0.count <= 512 }),
        config.writeAllowPaths.allSatisfy({ !$0.isEmpty && $0.count <= 512 }) else {
    throw operaFail3365("invalid_seatbelt_config", "Invalid Seatbelt council config")
  }
  let home = try operaEscapeSbplString3365(config.homeDir)
  let workspace = try operaEscapeSbplString3365(config.workspaceRoot)
  var escapedRead: [String] = [workspace]
  for path in config.readAllowPaths { escapedRead.append(try operaEscapeSbplString3365(path)) }
  let readPaths = Array(Set(escapedRead)).sorted()
  var writePaths: [String] = []
  if config.mode != "read-only" {
    var escapedWrite: [String] = [workspace]
    for path in config.writeAllowPaths { escapedWrite.append(try operaEscapeSbplString3365(path)) }
    writePaths = Array(Set(escapedWrite)).sorted()
  }
  let denySecretSubpaths = [
    "\(home)/.ssh", "\(home)/.aws", "\(home)/.gnupg", "\(home)/Library/Keychains",
    "/Library/Keychains", "\(home)/.config/gh", "\(home)/.orvlet/v2",
  ]
  let denySecretLiterals = ["\(home)/.netrc", "\(home)/.git-credentials", "\(workspace)/.env"]
  var lines: [String] = [
    "(version 1)",
    "(deny default (with message \"orvlet-council:\(config.seatId)\"))",
    "(allow process-info* (target self))",
    "(allow sysctl-read)",
    config.allowNetwork ? "(allow network-outbound)" : "(deny network*)",
  ]
  if config.runnable { lines += operaSeatbeltRunnableRules3365 }
  lines += readPaths.map { "(allow file-read* (subpath \"\($0)\"))" }
  lines += writePaths.map { "(allow file-write* (subpath \"\($0)\"))" }
  lines += denySecretSubpaths.map { "(deny file-read* file-write* (subpath \"\($0)\"))" }
  lines += denySecretLiterals.map { "(deny file-read* file-write* (literal \"\($0)\"))" }
  lines.append(#"(deny file-read* file-write* (regex #"/\.env(\.[^/]+)?$"))"#)
  lines.append(#"(deny file-read* file-write* (regex #"\.(pem|key|p12|pfx|keystore)$"))"#)
  return lines.joined(separator: "\n") + "\n"
}

// MARK: - Council quorum

enum CouncilVerdict3365: String, Equatable, Sendable {
  case approve, reject, abstain
}

struct CouncilSeatVote3365: Equatable, Sendable {
  let seatId: String
  let blindedLabel: String
  let verdict: CouncilVerdict3365
  let confidence: Double
  let rationale: String?
}

struct CouncilQuorumRequest3365: Equatable, Sendable {
  let quorumThreshold: Int
  let enforceBlinding: Bool
  let votes: [CouncilSeatVote3365]
}

struct CouncilDissentRecord3365: Equatable, Sendable {
  let seatId: String
  let blindedLabel: String
  let verdict: CouncilVerdict3365
  let rationale: String?
}

struct CouncilQuorumResult3365: Equatable, Sendable {
  let valid: Bool
  let outcome: String
  let approveCount: Int
  let rejectCount: Int
  let abstainCount: Int
  let tieDetected: Bool
  let dissents: [CouncilDissentRecord3365]
  let auditTrail: [String]
  let error: String?
}

private func operaInvalidQuorum3365(_ error: String, _ message: String, _ a: Int, _ r: Int, _ ab: Int) -> CouncilQuorumResult3365 {
  CouncilQuorumResult3365(valid: false, outcome: "invalid", approveCount: a, rejectCount: r, abstainCount: ab,
                          tieDetected: false, dissents: [], auditTrail: [message], error: error)
}

func evaluateCouncilQuorum3365(_ request: CouncilQuorumRequest3365) -> CouncilQuorumResult3365 {
  guard request.quorumThreshold >= 1, request.quorumThreshold <= 64,
        !request.votes.isEmpty, request.votes.count <= 64,
        request.votes.allSatisfy({
          !$0.seatId.isEmpty && $0.seatId.count <= 64 && !$0.blindedLabel.isEmpty && $0.blindedLabel.count <= 64
            && $0.confidence.isFinite && $0.confidence >= 0 && $0.confidence <= 1
            && ($0.rationale == nil || $0.rationale!.count <= 2048)
        }) else {
    return operaInvalidQuorum3365("invalid_quorum_request", "invalid quorum request payload", 0, 0, 0)
  }
  var seenSeats = Set<String>()
  var seenLabels = Set<String>()
  var approveCount = 0, rejectCount = 0, abstainCount = 0
  var auditTrail: [String] = []
  for vote in request.votes {
    if seenSeats.contains(vote.seatId) {
      return operaInvalidQuorum3365("duplicate_seat_id", "duplicate seatId: \(vote.seatId)", approveCount, rejectCount, abstainCount)
    }
    if seenLabels.contains(vote.blindedLabel) {
      return operaInvalidQuorum3365("duplicate_blinded_label", "duplicate blindedLabel: \(vote.blindedLabel)", approveCount, rejectCount, abstainCount)
    }
    if request.enforceBlinding, let rationale = vote.rationale,
       rationale.lowercased().contains(vote.seatId.lowercased()) {
      return operaInvalidQuorum3365("blinding_leak", "blinding leak in rationale for \(vote.blindedLabel)", approveCount, rejectCount, abstainCount)
    }
    seenSeats.insert(vote.seatId)
    seenLabels.insert(vote.blindedLabel)
    switch vote.verdict {
    case .approve: approveCount += 1
    case .reject: rejectCount += 1
    case .abstain: abstainCount += 1
    }
    auditTrail.append("\(vote.blindedLabel):\(vote.verdict.rawValue)@\(String(format: "%.2f", vote.confidence))")
  }
  let decisiveVotes = approveCount + rejectCount
  if decisiveVotes < request.quorumThreshold {
    return CouncilQuorumResult3365(
      valid: true, outcome: "no_quorum", approveCount: approveCount, rejectCount: rejectCount,
      abstainCount: abstainCount, tieDetected: false, dissents: [],
      auditTrail: auditTrail + ["decisive=\(decisiveVotes) < quorum=\(request.quorumThreshold)"], error: nil)
  }
  let tieDetected = approveCount == rejectCount
  let outcome = tieDetected ? "tie" : approveCount > rejectCount ? "approved" : "rejected"
  let winning: CouncilVerdict3365? = outcome == "approved" ? .approve : outcome == "rejected" ? .reject : nil
  let dissents = request.votes.filter { $0.verdict != .abstain && (winning == nil || $0.verdict != winning) }
    .map { CouncilDissentRecord3365(seatId: $0.seatId, blindedLabel: $0.blindedLabel, verdict: $0.verdict, rationale: $0.rationale) }
  return CouncilQuorumResult3365(
    valid: true, outcome: outcome, approveCount: approveCount, rejectCount: rejectCount,
    abstainCount: abstainCount, tieDetected: tieDetected, dissents: dissents, auditTrail: auditTrail, error: nil)
}
