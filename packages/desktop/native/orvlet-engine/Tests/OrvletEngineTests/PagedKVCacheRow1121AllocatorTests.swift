// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing

@testable import OrvletEngine

/// Allocator behaviour of the paged and the contiguous key/value cache over a long chat
/// (specs/orvlet-engine-paged-kv-row-1121.md, "Fragmentation evidence"). No model: the caches get a
/// real attention geometry (4 layers, 16 query and 8 key/value heads, head dimension 128, bfloat16)
/// and the engine's own access pattern: a prompt prefilled in 256-token chunks, then decoded one
/// token at a time, turn after turn, with MLX's buffer cache capped at the engine's default 256 MB.
/// The same suite as the other row-1121 tests, so MLX's process-wide counters are not shared with a
/// concurrently running test.
extension PagedKVCacheRow1121Tests {
  static let allocatorReceipt = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_ALLOCATOR_RECEIPT"]

  struct AllocatorTurn {
    let turn: Int
    let tokens: Int
    let logicalBytes: Int
    let activeBytes: Int
    let cacheBytes: Int
    let peakBytes: Int
    /// Bytes of the caches' own arrays (pool chunks or contiguous buffers).
    let storageBytes: Int
    var dictionary: [String: Int] {
      ["turn": turn, "tokens": tokens, "logicalBytes": logicalBytes, "activeBytes": activeBytes,
       "cacheBytes": cacheBytes, "peakBytes": peakBytes, "storageBytes": storageBytes]
    }
  }

  static let layers = 4, queryHeads = 16, kvHeads = 8, headDim = 128
  static let bytesPerTokenAllLayers = layers * 2 * kvHeads * headDim * 2

  /// One chat of `turns` turns of `promptTokens` new prompt tokens and `decodeTokens` replies.
  private func chatTrace(paged: Bool, turns: Int, promptTokens: Int, decodeTokens: Int, seed: UInt64)
    -> (trace: [AllocatorTurn], caches: [KVCache]) {
    MLXRandom.seed(seed)
    let caches: [KVCache] = (0..<Self.layers).map { _ -> KVCache in paged ? LabPagedKVCache() : KVCacheSimple() }
    let scale = 1 / Float(Self.headDim).squareRoot()
    func step(_ tokens: Int) {
      var outputs: [MLXArray] = []
      for cache in caches {
        let queries = MLXRandom.normal([1, Self.queryHeads, tokens, Self.headDim]).asType(.bfloat16)
        let keys = MLXRandom.normal([1, Self.kvHeads, tokens, Self.headDim]).asType(.bfloat16)
        let values = MLXRandom.normal([1, Self.kvHeads, tokens, Self.headDim]).asType(.bfloat16)
        let mask = cache.makeMask(n: tokens, windowSize: nil, returnArray: false)
        if let paged = cache as? LabPagedKVCache {
          outputs.append(paged.updateAndAttend(queries: queries, keys: keys, values: values, scale: scale, mask: mask))
        } else {
          let (allKeys, allValues) = cache.update(keys: keys, values: values)
          outputs.append(MLXFast.scaledDotProductAttention(
            queries: queries, keys: allKeys, values: allValues, scale: scale, mask: mask))
        }
      }
      eval(outputs + caches.flatMap { $0.innerState() })
    }
    var trace: [AllocatorTurn] = []
    for turn in 1...turns {
      Memory.peakMemory = 0
      var remaining = promptTokens
      while remaining > 0 { let chunk = min(256, remaining); step(chunk); remaining -= chunk }
      for _ in 0..<decodeTokens { step(1) }
      let tokens = caches[0].offset
      trace.append(AllocatorTurn(turn: turn, tokens: tokens, logicalBytes: tokens * Self.bytesPerTokenAllLayers,
        activeBytes: Memory.activeMemory, cacheBytes: Memory.cacheMemory, peakBytes: Memory.peakMemory,
        storageBytes: caches.flatMap { $0.innerState() }.reduce(0) { $0 + $1.nbytes }))
    }
    return (trace, caches)
  }

