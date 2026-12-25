// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The GGUF key/value page pool (specs/orvlet-engine-gguf-kv-pages-row-1206.md): load validation.
@Suite struct GGUFKVPagesRow1206Tests {
  @Test func thePoolSizeIsValidatedBeforeTheContextIsKnown() {
    #expect(NativeLoadProfile.kvPoolProblem(nil, parallel: nil) == nil)
    #expect(NativeLoadProfile.kvPoolProblem(4096, parallel: 4) == nil)
    #expect(NativeLoadProfile.kvPoolProblem(4096, parallel: nil) == "kvPoolTokens needs parallel above 1.")
    #expect(NativeLoadProfile.kvPoolProblem(4096, parallel: 1) == "kvPoolTokens needs parallel above 1.")
    #expect(NativeLoadProfile.kvPoolProblem(4000, parallel: 2) != nil, "steps of 256")
    #expect(NativeLoadProfile.kvPoolProblem(0, parallel: 2) != nil)
    #expect(NativeLoadProfile.kvPoolProblem(8_388_608, parallel: 2) != nil)
  }

  @Test func presetsAndSavedProfilesCarryThePool() throws {
    var preset = EngineModelPreset(model: "example/model")
    preset.parallel = 4
    preset.kvPoolTokens = 2560
    #expect(preset.profile.kvPoolTokens == 2560)
    preset.parallel = 1
    #expect(preset.profile.kvPoolTokens == nil, "one request at a time never pages")
    var profile = NativeLoadProfile(parallel: 2)
    profile.kvPoolTokens = 1024
    let decoded = try JSONDecoder().decode(NativeLoadProfile.self, from: JSONEncoder().encode(profile))
    #expect(decoded.kvPoolTokens == 1024)
    let legacy = try JSONDecoder().decode(NativeLoadProfile.self, from: Data(#"{"parallel":2}"#.utf8))
    #expect(legacy.kvPoolTokens == nil, "a profile saved before the field keeps today's pool")
  }
}

/// Paged long-context attention on a real GGUF model (Llama 3.2 1B Instruct, `parallel: 4`, a pool
/// smaller than `4 × contextTokens`). Runs only with `ORVLET_ENGINE_TEST_MODEL_HOME`; otherwise it says
/// it skipped.
@Suite(.serialized) struct GGUFKVPagesRow1206ModelTests {
  init() { MetalLibraryAnchor.register }

  static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]
  static let ggufModel = "bartowski/Llama-3.2-1B-Instruct-GGUF"
  static let context = 2048
  static let pool = 2560
  static let receipt = ProcessInfo.processInfo.environment["ORVLET_ROW1206_RECEIPT"]

  private func host() async -> (EngineModelHost, String)? {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return nil }
    var options = EngineOptions()
    options.home = home
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let model = await host.models().filter({ $0.kind == "chat" }).first(where: { $0.id.hasPrefix(Self.ggufModel + "/") })?.id else {
      print("skipped: \(Self.ggufModel) is not in the test home"); return nil
    }
    return (host, model)
  }

  private func paged(_ host: EngineModelHost, _ model: String) async throws {
    var profile = NativeLoadProfile(context: .tokens(Self.context), parallel: 4)
    profile.kvPoolTokens = Self.pool
    let loaded = try await host.load(model, profile: profile)
    #expect(loaded.batching?.kvPool?.paging == true)
    #expect(loaded.batching?.kvPool?.poolTokens == Self.pool)
    #expect((loaded.batching?.kvPool?.cells ?? 0) >= Self.pool)
    #expect(await host.verifyGGUFPagesForTesting(true))
  }

  private func request(_ text: String, system: String? = nil, maxTokens: Int, partition: String? = nil) -> LocalInferenceRequest {
    var messages: [LocalChatMessage] = []
    if let system { messages.append(.init(role: .system, content: system)) }
    messages.append(.init(role: .user, content: text))
    var request = LocalInferenceRequest(messages: messages, tools: [], toolChoice: .none, parallelTools: false,
      maxTokens: maxTokens, temperature: 0)
    if let partition { request.cachePartition = PromptCachePartition(key: partition, salt: nil) }
    return request
  }

  /// A long document (about 1,000 tokens) for the cancel and unload checks.
  static let document = "Here is a log of a lighthouse keeper. "
    + (1...70).map { "Day \($0): the lamp was lit at dusk and the sea was calm. " }.joined()
  /// Four distinct logs of about 800 tokens each: together they need about 3,200 cells, more than the
  /// 2,560-cell pool, so a request is paged out while the last prompt is still being read.
  static func log(_ keeper: Int) -> String {
    "Here is the log of lighthouse keeper \(keeper). "
      + (1...50).map { "Day \($0): the lamp was lit at dusk and the sea was calm. " }.joined()
  }
  private func workload() -> [LocalInferenceRequest] {
    (1...4).map { keeper in
      request(Self.log(keeper) + "Which keeper wrote this log, and on which day number does it end? Then count from 1 to 30, separated by commas.",
        maxTokens: 160, partition: "k\(keeper)")
    }
  }

