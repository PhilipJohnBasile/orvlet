// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing

@testable import OrvletEngine

/// Row 2533: a streamed n-gram table reads through a bounded row cache of a user-set size, and
/// `off` loads the whole table; every mode returns exactly the rows the plain pread path returns.
@Suite(.serialized) struct Qwen4ExpPLERowCacheRow2533Tests {
  static func table(_ policy: NativeQwen4ExpPLERowCachePolicy, url: URL) throws
    -> (NativeQwen4ExpPLEFileTable, NativeQwen4ExpPLELayout, NativeQwen4ExpContract.PLE)
  {
    let ple = Qwen4ExpPLEPrefetchRow2403Tests.contract()
    let layout = NativeQwen4ExpPLELayout(ple, vocabulary: 4_096, pleIndex: 0)
    try Qwen4ExpPLEPrefetchRow2403Tests.writeTable(rows: Int(layout.paddedRows), dimensions: ple.rowDimensions, to: url)
    return (try NativeQwen4ExpPLEFileTable(mergedTable: url, layout: layout, ple: ple, rowCachePolicy: policy), layout, ple)
  }

  static func tempURL() -> URL {
    FileManager.default.temporaryDirectory.appendingPathComponent("r2533-\(UUID().uuidString).safetensors")
  }

  @Test func boundedCacheMatchesPlainReadsAndNeverExceedsItsBudget() throws {
    let url = Self.tempURL()
    defer { try? FileManager.default.removeItem(at: url) }
    let rowBytes = Qwen4ExpPLEPrefetchRow2403Tests.contract().rowDimensions * MemoryLayout<Float>.size
    let budget = rowBytes * 8  // room for 8 rows
    let (cached, layout, _) = try Self.table(.bounded(bytes: budget), url: url)
    let (plain, _, _) = try Self.table(.bounded(bytes: 0), url: url)  // budget below one row: caches nothing
    var rows: [Int64] = []
    for index in 0..<200 { rows.append(Int64((index * 37) % Int(layout.paddedRows))) }
    for chunk in stride(from: 0, to: rows.count, by: 5) {
      let slice = Array(rows[chunk..<min(chunk + 5, rows.count)])
      #expect(try cached.gather(slice) == plain.gather(slice))
      let counters = cached.rowCacheCounters!
      #expect(counters.residentBytes <= budget)
      #expect(counters.residentRows <= 8)
    }
    let repeated = Array(rows.suffix(4))
    let before = cached.rowCacheCounters!
    _ = try cached.gather(repeated)
    let after = cached.rowCacheCounters!
    #expect(after.hits >= before.hits + 4, "recent rows are served from the cache")
    #expect(after.evictions > 0, "a table larger than the budget evicts")
    #expect(plain.rowCacheCounters!.residentRows == 0)
  }

  @Test func offLoadsTheWholeTableAndReturnsTheSameRows() throws {
    let url = Self.tempURL()
    defer { try? FileManager.default.removeItem(at: url) }
    let (whole, layout, _) = try Self.table(.off, url: url)
    let (cached, _, _) = try Self.table(.bounded(bytes: 1 << 20), url: url)
    #expect(whole.isFullyResident == false)
    #expect(whole.rowCacheCounters == nil)
    let rows: [Int64] = [0, 5, 17, 255, layout.paddedRows - 1]
    #expect(try whole.gather(rows) == cached.gather(rows))
    #expect(whole.isFullyResident, "off loads the whole table")
    #expect(throws: (any Error).self) { try whole.gather([layout.paddedRows]) }
  }

  @Test func environmentSetsTheSizeOrOff() {
    #expect(NativeQwen4ExpPLERowCachePolicy.fromEnvironment([:]) == .bounded(bytes: 64 << 20))
    #expect(NativeQwen4ExpPLERowCachePolicy.fromEnvironment(["ORVLET_QWEN4_PLE_ROW_CACHE_MB": "16"]) == .bounded(bytes: 16 << 20))
    #expect(NativeQwen4ExpPLERowCachePolicy.fromEnvironment(["ORVLET_QWEN4_PLE_ROW_CACHE_MB": "off"]) == .off)
    #expect(NativeQwen4ExpPLERowCachePolicy.fromEnvironment(["ORVLET_QWEN4_PLE_ROW_CACHE_MB": "0"]) == .off)
    #expect(NativeQwen4ExpPLERowCachePolicy.fromEnvironment(["ORVLET_QWEN4_PLE_ROW_CACHE_MB": "junk"]) == .bounded(bytes: 64 << 20))
  }

  /// The saved Settings size wins over the environment; 0 is off; nil defers to the environment.
  @Test func savedSettingOverridesTheEnvironment() {
    defer { NativeQwen4ExpPLERowCachePolicy.configuredMiB.value = nil }
    let env = ["ORVLET_QWEN4_PLE_ROW_CACHE_MB": "16"]
    NativeQwen4ExpPLERowCachePolicy.configuredMiB.value = nil
    #expect(NativeQwen4ExpPLERowCachePolicy.current(env) == .bounded(bytes: 16 << 20))
    NativeQwen4ExpPLERowCachePolicy.configuredMiB.value = 128
    #expect(NativeQwen4ExpPLERowCachePolicy.current(env) == .bounded(bytes: 128 << 20))
    NativeQwen4ExpPLERowCachePolicy.configuredMiB.value = 0
    #expect(NativeQwen4ExpPLERowCachePolicy.current(env) == .off)
  }
}
