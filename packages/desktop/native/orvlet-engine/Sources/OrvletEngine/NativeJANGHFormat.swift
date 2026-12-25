// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Odd-cubic codebook and lsb-bitstream admission rules follow the JANGH2 format
// contract published by Osaurus (osaurus-ai/vmlx-swift, MIT); see THIRD-PARTY-NOTICES.md.
// Modified by Orvlet: strict header, codebook and safetensors admission before any weight load.

import Foundation

/// JANGH2 (jangtq2 version 2) metadata admission for codebook-packed expert
/// banks. This validates metadata only; it never interprets packed bytes as
/// affine tensors and never registers an architecture.
struct NativeJANGHFormatContract: Sendable {
  enum Rotation: String, Decodable, Sendable {
    case none
    case hadamard32
  }

  struct Codebook: Decodable, Sendable {
    let alpha: Double
    let beta: Double
    let levels: [Double]
  }

  struct Projection: Decodable, Sendable {
    let mode: String
    let bits: Int
    let rotation: Rotation
  }

  private struct Header: Decodable {
    let version: Int
    let packing: String
    let scaleDtype: String
    let codebookFamily: String
    let rotation: Rotation
    let codebooks: [String: Codebook]

    enum CodingKeys: String, CodingKey {
      case version, packing, rotation, codebooks
      case scaleDtype = "scale_dtype"
      case codebookFamily = "codebook_family"
    }
  }

  static let supportedBits: Set<Int> = [2, 3, 4, 6, 8]
  /// Packed words and per-row scales: one scale covers the full reduction axis.
  static let packedSuffix = ".tq2_packed"
  static let scalesSuffix = ".tq2_scales"

  private static func invalid(_ message: String) -> CoreFailure {
    NativeJANGHMetadata.invalid(message)
  }

  let codebooks: [Int: Codebook]
  let projections: [String: Projection]

  static func declaresCustomFormat(configuration: Data, sidecar: Data?) -> Bool {
    guard let root = try? JSONSerialization.jsonObject(with: configuration) as? [String: Any]
    else { return false }
    let sidecarObject =
      sidecar.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
    func customMode(_ value: Any?) -> Bool {
      guard let object = value as? [String: Any] else { return false }
      if object["mode"] as? String == "jangtq2" { return true }
      return object.values.contains { customMode($0) }
    }
    let text = root["text_config"] as? [String: Any]
    let header = root["jangtq"] as? [String: Any]
    return customMode(root["quantization"]) || customMode(root["quantization_config"])
      || customMode(text?["quantization"]) || customMode(text?["quantization_config"])
      || header?["codebook_family"] as? String == "odd-cubic"
      || sidecarObject?["format"] as? String == "jangtq2"
  }

