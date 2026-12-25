// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import XCTest
@testable import OrvletEngine

/// Original full-prefix components only. Does not qualify tokenization, generation, routing or app use.
final class HF2000T5OriginalComponentTests: XCTestCase {
  override func setUp() { super.setUp(); MetalLibraryAnchor.register }
  static var fixturePath: String? { ProcessInfo.processInfo.environment["ORVLET_T5_COMPONENT_MANIFEST"] }
  struct Failure: Error { let message: String }
  struct Pin: Decodable { let path: String; let sha256: String }
  struct Plan: Decodable {
    let schemaVersion: Int
    let originalManifest: Pin
    let frozenPins: [Pin]
    let sourceTargets: [String: String]
    let componentAbsoluteBound: Double
    let caseCount: Int
    let tensorCount: Int
    let modelExecution: Bool
    let acceptanceClaim: Bool
  }
  struct Manifest: Decodable {
    let componentAbsoluteBound: Double
    let models: [Model]
  }
  struct Model: Decodable {
    let rank: Int; let repository: String; let revision: String; let checkpoint: String
    let weightSHA256: String; let cases: [Case]
  }
  struct Case: Decodable {
    let name: String; let input_ids: [Int32]; let decoder_input_ids: [Int32]
    let attention_mask: [Int]; let decoder_attention_mask: [Int]; let outputs: [Tensor]
  }
  struct Tensor: Decodable { let name: String; let file: String; let bytes: Int; let sha256: String; let shape: [Int]; let dtype: String }
  static func unwrap<T>(_ value: T?) throws -> T {
    guard let value else { throw Failure(message: "Missing required fixture field.") }; return value
  }
  static func require(_ value: Bool, _ message: String) throws { if !value { throw Failure(message: message) } }
  static func sha(_ url: URL) throws -> String {
    let file = try FileHandle(forReadingFrom: url); defer { try? file.close() }
    var digest = SHA256()
    while let chunk = try file.read(upToCount: 1 << 20), !chunk.isEmpty { digest.update(data: chunk) }
    return digest.finalize().map { String(format: "%02x", $0) }.joined()
  }

