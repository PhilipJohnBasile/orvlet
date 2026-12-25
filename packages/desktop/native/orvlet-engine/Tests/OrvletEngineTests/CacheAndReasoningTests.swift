// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Prompt cache partitions, cache statistics and clearing, saved slots, reasoning control and
/// parser diagnostics (specs/orvlet-engine-cache-and-reasoning.md), without a model.
@Suite(.serialized) struct CacheAndReasoningTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "7", count: 64)

  /// A key/value cache holding `tokens` positions (one layer, one head, head size 4).
  static func cache(_ tokens: Int) -> [KVCache] {
    let layer = KVCacheSimple()
    _ = layer.update(keys: MLXArray.zeros([1, 1, tokens, 4]), values: MLXArray.zeros([1, 1, tokens, 4]))
    return [layer]
  }

  static func reserve(_ governor: EngineGovernor) -> (Int, UInt64) throws -> NativeMemoryLease {
    { tokens, rowBytes in try governor.reserveModelMemory(NativeMemoryEstimate(cacheBytes: UInt64(tokens) * 1024, overheadBytes: rowBytes), job: UUID().uuidString) }
  }

  static func boundary(tokens: Int? = nil) -> NativePromptBoundaryRow {
    NativePromptBoundaryRow(MLXArray.zeros([1, 1, 16]), schedule: tokens.flatMap { NativePromptSchedule.standard(tokens: $0) })!
  }

  /// One request's use of the store: take, then keep the cache of `prompt`.
  @discardableResult
  static func turn(_ store: NativePromptReuse, _ partition: PromptCachePartition, _ prompt: [Int], governor: EngineGovernor,
    key: String = "model/upstream") -> Int {
    let admission = store.begin(partition: partition)
    let reused = store.take(admission: admission, key: key, partition: partition, prompt: prompt,
      schedule: NativePromptSchedule.standard(tokens: prompt.count))
    let kept: [KVCache]
    if let reused {
      // The request prefills the rest of its prompt into the reused cache.
      let extra = prompt.count - reused.tokens
      for layer in reused.cache where extra > 0 { _ = layer.update(keys: MLXArray.zeros([1, 1, extra, 4]), values: MLXArray.zeros([1, 1, extra, 4])) }
      kept = reused.cache
    } else { kept = cache(prompt.count) }
    _ = store.stage(admission: admission, key: key, partition: partition, prompt: prompt,
      cache: kept, boundary: Self.boundary(tokens: prompt.count))
    store.commit(reserve: reserve(governor))
    return reused?.tokens ?? 0
  }

  // MARK: Partitions

  @Test func shortFollowUpReusesTheSharedPrefixOffTheChunkGrid() {
    let governor = EngineGovernor(observeSystem: false)
    let partition = PromptCachePartition(key: "row2141", salt: nil)
    let store = NativePromptReuse()
    // Row 2141: both prompts sit inside one chunk, so no chunk edge is shared; the follow-up diverges
    // at token 20 of 24 (the generation prompt) and still resumes at the shared 20 tokens.
    let first = Array(1...24)
    #expect(Self.turn(store, partition, first, governor: governor) == 0)
    let second = Array(1...20) + Array(100...140)
    #expect(Self.turn(store, partition, second, governor: governor) == 20)
    // And a follow-up that extends the whole kept prompt resumes at its end.
    let third = second + Array(200...230)
    #expect(Self.turn(store, partition, third, governor: governor) == second.count)
  }

  @Test func partitionIDsAreStableSeparateAndNeverCarryTheKey() {
    let a = PromptCachePartition(key: "task-a", salt: nil)
    #expect(a == PromptCachePartition(key: "task-a", salt: nil))
    #expect(a != PromptCachePartition(key: "task-b", salt: nil))
    #expect(a != PromptCachePartition(key: nil, salt: "task-a"), "a key and an equal salt are different partitions")
    #expect(a != PromptCachePartition(key: "task-a", salt: "tenant"))
    #expect(PromptCachePartition(key: nil, salt: nil) == .default)
    #expect(a.id.hasPrefix("pc-") && a.id.count == 19 && !a.id.contains("task"))
    #expect(PromptCachePartition(id: a.id) == a)
    #expect(PromptCachePartition(id: "default") == .default)
    for bad in ["", "pc-", "pc-0123456789ABCDEF", "pc-0123456789abcde", "../x", "default "] {
      #expect(PromptCachePartition(id: bad) == nil, "\(bad)")
    }
  }

  @Test func automaticColdTierAcceptsOnlyFullPrecisionUnconfiguredKV() {
    let quantizedConfiguration = KVCacheConfiguration(strategy: .turboQuant(.balanced),
      compatibility: .requireAllLayers)
    #expect(NativeMLXEngine.supportsAutomaticPromptCachePersistence(precision: .float16,
      cacheConfiguration: nil))
    #expect(!NativeMLXEngine.supportsAutomaticPromptCachePersistence(precision: .int8,
      cacheConfiguration: nil))
    #expect(!NativeMLXEngine.supportsAutomaticPromptCachePersistence(precision: .int4,
      cacheConfiguration: nil))
    #expect(!NativeMLXEngine.supportsAutomaticPromptCachePersistence(precision: .float16,
      cacheConfiguration: quantizedConfiguration))
  }

  @Test func requestsParseKeysSaltsAndThinking() throws {
    func parse(_ object: [String: Any], anthropic: Bool = false) throws -> LocalInferenceRequest {
      var body = object
      body["messages"] = [["role": "user", "content": "hi"]]
      if anthropic { body["max_tokens"] = 8 }
      return try LocalAPIRequest(body: try JSONSerialization.data(withJSONObject: body), anthropic: anthropic).inference
    }
    #expect(try parse([:]).cachePartition == .default)
    #expect(try parse(["prompt_cache_key": "k"]).cachePartition == PromptCachePartition(key: "k", salt: nil))
    #expect(try parse(["cache_salt": "s"]).cachePartition == PromptCachePartition(key: nil, salt: "s"))
    #expect(try parse(["cache_salt": "s"], anthropic: true).cachePartition == PromptCachePartition(key: nil, salt: "s"))
    #expect(!(try parse([:]).automaticPromptCacheEligible))
    #expect(try parse(["orvlet_prompt_cache_eligible": true]).automaticPromptCacheEligible)
    #expect(!(try parse(["orvlet_prompt_cache_eligible": false]).automaticPromptCacheEligible))
    #expect(throws: (any Error).self) { try parse(["orvlet_prompt_cache_eligible": "true"]) }
    #expect(throws: (any Error).self) { try parse(["orvlet_prompt_cache_eligible": 1]) }
    #expect(throws: (any Error).self) { try parse(["orvlet_prompt_cache_eligible": NSNull()]) }
    for bad: Any in [3, "", String(repeating: "x", count: 257), "a\u{0}b"] {
      #expect(throws: (any Error).self) { try parse(["prompt_cache_key": bad]) }
      #expect(throws: (any Error).self) { try parse(["cache_salt": bad]) }
    }
    #expect(try parse([:]).thinking == nil)
    #expect(try parse(["chat_template_kwargs": ["enable_thinking": true]]).thinking == true)
    #expect(try parse(["chat_template_kwargs": ["enable_thinking": false]]).thinking == false)
    #expect(try parse(["reasoning_effort": "none"]).thinking == false)
    #expect(try parse(["reasoning_effort": "off"]).thinking == false)
    #expect(try parse(["reasoning_effort": "off"]).reasoningEffort == "none")
    #expect(try parse(["reasoning_effort": "high"]).thinking == true)
    #expect(try parse(["reasoning_effort": "xhigh"]).thinking == true)
    #expect(try parse(["reasoning_effort": "xhigh"]).reasoningEffort == "high")
    #expect(try parse(["reasoning_effort": "high", "chat_template_kwargs": ["enable_thinking": true]]).thinking == true)
    #expect(try parse(["reasoning_effort": "xhigh", "chat_template_kwargs": ["enable_thinking": true]]).thinking == true)
    #expect(try parse(["reasoning_effort": "off", "chat_template_kwargs": ["enable_thinking": false]]).thinking == false)
    #expect(try parse(["reasoning_effort": "high", "reasoning_control": false]).reasoningControl == false)
    #expect(throws: (any Error).self) { try parse(["reasoning_effort": "none", "chat_template_kwargs": ["enable_thinking": true]]) }
    #expect(throws: (any Error).self) { try parse(["reasoning_effort": "off", "chat_template_kwargs": ["enable_thinking": true]]) }
    #expect(throws: (any Error).self) { try parse(["reasoning_effort": "xhigh", "chat_template_kwargs": ["enable_thinking": false]]) }
    #expect(throws: (any Error).self) { try parse(["reasoning_effort": "extreme"]) }
    #expect(throws: (any Error).self) { try parse(["chat_template_kwargs": ["enable_thinking": true, "other": 1]]) }
    // Anthropic /v1/messages accepts between_tools (Sonnet 5.5 disabled level) as initial thinking off.
    let betweenTools = try parse(["thinking": ["type": "between_tools"]], anthropic: true)
    #expect(betweenTools.thinking == false)
    #expect(throws: (any Error).self) { try parse(["thinking": ["type": "between_tools", "budget_tokens": 512]], anthropic: true) }
    // Row 2210 allows structured output with thinking on.
    let structured = try parse(["reasoning_effort": "high", "response_format": ["type": "json_object"]])
    #expect(structured.thinking == true)
    #expect(structured.responseFormat != nil)
    #expect(throws: (any Error).self) { try parse(["reasoning_effort": "high", "logprobs": true]) }
    #expect(throws: (any Error).self) { try parse(["reasoning_effort": "high"], anthropic: true) }
    #expect(throws: (any Error).self) { try parse(["thinking": ["type": "enabled", "budget_tokens": 1024]], anthropic: true) }
  }

  // MARK: Store: isolation, statistics, clearing

  @Test func twoSaltsWithTheSamePrefixNeverShareACache() {
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    let a = PromptCachePartition(key: nil, salt: "tenant-a"), b = PromptCachePartition(key: nil, salt: "tenant-b")
    let prefix = Array(1...512)
    #expect(Self.turn(store, a, prefix, governor: governor) == 0)
    // The same prompt under another salt: no hit, and a's cache is untouched.
    #expect(Self.turn(store, b, prefix, governor: governor) == 0)
    #expect(Self.turn(store, .default, prefix, governor: governor) == 0, "no key is its own partition too")
    // Each partition reuses only its own cache.
    #expect(Self.turn(store, a, prefix + [513], governor: governor) == 512)
    #expect(Self.turn(store, b, prefix + [999], governor: governor) == 512)
    let stats = store.stats(enabled: true) { UInt64($0) * 1024 }
    #expect(stats.entries == 3)
    let byID = Dictionary(uniqueKeysWithValues: stats.partitions.map { ($0.id, $0) })
    #expect(byID[a.id]?.hits == 1 && byID[a.id]?.misses == 1)
    #expect(byID[b.id]?.hits == 1 && byID[b.id]?.misses == 1)
    #expect(byID["default"]?.hits == 0 && byID["default"]?.misses == 1)
  }

  @Test func statisticsAreExactAndClearsDropOnlyWhatTheyName() {
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    let a = PromptCachePartition(key: "a", salt: nil), b = PromptCachePartition(key: "b", salt: nil)
    Self.turn(store, a, Array(1...10), governor: governor)            // miss, keeps 10
    Self.turn(store, a, Array(1...10), governor: governor)            // exact hit 10, keeps 10
    Self.turn(store, b, Array(100...119), governor: governor)         // miss, keeps 20
    Self.turn(store, a, [5, 6, 7], governor: governor)                // miss (no shared prefix), keeps 3
    var stats = store.stats(enabled: true) { UInt64($0) * 1024 }
    #expect(stats.requests == 4 && stats.hits == 1 && stats.misses == 3)
    #expect(stats.hitRate == 0.25)
    #expect(stats.reusedTokens == 10 && stats.promptTokens == 10 + 10 + 20 + 3)
    #expect(stats.entries == 2 && stats.tokens == 23 && stats.bytes == 23 * 1024 + 2 * Self.boundary().bytes)
    #expect(store.retainedTokens == 23)
    // Clearing one partition leaves the other.
    let clearedB = store.clear(b)
    #expect(clearedB.cleared == 1 && clearedB.tokens == 20)
    stats = store.stats(enabled: true) { UInt64($0) * 1024 }
    #expect(stats.entries == 1 && stats.tokens == 3)
    #expect(stats.partitions.first { $0.id == b.id }?.retained == false)
    #expect(stats.partitions.first { $0.id == b.id }?.requests == 1, "counters survive a clear")
    let clearedAll = store.clear()
    #expect(clearedAll.cleared == 1 && clearedAll.tokens == 3)
    stats = store.stats(enabled: true) { UInt64($0) * 1024 }
    #expect(stats.entries == 0 && stats.tokens == 0 && stats.bytes == 0 && stats.requests == 4)
    #expect(governor.reservedBytes == 0, "cleared caches release their reservations")
  }

  @Test func aClearDuringARequestKeepsNothingForIt() {
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    let a = PromptCachePartition(key: "a", salt: nil), b = PromptCachePartition(key: "b", salt: nil)
    Self.turn(store, b, Array(1...8), governor: governor)
    for clearAll in [true, false] {
      let admission = store.begin(partition: a)
      _ = store.take(admission: admission, key: "model/upstream", partition: a, prompt: Array(1...10))
      if clearAll { store.clear() } else { store.clear(a) }
      #expect(!store.stage(admission: admission, key: "model/upstream", partition: a,
        prompt: Array(1...10), cache: Self.cache(10)))
      store.commit(reserve: Self.reserve(governor))
      #expect(store.retained(a) == nil, "clearAll: \(clearAll)")
    }
    // A clear of another partition does not stop it.
    let admission = store.begin(partition: a)
    _ = store.take(admission: admission, key: "model/upstream", partition: a, prompt: Array(1...10))
    store.clear(b)
    #expect(store.stage(admission: admission, key: "model/upstream", partition: a,
      prompt: Array(1...10), cache: Self.cache(10)))
    store.commit(reserve: Self.reserve(governor))
    #expect(store.retained(a)?.tokens.count == 10)
  }

  @Test func theStoreKeepsEightPartitionsAndEvictsTheLeastRecentlyUsed() {
    let store = NativePromptReuse(), governor = EngineGovernor(observeSystem: false)
    let partitions = (0..<9).map { PromptCachePartition(key: "task-\($0)", salt: nil) }
    for partition in partitions { Self.turn(store, partition, Array(1...4), governor: governor) }
    #expect(store.stats(enabled: true) { UInt64($0) }.entries == NativePromptReuse.maximumEntries)
    #expect(store.retained(partitions[0]) == nil)
    #expect(store.retained(partitions[8]) != nil)
  }

  @Test func aRefusedReservationEvictsOtherPartitionsFirst() {
    // 64 KiB of room: two 20-token caches (20 KiB each) fit, a 40-token one needs an eviction.
    let governor = EngineGovernor(budget: NativeMemoryBudget(physical: 128 << 10, recommended: 64 << 10),
      observeSystem: false, systemAvailable: { nil })
    let store = NativePromptReuse()
    let a = PromptCachePartition(key: "a", salt: nil), b = PromptCachePartition(key: "b", salt: nil),
      c = PromptCachePartition(key: "c", salt: nil)
    Self.turn(store, a, Array(1...20), governor: governor)
    Self.turn(store, b, Array(1...20), governor: governor)
    Self.turn(store, c, Array(1...40), governor: governor)
    #expect(store.retained(c) != nil)
    #expect(store.retained(a) == nil, "the least recently used partition made room")
  }

  @Test func clearDuringColdReadRejectsTheRestoreButUnrelatedClearDoesNot() throws {
    let governor = EngineGovernor(observeSystem: false)
    let store = NativePromptReuse()
    let selected = PromptCachePartition(key: "cold-read", salt: nil)
    let unrelated = PromptCachePartition(key: "other-task", salt: nil)
    let prompt = Array(1...4), row = Self.boundary(tokens: 4)
    let clearedAdmission = store.begin(partition: selected)
    _ = store.clear(selected)
    let refusedLease = try Self.reserve(governor)(prompt.count, row.bytes)
    #expect(!store.installAdmitted(key: "model/upstream", partition: selected, tokens: prompt,
      cache: Self.cache(prompt.count), boundary: row, lease: refusedLease, admission: clearedAdmission))
    #expect(store.take(admission: clearedAdmission, key: "model/upstream", partition: selected,
      prompt: prompt, schedule: .standard(tokens: prompt.count))?.tokens == nil)

    let currentAdmission = store.begin(partition: selected)
    _ = store.clear(unrelated)
    let admittedLease = try Self.reserve(governor)(prompt.count, row.bytes)
    #expect(store.installAdmitted(key: "model/upstream", partition: selected, tokens: prompt,
      cache: Self.cache(prompt.count), boundary: row, lease: admittedLease, admission: currentAdmission))
    #expect(store.take(admission: currentAdmission, key: "model/upstream", partition: selected,
      prompt: prompt, schedule: .standard(tokens: prompt.count))?.tokens == prompt.count)
    var renamed = false
    #expect(store.commitIfAdmitted(currentAdmission) { renamed = true })
    #expect(renamed)
    _ = store.clear(selected)
    renamed = false
    #expect(!store.commitIfAdmitted(currentAdmission) { renamed = true })
    #expect(!renamed, "clear and the final disk rename share the same admission lock")
  }

  // MARK: Slots: names and path confinement

  @Test func slotNamesAndPathsStayInTheEngineFolder() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-slots-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let slots = PromptCacheSlots(stateDirectory: root)
    for good in ["a", "task-1", "Task_2", String(repeating: "x", count: 64)] { #expect(PromptCacheSlots.validName(good), "\(good)") }
    for bad in ["", "..", "../etc/passwd", "a/b", "a.b", ".hidden", "-lead", "_lead", "%2E%2E", "..%2F..%2Fetc",
      "a b", "a\u{0}", "ü", String(repeating: "x", count: 65), "/abs"] {
      #expect(!PromptCacheSlots.validName(bad), "\(bad)")
      #expect(throws: EngineAPIFailure.self) { try slots.file(bad) }
    }
    let file = try slots.file("task-1")
    #expect(file.deletingLastPathComponent().path == root.appendingPathComponent("cache-slots").resolvingSymlinksInPath().path)
    var info = stat()
    #expect(lstat(slots.folder.path, &info) == 0 && info.st_mode & 0o777 == 0o700)
    // A link planted in the folder is refused, not followed.
    let target = root.appendingPathComponent("outside.txt")
    try Data("secret".utf8).write(to: target)
    try FileManager.default.createSymbolicLink(at: slots.folder.appendingPathComponent("evil.safetensors"), withDestinationURL: target)
    #expect(throws: EngineAPIFailure.self) { try slots.file("evil") }
    #expect(throws: EngineAPIFailure.self) { try slots.erase("evil") }
    #expect(FileManager.default.fileExists(atPath: target.path))
    #expect(slots.list().isEmpty, "links are not listed")
    #expect(throws: EngineAPIFailure.self) { try slots.existing("missing") }
    // A link in place of the folder itself is refused.
    let other = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-slots-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: other) }
    try FileManager.default.createDirectory(at: other, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(at: other.appendingPathComponent("cache-slots"), withDestinationURL: root)
    #expect(throws: EngineAPIFailure.self) { try PromptCacheSlots(stateDirectory: other).file("task-1") }
  }

  @Test func aSavedSlotIsPrivateAndCapped() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-slots-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let slots = PromptCacheSlots(stateDirectory: root)
    let info = try slots.save(name: "one", cache: Self.cache(6), metadata: ["orvlet.tokenCount": "6", "orvlet.modelId": "m"],
      estimatedBytes: 6 * 16)
    #expect(info.tokens == 6 && info.model == "m" && info.bytes > 0)
    var status = stat()
    #expect(stat(try slots.file("one").path, &status) == 0 && status.st_mode & 0o777 == 0o600)
    #expect(slots.list().map(\.name) == ["one"])
    #expect(PromptCacheSlots.readMetadata(try slots.file("one"))["orvlet.format"] == PromptCacheSlots.formatVersion)
    #expect(throws: EngineAPIFailure.self) {
      try slots.save(name: "huge", cache: Self.cache(6), metadata: [:], estimatedBytes: PromptCacheSlots.maximumSlotBytes + 1)
    }
    #expect(!FileManager.default.fileExists(atPath: try slots.file("huge").path), "a refused save leaves nothing behind")
    let leftovers = try FileManager.default.contentsOfDirectory(atPath: slots.folder.path).filter { $0.hasPrefix(".tmp-") }
    #expect(leftovers.isEmpty)
    try slots.erase("one")
    #expect(slots.list().isEmpty)
  }

  // MARK: Reasoning: splitting and forcing

  @Test func reasoningTextIsSplitFromTheAnswerAcrossChunks() {
    func run(_ chunks: [String], inside: Bool = false) -> (String, String) {
      var splitter = ReasoningTextSplitter(start: "<think>", end: "</think>", startsInside: inside)
      var reasoning = "", content = ""
      for chunk in chunks { let part = splitter.append(chunk); reasoning += part.reasoning; content += part.content }
      let rest = splitter.finish(); reasoning += rest.reasoning; content += rest.content
      return (reasoning, content)
    }
    #expect(run(["<thi", "nk>\nplan", " it</th", "ink>\n\nThe", " answer."]) == ("\nplan it", "The answer."))
    #expect(run(["reason", "ing</think>\n\nok"], inside: true) == ("reasoning", "ok"))
    #expect(run(["Plain answer, no tags."]) == ("", "Plain answer, no tags."))
    #expect(run(["<", "html>x"]) == ("", "<html>x"))
    #expect(run(["<think>", "unfinished"]) == ("unfinished", ""))
    #expect(run(["<think></think>", "\n\nanswer"]) == ("", "answer"))
  }

  @Test func theProcessorForcesTheTransitionOnlyWhenAskedAndInsideReasoning() {
    let control = EngineReasoningControl(completionID: "chatcmpl-test", partition: .default)
    // start 100, end 101, forced transition [7, 101, 8].
    let processor = ReasoningControlProcessor(start: [100], ends: [[101]], forced: [7, 101, 8], promptTokens: [1, 2, 3],
      control: control)
    control.begin(thinking: true, armed: true)
    #expect(!processor.inside)
    let logits = MLXArray.zeros([1, 200])
    #expect(processor.process(logits: logits).argMax(axis: -1).item(Int.self) == 0, "untouched before the end is asked")
    #expect(control.requestEnd() == .accepted)
    #expect(control.requestEnd() == .alreadyEnding)
    // Not inside reasoning yet: nothing is forced.
    _ = processor.process(logits: logits)
    #expect(!processor.isForcing)
    processor.observe(100)
    #expect(processor.inside)
    processor.observe(42)
    for expected in [7, 101, 8] {
      let masked = processor.process(logits: logits)
      #expect(masked.argMax(axis: -1).item(Int.self) == expected)
      #expect(processor.isForcing)
      processor.observe(expected)
    }
    #expect(!processor.inside && !processor.isForcing)
    #expect(control.currentState == .over)
    #expect(control.requestEnd() == .alreadyOver)
  }

  @Test func aPromptThatOpensTheReasoningStartsInsideIt() {
    #expect(ReasoningControlProcessor.endsInside([5, 100, 9], start: [100], ends: [[101]]))
    #expect(!ReasoningControlProcessor.endsInside([5, 100, 9, 101, 3], start: [100], ends: [[101]]))
    #expect(ReasoningControlProcessor.endsInside([100, 101, 4, 100], start: [100], ends: [[101]]))
    #expect(!ReasoningControlProcessor.endsInside([1, 2], start: [100], ends: [[101]]))
  }

  @Test func aNaturalEndClosesTheReasoningWithoutForcing() {
    let control = EngineReasoningControl(completionID: "chatcmpl-natural", partition: .default)
    let processor = ReasoningControlProcessor(start: [100], ends: [[50, 51]], forced: [7, 50, 51], promptTokens: [100],
      control: control)
    control.begin(thinking: true, armed: true)
    #expect(processor.inside)
    processor.observe(50) // half of the end delimiter
    #expect(control.requestEnd() == .accepted)
    _ = processor.process(logits: MLXArray.zeros([1, 64]))
    #expect(!processor.isForcing, "a half-generated end finishes on its own")
    processor.observe(51)
    #expect(!processor.inside && control.currentState == .over)
  }

  // MARK: Routes

  @Test func cacheRoutesNeedTheTokenAndValidateTheirBodies() async throws {
    let engine = FixtureCacheEngine()
    let server = LocalModelServer(responder: engine, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    func call(_ method: String, _ path: String, _ body: String? = nil, token: String? = Self.token) async throws -> (Int, [String: Any]) {
      let reply = try await http(port, method, path: path, token: token, body: body.map { Data($0.utf8) },
        contentType: body == nil ? nil : "application/json")
      return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:])
    }
    for path in ["/v1/cache/stats", "/orvlet/parsers", "/orvlet/cache/slots"] {
      #expect(try await call("GET", path, token: nil).0 == 401, "\(path)")
    }
    #expect(try await call("POST", "/orvlet/cache/clear", "{}", token: nil).0 == 401)
    #expect(try await call("POST", "/v1/chat/completions/control", #"{"id":"x","action":"reasoning_end"}"#, token: nil).0 == 401)

    let (status, stats) = try await call("GET", "/v1/cache/stats")
    #expect(status == 200 && stats["object"] as? String == "orvlet.cache_stats" && stats["maximumEntries"] as? Int == 8)
    #expect(try await call("POST", "/v1/cache/stats").0 == 405)
    let cleared = try await call("POST", "/orvlet/cache/clear", "{}")
    #expect(cleared.0 == 200 && cleared.1["cleared"] as? Int == 2)
    #expect(engine.cleared.last == .some(nil))
    #expect(try await call("POST", "/orvlet/cache/clear", #"{"prompt_cache_key":"k"}"#).0 == 200)
    #expect(engine.cleared.last == .some(PromptCachePartition(key: "k", salt: nil)))
    let id = PromptCachePartition(key: "k", salt: nil).id
    #expect(try await call("POST", "/orvlet/cache/partitions/\(id)/clear").0 == 200)
    #expect(try await call("POST", "/orvlet/cache/partitions/not-an-id/clear").0 == 400)
    #expect(try await call("POST", "/orvlet/cache/clear", #"{"partition":"bad"}"#).0 == 400)
    #expect(try await call("POST", "/orvlet/cache/clear", #"{"everything":true}"#).0 == 400)
    #expect(try await call("POST", "/orvlet/cache/clear", #"{"prompt_cache_key":""}"#).0 == 400)
    // Traversal in a slot name never reaches the engine.
    for name in ["..%2F..%2Fetc%2Fpasswd", "%2E%2E", "a.b", "..."] {
      #expect(try await call("POST", "/orvlet/cache/slots/\(name)/save", "{}").0 == 400, "\(name)")
    }
    #expect(engine.savedNames.isEmpty)
    let raw = try rawExchange(port: port, request: Data(
      "POST /orvlet/cache/slots/../../etc/save HTTP/1.1\r\nHost: 127.0.0.1:\(port)\r\nAuthorization: Bearer \(Self.token)\r\nContent-Length: 0\r\n\r\n".utf8))
    #expect(raw.hasPrefix("HTTP/1.1 404") || raw.hasPrefix("HTTP/1.1 400"), "\(raw.prefix(40))")
    #expect(engine.savedNames.isEmpty)
    #expect(try await call("POST", "/orvlet/cache/slots/task-1/save", #"{"cache_salt":"s"}"#).0 == 200)
    #expect(engine.savedNames == ["task-1"])
    #expect(try await call("POST", "/orvlet/cache/slots/task-1/save", #"{"path":"/tmp/x"}"#).0 == 400, "no path field")
    #expect(try await call("DELETE", "/orvlet/cache/slots/task-1").0 == 200)
    let parsers = try await call("GET", "/orvlet/parsers")
    #expect(parsers.0 == 200 && parsers.1["object"] as? String == "orvlet.parsers" && parsers.1["loaded"] is NSNull)
    #expect(((parsers.1["available"] as? [String: Any])?["toolCalls"] as? [Any])?.isEmpty == false)
  }

  @Test func theControlRouteEndsOnlyARunningThinkingRequest() async throws {
    let server = LocalModelServer(responder: FixtureCacheEngine(), port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    func control(_ body: String) async throws -> (Int, [String: Any]) {
      let reply = try await http(port, "POST", path: "/v1/chat/completions/control", token: Self.token, body: Data(body.utf8),
        contentType: "application/json")
      return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:])
    }
    #expect(try await control(#"{"id":"chatcmpl-none","action":"reasoning_end"}"#).0 == 404)
    #expect(try await control(#"{"id":"chatcmpl-none","action":"stop"}"#).0 == 400)
    #expect(try await control(#"{"action":"reasoning_end"}"#).0 == 400)
    let thinking = EngineReasoningControl(completionID: "chatcmpl-think", partition: PromptCachePartition(key: "task", salt: nil))
    let plain = EngineReasoningControl(completionID: "chatcmpl-plain", partition: .default)
    let unarmed = EngineReasoningControl(completionID: "chatcmpl-unarmed", partition: .default)
    server.requestControls.register(thinking); server.requestControls.register(plain); server.requestControls.register(unarmed)
    thinking.begin(thinking: true, armed: true)
    plain.begin(thinking: false, armed: false)
    unarmed.begin(thinking: true, armed: false)
    #expect(try await control(#"{"id":"chatcmpl-plain","action":"reasoning_end"}"#).0 == 409)
    #expect(try await control(#"{"id":"chatcmpl-unarmed","action":"reasoning_end"}"#).0 == 409)
    let ended = try await control(#"{"prompt_cache_key":"task","action":"reasoning_end"}"#)
    #expect(ended.0 == 200 && ended.1["success"] as? Bool == true && ended.1["id"] as? String == "chatcmpl-think")
    #expect(thinking.endRequested)
    let again = try await control(#"{"id":"chatcmpl-think","action":"reasoning_end"}"#)
    #expect(again.0 == 409 && again.1["success"] as? Bool == false)
    #expect(try await control(#"{"prompt_cache_key":"other","action":"reasoning_end"}"#).0 == 404)
    server.requestControls.unregister(thinking)
    #expect(try await control(#"{"id":"chatcmpl-think","action":"reasoning_end"}"#).0 == 404)
  }
}

