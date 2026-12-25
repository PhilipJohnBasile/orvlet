// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 1630: `/v1/videos` on the engine port relays to Main (specs/local-video-endpoint.md, "Engine
/// port"): route shapes and the key scope, the relay event and Main's answer, refusals, and the
/// finished clip streamed only from a project's `.orvlet/media/`.
@Suite(.serialized) struct EngineAPIVideosRow1630Tests {
  private final class Sent: @unchecked Sendable {
    let lock = NSLock()
    var events: [[String: Any]] = []
    func add(_ event: [String: Any]) { lock.withLock { events.append(event) } }
    func all() -> [[String: Any]] { lock.withLock { events } }
  }

  private func table(scopes: Set<EngineKeyTable.Scope>) -> EngineKeyTable {
    let table = EngineKeyTable()
    table.replace(.named, with: [.init(id: "uk_0123456789abcdef", kind: .named, digest: [], scopes: scopes, expiresAt: nil)])
    return table
  }

  private let videoID = "video_" + String(repeating: "a", count: 32)

  /// Serves one request over a socket pair and returns the status line, headers and body.
  private func serve(broker: EngineAPIVideoBroker?, table: EngineKeyTable?, method: String, path: String,
    headers: [String: String] = ["x-orvlet-api-key-id": "uk_0123456789abcdef"], body: Data = Data(),
    ) async throws -> (status: Int, head: String, body: Data) {
    var sockets: [Int32] = [-1, -1]
    #expect(socketpair(AF_UNIX, SOCK_STREAM, 0, &sockets) == 0)
    defer { close(sockets[1]) }
    // The reply is read while it is written (a socket pair buffers little).
    let reader = sockets[1]
    let reading = Task.detached { () -> Data in
      var wire = Data()
      var chunk = [UInt8](repeating: 0, count: 65_536)
      while true {
        let count = read(reader, &chunk, chunk.count)
        if count <= 0 { break }
        wire.append(contentsOf: chunk.prefix(count))
      }
      return wire
    }
    let trace = LocalAPIRequestTrace()
    await EngineAPIVideoBroker.serve(sockets[0], trace: trace, broker: broker, keyTable: table, method: method, path: path,
      query: nil, headers: headers, body: body)
    shutdown(sockets[0], SHUT_WR)
    close(sockets[0])
    let wire = await reading.value
    let marker = try #require(wire.range(of: Data("\r\n\r\n".utf8)))
    let head = String(decoding: wire.prefix(upTo: marker.lowerBound), as: UTF8.self)
    let status = Int(head.split(separator: " ")[1]) ?? 0
    return (status, head, wire.suffix(from: marker.upperBound))
  }

  @Test func routeShapesAndTheMediaScope() {
    #expect(EngineAPIVideoBroker.gatewayPattern("/v1/videos") == "/v1/videos")
    #expect(EngineAPIVideoBroker.gatewayPattern("/v1/videos/") == "/v1/videos")
    #expect(EngineAPIVideoBroker.gatewayPattern("/v1/videos/\(videoID)") == "/v1/videos/{id}")
    #expect(EngineAPIVideoBroker.gatewayPattern("/v1/videos/\(videoID)/content") == "/v1/videos/{id}/content")
    #expect(EngineAPIVideoBroker.gatewayPattern("/v1/videos/\(videoID)/retry") == "/v1/videos/{id}/retry")
    for path in ["/v1/videos/video_123", "/v1/videos/\(videoID)/other", "/v1/videos/\(videoID)/content/x", "/v1/videosx", "/v1/video",
      "/v1/videos/VIDEO_" + String(repeating: "a", count: 32)] {
      #expect(EngineAPIVideoBroker.gatewayPattern(path) == nil, "\(path)")
    }
    let shapes = EngineKeyTable.routes.filter { $0.path.hasPrefix("/v1/videos") }
    #expect(shapes.count == 7 && shapes.allSatisfy { $0.scope == .media })
    #expect(EngineKeyTable.Scope(rawValue: "media") == .media)
    #expect(EngineAPIVideoBroker.authorizedKey(["x-orvlet-api-key-id": "uk_0123456789abcdef"], table: table(scopes: [.media])) == "uk_0123456789abcdef")
    #expect(EngineAPIVideoBroker.authorizedKey(["x-orvlet-api-key-id": "uk_0123456789abcdef"], table: table(scopes: [.inference, .mcp])) == nil)
    #expect(EngineAPIVideoBroker.authorizedKey([:], table: table(scopes: [.media])) == nil)
  }

