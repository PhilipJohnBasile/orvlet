// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXVLM
import Testing
@testable import OrvletEngine

/// Metadata-only acceptance of the glm5_next vision build against real
/// header-only packs (ORVLET_ENGINE_REAL_PACK_ROOT, as NativeRealPackMetadataTests):
/// every `visual.` tensor must map onto exactly one tower parameter with the
/// same shape, every tower parameter must be supplied, and the text keys must
/// still map. No weight byte is read.
@Suite(.serialized)
struct NativeGlm5NextVisionRealPackTests {
  init() { MetalLibraryAnchor.register }

  @Test func realPackVisionKeysMapExactly() async throws {
    guard let root = ProcessInfo.processInfo.environment["ORVLET_ENGINE_REAL_PACK_ROOT"],
      let names = try? FileManager.default.contentsOfDirectory(atPath: root)
    else {
      print("skipped: set ORVLET_ENGINE_REAL_PACK_ROOT to header-only pack snapshots")
      return
    }
    await NativeGlm5NextVisionRegistration.register()
    var checked = 0
    for name in names.sorted() {
      let directory = URL(fileURLWithPath: root).appendingPathComponent(name)
      guard let config = try? Data(contentsOf: directory.appendingPathComponent("config.json")),
        let object = try? JSONSerialization.jsonObject(with: config) as? [String: Any],
        object["model_type"] as? String == "glm5_next", object["vision_config"] != nil
      else { continue }
      #expect(await NativeModelReadiness.assess(config, hasProcessor: true).loader == .vision)
      #expect(await NativeModelReadiness.assess(config, hasProcessor: false).loader == .language)
      let headers = try NativeJANGHSafetensorsHeaders(directory: directory).headers
      let visualHeaders = headers.filter { NativeGlm5NextVisionTower.canonicalKey($0.key) != nil }
      #expect(!visualHeaders.isEmpty, "\(name): no vision tower tensors")
      let model = try #require(
        try await VLMTypeRegistry.shared.createModel(configuration: config, modelType: "glm5_next")
          as? NativeGlm5NextModel)
      var placeholders: [String: MLXArray] = [:]
      for (key, header) in headers { placeholders[key] = MLXArray.zeros(header.shape, dtype: .bfloat16) }
      let sanitized = model.sanitize(weights: placeholders, metadata: [:])
      let expected = Dictionary(uniqueKeysWithValues: model.parameters().flattened().map { ($0.0, $0.1.shape) })
      let visualExpected = expected.filter { $0.key.hasPrefix("visual.") }
      let visualSupplied = sanitized.filter { $0.key.hasPrefix("visual.") }
      #expect(visualSupplied.count == visualHeaders.count, "\(name): vision keys collided")
      #expect(Set(visualSupplied.keys) == Set(visualExpected.keys),
        "\(name): missing \(Set(visualExpected.keys).subtracting(visualSupplied.keys).sorted().prefix(6)) unused \(Set(visualSupplied.keys).subtracting(visualExpected.keys).sorted().prefix(6))")
      let wrong = visualSupplied.filter { visualExpected[$0.key] != $0.value.shape }.keys.sorted()
      #expect(wrong.isEmpty, "\(name): shape mismatch \(wrong.prefix(6))")
      // Text keys still map (affine-quantized leaves convert at load).
      let supplied = Set(sanitized.keys)
      let missing = expected.keys.filter { key in
        !supplied.contains(key) && !(key.hasSuffix(".weight") && supplied.contains(String(key.dropLast(7)) + ".scales"))
      }
      #expect(missing.isEmpty, "\(name) missing: \(missing.sorted().prefix(8))")
      print("pack \(name) [glm5_next vision]: \(visualHeaders.count) tower tensors mapped, missing \(missing.count)")
      checked += 1
    }
    if checked == 0 { print("skipped: no glm5_next pack with a vision_config under ORVLET_ENGINE_REAL_PACK_ROOT") }
  }
}
