// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// OpenAI-shaped `/v1/videos` on the Orvlet Engine's own port (specs/local-video-endpoint.md,
/// "Engine port", row 1630). The engine makes no video itself: it relays each request to Main
/// (`event apiVideos`), which hands it to the desktop Local Host's media-creation job of the key's
/// project, and writes Main's answer back (`apiVideosResult`): a JSON body, or the finished MP4,
/// which the engine streams from the project file Main names.
final class EngineAPIVideoBroker: @unchecked Sendable {
  /// `apiVideosResult` from Main.
  struct Result: Decodable, Sendable {
    let id: String
    let status: Int
    /// The JSON body, already serialized by Main.
    let json: String?
    /// The finished clip: an absolute path of a regular file in the project's `.orvlet/media/`.
    let file: String?
    let filename: String?
  }

  enum Answer: Sendable, Equatable {
    case json(status: Int, body: Data)
    case file(path: String, filename: String)
  }

  /// Main answers within its own 60 s window wait; this is the engine's last resort.
  static let timeoutSeconds: Double = 90
  /// A create body (JSON or multipart form) the engine forwards, at most.
  static let maximumBodyBytes = 4 * 1024 * 1024
  static let routePrefix = "/v1/videos"

  private let send: @Sendable ([String: Any]) -> Void
  private let lock = NSLock()
  private var pending: [String: CheckedContinuation<Answer, Never>] = [:]

  init(send: @escaping @Sendable ([String: Any]) -> Void) { self.send = send }

  var pendingCount: Int { lock.withLock { pending.count } }

  /// Whether `path` (no query) is a video route this engine answers.
  static func matches(_ path: String) -> Bool { gatewayPattern(path) != nil }

  /// The key gateway's route name for a video path: ids are replaced by `{id}`, so the scope table
  /// lists each shape once. Nil for any other path.
  static func gatewayPattern(_ path: String) -> String? {
    let trimmed = path.hasSuffix("/") && path.count > 1 ? String(path.dropLast()) : path
    if trimmed == routePrefix { return routePrefix }
    guard trimmed.hasPrefix(routePrefix + "/") else { return nil }
    let parts = trimmed.dropFirst(routePrefix.count + 1).split(separator: "/", omittingEmptySubsequences: false)
    guard (1...2).contains(parts.count), isVideoID(parts[0]) else { return nil }
    if parts.count == 1 { return routePrefix + "/{id}" }
    guard ["content", "cancel", "retry"].contains(parts[1]) else { return nil }
    return routePrefix + "/{id}/" + parts[1]
  }

  static func isVideoID(_ text: Substring) -> Bool {
    text.hasPrefix("video_") && EngineKeyTable.isLowerHex(text.dropFirst(6), count: 32)
  }

  /// Relays one request; answers 504 when Main does not answer in time and 499-like cancellation
  /// (the client hung up) by telling Main to forget it.
  func relay(keyID: String, method: String, path: String, query: String?, contentType: String?, body: Data) async -> Answer {
    let id = "av_" + ResponsesAPI.randomID()
    var event: [String: Any] = ["id": id, "op": "http", "keyId": keyID, "method": method, "path": path]
    if let query, !query.isEmpty { event["query"] = String(query.prefix(1_024)) }
    if let contentType { event["contentType"] = String(contentType.prefix(512)) }
    if !body.isEmpty { event["body"] = body.base64EncodedString() }
    return await withTaskCancellationHandler {
      await withCheckedContinuation { (continuation: CheckedContinuation<Answer, Never>) in
        lock.withLock { pending[id] = continuation }
        if Task.isCancelled { cancel(id); return }
        send(["type": "event", "event": "apiVideos", "apiVideos": event])
        DispatchQueue.global().asyncAfter(deadline: .now() + Self.timeoutSeconds) { [weak self] in
          self?.cancel(id, status: 504, message: "Orvlet did not answer the video request in time.")
        }
      }
    } onCancel: {
      cancel(id)
    }
  }

  private func cancel(_ id: String, status: Int = 499, message: String = "The request was cancelled.") {
    guard finish(id, .json(status: status, body: Self.error(code: status == 504 ? "timeout" : "cancelled", message: message))) else { return }
    send(["type": "event", "event": "apiVideos", "apiVideos": ["id": id, "op": "cancel"]])
  }

  @discardableResult
  private func finish(_ id: String, _ answer: Answer) -> Bool {
    guard let continuation = lock.withLock({ pending.removeValue(forKey: id) }) else { return false }
    continuation.resume(returning: answer)
    return true
  }

  /// Main's answer; an unknown or settled id is ignored (a late answer never counts).
  func resolve(_ result: Result) {
    if let file = result.file {
      finish(result.id, .file(path: file, filename: result.filename ?? "video.mp4"))
      return
    }
    let status = (100...599).contains(result.status) ? result.status : 502
    finish(result.id, .json(status: status, body: Data((result.json ?? "{}").utf8)))
  }

