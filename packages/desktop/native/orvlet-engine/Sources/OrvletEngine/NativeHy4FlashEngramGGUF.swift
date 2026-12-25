// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation

// Real SSD-offloaded GGUF v3 IQ4_NL Engram container reader (`engram-iq4nl.gguf` + `engram-complete.json`),
// conversion manifest reader (`conversion_hy4_gsq.json`), and exact NumPy PCG64 hash multiplier generator
// for `nace-ai/Hy4-flash-MLX-3.1bit` / `tencent/Hy4-flash` (`specs/orvlet-engine-hy4-flash.md`).

// MARK: - engram-complete.json Receipt

struct NativeHy4FlashEngramCompleteReceipt: Equatable, Sendable {
  struct TableEntry: Equatable, Sendable {
    let layerIndex: Int
    let configLayerID: Int
    let tensor: String
    let width: Int
    let rows: Int
    let ggufType: Int
    let ggufRelativeOffset: UInt64
    let ggufAbsoluteOffset: UInt64
    let packedBytes: UInt64

    var blocksPerRow: Int { width / 32 }
    var rowBytes: UInt64 { UInt64(blocksPerRow * 18) }
  }

  static let iq4NLGGMLType = 20
  static let iq4NLBlockWeights = 32
  static let iq4NLBlockBytes = 18

  let complete: Bool
  let sourceFp8RoundtripBaked: Bool
  let runtimeFp8RoundtripPreserved: Bool
  let outputBytes: UInt64
  let outputSha256: String?
  let ggufVersion: Int
  let alignment: Int
  let ggufData0: UInt64
  let tensorCount: Int
  let blockWeights: Int
  let blockBytes: Int
  let tables: [TableEntry]
  let tablesByLayer: [Int: TableEntry]

  static func decode(_ data: Data) throws -> Self {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw NativeHy4FlashContract.invalid("engram-complete.json is not a JSON object.")
    }
    let complete = (root["complete"] as? Bool) ?? false
    let sourceBaked = (root["source_fp8_roundtrip_baked"] as? Bool) ?? true
    let runtimePreserved = (root["runtime_fp8_roundtrip_preserved"] as? Bool) ?? true
    let ggufVersion = (root["gguf_version"] as? Int) ?? 0
    let alignment = (root["alignment"] as? Int) ?? 32
    let blockWeights = (root["block_weights"] as? Int) ?? 0
    let blockBytes = (root["block_bytes"] as? Int) ?? 0
    let tensorCount = (root["tensor_count"] as? Int) ?? 0

    func uint64Value(_ dict: [String: Any], _ key: String) -> UInt64? {
      guard let num = dict[key] as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID(), num.int64Value >= 0 else {
        return nil
      }
      return num.uint64Value
    }

    guard complete, !sourceBaked, ggufVersion == 3,
      blockWeights == Self.iq4NLBlockWeights, blockBytes == Self.iq4NLBlockBytes,
      alignment > 0, alignment.isMultiple(of: 8)
    else {
      throw NativeHy4FlashContract.invalid(
        "engram-complete.json must declare a completed raw-source GGUF v3 IQ4_NL receipt (complete=true, source_fp8_roundtrip_baked=false, gguf_version=3, block_weights=32, block_bytes=18)."
      )
    }
    guard let outputBytes = uint64Value(root, "output_bytes"), outputBytes > 0,
      let ggufData0 = uint64Value(root, "gguf_data0"), ggufData0 >= 24,
      ggufData0.isMultiple(of: UInt64(alignment))
    else {
      throw NativeHy4FlashContract.invalid("engram-complete.json has invalid output_bytes or gguf_data0.")
    }
    guard let rawTables = root["tables"] as? [[String: Any]], !rawTables.isEmpty,
      tensorCount == rawTables.count
    else {
      throw NativeHy4FlashContract.invalid("engram-complete.json tables array must be non-empty and match tensor_count.")
    }

    var parsedTables: [TableEntry] = []
    var byLayer: [Int: TableEntry] = [:]
    var extents: [(start: UInt64, end: UInt64)] = []

