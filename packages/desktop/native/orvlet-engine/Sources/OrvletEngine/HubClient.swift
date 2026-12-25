// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: taken from the earlier project's HubDownloadClient.swift (resumable ranged
// downloads, 200-instead-of-206 restart, Content-Range totals, X-Linked-Etag from the redirect);
// rewritten around one ephemeral URLSession with Orvlet's proxy and certificate settings and a
// delegate that writes chunks to disk as they arrive.

import Foundation
import Security

/// Network settings Main passes in `hello` (Settings → Privacy & network).
struct HubNetworkOptions: Codable, Sendable, Equatable {
  /// `http://host:port`, `https://host:port`, `socks5://host:port` or `host:port`.
  var httpProxy: String?
  /// Comma-separated hosts or suffixes that bypass the proxy.
  var noProxy: String?
  /// A PEM file with extra trusted root certificates.
  var caCertificatePath: String?
  /// A Hugging Face mirror that serves file bytes (row 2464): `https://host[/prefix]`, or `http://` on this Mac for tests.
  var huggingFaceMirror: String?

  /// The mirror as a base URL, or nil when none is set or the value is not safe: HTTPS (HTTP only for loopback), a host, no
  /// credentials, query or fragment.
  static func mirrorURL(_ value: String?) -> URL? {
    guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty,
      let parts = URLComponents(string: value), let host = parts.host, !host.isEmpty,
      parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil else { return nil }
    let loopback = ["127.0.0.1", "localhost", "::1"].contains(host)
    guard parts.scheme == "https" || (parts.scheme == "http" && loopback) else { return nil }
    return parts.url
  }
}

