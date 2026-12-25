// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of rows 3384/3388 (web-search bridge, SSRF page-fetch
// planning, live local-model switching, Claude session environment and the
// prefix-restore queue) in
// `packages/shared/src/wave-a/websearch-bridge-and-live-switch.ts`.
// No networking or I/O: resolver observations are supplied by the host.

import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

private func fail3384(_ message: String) -> CoreFailure {
  CoreFailure(code: "invalid_websearch_bridge", message: message)
}

private func isId3384(_ value: String) -> Bool {
  !value.isEmpty && value.count <= 256 && value.allSatisfy {
    $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-"
  }
}

private func isDomainPattern3384(_ value: String) -> Bool {
  guard value.count <= 253 else { return false }
  let body = value.hasPrefix("*.") ? String(value.dropFirst(2)) : value
  let labels = body.split(separator: ".", omittingEmptySubsequences: false)
  guard labels.count >= 2 else { return false }
  return labels.allSatisfy { label in
    !label.isEmpty && label.count <= 63 && (label.first!.isLetter || label.first!.isNumber) && (label.last!.isLetter || label.last!.isNumber) &&
      label.allSatisfy { ($0.isLetter || $0.isNumber) || $0 == "-" }
  }
}

private func isLoopbackHostname3384(_ raw: String) -> Bool {
  var normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  if normalized.hasPrefix("[") { normalized.removeFirst() }
  if normalized.hasSuffix("]") { normalized.removeLast() }
  if normalized.hasSuffix(".") { normalized.removeLast() }
  if normalized.isEmpty { return false }
  if normalized == "localhost" || normalized.hasSuffix(".localhost") { return true }
  if normalized == "::1" || normalized == "0:0:0:0:0:0:0:1" { return true }
  let parts = normalized.split(separator: ".", omittingEmptySubsequences: false)
  guard parts.count == 4, parts[0].hasPrefix("127") else { return false }
  return parts.allSatisfy { part in
    guard let value = Int(part), (0...255).contains(value) else { return false }
    return part == String(value) || (part.count > 1 && part.hasPrefix("0") == false)
  }
}

private func parseHttpUrl3384(_ raw: String) throws -> URLComponents {
  guard let components = URLComponents(string: raw), let scheme = components.scheme?.lowercased(),
        scheme == "http" || scheme == "https", components.host != nil,
        components.user == nil, components.password == nil else {
    throw fail3384("Expected a credential-free HTTP URL.")
  }
  return components
}

private func httpUrlHref3384(_ raw: String) throws -> String {
  let components = try parseHttpUrl3384(raw)
  guard let url = components.url else { throw fail3384("Invalid web URL.") }
  return url.absoluteString
}

enum WebSearchBackend3384: String, Equatable, Sendable {
  case searxng, brave, tavily, exa, kagi, duckduckgo, provider
}

struct SearchPolicy3384: Equatable, Sendable {
  let localModel: Bool
  let optedIn: Bool
  let airGapped: Bool
  let backend: WebSearchBackend3384
}

struct SearchDeclaration3384: Equatable, Sendable {
  let maxUses: Int?
  let allowedDomains: [String]?
  let blockedDomains: [String]?
}

private func validPolicy3384(_ policy: SearchPolicy3384) -> Bool {
  policy.localModel && policy.optedIn && !policy.airGapped
}

private func validDeclaration3384(_ declaration: SearchDeclaration3384) -> Bool {
  if let maxUses = declaration.maxUses, maxUses < 1 { return false }
  for domains in [declaration.allowedDomains, declaration.blockedDomains] {
    if let domains, domains.isEmpty || domains.count > 100 || !domains.allSatisfy(isDomainPattern3384) {
      return false
    }
  }
  return !(declaration.allowedDomains != nil && declaration.blockedDomains != nil)
}

struct SearchUse3384: Equatable, Sendable {
  let type: String
  let name: String
  let id: String
  let query: String
}

struct SearchRequest3384: Equatable, Sendable {
  let id: String
  let backend: WebSearchBackend3384
  let name: String
  let query: String
  let allowedDomains: [String]?
  let blockedDomains: [String]?
  let serverUse: SearchUse3384
}

