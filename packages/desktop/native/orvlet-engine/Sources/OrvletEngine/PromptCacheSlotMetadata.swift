// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The pinned loader expands flattened metadata indices before reconstructing caches.
/// Validate its bounded shape first so a tiny header cannot request a sparse huge array.
enum PromptCacheSlotMetadata {
  static func validate(_ stored: [String: String], tensorShapes: [String: [Int]]) throws {
    var fields: [Int: [Int: String]] = [:], classes: [Int: String] = [:]
    for (key, value) in stored {
      if key.hasPrefix("1.") { continue }
      let parts = key.split(separator: ".", omittingEmptySubsequences: false)
      if parts.count == 3, parts[0] == "0", let layer = index(parts[1]), let field = index(parts[2]) {
        fields[layer, default: [:]][field] = value
      } else if parts.count == 2, parts[0] == "2", let layer = index(parts[1]) {
        classes[layer] = value
      } else { throw invalid() }
    }
    guard !classes.isEmpty, classes.keys.sorted() == Array(0..<classes.count),
      fields.keys.sorted() == classes.keys.sorted() else { throw invalid() }
    var arrays: [Int: [Int: [Int]]] = [:]
    for (name, shape) in tensorShapes {
      let parts = name.split(separator: ".", omittingEmptySubsequences: false)
      guard parts.count == 2, let layer = index(parts[0]), let item = index(parts[1]),
        layer < classes.count else { throw invalid() }
      arrays[layer, default: [:]][item] = shape
    }
    for layer in 0..<classes.count {
      guard let values = fields[layer], values.keys.sorted() == Array(0..<values.count),
        let tagged = classes[layer], tagged.hasPrefix("__mlx_lm_state_v1__:") else { throw invalid() }
      let shapes = arrays[layer, default: [:]]
      guard shapes.keys.sorted() == Array(0..<shapes.count) else { throw invalid() }
      let className = String(tagged.dropFirst("__mlx_lm_state_v1__:".count))
      if className == "ArraysCache" {
        // Model-owned cache carriers (NativeCachePersistenceCodec): only inside a codec snapshot,
        // one dense slot per array. The codec validates each layer's geometry before installing it.
        let count = shapes.count
        guard stored["1." + NativeCachePersistenceCodec.codecKey] == NativeCachePersistenceCodec.version,
          stored["1." + NativeCachePersistenceCodec.layerKeyPrefix + String(layer)] != nil,
          count <= 3 * NativeCachePersistenceCodec.maximumArraysPerLayer,
          values.count == 2, values[0] == String(count),
          values[1] == (0..<count).map(String.init).joined(separator: ",") else { throw invalid() }
        continue
      }
      try validateClass(String(tagged.dropFirst("__mlx_lm_state_v1__:".count)),
        fields: (0..<values.count).map { values[$0]! }, arrays: (0..<shapes.count).map { shapes[$0]! },
        tokens: stored["1.orvlet.tokenCount"].flatMap(Int.init), depth: 0)
    }
  }

  private static func validateClass(_ name: String, fields: [String], arrays: [[Int]], tokens: Int?, depth: Int) throws {
    guard depth <= 32 else { throw invalid() }
    if name != "CacheList" {
      guard arrays.count == 2, arrays.allSatisfy({ $0.count == 4 }),
        Array(arrays[0].prefix(3)) == Array(arrays[1].prefix(3)),
        tokens == nil || arrays[0][2] == tokens else { throw invalid() }
    }
    switch name {
    case "KVCache", "KVCacheSimple":
      guard fields == [""] else { throw invalid() }
    case "RotatingKVCache":
      guard (5...7).contains(fields.count),
        fields.prefix(5).allSatisfy({ Int($0).map { (0...Int(Int32.max)).contains($0) } == true }),
        fields.count < 6 || ["modelNative", "requested"].contains(fields[5]),
        fields.count < 7 || fields[6] == "false" else { throw invalid() }
      let values = fields.prefix(5).map { Int($0)! }, rows = arrays[0][2]
      guard values[0] <= rows, values[1] > rows, (1...256).contains(values[2]),
        values[3] == rows, values[4] == rows else { throw invalid() }
    case "ChunkedKVCache":
      guard fields.count == 2,
        fields[0] == "None" || Int(fields[0]).map({ (1...Int(Int32.max)).contains($0) }) == true,
        Int(fields[1]).map({ (0...arrays[0][2]).contains($0) }) == true else { throw invalid() }
    case "CacheList":
      guard let raw = fields.first, let count = Int(raw), count > 0, count <= fields.count / 3 else { throw invalid() }
      var cursor = 1, arrayCursor = 0
      for _ in 0..<count {
        guard fields.count - cursor >= 3, let arrayCount = Int(fields[cursor + 1]),
          arrayCount >= 0, arrayCount <= arrays.count - arrayCursor,
          let fieldCount = Int(fields[cursor + 2]), fieldCount >= 0,
          fieldCount <= fields.count - cursor - 3 else { throw invalid() }
        let child = fields[cursor]
        cursor += 3
        try validateClass(child, fields: Array(fields[cursor..<(cursor + fieldCount)]),
          arrays: Array(arrays[arrayCursor..<(arrayCursor + arrayCount)]), tokens: tokens, depth: depth + 1)
        cursor += fieldCount; arrayCursor += arrayCount
      }
      guard cursor == fields.count, arrayCursor == arrays.count else { throw invalid() }
    default:
      // Slots are full-precision trimmable caches, never quantized or recurrent state.
      throw invalid()
    }
  }

  private static func index(_ text: Substring) -> Int? {
    guard let value = Int(text), (0..<8192).contains(value), String(value) == String(text) else { return nil }
    return value
  }

  private static func invalid() -> EngineAPIFailure {
    .invalid("The saved slot has invalid or unsupported cache metadata. No cache was replaced.")
  }
}
