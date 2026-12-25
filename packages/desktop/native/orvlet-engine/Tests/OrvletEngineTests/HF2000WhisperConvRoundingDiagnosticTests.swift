// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Opt-in diagnostic. The owner must bind this source and the loaded test image.
// This is an arithmetic-order hypothesis, not a production repair or acceptance test.
import CryptoKit
import Foundation
import MLX
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct HF2000WhisperConvRoundingDiagnosticTests {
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
    let sourcePins: [String: String]
    let tensors: [String: ArrayRecord]
    let cases: [Case]
    let sharedFinalEncoderAbsoluteBound: Double
    let relativeBound: Double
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
  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_WHISPER_CONV_PACKET"] != nil))
  func matchedInputFirstConvolution() throws {
    let env = ProcessInfo.processInfo.environment
    guard env["MLX_ENABLE_TF32"] == "0", let packet = env["ORVLET_ENGINE_TEST_WHISPER_CONV_PACKET"],
      let output = env["ORVLET_ENGINE_TEST_WHISPER_CONV_OUTPUT"] else {
      throw fail("Set the frozen packet, fresh output and MLX_ENABLE_TF32=0 before launch")
    }
    let root = URL(fileURLWithPath: packet), out = URL(fileURLWithPath: output)
    guard !FileManager.default.fileExists(atPath: out.path) else { throw fail("Preserve earlier output; use a fresh directory") }
    let bytes = try Data(contentsOf: root.appendingPathComponent("manifest.json"))
    guard sha(bytes) == "c02d0e867ddbd432f02b066f9f88d9b843e1f7afe41707dababbb60914412b68" else { throw fail("Frozen manifest changed") }
    let manifest = try JSONDecoder().decode(Manifest.self, from: bytes)
    guard manifest.passedDataPreparation, manifest.cases.count == 2,
      manifest.sharedFinalEncoderAbsoluteBound == 0.001, manifest.relativeBound == 0 else { throw fail("Wrong diagnostic scope") }
    func pins() throws -> [String: String] {
      var result: [String: String] = [:]
      for (path, expected) in manifest.sourcePins {
        let hash = sha(try Data(contentsOf: URL(fileURLWithPath: path)))
        guard hash == expected else { throw fail("Source or saved input pin changed") }
        result[path] = hash
      }
      return result
    }
    let before = try pins()
    try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
    var observations: [[String: Any]] = []
    var report: [String: Any] = ["completed": false, "runtimeScope": "First convolution only; unchanged saved original CPU targets",
      "originalManifestSHA256": sha(bytes), "inputHashesBefore": before, "fixedFinalEncoderBound": 0.001,
      "finalEncoderExecuted": false, "causalityProven": false, "acceptanceApplied": false]
    defer {
      report["observations"] = observations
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
      guard data.count == item.byteCount, sha(data) == item.sha256 else { throw fail("Array length or hash changed") }
      let values = stride(from: 0, to: data.count, by: 4).map { offset in
        data.withUnsafeBytes { Float(bitPattern: UInt32(littleEndian: $0.loadUnaligned(fromByteOffset: offset, as: UInt32.self))) }
      }
      guard values.allSatisfy(\.isFinite) else { throw fail("Nonfinite input") }
      return values
    }
    func compare(_ actual: MLXArray, original: [Float], historical: [Float], name: String) throws {
      let values = actual.asArray(Float.self)
      let shapeOK = actual.shape == [1, 3000, 384] && values.count == original.count
      let finite = values.allSatisfy(\.isFinite)
      var row: [String: Any] = ["name": name, "shapeValid": shapeOK, "allFinite": finite, "diagnosticOnly": true]
      if shapeOK && finite {
        let errors = zip(values, original).map { abs(Double($0) - Double($1)) }
        let historyErrors = zip(values, historical).map { abs(Double($0) - Double($1)) }
        var data = Data(capacity: values.count * 4)
        for value in values { var bits = value.bitPattern.littleEndian; withUnsafeBytes(of: &bits) { data.append(contentsOf: $0) } }
        let file = name + ".f32"
        try data.write(to: out.appendingPathComponent(file))
        row.merge(["maximumAbsoluteError": errors.max() ?? 0, "meanAbsoluteError": errors.reduce(0, +) / Double(errors.count),
          "nonzeroCoordinates": errors.filter { $0 != 0 }.count,
          "coordinatesAboveUnchangedFinalEncoderBound": errors.filter { $0 > 0.001 }.count,
          "maximumDifferenceFromPriorNativeFirstConv": historyErrors.max() ?? 0,
          "outputFile": file, "outputSHA256": sha(data), "elementCount": values.count]) { _, new in new }
      }
      observations.append(row)
      guard shapeOK && finite else { throw fail("Native output invalid; retained failed observation") }
    }
    do {
      let w = try load(manifest.tensors["model.encoder.conv1.weight"]!, shape: [384, 80, 3])
      let b = try load(manifest.tensors["model.encoder.conv1.bias"]!, shape: [384])
      try Device.withDefaultDevice(.gpu) {
        let weight = MLXArray(w, [384, 80, 3]), bias = MLXArray(b)
        for item in manifest.cases {
          let mel = try load(item.arrays["mel"]!, shape: [3000, 80])
          let original = try load(item.arrays["originalConv1"]!, shape: [1, 3000, 384])
          let historical = try load(item.arrays["priorNativeConv1"]!, shape: [1, 3000, 384])
          let x = MLXArray(mel, [1, 3000, 80])
          // Current production arithmetic before GELU, unchanged.
          let baseline = conv1d(x, weight.transposed(0, 2, 1), padding: 1) + bias
          try compare(baseline, original: original, historical: historical, name: item.name + "-current-conv1")
          // One hypothesis only: channel-major [input,tap] reduction, with identical weights and zeros.
          let zero = MLXArray.zeros([1, 1, 80], dtype: .float32)
          let p = concatenated([zero, x, zero], axis: 1)
          let windows = stacked([p[0..., 0..<3000, 0...], p[0..., 1..<3001, 0...], p[0..., 2..<3002, 0...]], axis: -1)
          let lowered = windows.reshaped(1, 3000, 240)
          let candidate = matmul(lowered, weight.reshaped(384, 240).transposed()) + bias
          try compare(candidate, original: original, historical: historical, name: item.name + "-channel-major-conv1")
        }
      }
      let after = try pins()
      report["inputHashesAfter"] = after
      guard before == after else { throw fail("Input/source changed during diagnostic") }
      report["completed"] = true
    } catch {
      report["failure"] = String(describing: error)
      throw error
    }
  }
}