final class LocalWebSearchTool3384 {
  let toolName = "web_search"
  let toolDescription = "Search using the configured web search backend."
  private let initialBackend: WebSearchBackend3384
  private let limits: SearchDeclaration3384
  private var seen: Set<String> = []

  init(policy: SearchPolicy3384, declaration: SearchDeclaration3384) throws {
    guard validPolicy3384(policy), validDeclaration3384(declaration) else {
      throw fail3384("Invalid web search policy or declaration.")
    }
    initialBackend = policy.backend
    limits = declaration
  }

  func admit(currentPolicy: SearchPolicy3384, use: SearchUse3384) throws -> SearchRequest3384 {
    guard validPolicy3384(currentPolicy), (use.type == "tool_use" || use.type == "server_tool_use"),
          use.name == "web_search", isId3384(use.id), !use.query.isEmpty, use.query.count <= 4096,
          use.query == use.query.trimmingCharacters(in: .whitespacesAndNewlines) else {
      throw fail3384("Invalid web search use.")
    }
    guard currentPolicy.backend == initialBackend, !seen.contains(use.id),
          seen.count < (limits.maxUses ?? 8) else {
      throw fail3384("Search backend changed, call repeated or request budget exhausted.")
    }
    seen.insert(use.id)
    return .init(id: use.id, backend: currentPolicy.backend, name: "WebSearch", query: use.query,
                 allowedDomains: limits.allowedDomains, blockedDomains: limits.blockedDomains,
                 serverUse: .init(type: "server_tool_use", name: use.name, id: use.id, query: use.query))
  }
}

struct SearchResultItem3384: Equatable, Sendable {
  let url: String
  let title: String?
  let snippet: String?
  let pageAge: String?
}

struct SearchOutput3384: Equatable, Sendable {
  let query: String
  let results: [SearchResultItem3384]
}

struct WebSearchResultContent3384: Equatable, Sendable {
  let type: String
  let url: String
  let title: String
  let pageAge: String?
  let encryptedContent: String
}

struct TranslatedWebSearch3384: Sendable {
  let serverResult: (type: String, toolUseId: String, content: [WebSearchResultContent3384])
  let modelResult: (type: String, toolUseId: String, content: String)
}

private func isIpHost3384(_ host: String) -> Bool {
  host.hasPrefix("[") && host.hasSuffix("]") ||
    host.split(separator: ".", omittingEmptySubsequences: false).count == 4 &&
    host.split(separator: ".", omittingEmptySubsequences: false).allSatisfy {
      guard let value = Int($0), (0...255).contains(value) else { return false }
      return true
    }
}

private func parseDomainPattern3384(_ raw: String) -> (kind: String, host: String, subdomainsOnly: Bool)? {
  var input = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  guard !input.isEmpty, input.count <= 506, !input.contains(where: { $0.isWhitespace }) else { return nil }
  if let schemeRange = input.range(of: "^[a-z][a-z0-9+.-]*://", options: .regularExpression) {
    input = String(input[schemeRange.upperBound...])
  }
  let cut = input.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) ?? input.endIndex
  let beforeCut = String(input[..<cut])
  if let at = beforeCut.lastIndex(of: "@") { input = String(beforeCut[beforeCut.index(after: at)...]) }
  else { input = beforeCut }
  var subdomainsOnly = false
  if input.hasPrefix("*.") { subdomainsOnly = true; input = String(input.dropFirst(2)) }
  if input.contains("*") { return nil }
  if !input.hasPrefix("[") && input.components(separatedBy: ":").count >= 3 { input = "[\(input)]" }
  guard let host = webPolicyHostOf3384("http://\(input)/") else { return nil }
  guard host.count <= 253 else { return nil }
  if isIpHost3384(host) {
    if subdomainsOnly { return nil }
    return (kind: "ip", host: host, subdomainsOnly: false)
  }
  return (kind: "domain", host: host, subdomainsOnly: subdomainsOnly)
}

