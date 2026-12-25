// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import MLXLMCommon
import Synchronization
import Testing
@testable import OrvletEngine

/// Counts heap allocations on every thread while installed, through libmalloc's public
/// `malloc_logger` hook (the one MallocStackLogging uses). Test-only.
enum NativeTokenRingAllocationCounter {
  typealias Logger = @convention(c) (UInt32, UInt, UInt, UInt, UInt, UInt32) -> Void
  static let allocations = Atomic<Int>(0)
  /// MALLOC_LOG_TYPE_ALLOCATE: malloc, calloc, realloc and valloc report it.
  static let allocateFlag: UInt32 = 2

  private static var slot: UnsafeMutablePointer<Logger?>? {
    dlsym(UnsafeMutableRawPointer(bitPattern: -2), "malloc_logger")?.assumingMemoryBound(to: Logger?.self)
  }

  static var available: Bool { slot != nil }

  /// Runs `body` with the hook installed and returns how many allocations happened meanwhile.
  static func counting(_ body: () async throws -> Void) async rethrows -> Int {
    guard let slot else { return -1 }
    allocations.store(0, ordering: .relaxed)
    slot.pointee = { type, _, _, _, _, _ in
      if type & NativeTokenRingAllocationCounter.allocateFlag != 0 {
        NativeTokenRingAllocationCounter.allocations.add(1, ordering: .relaxed)
      }
    }
    defer { slot.pointee = nil }
    try await body()
    return allocations.load(ordering: .relaxed)
  }
}

/// Row 1276: the preallocated token ring between generation and the streaming consumer
/// (specs/orvlet-engine-token-ring-row-1276.md, "Verification").
@Suite(.serialized) struct NativeTokenRingRow1276Tests {
  /// A producer on its own thread, like the generation loop.
  private final class Producer: @unchecked Sendable {
    private let lock = NSLock()
    private var refused = 0
    private var done = false
    var refusedWrites: Int { lock.withLock { refused } }
    var isDone: Bool { lock.withLock { done } }

