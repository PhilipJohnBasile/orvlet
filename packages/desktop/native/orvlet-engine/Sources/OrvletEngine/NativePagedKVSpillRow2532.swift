// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX

/// The hot tier of the paged key/value cache (row 2532,
/// specs/orvlet-engine-paged-kv-spill-row-2532.md). A load setting, in megabytes, that bounds the
/// key/value bytes a paged request keeps resident; the rest of its history lives in a spill file
/// on the local SSD behind the cache's sparse page index.
struct NativeKVHotCache: Codable, Equatable, Sendable {
  /// 64 MiB (below that a layer's hot window is smaller than its tail chunk) to 1 TiB.
  static let range = 64...1_048_576

  /// Zero is off, the same as the setting being absent.
  var megabytes: Int

  var bytes: Int { max(0, megabytes) << 20 }

  /// Why this setting cannot be served, or nil. Checked at parse, before the model changes.
  var problem: String? {
    guard megabytes != 0 else { return nil }
    guard Self.range.contains(megabytes) else {
      return "kvHotCacheMB must be 0 (off) or from \(Self.range.lowerBound) to \(Self.range.upperBound)."
    }
    return nil
  }

  var isActive: Bool { megabytes > 0 }
}

/// One chunk's key and value arrays as they sit in the spill file: `[pages, kvHeads, 16, headDim]`
/// for keys followed by the same shape for values, little-endian in the cache's own dtype.
struct LabPagedKVSpillSegment: Equatable, Sendable {
  let offset: Int
  let pages: Int
  let bytes: Int
}

/// Process-wide spill counters, reported on the loaded model's status line and used by receipts so
/// a run can show what the tier really read and wrote.
final class LabPagedKVSpillCounters: @unchecked Sendable {
  struct Values: Codable, Equatable, Sendable {
    var pagesWritten = 0
    var pagesRead = 0
    var bytesWritten = 0
    var bytesRead = 0
    var prefetchHits = 0
    var waits = 0
    var waitSeconds = 0.0
    var evictions = 0
    var reloads = 0
    var maskedFallbacks = 0
    var readFailures = 0
    var writeFailures = 0
    var peakResidentBytes = 0
  }

  static let shared = LabPagedKVSpillCounters()

  private let lock = NSLock()
  private var values = Values()

  var snapshot: Values { lock.withLock { values } }
  func reset() { lock.withLock { values = Values() } }

  func recordRead(pages: Int, bytes: Int, prefetched: Bool) {
    lock.withLock {
      values.pagesRead += pages
      values.bytesRead += bytes
      if prefetched { values.prefetchHits += pages }
    }
  }

  func recordWrite(pages: Int, bytes: Int) {
    lock.withLock { values.pagesWritten += pages; values.bytesWritten += bytes }
  }

  func recordEviction() { lock.withLock { values.evictions += 1 } }
  func recordReload() { lock.withLock { values.reloads += 1 } }
  func recordMaskedFallback() { lock.withLock { values.maskedFallbacks += 1 } }
  func recordReadFailure() { lock.withLock { values.readFailures += 1 } }
  func recordWriteFailure() { lock.withLock { values.writeFailures += 1 } }

  func recordWait(seconds: Double) {
    lock.withLock { values.waits += 1; values.waitSeconds += seconds }
  }

  /// The process-wide hot tier's high-water mark, so a receipt can show what a request really held
  /// after its cache is released.
  func recordResident(bytes: Int) {
    lock.withLock { values.peakResidentBytes = max(values.peakResidentBytes, bytes) }
  }
}

/// A per-request spill file shared by every cache the request owns (a cache copy for prompt reuse
/// points at the same file). It is append-only: a write reserves its byte range, copies the chunk's
/// bytes on the caller's MLX thread, and a private queue writes them. Reads happen where attention
/// needs the batch; a read of a segment whose write is still in flight waits for that write. Read
/// ahead (`prefetch`) fills a small bounded staging set, so the attention thread normally never
/// touches the file itself.
final class LabPagedKVSpillStore: @unchecked Sendable {
  struct Geometry: Equatable, Sendable {
    let pageSize: Int
    let kvHeads: Int
    let headDim: Int
    let dtype: DType

    var bytesPerPage: Int { kvHeads * pageSize * headDim * dtype.size }
    func bytes(pages: Int) -> Int { pages * bytesPerPage * 2 }
    var arrayShape: [Int] { [kvHeads, pageSize, headDim] }
  }