private func webPolicyHostOf3384(_ raw: String) -> String? {
  guard let components = URLComponents(string: raw), let scheme = components.scheme?.lowercased(),
        scheme == "http" || scheme == "https", let host = components.host, !host.isEmpty else { return nil }
  var trimmed = host.lowercased()
  if trimmed.hasSuffix(".") { trimmed.removeLast() }
  return trimmed.isEmpty ? nil : trimmed
}

private func patternMatches3384(_ pattern: (kind: String, host: String, subdomainsOnly: Bool), host: String) -> Bool {
  if pattern.kind == "ip" { return host == pattern.host }
  if isIpHost3384(host) { return false }
  if host == pattern.host { return !pattern.subdomainsOnly }
  return host.hasSuffix(".\(pattern.host)")
}

private func findDomainMatch3384(_ patterns: [String], host: String) -> Bool {
  patterns.contains { raw in
    guard let parsed = parseDomainPattern3384(raw) else { return false }
    return patternMatches3384(parsed, host: host)
  }
}

private func domainPolicyAllows3384(allowed: [String], blocked: [String], url: String) -> Bool {
  guard let host = webPolicyHostOf3384(url) else { return true }
  if findDomainMatch3384(blocked, host: host) { return false }
  if !allowed.isEmpty && !findDomainMatch3384(allowed, host: host) { return false }
  if isIpHost3384(host) && !findDomainMatch3384(allowed, host: host) { return false }
  return true
}

func translateWebSearchResponse3384(
  request: SearchRequest3384, toolUseId: String, output: SearchOutput3384,
  sealLocalContent: (SearchResultItem3384) -> String
) throws -> TranslatedWebSearch3384 {
  guard request.id == toolUseId else { throw fail3384("Search result belongs to another tool call.") }
  guard output.results.count <= 100,
        (output.results.allSatisfy { $0.url.count <= 8192 && ($0.title == nil || $0.title!.count <= 2048) &&
          ($0.snippet == nil || $0.snippet!.count <= 32768) && ($0.pageAge == nil || $0.pageAge!.count <= 256) }) else {
    throw fail3384("Invalid web search output.")
  }
  guard output.query == request.query else { throw fail3384("Search query mismatch.") }
  let results = output.results.filter { item in
    (try? httpUrlHref3384(item.url)) != nil &&
      domainPolicyAllows3384(allowed: request.allowedDomains ?? [], blocked: request.blockedDomains ?? [], url: item.url)
  }
  var content: [WebSearchResultContent3384] = []
  for item in results {
    let sealed = sealLocalContent(item)
    guard !sealed.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      throw fail3384("Missing locally sealed search result.")
    }
    content.append(.init(type: "web_search_result", url: try httpUrlHref3384(item.url),
                         title: item.title ?? item.url, pageAge: item.pageAge, encryptedContent: sealed))
  }
  return .init(
    serverResult: (type: "web_search_tool_result", toolUseId: request.id, content: content),
    modelResult: (type: "tool_result", toolUseId: request.id, content: String(describing: results)))
}

private func parseIpBytes3384(_ raw: String) -> [UInt8]? {
  var v4 = in_addr()
  if inet_pton(AF_INET, raw, &v4) == 1 {
    return withUnsafeBytes(of: v4.s_addr) { Array($0) }
  }
  var v6 = in6_addr()
  if inet_pton(AF_INET6, raw, &v6) == 1 {
    return withUnsafeBytes(of: v6) { Array($0) }
  }
  return nil
}

private func isIp3384(_ raw: String) -> Int {
  var v4 = in_addr()
  if inet_pton(AF_INET, raw, &v4) == 1 { return 4 }
  var v6 = in6_addr()
  if inet_pton(AF_INET6, raw, &v6) == 1 { return 6 }
  return 0
}

