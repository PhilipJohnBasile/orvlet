// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Row 1975 with the real `mlx-community/gemma-4-26b-a4b-it-4bit` weights, one mode per process so
/// the process footprint is that mode's alone (specs/gemma4-expert-streaming-row-1975.md).
/// `ORVLET_ENGINE_TEST_GEMMA4_26B_FOLDER` names the pack, `ORVLET_ENGINE_TEST_GEMMA4_MODE` is
/// `resident` or `streaming`, `ORVLET_ENGINE_TEST_GEMMA4_OUT` the JSON file the run writes, and
/// `ORVLET_ENGINE_TEST_GEMMA4_BUDGET_MB` the streaming admission budget (default 2560).
@Suite(.serialized) struct NativeGemma4RealStreamingRow1975Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "7", count: 64)
  static var environment: [String: String] { ProcessInfo.processInfo.environment }

  /// A long, fixed prompt (several hundred tokens) so prefill routes to nearly every expert.
  static let prompt = (1...60).map {
    "Fact \($0): the harbour town of Brindle keeps ledger number \($0 * 7) for lantern oil, and the keeper writes each entry in green ink."
  }.joined(separator: " ") + " Question: write one paragraph of about sixty words that says what colour the ink is, what the ledgers are kept for, and lists at least five ledger numbers."

  @Test func realPackStreamsExpertsWithinTheBudgetAndMatchesTheResidentRun() async throws {
    guard let folder = Self.environment["ORVLET_ENGINE_TEST_GEMMA4_26B_FOLDER"],
      let mode = Self.environment["ORVLET_ENGINE_TEST_GEMMA4_MODE"],
      let output = Self.environment["ORVLET_ENGINE_TEST_GEMMA4_OUT"] else {
      print("skipped: set ORVLET_ENGINE_TEST_GEMMA4_26B_FOLDER, _MODE and _OUT for the real Gemma 4 run")
      return
    }
    let streaming = mode == "streaming"
    /// The process's resident memory at a point in the run: physical footprint and resident size from the
    /// kernel, and what MLX holds.
    func sample(_ label: String) -> [String: Any] {
      var usage = rusage_info_v4()
      _ = withUnsafeMutablePointer(to: &usage) { pointer in
        pointer.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(getpid(), RUSAGE_INFO_V4, $0) }
      }
      return ["at": label, "physFootprintBytes": usage.ri_phys_footprint, "residentSizeBytes": usage.ri_resident_size,
        "lifetimeMaxPhysFootprintBytes": usage.ri_lifetime_max_phys_footprint,
        "mlxActiveBytes": MLX.Memory.activeMemory, "mlxCacheBytes": MLX.Memory.cacheMemory]
    }
    // A trivial GPU program first: MLX's Metal library and pipeline cache are parsed on first use and are this
    // process's cost whatever model follows, so the run's own memory is measured against this baseline.
    eval(MLXArray.ones([64, 64]).matmul(MLXArray.ones([64, 64])))
    let baseline = sample("baseline-before-model")
    let gib: UInt64 = 1 << 30
    let budgetMB = UInt64(Self.environment["ORVLET_ENGINE_TEST_GEMMA4_BUDGET_MB"].flatMap(UInt64.init) ?? 2560)
    let governor = EngineGovernor(
      budget: NativeMemoryBudget(physical: 128 * gib, recommended: 120 * gib), observeSystem: false,
      systemAvailable: { 100 * gib })
    if streaming { governor.configureWiredLimit(bytes: budgetMB << 20) }
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-gemma4-1975-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: state) }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "gemma4-fixture", path: folder)]
    options.stateDirectory = state.path
    // MLX's allocator cache is otherwise unbounded (the machine's whole budget); a small Mac caps it.
    options.cacheLimitBytes = Self.environment["ORVLET_ENGINE_TEST_GEMMA4_CACHE_MB"].flatMap(Int.init).map { $0 << 20 }
    let host = EngineModelHost(governor: governor, options: options)
    let models = await host.models().filter { $0.kind == "chat" }
    let id = try #require(models.first { $0.libraryFolderId == "gemma4-fixture" }?.id)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    var profile = NativeLoadProfile()
    profile.context = .tokens(Self.environment["ORVLET_ENGINE_TEST_GEMMA4_CONTEXT"].flatMap(Int.init) ?? 4096)
    let loadStarted = DispatchTime.now().uptimeNanoseconds
    _ = try await host.load(id, profile: profile)
    let loadSeconds = Double(DispatchTime.now().uptimeNanoseconds - loadStarted) / 1e9
    let port = UInt16(try #require(server.endpoint?.port))

    var samples = [baseline, sample("after-load")]

    func chat(_ user: String, maxTokens: Int) async throws -> (text: String, usage: [String: Any], seconds: Double) {
      let body: [String: Any] = ["model": id, "temperature": 0, "max_tokens": maxTokens,
        "messages": [["role": "user", "content": user]]]
      let started = DispatchTime.now().uptimeNanoseconds
      let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
        body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
      let seconds = Double(DispatchTime.now().uptimeNanoseconds - started) / 1e9
      let json = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
      #expect(reply.status == 200, "\(String(decoding: reply.body, as: UTF8.self))")
      let message = ((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
      return (message["content"] as? String ?? "", json["usage"] as? [String: Any] ?? [:], seconds)
    }

    let short = try await chat("Name the capital of France, one river that flows through it, and write two sentences about the city.", maxTokens: 64)
    samples.append(sample("after-short"))
    let long = try await chat(Self.prompt, maxTokens: 96)
    samples.append(sample("after-long"))
    // A hold lets an outside tool (vmmap, footprint) inspect this process once the run is done.
    if let hold = Self.environment["ORVLET_ENGINE_TEST_GEMMA4_HOLD_SECONDS"].flatMap(Double.init) {
      if let marker = Self.environment["ORVLET_ENGINE_TEST_GEMMA4_HOLD_MARKER"] {
        try Data("\(getpid())".utf8).write(to: URL(fileURLWithPath: marker))
      }
      try await Task.sleep(nanoseconds: UInt64(hold * 1e9))
    }
    let status = await host.status()
    let encoded = try JSONEncoder().encode(status)
    let statusObject = (try JSONSerialization.jsonObject(with: encoded) as? [String: Any]) ?? [:]
    let model = statusObject["model"] as? [String: Any] ?? [:]
    let memory = statusObject["memory"] as? [String: Any] ?? [:]
    var rusage = rusage_info_v4()
    _ = withUnsafeMutablePointer(to: &rusage) { pointer in
      pointer.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) { proc_pid_rusage(getpid(), RUSAGE_INFO_V4, $0) }
    }
    let report: [String: Any] = [
      "samples": samples, "mode": mode, "budgetMB": streaming ? Int(budgetMB) : NSNull(), "loadSeconds": loadSeconds,
      "shortText": short.text, "shortUsage": short.usage, "shortSeconds": short.seconds,
      "longText": long.text, "longUsage": long.usage, "longSeconds": long.seconds,
      "weightResidency": model["weightResidency"] ?? NSNull(),
      "reservedWeightBytes": model["reservedWeightBytes"] ?? NSNull(),
      "streamableExpertBytes": model["streamableExpertBytes"] ?? NSNull(),
      "contextTokens": model["contextTokens"] ?? NSNull(),
      "expertCache": model["expertCache"] ?? NSNull(),
      "memory": memory,
      "lifetimeMaxPhysFootprintBytes": rusage.ri_lifetime_max_phys_footprint,
      "residentSizeBytes": rusage.ri_resident_size,
      "diskReadBytes": rusage.ri_diskio_bytesread,
    ]
    try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
      .write(to: URL(fileURLWithPath: output))
    if streaming {
      #expect(model["weightResidency"] as? String == NativeWeightResidency.streamingRoutedExperts)
      #expect(!short.text.isEmpty && !long.text.isEmpty)
    }
    await host.shutdown()
  }
}
