// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import Testing

@testable import OrvletEngine

/// Verifies the coalesced page-aligned parallel safetensors loader (row 1116 W6) on checkpoints
/// whose JSON header leaves `data_start % 4 != 0`.
@Suite(.serialized) struct MLXCoalescedSafetensorsLoadTests {
  init() { MetalLibraryAnchor.register }

  private struct TensorSpec {
    let name: String
    let dtype: String
    let itemSize: Int
    let shape: [Int]
    let byteCount: Int
  }

  /// Deterministic SplitMix64 byte filler so every byte position in the payload is distinct
  /// (catches any off-by-one shift, stale span offset, or swapped chunk boundary).
  private static func fillDeterministicBytes(_ buffer: UnsafeMutableRawBufferPointer, seed: UInt64) {
    var state = seed
    var offset = 0
    let count = buffer.count
    while offset + 8 <= count {
      state &+= 0x9e37_79b9_7f4a_7c15
      var z = state
      z = (z ^ (z >> 30)) &* 0xbf58_476d_1ce4_e5b9
      z = (z ^ (z >> 27)) &* 0x94d0_49bb_1331_11eb
      let word = (z ^ (z >> 31)).littleEndian
      withUnsafeBytes(of: word) { src in
        buffer.baseAddress!.advanced(by: offset).copyMemory(from: src.baseAddress!, byteCount: 8)
      }
      offset += 8
    }
    if offset < count {
      state &+= 0x9e37_79b9_7f4a_7c15
      var z = state
      z = (z ^ (z >> 30)) &* 0xbf58_476d_1ce4_e5b9
      z = (z ^ (z >> 27)) &* 0x94d0_49bb_1331_11eb
      let word = (z ^ (z >> 31)).littleEndian
      withUnsafeBytes(of: word) { src in
        buffer.baseAddress!.advanced(by: offset).copyMemory(
          from: src.baseAddress!, byteCount: count - offset)
      }
    }
  }

  private static func capturingStderr<T>(_ body: () throws -> T) throws -> (T, String) {
    let capture = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-coalesced-stderr-\(UUID().uuidString).log")
    FileManager.default.createFile(atPath: capture.path, contents: nil)
    defer { try? FileManager.default.removeItem(at: capture) }
    let fd = open(capture.path, O_WRONLY)
    guard fd >= 0 else { throw CocoaError(.fileWriteUnknown) }
    defer { close(fd) }
    fflush(stderr)
    let saved = dup(STDERR_FILENO)
    dup2(fd, STDERR_FILENO)
    let result: Result<T, any Error> = Result { try body() }
    fflush(stderr)
    dup2(saved, STDERR_FILENO)
    close(saved)
    return (try result.get(), try String(contentsOf: capture, encoding: .utf8))
  }

