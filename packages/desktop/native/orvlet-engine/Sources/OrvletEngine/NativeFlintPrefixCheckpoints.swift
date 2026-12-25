// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLLM
import MLXLMCommon

/// Retained prefill checkpoints for a sliding-window model (specs/orvlet-engine-flint-prefix-checkpoints-row-2161.md).
///
/// A rotating window cannot be rewound to an earlier position, so a prompt that shares only its first part with an earlier one
/// cannot reuse the earlier cache. Instead the prefill keeps a copy of every cache (all 49 layers) at each multiple of
/// `interval` tokens, keyed by a SHA-256 of the token prefix. A new prompt resumes from the longest checkpoint whose prefix it
/// shares and prefills only the rest. At most `maximumCheckpoints` are kept (64), oldest-used first out, and their arrays
/// never exceed `memoryCapBytes`.
final class NativeFlintPrefixCheckpoints: @unchecked Sendable {
  struct Checkpoint {
    let position: Int
    let key: Data
    let states: [[MLXArray]]
    let metaStates: [[String]]
    let bytes: UInt64
    var lastUsed: UInt64
    /// The governor reservation that charges the retained arrays; released when the checkpoint is evicted or cleared.
    var lease: NativeMemoryLease? = nil
  }

  struct Status: Codable, Equatable, Sendable {
    var count: Int
    var bytes: UInt64
    var capBytes: UInt64
    var maximumCheckpoints: Int
    var hits: Int
    var misses: Int
    var enabled: Bool = true
    /// Bytes charged to the memory governor for the retained checkpoints (equals `bytes` when a governor is attached).
    var governedBytes: UInt64 = 0
  }

  static let defaultMaximumCheckpoints = 64
  static let defaultInterval = 2048
  /// 4 GiB of retained cache by default; the Engine's settings show and change it (`status`, `memoryCapBytes`).
  static let defaultMemoryCapBytes: UInt64 = 4 << 30

  private let lock = NSLock()
  private var checkpoints: [Data: Checkpoint] = [:]
  private var clock: UInt64 = 0
  private var hits = 0, misses = 0
  var enabled = true
  var interval = defaultInterval
  var maximumCheckpoints = defaultMaximumCheckpoints
  var memoryCapBytes = defaultMemoryCapBytes
  /// Takes the governor reservation for a checkpoint's bytes; nil keeps the store ungoverned (tests). A refusal skips the store.
  var reserve: (@Sendable (UInt64) throws -> NativeMemoryLease)?

  /// Hash of the first `position` tokens, for each multiple of `interval` up to `limit`.
  func prefixKeys(_ tokens: [Int32], upTo limit: Int) -> [Int: Data] {
    var hasher = SHA256()
    var keys: [Int: Data] = [:]
    var done = 0
    var position = interval
    while position <= min(limit, tokens.count) {
      tokens[done..<position].withUnsafeBufferPointer { hasher.update(bufferPointer: UnsafeRawBufferPointer($0)) }
      done = position
      let snapshot = hasher
      keys[position] = Data(snapshot.finalize())
      position += interval
    }
    return keys
  }

  /// The longest stored checkpoint among `keys`, or nil.
  func longest(keys: [Int: Data]) -> Checkpoint? {
    lock.lock(); defer { lock.unlock() }
    for position in keys.keys.sorted(by: >) {
      if var found = checkpoints[keys[position]!], found.position == position {
        clock += 1; found.lastUsed = clock; checkpoints[found.key] = found
        hits += 1
        return found
      }
    }
    misses += 1
    return nil
  }

  func contains(key: Data) -> Bool {
    lock.lock(); defer { lock.unlock() }
    return checkpoints[key] != nil
  }

  func store(position: Int, key: Data, cache: [KVCache]) {
    guard enabled else { return }
    let copies = cache.map { $0.copy() }
    // Materialize independent contiguous buffers so later ring writes never alias stored checkpoints.
    let states = copies.map { layer in layer.state.map(ExactLeafSnapshot.independentContiguous) }
    let flat = states.flatMap { $0 }
    if !flat.isEmpty { eval(flat) }
    let metas = copies.map(\.metaState)
    let bytes = states.reduce(UInt64(0)) { $0 + $1.reduce(UInt64(0)) { $0 + UInt64($1.nbytes) } }
    guard bytes <= memoryCapBytes else { return }
    lock.lock(); defer { lock.unlock() }
    // Make room under the cap and count first, so the reservation is taken only for what will be kept.
    if checkpoints[key] == nil { evict(reserving: bytes) }
    var lease: NativeMemoryLease?
    if let reserve {
      while true {
        if let taken = try? reserve(bytes) { lease = taken; break }
        // The governor refused: give back the oldest checkpoint and retry; with none left the new one is not kept.
        guard let oldest = checkpoints.values.min(by: { $0.lastUsed < $1.lastUsed }) else { return }
        checkpoints[oldest.key] = nil
      }
    }
    clock += 1
    checkpoints[key] = Checkpoint(position: position, key: key, states: states, metaStates: metas, bytes: bytes, lastUsed: clock,
      lease: lease)
  }

  /// Evicts oldest-used first until the retained set, plus `reserving` more bytes and one more checkpoint, fits the caps.
  private func evict(reserving extra: UInt64 = 0) {
    let slot = extra > 0 ? 1 : 0
    var total = checkpoints.values.reduce(UInt64(0)) { $0 + $1.bytes } + extra
    while checkpoints.count + slot > maximumCheckpoints || total > memoryCapBytes,
      let oldest = checkpoints.values.min(by: { $0.lastUsed < $1.lastUsed }) {
      checkpoints[oldest.key] = nil
      total -= oldest.bytes
    }
  }