    /// Waits (without blocking the cooperative pool) until the producer thread has returned.
    func join(seconds: Double = 10) async -> Bool {
      let deadline = ContinuousClock.now + .milliseconds(Int(seconds * 1000))
      while !isDone, ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(1)) }
      return isDone
    }

    init(ring: NativeTokenRing, tokens: Range<Int32>, start: DispatchSemaphore? = nil) {
      let thread = Thread { [self] in
        start?.wait()
        // A `while` loop: an unoptimized build allocates an iterator for a `for … in` range loop.
        var token = tokens.lowerBound
        while token < tokens.upperBound {
          if !ring.write(token) { lock.withLock { refused += 1 } }
          token += 1
        }
        ring.close()
        lock.withLock { done = true }
      }
      thread.start()
    }
  }

  private func readAll(_ ring: NativeTokenRing, batch: Int, into received: inout [Int32]) async {
    let buffer = UnsafeMutableBufferPointer<Int32>.allocate(capacity: batch)
    defer { buffer.deallocate() }
    while true {
      let count = await ring.read(into: buffer)
      if count == 0 { return }
      received.append(contentsOf: buffer[0..<count])
    }
  }

  @Test func tokensArriveInOrderThroughManyWraparounds() async {
    let ring = NativeTokenRing(capacity: 8)
    let producer = Producer(ring: ring, tokens: 0..<20_000)
    var received: [Int32] = []
    received.reserveCapacity(20_000)
    await readAll(ring, batch: 3, into: &received)
    #expect(await producer.join())
    #expect(received == Array(0..<20_000))
    let counters = ring.counters
    #expect(counters.written == 20_000 && counters.read == 20_000 && counters.buffered == 0)
    #expect(counters.peak <= 8)
    #expect(producer.refusedWrites == 0)
  }

  @Test func aFullRingMakesTheProducerWaitAndDropsNothing() async throws {
    let ring = NativeTokenRing(capacity: 4)
    let producer = Producer(ring: ring, tokens: 100..<110)
    // Nothing reads: the producer stores exactly the capacity and then waits.
    var waited = 0
    while ring.counters.producerWaits == 0, waited < 200 { try await Task.sleep(for: .milliseconds(5)); waited += 1 }
    try await Task.sleep(for: .milliseconds(50))
    let blocked = ring.counters
    #expect(blocked.written == 4 && blocked.buffered == 4 && blocked.producerWaits >= 1)
    #expect(!producer.isDone)
    var received: [Int32] = []
    await readAll(ring, batch: 2, into: &received)
    #expect(await producer.join())
    #expect(received == Array(100..<110))
    #expect(producer.refusedWrites == 0)
    #expect(ring.counters.peak == 4)
  }

  @Test func cancellingWakesABlockedProducerAndAWaitingReader() async throws {
    // A producer blocked on a full ring.
    let full = NativeTokenRing(capacity: 2)
    let producer = Producer(ring: full, tokens: 0..<5)
    var waited = 0
    while full.counters.producerWaits == 0, waited < 200 { try await Task.sleep(for: .milliseconds(5)); waited += 1 }
    full.cancel()
    #expect(await producer.join(seconds: 2))
    #expect(producer.refusedWrites == 3)
    #expect(!full.write(9))
    // Buffered tokens remain readable, then the ring reports its end.
    var received: [Int32] = []
    await readAll(full, batch: 4, into: &received)
    #expect(received == [0, 1])

    // A reader suspended on an empty ring.
    let empty = NativeTokenRing(capacity: 4)
    let reader = Task { () -> Int in
      let buffer = UnsafeMutableBufferPointer<Int32>.allocate(capacity: 4)
      defer { buffer.deallocate() }
      return await empty.read(into: buffer)
    }
    try await Task.sleep(for: .milliseconds(50))
    empty.cancel()
    #expect(await reader.value == 0)
  }

  /// Steady state: after warm-up, moving 200,000 tokens through the ring allocates nothing per token.
  /// The hook counts every thread, so the bound allows for unrelated runtime work but is far below one
  /// allocation per token.
  @Test func steadyStateStreamingDoesNotAllocatePerToken() async throws {
    guard NativeTokenRingAllocationCounter.available else {
      Issue.record("libmalloc's malloc_logger hook is not available")
      return
    }
    let tokens = 200_000
    let ring = NativeTokenRing(capacity: 64)
    let start = DispatchSemaphore(value: 0)
    let producer = Producer(ring: ring, tokens: 0..<Int32(tokens), start: start)
    let buffer = UnsafeMutableBufferPointer<Int32>.allocate(capacity: 16)
    defer { buffer.deallocate() }
    var checksum = 0, count = 0, ordered = true, expected: Int32 = 0
    // Warm-up outside the measured window: the first suspension and resumption set up runtime state.
    start.signal()
    while count < 1_000 {
      let n = await ring.read(into: buffer)
      for index in 0..<n { ordered = ordered && buffer[index] == expected; expected &+= 1 }
      count += n
    }
    let allocations = try await NativeTokenRingAllocationCounter.counting {
      while true {
        let n = await ring.read(into: buffer)
        if n == 0 { break }
        var index = 0
        while index < n {
          ordered = ordered && buffer[index] == expected
          expected &+= 1
          checksum &+= Int(buffer[index])
          index += 1
        }
        count += n
      }
    }
    #expect(await producer.join())
    print("row1276 ring steady state: \(tokens) tokens, \(allocations) allocations on all threads, "
      + "\(ring.counters.producerWaits) producer waits")
    #expect(count == tokens && ordered && checksum > 0)
    #expect(allocations >= 0 && allocations < 200, "\(allocations) allocations for \(tokens - 1_000) measured tokens")
  }

  /// The measuring hook itself sees allocations (a negative control for the test above). It also
  /// caught the first version of this ring: an unoptimized build allocated an iterator for each
  /// `for … in` range loop, one allocation per read on the reader and per token on the producer.
  @Test func theAllocationCounterSeesAllocations() async throws {
    guard NativeTokenRingAllocationCounter.available else { return }
    var keep: [[Int]] = []
    let counted = await NativeTokenRingAllocationCounter.counting {
      for index in 0..<500 { keep.append([Int](repeating: index, count: 64)) }
    }
    #expect(counted >= 500)
    #expect(keep.count == 500)
  }
}