  let directory: URL
  let fileURL: URL
  let geometry: Geometry
  /// Whether macOS `F_NOCACHE` was enabled on the spill descriptor (row 3456).
  let noCacheEnabled: Bool

  private let descriptor: Int32
  private let queue = DispatchQueue(label: "orvlet.paged-kv.spill", qos: .utility)
  private let lock = NSLock()
  private var pendingWrites: [Int: DispatchGroup] = [:]
  private var failedWrites: Set<Int> = []
  private var pendingReads: [Int: Data] = [:]
  private var pendingReadOrder: [Int] = []
  private var pendingReadGroups: [Int: DispatchGroup] = [:]
  private var endOffset = 0
  private var closed = false
  private let maximumPrefetched = 8

  init(directory: URL, name: String, geometry: Geometry) throws {
    self.directory = directory
    self.fileURL = directory.appendingPathComponent(name + ".kvspill")
    self.geometry = geometry
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let descriptor = open(fileURL.path, O_CREAT | O_RDWR | O_TRUNC, 0o600)
    guard descriptor >= 0 else {
      throw CoreFailure(code: "unavailable_capability", message: "A paged KV spill file cannot be created.")
    }
    self.noCacheEnabled = NativeColdKVStoragePolicy.applyNoCache(
      to: descriptor, role: .readWrite, scope: "paged-kv-spill")
    self.descriptor = descriptor
  }

  deinit { close() }

  func close() {
    let descriptor = lock.withLock { () -> Int32? in
      guard !closed else { return nil }
      closed = true
      return self.descriptor
    }
    guard let descriptor else { return }
    queue.sync {}
    Darwin.close(descriptor)
    try? FileManager.default.removeItem(at: fileURL)
    let directory = directory
    if (try? FileManager.default.contentsOfDirectory(atPath: directory.path))?.isEmpty == true {
      try? FileManager.default.removeItem(at: directory)
    }
  }

  /// Reserves a segment and starts writing the chunk's keys and values. The device-to-host copy
  /// happens on the caller's thread, so the disk write never touches an MLX array and the device
  /// memory is free as soon as the caller drops its reference.
  func write(keys: MLXArray, values: MLXArray) -> LabPagedKVSpillSegment {
    let keyData = keys.asData(access: .copy).data
    let valueData = values.asData(access: .copy).data
    let bytes = keyData.count + valueData.count
    let group = DispatchGroup()
    group.enter()
    let segment = lock.withLock { () -> LabPagedKVSpillSegment in
      let segment = LabPagedKVSpillSegment(offset: endOffset, pages: keys.dim(0), bytes: bytes)
      endOffset += bytes
      pendingWrites[segment.offset] = group
      return segment
    }
    LabPagedKVSpillCounters.shared.recordEviction()
    LabPagedKVSpillCounters.shared.recordWrite(pages: segment.pages, bytes: bytes)
    queue.async { [weak self] in
      guard let self else { group.leave(); return }
      let descriptor = self.lock.withLock { self.closed ? Int32(-1) : self.descriptor }
      let written = descriptor >= 0
        && Self.writeAll(descriptor, data: keyData, offset: segment.offset)
        && Self.writeAll(descriptor, data: valueData, offset: segment.offset + keyData.count)
      if !written { LabPagedKVSpillCounters.shared.recordWriteFailure() }
      self.lock.withLock {
        if !written { self.failedWrites.insert(segment.offset) }
        self.pendingWrites.removeValue(forKey: segment.offset)
      }
      group.leave()
    }
    return segment
  }

  /// Waits for a segment's write (bounded) and reports whether it completed.
  @discardableResult
  func awaitWrite(_ segment: LabPagedKVSpillSegment) -> Bool {
    let group = lock.withLock { pendingWrites[segment.offset] }
    guard let group else { return lock.withLock { !failedWrites.contains(segment.offset) && !closed } }
    let started = Date()
    let finished = group.wait(timeout: .now() + 30) == .success
    LabPagedKVSpillCounters.shared.recordWait(seconds: Date().timeIntervalSince(started))
    return finished && lock.withLock { !failedWrites.contains(segment.offset) && !closed }
  }

