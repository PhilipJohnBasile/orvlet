// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Re-quantizes the routed experts of a published Flint INT4 build to 2 or 3 bits (rows 2124 and 2220,
// specs/orvlet-engine-flint-low-bit-experts-rows-2124-2220.md). Dequantizes each stacked expert tensor in
// float32, refits with `FlintMSEGroupQuantizer`, preserves the source scale/bias dtype, and writes 16-byte
// aligned safetensors shards so Orvlet's alignment-aware mmap loader maps every tensor zero-copy.
// Every other tensor is copied unchanged; the loader reads the new widths from `mlx_export.routed_expert_bits`.

import Foundation
import MLX

enum FlintExpertRequantizer {
  static let supportedBits = [2, 3, 4]

  struct Receipt: Codable, Sendable, Equatable {
    let sourceBits: Int
    let expertBits: Int
    let groupSize: Int
    let requantizedTensors: Int
    let copiedTensors: Int
    let sourceBytes: Int64
    let outputBytes: Int64
    let milliseconds: Int
  }

  /// Routed expert weights are the stacked `switch_mlp` projections; shared experts and attention keep their width.
  static func isRoutedExpertWeight(_ key: String) -> Bool { key.contains(".mlp.switch_mlp.") && key.hasSuffix(".weight") }

  static func convert(input: URL, output: URL, bits: Int) throws -> Receipt {
    let started = Date()
    guard supportedBits.contains(bits) else {
      throw CoreFailure(code: "invalid_input", message: "Flint routed experts requantize to 2 or 3 bits.")
    }
    let fileManager = FileManager.default
    guard !fileManager.fileExists(atPath: output.path) else {
      throw CoreFailure(code: "invalid_input", message: "\(output.path) already exists; choose another name.")
    }
    guard output.standardizedFileURL != input.standardizedFileURL, !output.standardizedFileURL.path.hasPrefix(input.standardizedFileURL.path + "/") else {
      throw CoreFailure(code: "invalid_input", message: "The output must be a new folder outside the input.")
    }
    let configData = try Data(contentsOf: input.appendingPathComponent("config.json"))
    guard var config = try JSONSerialization.jsonObject(with: configData) as? [String: Any], config["model_type"] as? String == "flint",
      let quantization = config["quantization"] as? [String: Any], let sourceBits = quantization["bits"] as? Int,
      let group = quantization["group_size"] as? Int else {
      throw CoreFailure(code: "invalid_model", message: "The source must be a Flint MLX build with a quantization block.")
    }
    var export = config["mlx_export"] as? [String: Any] ?? [:]
    let routed = export["routed_expert_bits"] as? Int ?? sourceBits
    guard routed >= bits else {
      throw CoreFailure(code: "invalid_input", message: "The source experts are already \(routed)-bit; requantizing needs a wider source.")
    }
    let staging = URL(fileURLWithPath: output.path + ".partial", isDirectory: true)
    try? fileManager.removeItem(at: staging)
    try fileManager.createDirectory(at: staging, withIntermediateDirectories: true)
    do {
      var requantized = 0, copied = 0
      var perPath: [String: Any] = [:]
      var sourceBytes: Int64 = 0, outputBytes: Int64 = 0
      for name in try fileManager.contentsOfDirectory(atPath: input.path).sorted() where !name.hasPrefix(".") {
        let from = input.appendingPathComponent(name), to = staging.appendingPathComponent(name)
        guard name.hasSuffix(".safetensors") else {
          // The checksum manifest and prior requantize receipt describe the source weights, not the new build.
          if name != "config.json", name != "flint-int4.json", name != "flint-requantized.json" {
            try fileManager.copyItem(at: from, to: to)
          }
          continue
        }
        sourceBytes += ((try fileManager.attributesOfItem(atPath: from.path))[.size] as? NSNumber)?.int64Value ?? 0
        var tensors = try MLX.loadArrays(url: from)
        var written: [String: MLXArray] = [:]
        let names = tensors.keys.sorted()
        let routedPaths = Set(names.filter(isRoutedExpertWeight).map { String($0.dropLast(".weight".count)) })
        for key in names {
          guard let value = tensors[key] else { continue }
          let path = String(key.dropLast(".weight".count))
          if isRoutedExpertWeight(key), let scales = tensors[path + ".scales"], let biases = tensors[path + ".biases"] {
            let packed = value.dtype == .uint8 ? value.view(dtype: .uint32) : value
            let float = dequantized(packed, scales: scales, biases: biases, groupSize: group, bits: routed, dtype: .float32)
            // Flint's scales follow the MSE rule; MLX's min/max grid would misalign them even 4-to-4.
            let mse = FlintMSEGroupQuantizer.quantize(float, groupSize: group, bits: bits, parameterDType: scales.dtype)
            let (q, s, b) = (mse.packed, mse.scales, mse.biases.asType(biases.dtype))
            eval(q, s, b)
            written[key] = q; written[path + ".scales"] = s; written[path + ".biases"] = b
            requantized += 1
            perPath[path] = ["bits": bits, "group_size": group]
          } else if (key.hasSuffix(".scales") || key.hasSuffix(".biases")),
            routedPaths.contains(String(key.dropLast(key.hasSuffix(".scales") ? ".scales".count : ".biases".count))) {
            continue
          } else {
            written[key] = value
            copied += 1
          }
        }
        let target = to
        try saveAlignedSafetensors(arrays: written, metadata: ["format": "mlx"], url: target)
        outputBytes += ((try fileManager.attributesOfItem(atPath: target.path))[.size] as? NSNumber)?.int64Value ?? 0
        written.removeAll(); tensors.removeAll()
        Memory.clearCache()
      }
      export["routed_expert_bits"] = bits
      config["mlx_export"] = export
      // The loader's generic path applies the top-level width to any module the config does not name, so each
      // requantized module is named with its own width.
      var declared = quantization
      for (path, width) in perPath { declared[path] = width }
      config["quantization"] = declared
      config["quantization_config"] = declared
      try JSONSerialization.data(withJSONObject: config, options: [.prettyPrinted, .sortedKeys]).write(to: staging.appendingPathComponent("config.json"))
      let receipt = Receipt(sourceBits: routed, expertBits: bits, groupSize: group, requantizedTensors: requantized,
        copiedTensors: copied, sourceBytes: sourceBytes, outputBytes: outputBytes,
        milliseconds: Int((Date().timeIntervalSince(started) * 1000).rounded()))
      try JSONEncoder().encode(receipt).write(to: staging.appendingPathComponent("flint-requantized.json"))
      try fileManager.moveItem(at: staging, to: output)
      return receipt
    } catch {
      try? fileManager.removeItem(at: staging)
      throw error
    }
  }