    for item in rawTables {
      guard let layerIndex = item["layer_index"] as? Int, layerIndex >= 0,
        byLayer[layerIndex] == nil,
        let dims = item["gguf_dimensions"] as? [Int], dims.count == 2,
        let tensor = item["tensor"] as? String,
        let ggufType = item["gguf_type"] as? Int,
        let relOffset = uint64Value(item, "gguf_relative_offset"),
        let absOffset = uint64Value(item, "gguf_absolute_offset"),
        let packedBytes = uint64Value(item, "packed_bytes")
      else {
        throw NativeHy4FlashContract.invalid("engram-complete.json contains a malformed table entry.")
      }
      let configLayerID = (item["config_layer_id"] as? Int) ?? (layerIndex + 1)
      let width = dims[0]
      let rows = dims[1]
      let expectedName = "model.layers.\(layerIndex).engram_layer.embedding.weight"
      guard width > 0, width.isMultiple(of: Self.iq4NLBlockWeights), rows > 0,
        tensor == expectedName,
        ggufType == Self.iq4NLGGMLType,
        absOffset.isMultiple(of: UInt64(alignment)),
        ggufData0 &+ relOffset == absOffset
      else {
        throw NativeHy4FlashContract.invalid(
          "engram-complete.json table for layer \(layerIndex) has invalid tensor name, dimensions, type, or offset alignment."
        )
      }
      let rowBytes = UInt64(width / Self.iq4NLBlockWeights) * UInt64(Self.iq4NLBlockBytes)
      let (expectedPacked, overflow1) = UInt64(rows).multipliedReportingOverflow(by: rowBytes)
      let (extentEnd, overflow2) = absOffset.addingReportingOverflow(packedBytes)
      guard !overflow1, !overflow2, packedBytes == expectedPacked, extentEnd <= outputBytes else {
        throw NativeHy4FlashContract.invalid(
          "engram-complete.json table for layer \(layerIndex) has mismatched packed_bytes or exceeds output_bytes."
        )
      }
      let entry = TableEntry(
        layerIndex: layerIndex,
        configLayerID: configLayerID,
        tensor: tensor,
        width: width,
        rows: rows,
        ggufType: ggufType,
        ggufRelativeOffset: relOffset,
        ggufAbsoluteOffset: absOffset,
        packedBytes: packedBytes
      )
      parsedTables.append(entry)
      byLayer[layerIndex] = entry
      extents.append((absOffset, extentEnd))
    }

    extents.sort { $0.start < $1.start }
    for idx in 1..<extents.count {
      if extents[idx - 1].end > extents[idx].start {
        throw NativeHy4FlashContract.invalid("engram-complete.json declares overlapping Engram table extents.")
      }
    }

    return Self(
      complete: complete,
      sourceFp8RoundtripBaked: sourceBaked,
      runtimeFp8RoundtripPreserved: runtimePreserved,
      outputBytes: outputBytes,
      outputSha256: root["output_sha256"] as? String,
      ggufVersion: ggufVersion,
      alignment: alignment,
      ggufData0: ggufData0,
      tensorCount: tensorCount,
      blockWeights: blockWeights,
      blockBytes: blockBytes,
      tables: parsedTables,
      tablesByLayer: byLayer
    )
  }
}

// MARK: - conversion_hy4_gsq.json Manifest

struct NativeHy4FlashConversionManifest: Equatable, Sendable {
  struct FileRecord: Equatable, Sendable {
    let name: String
    let bytes: UInt64
    let method: String?
  }

  let complete: Bool
  let layers: [Int]
  let files: [String: FileRecord]
  let textOnly: Bool
  let drafterOmitted: Bool
  let outputFileBytes: UInt64