  /// Polls the pool while `body` runs; returns every distinct observation.
  private func observing<T>(_ host: EngineModelHost, _ body: () async throws -> T) async throws -> (T, [EngineKVPoolStatus]) {
    let samples = PoolSamples()
    let poller = Task {
      while !Task.isCancelled {
        if let pool = await host.status().batching?.kvPool { samples.add(pool) }
        try? await Task.sleep(for: .milliseconds(2))
      }
    }
    let result = try await body()
    poller.cancel()
    _ = await poller.result
    return (result, samples.values)
  }

  @Test func pagedRequestsAnswerAsTheyDoOneAtATime() async throws {
    guard let (host, model) = await host() else { return }
    let requests = workload()
    _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(Self.context)))
    var alone: [String] = []
    for request in requests { alone.append(try await host.complete(model: model, request: request).text) }
    try await paged(host, model)
    let (together, samples) = try await observing(host) {
      try await withThrowingTaskGroup(of: (Int, LocalChatCompletion).self) { group in
        for (index, request) in requests.enumerated() {
          group.addTask { (index, try await host.complete(model: model, request: request)) }
          try await Task.sleep(for: .milliseconds(20))
        }
        var results = [LocalChatCompletion?](repeating: nil, count: requests.count)
        for try await (index, completion) in group { results[index] = completion }
        return results.compactMap { $0 }
      }
    }
    let pool = try #require(await host.status().batching?.kvPool)
    print("row1206: final pool \(pool)")
    print("row1206: \(samples.count) pool observations; peak used \(pool.peakUsedCells) of \(pool.cells); max holes \(samples.map(\.holes).max() ?? 0); max pages \(samples.map(\.pagesUsed).max() ?? 0); max waiting paged out \(samples.map(\.waitingPagedOut).max() ?? 0)")
    for (index, text) in together.map(\.text).enumerated() where text != alone[index] {
      print("row1206: request \(index) differs\n alone: \(alone[index])\n paged: \(text)")
    }
    #expect(together.map(\.text) == alone, "every request's greedy answer equals its one-at-a-time answer")
    #expect(pool.pagedOut >= 1, "the pool was under pressure and paged a request out")
    #expect(pool.pagedIn == pool.pagedOut, "every paged-out request came back")
    #expect(pool.pagedInVerified == pool.pagedIn && pool.pagedInMismatched == 0, "restored cells are bit-identical")
    #expect(pool.peakUsedCells <= Self.pool, "the pool never held more than its cells")
    #expect(samples.contains { $0.waitingPagedOut > 0 }, "status reported a paged-out request while it waited")
    #expect(samples.contains { $0.holes > 0 }, "freed cells inside the span were reused as holes, not compacted")
    #expect(pool.usedCells == 0 && pool.waitingPagedOut == 0, "every cell went back to the pool")
    try Self.write(["test": "pagedRequestsAnswerAsTheyDoOneAtATime", "requests": requests.count, "equal": together.map(\.text) == alone,
      "outputTokens": together.map(\.outputTokens), "pool": Self.json(pool), "observations": samples.count,
      "maxHoles": samples.map(\.holes).max() ?? 0, "maxPagesUsed": samples.map(\.pagesUsed).max() ?? 0,
      "maxSpan": samples.map(\.span).max() ?? 0, "maxWaitingPagedOut": samples.map(\.waitingPagedOut).max() ?? 0])
    await host.shutdown()
  }

  @Test func aCancelledRequestFreesItsCellsAndTheOthersAreUnchanged() async throws {
    guard let (host, model) = await host() else { return }
    let kept = [request("Count from 1 to 120, separated by commas.", maxTokens: 420, partition: "a"),
      request("Count from 200 to 300, separated by commas.", maxTokens: 420, partition: "b")]
    _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(Self.context)))
    var alone: [String] = []
    for request in kept { alone.append(try await host.complete(model: model, request: request).text) }
    try await paged(host, model)
    let doomed = Task { try await host.complete(model: model, request: request(Self.document + "Retell this log as a long story.", maxTokens: 600, partition: "d")) }
    for _ in 0..<2000 {
      if let pool = await host.status().batching?.kvPool, pool.usedCells > 1000 { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    let before = try #require(await host.status().batching?.kvPool)
    let others = kept.map { request in Task { try await host.complete(model: model, request: request).text } }
    try await Task.sleep(for: .milliseconds(300))
    doomed.cancel()
    await #expect(throws: (any Error).self) { _ = try await doomed.value }
    let answers = [try await others[0].value, try await others[1].value]
    let after = try #require(await host.status().batching?.kvPool)
    print("row1206: cancel before \(before.usedCells) used; after \(after)")
    #expect(answers == alone, "the other requests' answers are unchanged")
    #expect(after.usedCells == 0 && after.waitingPagedOut == 0, "the cancelled request's cells (or copy) were freed")
    #expect(after.pagedInMismatched ?? 0 == 0)
    try Self.write(["test": "aCancelledRequestFreesItsCellsAndTheOthersAreUnchanged", "usedBeforeCancel": before.usedCells,
      "equal": answers == alone, "pool": Self.json(after)])
    await host.shutdown()
  }

  @Test func partitionsShareNoCellsAndUnloadingFreesThePool() async throws {
    guard let (host, model) = await host() else { return }
    try await paged(host, model)
    let system = "You are a careful assistant for a hardware store. " + String(repeating: "Always be polite and precise. ", count: 20)
    let holder = Task { try await host.complete(model: model, request: request("Count from 1 to 60, separated by commas.", system: system, maxTokens: 200, partition: "p1")) }
    for _ in 0..<1000 {
      if let batching = await host.status().batching, batching.running >= 1, batching.steps > 3 { break }
      try await Task.sleep(for: .milliseconds(5))
    }
    let (other, otherSamples) = try await observing(host) {
      try await host.complete(model: model, request: request("Name one tool.", system: system, maxTokens: 24, partition: "p2"))
    }
    #expect(other.cachedPromptTokens == 0, "another partition shares no cells")
    #expect(otherSamples.allSatisfy { $0.sharedCells == 0 }, "no cell was held by two partitions")
    let (same, sameSamples) = try await observing(host) {
      try await host.complete(model: model, request: request("Name one tool.", system: system, maxTokens: 24, partition: "p1"))
    }
    #expect(same.cachedPromptTokens >= 32, "the same partition shares its prompt's cells")
    #expect(sameSamples.contains { $0.sharedCells > 0 }, "shared cells are reported")
    _ = try await holder.value

    // An unload asked for while a request waits paged out waits for the running requests (the
    // exclusive turn); nothing paged out is lost, and the pool goes with the model.
    let pressure = (0..<4).map { index in
      Task { try await host.complete(model: model, request: request(Self.document + "Retell entry \(index) as a long story.", maxTokens: 500, partition: "u\(index)")) }
    }
    var paged = false
    for _ in 0..<4000 {
      if let pool = await host.status().batching?.kvPool, pool.waitingPagedOut > 0 { paged = true; break }
      try await Task.sleep(for: .milliseconds(5))
    }
    #expect(paged, "a request waited paged out")
    let footprint = (EngineModelHost.processFootprint() ?? 0)
    let unloading = Task { try await host.unload() }
    var completed = 0
    for task in pressure { if case .success(let answer) = await task.result, answer.outputTokens > 0 { completed += 1 } }
    _ = try await unloading.value
    #expect(completed == 4, "every request, paged out or not, completed before the unload")
    #expect(await host.status().batching == nil, "the pool is gone with the model")
    let released = (EngineModelHost.processFootprint() ?? 0)
    print("row1206: unload footprint \(footprint) -> \(released); completed \(completed) of 4")
    #expect(released < footprint)
    try Self.write(["test": "partitionsShareNoCellsAndUnloadingFreesThePool", "otherPartitionCached": other.cachedPromptTokens,
      "samePartitionCached": same.cachedPromptTokens, "maxSharedOtherPartition": otherSamples.map(\.sharedCells).max() ?? 0,
      "maxSharedSamePartition": sameSamples.map(\.sharedCells).max() ?? 0, "pagedBeforeUnload": paged,
      "completedAcrossUnload": completed, "footprintBefore": footprint, "footprintAfter": released])
    await host.shutdown()
  }

  static func json(_ pool: EngineKVPoolStatus) -> Any {
    (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(pool))) ?? [:]
  }

  /// Appends one result line to the receipt file named by ORVLET_ROW1206_RECEIPT.
  static func write(_ object: [String: Any]) throws {
    guard let receipt else { return }
    let line = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) + Data([0x0A])
    if let handle = FileHandle(forWritingAtPath: receipt) {
      try handle.seekToEnd(); try handle.write(contentsOf: line); try handle.close()
    } else {
      try line.write(to: URL(fileURLWithPath: receipt))
    }
  }
}

private final class PoolSamples: @unchecked Sendable {
  private let lock = NSLock()
  private var samples: [EngineKVPoolStatus] = []
  func add(_ value: EngineKVPoolStatus) { lock.withLock { if samples.last != value { samples.append(value) } } }
  var values: [EngineKVPoolStatus] { lock.withLock { samples } }
}