/// A responder with a scripted cache controller, so the routes can be tested without a model.
final class FixtureCacheEngine: LocalModelResponding, EngineCacheControlling, @unchecked Sendable {
  private let lock = NSLock()
  private var clearedValue: [PromptCachePartition?] = []
  private var savedValue: [String] = []
  var cleared: [PromptCachePartition?] { lock.withLock { clearedValue } }
  var savedNames: [String] { lock.withLock { savedValue } }

  func modelIdentifiers() async -> [String] { ["fixture-model"] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    LocalChatCompletion(text: "ok", promptTokens: 1, outputTokens: 1)
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "no streaming")
  }
  func promptCacheStats() async -> PromptCacheStats {
    NativePromptReuse().stats(enabled: true) { UInt64($0) }
  }
  func clearPromptCache(_ partition: PromptCachePartition?) async -> (cleared: Int, tokens: Int) {
    lock.withLock { clearedValue.append(partition) }
    return (partition == nil ? 2 : 1, 10)
  }
  func listCacheSlots() async throws -> [PromptCacheSlots.Info] { [] }
  func saveCacheSlot(_ name: String, partition: PromptCachePartition) async throws -> PromptCacheSlots.Info {
    guard PromptCacheSlots.validName(name) else { throw EngineAPIFailure.invalid("bad name") }
    lock.withLock { savedValue.append(name) }
    return .init(name: name, bytes: 1, tokens: 1, model: nil, createdAt: nil)
  }
  func restoreCacheSlot(_ name: String, partition: PromptCachePartition) async throws -> Int { 1 }
  func eraseCacheSlot(_ name: String) async throws {
    guard PromptCacheSlots.validName(name) else { throw EngineAPIFailure.invalid("bad name") }
  }
  func parsers() async -> EngineParsers { EngineParsers(loaded: nil, available: EngineParsers.available) }
}