  private static func safetensorsType(_ dtype: DType) -> (tag: String, itemSize: Int)? {
    switch dtype {
    case .bool: return ("BOOL", 1)
    case .uint8: return ("U8", 1)
    case .int8: return ("I8", 1)
    case .uint16: return ("U16", 2)
    case .int16: return ("I16", 2)
    case .float16: return ("F16", 2)
    case .bfloat16: return ("BF16", 2)
    case .uint32: return ("U32", 4)
    case .int32: return ("I32", 4)
    case .float32: return ("F32", 4)
    case .uint64: return ("U64", 8)
    case .int64: return ("I64", 8)
    case .float64: return ("F64", 8)
    default: return nil
    }
  }

  /// Writes a safetensors shard whose data section begins on a 16-byte boundary and whose tensors
  /// are ordered by descending element size (8 -> 4 -> 2 -> 1, then key). Every tensor's file offset
  /// is then a multiple of its element size, so Orvlet's alignment-aware mmap loader maps every tensor
  /// zero-copy instead of copying misaligned U32 expert weights into heap memory.
  static func saveAlignedSafetensors(arrays: [String: MLXArray], metadata: [String: String], url: URL) throws {
    var entries: [(key: String, array: MLXArray, tag: String, itemSize: Int)] = []
    entries.reserveCapacity(arrays.count)
    for (key, value) in arrays {
      guard let info = safetensorsType(value.dtype) else {
        try MLX.save(arrays: arrays, metadata: metadata, url: url)
        return
      }
      entries.append((key, value, info.tag, info.itemSize))
    }
    entries.sort { lhs, rhs in
      if lhs.itemSize != rhs.itemSize { return lhs.itemSize > rhs.itemSize }
      return lhs.key < rhs.key
    }
    var header: [String: Any] = ["__metadata__": metadata]
    var offset: UInt64 = 0
    for entry in entries {
      let bytes = UInt64(entry.array.nbytes)
      header[entry.key] = [
        "dtype": entry.tag,
        "shape": entry.array.shape,
        "data_offsets": [offset, offset + bytes],
      ] as [String: Any]
      offset += bytes
    }
    var headerBytes = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys, .withoutEscapingSlashes])
    let pad = (16 - ((8 + headerBytes.count) % 16)) % 16
    if pad > 0 { headerBytes.append(contentsOf: repeatElement(UInt8(0x20), count: pad)) }
    var lengthLE = UInt64(headerBytes.count).littleEndian
    let prefix = Data(bytes: &lengthLE, count: 8)
    guard FileManager.default.createFile(atPath: url.path, contents: nil) else {
      throw CoreFailure(code: "io_error", message: "Could not create safetensors file at \(url.path).")
    }
    let handle = try FileHandle(forWritingTo: url)
    defer { try? handle.close() }
    try handle.write(contentsOf: prefix)
    try handle.write(contentsOf: headerBytes)
    let chunkBytes = 64 << 20
    for entry in entries where entry.array.nbytes > 0 {
      try autoreleasepool {
        let ready = contiguous(entry.array)
        eval(ready)
        let raw = ready.asData(access: .noCopyIfContiguous)
        guard raw.data.count == ready.nbytes else {
          throw CoreFailure(code: "io_error", message: "Safetensors byte count mismatch for \(entry.key).")
        }
        try withExtendedLifetime(ready) {
          let base = raw.data.startIndex
          var cursor = 0
          while cursor < raw.data.count {
            let end = min(raw.data.count, cursor + chunkBytes)
            try handle.write(contentsOf: raw.data[(base + cursor)..<(base + end)])
            cursor = end
          }
        }
      }
    }
  }
}
