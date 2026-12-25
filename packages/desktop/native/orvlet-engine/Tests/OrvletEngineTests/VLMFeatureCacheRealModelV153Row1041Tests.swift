// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Projected image-feature reuse through the real engine (specs/orvlet-engine-vlm-feature-cache-v153-row-1041.md):
/// SmolVLM2 (Idefics3) from the Hugging Face cache and Qwen3-VL-2B (DeepStack) from LM Studio's
/// folder. Runs only when `ORVLET_ENGINE_TEST_VISION_HOME` names a home holding the model; writes a
/// JSON receipt to `ORVLET_ENGINE_TEST_RECEIPT_DIR/<family>.json` when set.
@Suite(.serialized) struct VLMFeatureCacheRealModelV153Row1041Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "7", count: 64)
  static let models = [
    "mlx-community/SmolVLM2-500M-Video-Instruct-mlx",
    "lmstudio/mlx-community/Qwen3-VL-2B-Instruct-4bit",
  ]

  private func chat(_ port: UInt16, model: String, image: Data, question: String, logprobs: Bool = false) async throws
    -> (status: Int, text: String, json: [String: Any]) {
    var body: [String: Any] = [
      "model": model, "temperature": 0, "max_tokens": 16,
      "messages": [["role": "user", "content": [
        ["type": "image_url", "image_url": ["url": visionDataURL(image)]],
        ["type": "text", "text": question],
      ]]],
    ]
    if logprobs { body["logprobs"] = true; body["top_logprobs"] = 3 }
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    let json = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
    let choice = (json["choices"] as? [[String: Any]])?.first
    let text = ((choice?["message"] as? [String: Any])?["content"] as? String) ?? ""
    return (reply.status, text, json)
  }

  private func logprobValues(_ json: [String: Any]) -> [Double] {
    let content = (((json["choices"] as? [[String: Any]])?.first?["logprobs"] as? [String: Any])?["content"] as? [[String: Any]]) ?? []
    return content.compactMap { ($0["logprob"] as? NSNumber)?.doubleValue }
  }

  @Test(arguments: models)
  func repeatedImageSkipsTheEncoderAndInvalidates(model: String) async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_VISION_HOME"] else {
      print("skipped: set ORVLET_ENGINE_TEST_VISION_HOME to run the real VLM feature-cache test")
      return
    }
    var options = EngineOptions()
    options.home = home
    let governor = EngineGovernor(observeSystem: false)
    let host = EngineModelHost(governor: governor, options: options)
    guard await host.models().contains(where: { $0.id == model }) else {
      print("skipped: \(model) is not in \(home)")
      return
    }
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let family = model.contains("Qwen3-VL") ? "qwen3_vl" : "idefics3"
    var receipt: [String: Any] = ["model": model, "family": family]
    func stats() async -> NativeVLMFeatureCache.Statistics? { await host.engine.imageFeatureCacheStatistics() }
    func record(_ s: NativeVLMFeatureCache.Statistics?) -> [String: Any] {
      guard let s else { return ["available": false] }
      return ["hits": s.hits, "misses": s.misses, "encoderRuns": s.encoderRuns, "admissions": s.admissions,
        "evictions": s.evictions, "refusals": s.refusals, "clears": s.clears, "entries": s.entries, "bytes": s.bytes,
        "lastEncoderSeconds": s.lastEncoderSeconds, "lastHitSeconds": s.lastHitSeconds,
        "lastPixelSeconds": s.lastPixelSeconds, "lastDigestSeconds": s.lastDigestSeconds]
    }

    let red = visionTestImage(width: 384, height: 384, text: "ORVLET")
    let colorQuestion = "What color is the background of this image? Answer with one word."
    let textQuestion = "What word is written in this image? Answer with the word only."

    // 1. Cold: the first image request runs the vision tower and connector once.
    let cold = try await chat(port, model: model, image: red, question: colorQuestion)
    #expect(cold.status == 200)
    #expect(cold.text.lowercased().contains("red"))
    let afterCold = try #require(await stats(), "the loaded SmolVLM2 keeps no feature cache")
    #expect(afterCold.misses == 1 && afterCold.hits == 0 && afterCold.encoderRuns == 1 && afterCold.entries == 1)
    receipt["cold"] = ["answer": cold.text, "stats": record(afterCold)]

    // 2. Same image, a different prompt: a hit, no further encoder run.
    let reuse = try await chat(port, model: model, image: red, question: textQuestion)
    #expect(reuse.status == 200)
    let afterReuse = try #require(await stats())
    #expect(afterReuse.hits == 1 && afterReuse.encoderRuns == 1 && afterReuse.entries == 1)
    receipt["reuseDifferentPrompt"] = ["answer": reuse.text, "stats": record(afterReuse)]

    // 3. Numerical equivalence: the same prompt and image served from the cache and recomputed after
    // a clear give identical tokens and identical log-probabilities.
    let warm = try await chat(port, model: model, image: red, question: colorQuestion, logprobs: true)
    let afterWarm = try #require(await stats())
    #expect(afterWarm.hits == 2 && afterWarm.encoderRuns == 1)
    let warmSeconds = afterWarm.lastHitSeconds
    #expect(await host.engine.clearImageFeatureCacheForTesting())
    let recomputed = try await chat(port, model: model, image: red, question: colorQuestion, logprobs: true)
    let afterRecompute = try #require(await stats())
    #expect(afterRecompute.encoderRuns == 2 && afterRecompute.misses == 2)
    let warmLogprobs = logprobValues(warm.json), coldLogprobs = logprobValues(recomputed.json)
    #expect(!warmLogprobs.isEmpty)
    #expect(warm.text == recomputed.text && warm.text == cold.text)
    #expect(warmLogprobs == coldLogprobs)
    receipt["numerical"] = ["cachedAnswer": warm.text, "recomputedAnswer": recomputed.text,
      "cachedLogprobs": warmLogprobs, "recomputedLogprobs": coldLogprobs, "identical": warmLogprobs == coldLogprobs,
      "hitSeconds": warmSeconds, "hitPixelSeconds": afterWarm.lastPixelSeconds,
      "hitDigestSeconds": afterWarm.lastDigestSeconds, "encoderSeconds": afterRecompute.lastEncoderSeconds,
      "missPixelSeconds": afterRecompute.lastPixelSeconds, "missDigestSeconds": afterRecompute.lastDigestSeconds]

    // 4. Mutation: the same image with an edited word misses; a blue image misses and is read.
    let edited = visionTestImage(width: 384, height: 384, text: "ORVLEX")
    _ = try await chat(port, model: model, image: edited, question: textQuestion)
    let blue = visionTestImage(width: 384, height: 384, red: 0.05, green: 0.1, blue: 0.9, text: nil)
    let blueAnswer = try await chat(port, model: model, image: blue, question: colorQuestion)
    #expect(blueAnswer.text.lowercased().contains("blue"))
    let afterMutation = try #require(await stats())
    #expect(afterMutation.encoderRuns == 4 && afterMutation.hits == 2 && afterMutation.entries == 3)
    #expect(afterMutation.bytes > 0 && afterMutation.bytes <= 256 * 1024 * 1024)
    receipt["mutation"] = ["blueAnswer": blueAnswer.text, "stats": record(afterMutation)]

    // 5. Memory pressure: a warning releases stored features before the next image turn, which
    // recomputes; normal pressure keeps them.
    governor.record(NativeSystemConditions(memoryPressure: 1, thermalState: 0, lowPowerMode: false))
    _ = try await chat(port, model: model, image: blue, question: colorQuestion)
    let afterPressure = try #require(await stats())
    #expect(afterPressure.clears == afterMutation.clears + 1)
    #expect(afterPressure.encoderRuns == 5 && afterPressure.entries == 1)
    governor.record(NativeSystemConditions(memoryPressure: 0, thermalState: 0, lowPowerMode: false))
    _ = try await chat(port, model: model, image: blue, question: colorQuestion)
    let afterNormal = try #require(await stats())
    #expect(afterNormal.encoderRuns == 5 && afterNormal.hits == afterPressure.hits + 1)
    receipt["pressure"] = ["afterWarning": record(afterPressure), "afterNormal": record(afterNormal)]

    // 6. Unload releases the cache; the reloaded instance starts empty and recomputes.
    _ = try await host.unload()
    #expect(await stats() == nil)
    _ = try await chat(port, model: model, image: red, question: colorQuestion)
    let afterReload = try #require(await stats())
    #expect(afterReload.misses == 1 && afterReload.hits == 0 && afterReload.encoderRuns == 1 && afterReload.clears == 0)
    receipt["reload"] = record(afterReload)

    print("vlm feature cache receipt:", receipt)
    if let directory = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_RECEIPT_DIR"] {
      try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
        .write(to: URL(fileURLWithPath: directory).appendingPathComponent(family + ".json"))
    }
    await host.shutdown()
  }
}