  static func decode(_ data: Data) throws -> Self {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw NativeHy4FlashContract.invalid("conversion_hy4_gsq.json is not a JSON object.")
    }
    let complete = (root["complete"] as? Bool) ?? false
    guard complete else {
      throw NativeHy4FlashContract.invalid("conversion_hy4_gsq.json is not marked complete.")
    }
    guard let layers = root["layers"] as? [Int], !layers.isEmpty else {
      throw NativeHy4FlashContract.invalid("conversion_hy4_gsq.json lacks layers list.")
    }
    guard let rawFiles = root["files"] as? [String: [String: Any]], !rawFiles.isEmpty else {
      throw NativeHy4FlashContract.invalid("conversion_hy4_gsq.json lacks files dictionary.")
    }
    var files: [String: FileRecord] = [:]
    var sumBytes: UInt64 = 0
    for (name, info) in rawFiles {
      guard !name.isEmpty, !name.contains("/"), !name.contains(".."),
        let bytesNum = info["bytes"] as? NSNumber,
        CFGetTypeID(bytesNum) != CFBooleanGetTypeID(),
        bytesNum.int64Value > 0
      else {
        throw NativeHy4FlashContract.invalid("conversion_hy4_gsq.json has an invalid file record for '\(name)'.")
      }
      let b = bytesNum.uint64Value
      sumBytes &+= b
      files[name] = FileRecord(name: name, bytes: b, method: info["method"] as? String)
    }
    let outputBytes = (root["output_file_bytes"] as? NSNumber)?.uint64Value ?? sumBytes
    return Self(
      complete: complete,
      layers: layers,
      files: files,
      textOnly: (root["text_only"] as? Bool) ?? true,
      drafterOmitted: (root["drafter_omitted"] as? Bool) ?? false,
      outputFileBytes: outputBytes
    )
  }
}

// MARK: - SSD-Offloaded GGUF v3 IQ4_NL Engram Container Reader with Bounded LRU Hot Cache

/// Reads IQ4_NL-quantized Engram rows on demand from `engram-iq4nl.gguf` using bounded `pread`
/// and a thread-safe LRU hot cache. Validates the GGUF v3 header against `engram-complete.json`
/// at construction, never copies the full table into RAM, and never zero-fills missing or invalid rows.
final class NativeHy4FlashGGUFEngramReader: @unchecked Sendable {
  /// Exact 16-entry non-linear IQ4_NL reconstruction codebook (`ggml-quants.c` / `gsq_engram.py`).
  static let iq4NLLevels: [Float] = [
    -127, -104, -83, -65, -49, -35, -22, -10,
    1, 13, 25, 38, 53, 69, 89, 113,
  ]

  struct RowKey: Hashable, Sendable {
    let layerIndex: Int
    let row: Int
  }

  private final class CacheNode {
    let key: RowKey
    let values: [Float]
    var prev: CacheNode?
    var next: CacheNode?

    init(key: RowKey, values: [Float]) {
      self.key = key
      self.values = values
    }
  }

  let ggufURL: URL
  let receipt: NativeHy4FlashEngramCompleteReceipt
  let maxHotCacheRows: Int
  private let fd: Int32
  private let lock = NSLock()
  private var nodes: [RowKey: CacheNode] = [:]
  private var head: CacheNode?
  private var tail: CacheNode?
  private var telemetryState: NativeHy4FlashEngramTelemetry

  init(
    ggufURL: URL,
    receipt: NativeHy4FlashEngramCompleteReceipt,
    maxHotCacheRows: Int = 4096
  ) throws {
    self.ggufURL = ggufURL
    self.receipt = receipt
    self.maxHotCacheRows = max(1, maxHotCacheRows)

    let descriptor = open(ggufURL.path, O_RDONLY)
    guard descriptor >= 0 else {
      throw NativeHy4FlashContract.invalid(
        "Missing or unreadable Hy4-Flash GGUF Engram container '\(ggufURL.lastPathComponent)'; Orvlet refuses to zero-fill Engram tables."
      )
    }
    var closeOnThrow = true
    defer {
      if closeOnThrow { close(descriptor) }
    }

    var st = stat()
    guard fstat(descriptor, &st) == 0 else {
      throw NativeHy4FlashContract.invalid("Unable to stat Hy4-Flash GGUF Engram container '\(ggufURL.lastPathComponent)'.")
    }
    guard st.st_size >= 0, UInt64(st.st_size) == receipt.outputBytes else {
      throw NativeHy4FlashContract.invalid(
        "Hy4-Flash GGUF Engram container '\(ggufURL.lastPathComponent)' has \(st.st_size) bytes, but engram-complete.json requires \(receipt.outputBytes) bytes."
      )
    }

    try Self.verifyGGUFHeader(fd: descriptor, receipt: receipt)

    self.fd = descriptor
    closeOnThrow = false

    let mappedBytes = receipt.tables.reduce(UInt64(0)) { $0 &+ $1.packedBytes }
    self.telemetryState = NativeHy4FlashEngramTelemetry(
      prefetchedBytes: 0,
      hitCount: 0,
      missCount: 0,
      residentBytes: 0,
      peakResidentBytes: 0,
      mappedTableBytes: mappedBytes,
      shardCount: receipt.tables.count,
      rowsFetched: 0,
      bytesRead: 0,
      stalls: 0,
      stallSeconds: 0
    )
  }

