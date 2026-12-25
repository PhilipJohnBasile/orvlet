// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import MLXLMCommon
import Testing

@testable import OrvletEngine

/// The concurrent weight loader opens each safetensors file once (row 1550 load fix,
/// specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md, "One load per file").
///
/// Before the fix every byte-balanced work item opened the file itself. The memory-mapped
/// reader materializes the whole file when it opens it, so a file whose tensors are all
/// misaligned (the 3.9 GB OLMoE-1B-7B 4-bit checkpoint: its data section starts at an odd
/// offset) was cloned, read and copied once per work item: 14 copies, 54.7 GB read and a
/// 54.4 GB MLX peak. This fixture has the same shape at 768 MiB: an odd data start, so every
/// tensor takes the per-tensor copy path, and enough bytes for three work items.
@Suite(.serialized) struct MLXLoadEachFileOnceRow1550Tests {
  static let tensorCount = 24
  static let elementsPerTensor = 8 * 1024 * 1024  // 32 MiB of float32 per tensor

  init() { MetalLibraryAnchor.register }

  /// Writes the fixture into `directory`: `tensorCount` float32 tensors, tensor `i` filled with
  /// `i + 1`, behind a header whose length makes the data section start at an odd offset.
  static func writeMisalignedFixture(in directory: URL) throws -> (url: URL, tensorBytes: Int) {
    let tensorBytes = elementsPerTensor * MemoryLayout<Float>.size
    var header: [String: Any] = ["__metadata__": ["fixture": "row-1550"]]
    for index in 0..<tensorCount {
      header[name(index)] = [
        "dtype": "F32", "shape": [elementsPerTensor],
        "data_offsets": [index * tensorBytes, (index + 1) * tensorBytes],
      ]
    }
    var headerData = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
    if (8 + headerData.count) % 2 == 0 { headerData.append(0x20) }
    let url = directory.appendingPathComponent("model.safetensors")
    FileManager.default.createFile(atPath: url.path, contents: nil)
    let handle = try FileHandle(forWritingTo: url)
    defer { try? handle.close() }
    var headerLength = UInt64(headerData.count).littleEndian
    try handle.write(contentsOf: withUnsafeBytes(of: &headerLength) { Data($0) })
    try handle.write(contentsOf: headerData)
    var chunk = Data(count: tensorBytes)
    for index in 0..<tensorCount {
      chunk.withUnsafeMutableBytes { raw in
        let floats = raw.bindMemory(to: Float.self)
        for element in floats.indices { floats[element] = Float(index + 1) }
      }
      try handle.write(contentsOf: chunk)
    }
    return (url, tensorBytes * tensorCount)
  }

  static func name(_ index: Int) -> String { String(format: "layers.%02d.weight", index) }

  /// Runs `body` with this process's stderr redirected to a file and returns what was written.
  static func capturingStderr<T>(_ body: () throws -> T) throws -> (T, String) {
    let capture = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row1550-stderr-\(UUID().uuidString).log")
    FileManager.default.createFile(atPath: capture.path, contents: nil)
    defer { try? FileManager.default.removeItem(at: capture) }
    let captureDescriptor = open(capture.path, O_WRONLY)
    guard captureDescriptor >= 0 else { throw CocoaError(.fileWriteUnknown) }
    defer { close(captureDescriptor) }
    fflush(stderr)
    let saved = dup(STDERR_FILENO)
    dup2(captureDescriptor, STDERR_FILENO)
    let result: Result<T, any Error> = Result { try body() }
    fflush(stderr)
    dup2(saved, STDERR_FILENO)
    close(saved)
    return (try result.get(), try String(contentsOf: capture, encoding: .utf8))
  }

  static func check(_ weights: [String: MLXArray]) {
    #expect(weights.count == tensorCount)
    for index in 0..<tensorCount {
      guard let array = weights[name(index)] else {
        Issue.record("missing \(name(index))")
        continue
      }
      #expect(array.shape == [elementsPerTensor])
      #expect(array.min().item(Float.self) == Float(index + 1))
      #expect(array.max().item(Float.self) == Float(index + 1))
    }
  }

  @Test func mappedLoadOpensAndCopiesTheFileOnce() throws {
    #expect(orvletSingleLoadPerFileRevision == 1)
    #expect(
      Device.defaultDevice().deviceType == .gpu,
      "This test exercises the Metal mapped-load path.")
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row1550-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let fixture = try Self.writeMisalignedFixture(in: directory)

    Memory.clearCache()
    let activeBefore = Memory.activeMemory
    Memory.peakMemory = 0
    let readsBefore = try #require(EngineProcessIO.current()).diskReadBytes
    let clock = ContinuousClock()
    let started = clock.now
    let (loaded, log) = try Self.capturingStderr { try orvletLoadWeightArrays(urls: [fixture.url]) }
    let seconds = (clock.now - started) / .seconds(1)
    let readBytes = try #require(EngineProcessIO.current()).diskReadBytes - readsBefore
    let peakBytes = Memory.peakMemory - activeBefore

    let loadLines = log.split(separator: "\n").filter {
      $0.contains("safetensors alignment-aware load") && $0.contains(fixture.url.lastPathComponent)
        && $0.contains(directory.lastPathComponent)
    }
    print(
      "[row 1550 load] file \(fixture.tensorBytes) tensor bytes, \(loadLines.count) mapped load(s), "
        + "disk reads \(readBytes) bytes, MLX peak \(peakBytes) bytes, \(seconds) s")
    // One mapped load of the file, in which every tensor was copied because none is aligned.
    #expect(loadLines.count == 1)
    #expect(
      loadLines.first?.contains(
        "mapped 0 bytes in 0 tensors, copied \(fixture.tensorBytes) bytes in \(Self.tensorCount) tensors")
        == true)
    // The copies are the only weight allocations: one copy of the file, not one per work item.
    #expect(peakBytes <= fixture.tensorBytes + fixture.tensorBytes / 4)
    #expect(readBytes <= UInt64(fixture.tensorBytes + fixture.tensorBytes / 4))
    #expect(loaded.metadata == ["fixture": "row-1550"])
    Self.check(loaded.weights)
  }

  /// When the file cannot be cloned (a read-only folder), the buffered reader serves the whole
  /// file lazily. Its arrays are bound to the opening thread's stream, so they are not shared:
  /// each work item reopens the file and evaluates its own tensors, as upstream does. (Sharing
  /// them aborted with "There is no Stream(cpu, N) in current thread".)
  @Test func bufferedFallbackReopensPerWorkItemAndLoadsCorrectly() throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row1550-ro-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer {
      try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: directory.path)
      try? FileManager.default.removeItem(at: directory)
    }
    let fixture = try Self.writeMisalignedFixture(in: directory)
    try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: directory.path)

    Memory.clearCache()
    let activeBefore = Memory.activeMemory
    Memory.peakMemory = 0
    let loaded = try orvletLoadWeightArrays(urls: [fixture.url])
    let peakBytes = Memory.peakMemory - activeBefore
    print("[row 1550 load] buffered fallback: MLX peak \(peakBytes) bytes")
    #expect(peakBytes <= fixture.tensorBytes + fixture.tensorBytes / 4)
    Self.check(loaded.weights)
    let entries = try FileManager.default.contentsOfDirectory(atPath: directory.path)
    #expect(entries == ["model.safetensors"])
  }
}
