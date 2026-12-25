// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// One search hit the research mode may fetch.
struct EngineAPIResearchHit: Sendable, Equatable {
  let title: String
  let url: URL
  let snippet: String
}

/// Search and page fetching for server-side research (specs/orvlet-engine.md, row 2021). Only
/// http/https URLs that resolve to public addresses are read, and every redirect is checked again.
final class EngineAPIResearchTransport: @unchecked Sendable {
  static let maximumBytes = 256 * 1024

  private let allowLoopbackForTesting: Bool
  private let session: URLSession

  init(allowLoopbackForTesting: Bool) {
    self.allowLoopbackForTesting = allowLoopbackForTesting
    let configuration = URLSessionConfiguration.ephemeral
    configuration.timeoutIntervalForRequest = 8
    configuration.timeoutIntervalForResource = 20
    configuration.httpMaximumConnectionsPerHost = 2
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    session = URLSession(configuration: configuration,
      delegate: EngineAPIResearchRedirectGuard(allowLoopbackForTesting: allowLoopbackForTesting), delegateQueue: nil)
  }

  deinit { session.invalidateAndCancel() }

  /// SearXNG's JSON API (`GET {endpoint}/search?q=…&format=json`). No other provider is claimed.
  func search(endpoint: String, query: String, maximum: Int) async throws -> [EngineAPIResearchHit] {
    guard var components = URLComponents(string: endpoint) else { throw EngineAPIResearchFailure.invalidProvider }
    components.path = components.path.hasSuffix("/") ? components.path + "search" : components.path + "/search"
    components.queryItems = [URLQueryItem(name: "q", value: query), URLQueryItem(name: "format", value: "json")]
    guard let url = components.url else { throw EngineAPIResearchFailure.invalidProvider }
    try EngineAPIResearchAddressGuard.check(url, allowLoopback: allowLoopbackForTesting)
    let data = try await read(url)
    guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let results = object["results"] as? [[String: Any]] else { throw EngineAPIResearchFailure.provider }
    var hits: [EngineAPIResearchHit] = []
    for result in results {
      guard hits.count < maximum, let link = result["url"] as? String, let url = URL(string: link),
        url.scheme == "http" || url.scheme == "https" else { continue }
      hits.append(EngineAPIResearchHit(title: result["title"] as? String ?? "", url: url,
        snippet: result["content"] as? String ?? ""))
    }
    return hits
  }

  /// The visible text of a page, with scripts, styles, comments and tags removed.
  func fetchText(_ url: URL) async throws -> String {
    try EngineAPIResearchAddressGuard.check(url, allowLoopback: allowLoopbackForTesting)
    let data = try await read(url)
    return EngineAPIResearchText.visibleText(String(decoding: data, as: UTF8.self))
  }

  private func read(_ url: URL) async throws -> Data {
    var request = URLRequest(url: url)
    request.setValue("OrvletEngineResearch/1.0", forHTTPHeaderField: "User-Agent")
    request.setValue("text/html,application/json;q=0.9,text/plain;q=0.8", forHTTPHeaderField: "Accept")
    let (data, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
      throw EngineAPIResearchFailure.fetch
    }
    guard data.count <= Self.maximumBytes else { throw EngineAPIResearchFailure.fetch }
    return data
  }
}

final class EngineAPIResearchRedirectGuard: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  private let allowLoopbackForTesting: Bool
  init(allowLoopbackForTesting: Bool) { self.allowLoopbackForTesting = allowLoopbackForTesting }

  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    guard let url = request.url,
      (try? EngineAPIResearchAddressGuard.check(url, allowLoopback: allowLoopbackForTesting)) != nil else {
      completionHandler(nil)
      return
    }
    completionHandler(request)
  }
}

enum EngineAPIResearchFailure: Error, CustomStringConvertible {
  case disabled
  case invalidProvider
  case refusedAddress
  case provider
  case fetch

  var description: String {
    switch self {
    case .disabled: "Server-side research is off."
    case .invalidProvider: "The research search provider is not configured. Choose SearXNG and its URL in settings."
    case .refusedAddress: "The research URL is not a public address; it was not read."
    case .provider: "The research search provider did not return usable results."
    case .fetch: "A research page could not be read."
    }
  }
}