  convenience init(ggufURL: URL, receiptURL: URL, maxHotCacheRows: Int = 4096) throws {
    guard let receiptData = try? Data(contentsOf: receiptURL) else {
      throw NativeHy4FlashContract.invalid(
        "Missing or unreadable Hy4-Flash Engram receipt '\(receiptURL.lastPathComponent)'; Orvlet refuses to zero-fill Engram tables."
      )
    }
    let decodedReceipt = try NativeHy4FlashEngramCompleteReceipt.decode(receiptData)
    try self.init(ggufURL: ggufURL, receipt: decodedReceipt, maxHotCacheRows: maxHotCacheRows)
  }

  deinit {
    close(fd)
  }

  var telemetry: NativeHy4FlashEngramTelemetry {
    lock.withLock { telemetryState }
  }

  func resetTelemetry(clearCache: Bool = false) {
    lock.withLock {
      if clearCache {
        nodes.removeAll()
        head = nil
        tail = nil
      }
      let currentResident = UInt64(nodes.values.reduce(0) { $0 + $1.values.count * MemoryLayout<Float>.size })
      let mappedBytes = receipt.tables.reduce(UInt64(0)) { $0 &+ $1.packedBytes }
      telemetryState = NativeHy4FlashEngramTelemetry(
        prefetchedBytes: 0,
        hitCount: 0,
        missCount: 0,
        residentBytes: currentResident,
        peakResidentBytes: currentResident,
        mappedTableBytes: mappedBytes,
        shardCount: receipt.tables.count,
        rowsFetched: 0,
        bytesRead: 0,
        stalls: 0,
        stallSeconds: 0
      )
    }
  }

  /// Verifies the binary GGUF v3 header against `receipt` using a single bounded `pread` of `ggufData0` bytes.
  private static func verifyGGUFHeader(fd: Int32, receipt: NativeHy4FlashEngramCompleteReceipt) throws {
    let headerCap = Int(min(receipt.ggufData0, 1024 * 1024))
    guard headerCap >= 24 else {
      throw NativeHy4FlashContract.invalid("GGUF Engram header size is smaller than 24 bytes.")
    }
    var headerBytes = [UInt8](repeating: 0, count: headerCap)
    let got = headerBytes.withUnsafeMutableBytes { ptr in
      pread(fd, ptr.baseAddress, headerCap, 0)
    }
    guard got == headerCap else {
      throw NativeHy4FlashContract.invalid("Truncated GGUF Engram header (read \(got) of \(headerCap) bytes).")
    }

    var cursor = 0
    func readBytes(_ count: Int) throws -> ArraySlice<UInt8> {
      guard count >= 0, cursor + count <= headerBytes.count else {
        throw NativeHy4FlashContract.invalid("Truncated GGUF Engram header while reading descriptor.")
      }
      let slice = headerBytes[cursor..<(cursor + count)]
      cursor += count
      return slice
    }
    func readUInt32() throws -> UInt32 {
      let s = try readBytes(4)
      var v: UInt32 = 0
      for (i, b) in s.enumerated() { v |= UInt32(b) << (8 * i) }
      return v
    }
    func readUInt64() throws -> UInt64 {
      let s = try readBytes(8)
      var v: UInt64 = 0
      for (i, b) in s.enumerated() { v |= UInt64(b) << (8 * i) }
      return v
    }

    let magic = try readBytes(4)
    guard Array(magic) == Array("GGUF".utf8) else {
      throw NativeHy4FlashContract.invalid("Engram container lacks GGUF magic header.")
    }
    let version = try readUInt32()
    let tensorCount = try readUInt64()
    let kvCount = try readUInt64()
    guard version == UInt32(receipt.ggufVersion),
      tensorCount == UInt64(receipt.tensorCount),
      kvCount == 0
    else {
      throw NativeHy4FlashContract.invalid(
        "Engram GGUF header (v\(version), tensors=\(tensorCount), kv=\(kvCount)) does not match engram-complete.json receipt."
      )
    }

    var seenLayers: Set<Int> = []
    for _ in 0..<receipt.tensorCount {
      let nameLen = try readUInt64()
      guard (1...256).contains(nameLen) else {
        throw NativeHy4FlashContract.invalid("Invalid GGUF Engram tensor name length \(nameLen).")
      }
      let nameBytes = try readBytes(Int(nameLen))
      guard let name = String(bytes: nameBytes, encoding: .utf8) else {
        throw NativeHy4FlashContract.invalid("GGUF Engram tensor name is not valid UTF-8.")
      }
      let ndim = try readUInt32()
      guard ndim == 2 else {
        throw NativeHy4FlashContract.invalid("GGUF Engram tensor '\(name)' has \(ndim) dimensions; expected 2.")
      }
      let width = try readUInt64()
      let rows = try readUInt64()
      let ggmlType = try readUInt32()
      let relativeOffset = try readUInt64()

      guard let matched = receipt.tables.first(where: { $0.tensor == name }),
        !seenLayers.contains(matched.layerIndex),
        width == UInt64(matched.width),
        rows == UInt64(matched.rows),
        ggmlType == UInt32(matched.ggufType),
        relativeOffset == matched.ggufRelativeOffset,
        receipt.ggufData0 &+ relativeOffset == matched.ggufAbsoluteOffset
      else {
        throw NativeHy4FlashContract.invalid(
          "GGUF Engram tensor descriptor '\(name)' does not match engram-complete.json receipt."
        )
      }
      seenLayers.insert(matched.layerIndex)
    }

    let align = receipt.alignment
    let alignedData0 = ((cursor + align - 1) / align) * align
    guard UInt64(alignedData0) == receipt.ggufData0 else {
      throw NativeHy4FlashContract.invalid(
        "GGUF Engram data boundary (\(alignedData0)) does not match receipt gguf_data0 (\(receipt.ggufData0))."
      )
    }
  }

