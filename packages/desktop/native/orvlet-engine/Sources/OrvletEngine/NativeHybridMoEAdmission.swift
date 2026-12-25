// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2358: hybrid MoE admission, independent of MLX
// (specs/orvlet-engine-hybrid-moe-lookaside.md, §1).
//
// Reading `hybrid_moe.json`, hashing the checkpoint's safetensors index and validating the manifest
// against the index's tensor names is metadata-only work. It lives here so the row 2358 harness can
// execute it (and its refusals) without a GPU; the MLX loader consumes the admitted value.

import CryptoKit
import Foundation

/// An admitted hybrid manifest plus the checkpoint metadata it was checked against.
struct NativeHybridMoEAdmission: Sendable, Equatable {
  static let manifestFileName = "hybrid_moe.json"
  /// A manifest is metadata; a file larger than this is not one.
  static let maximumManifestBytes = 4 << 20
  static let indexFileName = "model.safetensors.index.json"

  let manifest: NativeHybridMoEManifest
  /// Hash of the checkpoint's `model.safetensors.index.json`, when the folder has one.
  let sourceIndexSHA256: String?
  /// Every tensor name the checkpoint's index lists (or its single shard's header).
  let tensorNames: [String]

  enum AdmissionError: Error, LocalizedError, Equatable {
    case manifestTooLarge(Int)
    case manifestUnreadable(String)
    case configExpertCount(declared: Int, kept: Int)

    var errorDescription: String? {
      switch self {
      case .manifestTooLarge(let bytes):
        return "hybrid_moe.json is \(bytes) bytes; a manifest must stay under \(NativeHybridMoEAdmission.maximumManifestBytes)."
      case .manifestUnreadable(let reason):
        return "hybrid_moe.json could not be read: \(reason)"
      case .configExpertCount(let declared, let kept):
        return "This checkpoint's config declares \(declared) routed experts but hybrid_moe.json keeps \(kept). A pruned checkpoint must ship a config whose expert count is the kept set; re-run the prune's config step."
      }
    }
  }

  /// Every layer the manifest keeps experts for, sorted.
  var layers: [Int] { manifest.tensorLayerIndices(tensorNames).sorted() }

  var prune: NativeHybridMoEPrune { NativeHybridMoEPrune(manifest: manifest) }

  /// Reads and validates `hybrid_moe.json` in `directory`. Returns nil when the folder carries no
  /// manifest, which is the ordinary resident-load path. Throws when a manifest is present but
  /// malformed, names missing experts, or pins a different source index.
  static func admit(directory: URL, config: [String: Any]? = nil) throws -> NativeHybridMoEAdmission? {
    let manifestURL = directory.appendingPathComponent(manifestFileName)
    guard FileManager.default.fileExists(atPath: manifestURL.path) else { return nil }
    let size = (try? manifestURL.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    guard size > 0, size <= maximumManifestBytes else {
      throw AdmissionError.manifestTooLarge(size)
    }
    let data: Data
    do {
      data = try Data(contentsOf: manifestURL, options: .mappedIfSafe)
    } catch {
      throw AdmissionError.manifestUnreadable(error.localizedDescription)
    }
    let names = try tensorNames(in: directory)
    let indexURL = directory.appendingPathComponent(indexFileName)
    let indexHash = FileManager.default.fileExists(atPath: indexURL.path)
      ? try sha256(of: indexURL) : nil
    let manifest = try NativeHybridMoEManifest.load(
      data: data, tensorNames: names, sourceIndexSHA256: indexHash)
    if let declared = declaredExpertCount(config) {
      guard declared == manifest.keptExperts.count else {
        throw AdmissionError.configExpertCount(declared: declared, kept: manifest.keptExperts.count)
      }
    }
    return Self(manifest: manifest, sourceIndexSHA256: indexHash, tensorNames: names)
  }

  /// The expert count a checkpoint's `config.json` declares, if it declares one. A pruned checkpoint
  /// must build a model with exactly the kept experts, so a config that still says 128 with a
  /// manifest that keeps 56 is refused instead of constructing the wrong model.
  static func declaredExpertCount(_ config: [String: Any]?) -> Int? {
    guard let config else { return nil }
    let text = config["text_config"] as? [String: Any]
    for key in ["num_local_experts", "num_experts", "n_routed_experts", "moe_num_experts"] {
      if let value = (text?[key] ?? config[key]) as? Int, value > 1 { return value }
    }
    return nil
  }

  /// Tensor names in index order: the safetensors index's `weight_map` keys, or a single shard's
  /// header when the folder has no index.
  static func tensorNames(in directory: URL) throws -> [String] {
    let indexURL = directory.appendingPathComponent(indexFileName)
    if let data = try? Data(contentsOf: indexURL),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let map = root["weight_map"] as? [String: String]
    {
      return map.keys.sorted()
    }
    let shards = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil))?
      .filter { $0.pathExtension == "safetensors" }.sorted { $0.lastPathComponent < $1.lastPathComponent }
      ?? []
    guard shards.count == 1, let shard = shards.first else {
      throw AdmissionError.manifestUnreadable(
        "the folder has no model.safetensors.index.json and no single safetensors shard")
    }
    return try safetensorsNames(at: shard)
  }

  /// Header names of one safetensors shard, bounded like every other metadata read in the engine.
  static func safetensorsNames(at url: URL) throws -> [String] {
    let handle: FileHandle
    do { handle = try FileHandle(forReadingFrom: url) } catch {
      throw AdmissionError.manifestUnreadable("\(url.lastPathComponent) cannot be opened")
    }
    defer { try? handle.close() }
    let prefix = handle.readData(ofLength: 8)
    guard prefix.count == 8 else { throw AdmissionError.manifestUnreadable("truncated safetensors header") }
    var length: UInt64 = 0
    for (offset, byte) in prefix.enumerated() { length |= UInt64(byte) << (8 * UInt64(offset)) }
    guard length > 0, length <= 100_000_000,
      let data = try? handle.read(upToCount: Int(length)), data.count == Int(length),
      let header = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { throw AdmissionError.manifestUnreadable("invalid safetensors header") }
    return header.keys.filter { $0 != "__metadata__" }.sorted()
  }

  static func sha256(of url: URL) throws -> String {
    var hasher = SHA256()
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    while let chunk = try handle.read(upToCount: 16 * 1024 * 1024), !chunk.isEmpty {
      hasher.update(data: chunk)
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }
}

extension NativeHybridMoEManifest {
  /// The layers that actually ship routed experts (from the tensor names), so the plan never asks a
  /// dense layer for experts it cannot have.
  func tensorLayerIndices(_ names: [String]) -> [Int] {
    Self.layerIndices(in: names).filter { !Self.expertIndices(in: names, layer: $0).isEmpty }
  }
}