/// Refuses every address that is not public: loopback, private, link-local, CGNAT, multicast and
/// documentation ranges, in IPv4 and IPv6, including IPv4-mapped IPv6. Loopback is allowed only for
/// the test fixture (`ORVLET_ENGINE_RESEARCH_ALLOW_LOOPBACK=1` is read by the test, never production).
enum EngineAPIResearchAddressGuard {
  static func check(_ url: URL, allowLoopback: Bool) throws {
    guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
      let host = url.host, !host.isEmpty, url.user == nil, url.password == nil else {
      throw EngineAPIResearchFailure.refusedAddress
    }
    let lowered = host.lowercased()
    guard lowered != "localhost", !lowered.hasSuffix(".local"), !lowered.hasSuffix(".internal") else {
      throw EngineAPIResearchFailure.refusedAddress
    }
    var addresses: [String] = []
    var hint = addrinfo(ai_flags: AI_ADDRCONFIG, ai_family: AF_UNSPEC, ai_socktype: SOCK_STREAM,
      ai_protocol: 0, ai_addrlen: 0, ai_canonname: nil, ai_addr: nil, ai_next: nil)
    var result: UnsafeMutablePointer<addrinfo>?
    guard getaddrinfo(host, nil, &hint, &result) == 0, let first = result else {
      throw EngineAPIResearchFailure.refusedAddress
    }
    defer { freeaddrinfo(first) }
    var cursor: UnsafeMutablePointer<addrinfo>? = first
    while let entry = cursor {
      if let address = entry.pointee.ai_addr {
        var text = [CChar](repeating: 0, count: Int(NI_MAXHOST))
        if getnameinfo(address, entry.pointee.ai_addrlen, &text, socklen_t(text.count), nil, 0, NI_NUMERICHOST) == 0 {
          addresses.append(String(cString: text))
        }
      }
      cursor = entry.pointee.ai_next
    }
    guard !addresses.isEmpty else { throw EngineAPIResearchFailure.refusedAddress }
    for address in addresses where !isPublic(address, allowLoopback: allowLoopback) {
      throw EngineAPIResearchFailure.refusedAddress
    }
  }

  static func isPublic(_ address: String, allowLoopback: Bool) -> Bool {
    if allowLoopback && (address == "127.0.0.1" || address == "::1") { return true }
    if address.contains(":") { return isPublicIPv6(address, allowLoopback: allowLoopback) }
    let parts = address.split(separator: ".").compactMap { UInt8($0) }
    guard parts.count == 4 else { return false }
    let a = parts[0], b = parts[1]
    if a == 0 || a == 10 || a == 127 || a >= 224 { return false }
    if a == 169 && b == 254 { return false }
    if a == 172 && (16...31).contains(b) { return false }
    if a == 192 && b == 168 { return false }
    if a == 100 && (64...127).contains(b) { return false }
    if a == 198 && (18...19).contains(b) { return false }
    if a == 192 && b == 0 { return false }
    if a == 198 && b == 51 { return false }
    if a == 203 && b == 0 { return false }
    return true
  }

  private static func isPublicIPv6(_ address: String, allowLoopback: Bool) -> Bool {
    var bytes = [UInt8](repeating: 0, count: 16)
    let text = address.split(separator: "%").first.map(String.init) ?? address
    guard inet_pton(AF_INET6, text, &bytes) == 1 else { return false }
    if bytes[0] == 0xfe && (bytes[1] & 0xc0) == 0x80 || bytes[0] & 0xfe == 0xfc || bytes[0] == 0xff { return false }
    if bytes.allSatisfy({ $0 == 0 }) { return false }
    if bytes[0...14].allSatisfy({ $0 == 0 }) && bytes[15] == 1 { return allowLoopback }
    // IPv4-mapped (::ffff:a.b.c.d): apply the IPv4 rules to the last four bytes.
    if bytes[0...9].allSatisfy({ $0 == 0 }) && bytes[10] == 0xff && bytes[11] == 0xff {
      return isPublic("\(bytes[12]).\(bytes[13]).\(bytes[14]).\(bytes[15])", allowLoopback: allowLoopback)
    }
    return true
  }
}
