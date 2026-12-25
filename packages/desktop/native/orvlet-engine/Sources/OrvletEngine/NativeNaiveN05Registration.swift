// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLLM
import MLXLMCommon

/// One registration task completes before callers query the shared MLX registry
/// or load a model. Construction validates the architecture contract; directory
/// admission (`NativeNaiveN05Preflight`) validates the packed banks before the
/// loader allocates them.
enum NativeNaiveN05ArchitectureRegistration {
  private static let registration = Task {
    await LLMTypeRegistry.shared.registerModelType("naive_n05_flash") { data in
      // Unpatched checkouts cannot decode JANGH2 packs at all; refuse loudly.
      precondition(orvletJANGHOwnedQuantizationRevision == 1)
      let contract = try NativeNaiveN05Contract(data: data)
      guard NativeJANGHFormatContract.declaresCustomFormat(configuration: data, sidecar: nil)
      else { return try NativeNaiveN05FlashModel(contract) }
      let admission = try NativeNaiveN05JANGHAdmission(configuration: data, sidecar: nil)
      let routed = Set(contract.routedLayers.indices.filter { contract.routedLayers[$0] })
      guard admission.bankLayers == routed else {
        throw NativeJANGHMetadata.invalid(
          "JANGH custom banks do not cover the Naive-N0.5 routed layers")
      }
      let banks = admission.contract
      return try NativeNaiveN05FlashModel(contract) { layer, config in
        try NativeJANGHExperts(contract: banks, layer: layer, config: config)
      }
    }
  }

  static func register() async { await registration.value }
}

/// Metadata-only JANGH2 bank admission for a model directory: safetensors
/// headers are cross-checked against the architecture contract before any
/// weight byte is loaded or expanded. A violation is a load error, not a
/// reinterpretation.
enum NativeNaiveN05Preflight {
  static func inspect(directory: URL) throws {
    let configURL = directory.appendingPathComponent("config.json")
    guard let data = try? Data(contentsOf: configURL),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      root["model_type"] as? String == "naive_n05_flash"
    else { return }
    let sidecarURL = directory.appendingPathComponent("jang_config.json")
    let sidecar = FileManager.default.fileExists(atPath: sidecarURL.path)
      ? try Data(contentsOf: sidecarURL) : nil
    guard NativeJANGHFormatContract.declaresCustomFormat(configuration: data, sidecar: sidecar)
    else { return }
    let admission = try NativeNaiveN05JANGHAdmission(
      configuration: data, sidecar: sidecar)
    let contract = try NativeNaiveN05Contract(data: data)
    let routed = Set(contract.routedLayers.indices.filter { contract.routedLayers[$0] })
    guard admission.bankLayers == routed else {
      throw NativeJANGHMetadata.invalid(
        "JANGH custom banks do not cover the Naive-N0.5 routed layers")
    }
    let inventory = try NativeJANGHSafetensorsHeaders(directory: directory)
    for (module, projection) in admission.contract.projections {
      for suffix in [".tq_packed", ".tq_norms", ".weight"] {
        guard inventory.headers[module + suffix] == nil else {
          throw NativeJANGHMetadata.invalid(
            "conflicting JANGH and legacy weight representation for \(module)")
        }
      }
      guard let packed = inventory.headers[module + NativeJANGHFormatContract.packedSuffix],
        let scales = inventory.headers[module + NativeJANGHFormatContract.scalesSuffix]
      else {
        throw NativeJANGHMetadata.invalid("missing indexed JANGH bank \(module)")
      }
      let parts = module.split(separator: ".", omittingEmptySubsequences: false)
      guard parts.count == 6, let layer = Int(parts[2]) else {
        throw NativeJANGHMetadata.invalid("invalid JANGH module path \(module)")
      }
      let isDown = String(parts[5]) == "down_proj"
      let input = isDown ? contract.expertDimensions : contract.hiddenDimensions
      let output = isDown ? contract.hiddenDimensions : contract.expertDimensions
      try admission.contract.validateTensorHeaders(
        module: module, experts: contract.expertCount, inputDimensions: input,
        outputDimensions: output, packedShape: packed.shape, packedDType: packed.dtype,
        scalesShape: scales.shape, scalesDType: scales.dtype)
      _ = projection
      _ = layer
    }
  }
}

