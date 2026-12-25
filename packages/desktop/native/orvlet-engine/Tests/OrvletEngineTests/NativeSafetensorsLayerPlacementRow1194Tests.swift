// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation
import MLX
import Testing

@testable import OrvletEngine

/// Row 1194: mapped safetensors slicing and per-block CPU/Metal placement on a real T5
/// checkpoint. Set ORVLET_ROW1194_T5_SOURCE to a complete local flan-t5-small folder.
private let row1194Source = ProcessInfo.processInfo.environment["ORVLET_ROW1194_T5_SOURCE"]

/// Copies the checkpoint with F_NOCACHE writes so the copy starts outside the page cache;
/// residency then reflects only what this process faulted in.
private func row1194ColdCopy(_ source: URL) throws -> URL {
  let directory = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row1194-\(UUID().uuidString)")
  try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
  for name in try FileManager.default.contentsOfDirectory(atPath: source.path) where !name.hasPrefix(".") {
    let input = try FileHandle(forReadingFrom: source.appendingPathComponent(name))
    defer { try? input.close() }
    let path = directory.appendingPathComponent(name).path
    let fd = open(path, O_WRONLY | O_CREAT | O_EXCL, 0o600)
    #expect(fd >= 0)
    defer { close(fd) }
    _ = fcntl(fd, F_NOCACHE, 1)
    while let chunk = try input.read(upToCount: 8 << 20), !chunk.isEmpty {
      let written = chunk.withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
      #expect(written == chunk.count)
    }
    fsync(fd)
  }
  return directory
}

private func row1194MaxDifference(_ a: MLXArray, _ b: MLXArray) -> Float {
  Device.withDefaultDevice(.cpu) { abs(a - b).max().item(Float.self) }
}

private func row1194Pointer(_ array: MLXArray) -> UInt {
  array.asData(access: .noCopy).data.withUnsafeBytes { UInt(bitPattern: $0.baseAddress) }
}

