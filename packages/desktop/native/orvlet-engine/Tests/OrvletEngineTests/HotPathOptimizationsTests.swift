// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing

@testable import OrvletEngine

private final class HotPathBatchFixtureModel: Module, LanguageModel {
  override init() {
    super.init()
  }

  func prepare(
    _ input: LMInput, cache: [KVCache], state: LMOutput.State?, prefill: PrefillParameters
  ) throws -> PrepareResult {
    .tokens(input.text)
  }

  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput
  {
    let rows = input.tokens.dim(0)
    let count = input.tokens.dim(1)
    let hidden = input.tokens.asType(.float32).reshaped(rows, count, 1)
    let mask = createAttentionMask(h: hidden, cache: cache?.first)
    let x = input.tokens.asType(.float32).reshaped(rows, 1, count, 1)
    var attended = x
    for layer in cache ?? [] {
      attended = attentionWithCacheUpdate(
        queries: x, keys: x, values: x, cache: layer, scale: 1, mask: mask)
    }
    let logits = concatenated(
      [x.reshaped(rows, count, 1), attended.reshaped(rows, count, 1)], axis: -1)
    return LMOutput(logits: logits)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    callAsFunction(.init(tokens: inputs), cache: cache, state: nil).logits
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    [KVCacheSimple()]
  }
}

private struct HotPathFixtureTokenizer: Tokenizer {
  var bosToken: String? { nil }
  var eosToken: String? { nil }
  var unknownToken: String? { nil }

  func encode(text: String, addSpecialTokens: Bool) -> [Int] { [1, 2] }
  func decode(tokenIds: [Int], skipSpecialTokens: Bool) -> String { "" }
  func convertTokenToId(_ token: String) -> Int? { nil }
  func convertIdToToken(_ id: Int) -> String? { nil }

  func applyChatTemplate(
    messages: [[String: any Sendable]],
    tools: [[String: any Sendable]]?,
    additionalContext: [String: any Sendable]?
  ) throws -> [Int] {
    [1, 2]
  }
}

private struct HotPathFixtureInputProcessor: UserInputProcessor {
  func prepare(input: UserInput) async throws -> LMInput {
    LMInput(tokens: MLXArray([Int32(1), Int32(2)]))
  }
}

@Suite(.serialized)
struct HotPathOptimizationsTests {
  init() {
    MetalLibraryAnchor.register
  }

  // MARK: - 1. NativeReasoningBudgetLoopProcessorRow1703 Deferred Token Pipeline

  @Test func reasoningBudgetProcessorDefersSampleAndFlushesDeterministically() {
    let processor = NativeReasoningBudgetLoopProcessorRow1703(
      thinkingBudget: 3,
      loopGuard: false,
      forcedCloseTokens: [90, 91],
      startTokens: [10],
      endTokens: [90, 91],
      startsInsideThinking: true
    )

    let baseLogits = MLXArray([Float(1), Float(2), Float(3), Float(4)])
    // Step 1: sample token 11 — buffered as deferredToken without immediate sync drain on non-boundary process.
    _ = processor.process(logits: baseLogits)
    processor.didSample(token: MLXArray([Int32(11)]))
    #expect(processor.hasDeferredToken)

    // Step 2: budget is 3, currently 0 consumed + 1 deferred < 3 -> process(logits:) must keep deferredToken buffered!
    let unmaskedStep2 = processor.process(logits: baseLogits)
    #expect(processor.hasDeferredToken)
    #expect(unmaskedStep2.asArray(Float.self) == [1, 2, 3, 4])

    // Sampling token 12 drains token 11 and defers token 12.
    processor.didSample(token: MLXArray([Int32(12)]))
    #expect(processor.hasDeferredToken)

    // Step 3: 1 consumed + 1 deferred == 2 < 3 -> still unmasked and deferred!
    _ = processor.process(logits: baseLogits)
    #expect(processor.hasDeferredToken)
    processor.didSample(token: MLXArray([Int32(13)]))
    #expect(processor.hasDeferredToken)

    // Step 4: 2 consumed + 1 deferred == 3 >= budget(3) -> process(logits:) drains token 13 and forces close token 90!
    let vocabLogits = MLXArray((0..<100).map(Float.init))
    let forcedFirst = processor.process(logits: vocabLogits).asArray(Float.self)
    #expect(!processor.hasDeferredToken)
    #expect(forcedFirst[90] == 90)
    #expect(!forcedFirst[0].isFinite && !forcedFirst[91].isFinite)

    processor.didSample(token: MLXArray([Int32(90)]))
    #expect(processor.hasDeferredToken)
    let forcedSecond = processor.process(logits: vocabLogits).asArray(Float.self)
    #expect(!processor.hasDeferredToken)
    #expect(forcedSecond[91] == 91)
    #expect(!forcedSecond[90].isFinite)

    processor.didSample(token: MLXArray([Int32(91)]))
    // End-of-turn property reads flush any remaining deferred token automatically.
    #expect(processor.modelThinkingTokens == 3)
    #expect(!processor.hasDeferredToken)
    #expect(processor.closedBy == "thinking_budget")
    #expect(!processor.stopRequested)
  }