  static func error(code: String, message: String) -> Data {
    let object: [String: Any] = ["error": ["code": code, "message": message, "type": "invalid_request_error", "param": NSNull()]]
    return (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{}".utf8)
  }

  /// Only a named key with the `media` scope may make videos; the key gateway names it.
  static func authorizedKey(_ headers: [String: String], table: EngineKeyTable?) -> String? {
    guard let id = headers[APIMCPTools.keyHeader], id.hasPrefix("uk_"), let table, table.scopes(of: id)?.contains(.media) == true else { return nil }
    return id
  }

  /// Serves one video request on the loopback API.
  static func serve(_ client: Int32, trace: LocalAPIRequestTrace, broker: EngineAPIVideoBroker?, keyTable: EngineKeyTable?,
    method: String, path: String, query: String?, headers: [String: String], body: Data) async {
    guard let broker else {
      trace.json(client, status: 503, ["error": ["code": "unavailable", "message": "Videos are not available from this engine.", "type": "server_error"]])
      return
    }
    guard let keyID = authorizedKey(headers, table: keyTable) else {
      trace.json(client, status: 403, ["error": ["code": "permission_denied", "type": "invalid_request_error",
        "message": "Videos through the Orvlet Engine need a named API key with the media scope, bound to a project (Settings, Engine API, API keys)."]])
      return
    }
    guard body.count <= maximumBodyBytes else {
      trace.json(client, status: 413, ["error": ["code": "payload_too_large", "message": "A video request body is at most 4 MiB.", "type": "invalid_request_error"]])
      return
    }
    switch await broker.relay(keyID: keyID, method: method, path: path, query: query, contentType: headers["content-type"], body: body) {
    case .json(let status, let data):
      trace.status = status
      trace.outcome = status < 400 ? .completed : status < 500 ? .rejected : .failed
      var extra: [String: String] = [:]
      if status == 200, method == "GET", let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let state = object["status"] as? String, state == "queued" || state == "in_progress" {
        extra["openai-poll-after-ms"] = "1000"
      }
      if !HTTPReply.send(client, status: status, body: data, contentType: "application/json", headers: extra) { trace.outcome = .cancelled }
    case .file(let filePath, let filename):
      streamFile(client, trace: trace, path: filePath, filename: filename)
    }
  }

  /// Streams Main's named clip: a regular `.mp4` file in a project's `.orvlet/media/`, nothing else.
  static func streamFile(_ client: Int32, trace: LocalAPIRequestTrace, path: String, filename: String) {
    // realpath(3), not URL.resolvingSymlinksInPath (which turns /private/var into /var): the path Main
    // names must already be the resolved one, so a link anywhere on the way is refused.
    let resolved = path.withCString { pointer -> String? in
      guard let real = realpath(pointer, nil) else { return nil }
      defer { free(real) }
      return String(cString: real)
    }
    let url = URL(fileURLWithPath: path)
    var isDirectory: ObjCBool = false
    guard resolved == path, url.pathExtension.lowercased() == "mp4", url.path.contains("/.orvlet/media/"),
      FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory), !isDirectory.boolValue,
      let attributes = try? FileManager.default.attributesOfItem(atPath: url.path),
      attributes[.type] as? FileAttributeType == .typeRegular,
      let size = (attributes[.size] as? NSNumber)?.intValue, let handle = try? FileHandle(forReadingFrom: url) else {
      trace.json(client, status: 404, ["error": ["code": "not_found", "message": "The video's file is not available.", "type": "invalid_request_error"]])
      return
    }
    defer { try? handle.close() }
    let safeName = String(filename.unicodeScalars.filter { $0.value > 32 && $0.value < 127 && $0 != "\"" && $0 != "\\" }.prefix(128))
    var header = "HTTP/1.1 200 OK\r\nContent-Length: \(size)\r\nContent-Type: video/mp4\r\n"
    header += "Content-Disposition: attachment; filename=\"\(safeName.isEmpty ? "video.mp4" : safeName)\"\r\n"
    header += HTTPReply.requestIDHeader()
    header += "Cache-Control: no-store\r\nConnection: \(HTTPConnection.header)\r\n\r\n"
    trace.status = 200
    guard HTTPReply.write(client, Data(header.utf8)) else { trace.outcome = .cancelled; return }
    guard HTTPConnection.writesBody else { trace.outcome = .completed; return }
    var sent = 0
    while sent < size, let chunk = try? handle.read(upToCount: 1 << 20), !chunk.isEmpty {
      guard HTTPReply.write(client, chunk) else { trace.outcome = .cancelled; return }
      sent += chunk.count
    }
    trace.outcome = sent == size ? .completed : .failed
  }
}