  func testOriginalEncoderDecoderAndLMHead() throws {
    guard Self.fixturePath != nil else { throw XCTSkip("Requires exact owner-bound original T5 fixtures and GPU lane.") }
    let environment = ProcessInfo.processInfo.environment
    let path = URL(fileURLWithPath: try Self.unwrap(Self.fixturePath))
    let expectedSHA = try Self.unwrap(environment["ORVLET_T5_COMPONENT_MANIFEST_SHA256"])
    try Self.require(try Self.sha(path) == expectedSHA, "Fixture plan identity differs.")
    let plan = try JSONDecoder().decode(Plan.self, from: Data(contentsOf: path))
    try Self.require(plan.schemaVersion == 1 && plan.caseCount == 48 && plan.tensorCount == 144
      && plan.componentAbsoluteBound == 0.001 && !plan.modelExecution && !plan.acceptanceClaim, "Frozen component scope differs.")
    let sourceRoot = URL(fileURLWithPath: try Self.unwrap(environment["ORVLET_T5_SOURCE_ROOT"]))
    var pins = plan.frozenPins
    pins.append(.init(path: path.path, sha256: expectedSHA))
    pins.append(plan.originalManifest)
    for (relative, hash) in plan.sourceTargets {
      try Self.require(!relative.hasPrefix("/") && !relative.split(separator: "/").contains(".."), "Invalid source target.")
      pins.append(.init(path: sourceRoot.appendingPathComponent(relative).path, sha256: hash))
    }
    pins.append(.init(path: #filePath, sha256: try Self.unwrap(environment["ORVLET_T5_COMPONENT_TEST_SHA256"])))
    for pin in pins { try Self.require(try Self.sha(URL(fileURLWithPath: pin.path)) == pin.sha256, "Before pin differs: \(pin.path)") }
    let original = URL(fileURLWithPath: plan.originalManifest.path)
    let manifest = try JSONDecoder().decode(Manifest.self, from: Data(contentsOf: original))
    try Self.require(manifest.componentAbsoluteBound == 0.001 && manifest.models.map(\.rank) == [9, 824, 368, 1190, 175, 1787], "Original manifest scope differs.")
    try Self.require(environment["MLX_ENABLE_TF32"] == "0" && environment["ORVLET_T5_DEVICE"] == "gpu", "Exact F32 GPU execution must be explicit.")
    let output = URL(fileURLWithPath: try Self.unwrap(environment["ORVLET_T5_COMPONENT_OUTPUT"])).resolvingSymlinksInPath()
    try Self.require(output.path.hasPrefix("/private/tmp/") && !FileManager.default.fileExists(atPath: output.path), "Receipt output must be a fresh private directory.")
    try FileManager.default.createDirectory(at: output, withIntermediateDirectories: false)
    var metrics: [[String: Any]] = []
    var caught: String?
    let start = Date()
    do {
      try Device.withDefaultDevice(.gpu) {
        for model in manifest.models {
          let identities: [Int: (String, String, Int)] = [
            9: ("google-t5/t5-small", "df1b051c49625cf57a3d0d8d3863ed4d13564fe4", 12),
            824: ("google/flan-t5-small", "0fc9ddf78a1e988dac52e2dac162b0ede4fd74ab", 12),
            368: ("google/flan-t5-base", "7bcac572ce56db69c1ea7c8af255c5d7c9672fc2", 6),
            1190: ("google/flan-t5-large", "0613663d0d48ea86ba8cb3d7a44f0f65dc596a2a", 6),
            175: ("google-t5/t5-base", "a9723ea7f1b39c1eae772870f3b547bf6ef7e6c1", 6),
            1787: ("google-t5/t5-large", "150ebc2c4b72291e770f58e6057481c8d2ed331a", 6),
          ]
          let expectedIdentity = try Self.unwrap(identities[model.rank])
          try Self.require(model.repository == expectedIdentity.0 && model.revision == expectedIdentity.1
            && model.cases.count == expectedIdentity.2, "Original checkpoint identity differs.")
          let root = URL(fileURLWithPath: model.checkpoint)
          let weightURL = root.appendingPathComponent("model.safetensors")
          try Self.require(try Self.sha(weightURL) == model.weightSHA256, "Original weight identity differs.")
          let configuration = try Self.unwrap(JSONSerialization.jsonObject(with: Data(contentsOf: root.appendingPathComponent("config.json"))) as? [String: Any])
          let weights = try MLX.loadArrays(url: weightURL)
          let core = try HF2000T5Core(configuration: configuration, admittedIndependentTensors: weights)
          eval(Array(weights.values))
          for sample in model.cases {
            try Self.require(sample.attention_mask == Array(repeating: 1, count: sample.input_ids.count)
              && sample.decoder_attention_mask == Array(repeating: 1, count: sample.decoder_input_ids.count), "Unsupported padding in original fixture.")
            let encoder = try core.encoderHidden(sample.input_ids)
            let decoder = try core.decoderHidden(sample.decoder_input_ids, encoderHidden: encoder)
            let logits = core.project(decoder)
            let actual = ["encoder": encoder, "decoder": decoder, "logits": logits]
            try Self.require(Set(sample.outputs.map(\.name)) == Set(actual.keys), "Original component names differ.")
            for tensor in sample.outputs {
              try Self.require(!tensor.file.contains("/") && tensor.dtype == "float32", "Invalid original tensor binding.")
              let file = original.deletingLastPathComponent().appendingPathComponent(tensor.file)
              let bytes = try Data(contentsOf: file)
              try Self.require(bytes.count == tensor.bytes && bytes.count.isMultiple(of: 4)
                && Self.sha(file) == tensor.sha256, "Original component bytes differ.")
              let expected: [Float] = bytes.withUnsafeBytes { buffer in
                stride(from: 0, to: buffer.count, by: 4).map { Float(bitPattern: UInt32(littleEndian: buffer.loadUnaligned(fromByteOffset: $0, as: UInt32.self))) }
              }
              let value = actual[tensor.name]!
              eval(value)
              let values = value.asArray(Float.self)
              // Retain the full actual payload before comparison, including malformed/nonfinite output.
              var nativeBytes = Data(capacity: values.count * 4)
              for element in values {
                var bits = element.bitPattern.littleEndian
                withUnsafeBytes(of: &bits) { nativeBytes.append(contentsOf: $0) }
              }
              let nativeFile = "\(model.rank)-\(metrics.count)-\(tensor.name).f32"
              let nativeURL = output.appendingPathComponent(nativeFile)
              try nativeBytes.write(to: nativeURL)
              let nativeSHA256 = try Self.sha(nativeURL)
              let sameShape = value.shape == tensor.shape && values.count == expected.count
              let finite = values.allSatisfy(\.isFinite) && expected.allSatisfy(\.isFinite)
              let difference = sameShape && finite ? zip(values, expected).map { abs(Double($0) - Double($1)) }.max() : nil
              let passed = difference != nil && difference! <= 0.001
              metrics.append(["rank": model.rank, "case": sample.name, "tensor": tensor.name,
                "shape": value.shape, "expectedShape": tensor.shape, "sameShape": sameShape,
                "finite": finite, "maximumAbsoluteDifference": difference.map { $0 as Any } ?? NSNull(),
                "absoluteBound": 0.001, "passed": passed,
                "nativeOutputFile": nativeFile, "nativeOutputSHA256": nativeSHA256,
                "nativeOutputByteCount": nativeBytes.count, "nativeOutputDtype": "F32LE"])
            }
          }
        }
      }
      for pin in pins { try Self.require(try Self.sha(URL(fileURLWithPath: pin.path)) == pin.sha256, "After pin differs: \(pin.path)") }
    } catch { caught = String(describing: error) }
    let passed = caught == nil && metrics.count == 144 && metrics.allSatisfy { $0["passed"] as? Bool == true }
    let receipt: [String: Any] = ["schemaVersion": 1, "componentScopePassed": passed, "componentCaseCount": 48,
      "tensorComparisons": metrics.count, "deviceRequested": "gpu", "mlxTF32": "0", "metrics": metrics,
      "elapsedSeconds": Date().timeIntervalSince(start), "failure": caught as Any? ?? NSNull(),
      "modelGenerationExecuted": false, "appAcceptance": false, "hardwareAttributionClaim": false,
      "scope": "Original F32 component comparisons only; requested GPU execution is not independent Metal attribution."]
    try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys]).write(to: output.appendingPathComponent("receipt.json"))
    try Self.require(passed, "Original T5 component comparison failed; inspect the retained receipt.")
  }
}