  @Test func reasoningBudgetProcessorFlushesOnStopModeAndDirectObserve() throws {
    let repeatedSentence = "Wait let me reconsider the exact same step carefully again. "
    let loopProcessor = NativeReasoningBudgetLoopProcessorRow1703(
      thinkingBudget: nil,
      loopGuard: false,
      forcedCloseTokens: [99],
      startsInsideThinking: true,
      loopMode: .stop,
      outputCapacity: 2048,
      decode: { tokens in String(repeating: repeatedSentence, count: max(1, tokens.count / 2)) }
    )

    for step in 1...FuzzyReasoningLoopDetectorRow3084.interval {
      _ = loopProcessor.process(logits: MLXArray([Float(0), Float(1)]))
      // Poll stopRequested on intermediate chunks (as NativeAPIGeneration does); must stay false before 512.
      if step < FuzzyReasoningLoopDetectorRow3084.interval {
        #expect(!loopProcessor.stopRequested)
      }
      loopProcessor.didSample(token: MLXArray([Int32(step % 7 + 1)]))
    }
    // On the 512th token, reading stopRequested flushes the deferred 512th token and triggers fuzzy loop stop.
    #expect(loopProcessor.stopRequested)
    #expect(loopProcessor.closedBy == "reasoning_loop")
    let firing = try #require(loopProcessor.firings.first)
    #expect(loopProcessor.firings.count == 1)
    #expect(firing.thinkingTokens == FuzzyReasoningLoopDetectorRow3084.interval)

    // Verify observe(_:) flushes any pending deferredToken in exact FIFO order.
    let mixed = NativeReasoningBudgetLoopProcessorRow1703(
      thinkingBudget: nil,
      loopGuard: false,
      forcedCloseTokens: [99],
      startsInsideThinking: true
    )
    mixed.didSample(token: MLXArray([Int32(5)]))
    #expect(mixed.hasDeferredToken)
    mixed.observe(6)
    #expect(!mixed.hasDeferredToken)
    #expect(mixed.modelThinkingTokens == 2)
  }

  // MARK: - 2. NativeTokenProcessor Bool Mask Cache Cap & GPU Logprobs