  var status: Status {
    lock.lock(); defer { lock.unlock() }
    return Status(count: checkpoints.count, bytes: checkpoints.values.reduce(UInt64(0)) { $0 + $1.bytes },
      capBytes: memoryCapBytes, maximumCheckpoints: maximumCheckpoints, hits: hits, misses: misses, enabled: enabled,
      governedBytes: checkpoints.values.reduce(UInt64(0)) { $0 + ($1.lease?.bytes ?? 0) })
  }

  func clear() {
    lock.lock(); defer { lock.unlock() }
    checkpoints.removeAll()
  }

  /// Removes all model-local Flint checkpoints and returns their tensors as cache carriers so
  /// `wipePromptCache` zeroes them in place before release.
  func takeForWipe() -> (cleared: Int, removed: [[KVCache]]) {
    lock.lock()
    let dropped = Array(checkpoints.values)
    checkpoints.removeAll()
    lock.unlock()
    var carriers: [[KVCache]] = []
    for entry in dropped {
      let flat = entry.states.flatMap { $0 }
      guard !flat.isEmpty else { continue }
      let carrier = ArraysCache(size: flat.count)
      carrier.state = flat
      carriers.append([carrier])
    }
    return (dropped.count, carriers)
  }

  /// Changes the caps (Settings → Engine); smaller caps evict immediately. Nil leaves a value as it is.
  func configure(enabled: Bool?, maximumCheckpoints: Int?, memoryCapBytes: UInt64?) {
    lock.lock(); defer { lock.unlock() }
    if let enabled { self.enabled = enabled; if !enabled { checkpoints.removeAll() } }
    if let maximumCheckpoints { self.maximumCheckpoints = max(1, min(maximumCheckpoints, Self.defaultMaximumCheckpoints)) }
    if let memoryCapBytes { self.memoryCapBytes = memoryCapBytes }
    evict()
  }

  /// Puts a checkpoint's arrays into the caches the caller holds (independent copies, so the stored ones are never mutated).
  func restore(_ checkpoint: Checkpoint, into cache: [KVCache]) {
    for (index, var layer) in cache.enumerated() {
      let state = checkpoint.states[index]
      if !state.isEmpty { layer.state = state.map(ExactLeafSnapshot.independentContiguous) }
      layer.metaState = checkpoint.metaStates[index]
    }
  }
}

extension NativeFlintModel {
  /// Prefill with retained checkpoints: cold caches only, text only. Anything else takes the library's chunked prefill.
  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?, prefill: PrefillParameters) throws -> PrepareResult {
    let store = checkpoints
    let y = input.text
    let total = y.tokens.size
    let stepSize = prefill.resolvedStepSize()
    guard store.enabled, state == nil, y.mask == nil, input.image == nil, input.video == nil, input.audio == nil,
      cache.allSatisfy({ $0.offset == 0 }), total > store.interval else {
      return try prepareWithoutCheckpoints(input, cache: cache, state: state, prefill: prefill)
    }
    let tokens = y.tokens.reshaped(-1).asArray(Int32.self)
    // The last token is left for the iterator's first forward, so a checkpoint never covers it.
    let keys = store.prefixKeys(tokens, upTo: total - 1)
    var processed = 0
    if let found = store.longest(keys: keys) {
      store.restore(found, into: cache)
      processed = found.position
    }
    // Row 2176: a long cold prompt uses the large chunk the banded sliding-window attention needs; checkpoints are then
    // stored at every end that is a multiple of the interval (here every fourth one), which resume exactly as before.
    let large = options.longPrefillChunk
    let longPrompt = options.bandedWindowPrefill && large > store.interval && large % store.interval == 0
      && stepSize >= store.interval && total - processed > 2 * large
    let chunk = longPrompt ? large : max(1, min(stepSize, store.interval))
    let grid = longPrompt ? large : store.interval
    while total - processed > 1 {
      try Task.checkCancellation()
      let next = min(processed + chunk, total - 1, (processed / grid + 1) * grid)
      _ = self(y.tokens.reshaped(1, -1)[0..., processed ..< next], cache: cache.isEmpty ? nil : cache)
      asyncEval(cache)
      processed = next
      prefill.progress?(processed, total)
      if processed % store.interval == 0, let key = keys[processed], !store.contains(key: key) {
        eval(cache)
        store.store(position: processed, key: key, cache: cache)
      }
    }
    eval(cache)
    return .tokens(y[processed...])
  }

  /// The library's default prefill, as `LLMModel` provides it.
  private func prepareWithoutCheckpoints(_ input: LMInput, cache: [KVCache], state: LMOutput.State?, prefill: PrefillParameters) throws
    -> PrepareResult {
    let stepSize = prefill.resolvedStepSize()
    let y = input.text
    let total = y.tokens.size
    guard total > stepSize else { return .tokens(y) }
    var processed = 0
    var carried: LMOutput.State? = state
    processed = try prefill.forEachChunk(total: total, reserving: prefill.chunking == .remainder ? stepSize : 1) { range in
      let output = self(y[.newAxis, range], cache: cache.isEmpty ? nil : cache, state: carried)
      carried = output.state
      asyncEval(cache)
    }
    if processed > 0 { eval(cache) }
    return .tokens(y[processed...])
  }
}
