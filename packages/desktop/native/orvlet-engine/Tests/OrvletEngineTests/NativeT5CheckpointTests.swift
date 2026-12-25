// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import XCTest
@testable import OrvletEngine

/// Metadata, complete-header and file-identity checks only; no MLX arrays or model execution.
final class NativeT5CheckpointTests: XCTestCase {
  private func configuration(_ size: String = "base") -> [String: Any] {
    let values = size == "small" ? [512, 8, 6, 2048] : size == "base" ? [768, 12, 12, 3072] : [1024, 16, 24, 4096]
    return ["model_type": "t5", "architectures": ["T5ForConditionalGeneration"],
      "is_encoder_decoder": true, "vocab_size": 32128, "d_model": values[0], "d_kv": 64,
      "d_ff": values[3], "num_heads": values[1], "num_layers": values[2],
      "decoder_start_token_id": 0, "eos_token_id": 1, "pad_token_id": 0, "n_positions": 512]
  }

  // Original repository SHA-256 values, independently frozen in wave321 asset-receipt-02.
  private func originalPins(_ size: String = "base") -> [NativeT5Checkpoint.FilePin] {
    let base = size == "base"
    return [
      .init(name: "config.json", bytes: base ? 1208 : 1209, sha256: base
        ? "46dd7cb62d29c81fb551e0ef1ea274c24a46ba441eeb948897706252933df033"
        : "3ae9083d31e82430ac5ffaf87af48e4a39758c8911d33837b0d01d423fc50eeb"),
      .init(name: "generation_config.json", bytes: 147,
        sha256: "f5a1c7e2be8092018d8835128987edf0111637dd98e90599cc80310fef75d95a"),
      .init(name: "tokenizer.json", bytes: 1389353,
        sha256: "d2acde0d8d71dd30a711834b07781b9c89feaac33fd332f60507699282740066"),
      .init(name: "model.safetensors", bytes: base ? 891646390 : 2950736730, sha256: base
        ? "a90903540cc02cbeb7ff9f823f1a80eb778c7e22426a0e620b01c77a5ec8f5b4"
        : "bb566a699a6939ffa2ac2fa7eb26fd02b13d4d14956186d7af1e46ce19c67d32"),
    ]
  }

  func testOnlyReviewedOriginalMissingMetadataCanDeriveTheBoundedConfiguration() throws {
    for size in ["base", "large"] {
      let config = configuration(size)
      let resolved = try NativeT5Checkpoint.originalTokenizerFallback(configuration: config,
        geometry: HF2000T5Geometry(json: config), files: originalPins(size))
      XCTAssertEqual(resolved.configuration["model_max_length"] as? Int, 512)
      XCTAssertEqual(resolved.configuration["extra_ids"] as? Int, 100)
      XCTAssertEqual(resolved.configuration["clean_up_tokenization_spaces"] as? Bool, false)
      XCTAssertEqual(resolved.source, .reviewedOriginal(repository: "google-t5/t5-\(size)", revision: size == "base"
        ? "a9723ea7f1b39c1eae772870f3b547bf6ef7e6c1" : "150ebc2c4b72291e770f58e6057481c8d2ed331a"))
    }
    let config = configuration(), geometry = try HF2000T5Geometry(json: config)
    for index in originalPins().indices {
      var changed = originalPins()
      changed[index] = .init(name: changed[index].name, bytes: changed[index].bytes, sha256: String(repeating: "0", count: 64))
      XCTAssertThrowsError(try NativeT5Checkpoint.originalTokenizerFallback(configuration: config, geometry: geometry, files: changed))
    }
    for changed in [Array(originalPins().dropLast()), originalPins() + [originalPins()[0]],
      originalPins() + [.init(name: "tokenizer_config.json", bytes: 2, sha256: "unreviewed")]] {
      XCTAssertThrowsError(try NativeT5Checkpoint.originalTokenizerFallback(configuration: config, geometry: geometry, files: changed))
    }
    for invalid: Any in [true, 512.5, 511, "512", NSNull()] {
      var changed = config
      changed["n_positions"] = invalid
      XCTAssertThrowsError(try NativeT5Checkpoint.originalTokenizerFallback(configuration: changed, geometry: geometry, files: originalPins()))
    }
  }

