// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Dispatch
import Foundation
import MLX
import MLXLMCommon

/// A fixed-capacity, preallocated ring of sampled token IDs between the generation loop and the
/// request's streaming consumer (specs/orvlet-engine-token-ring-row-1276.md).
///
/// - Storage is allocated once, at creation; writing and reading tokens never allocates.
/// - One producer thread writes. When the ring is full the producer blocks until the consumer has
///   read: generation waits, and no token is ever dropped or overwritten.
/// - One consumer task reads in batches. When the ring is empty it suspends on an unsafe
///   continuation (no heap allocation) until a token arrives or the ring ends.
/// - `close()` ends the ring after the last token; buffered tokens are still read. `cancel()` ends it
///   at once from either side: a blocked producer wakes and every later write fails.
final class NativeTokenRing: @unchecked Sendable {
  /// The serial raw-token loop's ring size. A token is 4 bytes, so this is 4 KiB per request.
  static let defaultCapacity = 1024
  static let maximumCapacity = 1 << 16

  let capacity: Int
  private let storage: UnsafeMutablePointer<Int32>
  private let condition = NSCondition()
  private var head = 0
  private var count = 0
  private var closed = false
  private var cancelledFlag = false
  private var reader: UnsafeContinuation<Void, Never>?
  // Diagnostics, read under the lock.
  private var writtenTotal = 0
  private var readTotal = 0
  private var producerWaitsTotal = 0
  private var peakCount = 0

  init(capacity: Int = NativeTokenRing.defaultCapacity) {
    precondition(capacity > 0 && capacity <= Self.maximumCapacity, "token ring capacity out of range")
    self.capacity = capacity
    storage = .allocate(capacity: capacity)
    storage.initialize(repeating: 0, count: capacity)
  }

  deinit {
    storage.deinitialize(count: capacity)
    storage.deallocate()
  }

  struct Counters: Sendable, Equatable {
    var written: Int
    var read: Int
    /// How many times the producer found the ring full and waited.
    var producerWaits: Int
    /// The most tokens buffered at once.
    var peak: Int
    var buffered: Int
  }

  var counters: Counters {
    condition.lock(); defer { condition.unlock() }
    return Counters(written: writtenTotal, read: readTotal, producerWaits: producerWaitsTotal, peak: peakCount,
      buffered: count)
  }

  var isCancelled: Bool { condition.lock(); defer { condition.unlock() }; return cancelledFlag }

  /// Producer: appends one token, blocking while the ring is full. False once the ring was cancelled
  /// or closed; the token was not stored.
  func write(_ token: Int32) -> Bool {
    condition.lock()
    while count == capacity && !cancelledFlag && !closed {
      producerWaitsTotal += 1
      condition.wait()
    }
    guard !cancelledFlag, !closed else { condition.unlock(); return false }
    storage[(head + count) % capacity] = token
    count += 1
    writtenTotal += 1
    if count > peakCount { peakCount = count }
    let waiting = reader
    reader = nil
    condition.unlock()
    waiting?.resume()
    return true
  }

  /// Producer: no more tokens. Buffered tokens remain readable.
  func close() { end(cancel: false) }

  /// Either side: stop now. A blocked producer wakes and fails its write; a waiting reader wakes.
  func cancel() { end(cancel: true) }

  private func end(cancel: Bool) {
    condition.lock()
    closed = true
    if cancel { cancelledFlag = true }
    let waiting = reader
    reader = nil
    condition.broadcast()
    condition.unlock()
    waiting?.resume()
  }

  /// Copies buffered tokens into `buffer` (at most its count) and returns how many; zero only when
  /// the ring has ended and nothing is buffered. Suspends while the ring is empty and still open.
  func read(into buffer: UnsafeMutableBufferPointer<Int32>) async -> Int {
    precondition(buffer.count > 0)
    while true {
      if let taken = take(into: buffer) { return taken }
      await withUnsafeContinuation { (continuation: UnsafeContinuation<Void, Never>) in park(continuation) }
    }
  }

  /// Non-blocking read: nil when the ring is empty and still open.
  func take(into buffer: UnsafeMutableBufferPointer<Int32>) -> Int? {
    condition.lock()
    if count == 0 {
      let ended = closed
      condition.unlock()
      return ended ? 0 : nil
    }
    let n = min(count, buffer.count)
    // At most two contiguous copies (before and after the wraparound). No `for … in` range loop: an
    // unoptimized build allocates an iterator for it.
    let first = min(n, capacity - head)
    let destination = buffer.baseAddress!
    destination.update(from: storage + head, count: first)
    if n > first { (destination + first).update(from: storage, count: n - first) }
    head = (head + n) % capacity
    count -= n
    readTotal += n
    condition.signal()
    condition.unlock()
    return n
  }

  private func park(_ continuation: UnsafeContinuation<Void, Never>) {
    condition.lock()
    if count > 0 || closed {
      condition.unlock()
      continuation.resume()
      return
    }
    precondition(reader == nil, "NativeTokenRing has a single reader")
    reader = continuation
    condition.unlock()
  }
}

/// The serial raw-token loop on its own thread, writing into a `NativeTokenRing`. It is the same loop
/// as mlx-swift-lm's raw `generateTokenTask` (cancellation checked before every step, the model's
/// end-of-sequence and unknown tokens end the answer and are not delivered, the final timing
/// receipt, a stream synchronization before the task ends), except that a full ring makes it wait.
enum NativeRingTokenLoop {
  /// Runs blocking MLX work off the cooperative pool, like mlx-swift-lm's generation worker.
  actor Worker {
    private nonisolated let queue = DispatchSerialQueue(label: "com.orvlet.engine.token-ring")
    nonisolated var unownedExecutor: UnownedSerialExecutor { queue.asUnownedSerialExecutor() }
    func run<R: Sendable>(_ body: @Sendable () -> R) -> R { body() }
  }