  /// Builds a temporary safetensors file with exact `data_start % 4 == targetRemainder` containing:
  /// - 220+ small tensors across F32/U32/F16/BF16/I16/U8 (with out-of-alphabetical file layout to
  ///   exercise `pending_copies` offset sorting),
  /// - interleaved aligned (mapped) and misaligned (copied) tensors with both <= 256 KiB gaps
  ///   (coalesced) and a > 256 KiB mapped tensor gap (split across spans),
  /// - an empty 0-element tensor,
  /// - a > 20 MiB misaligned tensor spanning multiple 16 MiB page-aligned read chunks.
  private static func writeMisalignedMixedFixture(
    in directory: URL,
    targetRemainder: Int
  ) throws -> URL {
    precondition((1...3).contains(targetRemainder))
    var specs: [TensorSpec] = []

    // Place a lexicographically-late tensor first in the file so JSON key iteration sees
    // non-monotonic file offsets before sorting `pending_copies`.
    specs.append(
      TensorSpec(
        name: "z_early_projection.weight", dtype: "U32", itemSize: 4, shape: [64, 33],
        byteCount: 64 * 33 * 4))

    // 240 small tensors with interleaved dtypes/alignments:
    // - Most tensors are 4-byte (U32/F32) at offsets keeping (data_start + offset) % 4 == targetRemainder != 0,
    //   guaranteeing 150+ misaligned small tensors for both remainder 1 and remainder 2.
    // - Interleaved U8 (itemSize 1, >= 16 bytes so Foundation Data(bytesNoCopy:) never inlines) and
    //   2-byte (F16/BF16) / offset-aligned F32 tensors stay zero-copy mapped.
    for i in 0..<240 {
      let name = String(format: "layers.%03d.weight", i)
      switch i % 6 {
      case 0:
        let count = 257 + (i * 13) % 512
        specs.append(
          TensorSpec(name: name, dtype: "U32", itemSize: 4, shape: [count], byteCount: count * 4))
      case 1:
        let rows = 16
        let cols = 32 + (i % 8)
        specs.append(
          TensorSpec(
            name: name, dtype: "F32", itemSize: 4, shape: [rows, cols],
            byteCount: rows * cols * 4))
      case 2:
        // U8 tensor of multiple-of-4 size >= 64 bytes: always mapped zero-copy (creates small mapped
        // gaps <= 256 KiB between misaligned tensors without canceling targetRemainder mod 4).
        let count = 64 + ((i % 4) * 4)
        specs.append(
          TensorSpec(name: name, dtype: "U8", itemSize: 1, shape: [count], byteCount: count))
      case 3:
        let count = 128 + i * 2  // multiple of 4 bytes
        specs.append(
          TensorSpec(name: name, dtype: "F16", itemSize: 2, shape: [count], byteCount: count * 2))
      case 4:
        let count = 96 + (i % 16) * 2  // multiple of 4 bytes
        specs.append(
          TensorSpec(name: name, dtype: "BF16", itemSize: 2, shape: [count], byteCount: count * 2))
      default:
        let count = 65 + i
        specs.append(
          TensorSpec(name: name, dtype: "U32", itemSize: 4, shape: [count], byteCount: count * 4))
      }

      // At i == 120, insert a 384 KiB (> 256 KiB coalesce gap) U8 mapped tensor so adjacent
      // misaligned spans must split across the large mapped region.
      if i == 120 {
        let gapBytes = 384 * 1024
        specs.append(
          TensorSpec(
            name: "mapped_large_gap.bytes", dtype: "U8", itemSize: 1, shape: [gapBytes],
            byteCount: gapBytes))
      }
    }

    // Empty 0-element tensor right in the middle of the payload.
    specs.append(
      TensorSpec(name: "empty.zero_bias", dtype: "F32", itemSize: 4, shape: [0, 64], byteCount: 0))

    // Force the > 20 MiB U32 tensor to be misaligned relative to `data_start` (using >= 16B U8 pad).
    let runningBeforeLarge = specs.reduce(0) { $0 + $1.byteCount }
    if (targetRemainder + runningBeforeLarge) % 4 == 0 {
      specs.append(
        TensorSpec(name: "align_shift.u8", dtype: "U8", itemSize: 1, shape: [17], byteCount: 17))
    }

    // > 20 MiB misaligned U32 tensor (~21.5 MiB = 5,636,109 * 4 = 22,544,436 bytes).
    let largeElements = 5_636_109
    specs.append(
      TensorSpec(
        name: "large_embedding.weight", dtype: "U32", itemSize: 4, shape: [largeElements],
        byteCount: largeElements * 4))

    // Explicitly aligned F32 tensor after the > 20 MiB tensor (using >= 16B U8 pad so mapped U8
    // also exceeds Foundation's 14-byte InlineData threshold).
    let runningBeforeAlignedF32 = specs.reduce(0) { $0 + $1.byteCount }
    let mod4 = (targetRemainder + runningBeforeAlignedF32) % 4
    if mod4 != 0 {
      let pad = 16 + (4 - mod4)
      specs.append(
        TensorSpec(
          name: "align_restore.u8", dtype: "U8", itemSize: 1, shape: [pad], byteCount: pad))
    }
    specs.append(
      TensorSpec(
        name: "aligned_final_norm.weight", dtype: "F32", itemSize: 4, shape: [1024],
        byteCount: 1024 * 4))

    // Lexicographically-early key placed at the very end of the file (misaligned U32 after 17B pad).
    specs.append(
      TensorSpec(name: "tail_shift.u8", dtype: "U8", itemSize: 1, shape: [17], byteCount: 17))
    specs.append(
      TensorSpec(
        name: "a_late_head.weight", dtype: "U32", itemSize: 4, shape: [513], byteCount: 513 * 4))

    var header: [String: Any] = [
      "__metadata__": ["format": "mlx", "remainder": "\(targetRemainder)"]
    ]
    var cursor = 0
    for spec in specs {
      header[spec.name] = [
        "dtype": spec.dtype,
        "shape": spec.shape,
        "data_offsets": [cursor, cursor + spec.byteCount],
      ]
      cursor += spec.byteCount
    }

    var headerData = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
    while (8 + headerData.count) % 4 != targetRemainder {
      headerData.append(0x20)
    }
    let dataStart = 8 + headerData.count
    #expect(dataStart % 4 == targetRemainder)

    var payload = Data(count: cursor)
    payload.withUnsafeMutableBytes { raw in
      fillDeterministicBytes(raw, seed: UInt64(0x517c_c1b7_2722_0a95) ^ UInt64(targetRemainder))
    }

    let url = directory.appendingPathComponent("misaligned-r\(targetRemainder).safetensors")
    FileManager.default.createFile(atPath: url.path, contents: nil)
    let handle = try FileHandle(forWritingTo: url)
    defer { try? handle.close() }
    var headerLengthLE = UInt64(headerData.count).littleEndian
    try handle.write(contentsOf: withUnsafeBytes(of: &headerLengthLE) { Data($0) })
    try handle.write(contentsOf: headerData)
    try handle.write(contentsOf: payload)
    return url
  }

