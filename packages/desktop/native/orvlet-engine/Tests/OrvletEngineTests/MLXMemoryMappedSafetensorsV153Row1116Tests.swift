// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing

@testable import OrvletEngine

private func row1116SafetensorsBytes(
  header: [String: Any], payload: Data
) throws -> Data {
  let headerData = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
  var paddedHeader = headerData
  while paddedHeader.count % 8 != 0 { paddedHeader.append(0x20) }
  var headerLength = UInt64(paddedHeader.count).littleEndian
  var fileData = withUnsafeBytes(of: &headerLength) { Data($0) }
  fileData.append(paddedHeader)
  fileData.append(payload)
  return fileData
}

private func row1116SafetensorsFixture(
  header: [String: Any], payload: Data
) throws -> (url: URL, fileBytes: Data) {
  let fileBytes = try row1116SafetensorsBytes(header: header, payload: payload)
  let url = FileManager.default.temporaryDirectory
    .appendingPathComponent("orvlet-row1116-\(UUID().uuidString).safetensors")
  try fileBytes.write(to: url, options: .atomic)
  return (url, fileBytes)
}

private func row1116FloatPayload(_ values: [Float]) -> Data {
  var data = Data()
  for value in values {
    var bits = value.bitPattern.littleEndian
    data.append(withUnsafeBytes(of: &bits) { Data($0) })
  }
  return data
}

private func row1116MappedPath(for pointer: UnsafeRawPointer) -> String? {
  var pathBytes = [CChar](repeating: 0, count: 4096)
  let result = pathBytes.withUnsafeMutableBufferPointer { output in
    proc_regionfilename(
      getpid(), UInt64(UInt(bitPattern: pointer)), output.baseAddress, UInt32(output.count))
  }
  guard result > 0 else { return nil }
  return String(
    decoding: pathBytes.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self)
}

@Suite(.serialized) struct MLXMemoryMappedSafetensorsV153Row1116Tests {
  @Test func copyOnWriteMappingIsWritableAndSurvivesSourceTruncation() throws {
    MetalLibraryAnchor.register
    #expect(
      Device.defaultDevice().deviceType == .gpu,
      "This test exercises the Metal mapped-load path.")
    let payload = row1116FloatPayload([1.25, -2.5, 0.5, 3])
    let fixture = try row1116SafetensorsFixture(
      header: [
        "__metadata__": ["fixture": "row-1116"],
        "weight": ["dtype": "F32", "shape": [2, 2], "data_offsets": [0, payload.count]],
      ],
      payload: payload)
    defer { try? FileManager.default.removeItem(at: fixture.url) }

    let (arrays, metadata) = try MLX.loadArraysAndMetadata(url: fixture.url, stream: .gpu)
    let weight = try #require(arrays["weight"])
    #expect(metadata == ["fixture": "row-1116"])
    #expect(weight.shape == [2, 2])
    #expect(weight.asArray(Float.self) == [1.25, -2.5, 0.5, 3])

    let mappedPath = weight.asData(access: .noCopy).data.withUnsafeBytes { bytes in
      bytes.baseAddress.flatMap(row1116MappedPath(for:))
    }
    #expect(mappedPath?.contains(".orvlet-mlx-weight-map-") == true)