  func testInactiveLegacyTensorIsLimitedToReviewedTiedReluGeometries() throws {
    for (size, heads) in [("small", 8), ("base", 12), ("large", 16)] {
      let geometry = try HF2000T5Geometry(json: configuration(size))
      XCTAssertEqual(try NativeT5Checkpoint.expectedShapes(geometry, includesLegacy: true)[NativeT5Checkpoint.legacyKey], [32, heads])
      XCTAssertNil(try NativeT5Checkpoint.expectedShapes(geometry, includesLegacy: false)[NativeT5Checkpoint.legacyKey])
    }
    for patch: [String: Any] in [["tie_word_embeddings": false], ["feed_forward_proj": "gated-gelu"],
      ["num_decoder_layers": 6], ["d_ff": 2048], ["d_kv": 32], ["relative_attention_num_buckets": 64],
      ["relative_attention_max_distance": 256], ["layer_norm_epsilon": 1e-5], ["decoder_start_token_id": 2]] {
      let geometry = try HF2000T5Geometry(json: configuration().merging(patch) { _, value in value })
      XCTAssertThrowsError(try NativeT5Checkpoint.expectedShapes(geometry, includesLegacy: true))
    }
  }

  func testCompleteOriginalHeaderStillRequiresEveryTensorAndExactInactiveShape() throws {
    for size in ["base", "large"] {
      let geometry = try HF2000T5Geometry(json: configuration(size))
      let shapes = try NativeT5Checkpoint.expectedShapes(geometry, includesLegacy: true)
      var header: [String: Any] = [:], cursor: UInt64 = 0
      for (name, shape) in shapes.sorted(by: { $0.key < $1.key }) {
        let end = cursor + shape.reduce(UInt64(4)) { $0 * UInt64($1) }
        header[name] = ["dtype": "F32", "shape": shape, "data_offsets": [cursor, end]]
        cursor = end
      }
      try NativeT5Checkpoint.validateHeader(header, dataBytes: cursor, geometry: geometry)
      var missing = header
      missing.removeValue(forKey: "shared.weight")
      XCTAssertThrowsError(try NativeT5Checkpoint.validateHeader(missing, dataBytes: cursor, geometry: geometry))
      var wrong = header, item = try XCTUnwrap(header[NativeT5Checkpoint.legacyKey] as? [String: Any])
      item["shape"] = [32, 8]
      wrong[NativeT5Checkpoint.legacyKey] = item
      XCTAssertThrowsError(try NativeT5Checkpoint.validateHeader(wrong, dataBytes: cursor, geometry: geometry))
      item["shape"] = [32.0, Double(geometry.heads) + 0.5]
      wrong[NativeT5Checkpoint.legacyKey] = item
      XCTAssertThrowsError(try NativeT5Checkpoint.validateHeader(wrong, dataBytes: cursor, geometry: geometry))
      XCTAssertThrowsError(try NativeT5Checkpoint.validateHeader(header, dataBytes: cursor + 4, geometry: geometry))
    }
  }

  private func temporaryDirectory() throws -> URL {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-t5-admission-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    addTeardownBlock { try FileManager.default.removeItem(at: root) }
    return root
  }

  func testAbsenceBindingRefusesFilesDirectoriesAndDanglingLinks() throws {
    for kind in ["file", "directory", "dangling-link"] {
      let root = try temporaryDirectory(), metadata = root.appendingPathComponent("tokenizer_config.json")
      try NativeT5Checkpoint.verifyTokenizerConfigurationAbsent(root)
      switch kind {
      case "file": try Data("{}".utf8).write(to: metadata)
      case "directory": try FileManager.default.createDirectory(at: metadata, withIntermediateDirectories: false)
      default: try FileManager.default.createSymbolicLink(at: metadata, withDestinationURL: root.appendingPathComponent("missing"))
      }
      XCTAssertThrowsError(try NativeT5Checkpoint.verifyTokenizerConfigurationAbsent(root))
    }
  }

  func testMetadataAppearingDuringVerificationAndCancellationInvalidateTheAdmission() throws {
    let root = try temporaryDirectory(), configURL = root.appendingPathComponent("config.json")
    try Data("original".utf8).write(to: configURL)
    let pin = try NativeT5Checkpoint.pin(configURL, checkCancellation: {})
    let config = configuration()
    let checkpoint = try NativeT5Checkpoint(directory: root, configuration: config, generation: [:],
      geometry: HF2000T5Geometry(json: config), tokenizerConfiguration: [:],
      tokenizerConfigurationSource: .reviewedOriginal(repository: "google-t5/t5-base", revision: "test"),
      tokenizerData: [:], files: [pin], weightBytes: 8)
    try checkpoint.verifyUnchanged(checkCancellation: {})
    XCTAssertThrowsError(try checkpoint.verifyUnchanged(checkCancellation: { throw CancellationError() })) {
      XCTAssertTrue($0 is CancellationError)
    }
    var calls = 0
    XCTAssertThrowsError(try checkpoint.verifyUnchanged(checkCancellation: {
      calls += 1
      if calls == 2 { try Data("{}".utf8).write(to: root.appendingPathComponent("tokenizer_config.json")) }
    }))
    XCTAssertGreaterThanOrEqual(calls, 2)
  }
}
