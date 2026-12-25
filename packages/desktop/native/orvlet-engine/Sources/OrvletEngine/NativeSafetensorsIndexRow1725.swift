// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// What a checkpoint's `model.safetensors.index.json` and shard headers say must be resident
/// (row 1725, specs/orvlet-engine.md, "Memory estimates from the safetensors index").
///
/// A shard's file length is not its resident cost: the safetensors layout adds an 8-byte length,
/// a JSON header and alignment padding to every file, and a pack may leave unindexed bytes at the
/// end. The loader maps the file and touches only the tensors' `data_offsets` ranges, so the sum of
/// those ranges is the weight bytes the engine must admit. Counting file lengths over-reserved
/// memory on many-shard packs; counting header ranges keeps the estimate tied to what loads.
struct NativeSafetensorsResidency: Sendable, Equatable {
  /// Payload bytes per shard file name.
  let shards: [String: UInt64]
  /// Indexed tensors counted (including zero-byte placeholders, which add nothing).
  let tensors: Int
  /// Payload bytes belonging to vision-only tensors (`visual.*`, `vision_tower.*`, `vision_model.*`,
  /// multimodal projectors, etc.) that a text-only (`loader == .language`) load skips.
  let visionBytes: UInt64

  init(shards: [String: UInt64], tensors: Int, visionBytes: UInt64 = 0) {
    self.shards = shards
    self.tensors = tensors
    self.visionBytes = visionBytes
  }

  /// Every shard's payload bytes.
  var totalBytes: UInt64 { shards.values.reduce(0, +) }
  /// Payload bytes excluding vision-only tensors.
  var textOnlyBytes: UInt64 { totalBytes > visionBytes ? totalBytes - visionBytes : 0 }
}

enum NativeSafetensorsIndex {
  /// Tensor name prefixes owned exclusively by a multimodal checkpoint's vision tower / projector.
  static let visionTensorPrefixes = [
    "visual.", "model.visual.",
    "vision.", "model.vision.",
    "vision_tower.", "model.vision_tower.",
    "vision_model.", "model.vision_model.",
    "sam_model.", "model.sam_model.",
    "projector.", "model.projector.",
    "mlp1.", "model.mlp1.",
    "multi_modal_projector.", "model.multi_modal_projector.",
    "mm_projector.", "model.mm_projector.",
    "embed_vision.", "model.embed_vision.",
    "vision_embedder.", "model.vision_embedder.",
  ]

  static let visionTensorExactNames: Set<String> = [
    "image_newline", "model.image_newline",
    "view_separator", "view_seperator", "model.view_seperator",
    "tile_indicators", "model.tile_indicators",
  ]

  static func isVisionTensor(_ name: String) -> Bool {
    visionTensorPrefixes.contains(where: name.hasPrefix) || visionTensorExactNames.contains(name)
  }

  /// Accepts a plain `.safetensors` filename or a safe relative subdirectory path inside the
  /// checkpoint folder (such as `optiq/optiq_vision.safetensors`); refuses path traversal,
  /// absolute paths, backslashes and empty segments.
  static func isSafeShardPath(_ shard: String) -> Bool {
    guard !shard.isEmpty, !shard.hasPrefix("/"), !shard.hasSuffix("/"),
      !shard.contains("\\"), shard.hasSuffix(".safetensors")
    else { return false }
    let parts = shard.split(separator: "/", omittingEmptySubsequences: false)
    return !parts.isEmpty && parts.allSatisfy { HubModelFiles.safeComponent(String($0)) }
  }

  /// Reads the index and every shard header. Nil when the folder has no safetensors index, which
  /// keeps the existing file-length estimate for single-file and non-MLX checkpoints.
  static func residency(directory: URL) -> NativeSafetensorsResidency? {
    try? inspect(directory: directory)
  }

