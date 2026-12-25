// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing

@testable import OrvletEngine

/// Real-model acceptance of the paged cache's hot tier (row 2532,
/// specs/orvlet-engine-paged-kv-spill-row-2532.md). Runs only with `ORVLET_ENGINE_TEST_SPILL_MODELS`
/// pointing at a folder of MLX model folders; never downloads a model.
///
/// The run serves one long prompt through the engine's own HTTP API with `pagedKVCache` and
/// `kvHotCacheMB`, samples the loaded model's status while the request runs, and proves that the
/// key/value history spilled to the local file while the resident tier stayed inside the setting.
/// A second load without the hot tier serves the same prompt so the tokens and logprobs can be
/// compared.
struct NativePagedKVSpillRow2532ModelTests {
  static let folder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_SPILL_MODELS"]
  static let receipt = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_RECEIPT"]
  static let targetTokens = Int(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_SPILL_PROMPT_TOKENS"] ?? "") ?? 16_384
  static let hotMegabytes = Int(ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_SPILL_HOT_MB"] ?? "") ?? 64
  static let token = String(repeating: "5c3b", count: 16)

  struct Reply {
    let status: Int
    let text: String
    let tokens: [String]
    let logprobs: [Double]
    let prompt: Int
    let seconds: Double
  }

  /// One paragraph of ordinary prose, repeated until the prompt reaches the target size. The
  /// tokenizer is a real one and the reply reports the true prompt token count.
  static func prompt() -> String {
    let paragraph = """
      The harbor master logged every vessel that crossed the bar before dawn. Each entry named the \
      ship, its tonnage, the pilot on duty, and the minutes spent waiting for the tide. Nothing in \
      the ledger was unusual, and that was the point: a quiet watch with the fog lifting slowly and \
      the buoys answering their bells.
      """
    let characters = max(1_024, targetTokens * 4)
    var text = ""
    while text.count < characters { text += paragraph + "\n" }
    return text
  }

  private func chat(_ port: UInt16, model: String, prompt: String) async throws -> Reply {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
    request.httpMethod = "POST"
    request.timeoutInterval = 3_600
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: [
      "model": model,
      "messages": [["role": "user", "content": prompt]],
      "max_tokens": 8, "temperature": 0, "logprobs": true, "top_logprobs": 5,
      "chat_template_kwargs": ["enable_thinking": false],
    ] as [String: Any])
    let started = Date()
    let (data, response) = try await URLSession.shared.data(for: request)
    let seconds = Date().timeIntervalSince(started)
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    let object = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    let choice = (object["choices"] as? [[String: Any]])?.first
    let text = (choice?["message"] as? [String: Any])?["content"] as? String ?? ""
    let content = ((choice?["logprobs"] as? [String: Any])?["content"] as? [[String: Any]]) ?? []
    let usage = object["usage"] as? [String: Any]
    if status != 200 { print("row2532 chat \(status): \(String(decoding: data.prefix(400), as: UTF8.self))") }
    return Reply(status: status, text: text, tokens: content.map { $0["token"] as? String ?? "" },
      logprobs: content.map { ($0["logprob"] as? NSNumber)?.doubleValue ?? .nan },
      prompt: usage?["prompt_tokens"] as? Int ?? 0, seconds: seconds)
  }

  private func distance(_ a: Reply, _ b: Reply) -> Double {
    let shared = min(a.logprobs.count, b.logprobs.count)
    var worst = 0.0
    for index in 0..<shared {
      let left = a.logprobs[index], right = b.logprobs[index]
      if left.isFinite && right.isFinite { worst = max(worst, abs(left - right)) }
    }
    return worst
  }

  @Test func realModelSpillsARequestToDiskAndKeepsTheHotTierBounded() async throws {
    guard let folder = Self.folder else {
      print("skipped: set ORVLET_ENGINE_TEST_SPILL_MODELS to a folder of MLX models")
      return
    }
    let governor = EngineGovernor(observeSystem: false)
    var options = EngineOptions()
    options.home = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row2532-home-\(UUID().uuidString)", isDirectory: true).path
    options.modelsDirectory = folder
    options.promptReuse = false
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row2532-state-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: URL(fileURLWithPath: options.home!, isDirectory: true), withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    options.stateDirectory = state.path
    defer {
      try? FileManager.default.removeItem(at: URL(fileURLWithPath: options.home!, isDirectory: true))
      try? FileManager.default.removeItem(at: state)
    }
    let host = EngineModelHost(governor: governor, options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    guard let model = await host.models().first(where: { $0.kind == "chat" && $0.format != "gguf" })?.id else {
      print("skipped: no MLX chat model in \(folder)")
      return
    }
    let text = Self.prompt()
    LabPagedKVSpillCounters.shared.reset()

    // 1. Paged load with a hot tier.
    var profile = NativeLoadProfile(context: .tokens(min(32_768, max(4_096, Self.targetTokens * 2))))
    profile.pagedKVCache = true
    profile.kvHotCacheMB = Self.hotMegabytes
    _ = try await host.load(model, profile: profile)
    let loaded = await host.status().model
    #expect(loaded?.pagedKVCache == true)
    #expect(loaded?.kvHotCacheMB == Self.hotMegabytes)
    let hotBytes = Self.hotMegabytes << 20

    // Sample the loaded model's status while the request runs: the tier must hold at most its
    // budget and must have spilled bytes while the request is live.
    let samples = SampleBox()
    let sampler = Task {
      while !Task.isCancelled {
        if let status = await host.status().model, status.pagedKVCache == true {
          samples.add(resident: status.kvResidentBytes ?? 0, spilled: status.kvSpilledBytes ?? 0,
            livePages: status.kvLivePages ?? 0)
        }
        try? await Task.sleep(nanoseconds: 200_000_000)
      }
    }
    let spilled = try await chat(port, model: model, prompt: text)
    sampler.cancel()
    _ = await sampler.value
    #expect(spilled.status == 200)
    let spilledTokens = try #require(spilled.prompt > 0 ? spilled.prompt : nil, "the reply reports its prompt size")
    let counters = LabPagedKVSpillCounters.shared.snapshot
    let peak = samples.peak
    print("""
      row2532 served: \(spilledTokens) prompt tokens in \(String(format: "%.1f", spilled.seconds)) s \
      (\(String(format: "%.1f", Double(spilledTokens) / spilled.seconds)) tok/s); hot \(Self.hotMegabytes) MB, \
      peak resident \(peak.resident / 1_048_576) MB, peak spilled \(peak.spilled / 1_048_576) MB; \
      wrote \(counters.bytesWritten / 1_048_576) MB / \(counters.pagesWritten) pages, \
      read \(counters.bytesRead / 1_048_576) MB / \(counters.pagesRead) pages, \
      prefetch hits \(counters.prefetchHits), waits \(counters.waits), failures \(counters.readFailures + counters.writeFailures)
      """)
    #expect(peak.spilled > 0, "the request's key/value pages must have spilled while it ran")
    #expect(peak.resident > 0 && peak.resident <= hotBytes, "the hot tier stays inside the setting (peak \(peak.resident), setting \(hotBytes))")
    #expect(counters.peakResidentBytes >= peak.resident && counters.peakResidentBytes <= hotBytes)
    #expect(counters.pagesWritten > 0 && counters.pagesRead > 0)
    #expect(counters.readFailures == 0 && counters.writeFailures == 0)
    #expect(counters.pagesRead > counters.pagesWritten, "a prefill reads each cold page back")
    #expect(spilledTokens >= Self.targetTokens * 3 / 4, "the prompt is really long (got \(spilledTokens))")

    // 2. The same prompt on the same weights without a hot tier: the tokens and logprobs agree.
    let residentLoad = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let residentServer = LocalModelServer(responder: residentLoad, port: 0, accessToken: Self.token)
    try residentServer.start()
    defer { try? residentServer.stop() }
    let residentPort = UInt16(try #require(residentServer.endpoint?.port))
    var plain = NativeLoadProfile(context: profile.context)
    plain.pagedKVCache = true
    _ = try await residentLoad.load(model, profile: plain)
    let residentReply = try await chat(residentPort, model: model, prompt: text)
    #expect(residentReply.status == 200)
    let difference = distance(spilled, residentReply)
    let greedyEqual = spilled.tokens == residentReply.tokens
    print("row2532 compare: prompt \(residentReply.prompt) vs \(spilled.prompt); greedy equal \(greedyEqual); max |Δlogprob| \(difference)")
    #expect(!spilled.tokens.isEmpty && greedyEqual)
    #expect(residentReply.prompt == spilled.prompt)
    #expect(difference < 0.05, "spilled attention is the same arithmetic in float32 (max |Δ| \(difference))")

    var record: [String: Any] = [
      "model": model, "promptTokens": spilledTokens, "hotCacheMB": Self.hotMegabytes,
      "residentPeakBytes": counters.peakResidentBytes, "sampledPeakResidentBytes": peak.resident, "residentPeakSamples": samples.count,
      "spilledPeakBytes": peak.spilled, "spillCounters": [
        "pagesWritten": counters.pagesWritten, "pagesRead": counters.pagesRead,
        "bytesWritten": counters.bytesWritten, "bytesRead": counters.bytesRead,
        "prefetchHits": counters.prefetchHits, "waits": counters.waits,
        "waitSeconds": counters.waitSeconds, "evictions": counters.evictions,
        "reloads": counters.reloads, "maskedFallbacks": counters.maskedFallbacks,
      ],
      "spilledRequestSeconds": spilled.seconds,
      "promptTokensPerSecond": Double(spilledTokens) / spilled.seconds,
      "comparison": ["greedyEqual": greedyEqual, "maxAbsLogprobDifference": difference,
        "residentPromptTokens": residentReply.prompt],
    ]
    record["replyTokens"] = spilled.tokens
    if let path = Self.receipt {
      let data = try JSONSerialization.data(withJSONObject: record, options: [.prettyPrinted, .sortedKeys])
      try data.write(to: URL(fileURLWithPath: path))
      print("row2532 receipt: \(path)")
    }
  }
}

/// Thread-safe sample collector for the status polling task.
private final class SampleBox: @unchecked Sendable {
  struct Peak { var resident = 0; var spilled = 0 }
  private let lock = NSLock()
  private var value = Peak()
  private var samples = 0

  var peak: Peak { lock.withLock { value } }
  var count: Int { lock.withLock { samples } }

  func add(resident: Int, spilled: Int, livePages: Int) {
    lock.withLock {
      samples += 1
      value.resident = max(value.resident, resident)
      value.spilled = max(value.spilled, spilled)
    }
  }
}