  final class IteratorBox: @unchecked Sendable {
    var iterator: any TokenIteratorProtocol
    init(_ iterator: any TokenIteratorProtocol) { self.iterator = iterator }
  }

  /// Holds the loop's completion receipt until the consumer has read every token.
  final class Receipt: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: GenerateCompletionInfo?
    var info: GenerateCompletionInfo? { lock.withLock { stored } }
    func set(_ info: GenerateCompletionInfo) { lock.withLock { stored = info } }
  }

  static func stopTokenIDs(modelConfiguration: ModelConfiguration, tokenizer: Tokenizer) -> Set<Int> {
    var ids = modelConfiguration.eosTokenIds
    if let eos = tokenizer.eosTokenId { ids.insert(eos) }
    for token in modelConfiguration.extraEOSTokens {
      if let id = tokenizer.convertTokenToId(token) { ids.insert(id) }
    }
    return ids
  }

  /// Starts the loop. Cancelling the returned task cancels the ring, so a producer blocked on a full
  /// ring wakes; the task ends after the Metal stream has synchronized.
  static func start(promptTokenCount: Int, modelConfiguration: ModelConfiguration, tokenizer: Tokenizer,
    iterator: any TokenIteratorProtocol, ring: NativeTokenRing, receipt: Receipt,
    onFinished: (@Sendable () -> Void)? = nil) -> Task<Void, Never> {
    let box = IteratorBox(iterator)
    let stops = stopTokenIDs(modelConfiguration: modelConfiguration, tokenizer: tokenizer)
    let unknown = tokenizer.unknownTokenId
    return Task {
      let worker = Worker()
      await withTaskCancellationHandler {
        await worker.run {
          var start = Date.timeIntervalSinceReferenceDate
          var promptTime: TimeInterval = 0
          var tokenCount = 0
          var stopReason: GenerateStopReason?
          while !Task.isCancelled {
            guard let token = autoreleasepool(invoking: { box.iterator.next() }) else { break }
            if NativeForwardFailureLatch.current?.recordedFailure != nil {
              box.iterator.discardGeneratedToken()
              stopReason = .cancelled
              break
            }
            if promptTime == 0 {
              let now = Date.timeIntervalSinceReferenceDate
              promptTime = now - start
              start = now
            }
            if token == unknown || stops.contains(token) {
              box.iterator.discardGeneratedToken()
              stopReason = .stop
              break
            }
            tokenCount += 1
            guard ring.write(Int32(truncatingIfNeeded: token)) else { stopReason = .cancelled; break }
          }
          onFinished?()
          if stopReason == nil {
            if Task.isCancelled || ring.isCancelled { stopReason = .cancelled }
            else if let maximum = box.iterator.maxTokens, box.iterator.tokenCount >= maximum { stopReason = .length }
            else { stopReason = .cancelled }
          }
          let generateTime = Date.timeIntervalSinceReferenceDate - start
          receipt.set(GenerateCompletionInfo(promptTokenCount: promptTokenCount, generationTokenCount: tokenCount,
            promptTime: promptTime + box.iterator.promptPrefillTime, generationTime: generateTime,
            stopReason: stopReason ?? .cancelled))
          // Keep the cache and model owned until the Metal work has finished.
          MLX.Stream().synchronize()
          ring.close()
        }
      } onCancel: { ring.cancel() }
    }
  }
}

/// The consumer side of the serial raw-token loop: reads token batches from the ring and turns them
/// into the text chunks and the final receipt the request loop expects. Pulled by one task at a time.
final class NativeRingTextReader: @unchecked Sendable {
  static let batchCapacity = 256
  private let ring: NativeTokenRing
  private let producer: Task<Void, Never>
  private let receipt: NativeRingTokenLoop.Receipt
  private let qualificationIDs: NativeQualificationTokenIDs?
  private let stages: NativeStageClocks?
  private let producerFaultAfterTokens: Int?
  private var detokenizer: NaiveStreamingDetokenizer
  private let batch: UnsafeMutableBufferPointer<Int32>
  private var index = 0, available = 0, produced = 0
  private var finished = false

  init(ring: NativeTokenRing, tokenizer: Tokenizer, producer: Task<Void, Never>, receipt: NativeRingTokenLoop.Receipt,
    qualificationIDs: NativeQualificationTokenIDs?, stages: NativeStageClocks?, producerFaultAfterTokens: Int?) {
    self.ring = ring; self.producer = producer; self.receipt = receipt
    self.qualificationIDs = qualificationIDs; self.stages = stages; self.producerFaultAfterTokens = producerFaultAfterTokens
    detokenizer = NaiveStreamingDetokenizer(tokenizer: tokenizer)
    batch = .allocate(capacity: Self.batchCapacity)
    batch.initialize(repeating: 0)
  }

  deinit { batch.deallocate() }

  func next() async -> Generation? {
    while !finished {
      if index < available {
        let id = Int(batch[index])
        index += 1
        produced += 1
        stages?.rawToken()
        if let fault = producerFaultAfterTokens, produced >= fault {
          // Declared injected fault: stop like a failed producer, with no completion downstream.
          stages?.faultProducer()
          finished = true
          ring.cancel()
          producer.cancel()
          return nil
        }
        qualificationIDs?.append(id)
        detokenizer.append(token: id)
        if let chunk = detokenizer.next(), !chunk.isEmpty { return .chunk(chunk) }
        continue
      }
      let count = await ring.read(into: batch)
      if count > 0 { index = 0; available = count; continue }
      // The ring has ended: the receipt is final once the loop task has returned.
      finished = true
      await producer.value
      if let info = receipt.info { return .info(info) }
    }
    return nil
  }
}
