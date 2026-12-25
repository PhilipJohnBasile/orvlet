// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreFoundation
import Darwin
import Foundation

/// One half-open range of decoder layers, `start <= layer < end`, placed on CPU buffers (row 1275).
struct GGUFLayerRange: Codable, Sendable, Equatable, Hashable {
  let start: Int
  let end: Int
}

/// A tuned layer map's binding to the Mac and the model files it was measured on (row 1275), like
/// `NativeMTPTuningBinding`: on another Mac or after the files change, the preset's map is not used.
struct NativeGGUFTopologyTuningBinding: Codable, Sendable, Equatable {
  let device: String
  let modelIdentity: String
  /// The measured winner; empty when the default all-Metal placement was fastest.
  let cpuLayerRanges: [GGUFLayerRange]
  let measuredAt: String

  var problem: String? {
    guard (1...512).contains(device.utf8.count), !device.contains("\0") else { return "the tuned device is invalid." }
    guard modelIdentity.utf8.count == 64, modelIdentity.allSatisfy({ $0.isHexDigit && !$0.isUppercase }) else {
      return "the tuned model identity is invalid."
    }
    if let problem = GGUFDeviceTopologyV153Row1275.problem(cpuLayerRanges) { return "the tuned layer map is invalid: \(problem)" }
    guard (1...64).contains(measuredAt.utf8.count) else { return "the tuning time is invalid." }
    return nil
  }

  func staleness(device current: String, modelIdentity identity: String) -> String? {
    if device != current { return "device" }
    if modelIdentity != identity { return "model" }
    return nil
  }
}

/// A local, model-adjacent placement map for the GGUF llama.cpp loader (row 1275).
/// Unlisted layers keep the loader's normal Metal placement.
struct GGUFDeviceTopologyV153Row1275: Sendable, Equatable {
  static let maximumFileBytes = 64 * 1024

  let cpuLayerIndices: [UInt32]

  static func layerCount(for model: LocalMLXModel) throws -> Int {
    guard let metadata = model.gguf else {
      throw invalid("The selected model has no inspected GGUF layer geometry.")
    }
    let count = metadata.attentionLayers + metadata.recurrentLayers + metadata.draftLayers
    guard count > 0, count <= 512 else { throw invalid("The selected GGUF has unsupported layer geometry.") }
    return count
  }

  static func sidecarURL(for modelURL: URL) -> URL {
    modelURL.appendingPathExtension("orvlet-topology.json")
  }

  /// Reads an optional sidecar off the caller's executor. A missing file means the legacy
  /// all-Metal mapping; a present but invalid file refuses the load.
  static func loadIfPresent(nextTo modelURL: URL, layerCount: Int) async throws -> Self? {
    try await Task.detached(priority: .utility) {
      try readIfPresent(nextTo: modelURL, layerCount: layerCount)
    }.value
  }

  /// The sidecar's validated raw bytes (regular, non-symlink, at most 64 KiB), or nil when there is
  /// none. The model host compares them with a loaded slot's to decide whether placement changed.
  static func signature(nextTo modelURL: URL) async throws -> Data? {
    try await Task.detached(priority: .utility) { try readBytesIfPresent(nextTo: modelURL) }.value
  }

