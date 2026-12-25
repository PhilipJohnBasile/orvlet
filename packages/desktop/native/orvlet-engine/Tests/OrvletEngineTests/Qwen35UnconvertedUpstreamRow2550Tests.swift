// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Opt-in real-checkpoint acceptance for row 2550: a model directory straight from the upstream
/// release (Hugging Face Transformers layout, no `mlx_lm.convert` step) loads and generates, with
/// the layout conversion done in memory.
///
/// `ORVLET_ENGINE_TEST_QWEN35_UPSTREAM_FOLDER` is a complete upstream release folder (for example
/// `Qwen/Qwen3.5-0.8B`: `config.json`, `model.safetensors.index.json`, bf16 `model.safetensors*`,
/// tokenizer and `preprocessor_config.json`). The suite never downloads anything and skips without
/// it. `ORVLET_ENGINE_TEST_QWEN35_UPSTREAM_RECEIPT` (optional) receives the JSON receipt.
@Suite(.serialized) struct Qwen35UnconvertedUpstreamRow2550Tests {
  init() { MetalLibraryAnchor.register }

  /// Every regular file in the release folder, with its size and modification date.
  static func snapshot(_ directory: URL) -> [String: String] {
    let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
    var files: [String: String] = [:]
    for name in names.sorted() {
      let url = directory.appendingPathComponent(name)
      guard let values = try? url.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey]),
        let size = values.fileSize, let modified = values.contentModificationDate else { continue }
      files[name] = "\(size)@\(Int(modified.timeIntervalSince1970))"
    }
    return files
  }

  /// The release layout: an MLX-converted pack has a `quantization` block and `.scales` tensors next
  /// to each `.weight`; an upstream release keeps full-precision tensors under the Transformers
  /// naming (`model.language_model.*`, `model.visual.*`, `mtp.*`).
  static func layout(_ directory: URL) throws -> [String: Any] {
    let index = try #require(try JSONSerialization.jsonObject(
      with: Data(contentsOf: directory.appendingPathComponent("model.safetensors.index.json"))) as? [String: Any])
    let map = try #require(index["weight_map"] as? [String: String])
    let names = Array(map.keys)
    let config = try #require(try JSONSerialization.jsonObject(
      with: Data(contentsOf: directory.appendingPathComponent("config.json"))) as? [String: Any])
    return [
      "tensors": names.count,
      "shards": Set(map.values).count,
      "quantizationBlock": config["quantization"] != nil,
      "upstreamQuantizationConfig": config["quantization_config"] != nil,
      "transformersNames": names.filter { $0.hasPrefix("model.language_model.") }.count,
      "visionNames": names.filter { $0.hasPrefix("model.visual.") }.count,
      "mtpNames": names.filter { $0.hasPrefix("mtp.") }.count,
      "mlxScaleTensors": names.filter { $0.hasSuffix(".scales") }.count,
      "modelType": config["model_type"] as? String ?? "",
      "architecture": (config["architectures"] as? [String])?.first ?? "",
    ]
  }

  @Test func upstreamReleaseFolderLoadsAndGeneratesWithoutAConversionStep() async throws {
    let environment = ProcessInfo.processInfo.environment
    guard let folder = environment["ORVLET_ENGINE_TEST_QWEN35_UPSTREAM_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_QWEN35_UPSTREAM_FOLDER")
      return
    }
    let directory = URL(fileURLWithPath: folder, isDirectory: true)
    var receipt: [String: Any] = ["folder": folder]
    let before = Self.snapshot(directory)
    receipt["layout"] = try Self.layout(directory)

    // The premise of the row: this folder is not an MLX conversion.
    let layout = try #require(receipt["layout"] as? [String: Any])
    #expect(layout["quantizationBlock"] as? Bool == false, "the fixture is an MLX-converted pack, not an upstream release")
    #expect(layout["mlxScaleTensors"] as? Int == 0, "the fixture carries MLX quantization scales")
    #expect((layout["transformersNames"] as? Int ?? 0) > 0, "the fixture has no Transformers-named language weights")

    let home = FileManager.default.temporaryDirectory
      .appendingPathComponent("row2550-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
    var options = EngineOptions()
    options.home = home.path
    options.idleUnloadSeconds = 0
    options.libraryFolders = [.init(id: "qwen35-upstream", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    do {
      let target = try #require(await host.models().first { $0.libraryFolderId == "qwen35-upstream" })
      // The catalog admits the folder as a chat model before any weight is mapped.
      receipt["catalog"] = [
        "id": target.id, "format": target.format, "kind": target.kind,
        "readiness": target.readiness, "capabilities": target.capabilities ?? [],
        "contextTokens": target.contextTokens ?? 0, "sizeBytes": target.sizeBytes,
        "quantization": target.quantization ?? "",
      ]
      #expect(target.kind == "chat", "the upstream release is not admitted as a chat model: \(target.readiness)")
      let loaded = try await host.load(target.id)
      receipt["load"] = [
        "model": loaded.model?.id ?? "",
        "format": loaded.model?.format ?? "",
        "weightsBytes": loaded.model?.weightsBytes ?? 0,
        "context": loaded.model?.contextTokens ?? 0,
      ]

      var request = LocalInferenceRequest(messages: [
        .init(role: .user, content: "Name the three primary colors in one short sentence."),
      ], tools: [], toolChoice: .none, parallelTools: false, maxTokens: 48, temperature: 0)
      request.thinking = false
      let reply = try await host.complete(model: target.id, request: request)
      receipt["reply"] = [
        "text": reply.text,
        "outputTokens": reply.outputTokens,
        "finishReason": reply.finishReason,
      ]
      #expect(!reply.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, "the upstream checkpoint produced no text")
      #expect(reply.outputTokens > 0)
      _ = try await host.unload()
      await host.shutdown()

      // In-memory conversion: the release folder is byte-for-byte untouched, and the engine home
      // holds no converted copy of the weights.
      let after = Self.snapshot(directory)
      receipt["folderUnchanged"] = after == before
      #expect(after == before, "the load wrote into the upstream release folder")
      let homeFiles = (try? FileManager.default.subpathsOfDirectory(atPath: home.path)) ?? []
      let converted = homeFiles.filter { $0.hasSuffix(".safetensors") }
      receipt["homeWeightFiles"] = converted
      #expect(converted.isEmpty, "the load wrote converted weights into the engine home")

      if let path = environment["ORVLET_ENGINE_TEST_QWEN35_UPSTREAM_RECEIPT"] {
        try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
          .write(to: URL(fileURLWithPath: path))
      }
    } catch {
      await host.shutdown()
      receipt["error"] = String(describing: error)
      if let path = environment["ORVLET_ENGINE_TEST_QWEN35_UPSTREAM_RECEIPT"] {
        try? JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
          .write(to: URL(fileURLWithPath: path))
      }
      throw error
    }
  }
}
