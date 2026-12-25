// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import Testing

@testable import OrvletEngine

/// Row 2532: a running paged cache keeps a bounded hot tier and spills whole pool chunks to a local
/// file behind its RAM page table. These tests use synthetic key/value tensors of a real head
/// geometry; the real-model acceptance test is `NativePagedKVSpillRow2532ModelTests`.
@Suite(.serialized) struct NativePagedKVSpillRow2532Tests {
  init() { MetalLibraryAnchor.register }

  static let heads = 2
  static let headDim = 64
  /// One 16-token key page plus its value page at this geometry.
  static let pagePairBytes = 2 * 16 * headDim * 2 * 2

  @Test func anUnavailableSpillDirectoryCannotGrowTheHotPool() throws {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try Data().write(to: file)
    defer { try? FileManager.default.removeItem(at: file) }
    let cache = LabPagedKVCache()
    cache.configureHotTier(directory: file, name: "layer", hotBytes: Self.pagePairBytes)
    let (keys, values) = Self.tokens(64, salt: 0)
    let latch = NativeForwardFailureLatch()
    NativeForwardFailureLatch.$current.withValue(latch) {
      _ = cache.update(keys: keys, values: values)
    }
    #expect(latch.recordedFailure?.code == "provider_failure")
    #expect(cache.offset == 0 && cache.residentBytes == 0)
  }

  static func tokens(_ count: Int, salt: Float, seed: Int = 0) -> (MLXArray, MLXArray) {
    let keys = MLXArray((0..<(count * heads * headDim)).map {
      Float((($0 + seed) % 251)) / 251 + salt
    }).reshaped([1, heads, count, headDim]).asType(.float16)
    let values = MLXArray((0..<(count * heads * headDim)).map {
      Float((($0 * 7 + seed) % 97)) / 97 + salt
    }).reshaped([1, heads, count, headDim]).asType(.float16)
    return (keys, values)
  }

  static func queries(_ count: Int, seed: Int = 0) -> MLXArray {
    MLXArray((0..<(count * heads * headDim)).map { Float((($0 + seed) % 53)) / 53 })
      .reshaped([1, heads, count, headDim]).asType(.float16)
  }