  /// Decodes one packed IQ4_NL row (`blocksPerRow * 18` bytes) into `blocksPerRow * 32` Float values.
  static func decodeIQ4NLRow(_ packed: UnsafeBufferPointer<UInt8>, blocksPerRow: Int, into destination: UnsafeMutablePointer<Float>) {
    for block in 0..<blocksPerRow {
      let base = block * 18
      let scaleBits = UInt16(packed[base]) | (UInt16(packed[base + 1]) << 8)
      let scale = Float(Float16(bitPattern: scaleBits))
      let outOffset = block * 32
      for j in 0..<16 {
        let codeByte = packed[base + 2 + j]
        let lowCode = Int(codeByte & 0x0F)
        let highCode = Int(codeByte >> 4)
        destination[outOffset + j] = iq4NLLevels[lowCode] * scale
        destination[outOffset + 16 + j] = iq4NLLevels[highCode] * scale
      }
    }
  }

  /// Encodes one 32-weight IQ4_NL block (18 bytes: 2-byte FP16 scale + 16 packed nibble bytes).
  static func encodeIQ4NLBlock(scale: Float16, lowCodes: [UInt8], highCodes: [UInt8]) -> Data {
    precondition(lowCodes.count == 16 && highCodes.count == 16)
    var data = Data(capacity: 18)
    var bits = scale.bitPattern.littleEndian
    withUnsafeBytes(of: &bits) { data.append(contentsOf: $0) }
    for j in 0..<16 {
      let low = lowCodes[j] & 0x0F
      let high = (highCodes[j] & 0x0F) << 4
      data.append(low | high)
    }
    return data
  }