  @Test func aRequestIsRelayedToMainAndMainsJSONIsTheReply() async throws {
    let sent = Sent()
    let broker = EngineAPIVideoBroker(send: { sent.add($0) })
    let body = Data(#"{"prompt":"a harbour","seconds":"4","size":"512x320"}"#.utf8)
    let resolver = Task {
      for _ in 0..<200 {
        if let event = sent.all().first?["apiVideos"] as? [String: Any], let id = event["id"] as? String {
          broker.resolve(.init(id: id, status: 200, json: #"{"id":"\#(videoID)","object":"video","status":"queued","progress":0}"#, file: nil, filename: nil))
          return
        }
        try await Task.sleep(nanoseconds: 10_000_000)
      }
    }
    let reply = try await serve(broker: broker, table: table(scopes: [.media]), method: "POST", path: "/v1/videos",
      headers: ["x-orvlet-api-key-id": "uk_0123456789abcdef", "content-type": "application/json"], body: body)
    try await resolver.value
    let event = try #require(sent.all().first)
    #expect(event["type"] as? String == "event" && event["event"] as? String == "apiVideos")
    let fields = try #require(event["apiVideos"] as? [String: Any])
    #expect(fields["op"] as? String == "http" && fields["method"] as? String == "POST" && fields["path"] as? String == "/v1/videos")
    #expect(fields["keyId"] as? String == "uk_0123456789abcdef" && fields["contentType"] as? String == "application/json")
    #expect(Data(base64Encoded: fields["body"] as? String ?? "") == body, "the body reaches Main unchanged")
    #expect(reply.status == 200)
    #expect(reply.head.lowercased().contains("openai-poll-after-ms") == false, "a create answer is not a poll")
    let json = try #require(try JSONSerialization.jsonObject(with: reply.body) as? [String: Any])
    #expect(json["id"] as? String == videoID && json["status"] as? String == "queued")
    #expect(broker.pendingCount == 0)
  }

  @Test func refusalsBeforeMainIsAsked() async throws {
    let sent = Sent()
    let broker = EngineAPIVideoBroker(send: { sent.add($0) })
    let noScope = try await serve(broker: broker, table: table(scopes: [.inference]), method: "POST", path: "/v1/videos")
    #expect(noScope.status == 403)
    #expect(String(decoding: noScope.body, as: UTF8.self).contains("media scope"))
    let ownToken = try await serve(broker: broker, table: table(scopes: [.media]), method: "GET", path: "/v1/videos", headers: [:])
    #expect(ownToken.status == 403, "Orvlet's own loopback token names no project, so it cannot make videos")
    let tooLarge = try await serve(broker: broker, table: table(scopes: [.media]), method: "POST", path: "/v1/videos",
      body: Data(count: EngineAPIVideoBroker.maximumBodyBytes + 1))
    #expect(tooLarge.status == 413)
    let noBroker = try await serve(broker: nil, table: table(scopes: [.media]), method: "GET", path: "/v1/videos")
    #expect(noBroker.status == 503)
    #expect(sent.all().isEmpty, "Main was never asked")
  }

  @Test func theClipIsStreamedOnlyFromAProjectMediaFolder() async throws {
    let created = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-videos-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: created, withIntermediateDirectories: true)
    // The resolved path (/private/var/…), as Main sends it after realpath.
    let real = try #require(created.path.withCString { pointer -> String? in
      guard let value = realpath(pointer, nil) else { return nil }
      defer { free(value) }
      return String(cString: value)
    })
    let root = URL(fileURLWithPath: real, isDirectory: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let media = root.appendingPathComponent("project/.orvlet/media/job", isDirectory: true)
    try FileManager.default.createDirectory(at: media, withIntermediateDirectories: true)
    let clip = media.appendingPathComponent("01-ltx.mp4")
    let bytes = Data((0..<300_000).map { UInt8($0 % 251) })
    try bytes.write(to: clip)
    let outside = root.appendingPathComponent("elsewhere.mp4")
    try bytes.write(to: outside)
    let link = media.appendingPathComponent("02-link.mp4")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: outside)
    for (path, expected) in [(clip.path, 200), (outside.path, 404), (link.path, 404), (media.appendingPathComponent("missing.mp4").path, 404)] {
      let sent = Sent()
      let broker = EngineAPIVideoBroker(send: { sent.add($0) })
      let resolver = Task {
        for _ in 0..<200 {
          if let event = sent.all().first?["apiVideos"] as? [String: Any], let id = event["id"] as? String {
            broker.resolve(.init(id: id, status: 200, json: nil, file: path, filename: "\(videoID).mp4"))
            return
          }
          try await Task.sleep(nanoseconds: 10_000_000)
        }
      }
      let reply = try await serve(broker: broker, table: table(scopes: [.media]), method: "GET", path: "/v1/videos/\(videoID)/content")
      try await resolver.value
      #expect(reply.status == expected, "\(path)")
      if expected == 200 {
        #expect(reply.body == bytes, "the whole file, byte for byte")
        #expect(reply.head.contains("Content-Type: video/mp4") && reply.head.contains("filename=\"\(videoID).mp4\""))
      }
    }
  }

  @Test func aLateOrUnknownAnswerIsIgnored() {
    let broker = EngineAPIVideoBroker(send: { _ in })
    broker.resolve(.init(id: "av_unknown", status: 200, json: "{}", file: nil, filename: nil))
    #expect(broker.pendingCount == 0)
  }
}