  static func parse(_ data: Data, layerCount: Int) throws -> Self {
    guard layerCount > 0, layerCount <= 512, data.count > 0, data.count <= maximumFileBytes else {
      throw invalid("The GGUF topology file has unsupported size or model geometry.")
    }
    let root: Any
    do { root = try JSONSerialization.jsonObject(with: data) }
    catch { throw invalid("The GGUF topology file is not valid JSON.") }
    guard let document = root as? [String: Any], Set(document.keys) == ["version", "cpuLayerRanges"],
      integer(document["version"]) == 1, let ranges = document["cpuLayerRanges"] as? [[String: Any]],
      !ranges.isEmpty, ranges.count <= layerCount else {
      throw invalid("The GGUF topology file must contain only version 1 and nonempty cpuLayerRanges.")
    }

    var parsed: [GGUFLayerRange] = []
    for range in ranges {
      guard Set(range.keys) == ["start", "end"], let start = integer(range["start"]), let end = integer(range["end"]) else {
        throw invalid("The GGUF topology file has an invalid, overlapping, unsorted, or out-of-bounds CPU layer range.")
      }
      parsed.append(GGUFLayerRange(start: start, end: end))
    }
    do { return Self(cpuLayerIndices: try indices(parsed, layerCount: layerCount)) }
    catch { throw invalid("The GGUF topology file has an invalid, overlapping, unsorted, or out-of-bounds CPU layer range.") }
  }

  /// Why these ranges can never be a layer map (empty, reversed, unsorted, overlapping or too many), or nil.
  /// An empty list is valid: it names the default all-Metal placement.
  static func problem(_ ranges: [GGUFLayerRange]) -> String? {
    guard ranges.count <= 512 else { return "at most 512 CPU layer ranges are allowed." }
    var previousEnd = 0
    for range in ranges {
      guard range.start >= previousEnd, range.end > range.start, range.end <= 4096 else {
        return "CPU layer ranges must be sorted, non-empty, non-overlapping and below layer 4096."
      }
      previousEnd = range.end
    }
    return nil
  }

  /// The decoder-layer indices of `ranges` for a model with `layerCount` layers.
  static func indices(_ ranges: [GGUFLayerRange], layerCount: Int) throws -> [UInt32] {
    if let problem = problem(ranges) { throw invalid("The GGUF layer map is invalid: \(problem)") }
    guard layerCount > 0, layerCount <= 512, ranges.allSatisfy({ $0.end <= layerCount }) else {
      throw invalid("The GGUF layer map names layers this model does not have.")
    }
    return ranges.flatMap { ($0.start..<$0.end).map { UInt32($0) } }
  }

  private static func readIfPresent(nextTo modelURL: URL, layerCount: Int) throws -> Self? {
    try readBytesIfPresent(nextTo: modelURL).map { try parse($0, layerCount: layerCount) }
  }

  private static func readBytesIfPresent(nextTo modelURL: URL) throws -> Data? {
    let url = sidecarURL(for: modelURL)
    var before = stat()
    let status = url.path.withCString { lstat($0, &before) }
    if status != 0 {
      if errno == ENOENT { return nil }
      throw invalid("The local GGUF topology file could not be inspected.")
    }
    guard (before.st_mode & mode_t(S_IFMT)) == mode_t(S_IFREG), before.st_size > 0,
      before.st_size <= off_t(maximumFileBytes) else {
      throw invalid("The local GGUF topology file must be a regular, non-symlink file no larger than 64 KiB.")
    }

    let data: Data
    do { data = try Data(contentsOf: url, options: .mappedIfSafe) }
    catch { throw invalid("The local GGUF topology file could not be read.") }
    var after = stat()
    guard url.path.withCString({ lstat($0, &after) }) == 0,
      before.st_dev == after.st_dev, before.st_ino == after.st_ino, before.st_size == after.st_size,
      before.st_mtimespec.tv_sec == after.st_mtimespec.tv_sec,
      before.st_mtimespec.tv_nsec == after.st_mtimespec.tv_nsec,
      data.count == Int(before.st_size) else {
      throw invalid("The local GGUF topology file changed while it was being read.")
    }
    return data
  }

  private static func integer(_ value: Any?) -> Int? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    guard Set(["c", "C", "s", "S", "i", "I", "l", "L", "q", "Q"]).contains(String(cString: number.objCType)) else {
      return nil
    }
    let value = number.doubleValue
    guard value.isFinite, value.rounded(.towardZero) == value, value >= 0, value <= Double(Int.max) else { return nil }
    return number.intValue
  }

  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }
}