  /// Looks up `rows` for `layerIndex`, returning `[rows.count * width]` decoded Float32 values.
  /// Hits in the LRU hot cache return immediately without disk I/O; misses read the exact 54-byte
  /// (or `rowBytes`-byte) row via `pread`, decode IQ4_NL, insert into the LRU cache, and record telemetry.
  func lookup(layerIndex: Int, rows: [Int]) throws -> (values: [Float], width: Int) {
    guard let table = receipt.tablesByLayer[layerIndex] else {
      throw NativeHy4FlashContract.invalid("No GGUF Engram table registered for decoder layer \(layerIndex).")
    }
    for row in rows {
      guard (0..<table.rows).contains(row) else {
        throw NativeHy4FlashContract.invalid(
          "Hy4-Flash GGUF Engram row \(row) is out of bounds for layer \(layerIndex) (rows: \(table.rows)); out-of-bounds rows are refused and never zero-filled."
        )
      }
    }
    let width = table.width
    guard !rows.isEmpty else { return ([], width) }

    var output = [Float](repeating: 0, count: rows.count * width)
    let rowByteCount = Int(table.rowBytes)
    let blocksPerRow = table.blocksPerRow
    var packedScratch = [UInt8](repeating: 0, count: rowByteCount)

    for (idx, row) in rows.enumerated() {
      let key = RowKey(layerIndex: layerIndex, row: row)
      if let cached = lock.withLock({ () -> [Float]? in
        guard let node = nodes[key] else { return nil }
        moveToFront(node)
        telemetryState.hitCount += 1
        telemetryState.rowsFetched += 1
        return node.values
      }) {
        let dstBase = idx * width
        for d in 0..<width { output[dstBase + d] = cached[d] }
        continue
      }

      // Cache miss: read exact packed row from SSD via pread and decode IQ4_NL.
      let startedNs = DispatchTime.now().uptimeNanoseconds
      let fileOffset = off_t(table.ggufAbsoluteOffset &+ UInt64(row) &* table.rowBytes)
      let bytesGot = packedScratch.withUnsafeMutableBytes { ptr in
        pread(fd, ptr.baseAddress, rowByteCount, fileOffset)
      }
      guard bytesGot == rowByteCount else {
        throw NativeHy4FlashContract.invalid(
          "Truncated pread on GGUF Engram table for layer \(layerIndex) row \(row) (read \(bytesGot) of \(rowByteCount) bytes)."
        )
      }

      var decodedRow = [Float](repeating: 0, count: width)
      packedScratch.withUnsafeBufferPointer { srcPtr in
        decodedRow.withUnsafeMutableBufferPointer { dstPtr in
          Self.decodeIQ4NLRow(srcPtr, blocksPerRow: blocksPerRow, into: dstPtr.baseAddress!)
        }
      }
      let elapsedSeconds = Double(DispatchTime.now().uptimeNanoseconds &- startedNs) / 1e9

      let dstBase = idx * width
      for d in 0..<width { output[dstBase + d] = decodedRow[d] }

      lock.withLock {
        insertInCache(key: key, values: decodedRow, width: width)
        telemetryState.missCount += 1
        telemetryState.rowsFetched += 1
        telemetryState.bytesRead &+= UInt64(rowByteCount)
        telemetryState.stalls += 1
        telemetryState.stallSeconds += elapsedSeconds
      }
    }

    return (output, width)
  }

  private func moveToFront(_ node: CacheNode) {
    guard head !== node else { return }
    node.prev?.next = node.next
    node.next?.prev = node.prev
    if tail === node { tail = node.prev }
    node.prev = nil
    node.next = head
    head?.prev = node
    head = node
    if tail == nil { tail = node }
  }

  private func insertInCache(key: RowKey, values: [Float], width: Int) {
    if let existing = nodes[key] {
      moveToFront(existing)
      return
    }
    let node = CacheNode(key: key, values: values)
    nodes[key] = node
    node.next = head
    head?.prev = node
    head = node
    if tail == nil { tail = node }

    while nodes.count > maxHotCacheRows, let evicted = tail {
      nodes.removeValue(forKey: evicted.key)
      tail = evicted.prev
      tail?.next = nil
      if tail == nil { head = nil }
    }
    let resident = UInt64(nodes.count * width * MemoryLayout<Float>.size)
    telemetryState.residentBytes = resident
    telemetryState.peakResidentBytes = max(telemetryState.peakResidentBytes, resident)
  }