  init(configuration data: Data, sidecar: Data? = nil) throws {
    let root = try NativeJANGHMetadata.object(data)
    if let sidecar {
      let other = try NativeJANGHMetadata.object(sidecar)
      guard other["format"] as? String == "jangtq2",
        NativeJANGHMetadata.sameScalar(other["format_version"], 2),
        let otherHeader = try NativeJANGHMetadata.optionalObject(other, "jangtq")
      else { throw Self.invalid("unsupported or missing JANGH sidecar contract") }
      if let header = try NativeJANGHMetadata.optionalObject(root, "jangtq"),
        try NativeJANGHMetadata.encode(header) != NativeJANGHMetadata.encode(otherHeader)
      {
        throw Self.invalid("conflicting config and sidecar JANGH headers")
      }
      guard other["quantization"] == nil, other["quantization_config"] == nil else {
        throw Self.invalid("sidecar quantization ownership is not supported")
      }
    }
    guard let rawHeader = root["jangtq"] as? [String: Any],
      let quantization = root["quantization"] as? [String: Any]
    else { throw Self.invalid("missing JANGH metadata") }
    let decoder = JSONDecoder()
    let header: Header
    do {
      header = try decoder.decode(
        Header.self, from: JSONSerialization.data(withJSONObject: rawHeader))
    } catch {
      throw Self.invalid("invalid JANGH header metadata")
    }
    guard header.version == 2, header.packing == "lsb-bitstream",
      header.scaleDtype == "float16", header.codebookFamily == "odd-cubic"
    else { throw Self.invalid("unsupported JANGH format contract") }

    var books: [Int: Codebook] = [:]
    for (key, book) in header.codebooks {
      guard let bits = Int(key), String(bits) == key, Self.supportedBits.contains(bits),
        book.alpha.isFinite, book.beta.isFinite, Float(book.alpha).isFinite,
        Float(book.beta).isFinite, book.levels.count == 1 << bits
      else { throw Self.invalid("invalid codebook \(key)") }
      for (index, level) in book.levels.enumerated() {
        let u = Double(index) - Double((1 << bits) - 1) / 2
        let expected = u * (book.alpha + book.beta * u * u)
        // The manifest stores F32-rounded levels and decimal coefficients.
        guard level.isFinite, expected.isFinite, Float(level).isFinite,
          Float(expected).isFinite,
          abs(level - expected) <= max(1, abs(expected)) * 2e-6,
          index == 0 || level > book.levels[index - 1]
        else { throw Self.invalid("inconsistent codebook \(key)") }
      }
      books[bits] = book
    }
    guard !books.isEmpty else { throw Self.invalid("missing JANGH codebooks") }

    var modules: [String: Projection] = [:]
    for (name, raw) in quantization {
      guard let entry = raw as? [String: Any], let mode = entry["mode"] as? String,
        mode == "jangtq2"
      else { continue }
      let projection: Projection
      do {
        projection = try decoder.decode(
          Projection.self, from: JSONSerialization.data(withJSONObject: entry))
      } catch {
        throw Self.invalid("invalid JANGH projection \(name)")
      }
      guard name.contains("."), Self.supportedBits.contains(projection.bits),
        books[projection.bits] != nil,
        ["gate_proj", "up_proj", "down_proj"].contains(
          String(name.split(separator: ".").last ?? ""))
      else { throw Self.invalid("unsupported JANGH projection \(name)") }
      modules[name] = projection
    }
    guard !modules.isEmpty else { throw Self.invalid("no JANGH projections") }
    for name in modules.keys {
      let parent = String(name[..<name.lastIndex(of: ".")!])
      guard let gate = modules[parent + ".gate_proj"],
        let up = modules[parent + ".up_proj"], modules[parent + ".down_proj"] != nil,
        gate.rotation == up.rotation
      else { throw Self.invalid("incomplete or incompatible JANGH expert \(parent)") }
    }
    codebooks = books
    projections = modules
  }

  /// Cross-check loaded bank geometry against architecture dimensions. The
  /// packed bank is `[experts, output, input * bits / 32]` U32 bitstream rows
  /// and the scale bank is `[experts, output]` F16 with one scale per row.
  func validateTensorHeaders(
    module: String, experts: Int, inputDimensions: Int, outputDimensions: Int,
    packedShape: [Int], packedDType: String, scalesShape: [Int], scalesDType: String
  ) throws {
    guard let projection = projections[module], experts > 0,
      inputDimensions > 0, outputDimensions > 0, inputDimensions.isMultiple(of: 32)
    else { throw Self.invalid("invalid JANGH dimensions or module") }
    let width = inputDimensions.multipliedReportingOverflow(by: projection.bits)
    guard !width.overflow, packedDType == "U32", scalesDType == "F16",
      packedShape == [experts, outputDimensions, width.partialValue / 32],
      scalesShape == [experts, outputDimensions]
    else { throw Self.invalid("JANGH tensor header mismatch for \(module)") }
  }
}

enum NativeJANGHMetadata {
  static func object(_ data: Data) throws -> [String: Any] {
    guard data.count <= 16 * 1024 * 1024,
      let object = try JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { throw Self.invalid("invalid or oversized metadata object") }
    return object
  }

  static func optionalObject(_ owner: [String: Any], _ name: String) throws -> [String: Any]? {
    guard let value = owner[name], !(value is NSNull) else { return nil }
    guard let result = value as? [String: Any] else {
      throw Self.invalid("invalid metadata object \(name)")
    }
    return result
  }

  static func sameScalar(_ value: Any?, _ expected: Int) -> Bool {
    if let number = value as? NSNumber { return number.intValue == expected }
    if let text = value as? String { return text == String(expected) || text == "\(expected).0" }
    return false
  }