  private func directory() throws -> URL {
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row2532-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  /// Resident plus spilled pages always equal the page table, and the index stays tiny.
  @Test func spillMovesChunksToTheFileAndKeepsTheSparseIndexInRam() throws {
    let cache = LabPagedKVCache()
    let spillDirectory = try directory()
    defer { try? FileManager.default.removeItem(at: spillDirectory) }
    let hotBytes = 32 * Self.pagePairBytes
    cache.configureHotTier(directory: spillDirectory, name: "layer-0", hotBytes: hotBytes)

    for step in 0..<16 {
      let (keys, values) = Self.tokens(64, salt: Float(step) / 64)
      _ = cache.update(keys: keys, values: values)
    }
    #expect(cache.offset == 16 * 64)
    #expect(cache.spilledPages > 0, "a 1,024-token history at a 32-page budget must spill")
    #expect(cache.residentPages + cache.spilledPages == cache.pageCount)
    #expect(cache.residentBytes <= hotBytes, "the hot tier holds at most its budget")
    #expect(cache.spilledBytes == cache.spilledPages * Self.pagePairBytes)
    #expect(cache.spillPageTableBytes == cache.pageCount * MemoryLayout<Int>.size)
    #expect(cache.spillPageTableBytes < 4 * 1_024)
    let telemetry = LabPagedKVSpillCounters.shared.snapshot
    #expect(telemetry.pagesWritten > 0 && telemetry.bytesWritten > 0)
    #expect(FileManager.default.fileExists(atPath: spillDirectory.appendingPathComponent("layer-0.kvspill").path))
  }

  @Test func largeAppendAndRollbackFitSubChunkBudget() throws {
    let dir = try directory()
    defer { try? FileManager.default.removeItem(at: dir) }
    let cache = LabPagedKVCache()
    let budget = 5 * Self.pagePairBytes
    cache.configureHotTier(directory: dir, name: "small", hotBytes: budget)
    let (k, v) = Self.tokens(241, salt: 0.25)
    _ = cache.update(keys: k, values: v)
    #expect(cache.residentBytes == budget)
    #expect(cache.spilledPages == 15)
    #expect(cache.trim(148) == 148)
    #expect(cache.residentBytes <= budget)
    let (nextK, nextV) = Self.tokens(93, salt: 1)
    let (actualK, actualV) = cache.update(keys: nextK, values: nextV)
    #expect(cache.residentBytes <= budget)
    #expect(actualK.allClose(concatenated([k[.ellipsis, ..<93, 0...], nextK], axis: 2), rtol: 0, atol: 0).item(Bool.self))
    #expect(actualV.allClose(concatenated([v[.ellipsis, ..<93, 0...], nextV], axis: 2), rtol: 0, atol: 0).item(Bool.self))
  }

  /// Decode and prefill attention over a spilled history equal the same history served in RAM.
  @Test func spilledAttentionMatchesResidentAttention() throws {
    let spillDirectory = try directory()
    defer { try? FileManager.default.removeItem(at: spillDirectory) }
    let resident = LabPagedKVCache()
    let spilled = LabPagedKVCache()
    // 40 pages of budget: the later chunks spill, the recent window stays hot.
    spilled.configureHotTier(directory: spillDirectory, name: "match", hotBytes: 40 * Self.pagePairBytes)

    var worstPrefill = 0.0
    var worstDecode = 0.0
    for step in 0..<12 {
      let (keys, values) = Self.tokens(64, salt: Float(step) / 32)
      let q = Self.queries(64, seed: step)
      let mask = spilled.makeMask(n: 64, windowSize: nil, returnArray: false)
      let expected = resident.updateAndAttend(queries: q, keys: keys, values: values, scale: 0.125, mask: mask)
      let observed = spilled.updateAndAttend(queries: q, keys: keys, values: values, scale: 0.125, mask: mask)
      worstPrefill = max(worstPrefill, Double(abs(expected.asType(.float32) - observed.asType(.float32)).max().item(Float.self)))
    }
    #expect(spilled.spilledPages > 0, "the prefill blocks must exercise the spill path")
    for step in 0..<24 {
      let (keys, values) = Self.tokens(1, salt: Float(step) / 16, seed: step)
      let q = Self.queries(1, seed: step + 100)
      let mask = spilled.makeMask(n: 1, windowSize: nil, returnArray: false)
      let expected = resident.updateAndAttend(queries: q, keys: keys, values: values, scale: 0.125, mask: mask)
      let observed = spilled.updateAndAttend(queries: q, keys: keys, values: values, scale: 0.125, mask: mask)
      worstDecode = max(worstDecode, Double(abs(expected.asType(.float32) - observed.asType(.float32)).max().item(Float.self)))
    }
    print("row2532 synthetic: prefill max |Δ| \(worstPrefill), decode max |Δ| \(worstDecode), spilled \(spilled.spilledPages)/\(spilled.pageCount) pages")
    #expect(worstPrefill < 0.02, "online softmax reassociates the same arithmetic (max |Δ| \(worstPrefill))")
    #expect(worstDecode < 0.02, "the spilled decode reads the same keys and values (max |Δ| \(worstDecode))")
    #expect(spilled.offset == resident.offset)
  }

  /// A trimmed cache can append into a page handed back from an older chunk; the chunk is
  /// reallocated and the new tokens are attended with everything still kept.
  @Test func trimAndAppendAfterSpillStayCorrect() throws {
    let spillDirectory = try directory()
    defer { try? FileManager.default.removeItem(at: spillDirectory) }
    let cache = LabPagedKVCache()
    cache.configureHotTier(directory: spillDirectory, name: "trim", hotBytes: 24 * Self.pagePairBytes)
    let reference = LabPagedKVCache()
    for step in 0..<10 {
      let (keys, values) = Self.tokens(64, salt: Float(step) / 32)
      _ = cache.update(keys: keys, values: values)
      _ = reference.update(keys: keys, values: values)
    }
    #expect(cache.spilledPages > 0)
    #expect(cache.trim(96) == 96)
    _ = reference.trim(96)
    #expect(cache.residentPages + cache.spilledPages == cache.pageCount)
    let (keys, values) = Self.tokens(48, salt: 0.5, seed: 3)
    _ = cache.update(keys: keys, values: values)
    _ = reference.update(keys: keys, values: values)
    let dense = cache.denseState
    #expect(dense[0].allClose(reference.denseState[0], rtol: 0, atol: 0).item(Bool.self),
      "every kept page is in the same place after the trim and append")
    #expect(dense[1].allClose(reference.denseState[1], rtol: 0, atol: 0).item(Bool.self))
  }