  /// Writes a valid GGUF v3 IQ4_NL container and matching `engram-complete.json` receipt for testing.
  static func writeSyntheticContainer(
    ggufURL: URL,
    receiptURL: URL,
    tables: [(layerIndex: Int, configLayerID: Int, width: Int, rows: Int, packedData: Data)],
    alignment: Int = 32
  ) throws {
    var header = Data()
    func appendU32(_ v: UInt32) {
      var le = v.littleEndian
      withUnsafeBytes(of: &le) { header.append(contentsOf: $0) }
    }
    func appendU64(_ v: UInt64) {
      var le = v.littleEndian
      withUnsafeBytes(of: &le) { header.append(contentsOf: $0) }
    }

    header.append(contentsOf: "GGUF".utf8)
    appendU32(3) // version
    appendU64(UInt64(tables.count)) // tensor_count
    appendU64(0) // kv_count

    var relativeOffsets: [UInt64] = []
    var runningRelative: UInt64 = 0
    for table in tables {
      let name = "model.layers.\(table.layerIndex).engram_layer.embedding.weight"
      let utf8 = Array(name.utf8)
      appendU64(UInt64(utf8.count))
      header.append(contentsOf: utf8)
      appendU32(2) // ndim
      appendU64(UInt64(table.width))
      appendU64(UInt64(table.rows))
      appendU32(UInt32(NativeHy4FlashEngramCompleteReceipt.iq4NLGGMLType))
      relativeOffsets.append(runningRelative)
      appendU64(runningRelative)
      let nextUnaligned = runningRelative + UInt64(table.packedData.count)
      let rem = nextUnaligned % UInt64(alignment)
      runningRelative = rem == 0 ? nextUnaligned : (nextUnaligned + UInt64(alignment) - rem)
    }

    let headerRem = header.count % alignment
    if headerRem != 0 {
      header.append(Data(repeating: 0, count: alignment - headerRem))
    }
    let data0 = UInt64(header.count)

    var fullFile = header
    var tableJSON: [[String: Any]] = []
    for (idx, table) in tables.enumerated() {
      let rel = relativeOffsets[idx]
      let abs = data0 + rel
      if UInt64(fullFile.count) < abs {
        fullFile.append(Data(repeating: 0, count: Int(abs) - fullFile.count))
      }
      fullFile.append(table.packedData)
      tableJSON.append([
        "layer_index": table.layerIndex,
        "config_layer_id": table.configLayerID,
        "tensor": "model.layers.\(table.layerIndex).engram_layer.embedding.weight",
        "gguf_dimensions": [table.width, table.rows],
        "gguf_type": NativeHy4FlashEngramCompleteReceipt.iq4NLGGMLType,
        "gguf_relative_offset": rel,
        "gguf_absolute_offset": abs,
        "packed_bytes": UInt64(table.packedData.count),
      ])
    }

    try fullFile.write(to: ggufURL, options: .atomic)

    let receiptObj: [String: Any] = [
      "complete": true,
      "source_fp8_roundtrip_baked": false,
      "runtime_fp8_roundtrip_preserved": true,
      "output_bytes": UInt64(fullFile.count),
      "gguf_version": 3,
      "alignment": alignment,
      "gguf_data0": data0,
      "tensor_count": tables.count,
      "block_weights": 32,
      "block_bytes": 18,
      "tables": tableJSON,
    ]
    let receiptData = try JSONSerialization.data(withJSONObject: receiptObj, options: [.prettyPrinted, .sortedKeys])
    try receiptData.write(to: receiptURL, options: .atomic)
  }
}

// MARK: - Bit-Exact NumPy SeedSequence + PCG64 Generator for Engram Hash Multipliers

enum NativeHy4FlashNumPyPCG64 {
  private struct U128 {
    var hi: UInt64
    var lo: UInt64

    static func + (lhs: Self, rhs: Self) -> Self {
      let (lo, carry) = lhs.lo.addingReportingOverflow(rhs.lo)
      let hi = lhs.hi &+ rhs.hi &+ (carry ? 1 : 0)
      return Self(hi: hi, lo: lo)
    }

    static func * (lhs: Self, rhs: Self) -> Self {
      let p0 = lhs.lo.multipliedFullWidth(by: rhs.lo)
      let p1 = lhs.lo &* rhs.hi
      let p2 = lhs.hi &* rhs.lo
      return Self(hi: p0.high &+ p1 &+ p2, lo: p0.low)
    }
  }