@Suite(.serialized) struct NativeSafetensorsLayerPlacementRow1194Tests {
  @Test func layerDevicesRequestIsValidatedAgainstTheCheckpointGeometry() throws {
    let base: [String: Any] = ["model": "t5-task:/tmp/orvlet-row1194", "text": "Translate this."]
    let request = try NativeT5TaskRequest(object: base.merging(
      ["layer_devices": ["encoder": ["cpu", "gpu"], "decoder": ["gpu", "cpu"]]]) { _, value in value })
    #expect(request.layerDevices == .init(encoder: [.cpu, .gpu], decoder: [.gpu, .cpu]))
    #expect(try NativeT5TaskRequest(object: base.merging(["layer_devices": NSNull()]) { _, value in value }).layerDevices == nil)
    for bad: Any in [["encoder": ["cpu"]], ["encoder": ["npu"], "decoder": ["gpu"]],
      ["encoder": [], "decoder": ["gpu"]], ["encoder": ["cpu"], "decoder": ["gpu"], "head": ["gpu"]], "cpu"] {
      #expect(throws: (any Error).self) {
        _ = try NativeT5TaskRequest(object: base.merging(["layer_devices": bad]) { _, value in value })
      }
    }
    let geometry = try HF2000T5Geometry(json: ["model_type": "t5", "architectures": ["T5ForConditionalGeneration"],
      "is_encoder_decoder": true, "vocab_size": 32128, "d_model": 8, "d_kv": 2, "d_ff": 16, "num_heads": 4,
      "num_layers": 2, "decoder_start_token_id": 0, "eos_token_id": 1, "pad_token_id": 0])
    try request.layerDevices!.validate(geometry)
    #expect(throws: (any Error).self) { try NativeT5LayerDevices(encoder: [.cpu], decoder: [.gpu, .gpu]).validate(geometry) }
    #expect(NativeT5LayerDevices.allGPU(geometry) == .init(encoder: [.gpu, .gpu], decoder: [.gpu, .gpu]))
  }

  @Test(.enabled(if: row1194Source != nil)) func slicingReadsOnlySelectedTensorPages() throws {
    MetalLibraryAnchor.register
    let copy = try row1194ColdCopy(URL(fileURLWithPath: row1194Source!))
    defer { try? FileManager.default.removeItem(at: copy) }
    let file = copy.appendingPathComponent("model.safetensors")
    let header = try NativeSafetensorsSlice.header(file)
    let prefix = "encoder.block.1."
    let expected = Set(header.tensors.map(\.name).filter { $0.hasPrefix(prefix) })
    #expect(!expected.isEmpty && expected.count < header.tensors.count)

    let mapped = try NativeSafetensorsSlice.load(url: file, names: [], prefixes: [prefix], device: .gpu)
    #expect(mapped.storage == .memoryMapped)
    #expect(Set(mapped.arrays.keys) == expected)
    let loaded = try #require(NativeSafetensorsSlice.residency(mapped))
    #expect(loaded.unselectedPages > 0)
    #expect(loaded.unselectedResidentPages == 0, "Loading a slice must not fault in unselected tensor pages")
    for array in mapped.arrays.values { _ = array.asType(.float32).sum().item(Float.self) }
    let read = try #require(NativeSafetensorsSlice.residency(mapped))
    #expect(read.selectedResidentPages == read.selectedPages)
    #expect(read.unselectedResidentPages == 0, "Reading the slice must not fault in other tensors")

    let buffered = try NativeSafetensorsSlice.load(url: file, names: [], prefixes: [prefix], device: .cpu)
    #expect(buffered.storage == .buffered)
    #expect(NativeSafetensorsSlice.residency(buffered) == nil)
    for name in expected {
      #expect(row1194MaxDifference(mapped.arrays[name]!, buffered.arrays[name]!) == 0)
    }
    #expect(throws: (any Error).self) {
      _ = try NativeSafetensorsSlice.load(url: file, names: ["missing.weight"], prefixes: [], device: .gpu)
    }
  }

  @Test(.enabled(if: row1194Source != nil)) func perBlockPlacementMatchesAllMetalOnTheMappedCheckpoint() throws {
    MetalLibraryAnchor.register
    let copy = try row1194ColdCopy(URL(fileURLWithPath: row1194Source!))
    defer { try? FileManager.default.removeItem(at: copy) }
    let checkpoint = try NativeT5Checkpoint.inspect(directory: copy, checkCancellation: {})
    let geometry = checkpoint.geometry
    var mappedAddress: UInt = 0
    var mappedRegion: String?
    var report: [String: Any] = ["encoder_layers": geometry.encoderLayers, "decoder_layers": geometry.decoderLayers]
    try Device.withDefaultDevice(.gpu) {
      let model = try NativeT5Model(admitted: checkpoint, checkCancellation: {})
      #expect(model.weightStorage == .memoryMapped)
      mappedAddress = row1194Pointer(model.core.lmWeight)
      mappedRegion = NativeSafetensorsSlice.regionFilename(UnsafeRawPointer(bitPattern: mappedAddress)!)
      #expect(mappedRegion?.contains(NativeSafetensorsSlice.mappedRegionMarker) == true)

      let input = try model.tokenizer.encode("translate English to German: The house is wonderful.")
      let alternating = NativeT5LayerDevices(
        encoder: (0..<geometry.encoderLayers).map { $0 % 2 == 0 ? .cpu : .gpu },
        decoder: (0..<geometry.decoderLayers).map { $0 % 2 == 0 ? .gpu : .cpu })
      let plans: [(String, NativeT5LayerDevices)] = [
        ("all_gpu", .allGPU(geometry)),
        ("all_cpu", .init(encoder: Array(repeating: .cpu, count: geometry.encoderLayers),
          decoder: Array(repeating: .cpu, count: geometry.decoderLayers))),
        ("alternating", alternating),
      ]
      var reference: (hidden: MLXArray, logits: MLXArray, tokens: [Int32])?
      for (name, plan) in plans {
        model.core.layerDevices = plan
        let started = Date()
        let hidden = try model.core.encoderHidden(input)
        let logits = try model.core.logits([0, 644, 4598], encoderHidden: hidden)
        let response = try model.generate(text: "The house is wonderful.", originalTask: "translation_en_to_de",
          checkCancellation: {})
        let seconds = Date().timeIntervalSince(started)
        guard let reference else {
          reference = (hidden, logits, response.tokenIDs)
          report[name] = ["tokens": response.tokenIDs.map(Int.init), "text": response.text, "seconds": seconds]
          continue
        }
        let hiddenDifference = row1194MaxDifference(hidden, reference.hidden)
        let logitDifference = row1194MaxDifference(logits, reference.logits)
        report[name] = ["tokens": response.tokenIDs.map(Int.init), "text": response.text, "seconds": seconds,
          "max_abs_encoder_hidden_difference": Double(hiddenDifference),
          "max_abs_logit_difference": Double(logitDifference)]
        #expect(response.tokenIDs == reference.tokens, "Greedy tokens must not depend on block placement")
        let hiddenScale = Device.withDefaultDevice(.cpu) { abs(reference.hidden).max().item(Float.self) }
        let logitScale = Device.withDefaultDevice(.cpu) { abs(reference.logits).max().item(Float.self) }
        FileHandle.standardError.write(Data("[row-1194] t5 \(name) hidden \(hiddenDifference)/\(hiddenScale) logits \(logitDifference)/\(logitScale)\n".utf8))
        // CPU and Metal float32 kernels accumulate in different orders; bound the error relative to scale.
        #expect(hiddenDifference <= 5e-3 * max(hiddenScale, 1) && logitDifference <= 5e-3 * max(logitScale, 1))
        // CPU and Metal kernels round differently; an exact zero would mean the plan was ignored.
        #expect(hiddenDifference > 0, "A CPU block must actually run on the CPU stream")
      }

      // The snapshot mapping outlives its source: replace the checkpoint file while loaded.
      let file = copy.appendingPathComponent("model.safetensors")
      let handle = try FileHandle(forWritingTo: file)
      try handle.truncate(atOffset: 0)
      try handle.close()
      model.core.layerDevices = alternating
      let after = try model.generate(text: "The house is wonderful.", originalTask: "translation_en_to_de",
        checkCancellation: {})
      #expect(after.tokenIDs == reference?.tokens, "Mapped weights must survive source truncation while loaded")
    }
    // Every array that shared the mapping is gone, so the region must be unmapped.
    MLX.Memory.clearCache()
    let region = NativeSafetensorsSlice.regionFilename(UnsafeRawPointer(bitPattern: mappedAddress)!)
    // Suites run in parallel in one process, so another model's weight mapping may reuse the freed
    // address; only this checkpoint's own mapping must be gone.
    #expect(mappedRegion != nil && region != mappedRegion,
      "The weight mapping must be released when the model is released")
    report["mapped_region_after_release"] = region ?? NSNull()
    if let output = ProcessInfo.processInfo.environment["ORVLET_ROW1194_REPORT"] {
      try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys])
        .write(to: URL(fileURLWithPath: output))
    }
  }
}