  static func flatten(_ source: [String: Any]) throws -> [String: Any] {
    var result = source
    if let value = result.removeValue(forKey: "per_tensor") {
      guard let entries = value as? [String: Any] else { throw Self.invalid("invalid per_tensor plan") }
      for (name, entry) in entries {
        guard name.contains("."), entry is [String: Any] else {
          throw Self.invalid("invalid per_tensor module \(name)")
        }
        if let prior = result[name], try encode(["v": prior]) != encode(["v": entry]) {
          throw Self.invalid("contradictory flat and per_tensor module \(name)")
        }
        result[name] = entry
      }
    }
    return result
  }

  static func encode(_ object: [String: Any]) throws -> Data {
    try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
  }

  static func invalid(_ message: String) -> CoreFailure {
    .init(code: "invalid_model", message: message)
  }
}

/// Routed-bank admission for `naive_n05_flash`. Custom banks live at
/// `model.layers.N.mlp.switch_mlp.{gate,up,down}_proj`; anything else claiming
/// the jangtq2 format is refused rather than reinterpreted.
struct NativeNaiveN05JANGHAdmission: Sendable {
  let contract: NativeJANGHFormatContract
  /// Sparse (routed) layers with a custom bank triple.
  let bankLayers: Set<Int>

  init(configuration: Data, sidecar: Data?) throws {
    guard let root = try JSONSerialization.jsonObject(with: configuration) as? [String: Any],
      root["model_type"] as? String == "naive_n05_flash"
    else { throw NativeJANGHMetadata.invalid("JANGH admission requires naive_n05_flash") }
    if let text = root["text_config"] as? [String: Any],
      ["quantization", "quantization_config", "jangtq"].contains(where: {
        text[$0] != nil && !(text[$0] is NSNull)
      })
    {
      throw NativeJANGHMetadata.invalid("nested JANGH metadata ownership is not supported")
    }
    let primary = try NativeJANGHMetadata.optionalObject(root, "quantization")
    let alias = try NativeJANGHMetadata.optionalObject(root, "quantization_config")
    guard primary != nil || alias != nil else {
      throw NativeJANGHMetadata.invalid("missing quantization plan")
    }
    let normalizedPrimary = try primary.map(NativeJANGHMetadata.flatten)
    let normalizedAlias = try alias.map(NativeJANGHMetadata.flatten)
    if let normalizedPrimary, let normalizedAlias,
      try NativeJANGHMetadata.encode(normalizedPrimary)
        != NativeJANGHMetadata.encode(normalizedAlias)
    {
      throw NativeJANGHMetadata.invalid("conflicting quantization aliases")
    }
    contract = try NativeJANGHFormatContract(configuration: configuration, sidecar: sidecar)
    var layers = Set<Int>()
    for name in contract.projections.keys {
      let components = name.split(separator: ".", omittingEmptySubsequences: false)
      guard components.count == 6, components[0] == "model",
        components[1] == "layers", let layer = Int(components[2]), layer >= 0,
        String(layer) == String(components[2]), components[3] == "mlp",
        components[4] == "switch_mlp",
        ["gate_proj", "up_proj", "down_proj"].contains(String(components[5]))
      else {
        throw NativeJANGHMetadata.invalid("unsupported custom routed module path \(name)")
      }
      layers.insert(layer)
    }
    bankLayers = layers
  }
}

/// Routed-bank admission for `qwen4_exp` (Qwen3.8-Flash-Next). Every decoder
/// layer is routed; the converter writes its banks in the bank namespace
/// `model.layers.N.mlp.switch_mlp.{gate,up,down}_proj` while the ordinary
/// trunk tensors keep the bundle's own `language_model.*` namespace (Osaurus
/// vmlx-swift Qwen4ExpJANGHPreparation, MIT). Anything else claiming the
/// jangtq2 format is refused rather than reinterpreted.
struct NativeQwen4ExpJANGHAdmission: Sendable {
  let contract: NativeJANGHFormatContract
  /// Decoder layers with a custom bank triple.
  let bankLayers: Set<Int>

