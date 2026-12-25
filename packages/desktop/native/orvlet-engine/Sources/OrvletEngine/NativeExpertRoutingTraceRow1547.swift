// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Local diagnostic trace of streamed routed calls (row 1547 profiling,
/// specs/moe-expert-streaming-study-row1547.md). Off unless the engine process is started with
/// `ORVLET_ENGINE_EXPERT_TRACE=<file>`; it writes only to that local file and holds expert ids and
/// timings, never prompt text.
final class NativeExpertRoutingTrace: @unchecked Sendable {
  private let handle: FileHandle
  private let lock = NSLock()
  private var buffer = Data()

  static func fromEnvironment() -> NativeExpertRoutingTrace? {
    guard let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_EXPERT_TRACE"], path.hasPrefix("/") else { return nil }
    guard FileManager.default.createFile(atPath: path, contents: nil), let handle = FileHandle(forWritingAtPath: path) else { return nil }
    return NativeExpertRoutingTrace(handle: handle)
  }

  private init(handle: FileHandle) { self.handle = handle }

  deinit { flush(); try? handle.close() }

  /// One line: `layer tokens syncNs fetchNs misses id,id,... gapNs`, where gapNs is the time since
  /// the previous routed call returned (host graph building between the two).
  private var lastReturn: UInt64 = 0
  func record(layer: Int, tokens: Int, syncNs: UInt64, fetchNs: UInt64, misses: UInt64, ids: [UInt32], started: UInt64 = 0) {
    let now = DispatchTime.now().uptimeNanoseconds
    let gap = lastReturn > 0 && started > lastReturn ? started - lastReturn : 0
    lastReturn = now
    let line = "\(layer) \(tokens) \(syncNs) \(fetchNs) \(misses) " + ids.map(String.init).joined(separator: ",") + " \(gap)\n"
    lock.withLock {
      buffer.append(Data(line.utf8))
      if buffer.count >= 64 << 10 { try? handle.write(contentsOf: buffer); buffer.removeAll(keepingCapacity: true) }
    }
  }

  func flush() {
    lock.withLock {
      if !buffer.isEmpty { try? handle.write(contentsOf: buffer); buffer.removeAll() }
    }
  }
}