  @Test func longChatAllocatorTraceComparesPagedWithContiguous() throws {
    let previousLimit = Memory.cacheLimit
    defer { Memory.cacheLimit = previousLimit; Memory.clearCache() }
    Memory.cacheLimit = EngineMLXMemoryControlsV153Row1186.defaultCacheLimitBytes
    let turns = 12, promptTokens = 640, decodeTokens = 48
    var record: [String: Any] = ["layers": Self.layers, "queryHeads": Self.queryHeads, "kvHeads": Self.kvHeads,
      "headDim": Self.headDim, "dtype": "bfloat16", "turns": turns, "promptTokensPerTurn": promptTokens,
      "decodeTokensPerTurn": decodeTokens, "cacheLimitBytes": Memory.cacheLimit,
      "bytesPerTokenAllLayers": Self.bytesPerTokenAllLayers]
    var slacks: [String: Int] = [:]
    for paged in [false, true] {
      Memory.clearCache()
      let baseline = Memory.activeMemory
      var first: [AllocatorTurn]
      var second: [AllocatorTurn]
      do {
        let chat = chatTrace(paged: paged, turns: turns, promptTokens: promptTokens, decodeTokens: decodeTokens, seed: 1121)
        first = chat.trace
      }
      // The first chat's caches are gone; a second chat of the same length shows whether the memory
      // the first one left in MLX's buffer cache is reused.
      let afterFirstChat = (active: Memory.activeMemory, cache: Memory.cacheMemory)
      do {
        let chat = chatTrace(paged: paged, turns: turns, promptTokens: promptTokens, decodeTokens: decodeTokens, seed: 1122)
        second = chat.trace
      }
      first = first.map { AllocatorTurn(turn: $0.turn, tokens: $0.tokens, logicalBytes: $0.logicalBytes,
        activeBytes: $0.activeBytes - baseline, cacheBytes: $0.cacheBytes, peakBytes: $0.peakBytes - baseline,
        storageBytes: $0.storageBytes) }
      second = second.map { AllocatorTurn(turn: $0.turn, tokens: $0.tokens, logicalBytes: $0.logicalBytes,
        activeBytes: $0.activeBytes - baseline, cacheBytes: $0.cacheBytes, peakBytes: $0.peakBytes - baseline,
        storageBytes: $0.storageBytes) }
      let name = paged ? "paged" : "contiguous"
      for entry in first {
        print("row1121 allocator \(name) turn \(entry.turn): tokens \(entry.tokens) logical \(entry.logicalBytes) storage \(entry.storageBytes) active \(entry.activeBytes) cache \(entry.cacheBytes) peak \(entry.peakBytes)")
      }
      let last = try #require(first.last)
      // Storage slack: what the live caches' arrays hold beyond their logical keys and values.
      let slack = last.storageBytes - last.logicalBytes
      print("row1121 allocator \(name): slack \(slack) bytes after \(last.tokens) tokens; after chat 1 active \(afterFirstChat.active - baseline) cache \(afterFirstChat.cache); chat 2 max cache \(second.map(\.cacheBytes).max() ?? 0)")
      record[name] = ["chat1": first.map(\.dictionary), "chat2": second.map(\.dictionary),
        "slackBytesAfterLastTurn": slack, "activeAfterChat1Bytes": afterFirstChat.active - baseline,
        "cacheAfterChat1Bytes": afterFirstChat.cache]
      slacks[name] = slack
      #expect(last.tokens == turns * (promptTokens + decodeTokens))
    }
    // Pool chunks are allocated whole, so unfilled pool capacity stays under one chunk (64 pages).
    // MLX's buffer cache and the transient peak are recorded, not asserted: they measure the
    // allocator and the attention graph, not the cache layout.
    let pagedSlack = try #require(slacks["paged"])
    #expect(pagedSlack < LabPagedKVCache.chunkPages(at: 3) * LabPagedKVCache.pageSize * Self.bytesPerTokenAllLayers,
      "unfilled pool capacity is under one chunk")
    if let path = Self.allocatorReceipt {
      try JSONSerialization.data(withJSONObject: record, options: [.prettyPrinted, .sortedKeys])
        .write(to: URL(fileURLWithPath: path))
    }
  }
}