  init(configuration: Data, sidecar: Data?) throws {
    guard let root = try JSONSerialization.jsonObject(with: configuration) as? [String: Any],
      root["model_type"] as? String == "qwen4_exp"
    else { throw NativeJANGHMetadata.invalid("JANGH admission requires qwen4_exp") }
    if let text = root["text_config"] as? [String: Any],
      ["quantization", "quantization_config", "jangtq"].contains(where: {
        text[$0] != nil && !(text[$0] is NSNull)
      })
    {
      throw NativeJANGHMetadata.invalid("nested JANGH metadata ownership is not supported")
    }
    let primary = try NativeJANGHMetadata.optionalObject(root, "quantization")
    let alias = try NativeJANGHMetadata.optionalObject(root, "quantization_config")
    guard primary != nil || alias != nil else {
      throw NativeJANGHMetadata.invalid("missing quantization plan")
    }
    let normalizedPrimary = try primary.map(NativeJANGHMetadata.flatten)
    let normalizedAlias = try alias.map(NativeJANGHMetadata.flatten)
    if let normalizedPrimary, let normalizedAlias,
      try NativeJANGHMetadata.encode(normalizedPrimary)
        != NativeJANGHMetadata.encode(normalizedAlias)
    {
      throw NativeJANGHMetadata.invalid("conflicting quantization aliases")
    }
    contract = try NativeJANGHFormatContract(configuration: configuration, sidecar: sidecar)
    var layers = Set<Int>()
    for name in contract.projections.keys {
      let components = name.split(separator: ".", omittingEmptySubsequences: false)
      guard components.count == 6, components[0] == "model",
        components[1] == "layers", let layer = Int(components[2]), layer >= 0,
        String(layer) == String(components[2]), components[3] == "mlp",
        components[4] == "switch_mlp",
        ["gate_proj", "up_proj", "down_proj"].contains(String(components[5]))
      else {
        throw NativeJANGHMetadata.invalid("unsupported qwen4_exp routed bank path \(name)")
      }
      layers.insert(layer)
    }
    bankLayers = layers
  }
}

/// Routed-bank admission for `glm5_next`. Custom banks live at
/// `model.layers.N.mlp.switch_mlp.{gate,up,down}_proj` and must cover exactly
/// the sparse feed-forward layers; anything else claiming the jangtq2 format is
/// refused rather than reinterpreted (Osaurus vmlx-swift
/// Glm5NextJANGHPreparation, MIT).
struct NativeGlm5NextJANGHAdmission: Sendable {
  let contract: NativeJANGHFormatContract
  /// Layers with a custom bank triple.
  let bankLayers: Set<Int>

  init(configuration: Data, sidecar: Data?) throws {
    guard let root = try JSONSerialization.jsonObject(with: configuration) as? [String: Any],
      root["model_type"] as? String == NativeGlm5NextContract.modelType
    else { throw NativeJANGHMetadata.invalid("JANGH admission requires glm5_next") }
    if let text = root["text_config"] as? [String: Any],
      ["quantization", "quantization_config", "jangtq"].contains(where: {
        text[$0] != nil && !(text[$0] is NSNull)
      })
    {
      throw NativeJANGHMetadata.invalid("nested JANGH metadata ownership is not supported")
    }
    let primary = try NativeJANGHMetadata.optionalObject(root, "quantization")
    let alias = try NativeJANGHMetadata.optionalObject(root, "quantization_config")
    guard primary != nil || alias != nil else {
      throw NativeJANGHMetadata.invalid("missing quantization plan")
    }
    let normalizedPrimary = try primary.map(NativeJANGHMetadata.flatten)
    let normalizedAlias = try alias.map(NativeJANGHMetadata.flatten)
    if let normalizedPrimary, let normalizedAlias,
      try NativeJANGHMetadata.encode(normalizedPrimary)
        != NativeJANGHMetadata.encode(normalizedAlias)
    {
      throw NativeJANGHMetadata.invalid("conflicting quantization aliases")
    }
    contract = try NativeJANGHFormatContract(configuration: configuration, sidecar: sidecar)
    var layers = Set<Int>()
    for name in contract.projections.keys {
      let components = name.split(separator: ".", omittingEmptySubsequences: false)
      guard components.count == 6, components[0] == "model",
        components[1] == "layers", let layer = Int(components[2]), layer >= 0,
        String(layer) == String(components[2]), components[3] == "mlp",
        components[4] == "switch_mlp",
        ["gate_proj", "up_proj", "down_proj"].contains(String(components[5]))
      else {
        throw NativeJANGHMetadata.invalid("unsupported custom routed module path \(name)")
      }
      layers.insert(layer)
    }
    bankLayers = layers
  }
}
