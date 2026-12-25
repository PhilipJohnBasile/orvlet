// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation

/// A tiny HTTP/1.1 server on 127.0.0.1 for download tests: one request per connection, `Range`
/// support, and switches to cut a body short, ignore ranges or slow a transfer down.
final class FakeHubServer: @unchecked Sendable {
  struct Response {
    var status = 200
    var headers: [String: String] = [:]
    var body = Data()
  }

  private let lock = NSLock()
  private var socketFD: Int32 = -1
  private(set) var port: UInt16 = 0
  private var routes: [String: Data] = [:]
  /// Files streamed from disk (large model files), keyed by path.
  private var streamRoutes: [String: URL] = [:]
  /// Files keyed by the full target (path and query), checked before `routes`.
  private var targetRoutes: [String: Data] = [:]
  private var targetRequests: [(target: String, range: String?)] = []
  private var jsonRoutes: [String: Data] = [:]
  private var stopped = false
  /// Paths requested, with their Range header (or nil).
  private(set) var requests: [(path: String, range: String?)] = []
  /// Send only this many bytes of the next response to a path, then close the connection.
  var cutAfter: [String: Int] = [:]
  /// Answer range requests with the whole file (200).
  var ignoreRange = false
  /// Delay between 64 KiB chunks.
  var chunkDelay: TimeInterval = 0

  var base: URL { URL(string: "http://127.0.0.1:\(port)")! }

  func file(_ path: String, _ data: Data) { lock.withLock { routes[path] = data } }
  /// Serves a file from disk without loading it into memory (large model files).
  func streamFile(_ path: String, _ url: URL) { lock.withLock { streamRoutes[path] = url } }
  func file(target: String, _ data: Data) { lock.withLock { targetRoutes[target] = data } }
  func ranges(target: String) -> [String?] { lock.withLock { targetRequests.filter { $0.target == target }.map(\.range) } }
  /// JSON for a path, or for one exact target when `path` includes a query.
  func json(_ path: String, _ object: Any) {
    let data = try! JSONSerialization.data(withJSONObject: object)
    lock.withLock { jsonRoutes[path] = data }
  }
  func requestTargets() -> [String] { lock.withLock { targetRequests.map(\.target) } }
  func requestCount(_ path: String) -> Int { lock.withLock { requests.filter { $0.path == path }.count } }
  func ranges(_ path: String) -> [String?] { lock.withLock { requests.filter { $0.path == path }.map(\.range) } }

  func start() throws {
    socketFD = socket(AF_INET, SOCK_STREAM, 0)
    var yes: Int32 = 1
    setsockopt(socketFD, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
    var address = sockaddr_in()
    address.sin_family = sa_family_t(AF_INET)
    address.sin_addr.s_addr = inet_addr("127.0.0.1")
    address.sin_port = 0
    let bound = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(socketFD, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    guard bound == 0, listen(socketFD, 16) == 0 else { throw CocoaError(.fileWriteUnknown) }
    var length = socklen_t(MemoryLayout<sockaddr_in>.size)
    _ = withUnsafeMutablePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(socketFD, $0, &length) }
    }
    port = UInt16(bigEndian: address.sin_port)
    let listener = socketFD
    Thread.detachNewThread { [weak self] in
      while true {
        let client = accept(listener, nil, nil)
        guard client >= 0 else { return }
        Thread.detachNewThread { self?.serve(client) }
      }
    }
  }

  func stop() {
    lock.withLock { stopped = true }
    if socketFD >= 0 { shutdown(socketFD, SHUT_RDWR); close(socketFD); socketFD = -1 }
  }