  /// A copy shares the spill file and can be served while the original is released, then the file
  /// disappears with the last cache.
  @Test func copySharesTheSpillFileAndOutlivesTheOriginal() throws {
    let spillDirectory = try directory()
    let file = spillDirectory.appendingPathComponent("copy.kvspill")
    do {
      let cache = LabPagedKVCache()
      cache.configureHotTier(directory: spillDirectory, name: "copy", hotBytes: 16 * Self.pagePairBytes)
      for step in 0..<8 {
        let (keys, values) = Self.tokens(64, salt: Float(step) / 32)
        _ = cache.update(keys: keys, values: values)
      }
      #expect(cache.spilledPages > 0)
      let copy = cache.copy() as! LabPagedKVCache
      let dense = copy.denseState
      #expect(dense[0].shape == [1, Self.heads, 512, Self.headDim])
      #expect(FileManager.default.fileExists(atPath: file.path))
      eval(dense)
      // The copy reloads its own view while the original cache still owns its pool arrays.
      let (keys, values) = Self.tokens(16, salt: 0.25)
      _ = copy.update(keys: keys, values: values)
      #expect(copy.offset == 528)
    }
    #expect(!FileManager.default.fileExists(atPath: file.path), "the last cache releases the spill file")
  }

  /// The store round-trips bytes and dtype, and refuses a setting it cannot honour.
  @Test func storeRoundTripAndSettingValidation() throws {
    let spillDirectory = try directory()
    defer { try? FileManager.default.removeItem(at: spillDirectory) }
    let geometry = LabPagedKVSpillStore.Geometry(pageSize: 16, kvHeads: 2, headDim: 64, dtype: .float16)
    let store = try LabPagedKVSpillStore(directory: spillDirectory, name: "store", geometry: geometry)
    let (denseKeys, denseValues) = Self.tokens(32, salt: 0.125)
    let keys = denseKeys.reshaped([2, Self.heads, 16, Self.headDim])
    let values = denseValues.reshaped([2, Self.heads, 16, Self.headDim])
    let segment = store.write(keys: keys, values: values)
    #expect(segment.pages == 2)
    #expect(segment.bytes == 2 * Self.pagePairBytes)
    let loaded = try #require(store.read(segment))
    #expect(loaded.keys.shape == keys.shape && loaded.keys.dtype == keys.dtype)
    #expect(loaded.keys.allClose(keys, rtol: 0, atol: 0).item(Bool.self))
    #expect(loaded.values.allClose(values, rtol: 0, atol: 0).item(Bool.self))

    store.close()
    let unwritten = store.write(keys: keys, values: values)
    #expect(!store.awaitWrite(unwritten))
    #expect(store.read(unwritten) == nil)

    #expect(NativeKVHotCache(megabytes: 0).problem == nil)
    #expect(NativeKVHotCache(megabytes: 128).problem == nil)
    #expect(NativeKVHotCache(megabytes: 8).problem != nil)
    #expect(NativeKVHotCache(megabytes: -1).problem != nil)
  }
}
