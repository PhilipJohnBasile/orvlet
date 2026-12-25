// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Metadata-only acceptance against real published packs: config.json plus
/// safetensors headers fetched by byte range (no weight bytes are read or
/// evaluated). Opt in with ORVLET_ENGINE_REAL_PACK_ROOT=<dir> whose
/// subdirectories are header-only snapshots. Every real tensor name must map
/// through the adapter's sanitize onto a model parameter, and every model
/// parameter must be supplied, with matching shapes.
@Suite(.serialized)
struct NativeRealPackMetadataTests {
  init() { MetalLibraryAnchor.register }
  private func packs() -> [URL] {
    guard let root = ProcessInfo.processInfo.environment["ORVLET_ENGINE_REAL_PACK_ROOT"],
      let names = try? FileManager.default.contentsOfDirectory(atPath: root)
    else { return [] }
    return names.sorted().map { URL(fileURLWithPath: root).appendingPathComponent($0) }
      .filter { FileManager.default.fileExists(atPath: $0.appendingPathComponent("model.safetensors.index.json").path) }
  }

  private func dtype(_ name: String) -> DType {
    switch name {
    case "U32": return .uint32
    case "I32": return .int32
    case "I64": return .int64
    case "F16": return .float16
    case "BF16": return .bfloat16
    case "U8": return .uint8
    default: return .float32
    }
  }

  @Test func realPacksAdmitAndMatchModelParameters() async throws {
    let directories = packs()
    if directories.isEmpty {
      print("skipped: set ORVLET_ENGINE_REAL_PACK_ROOT to header-only pack snapshots")
      return
    }
    await NativeNaiveN05ArchitectureRegistration.register()
    await NativeDeepseekV4ArchitectureRegistration.register()
    await NativeGlm5NextArchitectureRegistration.register()
    await NativeQwen4ExpArchitectureRegistration.register()
    for directory in directories {
      let config = try Data(contentsOf: directory.appendingPathComponent("config.json"))
      let root = try JSONSerialization.jsonObject(with: config) as! [String: Any]
      let family = root["model_type"] as! String
      let readiness = await NativeModelReadiness.assess(config, hasProcessor: false)
      #expect(readiness.loader == .language, "\(directory.lastPathComponent): \(readiness.reason)")
      let headers = try NativeJANGHSafetensorsHeaders(directory: directory).headers
      let model = try await LLMTypeRegistry.shared.createModel(
        configuration: config, modelType: family)
      var placeholders: [String: MLXArray] = [:]
      for (name, header) in headers {
        placeholders[name] = MLXArray.zeros(header.shape, dtype: dtype(header.dtype))
      }
      let sanitized = model.sanitize(weights: placeholders, metadata: [:])
      let expected = Dictionary(uniqueKeysWithValues: model.parameters().flattened().map { ($0.0, $0.1.shape) })
      // Affine-quantized leaves are converted at load: map base weights.
      let supplied = Set(sanitized.keys)
      let missing = expected.keys.filter { key in
        !supplied.contains(key) && !(key.hasSuffix(".weight") && supplied.contains(String(key.dropLast(7)) + ".scales"))
      }
      let unused = supplied.filter { key in
        expected[key] == nil && !key.hasSuffix(".scales") && !key.hasSuffix(".biases")
          && !(key.hasSuffix(".weight") && supplied.contains(String(key.dropLast(7)) + ".scales"))
      }
      #expect(missing.isEmpty, "\(directory.lastPathComponent) missing: \(missing.sorted().prefix(8))")
      #expect(unused.isEmpty, "\(directory.lastPathComponent) unused: \(unused.sorted().prefix(8))")
      print("pack \(directory.lastPathComponent) [\(family)]: \(headers.count) tensors, missing \(missing.count), unused \(unused.count)")
    }
  }
}
