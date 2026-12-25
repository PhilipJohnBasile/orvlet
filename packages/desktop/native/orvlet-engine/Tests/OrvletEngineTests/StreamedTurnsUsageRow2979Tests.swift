// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Row 2979: every streamed chat turn, not only the first, logs its engine request line and ends with a usage chunk
/// (prompt, cached and completion tokens). Three streamed turns over one conversation per pass; the engine's own
/// stderr is captured for the whole run and its `[orvlet-engine] request:` lines are counted (one per turn,
/// never only the first). Runs only with `ORVLET_ENGINE_TEST_LIBRARY_FOLDER`; set
/// `ORVLET_ENGINE_TEST_DRAFT_FOLDER` (and `ORVLET_DFLASH_GATE_FORCE=1`) to also run the DFlash pass, the
/// route that originally never wrote the line.
@Suite(.serialized) struct StreamedTurnsUsageRow2979Tests {
  init() { MetalLibraryAnchor.register }
  static let token = String(repeating: "6", count: 64)

  @Test func everyStreamedTurnEndsWithAUsageChunk() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let folder = environment["ORVLET_ENGINE_TEST_LIBRARY_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_LIBRARY_FOLDER"); return
    }
    let stderr = try await Self.capturingStderr {
      try await runPass(folder: folder, draftFolder: nil, label: "plain")
      if let draftFolder = environment["ORVLET_ENGINE_TEST_DRAFT_FOLDER"] {
        try await runPass(folder: folder, draftFolder: draftFolder, label: "dflash")
      } else {
        print("[row 2979] dflash pass skipped: set ORVLET_ENGINE_TEST_DRAFT_FOLDER")
      }
    }
    let requestLines = stderr.split(separator: "\n").filter { $0.contains("[orvlet-engine] request:") }
    let expected = environment["ORVLET_ENGINE_TEST_DRAFT_FOLDER"] == nil ? 3 : 6
    for line in requestLines { print("[row 2979] \(line)") }
    #expect(requestLines.count >= expected,
      "every streamed turn logs one request line (expected at least \(expected), got \(requestLines.count))")
  }

  private func runPass(folder: String, draftFolder: String?, label: String) async throws {
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "usage-fixture", path: folder)]
    if let draftFolder { options.libraryFolders?.append(.init(id: "usage-draft", path: draftFolder)) }
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models()
    let id = try #require(models.first { $0.kind == "chat" && $0.libraryFolderId == "usage-fixture" }?.id)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    if let draftFolder {
      let draftID = try #require(models.first { $0.libraryFolderId == "usage-draft" }?.id)
      var profile = NativeLoadProfile()
      profile.draftModel = draftID
      _ = try await host.load(id, profile: profile)
    } else {
      _ = try await host.load(id)
    }
    let port = UInt16(try #require(server.endpoint?.port))

    var messages: [[String: Any]] = []
    var cachedPerTurn: [Int] = []
    for (turn, user) in ["Name one primary colour.", "Name another one.", "Now name the last one."].enumerated() {
      messages.append(["role": "user", "content": user])
      let body: [String: Any] = ["model": id, "stream": true, "stream_options": ["include_usage": true],
        "max_tokens": 24, "temperature": 0, "messages": messages]
      let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
        body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
      let text = String(decoding: reply.body, as: UTF8.self)
      let events = text.split(separator: "\n").filter { $0.hasPrefix("data: ") && !$0.contains("[DONE]") }
        .compactMap { try? JSONSerialization.jsonObject(with: Data($0.dropFirst(6).utf8)) as? [String: Any] }
      var answer = ""
      for event in events {
        let delta = ((event["choices"] as? [[String: Any]])?.first?["delta"] as? [String: Any])
        answer += delta?["content"] as? String ?? ""
      }
      let usageEvent = events.last { ($0["usage"] as? [String: Any]) != nil }
      let usage = usageEvent?["usage"] as? [String: Any]
      let cached = (usage?["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int
      print("[row 2979] \(label) turn \(turn + 1): status \(reply.status), \(events.count) chunks, done \(text.contains("[DONE]")), usage prompt \(usage?["prompt_tokens"] ?? "nil") cached \(cached.map(String.init) ?? "nil") completion \(usage?["completion_tokens"] ?? "nil"), answer \(answer.prefix(60))")
      #expect(reply.status == 200)
      #expect(usage?["prompt_tokens"] as? Int != nil && usage?["completion_tokens"] as? Int != nil && cached != nil,
        "turn \(turn + 1) must end with a usage chunk carrying prompt, cached and completion tokens")
      cachedPerTurn.append(cached ?? -1)
      messages.append(["role": "assistant", "content": answer])
    }
    print("[row 2979] \(label) cached tokens per turn: \(cachedPerTurn)")
    await host.shutdown()
  }

  /// Runs `body` with this process's stderr redirected to a file and returns what was written
  /// (the async form of the row-1550 helper; the suite is serialized and the assertion only
  /// counts this engine's own request lines).
  static func capturingStderr(_ body: () async throws -> Void) async throws -> String {
    let capture = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row2979-stderr-\(UUID().uuidString).log")
    FileManager.default.createFile(atPath: capture.path, contents: nil)
    defer { try? FileManager.default.removeItem(at: capture) }
    let captureDescriptor = open(capture.path, O_WRONLY)
    guard captureDescriptor >= 0 else { throw CocoaError(.fileWriteUnknown) }
    defer { close(captureDescriptor) }
    fflush(stderr)
    let saved = dup(STDERR_FILENO)
    dup2(captureDescriptor, STDERR_FILENO)
    do {
      try await body()
    } catch {
      fflush(stderr)
      dup2(saved, STDERR_FILENO)
      close(saved)
      throw error
    }
    fflush(stderr)
    dup2(saved, STDERR_FILENO)
    close(saved)
    return try String(contentsOf: capture, encoding: .utf8)
  }
}