/// The engine's only network client (specs/orvlet-engine.md, "Model library, Browse and
/// Downloads"): requests reach the selected source and HTTPS hosts it redirects file
/// downloads to, with no cookies, no cache and no identifying headers.
final class HubClient: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
  let base: URL
  let source: ModelHubSource
  private let anchors: [SecCertificate]
  private var session: URLSession!

  init(base: URL? = nil, source: ModelHubSource = .huggingface, network: HubNetworkOptions = HubNetworkOptions(),
    userAgent: String = "Orvlet-Engine/\(OrvletEngineMain.version)") {
    self.base = base ?? source.defaultBaseURL
    self.source = source
    anchors = Self.certificates(atPath: network.caCertificatePath)
    super.init()
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpCookieAcceptPolicy = .never
    configuration.httpShouldSetCookies = false
    configuration.urlCache = nil
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    configuration.timeoutIntervalForRequest = 60
    configuration.httpAdditionalHeaders = ["User-Agent": userAgent]
    if let proxy = Self.proxyDictionary(network) { configuration.connectionProxyDictionary = proxy }
    session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
  }

  func invalidate() { session.invalidateAndCancel() }

  // MARK: URLs

  /// `base/<path components>` with each component percent-encoded.
  func url(_ components: [String], query: [URLQueryItem] = []) -> URL {
    var url = base
    for component in components { url.appendPathComponent(component) }
    guard !query.isEmpty, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
    parts.queryItems = query
    return parts.url ?? url
  }

  /// The download URL of one file at an immutable commit.
  func fileURL(repository: String, revision: String, path: String) -> URL {
    if source == .modelscope {
      return url(["api", "v1", "models"] + repository.split(separator: "/").map(String.init) + ["repo"], query: [
        URLQueryItem(name: "Revision", value: revision),
        URLQueryItem(name: "FilePath", value: path),
      ])
    }
    return url(repository.split(separator: "/").map(String.init) + ["resolve", revision] + path.split(separator: "/").map(String.init))
  }

  /// The ModelScope legacy Hub file tree, pinned to one immutable repository revision.
  func repoFilesURL(repository: String, revision: String) -> URL {
    url(["api", "v1", "models"] + repository.split(separator: "/").map(String.init) + ["repo", "files"], query: [
      URLQueryItem(name: "Revision", value: revision),
      URLQueryItem(name: "Recursive", value: "True"),
    ])
  }

  // MARK: Small requests

  /// GETs `url` and returns the body, at most `maximumBytes`. Non-2xx statuses become failures a
  /// person can act on.
  func data(_ url: URL, maximumBytes: Int) async throws -> Data {
    var request = URLRequest(url: url, timeoutInterval: 30)
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    // The async API delivers the server-trust challenge (extra trusted roots) only to a delegate
    // passed with the request; without it the session delegate is never asked.
    let (bytes, response) = try await session.bytes(for: request, delegate: self)
    guard let http = response as? HTTPURLResponse else { throw Self.failure("\(source.displayName) returned no HTTP response.") }
    guard (200..<300).contains(http.statusCode) else {
      bytes.task.cancel()
      throw Self.statusFailure(http.statusCode, source: source.displayName)
    }
    if http.expectedContentLength > Int64(maximumBytes) {
      bytes.task.cancel()
      throw Self.failure("\(source.displayName) returned more data than expected.")
    }
    var data = Data()
    var chunk = Data()
    chunk.reserveCapacity(64 * 1024)
    for try await byte in bytes {
      chunk.append(byte)
      if chunk.count >= 64 * 1024 {
        data.append(chunk); chunk.removeAll(keepingCapacity: true)
        guard data.count <= maximumBytes else {
          bytes.task.cancel()
          throw Self.failure("\(source.displayName) returned more data than expected.")
        }
      }
    }
    data.append(chunk)
    guard data.count <= maximumBytes else { throw Self.failure("\(source.displayName) returned more data than expected.") }
    return data
  }

  func json(_ url: URL, maximumBytes: Int = 16 << 20) async throws -> Any {
    let body = try await data(url, maximumBytes: maximumBytes)
    do { return try JSONSerialization.jsonObject(with: body) } catch {
      throw Self.failure("\(source.displayName) returned a response Orvlet cannot read.")
    }
  }

  // MARK: File downloads

  struct Transfer: Sendable {
    /// Bytes of the file on disk after the transfer.
    let written: Int64
    /// The content hash the redirect named (X-Linked-Etag), unquoted, when there was one.
    let linkedETag: String?
    /// Whether the server honored the range request.
    let resumed: Bool
  }

  /// Streams `url` into `destination`, appending to the `offset` bytes already there when the
  /// server honors `Range` (206). A 200 answer truncates the file and starts over, so a partial file
  /// is never extended with a body that began at zero. At most `maximumBytes` are accepted.
  func download(_ url: URL, into destination: URL, offset: Int64, maximumBytes: Int64,
    progress: @escaping @Sendable (Int64) -> Void) async throws -> Transfer {
    var request = URLRequest(url: url, timeoutInterval: 60)
    if offset > 0 { request.setValue("bytes=\(offset)-", forHTTPHeaderField: "Range") }
    request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
    let writer = try FileWriter(destination: destination, offset: offset, maximumBytes: maximumBytes,
      allowInsecureHost: base.scheme == "http" ? base.host : nil, sourceName: source.displayName, progress: progress)
    let task = session.dataTask(with: request)
    task.delegate = writer
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        writer.begin(continuation)
        task.resume()
      }
    } onCancel: {
      task.cancel()
    }
  }

  /// One transfer's delegate: validates the response, writes each chunk to the file and reports
  /// progress. Calls arrive serially on the session's delegate queue. The response is handled with
  /// the completion-handler form, synchronously on that queue (the `async` form runs in a separate
  /// task, which is not ordered with the queue's other callbacks), and once the transfer has
  /// completed a late callback never touches the file.
  private final class FileWriter: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let destination: URL
    private let offset: Int64
    private let maximumBytes: Int64
    private let allowInsecureHost: String?
    private let sourceName: String
    private let progress: @Sendable (Int64) -> Void
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Transfer, Error>?
    private var handle: FileHandle?
    private var written: Int64 = 0
    private var resumed = false
    private var linkedETag: String?
    private var failure: Error?
    private var lastReport = Date.distantPast
    /// The transfer completed; the file belongs to whoever writes it next.
    private var completed = false

    init(destination: URL, offset: Int64, maximumBytes: Int64, allowInsecureHost: String?, sourceName: String,
      progress: @escaping @Sendable (Int64) -> Void) throws {
      self.destination = destination; self.offset = offset; self.maximumBytes = maximumBytes
      self.allowInsecureHost = allowInsecureHost; self.sourceName = sourceName; self.progress = progress
    }

    func begin(_ continuation: CheckedContinuation<Transfer, Error>) { lock.withLock { self.continuation = continuation } }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
      newRequest request: URLRequest) async -> URLRequest? {
      if let value = response.value(forHTTPHeaderField: "X-Linked-Etag") {
        lock.withLock { linkedETag = value.trimmingCharacters(in: CharacterSet(charactersIn: "\" ")) }
      }
      // File downloads may redirect to a CDN, and only over HTTPS.
      guard let target = request.url, target.scheme == "https" || (target.scheme == "http" && target.host == allowInsecureHost)
      else {
        lock.withLock { failure = HubClient.failure("\(sourceName) redirected the download to an address Orvlet does not follow.") }
        return nil
      }
      return request
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
      completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void) {
      completionHandler(accept(response))
    }

    private func accept(_ response: URLResponse) -> URLSession.ResponseDisposition {
      lock.lock()
      defer { lock.unlock() }
      guard !completed else { return .cancel }
      guard let http = response as? HTTPURLResponse else {
        failure = HubClient.failure("\(sourceName) returned no HTTP response.")
        return .cancel
      }
      guard http.statusCode == 200 || http.statusCode == 206 else {
        failure = HubClient.statusFailure(http.statusCode, source: sourceName)
        return .cancel
      }
      let resume = offset > 0 && http.statusCode == 206
      if resume, let range = http.value(forHTTPHeaderField: "Content-Range"),
        !range.hasPrefix("bytes \(offset)-") {
        failure = HubClient.failure("\(sourceName) resumed the download at the wrong position.")
        return .cancel
      }
      do {
        let files = FileManager.default
        if !resume || !files.fileExists(atPath: destination.path) {
          try? files.removeItem(at: destination)
          guard files.createFile(atPath: destination.path, contents: nil) else {
            throw HubClient.failure("Orvlet could not create \(destination.lastPathComponent).")
          }
        }
        let handle = try FileHandle(forWritingTo: destination)
        if resume { try handle.seekToEnd() } else { try handle.truncate(atOffset: 0) }
        self.handle = handle
        self.written = resume ? offset : 0
        self.resumed = resume
        return .allow
      } catch {
        failure = error
        return .cancel
      }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
      lock.lock()
      guard failure == nil, let handle else { lock.unlock(); return }
      guard written + Int64(data.count) <= maximumBytes else {
        failure = HubClient.failure("\(sourceName) sent more bytes than the file should have.")
        lock.unlock()
        dataTask.cancel()
        return
      }
      do {
        try handle.write(contentsOf: data)
        written += Int64(data.count)
      } catch {
        failure = HubClient.failure("Orvlet could not write the download: \(error.localizedDescription)")
        lock.unlock()
        dataTask.cancel()
        return
      }
      let now = Date()
      let report = now.timeIntervalSince(lastReport) >= 0.2
      if report { lastReport = now }
      let total = written
      lock.unlock()
      if report { progress(total) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
      lock.lock()
      completed = true
      let continuation = self.continuation
      self.continuation = nil
      let failure = self.failure
      let result = Transfer(written: written, linkedETag: linkedETag, resumed: resumed)
      if let handle { try? handle.synchronize(); try? handle.close() }
      handle = nil
      lock.unlock()
      if let failure { continuation?.resume(throwing: failure); return }
      if let error {
        if (error as? URLError)?.code == .cancelled { continuation?.resume(throwing: CancellationError()); return }
        continuation?.resume(throwing: HubClient.failure("\(sourceName) download was interrupted: \(error.localizedDescription)"))
        return
      }
      progress(result.written)
      continuation?.resume(returning: result)
    }
  }

  // MARK: Trust and proxy

  func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge)
    async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
    guard !anchors.isEmpty, challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
      let trust = challenge.protectionSpace.serverTrust else { return (.performDefaultHandling, nil) }
    SecTrustSetAnchorCertificates(trust, anchors as CFArray)
    SecTrustSetAnchorCertificatesOnly(trust, false)
    return SecTrustEvaluateWithError(trust, nil) ? (.useCredential, URLCredential(trust: trust)) : (.cancelAuthenticationChallenge, nil)
  }

  /// The certificates in a PEM file; empty when there is none or it cannot be read.
  static func certificates(atPath path: String?) -> [SecCertificate] {
    guard let path, !path.isEmpty, let text = try? String(contentsOfFile: path, encoding: .utf8) else { return [] }
    var result: [SecCertificate] = []
    let blocks = text.components(separatedBy: "-----BEGIN CERTIFICATE-----").dropFirst()
    for block in blocks {
      guard let end = block.range(of: "-----END CERTIFICATE-----") else { continue }
      let base64 = block[..<end.lowerBound].components(separatedBy: .whitespacesAndNewlines).joined()
      if let der = Data(base64Encoded: base64), let certificate = SecCertificateCreateWithData(nil, der as CFData) {
        result.append(certificate)
      }
    }
    return result
  }

  /// A `connectionProxyDictionary` for Orvlet's proxy setting; nil keeps macOS's system proxies.
  static func proxyDictionary(_ network: HubNetworkOptions) -> [AnyHashable: Any]? {
    guard var value = network.httpProxy?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return nil }
    if !value.contains("://") { value = "http://" + value }
    guard let url = URL(string: value), let host = url.host, !host.isEmpty else { return nil }
    let scheme = url.scheme?.lowercased() ?? "http"
    let exceptions = (network.noProxy ?? "").split(separator: ",")
      .map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    var dictionary: [AnyHashable: Any] = [kCFNetworkProxiesExceptionsList as String: exceptions]
    if scheme.hasPrefix("socks") {
      dictionary[kCFNetworkProxiesSOCKSEnable as String] = 1
      dictionary[kCFNetworkProxiesSOCKSProxy as String] = host
      dictionary[kCFNetworkProxiesSOCKSPort as String] = url.port ?? 1080
    } else {
      let port = url.port ?? (scheme == "https" ? 443 : 80)
      dictionary[kCFNetworkProxiesHTTPEnable as String] = 1
      dictionary[kCFNetworkProxiesHTTPProxy as String] = host
      dictionary[kCFNetworkProxiesHTTPPort as String] = port
      dictionary[kCFNetworkProxiesHTTPSEnable as String] = 1
      dictionary[kCFNetworkProxiesHTTPSProxy as String] = host
      dictionary[kCFNetworkProxiesHTTPSPort as String] = port
    }
    return dictionary
  }

  static func failure(_ message: String) -> CoreFailure { CoreFailure(code: "hub", message: message) }

  static func statusFailure(_ status: Int, source: String = "Hugging Face") -> CoreFailure {
    switch status {
    case 401, 403:
      return failure("\(source) requires sign-in or access approval for this model (HTTP \(status)). Orvlet does not send hub credentials.")
    case 404: return failure("\(source) has no such model or file (HTTP 404).")
    case 429: return failure("\(source) is limiting requests from this network (HTTP 429). Try again later.")
    default: return failure("\(source) answered HTTP \(status).")
    }
  }
}
