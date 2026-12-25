// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Opt-in original SD1.5 VAE component comparison, not full pipeline acceptance.
import CryptoKit
import Foundation
import MLX
import Testing
@testable import OrvletEngine

// BEGIN DATA-ONLY COMPARATOR
private func sd15VAEComparison(actual: [Float], expected: [Float], actualShape: [Int],
  expectedShape: [Int], actualIsFloat32: Bool) -> [String: Any] {
  let shapeMatches = actualShape == expectedShape && actual.count == expected.count
  let finite = actual.allSatisfy(\.isFinite) && expected.allSatisfy(\.isFinite)
  var result: [String: Any] = ["shapeMatches": shapeMatches, "allFinite": finite,
    "actualIsFloat32": actualIsFloat32, "elementCount": actual.count, "passed": false]
  guard shapeMatches && finite && actualIsFloat32 && !expected.isEmpty else { return result }
  let errors = zip(actual, expected).map { abs($0 - $1) }
  let violations = errors.filter { !$0.isFinite || $0 > Float(0.001) }.count
  result["maximumAbsoluteError"] = Double(errors.max() ?? 0)
  result["violations"] = violations
  result["passed"] = violations == 0
  return result
}
// END DATA-ONLY COMPARATOR

@Suite(.serialized) struct HF2000SD15VAEReferenceTests {
  init() { MetalLibraryAnchor.register }

  private struct ArrayBinding: Decodable {
    let key: String
    let shapeNHWC: [Int]
    let dtype: String
    let NHWCPayloadSHA256: String
    let elements: Int
  }
  private struct FixtureManifest: Decodable {
    let passed: Bool
    let CPUReferenceReceiptSHA256: String
    let fixturePackFile: String
    let fixturePackSHA256: String
    let fixturePackBytes: Int
    let tensorCount: Int
    let allPayloadsEqualToOriginalCPUAfterOnlyLayoutPermutation: Bool
    let frozenAbsoluteFloat32Bound: Double
    let relativeBound: Double
    let nativeExecutionPerformed: Bool
    let bindings: [ArrayBinding]
  }