  /// Starts reading a segment into a staging buffer on the private queue.
  func prefetchIfNeeded(_ segment: LabPagedKVSpillSegment) {
    let needed = lock.withLock {
      pendingReads[segment.offset] == nil && pendingReadGroups[segment.offset] == nil
    }
    guard needed else { return }
    prefetch(segment)
  }

  /// Starts reading a segment into a staging buffer on the private queue.
  func prefetch(_ segment: LabPagedKVSpillSegment) {
    guard awaitWrite(segment) else { return }
    let descriptor = lock.withLock { closed ? Int32(-1) : self.descriptor }
    guard descriptor >= 0 else { return }
    let group = DispatchGroup()
    group.enter()
    lock.withLock { pendingReadGroups[segment.offset] = group }
    queue.async { [weak self] in
      var buffer = Data(count: segment.bytes)
      let ok = buffer.withUnsafeMutableBytes { raw -> Bool in
        Self.readAll(descriptor, into: raw.baseAddress!, count: raw.count, offset: segment.offset)
      }
      if !ok { LabPagedKVSpillCounters.shared.recordReadFailure() }
      guard let self else { group.leave(); return }
      self.lock.withLock {
        if ok {
          self.pendingReads[segment.offset] = buffer
          self.pendingReadOrder.append(segment.offset)
          while self.pendingReadOrder.count > self.maximumPrefetched {
            let dropped = self.pendingReadOrder.removeFirst()
            self.pendingReads.removeValue(forKey: dropped)
          }
        }
        self.pendingReadGroups.removeValue(forKey: segment.offset)
      }
      group.leave()
    }
  }

  /// Reads a segment. Uses a prefetched buffer when one is pending or ready (waiting for it),
  /// otherwise reads synchronously.
  func read(_ segment: LabPagedKVSpillSegment) -> (keys: MLXArray, values: MLXArray)? {
    guard awaitWrite(segment) else { return nil }
    let group = lock.withLock { pendingReadGroups[segment.offset] }
    var data: Data?
    var prefetched = false
    if let group {
      let started = Date()
      _ = group.wait(timeout: .now() + 30)
      LabPagedKVSpillCounters.shared.recordWait(seconds: Date().timeIntervalSince(started))
      data = lock.withLock {
        if let index = pendingReadOrder.firstIndex(of: segment.offset) { pendingReadOrder.remove(at: index) }
        return pendingReads.removeValue(forKey: segment.offset)
      }
      prefetched = data != nil
    }
    if data == nil {
      var buffer = Data(count: segment.bytes)
      let descriptor = lock.withLock { closed ? Int32(-1) : self.descriptor }
      guard descriptor >= 0 else { return nil }
      let ok = buffer.withUnsafeMutableBytes { raw -> Bool in
        Self.readAll(descriptor, into: raw.baseAddress!, count: raw.count, offset: segment.offset)
      }
      guard ok else {
        LabPagedKVSpillCounters.shared.recordReadFailure()
        return nil
      }
      data = buffer
    }
    guard let data, data.count == segment.bytes else { return nil }
    let keyBytes = segment.bytes / 2
    let shape = [segment.pages] + geometry.arrayShape
    let keys = MLXArray(Data(data.prefix(keyBytes)), shape, dtype: geometry.dtype)
    let values = MLXArray(Data(data.suffix(segment.bytes - keyBytes)), shape, dtype: geometry.dtype)
    LabPagedKVSpillCounters.shared.recordRead(pages: segment.pages, bytes: segment.bytes, prefetched: prefetched)
    return (keys, values)
  }

  private static func writeAll(_ descriptor: Int32, data: Data, offset: Int) -> Bool {
    data.withUnsafeBytes { raw -> Bool in
      guard let base = raw.baseAddress else { return raw.count == 0 }
      var written = 0
      while written < raw.count {
        let count = pwrite(descriptor, base.advanced(by: written), raw.count - written, off_t(offset + written))
        if count <= 0 {
          if errno == EINTR { continue }
          return false
        }
        written += count
      }
      return true
    }
  }

  private static func readAll(_ descriptor: Int32, into base: UnsafeMutableRawPointer, count: Int, offset: Int) -> Bool {
    var read = 0
    while read < count {
      let got = pread(descriptor, base.advanced(by: read), count - read, off_t(offset + read))
      if got <= 0 {
        if got < 0 && errno == EINTR { continue }
        return false
      }
      read += got
    }
    return true
  }
}
