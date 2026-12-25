// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2013: the real Qwen3.8-Flash-Next oQ4e-mtp (`qwen4_exp`) checkpoint drafts with its own
/// MTP layer, and drafted output is identical to plain greedy decoding. Each test names the folder
/// in `ORVLET_ROW2013_FOLDER` and skips without it.
@Suite(.serialized) struct Qwen4ExpMTPRealWeightsRow2013Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "9", count: 64)
  static let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2013_FOLDER"]

  private static func withHost(
    mtpDepth: Int? = nil, _ body: (UInt16, String, EngineModelHost) async throws -> Void
  ) async throws {
    guard let folder else {
      print("skipped: set ORVLET_ROW2013_FOLDER to the Qwen3.8-Flash-Next oQ4e-mtp folder")
      return
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "flash-mtp-fixture", path: folder)]
    options.promptReuse = false
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models().filter { $0.kind == "chat" && $0.libraryFolderId == "flash-mtp-fixture" }
    guard let id = models.first?.id else {
      Issue.record("the Qwen3.8-Flash-Next fixture was not admitted: \(folder)")
      return
    }
    let server = LocalModelServer(responder: host, port: 0, accessToken: token)
    try server.start()
    defer { try? server.stop() }
    do {
      var profile = NativeLoadProfile()
      profile.mtpDepth = mtpDepth
      let status = try await host.load(id, profile: profile)
      print("ROW2013 load mtp=\(mtpDepth.map(String.init) ?? "off"): \(status)")
      try await body(UInt16(try #require(server.endpoint?.port)), id, host)
    } catch {
      await host.shutdown()
      throw error
    }
    await host.shutdown()
  }

  private static func post(_ port: UInt16, _ path: String, _ object: [String: Any]) async throws
    -> (status: Int, json: [String: Any])
  {
    let reply = try await http(port, "POST", path: path, token: token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:])
  }

  private static func content(_ json: [String: Any]) -> String {
    (((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any])?["content"] as? String) ?? ""
  }

  @Test func theRealCheckpointDraftsWithItsOwnMTPHeadAndMatchesPlainDecoding() async throws {
    let prompt = "List the three primary colors, one per line, and nothing else."
    var plain = ""
    var drafted = ""
    var mtp2Proposed = 0
    var mtp2Accepted = 0
    var mtp2Acceptance: Double? = nil
    try await Self.withHost { port, id, host in
      let reply = try await Self.post(port, "/v1/chat/completions", [
        "model": id, "temperature": 0, "max_tokens": 24,
        "messages": [["role": "user", "content": prompt]],
      ])
      plain = Self.content(reply.json)
      let loaded = await host.status().model
      print("ROW2013 plain: status=\(reply.status) mtp=\(loaded?.mtpDepth ?? -1) text=\(plain.prefix(120))")
      #expect(reply.status == 200 && !plain.isEmpty)
    }
    try await Self.withHost(mtpDepth: 2) { port, id, host in
      let reply = try await Self.post(port, "/v1/chat/completions", [
        "model": id, "temperature": 0, "max_tokens": 24,
        "messages": [["role": "user", "content": prompt]],
      ])
      drafted = Self.content(reply.json)
      let loaded = await host.status().model
      let verification = loaded?.speculativeVerification
      mtp2Proposed = verification?.draftTokenCount ?? 0
      mtp2Accepted = verification?.acceptedDraftTokenCount ?? 0
      mtp2Acceptance = loaded?.mtpAcceptance
      print("ROW2013 mtp: status=\(reply.status) mtpDepth=\(loaded?.mtpDepth ?? -1) "
        + "acceptance=\(loaded?.mtpAcceptance.map { String(format: "%.3f", $0) } ?? "nil") "
        + "proposed=\(verification?.draftTokenCount ?? -1) accepted=\(verification?.acceptedDraftTokenCount ?? -1) "
        + "text=\(drafted.prefix(120))")
      #expect(reply.status == 200 && !drafted.isEmpty)
      #expect(loaded?.mtpDepth == 2, "the load did not keep the MTP head: \(String(describing: loaded))")
      #expect(mtp2Proposed > 0, "the head proposed no candidates")
      #expect(mtp2Accepted > 0, "the target accepted no candidate")
    }
    #expect(drafted == plain, "MTP drafting must equal plain greedy decoding; plain=\(plain) drafted=\(drafted)")
    if let receiptPath = ProcessInfo.processInfo.environment["ORVLET_ROW2013_RECEIPT"] {
      var receipt = ((try? Data(contentsOf: URL(fileURLWithPath: receiptPath)))
        .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) ?? [:]
      receipt["row"] = 2013
      receipt["folder"] = Self.folder ?? ""
      receipt["plainText"] = plain
      receipt["draftedText"] = drafted
      receipt["exactGreedyParity"] = (drafted == plain)
      receipt["mtpDepth2Proposed"] = mtp2Proposed
      receipt["mtpDepth2Accepted"] = mtp2Accepted
      receipt["mtpDepth2Acceptance"] = mtp2Acceptance ?? NSNull()
      let data = try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
      try FileManager.default.createDirectory(
        at: URL(fileURLWithPath: receiptPath).deletingLastPathComponent(),
        withIntermediateDirectories: true)
      try data.write(to: URL(fileURLWithPath: receiptPath))
    }
  }

  @Test func theDraftedModelStreamsAndAnswersToolCalls() async throws {
    try await Self.withHost(mtpDepth: 1) { port, id, host in
      let streamed = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
        body: try JSONSerialization.data(withJSONObject: [
          "model": id, "temperature": 0, "max_tokens": 24, "stream": true,
          "messages": [["role": "user", "content": "Say hello in four short words."]],
        ]), contentType: "application/json")
      let text = String(decoding: streamed.body, as: UTF8.self)
      let deltas = text.components(separatedBy: "\"delta\":{").count - 1
      print("ROW2013 stream: status=\(streamed.status) deltas=\(deltas) done=\(text.contains("[DONE]"))")
      #expect(streamed.status == 200 && text.contains("[DONE]") && deltas >= 2, "\(text.suffix(300))")
      let reply = try await Self.post(port, "/v1/chat/completions", [
        "model": id, "temperature": 0, "max_tokens": 500,
        "tools": [[
          "type": "function",
          "function": [
            "name": "get_weather",
            "description": "Return the current weather for a city.",
            "parameters": [
              "type": "object",
              "properties": ["city": ["type": "string", "description": "City name"]],
              "required": ["city"],
            ],
          ],
        ]],
        "tool_choice": "auto",
        "messages": [["role": "system", "content": "/no_think"],
          ["role": "user", "content": "What is the weather in Paris? Use the get_weather tool."]],
      ])
      let message = ((reply.json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
      let calls = message["tool_calls"] as? [[String: Any]] ?? []
      let names = calls.compactMap { ($0["function"] as? [String: Any])?["name"] as? String }
      let args = calls.compactMap { ($0["function"] as? [String: Any])?["arguments"] as? String }
      print("ROW2013 tools: status=\(reply.status) names=\(names) args=\(args)")
      #expect(reply.status == 200 && names.contains("get_weather"), "\(reply.json)")
      #expect(args.contains { $0.contains("Paris") })

      let entry = await host.models().first { $0.id == id }
      let hasVision = entry?.capabilities?.contains("vision") == true
      let loaded = await host.status().model
      var visionText = ""
      if hasVision {
        let png = visionTestImage(width: 256, height: 256, text: "ORVLET")
        let visionReply = try await Self.post(port, "/v1/chat/completions", [
          "model": id, "temperature": 0, "max_tokens": 120,
          "messages": [
            ["role": "system", "content": "/no_think"],
            ["role": "user", "content": [
              ["type": "image_url", "image_url": ["url": "data:image/png;base64," + png.base64EncodedString()]],
              ["type": "text", "text": "Read the single word written on this red square and name the background color."],
            ]],
          ],
        ])
        visionText = Self.content(visionReply.json)
        print("ROW2013 vision: status=\(visionReply.status) text=\(visionText.prefix(160))")
        #expect(visionReply.status == 200 && !visionText.isEmpty, "\(visionReply.json)")
        let lower = visionText.lowercased()
        #expect(lower.contains("orvlet") || lower.contains("red"), "unexpected vision answer: \(visionText)")
      }

      if let receiptPath = ProcessInfo.processInfo.environment["ORVLET_ROW2013_RECEIPT"] {
        var receipt = ((try? Data(contentsOf: URL(fileURLWithPath: receiptPath)))
          .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) ?? [:]
        receipt["row"] = 2013
        receipt["modelId"] = id
        receipt["folder"] = Self.folder ?? ""
        receipt["capabilities"] = entry?.capabilities ?? []
        receipt["visionEnabled"] = hasVision
        receipt["mtpDepth1Acceptance"] = loaded?.mtpAcceptance ?? NSNull()
        receipt["streamDeltas"] = deltas
        receipt["toolNames"] = names
        receipt["toolArgs"] = args
        receipt["visionAnswer"] = visionText
        let data = try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
        try FileManager.default.createDirectory(
          at: URL(fileURLWithPath: receiptPath).deletingLastPathComponent(),
          withIntermediateDirectories: true)
        try data.write(to: URL(fileURLWithPath: receiptPath))
      }
    }
  }
}