private func subnetContains3384(_ network: String, prefix: Int, address: [UInt8]) -> Bool {
  guard let base = parseIpBytes3384(network), base.count == address.count else { return false }
  let fullBytes = prefix / 8
  let remainingBits = prefix % 8
  for index in 0..<fullBytes where base[index] != address[index] { return false }
  if remainingBits > 0, fullBytes < address.count {
    let mask = UInt8(0xff) << (8 - remainingBits)
    if (base[fullBytes] & mask) != (address[fullBytes] & mask) { return false }
  }
  return true
}

private let blockedV4Subnets3384: [(String, Int)] = [
  ("0.0.0.0", 8), ("10.0.0.0", 8), ("100.64.0.0", 10), ("127.0.0.0", 8),
  ("169.254.0.0", 16), ("172.16.0.0", 12), ("192.0.0.0", 24), ("192.0.2.0", 24),
  ("192.88.99.0", 24), ("192.168.0.0", 16), ("198.51.100.0", 24), ("203.0.113.0", 24),
  ("224.0.0.0", 4), ("240.0.0.0", 4), ("168.63.129.16", 32),
]
private let blockedV6Subnets3384: [(String, Int)] = [
  ("2001::", 23), ("2001:db8::", 32), ("2002::", 16), ("3fff::", 20),
]

private func normalizeAddress3384(_ raw: String) throws -> String {
  if isIp3384(raw) == 4 { return raw }
  guard isIp3384(raw) == 6, !raw.contains("%") else { throw fail3384("Invalid resolver address.") }
  guard let bytes = parseIpBytes3384(raw) else { throw fail3384("Invalid resolver address.") }
  if bytes[0] == 0, bytes[1] == 0, bytes[2] == 0, bytes[3] == 0, bytes[4] == 0, bytes[5] == 0,
     bytes[6] == 0xff, bytes[7] == 0xff {
    return [bytes[8], bytes[9], bytes[10], bytes[11]].map(String.init).joined(separator: ".")
  }
  return raw
}

private func classifyAddress3384(_ address: String) -> String {
  if address.hasPrefix("198.18.") || address.hasPrefix("198.19.") { return "fake" }
  if isIp3384(address) == 4 {
    guard let bytes = parseIpBytes3384(address) else { return "blocked" }
    return blockedV4Subnets3384.contains { subnetContains3384($0.0, prefix: $0.1, address: bytes) }
      ? "blocked" : "public"
  }
  guard let bytes = parseIpBytes3384(address) else { return "blocked" }
  let firstGroup = (Int(bytes[0]) << 8) | Int(bytes[1])
  let publicRange = (0x2000...0x3fff).contains(firstGroup)
  let blocked = blockedV6Subnets3384.contains { subnetContains3384($0.0, prefix: $0.1, address: bytes) }
  return publicRange && !blocked ? "public" : "blocked"
}

struct FakeIpMapping3384: Equatable, Sendable {
  let proxyId: String
  let hostname: String
  let fakeAddresses: [String]
  let enforcesPublicUpstream: Bool
}

enum PageFetchPlan3384: Equatable, Sendable {
  case direct(url: String, pinnedAddresses: [String])
  case proxy(url: String, proxyId: String)
}

