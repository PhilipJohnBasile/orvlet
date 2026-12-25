// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Original-checkpoint convolution diagnostic. No checkpoint acceptance follows from this test alone.
import CryptoKit
import Foundation
import MLX
import Testing
@testable import OrvletEngine

// Retained test-only arithmetic from the rejected production hypothesis.
// The body is unchanged so prior diagnostic results remain interpretable.
private extension WhisperModel {
  /// Stride-2, padding-1 correlation reduced in original [input, tap] order.
  /// The checkpoint and encoder own the admitted F32 geometry and temporary arrays.
  static func channelMajorSecondConvolution(_ x: MLXArray, weight: MLXArray, bias: MLXArray) -> MLXArray {
    let frames = x.dim(1), width = x.dim(2), outputs = weight.dim(0)
    let outputFrames = (frames + 1) / 2
    let zero = MLXArray.zeros([x.dim(0), 1, width], dtype: x.dtype)
    let padded = concatenated([zero, x, zero], axis: 1)
    let windows = stacked([
      padded[0..., .stride(from: 0, to: frames, by: 2), 0...],
      padded[0..., .stride(from: 1, to: frames + 1, by: 2), 0...],
      padded[0..., .stride(from: 2, to: frames + 2, by: 2), 0...]
    ], axis: -1)
    let matrix = weight.transposed(0, 2, 1).reshaped(outputs, 3 * width)
    return matmul(windows.reshaped(x.dim(0), outputFrames, 3 * width), matrix.transposed()) + bias
  }

}

private final class WhisperConv2ReductionImageAnchor: NSObject {}