  @Test func structuredOutputBoolMaskCacheUsesOneBytePerVocabAndEnforcesByteCap() throws {
    #expect(NativeTokenProcessor.maximumMaskCacheBytes == 32 * 1024 * 1024)

    let schema = try StructuredSchema(
      json: Data(
        #"{"type":"object","properties":{"id":{"type":"string"}},"required":["id"],"additionalProperties":false}"#
          .utf8))
    let matcher = StructuredOutputMatcher(schema: schema)
    let asciiTokens: [[UInt8]] = (0..<128).map { [UInt8($0)] }
    let padCount = 4096 - asciiTokens.count
    let allTokenBytes = asciiTokens + Array(repeating: [UInt8](), count: padCount)
    let vocabulary = StructuredOutputVocabulary(
      kind: .byteLevel, tokenBytes: allTokenBytes, structuralMarkers: false)

    // Cap the cache at 3 masks (3 * 4096 = 12,288 bytes) to deterministically exercise FIFO eviction.
    let byteCap = 3 * allTokenBytes.count
    let processor = NativeTokenProcessor(
      constraint: .init(matcher: matcher, vocabulary: vocabulary, schemaKey: "hotpath-cap"),
      endTokens: [0],
      topLogprobs: nil,
      maximumMaskCacheBytes: byteCap,
      tokenBytes: { id in id < allTokenBytes.count ? allTokenBytes[id] : [] }
    )

    let rawLogits = MLXArray((0..<allTokenBytes.count).map { Float($0) * 0.01 })
    let sequence: [UInt8] = Array(#"{"id":"abcdef"}"#.utf8)
    for (stepIndex, byte) in sequence.enumerated() {
      let masked = processor.process(logits: rawLogits).asArray(Float.self)
      if stepIndex == 0 {
        // Compact Bool mask uses 1 byte/token (4,096 B), never 4-byte Float32 (16,384 B).
        #expect(processor.cachedMaskBytes == allTokenBytes.count)
      }
      #expect(processor.cachedMaskBytes <= byteCap)
      #expect(processor.cachedMaskCount <= 3)
      // Allowed byte keeps its exact finite logit; disallowed control byte 0 is -inf.
      #expect(masked[Int(byte)] == Float(byte) * 0.01)
      #expect(masked[0] == -.infinity)
      processor.didSample(token: MLXArray([Int32(byte)]))
    }
    #expect(!processor.deadEnd)
    #expect(processor.cachedMaskBytes <= byteCap)
  }

  @Test func gpuLogprobsMatchReferenceMathAndDeferOneStepAhead() throws {
    let vocabSize = 4096
    var logits = (0..<vocabSize).map { i -> Float in
      Float(((i * 73) % 97) - 48) * 0.125
    }
    // Inject exact ties, -infinity, +infinity, and NaN to verify exact parity with TokenLogprobMath.
    logits[10] = 9.5
    logits[25] = 9.5
    logits[40] = 9.5
    logits[100] = -.infinity
    logits[101] = .infinity
    logits[102] = .nan

    var secondLogits = (0..<vocabSize).map { i -> Float in
      Float(((i * 29) % 53) - 26) * 0.2
    }
    secondLogits[7] = 6.25

    let encodeID: @Sendable (Int) -> [UInt8] = { id in
      [UInt8((id >> 8) & 0xFF), UInt8(id & 0xFF)]
    }

    let processor = NativeTokenProcessor(
      constraint: nil, endTokens: [vocabSize - 1], topLogprobs: 5, tokenBytes: encodeID)

    // Step 0: sample token 25 — deferred by 1 step, nothing deliverable yet.
    _ = processor.process(logits: MLXArray(logits))
    processor.didSample(token: MLXArray([Int32(25)]))
    #expect(processor.hasDeferredSample)
    #expect(processor.deliverable(from: 0).isEmpty)

    // Step 1: sample token 7 — drains token 25, keeps token 7 deferred; deliverable returns [record_0].
    _ = processor.process(logits: MLXArray(secondLogits))
    processor.didSample(token: MLXArray([Int32(7)]))
    #expect(processor.hasDeferredSample)
    let streamed = processor.deliverable(from: 0)
    #expect(streamed.count == 1)
    #expect(processor.hasDeferredSample, "deliverable(from:) must not force sync eval of lookahead sample")

    let expected0 = TokenLogprobMath.evaluate(logits, chosen: 25, top: 5)
    #expect(streamed[0].bytes == encodeID(25))
    #expect(abs(streamed[0].logprob - expected0.logprob) < 1e-5)
    #expect(streamed[0].top.map(\.bytes) == expected0.top.map { encodeID($0.id) })
    for (got, ref) in zip(streamed[0].top, expected0.top) {
      #expect(abs(got.logprob - ref.logprob) < 1e-5)
      #expect(got.logprob <= 0)
    }
    if let gotEntropy = streamed[0].entropy, let refEntropy = expected0.entropy {
      #expect(abs(gotEntropy - refEntropy) < 1e-5)
    } else {
      Issue.record("Expected finite entropy on row 0")
    }

    // finish() drains the final lookahead token cleanly.
    processor.finish()
    #expect(!processor.hasDeferredSample)
    let all = processor.records(from: 0, upTo: 2)
    #expect(all.count == 2)
    let expected1 = TokenLogprobMath.evaluate(secondLogits, chosen: 7, top: 5)
    #expect(abs(all[1].logprob - expected1.logprob) < 1e-5)
    #expect(all[1].top.map(\.bytes) == expected1.top.map { encodeID($0.id) })

    // Verify reasoning gate transition flushes deferred closing delimiter before masking first JSON token.
    let schema = try StructuredSchema(
      json: Data(#"{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}"#.utf8))
    let matcher = StructuredOutputMatcher(schema: schema)
    let vocabBytes: [[UInt8]] = [
      Array("{".utf8), Array("\"ok\":true}".utf8), Array("think".utf8), Array("</think>".utf8),
    ]
    let vocab = StructuredOutputVocabulary(
      kind: .byteLevel, tokenBytes: vocabBytes, structuralMarkers: false)
    let gatedProcessor = NativeTokenProcessor(
      constraint: .init(matcher: matcher, vocabulary: vocab, schemaKey: "gated-hotpath"),
      endTokens: [],
      topLogprobs: 2,
      reasoningGate: .init(start: [], ends: [[3]]),
      gated: true,
      tokenBytes: { vocabBytes[$0] }
    )
    let stepLogits = MLXArray([Float(1), Float(2), Float(3), Float(4)])
    _ = gatedProcessor.process(logits: stepLogits)
    gatedProcessor.didSample(token: MLXArray([Int32(3)]))  // closing delimiter </think>, deferred
    #expect(gatedProcessor.hasDeferredSample)
    // Next process(logits:) must flush token 3, close the gate, and mask non-JSON tokens!
    let postThinkMasked = gatedProcessor.process(logits: stepLogits).asArray(Float.self)
    #expect(postThinkMasked[0] == 1)  // "{" allowed
    #expect(!postThinkMasked[2].isFinite)  // "think" masked out
  }

  // MARK: - 3. StreamingStopHoldback & ReplyDelivery Syscall Elision

  @Test func streamingStopHoldbackMatchesPublishableInLinearTime() {
    let stops = LocalStopSequences(["Observation:", "Observe", "\n\nUser:", "Ωμέγα"])
    var holdback = stops.makeHoldback()
    let chunks = [
      "Thought: checking ", "café Ω", "μ", "έ", "not-yet ",
      "Ob", "serv", "ing ", "data\n", "\nU", "ser", "X ",
      "now Ob", "serva", "tion", ": secret trailing text",
    ]
    var transcript = ""
    var streamed = ""
    var stoppedAt: String?

    for chunk in chunks where stoppedAt == nil {
      transcript += chunk
      let step = holdback.append(chunk)
      streamed += step.emitted
      #expect(holdback.held.utf8.count <= max(0, stops.maxStopUTF8Bytes - 1))
      #expect(streamed == stops.publishable(transcript))
      stoppedAt = step.stopSequence
    }

    #expect(stoppedAt == "Observation:")
    #expect(streamed == stops.firstMatch(in: transcript)?.prefix)
    #expect(holdback.flush().isEmpty)

    // Verify flush() releases held prefix when stream finishes without matching a stop sequence.
    var incomplete = stops.makeHoldback()
    let partial = incomplete.append("Trailing Ωμ")
    #expect(partial.emitted == "Trailing ")
    #expect(partial.stopSequence == nil)
    #expect(incomplete.flush() == "Ωμ")

    // Linear-time throughput check over 8,000 chunks (~64 KB) with partial prefix false-alarms.
    var bulkHoldback = stops.makeHoldback()
    var emittedBytes = 0
    let start = ContinuousClock.now
    for i in 0..<8_000 {
      let piece = (i % 17 == 0) ? "ObservaX " : "token_\(i & 7) "
      let out = bulkHoldback.append(piece)
      emittedBytes += out.emitted.utf8.count
      #expect(out.stopSequence == nil)
    }
    emittedBytes += bulkHoldback.flush().utf8.count
    let elapsed = start.duration(to: .now)
    #expect(emittedBytes > 50_000)
    #expect(elapsed < .seconds(1))
  }

  @Test func replyDeliverySkipsRedundantSocketSyscallsOnNonBlockingAndTrackedDescriptors() throws {
    let (writer, reader) = try ReplyDeliveryRow2411Tests.pair()
    defer {
      ReplyDelivery.end(writer)
      close(writer)
      close(reader)
    }

    // Drain reader on a background thread.
    let stopReader = LockedBox(false)
    let totalRead = LockedBox(0)
    let readerDone = DispatchSemaphore(value: 0)
    Thread {
      var buf = [UInt8](repeating: 0, count: 16_384)
      var accumulated = 0
      while !stopReader.value {
        let n = recv(reader, &buf, buf.count, MSG_DONTWAIT)
        if n > 0 {
          accumulated += n
        } else {
          Thread.sleep(forTimeInterval: 0.002)
        }
      }
      while true {
        let n = recv(reader, &buf, buf.count, MSG_DONTWAIT)
        if n > 0 { accumulated += n } else { break }
      }
      totalRead.value = accumulated
      readerDone.signal()
    }.start()

    // 1) Pre-configured O_NONBLOCK socket with begin/end: 1 setsockopt + 1 F_GETFL + 0 F_SETFL across 50 writes.
    let initialFlags = fcntl(writer, F_GETFL)
    #expect(fcntl(writer, F_SETFL, initialFlags | O_NONBLOCK) == 0)

    ReplyDelivery.resetSyscallMetrics()
    ReplyDelivery.begin(writer)
    let chunk = Data("data: {\"token\":\"hello\"}\n\n".utf8)
    for _ in 0..<50 {
      #expect(ReplyDelivery.write(writer, chunk, stall: 5))
    }
    let trackedMetrics = ReplyDelivery.syscallMetrics
    #expect(trackedMetrics.setSockOptCalls == 1)
    #expect(trackedMetrics.getFlagsCalls == 1)
    #expect(trackedMetrics.setFlagsCalls == 0)
    ReplyDelivery.end(writer)

    // 2) Stateful ReplyDelivery.Writer without begin/end on O_NONBLOCK socket: 1 setsockopt + 1 F_GETFL + 0 F_SETFL.
    ReplyDelivery.resetSyscallMetrics()
    var streamWriter = ReplyDelivery.Writer(writer)
    for _ in 0..<25 {
      let wrote = streamWriter.write(chunk, stall: 5)
      #expect(wrote)
    }
    let writerMetrics = ReplyDelivery.syscallMetrics
    #expect(writerMetrics.setSockOptCalls == 1)
    #expect(writerMetrics.getFlagsCalls == 1)
    #expect(writerMetrics.setFlagsCalls == 0)

    // 3) Blocking socket with begin/end: setsockopt runs once; blocking mode is restored after each write.
    #expect(fcntl(writer, F_SETFL, initialFlags & ~O_NONBLOCK) == 0)
    ReplyDelivery.resetSyscallMetrics()
    ReplyDelivery.begin(writer)
    #expect(ReplyDelivery.write(writer, chunk, stall: 5))
    #expect(ReplyDelivery.write(writer, chunk, stall: 5))
    let blockingMetrics = ReplyDelivery.syscallMetrics
    #expect(blockingMetrics.setSockOptCalls == 1)
    #expect((fcntl(writer, F_GETFL) & O_NONBLOCK) == 0)
    ReplyDelivery.end(writer)

    stopReader.value = true
    close(writer)
    #expect(readerDone.wait(timeout: .now() + 5) == .success)
    #expect(totalRead.value == 77 * chunk.count)
  }

  // MARK: - 4. Compressed Radix Prefix Tree & On-Device Batched KV Cloning

  @Test func compressedRadixTreeUsesBoundedNodesAndO1PartitionLookup() throws {
    let governor = EngineGovernor(observeSystem: false)
    let tree = SharedPromptPrefixTree()
    let identity = "model/hotpath-radix-64k"
    let length = 65_536
    let tokensA = Array(0..<length)
    let tokensB = Array(0..<32_768) + Array(100_000..<(100_000 + 32_768))
    let schedule = NativePromptSchedule(Array(repeating: 4096, count: length / 4096))

    func makeCandidate(partition: PromptCachePartition, tokens: [Int]) throws
      -> SharedPromptCacheCandidate
    {
      let kv = KVCacheSimple()
      // Use a lightweight 1-token dummy offset? SharedPromptPrefixTree validates kv.offset == tokens.count.
      _ = kv.update(
        keys: MLXArray.zeros([1, 1, tokens.count, 1], dtype: .float16),
        values: MLXArray.zeros([1, 1, tokens.count, 1], dtype: .float16))
      let lease = try governor.reserveModelMemory(
        NativeMemoryEstimate(cacheBytes: UInt64(tokens.count * 4), overheadBytes: 0),
        job: UUID().uuidString)
      let boundary = NativePromptBoundaryRow(MLXArray.zeros([1, 1, 4]), schedule: schedule)
      return SharedPromptCacheCandidate(
        identity: identity, partition: partition, tokens: tokens, cache: [kv],
        boundary: boundary, lease: lease)
    }

    let partA = PromptCachePartition(key: "session-a", salt: nil)
    let partB = PromptCachePartition(key: "session-b", salt: nil)
    let candA = try makeCandidate(partition: partA, tokens: tokensA)
    #expect(tree.publish(tree.begin(partition: partA, ownerLocal: true), identity: identity, partition: partA, main: candA))
    // 65,536-token linear chain compresses into root + 1 edge node = 2 nodes total!
    #expect(tree.nodeCount == 2)

    let candB = try makeCandidate(partition: partB, tokens: tokensB)
    #expect(tree.publish(tree.begin(partition: partB, ownerLocal: true), identity: identity, partition: partB, main: candB))
    // Splitting once at 32,768 produces root + shared prefix + 2 branch leaves = 4 nodes total!
    #expect(tree.nodeCount == 4)

    // Partition A reuses 61,440 schedule-aligned tokens on a diverged tail; Partition C misses cleanly.
    let queryA = Array(0..<61_440) + Array(repeating: 999_999, count: 4_096)
    let reusedA = tree.take(
      tree.begin(partition: partA, ownerLocal: true),
      identity: identity, partition: partA, prompt: queryA, schedule: schedule)
    #expect(reusedA?.tokens == 61_440)

    let partC = PromptCachePartition(key: "session-c", salt: nil)
    let missedC = tree.take(
      tree.begin(partition: partC, ownerLocal: true),
      identity: identity, partition: partC, prompt: queryA, schedule: schedule)
    #expect(missedC == nil)

    // Removing branch B re-merges the split node back into a single 65,536-token edge (2 nodes).
    tree.clear(partB)
    #expect(tree.nodeCount == 2)
  }

  @Test func onDeviceBatchedKVCloneSurvivesSourceZeroizationAndWordWideScrubIsClean() throws {
    let governor = EngineGovernor(observeSystem: false)
    let reuse = NativePromptReuse()
    let partition = PromptCachePartition(key: "batch-clone-zeroize", salt: nil)
    let identity = "model/hotpath-kv-clone"
    let tokens = Array(1...8)
    let schedule = NativePromptSchedule([4, 4])

    var sourceCaches: [KVCache] = []
    var expectedKeyValues: [[Float]] = []
    for layerIndex in 0..<4 {
      let kv = KVCacheSimple()
      let values = (0..<32).map { Float((layerIndex + 1) * 100 + $0) }
      expectedKeyValues.append(values)
      let tensor = MLXArray(values, [1, 1, 8, 4])
      _ = kv.update(keys: tensor, values: tensor * 2)
      eval(kv.state)
      sourceCaches.append(kv)
    }

    let admission = try #require(reuse.beginBatch(partition: partition, ownerLocal: true))
    defer { reuse.finishBatch(admission) }
    let boundary = try #require(NativePromptBoundaryRow(MLXArray.ones([1, 1, 8]), schedule: schedule))
    let published = reuse.publishBatch(
      admission: admission,
      key: identity,
      prompt: tokens,
      cache: sourceCaches,
      boundary: boundary,
      reserve: { cacheBytes, boundaryBytes in
        try governor.reserveModelMemory(
          NativeMemoryEstimate(cacheBytes: UInt64(cacheBytes), overheadBytes: boundaryBytes),
          job: "publish-batch-test")
      }
    )
    #expect(published)

    // Take an independent prefix clone for a follow-up batch request.
    let childAdmission = try #require(reuse.beginBatch(partition: partition, ownerLocal: true))
    defer { reuse.finishBatch(childAdmission) }
    let reused = try #require(
      reuse.takeBatch(
        admission: childAdmission,
        key: identity,
        prompt: Array(1...4) + [99, 100, 101, 102],
        schedule: schedule))
    #expect(reused.tokens == 4)

    // Zeroize the original producer KV buffers in place while declaring both retained and cloned caches.
    // skippedShared == 0 proves neither publishBatch nor SharedPromptPrefixTree.copyPrefix aliases source buffers!
    let taken = reuse.takeForWipe(partition)
    let zeroSource = NativeKVZeroizer.zero(
      [sourceCaches], retained: taken.removed + [reused.cache])
    #expect(zeroSource.skippedShared == 0)
    #expect(zeroSource.skippedNonContiguous == 0)
    #expect(zeroSource.verifiedArrays == zeroSource.removedArrays)

    for (layerIndex, layer) in reused.cache.enumerated() {
      let expectedPrefix = Array(expectedKeyValues[layerIndex].prefix(16))
      #expect(layer.state[0].asArray(Float.self) == expectedPrefix)
      #expect(layer.state[1].asArray(Float.self) == expectedPrefix.map { $0 * 2 })
    }

    // Verify word-wide + tail-byte zero check in materializedScrubbingHostCopy on odd byte count (37 B).
    let oddBytesTensor = MLXArray((1...37).map(Int8.init))
    let scrubbed = NativePromptReuse.materializedScrubbingHostCopy(oddBytesTensor)
    #expect(scrubbed.scrubbedBytes == 37)
    #expect(scrubbed.clean)
    #expect(scrubbed.array.asArray(Int8.self) == (1...37).map(Int8.init))
  }

  // MARK: - 5. MLXDecodeBatchDriver Zero-Stall Lone Launch & Wake Timer Cancellation

  @Test func batchDriverLaunchesLoneRequestWithoutCoalescingStallAndCancelsWakeTimers()
    async throws
  {
    let container = ModelContainer(
      context: ModelContext(
        configuration: ModelConfiguration(id: "hotpath-batch-fixture"),
        model: HotPathBatchFixtureModel(),
        processor: HotPathFixtureInputProcessor(),
        tokenizer: HotPathFixtureTokenizer()
      ))
    let emptyLocals = MLXDecodeBatchTaskLocals(
      requestMeter: nil, reasoningControl: nil, prefillChunk: nil, callerScope: nil)

    // 1) Default lone request skips the 10 ms launch coalescing sleep altogether.
    let loneDriver = MLXDecodeBatchDriver(slotLimit: { nil })
    let loneStart = ContinuousClock.now
    let loneCompletion = try await loneDriver.submit(
      container: container, maximumRows: 4, locals: emptyLocals
    ) { _ in
      LocalChatCompletion(text: "fast-lone", promptTokens: 2, outputTokens: 1)
    }
    await loneDriver.waitUntilDrained()
    let loneElapsed = loneStart.duration(to: .now)
    #expect(loneCompletion.text == "fast-lone")
    #expect(await loneDriver.coalescingSleepCount == 0)
    #expect(await loneDriver.hasActiveWakeTimer == false)
    #expect(loneElapsed < .milliseconds(100))

    // 2) Explicit expectedPeers <= 1 also skips launch sleep even when coalescingNanoseconds is high.
    let singlePeerDriver = MLXDecodeBatchDriver(
      slotLimit: { nil }, expectedPeers: { 1 }, coalescingNanoseconds: 300_000_000)
    let singleStart = ContinuousClock.now
    _ = try await singlePeerDriver.submit(
      container: container, maximumRows: 4, locals: emptyLocals
    ) { _ in
      LocalChatCompletion(text: "single-peer", promptTokens: 2, outputTokens: 1)
    }
    await singlePeerDriver.waitUntilDrained()
    #expect(await singlePeerDriver.coalescingSleepCount == 0)
    #expect(singleStart.duration(to: .now) < .milliseconds(150))

    // 3) Explicit coalescingNanoseconds override (300 ms) coalesces 2 peers, and wakeDriver() cancels
    //    the pending timer task immediately when the 2nd request arrives so they finish far under 300 ms.
    let coalescingDriver = MLXDecodeBatchDriver(
      slotLimit: { nil }, coalescingNanoseconds: 300_000_000)
    let pairStart = ContinuousClock.now
    let pairResults = try await withThrowingTaskGroup(of: String.self) { group in
      group.addTask {
        let res = try await coalescingDriver.submit(
          container: container, maximumRows: 2, locals: emptyLocals
        ) { _ in
          LocalChatCompletion(text: "peer-1", promptTokens: 2, outputTokens: 1)
        }
        return res.text
      }
      try await Task.sleep(for: .milliseconds(5))
      group.addTask {
        let res = try await coalescingDriver.submit(
          container: container, maximumRows: 2, locals: emptyLocals
        ) { _ in
          LocalChatCompletion(text: "peer-2", promptTokens: 2, outputTokens: 1)
        }
        return res.text
      }
      var texts: [String] = []
      for try await text in group { texts.append(text) }
      return texts.sorted()
    }
    await coalescingDriver.waitUntilDrained()
    let pairElapsed = pairStart.duration(to: .now)
    #expect(pairResults == ["peer-1", "peer-2"])
    #expect(await coalescingDriver.coalescingSleepCount >= 1)
    #expect(await coalescingDriver.cancelledWakeTimerCount >= 1)
    #expect(await coalescingDriver.hasActiveWakeTimer == false)
    #expect(pairElapsed < .milliseconds(220))
  }
}