  /// Reproduces `np.random.default_rng(seed + 10007 * configLayerID).integers(0, halfBound, size=maxNgramSize, dtype=np.int64) * 2 + 1`
  /// bit-for-bit identically to NumPy's `SeedSequence(pool_size=4)` + `PCG64` (`pcg_xsl_rr_128_64`) + Lemire `bounded_uint64`.
  static func engramMultipliers(
    seed: Int,
    configLayerID: Int,
    compressedVocab: Int64,
    maxNgramSize: Int
  ) -> [Int64] {
    let combinedSeed = UInt64(bitPattern: Int64(seed) &+ 10007 &* Int64(configLayerID))
    let halfBound = UInt64(max(1, Int64.max / max(1, compressedVocab) / 2))

    // 1. NumPy SeedSequence(combinedSeed, pool_size=4)
    let initA: UInt32 = 0x43b0_d7e5
    let multA: UInt32 = 0x931e_8875
    let initB: UInt32 = 0x8b51_f9dd
    let multB: UInt32 = 0x58f3_8ded
    let mixMultL: UInt32 = 0xca01_f9dd
    let mixMultR: UInt32 = 0x4973_f715

    var entropy: [UInt32] = [UInt32(truncatingIfNeeded: combinedSeed)]
    var rem = combinedSeed >> 32
    while rem != 0 {
      entropy.append(UInt32(truncatingIfNeeded: rem))
      rem >>= 32
    }

    var hashConst = initA
    func hashmix(_ value: UInt32) -> UInt32 {
      var v = value ^ hashConst
      hashConst = hashConst &* multA
      v = v &* hashConst
      v ^= v >> 16
      return v
    }
    func mix(_ x: UInt32, _ y: UInt32) -> UInt32 {
      let r = (mixMultL &* x) &- (mixMultR &* y)
      return r ^ (r >> 16)
    }

    var pool = (0..<4).map { i in i < entropy.count ? hashmix(entropy[i]) : hashmix(0) }
    for iSrc in 0..<4 {
      for iDst in 0..<4 where iSrc != iDst {
        pool[iDst] = mix(pool[iDst], hashmix(pool[iSrc]))
      }
    }
    if entropy.count > 4 {
      for iSrc in 4..<entropy.count {
        for iDst in 0..<4 {
          pool[iDst] = mix(pool[iDst], hashmix(entropy[iSrc]))
        }
      }
    }

    var hc = initB
    var u32s: [UInt32] = []
    u32s.reserveCapacity(8)
    for i in 0..<8 {
      var d = pool[i % 4] ^ hc
      hc = hc &* multB
      d = d &* hc
      d ^= d >> 16
      u32s.append(d)
    }
    let st = (0..<4).map { i in UInt64(u32s[2 * i]) | (UInt64(u32s[2 * i + 1]) << 32) }

    // 2. pcg_setseq_128_srandom_r(initstate, initseq)
    let initstate = U128(hi: st[0], lo: st[1])
    let initseq = U128(hi: st[2], lo: st[3])
    let mult = U128(hi: 2_549_297_995_355_413_924, lo: 4_865_540_595_714_422_341)
    let inc = U128(hi: (initseq.hi << 1) | (initseq.lo >> 63), lo: (initseq.lo << 1) | 1)
    var state = U128(hi: 0, lo: 0)
    state = state * mult + inc
    state = state + initstate
    state = state * mult + inc

    func nextU64() -> UInt64 {
      state = state * mult + inc
      let xorshifted = state.hi ^ state.lo
      let rot = Int(state.hi >> 58)
      return (xorshifted >> rot) | (xorshifted << ((64 - rot) & 63))
    }

    // 3. Lemire bounded_uint64 in 0..<halfBound, then * 2 + 1
    var results: [Int64] = []
    results.reserveCapacity(maxNgramSize)
    let rngExcl = halfBound
    let threshold = (0 &- rngExcl) % rngExcl
    for _ in 0..<maxNgramSize {
      var m = nextU64().multipliedFullWidth(by: rngExcl)
      if m.low < rngExcl {
        while m.low < threshold {
          m = nextU64().multipliedFullWidth(by: rngExcl)
        }
      }
      let drawn = Int64(bitPattern: m.high)
      results.append(drawn &* 2 &+ 1)
    }
    return results
  }
}