  private func sha(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }
  private func fileSHA(_ file: URL) throws -> String {
    let handle = try FileHandle(forReadingFrom: file)
    defer { try? handle.close() }
    var hasher = SHA256()
    while let chunk = try handle.read(upToCount: 1 << 20), !chunk.isEmpty { hasher.update(data: chunk) }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }
  private func bytes(_ floats: [Float]) -> Data {
    var data = Data(capacity: floats.count * 4)
    for value in floats {
      var bits = value.bitPattern.littleEndian
      withUnsafeBytes(of: &bits) { data.append(contentsOf: $0) }
    }
    return data
  }
  private func receiptValue(_ value: Any) -> Any {
    if let number = value as? Double, !number.isFinite { return ["invalidFloat": String(describing: number)] }
    if let number = value as? Float, !number.isFinite { return ["invalidFloat": String(describing: number)] }
    if let dictionary = value as? [String: Any] { return dictionary.mapValues(receiptValue) }
    if let array = value as? [Any] { return array.map(receiptValue) }
    return value
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_SD15_VAE_PACKET"] != nil))
  func originalPosteriorAndDecoder() throws {
    let environment = ProcessInfo.processInfo.environment
    guard environment["MLX_ENABLE_TF32"] == "0" else {
      throw CoreFailure(code: "test", message: "Set MLX_ENABLE_TF32=0 before launch to match the engine's full-precision default")
    }
    guard let packet = environment["ORVLET_ENGINE_TEST_SD15_VAE_PACKET"],
      let output = environment["ORVLET_ENGINE_TEST_SD15_VAE_OUTPUT"] else {
      throw CoreFailure(code: "test", message: "Set the frozen VAE packet and fresh native output paths")
    }
    let root = URL(fileURLWithPath: packet)
    let outputURL = URL(fileURLWithPath: output)
    guard !FileManager.default.fileExists(atPath: output) else {
      throw CoreFailure(code: "test", message: "Preserve earlier native output; use a fresh folder")
    }
    try FileManager.default.createDirectory(at: outputURL, withIntermediateDirectories: true)
    let expectedPins: [String: String] = [
      "plan-01.json": "39fada0e28557e53823b448b14e5e843cfea98bcb8b8fcb6aa7c4b2b1bb47000",
      "original/vae/config.json": "786a7d21647ddea6a04b9675c03d3cb45e90a2f3c6da5fbda2c54ade040036de",
      "original/vae/diffusion_pytorch_model.safetensors": "a2b5134f4dbc140d9c11f11cba3233099e00af40f262f136c691fb7d38d2194c",
      "cpu-reference-01/receipt.json": "4e5f6fa04880c9189300bbd84a04854a41c202ae20db8ce8c3c7fe878e809b5d",
      "cpu-reference-01/tensor-identity.json": "6e61b479cbdd5ad2dc08956ecb47c8a0c747eab69105e28b9eb48fb4f00559c1",
      "native-fixtures-manifest-01.json": "cf299bfeae389c04b8152117f5f6d706d1914c5c20d644398b9eb4cf7088c41e",
      "native-fixtures-01.safetensors": "a1bbe6945dab6fadb2b0bf518332b1b18268bfae8f17e2988635c073093c757e"
    ]
    var report: [String: Any] = ["schemaVersion": 1, "passed": false, "rank": 245,
      "repository": "stable-diffusion-v1-5/stable-diffusion-v1-5",
      "revision": "451f4fe16113bff5a5d2269ed5ad43b0592e9a14", "dtype": "float32",
      "absoluteFloat32Bound": 0.001, "relativeBound": 0,
      "scope": "direct native VAE posterior and decoder comparison; no full pipeline, app or GPU trace claim",
      "encodeScope": "deterministic posterior and scaled mode; no cross-framework random sample equality"]
    var observations: [[String: Any]] = []
    var before: [String: String] = [:]
    defer {
      report["checks"] = observations
      var after: [String: String] = [:]
      for path in expectedPins.keys.sorted() {
        do { after[path] = try fileSHA(root.appendingPathComponent(path)) }
        catch { after[path] = "UNREADABLE"; report["passed"] = false }
      }
      report["artifactBindingsAfter"] = after
      report["artifactBindingsBeforeEqualAfter"] = before == after && before == expectedPins
      if before != after || before != expectedPins { report["passed"] = false }
      do {
        let data = try JSONSerialization.data(withJSONObject: receiptValue(report), options: [.prettyPrinted, .sortedKeys])
        try data.write(to: outputURL.appendingPathComponent("receipt.json"), options: .withoutOverwriting)
      } catch { Issue.record("Cannot retain VAE receipt: \(error)") }
      #expect(report["passed"] as? Bool == true, "See the retained VAE receipt and actual component arrays")
    }
    do {
      for path in expectedPins.keys.sorted() { before[path] = try fileSHA(root.appendingPathComponent(path)) }
      report["artifactBindingsBefore"] = before
      guard before == expectedPins else { throw CoreFailure(code: "test", message: "Frozen original VAE packet changed") }
      let manifest = try JSONDecoder().decode(FixtureManifest.self,
        from: Data(contentsOf: root.appendingPathComponent("native-fixtures-manifest-01.json")))
      let names = ["encode-rgb-seed271828-32x32", "encode-rgb-seed314159-40x48",
        "decode-latent-seed161803-4x4", "decode-latent-seed141421-5x6"]
      let expectedKeys = Set(names.enumerated().flatMap { index, name in
        (index < 2 ? ["input", "moments", "mean", "logVarianceClamped", "meanScaled"]
          : ["input", "rawDecoder", "pixelsClamped01"]).map { name + "/" + $0 }
      })
      guard manifest.passed, manifest.tensorCount == 16, manifest.bindings.count == 16,
        manifest.fixturePackBytes == 112256, manifest.fixturePackFile == "native-fixtures-01.safetensors",
        manifest.fixturePackSHA256 == expectedPins[manifest.fixturePackFile],
        manifest.CPUReferenceReceiptSHA256 == expectedPins["cpu-reference-01/receipt.json"],
        manifest.allPayloadsEqualToOriginalCPUAfterOnlyLayoutPermutation,
        manifest.frozenAbsoluteFloat32Bound == 0.001, manifest.relativeBound == 0,
        !manifest.nativeExecutionPerformed, Set(manifest.bindings.map(\.key)) == expectedKeys else {
        throw CoreFailure(code: "test", message: "Frozen original fixture declaration differs")
      }
      try Device.withDefaultDevice(.gpu) {
        let refs = try loadArrays(url: root.appendingPathComponent(manifest.fixturePackFile))
        guard Set(refs.keys) == expectedKeys else { throw CoreFailure(code: "test", message: "Fixture tensor keys differ") }
        var expectedValues: [String: [Float]] = [:]
        for binding in manifest.bindings {
          guard let value = refs[binding.key], binding.dtype == "F32", value.dtype == .float32,
            value.shape == binding.shapeNHWC else { throw CoreFailure(code: "test", message: "Fixture layout/dtype differs") }
          let floats = value.asArray(Float.self)
          guard floats.count == binding.elements, floats.allSatisfy(\.isFinite),
            sha(bytes(floats)) == binding.NHWCPayloadSHA256 else {
            throw CoreFailure(code: "test", message: "Fixture payload differs")
          }
          expectedValues[binding.key] = floats
        }
        let modelRoot = root.appendingPathComponent("original")
        let configuration = try AutoencoderKLConfiguration(json: ImagePipelineLoader.config(modelRoot, "vae"))
        guard configuration.scalingFactor == Float(0.18215), configuration.shiftFactor == 0,
          configuration.blockOutChannels == [128, 256, 512, 512], configuration.downsampling == 8 else {
          throw CoreFailure(code: "test", message: "Original VAE geometry/scale differs")
        }
        let vae = AutoencoderKL(configuration, supportsEncoding: true)
        try ImagePipelineLoader.loadWeights(vae, directory: modelRoot.appendingPathComponent("vae"),
          dtype: .float32, keep: vae.keep, rename: AutoencoderKL.rename)
        guard let encoder = vae.encoder, let quantConv = vae.quantConv else {
          throw CoreFailure(code: "test", message: "Original encoder/quantization graph unavailable")
        }
        func compare(_ actual: MLXArray, key: String) throws {
          guard let expected = refs[key], let floats = expectedValues[key] else {
            throw CoreFailure(code: "test", message: "Missing frozen comparison array")
          }
          eval(actual)
          let actualFloats = actual.asType(.float32).asArray(Float.self)
          let file = key.replacingOccurrences(of: "/", with: "-") + ".f32"
          let data = bytes(actualFloats)
          // Retain even NaN/Inf or wrong-shape results before recording a failed comparison.
          try data.write(to: outputURL.appendingPathComponent(file), options: .withoutOverwriting)
          var observation = sd15VAEComparison(actual: actualFloats, expected: floats,
            actualShape: actual.shape, expectedShape: expected.shape, actualIsFloat32: actual.dtype == .float32)
          observation["name"] = key
          observation["actualShape"] = actual.shape
          observation["expectedShape"] = expected.shape
          observation["actualFile"] = file
          observation["actualSHA256"] = sha(data)
          observations.append(observation)
        }
        for (index, name) in names.enumerated() {
          guard let input = refs[name + "/input"] else { throw CoreFailure(code: "test", message: "Missing input") }
          if index < 2 {
            let moments = quantConv(encoder(input)).asType(.float32)
            let distribution = split(moments, parts: 2, axis: -1)
            let mean = distribution[0]
            let logVariance = clip(distribution[1], min: -30, max: 20)
            try compare(moments, key: name + "/moments")
            try compare(mean, key: name + "/mean")
            try compare(logVariance, key: name + "/logVarianceClamped")
            try compare(mean * configuration.scalingFactor, key: name + "/meanScaled")
          } else {
            var z = (input / configuration.scalingFactor + configuration.shiftFactor)
              .asType(vae.decoder.convIn.weight.dtype)
            if let postQuantConv = vae.postQuantConv { z = postQuantConv(z) }
            try compare(vae.decoder(z).asType(.float32), key: name + "/rawDecoder")
            try compare(vae.decode(input), key: name + "/pixelsClamped01")
          }
        }
      }
      guard observations.count == 12, observations.allSatisfy({ $0["passed"] as? Bool == true }) else {
        throw CoreFailure(code: "test", message: "Original VAE comparison failed; retained all completed arrays")
      }
      report["passed"] = true
    } catch {
      report["failure"] = String(describing: error)
      throw error
    }
  }
}