/// Safetensors header inventory: names, dtypes and shapes only. Weight bytes
/// are never read here.
struct NativeJANGHSafetensorsHeaders {
  struct Header {
    let dtype: String
    let shape: [Int]
    let start: Int
    let end: Int
  }
  let headers: [String: Header]

  init(directory: URL) throws {
    let indexURL = directory.appendingPathComponent("model.safetensors.index.json")
    guard let indexData = try? Data(contentsOf: indexURL),
      let index = try? JSONSerialization.jsonObject(with: indexData) as? [String: Any],
      let weightMap = index["weight_map"] as? [String: String], !weightMap.isEmpty
    else {
      throw NativeJANGHMetadata.invalid("JANGH banks require model.safetensors.index.json")
    }
    var result: [String: Header] = [:]
    var seenShards = Set<String>()
    for (name, file) in weightMap {
      guard !file.isEmpty, !file.contains("/"), !file.contains("\\"), file.hasSuffix(".safetensors")
      else { throw NativeJANGHMetadata.invalid("invalid JANGH shard name \(file)") }
      if seenShards.insert(file).inserted {
        for (tensor, header) in try Self.shardHeaders(directory: directory, file: file) {
          guard result[tensor] == nil else {
            throw NativeJANGHMetadata.invalid("duplicate safetensors tensor \(tensor)")
          }
          result[tensor] = header
        }
      }
      guard result[name] != nil else {
        throw NativeJANGHMetadata.invalid("indexed tensor \(name) is missing from its shard")
      }
    }
    headers = result
  }

  private static func shardHeaders(directory: URL, file: String) throws -> [String: Header] {
    let url = directory.appendingPathComponent(file)
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    let prefix = handle.readData(ofLength: 8)
    guard prefix.count == 8 else {
      throw NativeJANGHMetadata.invalid("truncated safetensors header in \(file)")
    }
    let length = prefix.withUnsafeBytes { $0.load(as: UInt64.self).littleEndian }
    guard length >= 8, length <= 16 * 1024 * 1024, Int(length) <= size else {
      throw NativeJANGHMetadata.invalid("invalid safetensors header length in \(file)")
    }
    let jsonData = handle.readData(ofLength: Int(length))
    guard jsonData.count == Int(length),
      let root = try? JSONSerialization.jsonObject(with: jsonData) as? [String: Any]
    else {
      throw NativeJANGHMetadata.invalid("invalid safetensors header in \(file)")
    }
    var result: [String: Header] = [:]
    var ranges: [(Int, Int)] = []
    for (name, value) in root where name != "__metadata__" {
      guard let entry = value as? [String: Any], let dtype = entry["dtype"] as? String,
        let shape = entry["shape"] as? [Int],
        let offsets = entry["data_offsets"] as? [Int], offsets.count == 2,
        offsets[0] >= 0, offsets[1] >= offsets[0]
      else {
        throw NativeJANGHMetadata.invalid("invalid safetensors tensor entry \(name)")
      }
      result[name] = Header(dtype: dtype, shape: shape, start: offsets[0], end: offsets[1])
      if offsets[1] > offsets[0] { ranges.append((offsets[0], offsets[1])) }
    }
    ranges.sort { $0.0 < $1.0 }
    for index in 1..<max(1, ranges.count) {
      guard ranges[index - 1].1 <= ranges[index].0 else {
        throw NativeJANGHMetadata.invalid("overlapping safetensors byte ranges in \(file)")
      }
    }
    return result
  }
}