func planPageFetch3384(raw: String, hostname: String, addresses: [String],
                       proxy: FakeIpMapping3384? = nil) throws -> PageFetchPlan3384 {
  let components = try parseHttpUrl3384(raw)
  var host = (components.host ?? "").lowercased()
  if host.hasSuffix(".") { host.removeLast() }
  var expectedHost = hostname.lowercased()
  if expectedHost.hasSuffix(".") { expectedHost.removeLast() }
  guard host == expectedHost else { throw fail3384("DNS owner mismatch.") }
  let literal = isIp3384(host) > 0
  if !literal {
    let labels = host.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
    guard host.contains("."), host.count <= 253,
          labels.allSatisfy { label in
            !label.isEmpty && label.count <= 63 && (label.first!.isLetter || label.first!.isNumber) && (label.last!.isLetter || label.last!.isNumber) &&
              label.allSatisfy { ($0.isLetter || $0.isNumber) || $0 == "-" }
          },
          !["localhost", "local", "internal", "localdomain", "lan", "home.arpa"].contains(where: { host.hasSuffix(".\($0)") || host == $0 }) else {
      throw fail3384("A public host is required.")
    }
  }
  var normalized: [String] = []
  for address in addresses {
    let value = try normalizeAddress3384(address)
    if !normalized.contains(value) { normalized.append(value) }
  }
  guard !normalized.isEmpty else { throw fail3384("Unbound address resolution.") }
  if literal {
    let expected = try normalizeAddress3384(host)
    guard normalized.count == 1, normalized[0] == expected else {
      throw fail3384("Unbound address resolution.")
    }
  }
  let kinds = Set(normalized.map(classifyAddress3384))
  if kinds == ["public"] {
    return .direct(url: try httpUrlHref3384(raw), pinnedAddresses: normalized)
  }
  if !literal, kinds == ["fake"], let proxy, proxy.enforcesPublicUpstream,
     proxy.hostname == host, !proxy.proxyId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
    var mapped: [String] = []
    for address in proxy.fakeAddresses {
      let value = try normalizeAddress3384(address)
      if !mapped.contains(value) { mapped.append(value) }
    }
    if mapped.count == normalized.count && normalized.allSatisfy({ mapped.contains($0) }) {
      return .proxy(url: try httpUrlHref3384(raw), proxyId: proxy.proxyId)
    }
  }
  throw fail3384("Page destination is ineligible for public egress.")
}

private func validModelId3384(_ value: String) -> Bool {
  let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
  guard trimmed == value, !trimmed.isEmpty, trimmed.count <= 200, !trimmed.hasPrefix("-") else { return false }
  return !trimmed.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7f }
}

private func normalizeAgentLauncherEndpoint3384(_ baseUrl: String) throws -> String {
  let trimmed = baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
  guard let components = URLComponents(string: trimmed), let scheme = components.scheme?.lowercased(),
        scheme == "http" || scheme == "https", components.host != nil,
        components.user == nil, components.password == nil,
        components.query == nil, components.fragment == nil else {
    throw fail3384("The endpoint must be an http or https URL without credentials, query or fragment.")
  }
  guard isLoopbackHostname3384(components.host ?? "") else {
    throw fail3384("Agent launchers only use a model on this Mac or the local network.")
  }
  var path = components.path
  while path.hasSuffix("/") { path.removeLast() }
  let origin = "\(scheme)://\(components.host ?? "")" + (components.port.map { ":\($0)" } ?? "")
  return origin + path
}

private func isValidHeaderName3384(_ name: String) -> Bool {
  !name.isEmpty && name.unicodeScalars.allSatisfy {
    Character(String($0)).isLetter || Character(String($0)).isNumber ||
      "!#$%&'*+-.^_`|~".unicodeScalars.contains($0)
  }
}

private func isValidHeaderValue3384(_ value: String) -> Bool {
  value.unicodeScalars.allSatisfy { $0 == "\t" || $0.value >= 0x20 && $0.value != 0x7f }
}

struct LocalModelTarget3384: Equatable, Sendable {
  let modelId: String
  let endpoint: String
  let headers: [String: String]
}

struct ModelRouteSnapshot3384: Equatable, Sendable {
  let modelId: String
  let endpoint: String
  let headers: [String: String]
  let revision: Int
}

struct ModelSwitch3384: Equatable, Sendable {
  let alias: String
  let modelId: String
  let revision: Int
}

private func snapshotRoute3384(_ target: LocalModelTarget3384, revision: Int) throws -> ModelRouteSnapshot3384 {
  guard validModelId3384(target.modelId) else { throw fail3384("Invalid model id.") }
  let endpoint = try normalizeAgentLauncherEndpoint3384(target.endpoint)
  var headers: [String: String] = [:]
  for (key, value) in target.headers.sorted(by: { $0.key < $1.key }) {
    let name = key.lowercased()
    guard isValidHeaderName3384(name), isValidHeaderValue3384(value) else {
      throw fail3384("Invalid model route header.")
    }
    let transportOwned = ["host", "connection", "content-length", "transfer-encoding", "upgrade",
                          "expect", "te", "trailer"].contains(name) || name.hasPrefix("proxy-")
    guard headers[name] == nil, !transportOwned else {
      throw fail3384("Ambiguous or transport-owned route header.")
    }
    headers[name] = value
  }
  return .init(modelId: target.modelId, endpoint: endpoint, headers: headers, revision: revision)
}