/// Row 1276 with a real model: the ring-backed stream returns the same tokens as a plain greedy loop
/// over the same prompt, also when a tiny ring and a slow consumer make generation wait; streamed and
/// non-streamed API answers match. Runs only when `ORVLET_ENGINE_TEST_MODEL_HOME` already holds
/// `mlx-community/Qwen3-0.6B-4bit`; it never downloads a model.
@Suite(.serialized) struct NativeTokenRingRow1276ModelTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "5", count: 64)
  static let repository = "mlx-community/Qwen3-0.6B-4bit"
  static let maximumTokens = 128
  static var home: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] }
  static let prompt = "List the first ten prime numbers and say one sentence about each. /no_think"

  private static func request() -> LocalInferenceRequest {
    LocalInferenceRequest(messages: [LocalChatMessage(role: .user, content: prompt)], tools: [],
      toolChoice: .none, parallelTools: false, maxTokens: maximumTokens, temperature: 0)
  }

  private func post(_ port: UInt16, _ object: [String: Any]) async throws -> (status: Int, json: [String: Any], text: String) {
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:],
      String(decoding: reply.body, as: UTF8.self))
  }

  private struct Run: Sendable {
    let reference: [Int]
    let ringIDs: [Int]
    let ringText: String
    let referenceText: String
    let info: GenerateCompletionInfo?
    let counters: NativeTokenRing.Counters
  }

  /// Reference: the plain synchronous greedy loop (no stream). Ring: the production raw-token stream
  /// with the given capacity and a consumer that sleeps per event.
  private func compare(_ container: ModelContainer, capacity: Int, consumerDelay: Duration) async throws -> Run {
    let request = Self.request()
    return try await container.perform { context in
      let (userInput, _) = try NativeChatInput.userInput(configuration: context.configuration, request: request)
      let input = try await context.processor.prepare(input: userInput)
      let stops = NativeRingTokenLoop.stopTokenIDs(modelConfiguration: context.configuration, tokenizer: context.tokenizer)
      let parameters = GenerateParameters(maxTokens: Self.maximumTokens, temperature: 0)
      var plain = try TokenIterator(input: input, model: context.model,
        cache: try context.model.newCache(parameters: parameters), parameters: parameters)
      var reference: [Int] = []
      while let token = plain.next() {
        if token == context.tokenizer.unknownTokenId || stops.contains(token) { break }
        reference.append(token)
      }
      MLX.Stream().synchronize()
      let iterator = try TokenIterator(input: input, model: context.model,
        cache: try context.model.newCache(parameters: parameters), parameters: parameters)
      let ids = NativeQualificationTokenIDs()
      let ring = NativeTokenRing(capacity: capacity)
      let (events, producer) = NativeAPIGeneration.rawTextTask(promptTokenCount: input.text.tokens.size,
        context: context, iterator: iterator, qualificationIDs: ids, ring: ring)
      var text = "", info: GenerateCompletionInfo?
      for await event in events {
        switch event {
        case .chunk(let chunk): text += chunk
        case .info(let value): info = value
        default: break
        }
        if consumerDelay > .zero { try await Task.sleep(for: consumerDelay) }
      }
      await producer.value
      let ringIDs = ids.completed(outputTokens: info?.generationTokenCount ?? 0) ?? []
      return Run(reference: reference, ringIDs: ringIDs, ringText: text,
        referenceText: context.tokenizer.decode(tokenIds: reference), info: info, counters: ring.counters)
    }
  }

  @Test func ringStreamMatchesThePlainGreedyLoopAndTheNonStreamedAnswer() async throws {
    guard let home = Self.home else { TestModelHomeFiles.missing("ORVLET_ENGINE_TEST_MODEL_HOME is not set"); return }
    var options = EngineOptions()
    options.home = home
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    guard let model = await host.models().filter({ $0.kind == "chat" })
      .first(where: { $0.id == Self.repository || $0.id.hasPrefix(Self.repository + "/") })?.id else {
      TestModelHomeFiles.missing("\(Self.repository) is not in the test home")
      await host.shutdown()
      return
    }
    let body: [String: Any] = ["model": model, "messages": [["role": "user", "content": Self.prompt]],
      "temperature": 0, "max_tokens": Self.maximumTokens]
    let plain = try await post(port, body)
    #expect(plain.status == 200, "\(plain.text.prefix(400))")
    let plainText = ((plain.json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any])?["content"] as? String ?? ""
    var streamed = body
    streamed["stream"] = true
    let reply = try await post(port, streamed)
    #expect(reply.status == 200)
    let frames = reply.text.split(separator: "\n").filter { $0.hasPrefix("data: ") }.map { String($0.dropFirst(6)) }
    #expect(frames.last == "[DONE]")
    var streamedText = ""
    for frame in frames.dropLast() {
      guard let chunk = try? JSONSerialization.jsonObject(with: Data(frame.utf8)) as? [String: Any],
        let choice = (chunk["choices"] as? [[String: Any]])?.first else { continue }
      streamedText += (choice["delta"] as? [String: Any])?["content"] as? String ?? ""
    }
    #expect(!plainText.isEmpty)
    #expect(streamedText == plainText, "streamed: \(streamedText.prefix(200)) plain: \(plainText.prefix(200))")

    let engine = await host.engine
    let container = try #require(await engine.container, "the API request loads the model")
    // Default ring, consumer as fast as it can read.
    let fast = try await compare(container, capacity: NativeTokenRing.defaultCapacity, consumerDelay: .zero)
    #expect(!fast.reference.isEmpty)
    #expect(fast.ringIDs == fast.reference)
    #expect(fast.ringText == fast.referenceText)
    #expect(fast.info?.generationTokenCount == fast.reference.count)
    // A 4-token ring and a consumer slower than decode: generation waits, the tokens are the same.
    let slow = try await compare(container, capacity: 4, consumerDelay: .milliseconds(15))
    #expect(slow.ringIDs == slow.reference)
    #expect(slow.ringText == slow.referenceText)
    #expect(slow.counters.producerWaits > 0)
    #expect(slow.counters.peak <= 4)
    #expect(slow.counters.written == slow.reference.count && slow.counters.read == slow.reference.count)
    print("row1276 model: \(fast.reference.count) tokens; fast ring peak \(fast.counters.peak), waits \(fast.counters.producerWaits); "
      + "4-token ring peak \(slow.counters.peak), waits \(slow.counters.producerWaits); "
      + "streamed == non-streamed: \(streamedText == plainText)")
    await host.shutdown()
  }
}
