// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct SamplingVisionRuntimeTests {
  @Test func actualImageInputsRetainPenaltiesAndNeverClaimPrefixReuse() async throws {
    let env = ProcessInfo.processInfo.environment
    guard let folder = env["ORVLET_ENGINE_TEST_VISION_FOLDER"], let receipt = env["ORVLET_ENGINE_VISION_SAMPLING_RECEIPT"] else {
      print("skipped: real vision sampling requires explicit fixture and receipt paths")
      return
    }
    MetalLibraryAnchor.register
    var options = EngineOptions()
    options.home = "/nonexistent"; options.promptReuse = true
    options.libraryFolders = [.init(id: "vision-sampling", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let model = try #require(await host.models().first { $0.libraryFolderId == "vision-sampling" && $0.kind == "chat" })
    try #require(model.capabilities?.contains("vision") == true)
    _ = try await host.load(model.id)
    let token = String(repeating: "c", count: 64)
    let server = LocalModelServer(responder: host, port: 0, accessToken: token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let pixels = visionTestImage(width: 384, height: 384, text: nil)
    let originalPrompt = String(repeating: "red blue green ", count: 12)
      + "Look at the image. What is the background color? Answer with the color only."
    let prompt = "Look at the image. What is the background color? Answer with the color only. Repeated word:"
      + String(repeating: " red", count: 12)
    func body(_ prompt: String, sampling: [String: Any] = [:]) -> [String: Any] {
      var body: [String: Any] = ["model": model.id, "temperature": 0, "max_tokens": 16,
        "logprobs": true, "top_logprobs": 20, "prompt_cache_key": "vision-sampling",
        "messages": [["role": "user", "content": [
          ["type": "image_url", "image_url": ["url": visionDataURL(pixels)]],
          ["type": "text", "text": prompt],
        ]]]]
      for (key, value) in sampling { body[key] = value }
      return body
    }
    func chat(_ sampling: [String: Any]) async throws -> [String: Any] {
      let reply = try await http(port, "POST", path: "/v1/chat/completions", token: token,
        body: JSONSerialization.data(withJSONObject: body(prompt, sampling: sampling)), contentType: "application/json")
      let json = try #require(JSONSerialization.jsonObject(with: reply.body) as? [String: Any])
      try #require(reply.status == 200, "\(json)")
      let cached = ((json["usage"] as? [String: Any])?["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int
      #expect(cached == 0, "Image-bearing requests never claim text prefix reuse")
      return json
    }
    func choice(_ json: [String: Any]) -> [String: Any] { (json["choices"] as? [[String: Any]])?.first ?? [:] }
    func text(_ json: [String: Any]) -> String { (choice(json)["message"] as? [String: Any])?["content"] as? String ?? "" }
    func first(_ json: [String: Any]) -> [String: Double] {
      let entries = (choice(json)["logprobs"] as? [String: Any])?["content"] as? [[String: Any]] ?? []
      let top = entries.first?["top_logprobs"] as? [[String: Any]] ?? []
      return Dictionary(uniqueKeysWithValues: top.compactMap { entry in
        guard let bytes = entry["bytes"] as? [Int], let value = entry["logprob"] as? Double else { return nil }
        return (bytes.map(String.init).joined(separator: ","), value)
      })
    }
    do {
      func history(_ prompt: String) async throws -> [Int] {
        let request = try LocalAPIRequest(body: JSONSerialization.data(withJSONObject: body(prompt)), anthropic: false)
        let rendered = try await host.renderPrompt(model: model.id, request: request.inference)
        let tokens = try await host.tokenize(model: model.id, content: rendered.prompt, addSpecial: false, parseSpecial: true, pieces: false)
        try #require(tokens.ids.count == rendered.tokens, "Rendered image prompt round-trips through the actual tokenizer")
        return Array(tokens.ids.suffix(20))
      }
      let red = try await host.tokenize(model: model.id, content: " red", addSpecial: false, parseSpecial: true, pieces: false)
      try #require(red.ids.count == 1)
      let redID = try #require(red.ids.first)
      let originalHistory = try await history(originalPrompt), currentHistory = try await history(prompt)
      #expect(!originalHistory.contains(redID), "The first adverse fixture placed colors outside the default 20-token penalty window")
      try #require(currentHistory.filter { $0 == redID }.count >= 2, "The effect gate requires the emitted color in the active penalty window")
      let baseline = try await chat([:]), repeated = try await chat([:])
      #expect(text(baseline).lowercased().contains("red"))
      #expect(text(baseline) == text(repeated) && first(baseline) == first(repeated))
      var results: [[String: Any]] = []
      for (key, value) in [("repetition_penalty", 1.5), ("presence_penalty", 1.0), ("frequency_penalty", 1.0)] {
        let penalized = try await chat([key: value]), again = try await chat([key: value])
        let plain = first(baseline), changed = first(penalized)
        let shifts = changed.compactMap { token, score in plain[token].map { abs($0 - score) } }
        let maximum = shifts.max() ?? 0
        #expect(maximum > 0.01, "\(key) changes actual first-token scores")
        #expect(text(penalized) == text(again) && changed == first(again))
        results.append(["processor": key, "value": value, "maximumFirstScoreShift": maximum,
          "firstScores": changed, "text": text(penalized), "usage": penalized["usage"] ?? [:],
          "finishReason": choice(penalized)["finish_reason"] ?? "missing"])
      }
      let statsReply = try await http(port, path: "/v1/cache/stats", token: token)
      let stats = try #require(JSONSerialization.jsonObject(with: statsReply.body) as? [String: Any])
      #expect(stats["entries"] as? Int == 0)
      let result: [String: Any] = ["model": model.id, "scope": "Trained SmolVLM2 image input, all three penalties, exact repeats, zero reuse",
        "baselineText": text(baseline), "baselineFirstScores": first(baseline), "cases": results, "cacheStats": stats,
        "penaltyWindow": 20, "redTokenID": redID, "originalPromptHistory": originalHistory,
        "qualifiedPromptHistory": currentHistory]
      try JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys]).write(to: URL(fileURLWithPath: receipt))
      await host.shutdown()
    } catch { await host.shutdown(); throw error }
  }
}