  private func serve(_ client: Int32) {
    defer { close(client) }
    var noSigPipe: Int32 = 1
    setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
    var buffer = [UInt8](repeating: 0, count: 16 * 1024)
    var head = Data()
    while !head.contains(Data("\r\n\r\n".utf8)) {
      let count = read(client, &buffer, buffer.count)
      guard count > 0 else { return }
      head.append(buffer, count: count)
    }
    let text = String(decoding: head, as: UTF8.self)
    let lines = text.components(separatedBy: "\r\n")
    let target = lines.first?.split(separator: " ").dropFirst().first.map(String.init) ?? "/"
    let path = String(target.split(separator: "?", maxSplits: 1).first ?? "")
    let range = lines.first { $0.lowercased().hasPrefix("range:") }.map { String($0.dropFirst(6)).trimmingCharacters(in: .whitespaces) }
    let (file, json, stream, cut, ignore, delay) = lock.withLock { () -> (Data?, Data?, URL?, Int?, Bool, TimeInterval) in
      requests.append((path, range))
      targetRequests.append((target, range))
      let cut = cutAfter.removeValue(forKey: target) ?? cutAfter.removeValue(forKey: path)
      return (targetRoutes[target] ?? routes[path], jsonRoutes[target] ?? jsonRoutes[path], streamRoutes[path], cut, ignoreRange, chunkDelay)
    }
    var status = 200
    var headers = ["Connection": "close"]
    var body = Data()
    var streamStart: Int64 = 0
    var streamLength: Int64 = 0
    if let json {
      body = json
      headers["Content-Type"] = "application/json"
    } else if let stream {
      let size = (try? FileManager.default.attributesOfItem(atPath: stream.path)[.size] as? NSNumber)?.int64Value ?? 0
      headers["Accept-Ranges"] = "bytes"
      if let range, !ignore, range.hasPrefix("bytes="), let start = Int64(range.dropFirst(6).split(separator: "-").first ?? "") {
        if start < size {
          status = 206
          streamStart = start
          streamLength = size - start
          headers["Content-Range"] = "bytes \(start)-\(size - 1)/\(size)"
        } else {
          status = 416
        }
      } else {
        streamLength = size
      }
      headers["Content-Length"] = String(streamLength)
    } else if let file {
      body = file
      headers["Accept-Ranges"] = "bytes"
      if let range, !ignore, range.hasPrefix("bytes="), let start = Int(range.dropFirst(6).split(separator: "-").first ?? "") {
        if start < file.count {
          status = 206
          body = file.subdata(in: start..<file.count)
          headers["Content-Range"] = "bytes \(start)-\(file.count - 1)/\(file.count)"
        } else {
          status = 416
          body = Data()
        }
      }
    } else {
      status = 404
    }
    if stream == nil { headers["Content-Length"] = String(body.count) }
    var response = "HTTP/1.1 \(status) \(status == 200 ? "OK" : status == 206 ? "Partial Content" : "Error")\r\n"
    for (key, value) in headers { response += "\(key): \(value)\r\n" }
    response += "\r\n"
    guard writeAll(client, Data(response.utf8)) else { return }
    if let stream {
      guard status != 416, let handle = try? FileHandle(forReadingFrom: stream) else { return }
      defer { try? handle.close() }
      do { try handle.seek(toOffset: UInt64(streamStart)) } catch { return }
      var remaining = streamLength
      while remaining > 0 {
        if lock.withLock({ stopped }) { return }
        let wanted = Int(min(remaining, 4 << 20))
        guard let chunk = try? handle.read(upToCount: wanted), !chunk.isEmpty else { return }
        guard writeAll(client, chunk) else { return }
        remaining -= Int64(chunk.count)
        if delay > 0 { Thread.sleep(forTimeInterval: delay) }
      }
      return
    }
    let limit = cut.map { min($0, body.count) } ?? body.count
    var offset = 0
    while offset < limit {
      if lock.withLock({ stopped }) { return }
      let end = min(limit, offset + 64 * 1024)
      guard writeAll(client, body.subdata(in: offset..<end)) else { return }
      offset = end
      if delay > 0 { Thread.sleep(forTimeInterval: delay) }
    }
  }

  private func writeAll(_ fd: Int32, _ data: Data) -> Bool {
    data.withUnsafeBytes { raw -> Bool in
      var sent = 0
      while sent < raw.count {
        let result = write(fd, raw.baseAddress! + sent, raw.count - sent)
        if result <= 0 { return false }
        sent += result
      }
      return true
    }
  }
}