final class LiveLocalModelRoute3384 {
  let alias = "orvlet-local"
  private var active: ModelRouteSnapshot3384
  private let catalog: Set<String>

  init(initial: LocalModelTarget3384, alternatives: [LocalModelTarget3384] = []) throws {
    active = try snapshotRoute3384(initial, revision: 0)
    var entries: Set<String> = []
    for target in [initial] + alternatives {
      guard validModelId3384(target.modelId) else { throw fail3384("Invalid model id.") }
      entries.insert("\(target.modelId)\u{1}\(try normalizeAgentLauncherEndpoint3384(target.endpoint))")
    }
    catalog = entries
  }

  func beginTurn(alias: String) throws -> ModelRouteSnapshot3384 {
    guard alias == self.alias else { throw fail3384("Unknown local model alias.") }
    return active
  }

  func switchTo(_ target: LocalModelTarget3384, expectedRevision: Int) throws -> ModelSwitch3384 {
    guard expectedRevision == active.revision else { throw fail3384("Stale model switch.") }
    let next = try snapshotRoute3384(target, revision: expectedRevision + 1)
    guard catalog.contains("\(next.modelId)\u{1}\(next.endpoint)") else {
      throw fail3384("Model destination is absent from the local catalog.")
    }
    active = next
    return .init(alias: alias, modelId: next.modelId, revision: next.revision)
  }
}

func claudeSessionEnvironment3384(_ env: [String: String?], localClaudeCode: Bool) -> [String: String?] {
  var result = env
  if localClaudeCode {
    result["CLAUDE_CODE_AUTO_MODE_SERVER"] = "0"
    result["CLAUDE_CODE_ATTRIBUTION_HEADER"] = "0"
  }
  return result
}

final class RestoreLease3384: Equatable, Sendable {
  let job: String
  let stream: String
  init(job: String, stream: String) { self.job = job; self.stream = stream }
  static func == (lhs: RestoreLease3384, rhs: RestoreLease3384) -> Bool { lhs === rhs }
}

final class PrefixRestoreQueue3384 {
  private let stream: String
  private var waiting: [RestoreLease3384] = []
  private var owner: RestoreLease3384?
  private var phase: String = "reconstruct"

  init(targetStream: String) throws {
    guard !targetStream.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          targetStream.trimmingCharacters(in: .whitespacesAndNewlines) == targetStream,
          targetStream != "default" else {
      throw fail3384("An explicit target execution stream is required.")
    }
    stream = targetStream
  }

  func enqueue(job: String) throws -> RestoreLease3384 {
    guard !job.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          owner?.job != job, !waiting.contains(where: { $0.job == job }) else {
      throw fail3384("Invalid or duplicate restore job.")
    }
    let lease = RestoreLease3384(job: job, stream: stream)
    waiting.append(lease)
    return lease
  }

  func acquire(stream: String) throws -> RestoreLease3384? {
    guard stream == self.stream else { throw fail3384("Wrong restore stream.") }
    if owner != nil { return nil }
    owner = waiting.first
    waiting.removeFirst()
    phase = "reconstruct"
    return owner
  }

  func acknowledge(lease: RestoreLease3384, stream: String, phase: String) throws {
    guard owner === lease, stream == self.stream, self.phase == phase,
          phase == "reconstruct" || phase == "bind" else {
      throw fail3384("Stale or out-of-order prefix restore.")
    }
    if phase == "bind" { owner = nil } else { self.phase = "bind" }
  }

  func cancelAfterDrain(lease: RestoreLease3384) -> Bool {
    if owner === lease { owner = nil; return true }
    guard let index = waiting.firstIndex(where: { $0 === lease }) else { return false }
    waiting.remove(at: index)
    return true
  }
}