  /// Payload bytes of vision-only tensors in top-level `.safetensors` files when a checkpoint has
  /// no `model.safetensors.index.json` (single-file multimodal checkpoints). Reads headers only.
  static func unindexedVisionBytes(directory: URL) -> UInt64 {
    let names = ((try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? [])
      .filter { $0.hasSuffix(".safetensors") }.sorted()
    var total: UInt64 = 0
    for name in names {
      guard let headers = try? shardHeaders(directory: directory, file: name) else { continue }
      for (tensor, header) in headers where tensor != "__metadata__" && isVisionTensor(tensor) {
        guard let entry = header as? [String: Any], let offsets = entry["data_offsets"] as? [Int],
          offsets.count == 2, offsets[0] >= 0, offsets[1] >= offsets[0]
        else { continue }
        let (next, overflow) = total.addingReportingOverflow(UInt64(offsets[1] - offsets[0]))
        if overflow { return total }
        total = next
      }
    }
    return total
  }

  /// The same reading, with the reason it failed. A present but malformed index is a load problem,
  /// not a reason to fall back silently; callers that admit memory use `residency` and keep the
  /// file-length estimate only when the index is absent.
  static func inspect(directory: URL) throws -> NativeSafetensorsResidency? {
    let indexURL = directory.appendingPathComponent("model.safetensors.index.json")
    guard let indexData = try? Data(contentsOf: indexURL) else { return nil }
    guard indexData.count <= 64 * 1024 * 1024,
      let root = try? JSONSerialization.jsonObject(with: indexData) as? [String: Any],
      let weightMap = root["weight_map"] as? [String: String], !weightMap.isEmpty
    else { throw invalid("model.safetensors.index.json has no weight map.") }
    // An index that names shards the folder does not hold, beside a whole `model-NNNNN-of-MMMMM` set (the bf16 index some
    // 4-bit conversions kept; row 2911), is not this checkpoint's index: the loader reads the shards it finds, and the
    // admission keeps the file-length estimate.
    if Set(weightMap.values).contains(where: { !FileManager.default.fileExists(atPath: directory.appendingPathComponent($0).path) }),
      HubModelFiles.indexIsStale(directory) { return nil }
    var tensorsByShard: [String: [String]] = [:]
    for (tensor, shard) in weightMap {
      guard isSafeShardPath(shard)
      else { throw invalid("The safetensors index names an invalid shard \(shard).") }
      tensorsByShard[shard, default: []].append(tensor)
    }
    var shards: [String: UInt64] = [:]
    var visionBytes: UInt64 = 0
    var seen = Set<String>()
    for shard in tensorsByShard.keys.sorted() {
      let headers = try shardHeaders(directory: directory, file: shard)
      var bytes: UInt64 = 0
      for (tensor, header) in headers where tensor != "__metadata__" {
        guard let entry = header as? [String: Any], let offsets = entry["data_offsets"] as? [Int],
          offsets.count == 2, offsets[0] >= 0, offsets[1] >= offsets[0]
        else { throw invalid("Shard \(shard) has an invalid tensor entry.") }
        let tensorBytes = UInt64(offsets[1] - offsets[0])
        let (next, overflow) = bytes.addingReportingOverflow(tensorBytes)
        guard !overflow else { throw invalid("The checkpoint's weight bytes overflow.") }
        bytes = next
        if isVisionTensor(tensor) {
          let (nextVision, visionOverflow) = visionBytes.addingReportingOverflow(tensorBytes)
          guard !visionOverflow else { throw invalid("The checkpoint's vision weight bytes overflow.") }
          visionBytes = nextVision
        }
      }
      for tensor in tensorsByShard[shard]! where headers[tensor] == nil {
        throw invalid("The index names \(tensor), which shard \(shard) does not hold.")
      }
      for tensor in tensorsByShard[shard]! where !seen.insert(tensor).inserted {
        throw invalid("The safetensors index names \(tensor) twice.")
      }
      shards[shard] = bytes
    }
    return NativeSafetensorsResidency(shards: shards, tensors: weightMap.count, visionBytes: visionBytes)
  }

  /// One shard's header JSON, validated for length and overlap. Only the header is read.
  static func shardHeaders(directory: URL, file: String) throws -> [String: Any] {
    let url = directory.appendingPathComponent(file)
    guard let handle = try? FileHandle(forReadingFrom: url) else {
      throw invalid("The safetensors shard \(file) is missing.")
    }
    defer { try? handle.close() }
    let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    let prefix = handle.readData(ofLength: 8)
    guard prefix.count == 8 else { throw invalid("The safetensors shard \(file) is truncated.") }
    let length = prefix.withUnsafeBytes { $0.load(as: UInt64.self).littleEndian }
    guard length >= 2, length <= 64 * 1024 * 1024, Int(length) <= size else {
      throw invalid("The safetensors shard \(file) has an invalid header length.")
    }
    let json = handle.readData(ofLength: Int(length))
    guard json.count == Int(length), let object = try? JSONSerialization.jsonObject(with: json) as? [String: Any]
    else { throw invalid("The safetensors shard \(file) has an invalid header.") }
    var ranges: [(Int, Int)] = []
    for (name, value) in object where name != "__metadata__" {
      guard let entry = value as? [String: Any], entry["dtype"] is String, entry["shape"] is [Int],
        let offsets = entry["data_offsets"] as? [Int], offsets.count == 2,
        offsets[0] >= 0, offsets[1] >= offsets[0]
      else { throw invalid("The safetensors shard \(file) has an invalid tensor entry.") }
      if offsets[1] > offsets[0] { ranges.append((offsets[0], offsets[1])) }
    }
    ranges.sort { $0.0 < $1.0 }
    for index in 1..<max(1, ranges.count) where ranges[index - 1].1 > ranges[index].0 {
      throw invalid("The safetensors shard \(file) has overlapping tensor ranges.")
    }
    return object
  }

  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }
}