    let backingPointer = try #require(
      weight.asData(access: .noCopy).data.withUnsafeBytes { $0.baseAddress })
    UnsafeMutableRawPointer(mutating: backingPointer)
      .storeBytes(of: Float(9).bitPattern.littleEndian, as: UInt32.self)
    #expect(weight.asArray(Float.self) == [9, -2.5, 0.5, 3])
    #expect(try Data(contentsOf: fixture.url) == fixture.fileBytes)

    let source = try FileHandle(forWritingTo: fixture.url)
    try source.truncate(atOffset: 0)
    try source.close()
    #expect(weight.asArray(Float.self) == [9, -2.5, 0.5, 3])
  }

  @Test func unalignedTensorIsCopiedAloneWhileAlignedTensorStaysMapped() throws {
    MetalLibraryAnchor.register
    #expect(
      Device.defaultDevice().deviceType == .gpu,
      "This test exercises the alignment-aware mmap path.")
    // "a" (U8 at offset 0) is element-aligned; "weight" (F32 at offset 17) is not.
    var payload = Data(repeating: 0x2a, count: 16)
    payload.append(0)
    payload.append(row1116FloatPayload([1.25, -2.5, 0.5, 3]))
    let fixture = try row1116SafetensorsFixture(
      header: [
        "a": ["dtype": "U8", "shape": [16], "data_offsets": [0, 16]],
        "weight": ["dtype": "F32", "shape": [2, 2], "data_offsets": [17, 33]],
      ],
      payload: payload)
    defer { try? FileManager.default.removeItem(at: fixture.url) }

    let (arrays, metadata) = try MLX.loadArraysAndMetadata(url: fixture.url, stream: .gpu)
    let first = try #require(arrays["a"])
    let weight = try #require(arrays["weight"])
    #expect(metadata.isEmpty)
    #expect(first.asArray(UInt8.self) == [UInt8](repeating: 0x2a, count: 16))
    #expect(weight.asArray(Float.self) == [1.25, -2.5, 0.5, 3])
    #expect(try Data(contentsOf: fixture.url) == fixture.fileBytes)

    // The load report: 16 mapped bytes, 16 copied bytes, mixed storage. The aligned tensor's
    // backing is the weight mapping; the copied tensor's is not.
    #expect(NativeSafetensorsSlice.isMemoryMapped(first))
    #expect(!NativeSafetensorsSlice.isMemoryMapped(weight))
    let selection = try NativeSafetensorsSlice.load(
      url: fixture.url, names: ["a", "weight"], prefixes: [], device: .gpu)
    #expect(selection.storage == .mixed)
    #expect(selection.loadReport.mappedBytes == 16)
    #expect(selection.loadReport.mappedTensors == 1)
    #expect(selection.loadReport.copiedBytes == 16)
    #expect(selection.loadReport.copiedTensors == 1)

    // Values through the copied tensor match the buffered (CPU) loader exactly.
    let (buffered, _) = try MLX.loadArraysAndMetadata(url: fixture.url, stream: .cpu)
    #expect(try #require(buffered["weight"]).asArray(Float.self) == weight.asArray(Float.self))

    let entries = try FileManager.default.contentsOfDirectory(
      atPath: fixture.url.deletingLastPathComponent().path)
    #expect(!entries.contains { $0.hasPrefix(".orvlet-mlx-weight-map-") })
  }

  /// Parallel copy (row 1116): misaligned tensors larger than one 16 MiB read chunk, plus a small
  /// one between them, are read concurrently from the clone. Every byte must equal the buffered
  /// loader's, so no chunk is lost, duplicated or shifted at a chunk or tensor boundary.
  @Test func largeMisalignedTensorsAreCopiedByteForByteAcrossReadChunks() throws {
    MetalLibraryAnchor.register
    #expect(Device.defaultDevice().deviceType == .gpu, "This test exercises the alignment-aware mmap path.")
    let firstCount = (40 << 20) / 4 + 3, secondCount = 5, thirdCount = (17 << 20) / 4 + 1
    var payload = Data([0x01])  // shifts every U32 tensor off its element alignment
    var generator: UInt32 = 0x9e37_79b9
    func words(_ count: Int) -> Data {
      var data = Data(count: count * 4)
      data.withUnsafeMutableBytes { raw in
        let output = raw.bindMemory(to: UInt32.self)
        for index in 0..<count {
          generator = generator &* 1_664_525 &+ 1_013_904_223
          output[index] = generator.littleEndian
        }
      }
      return data
    }
    let first = 1, second = first + firstCount * 4, third = second + secondCount * 4
    payload.append(words(firstCount))
    payload.append(words(secondCount))
    payload.append(words(thirdCount))
    let fixture = try row1116SafetensorsFixture(
      header: [
        "pad": ["dtype": "U8", "shape": [1], "data_offsets": [0, 1]],
        "first": ["dtype": "U32", "shape": [firstCount], "data_offsets": [first, second]],
        "second": ["dtype": "U32", "shape": [secondCount], "data_offsets": [second, third]],
        "third": ["dtype": "U32", "shape": [thirdCount], "data_offsets": [third, third + thirdCount * 4]],
      ],
      payload: payload)
    defer { try? FileManager.default.removeItem(at: fixture.url) }

    let (mapped, _) = try MLX.loadArraysAndMetadata(url: fixture.url, stream: .gpu)
    let (buffered, _) = try MLX.loadArraysAndMetadata(url: fixture.url, stream: .cpu)
    for name in ["first", "second", "third"] {
      let copied = try #require(mapped[name])
      #expect(!NativeSafetensorsSlice.isMemoryMapped(copied))
      #expect(copied.asArray(UInt32.self) == (try #require(buffered[name])).asArray(UInt32.self), "\(name) differs")
    }
    let entries = try FileManager.default.contentsOfDirectory(atPath: fixture.url.deletingLastPathComponent().path)
    #expect(!entries.contains { $0.hasPrefix(".orvlet-mlx-weight-map-") })
  }

  /// Real-checkpoint probe: set ORVLET_ROW1116_MISALIGNED_SOURCE to a safetensors file with
  /// known misaligned tensors (loaded in place, never copied). Asserts mapped bytes are
  /// nonzero and copied bytes equal exactly the misaligned tensors' bytes, computed here
  /// from the header independently of the loader.
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ROW1116_MISALIGNED_SOURCE"] != nil))
  func realMisalignedCheckpointMapsAlignedAndCopiesOnlyMisaligned() throws {
    MetalLibraryAnchor.register
    let url = URL(fileURLWithPath: ProcessInfo.processInfo.environment["ORVLET_ROW1116_MISALIGNED_SOURCE"]!)
    // Independent census from the raw header.
    let handle = try FileHandle(forReadingFrom: url)
    let prefix = try #require(try handle.read(upToCount: 8))
    let length = Int(prefix.withUnsafeBytes { $0.loadUnaligned(as: UInt64.self) }.littleEndian)
    let headerData = try #require(try handle.read(upToCount: length))
    try handle.close()
    let json = try #require(try JSONSerialization.jsonObject(with: headerData) as? [String: Any])
    let itemSizes = ["F64": 8, "I64": 8, "U64": 8, "F32": 4, "I32": 4, "U32": 4, "F16": 2, "BF16": 2, "I16": 2, "U16": 2, "U8": 1, "I8": 1, "BOOL": 1]
    var expectedMapped = 0
    var expectedCopied = 0
    var alignedName: String?
    for (name, value) in json where name != "__metadata__" {
      let entry = try #require(value as? [String: Any])
      let offsets = try #require(entry["data_offsets"] as? [Int])
      let itemSize = try #require(itemSizes[entry["dtype"] as? String ?? ""])
      if (8 + length + offsets[0]) % itemSize == 0 {
        expectedMapped += offsets[1] - offsets[0]
        if alignedName == nil { alignedName = name }
      } else {
        expectedCopied += offsets[1] - offsets[0]
      }
    }
    #expect(expectedMapped > 0 && expectedCopied > 0, "The probe checkpoint must have both kinds of tensor.")

    let selection = try NativeSafetensorsSlice.load(
      url: url, names: [try #require(alignedName)], prefixes: [], device: .gpu)
    #expect(selection.storage == .mixed)
    #expect(selection.loadReport.mappedBytes == expectedMapped)
    #expect(selection.loadReport.copiedBytes == expectedCopied)
    // The selected aligned tensor's value matches the buffered loader on the same bytes.
    let buffered = try NativeSafetensorsSlice.load(
      url: url, names: [try #require(alignedName)], prefixes: [], device: .cpu)
    let name = try #require(alignedName)
    let mappedSum = Device.withDefaultDevice(.gpu) { selection.arrays[name]!.asType(.float32).sum().item(Float.self) }
    let bufferedSum = Device.withDefaultDevice(.cpu) { buffered.arrays[name]!.asType(.float32).sum().item(Float.self) }
    #expect(abs(mappedSum - bufferedSum) <= max(1, abs(bufferedSum)) * 1e-4)
  }

  @Test func readOnlyParentFallsBackWhenSnapshotCloneCannotBeCreated() throws {
    MetalLibraryAnchor.register
    #expect(
      Device.defaultDevice().deviceType == .gpu,
      "This test exercises the Metal mapped-load fallback.")
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row1116-readonly-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let url = directory.appendingPathComponent("weights.safetensors")
    try row1116SafetensorsBytes(
      header: [
        "weight": ["dtype": "F32", "shape": [2, 2], "data_offsets": [0, 16]]
      ],
      payload: row1116FloatPayload([1.25, -2.5, 0.5, 3])
    ).write(to: url, options: .atomic)
    try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: directory.path)
    defer {
      try? FileManager.default.setAttributes(
        [.posixPermissions: 0o700], ofItemAtPath: directory.path)
      try? FileManager.default.removeItem(at: directory)
    }

    let (arrays, metadata) = try MLX.loadArraysAndMetadata(url: url, stream: .gpu)
    let weight = try #require(arrays["weight"])
    #expect(metadata.isEmpty)
    #expect(weight.asArray(Float.self) == [1.25, -2.5, 0.5, 3])
    let entries = try FileManager.default.contentsOfDirectory(atPath: directory.path)
    #expect(entries == ["weights.safetensors"])
  }

  @Test func truncatedTensorPayloadRemainsAHardFailure() throws {
    MetalLibraryAnchor.register
    #expect(
      Device.defaultDevice().deviceType == .gpu,
      "This test exercises mmap header validation.")
    let fixture = try row1116SafetensorsFixture(
      header: [
        "weight": ["dtype": "F32", "shape": [2, 2], "data_offsets": [0, 16]]
      ],
      payload: row1116FloatPayload([1.25, -2.5, 0.5]))
    defer { try? FileManager.default.removeItem(at: fixture.url) }

    #expect(throws: (any Error).self) {
      _ = try MLX.loadArraysAndMetadata(url: fixture.url, stream: .gpu)
    }
  }

  @Test func tensorShapeByteCountMismatchRemainsAHardFailure() throws {
    MetalLibraryAnchor.register
    #expect(
      Device.defaultDevice().deviceType == .gpu,
      "This test exercises mmap tensor validation.")
    let fixture = try row1116SafetensorsFixture(
      header: [
        "weight": ["dtype": "F32", "shape": [2, 2], "data_offsets": [0, 12]]
      ],
      payload: row1116FloatPayload([1.25, -2.5, 0.5, 3]))
    defer { try? FileManager.default.removeItem(at: fixture.url) }

    #expect(throws: (any Error).self) {
      _ = try MLX.loadArraysAndMetadata(url: fixture.url, stream: .gpu)
    }
  }

  @Test func emptyFileRemainsAHardFailure() throws {
    MetalLibraryAnchor.register
    #expect(
      Device.defaultDevice().deviceType == .gpu,
      "This test exercises mmap file validation.")
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row1116-empty-\(UUID().uuidString).safetensors")
    try Data().write(to: url)
    defer { try? FileManager.default.removeItem(at: url) }

    #expect(throws: (any Error).self) {
      _ = try MLX.loadArraysAndMetadata(url: url, stream: .gpu)
    }
  }

  /// Real-checkpoint generation leg: set ORVLET_ROW1116_CHECKPOINT_DIR to a snapshot
  /// directory. Greedy token-for-token generation from the alignment-aware mapped load
  /// (stock GPU-stream weight step) must equal generation from the buffered loader
  /// (the same weight step with arrays read on the CPU stream, through the factory's
  /// task-scoped weight-loading hook).
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ROW1116_CHECKPOINT_DIR"] != nil))
  func realCheckpointGreedyGenerationMatchesBufferedLoaderTokenForToken() async throws {
    MetalLibraryAnchor.register
    let directory = URL(
      fileURLWithPath: ProcessInfo.processInfo.environment["ORVLET_ROW1116_CHECKPOINT_DIR"]!)
    let bufferedLoading = OrvletWeightLoading { model, weightURLs, perLayerQuantization in
      var weights: [String: MLXArray] = [:]
      var metadata: [String: String] = [:]
      for url in weightURLs {
        let (arrays, fileMetadata) = try MLX.loadArraysAndMetadata(url: url, stream: .cpu)
        weights.merge(arrays) { _, new in new }
        metadata.merge(fileMetadata) { _, new in new }
      }
      weights = model.sanitize(weights: weights, metadata: metadata)
      // Mirror the stock loadWeights quantization step: an already-quantized checkpoint
      // must convert its modules before packed weights are applied.
      if let perLayerQuantization {
        quantize(model: model) { path, _ in
          weights["\(path).scales"] != nil
            ? perLayerQuantization.quantization(layer: path)?.asTuple : nil
        }
      }
      try model.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
      weights = [:]
      try model.prepare()
      eval(model)
    }
    func greedyTokens(_ container: ModelContainer) async throws -> [Int] {
      try await container.perform { context in
        let parameters = GenerateParameters(maxTokens: 32, temperature: 0)
        let prompt = context.tokenizer.encode(text: "The capital of France is")
        var iterator = try TokenIterator(
          input: LMInput(tokens: MLXArray(prompt.map(Int32.init))), model: context.model,
          cache: try context.model.newCache(parameters: parameters), parameters: parameters)
        var tokens: [Int] = []
        while let token = iterator.next() { tokens.append(token) }
        return tokens
      }
    }
    let mapped = try await LLMModelFactory.shared.loadContainer(
      from: directory, using: NativeMLXTokenizerLoader())
    let mappedTokens = try await greedyTokens(mapped)
    let buffered = try await LLMModelFactory.$orvletWeightLoading.withValue(bufferedLoading) {
      try await LLMModelFactory.shared.loadContainer(
        from: directory, using: NativeMLXTokenizerLoader())
    }
    let bufferedTokens = try await greedyTokens(buffered)
    #expect(!mappedTokens.isEmpty)
    #expect(mappedTokens == bufferedTokens,
      "mapped \(mappedTokens) vs buffered \(bufferedTokens)")
  }

  @Test func cpuStreamPreservesBufferedStorageAndValues() throws {
    MetalLibraryAnchor.register
    let payload = row1116FloatPayload([1.25, -2.5, 0.5, 3])
    let fixture = try row1116SafetensorsFixture(
      header: [
        "__metadata__": ["fixture": "row-1116-cpu-stream"],
        "weight": ["dtype": "F32", "shape": [2, 2], "data_offsets": [0, payload.count]],
      ],
      payload: payload)
    defer { try? FileManager.default.removeItem(at: fixture.url) }

    let (arrays, metadata) = try MLX.loadArraysAndMetadata(url: fixture.url, stream: .cpu)
    let weight = try #require(arrays["weight"])
    #expect(metadata == ["fixture": "row-1116-cpu-stream"])
    #expect(weight.shape == [2, 2])
    #expect(weight.asArray(Float.self) == [1.25, -2.5, 0.5, 3])

    let mappedPath = weight.asData(access: .noCopy).data.withUnsafeBytes { bytes in
      bytes.baseAddress.flatMap(row1116MappedPath(for:))
    }
    #expect(mappedPath?.contains(".orvlet-mlx-weight-map-") != true,
      "CPU streams must keep buffered storage instead of entering the Metal mmap path")
  }
}