  /// Independently parses the raw `.safetensors` file on disk and asserts byte-for-byte equality
  /// of every loaded tensor against the raw file slice, plus alignment-aware mapping invariants.
  private static func assertExactByteParityAgainstRawFile(
    url: URL,
    expectedRemainder: Int
  ) throws {
    #expect(
      Device.defaultDevice().deviceType == .gpu,
      "This test exercises the Metal alignment-aware coalesced safetensors loader.")

    let rawFile = try Data(contentsOf: url)
    #expect(rawFile.count >= 8)
    let headerLength = Int(
      rawFile.prefix(8).withUnsafeBytes { $0.loadUnaligned(as: UInt64.self) }.littleEndian)
    let dataStart = 8 + headerLength
    #expect(dataStart % 4 == expectedRemainder)

    let headerJSON = try #require(
      try JSONSerialization.jsonObject(with: rawFile.subdata(in: 8..<dataStart)) as? [String: Any])

    let itemSizes: [String: Int] = [
      "F64": 8, "I64": 8, "U64": 8,
      "F32": 4, "I32": 4, "U32": 4,
      "F16": 2, "BF16": 2, "I16": 2, "U16": 2,
      "U8": 1, "I8": 1, "BOOL": 1,
    ]

    // Load via MLX `loadArrays(url:stream:)` on `.gpu` (invoking `load_mapped_safetensors` and the
    // coalesced page-aligned parallel copy loop) as well as default `loadArrays(url:)` parity.
    let (gpuArrays, stderrOutput) = try capturingStderr {
      try MLX.loadArrays(url: url, stream: .gpu)
    }
    let defaultArrays = try MLX.loadArrays(url: url)

    var expectedMappedBytes = 0
    var expectedMappedTensors = 0
    var expectedCopiedBytes = 0
    var expectedCopiedTensors = 0
    var tensorCount = 0

    for (name, rawEntry) in headerJSON where name != "__metadata__" {
      tensorCount += 1
      let entry = try #require(rawEntry as? [String: Any])
      let dtype = try #require(entry["dtype"] as? String)
      let shape = try #require(entry["shape"] as? [Int])
      let offsets = try #require(entry["data_offsets"] as? [Int])
      #expect(offsets.count == 2)
      let itemSize = try #require(itemSizes[dtype])

      let sliceStart = dataStart + offsets[0]
      let sliceEnd = dataStart + offsets[1]
      let expectedBytes = rawFile.subdata(in: sliceStart..<sliceEnd)

      let gpuArray = try #require(gpuArrays[name], "Missing GPU-loaded tensor \(name)")
      #expect(gpuArray.shape == shape, "Shape mismatch for \(name)")
      let actualGPUBytes = gpuArray.asData(access: .copy).data
      #expect(
        actualGPUBytes == expectedBytes,
        "GPU coalesced load byte mismatch for \(name) (bytes: \(expectedBytes.count))")

      let defaultArray = try #require(defaultArrays[name], "Missing default-loaded tensor \(name)")
      #expect(defaultArray.asData(access: .copy).data == expectedBytes, "CPU load mismatch \(name)")

      let elementCount = shape.reduce(1, *)
      if elementCount == 0 {
        expectedCopiedTensors += 1
        #expect(!NativeSafetensorsSlice.isMemoryMapped(gpuArray))
      } else if sliceStart % itemSize == 0 {
        expectedMappedBytes += expectedBytes.count
        expectedMappedTensors += 1
        #expect(
          NativeSafetensorsSlice.isMemoryMapped(gpuArray),
          "Expected aligned tensor \(name) at offset \(sliceStart) (itemSize \(itemSize)) to map")
      } else {
        expectedCopiedBytes += expectedBytes.count
        expectedCopiedTensors += 1
        #expect(
          !NativeSafetensorsSlice.isMemoryMapped(gpuArray),
          "Expected misaligned tensor \(name) at offset \(sliceStart) (itemSize \(itemSize)) to copy"
        )
      }
    }

    #expect(tensorCount >= 225)
    #expect(gpuArrays.count == tensorCount)
    #expect(expectedMappedTensors > 0 && expectedCopiedTensors > 100)
    #expect(expectedCopiedBytes > (20 << 20))

    let expectedSummary =
      "mapped \(expectedMappedBytes) bytes in \(expectedMappedTensors) tensors, "
      + "copied \(expectedCopiedBytes) bytes in \(expectedCopiedTensors) tensors"
    let matchingLines = stderrOutput.split(separator: "\n").filter {
      $0.contains("orvlet-engine: safetensors alignment-aware load:")
        && $0.contains(url.lastPathComponent)
    }
    #expect(matchingLines.count == 1)
    #expect(
      matchingLines.first?.contains(expectedSummary) == true,
      "Expected summary '\(expectedSummary)' in '\(matchingLines.first ?? "")'")

    let directoryEntries = try FileManager.default.contentsOfDirectory(
      atPath: url.deletingLastPathComponent().path)
    #expect(!directoryEntries.contains { $0.hasPrefix(".orvlet-mlx-weight-map-") })
  }

  @Test func coalescedLoadMatchesRawFileSlicesForDataStartMod4Equal1() throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-coalesced-r1-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }

    let url = try Self.writeMisalignedMixedFixture(in: directory, targetRemainder: 1)
    try Self.assertExactByteParityAgainstRawFile(url: url, expectedRemainder: 1)
  }

  @Test func coalescedLoadMatchesRawFileSlicesForDataStartMod4Equal2() throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-coalesced-r2-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }

    let url = try Self.writeMisalignedMixedFixture(in: directory, targetRemainder: 2)
    try Self.assertExactByteParityAgainstRawFile(url: url, expectedRemainder: 2)
  }

  /// Exercises a > 34 MiB single misaligned tensor ending right at an unaligned EOF tail:
  /// - Chunk 0: unaligned start -> page-aligned scratch buffer + memcpy
  /// - Chunk 1: exact 16 MiB page-aligned interior slice -> direct zero-buffer `pread`
  /// - Chunk 2: page-aligned start + unaligned EOF tail -> direct `pread` clamped to `file_size`
  @Test func singleMultiChunkMisalignedTensorWithUnalignedEOFTailMatchesByteForByte() throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-coalesced-eof-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }

    let elementCount = (34 << 20) / 4 + 317  // > 34 MiB and non-page-multiple EOF tail
    let byteCount = elementCount * 4
    let header: [String: Any] = [
      "big": ["dtype": "U32", "shape": [elementCount], "data_offsets": [0, byteCount]]
    ]
    var headerData = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
    while (8 + headerData.count) % 4 != 1 {
      headerData.append(0x20)
    }
    let dataStart = 8 + headerData.count
    #expect(dataStart % 4 == 1)

    var payload = Data(count: byteCount)
    payload.withUnsafeMutableBytes { raw in
      Self.fillDeterministicBytes(raw, seed: 0xdead_beef_cafe_f00d)
    }

    let url = directory.appendingPathComponent("eof-tail.safetensors")
    var headerLengthLE = UInt64(headerData.count).littleEndian
    var fileBytes = withUnsafeBytes(of: &headerLengthLE) { Data($0) }
    fileBytes.append(headerData)
    fileBytes.append(payload)
    try fileBytes.write(to: url, options: .atomic)

    let pageSize = Int(sysconf(_SC_PAGESIZE))
    #expect(fileBytes.count % pageSize != 0)

    let loaded = try MLX.loadArrays(url: url, stream: .gpu)
    let big = try #require(loaded["big"])
    #expect(!NativeSafetensorsSlice.isMemoryMapped(big))
    #expect(big.shape == [elementCount])
    #expect(big.asData(access: .copy).data == fileBytes.subdata(in: dataStart..<fileBytes.count))
  }
}