@Suite(.serialized) struct HF2000WhisperConv2ReductionTests {
  init() { MetalLibraryAnchor.register }
  private struct ArrayRecord: Decodable {
    let sourcePath: String?
    let file: String?
    let sha256: String
    let shape: [Int]
    let byteCount: Int
  }
  private struct Case: Decodable { let name: String; let arrays: [String: ArrayRecord] }
  private struct Manifest: Decodable {
    let passedDataPreparation: Bool
    let rank: Int
    let repository: String
    let revision: String
    let sourcePins: [String: String]
    let tensors: [String: ArrayRecord]
    let cases: [Case]
    let fixedOriginalFullEncoderAbsoluteBound: Double
    let relativeBound: Double
  }
  private struct OwnerPlan: Decodable {
    let scope: String
    let fixtureSHA256: String
    let testSourcePath: String
    let testSourceSHA256: String
    let sourceCommit: String
    let testImageSHA256: String
  }
  private func sha(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }
  private func fail(_ message: String) -> CoreFailure { CoreFailure(code: "test", message: message) }
  private func receiptValue(_ value: Any) -> Any {
    if let number = value as? Double, !number.isFinite { return ["invalidFloat": String(describing: number)] }
    if let dictionary = value as? [String: Any] { return dictionary.mapValues(receiptValue) }
    if let array = value as? [Any] { return array.map(receiptValue) }
    return value
  }
  @Test func channelMajorCorrelationPreservesOriginalIndexing() {
    Device.withDefaultDevice(.cpu) {
      for batches in [1, 2] {
        for frames in [1, 2, 3, 4, 5, 8, 9, 16, 17] {
          for width in [1, 2, 5] {
            let outputs = 2, count = (frames + 1) / 2
            let input = (0..<(batches * frames * width)).map { Float($0 + 1) }
            let original = (0..<(outputs * width * 3)).map { Float($0 + 1) }
            let bias: [Float] = [3, -2]
            var expected = [Float](repeating: 0, count: batches * count * outputs)
            for batch in 0..<batches {
              for row in 0..<count {
                for output in 0..<outputs {
                  var value = bias[output]
                  for channel in 0..<width {
                    for tap in 0..<3 {
                      let frame = row * 2 + tap - 1
                      if (0..<frames).contains(frame) {
                        value += input[(batch * frames + frame) * width + channel]
                          * original[(output * width + channel) * 3 + tap]
                      }
                    }
                  }
                  expected[(batch * count + row) * outputs + output] = value
                }
              }
            }
            let x = MLXArray(input, [batches, frames, width])
            let weight = MLXArray(original, [outputs, width, 3]).transposed(0, 2, 1)
            let actual = WhisperModel.channelMajorSecondConvolution(x, weight: weight, bias: MLXArray(bias))
            #expect(actual.shape == [batches, count, outputs])
            #expect(actual.asArray(Float.self) == expected)
          }
        }
      }
    }
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_WHISPER_CONV2_REDUCTION_PACKET"] != nil))
  func matchedInputSecondConvolution() throws {
    let env = ProcessInfo.processInfo.environment
    guard env["MLX_ENABLE_TF32"] == "0", let packet = env["ORVLET_ENGINE_TEST_WHISPER_CONV2_REDUCTION_PACKET"],
      let output = env["ORVLET_ENGINE_TEST_WHISPER_CONV2_REDUCTION_OUTPUT"],
      let ownerPath = env["ORVLET_ENGINE_TEST_WHISPER_CONV2_REDUCTION_OWNER"] else {
      throw fail("Set the frozen packet, fresh output, owner plan and MLX_ENABLE_TF32=0 before launch")
    }
    let root = URL(fileURLWithPath: packet), out = URL(fileURLWithPath: output)
    guard !FileManager.default.fileExists(atPath: out.path) else { throw fail("Preserve earlier output; use a fresh directory") }
    let bytes = try Data(contentsOf: root.appendingPathComponent("manifest.json"))
    guard sha(bytes) == "0e15c8b75b2584d413e954923e64f7e1214694f12ba751cfa1c9ee080cf9da5d" else { throw fail("Frozen manifest changed") }
    let ownerBytes = try Data(contentsOf: URL(fileURLWithPath: ownerPath))
    let owner = try JSONDecoder().decode(OwnerPlan.self, from: ownerBytes)
    guard owner.scope == "Whisper original-HF conv2 production-hypothesis diagnostic only", owner.fixtureSHA256 == sha(bytes),
      owner.sourceCommit.count == 40, owner.testSourcePath == #filePath, owner.testSourceSHA256.count == 64,
      sha(try Data(contentsOf: URL(fileURLWithPath: owner.testSourcePath))) == owner.testSourceSHA256,
      let image = Bundle(for: WhisperConv2ReductionImageAnchor.self).executableURL,
      owner.testImageSHA256.count == 64, sha(try Data(contentsOf: image)) == owner.testImageSHA256 else {
      throw fail("The owner plan must bind the actual source and loaded test image")
    }
    let manifest = try JSONDecoder().decode(Manifest.self, from: bytes)
    guard manifest.passedDataPreparation, manifest.rank == 389, manifest.repository == "openai/whisper-tiny",
      manifest.revision == "169d4a4341b33bc18d8881c4b69c2e104e1cc0af",
      manifest.cases.map(\.name) == ["diagnostic-signal-01", "open-settings-02"],
      manifest.fixedOriginalFullEncoderAbsoluteBound == 0.001, manifest.relativeBound == 0 else {
      throw fail("Wrong original checkpoint or diagnostic scope")
    }
    func pins() throws -> [String: String] {
      var result: [String: String] = [:]
      for (path, expected) in manifest.sourcePins {
        let hash = sha(try Data(contentsOf: URL(fileURLWithPath: path)))
        guard hash == expected else { throw fail("Source or saved input changed") }
        result[path] = hash
      }
      let testHash = sha(try Data(contentsOf: URL(fileURLWithPath: owner.testSourcePath)))
      guard testHash == owner.testSourceSHA256 else { throw fail("Test source changed") }
      result[owner.testSourcePath] = testHash
      let currentImageHash = sha(try Data(contentsOf: image))
      guard currentImageHash == owner.testImageSHA256 else { throw fail("Loaded test image changed") }
      result[image.path] = currentImageHash
      let currentOwnerHash = sha(try Data(contentsOf: URL(fileURLWithPath: ownerPath)))
      guard currentOwnerHash == sha(ownerBytes) else { throw fail("Owner plan changed") }
      result[ownerPath] = currentOwnerHash
      let manifestPath = root.appendingPathComponent("manifest.json")
      guard sha(try Data(contentsOf: manifestPath)) == sha(bytes) else { throw fail("Fixture changed") }
      result[manifestPath.path] = sha(bytes)
      for item in Array(manifest.tensors.values) + manifest.cases.flatMap({ Array($0.arrays.values) }) {
        let url: URL
        if let path = item.sourcePath { url = URL(fileURLWithPath: path) }
        else if let file = item.file, file == URL(fileURLWithPath: file).lastPathComponent { url = root.appendingPathComponent(file) }
        else { throw fail("Invalid frozen array path") }
        let hash = sha(try Data(contentsOf: url))
        guard hash == item.sha256 else { throw fail("Frozen array changed") }
        result[url.path] = hash
      }
      return result
    }
    let before = try pins()
    try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
    var observations: [[String: Any]] = []
    var report: [String: Any] = ["completed": false, "runtimeScope": owner.scope,
      "originalManifestSHA256": sha(bytes), "ownerPlanSHA256": sha(ownerBytes),
      "testImageSHA256": owner.testImageSHA256, "sourceCommit": owner.sourceCommit,
      "inputHashesBefore": before, "fixedFinalEncoderBound": 0.001,
      "finalEncoderExecuted": false, "causalityProven": false, "acceptanceApplied": false]
    defer {
      report["observations"] = observations
      do {
        let after = try pins(); report["inputHashesAfter"] = after
        if before != after { report["completed"] = false; report["bindingFailure"] = "Input/source changed" }
      } catch { report["completed"] = false; report["bindingFailure"] = String(describing: error) }
      if let data = try? JSONSerialization.data(withJSONObject: receiptValue(report), options: [.prettyPrinted, .sortedKeys]) {
        try? data.write(to: out.appendingPathComponent("receipt.json"))
      }
    }
    func load(_ item: ArrayRecord, shape: [Int]) throws -> [Float] {
      guard item.shape == shape, item.byteCount == shape.reduce(1, *) * 4 else { throw fail("Invalid array geometry") }
      let url: URL
      if let path = item.sourcePath { url = URL(fileURLWithPath: path) }
      else if let file = item.file, file == URL(fileURLWithPath: file).lastPathComponent { url = root.appendingPathComponent(file) }
      else { throw fail("Invalid array path") }
      let data = try Data(contentsOf: url)
      guard data.count == item.byteCount, sha(data) == item.sha256 else { throw fail("Array length/hash changed") }
      let values = stride(from: 0, to: data.count, by: 4).map { offset in
        data.withUnsafeBytes { Float(bitPattern: UInt32(littleEndian: $0.loadUnaligned(fromByteOffset: offset, as: UInt32.self))) }
      }
      guard values.allSatisfy(\.isFinite) else { throw fail("Nonfinite input") }
      return values
    }
    func record(_ actual: MLXArray, target: [Float], historical: [Float], name: String) throws {
      let values = actual.asArray(Float.self)
      var data = Data(capacity: values.count * 4)
      for value in values { var bits = value.bitPattern.littleEndian; withUnsafeBytes(of: &bits) { data.append(contentsOf: $0) } }
      let file = name + ".f32"; try data.write(to: out.appendingPathComponent(file))
      let validShape = actual.shape == [1, 1500, 384] && values.count == target.count && values.count == historical.count
      let finite = values.allSatisfy(\.isFinite)
      var row: [String: Any] = ["name": name, "shapeValid": validShape, "allFinite": finite,
        "outputFile": file, "outputSHA256": sha(data), "elementCount": values.count, "diagnosticOnly": true]
      let memory = Memory.snapshot()
      row["memory"] = ["activeBytes": memory.activeMemory, "cacheBytes": memory.cacheMemory, "peakBytes": memory.peakMemory]
      if validShape && finite {
        let errors = zip(values, target).map { abs(Double($0) - Double($1)) }
        row["maximumAbsoluteError"] = errors.max() ?? 0
        row["meanAbsoluteError"] = errors.reduce(0, +) / Double(errors.count)
        row["coordinatesAboveUnchangedFinalEncoderBound"] = errors.filter { $0 > 0.001 }.count
        row["maximumDifferenceFromSavedNative"] = zip(values, historical).map { abs(Double($0) - Double($1)) }.max() ?? 0
      }
      observations.append(row)
      guard validShape && finite else { throw fail("Invalid native output; complete failed payload retained") }
    }
    do {
      guard let wr = manifest.tensors["model.encoder.conv2.weight"], let br = manifest.tensors["model.encoder.conv2.bias"] else {
        throw fail("Missing original trained second-convolution tensors")
      }
      let w = try load(wr, shape: [384, 384, 3]), b = try load(br, shape: [384])
      try Device.withDefaultDevice(.gpu) {
        let weight = MLXArray(w, [384, 384, 3]), bias = MLXArray(b)
        for item in manifest.cases {
          guard let oi = item.arrays["originalInput"], let ni = item.arrays["nativeInput"],
            let oo = item.arrays["originalOutput"], let no = item.arrays["originalCPUOnNativeInput"],
            let history = item.arrays["savedNativeOutput"] else { throw fail("Incomplete matched-input case") }
          let prior = try load(history, shape: [1, 1500, 384])
          for (inputName, input, target) in [("original-input", oi, oo), ("native-input", ni, no)] {
            let x = MLXArray(try load(input, shape: [1, 3000, 384]), [1, 3000, 384])
            let expected = try load(target, shape: [1, 1500, 384])
            let baseline = conv1d(x, weight.transposed(0, 2, 1), stride: 2, padding: 1) + bias
            try record(baseline, target: expected, historical: prior, name: item.name + "-" + inputName + "-baseline")
            // Call the retained test-only candidate; production uses the original conv1d path.
            let candidate = WhisperModel.channelMajorSecondConvolution(x,
              weight: weight.transposed(0, 2, 1), bias: bias)
            try record(candidate, target: expected, historical: prior, name: item.name + "-" + inputName + "-channel-major")
          }
        }
      }
      let after = try pins()
      report["inputHashesAfter"] = after
      guard before == after else { throw fail("Input/source changed during diagnostic") }
      report["completed"] = true
    } catch { report["failure"] = String(describing: error); throw error }
  }
}
