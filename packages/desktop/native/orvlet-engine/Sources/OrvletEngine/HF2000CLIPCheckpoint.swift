// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreFoundation
import Foundation

/// Data-only admission for the existing native CLIP graph, before MLX allocates model arrays.
enum HF2000CLIPCheckpoint {
  struct Tower: Sendable {
    let hidden: Int
    let intermediate: Int
    let heads: Int
    let layers: Int

    init(_ object: [String: Any]) throws {
      hidden = try integer(object["hidden_size"], range: 1...4096)
      intermediate = try integer(object["intermediate_size"], range: 1...32_768)
      heads = try integer(object["num_attention_heads"], range: 1...64)
      layers = try integer(object["num_hidden_layers"], range: 1...64)
      let activation = object["hidden_act"] ?? "quick_gelu"
      guard hidden.isMultiple(of: heads),
        let activation = activation as? String, ["quick_gelu", "gelu"].contains(activation),
        let epsilon = number(object["layer_norm_eps"] ?? 1e-5),
        epsilon.doubleValue > 0, Float(epsilon.doubleValue).isFinite,
        Float(epsilon.doubleValue) > 0 else {
        throw invalid("The CLIP transformer geometry, activation or normalization is unsupported.")
      }
    }
  }

  struct Geometry: Sendable {
    let text: Tower
    let vision: Tower
    let vocabulary: Int
    let positions: Int
    let imageSize: Int
    let patchSize: Int
    let projection: Int
    var visionPositions: Int { (imageSize / patchSize) * (imageSize / patchSize) + 1 }

    init(_ config: [String: Any]) throws {
      guard let textConfig = config["text_config"] as? [String: Any],
        let visionConfig = config["vision_config"] as? [String: Any] else {
        throw invalid("CLIP requires its original text and vision configurations.")
      }
      text = try Tower(textConfig)
      vision = try Tower(visionConfig)
      vocabulary = try integer(textConfig["vocab_size"], range: 2...262_144)
      positions = try integer(textConfig["max_position_embeddings"], range: 77...77)
      imageSize = try integer(visionConfig["image_size"], range: 16...1024)
      patchSize = try integer(visionConfig["patch_size"], range: 1...128)
      projection = try integer(config["projection_dim"], range: 1...4096)
      guard imageSize.isMultiple(of: patchSize), visionPositions <= 4097,
        try integer(visionConfig["num_channels"] ?? 3, range: 3...3) == 3 else {
        throw invalid("The CLIP patch geometry or channel count is unsupported.")
      }
    }
  }

  enum TextPooling: Sendable, Equatable {
    case firstMaximumToken
    case firstEndToken(Int)

    func position(in ids: [Int]) throws -> Int {
      guard !ids.isEmpty else { throw invalid("CLIP text pooling needs a non-empty sequence.") }
      switch self {
      case .firstMaximumToken:
        return ids.firstIndex(of: ids.max()!)!
      case .firstEndToken(let end):
        guard let position = ids.firstIndex(of: end) else {
          throw invalid("CLIP text pooling could not find its end token.")
        }
        return position
      }
    }
  }

  static func textPooling(_ config: [String: Any], vocabulary: Int,
    start: Int, end: Int, padding: Int) throws -> TextPooling {
    let bos = try integer(config["bos_token_id"] ?? start, range: 0...(vocabulary - 1))
    let eos = try integer(config["eos_token_id"] ?? end, range: 0...(vocabulary - 1))
    let pad = try integer(config["pad_token_id"] ?? padding, range: 0...(vocabulary - 1))
    if eos == 2 {
      guard bos == 0, pad == 1, vocabulary == 49_408,
        start == 49_406, end == 49_407, padding == end else {
        throw invalid("Legacy CLIP token metadata needs the original complete OpenAI vocabulary.")
      }
      return .firstMaximumToken
    }
    guard bos == start, eos == end else {
      throw invalid("The CLIP text configuration's token IDs do not match its tokenizer.")
    }
    return .firstEndToken(end)
  }

  static func tensors(_ geometry: Geometry, patchChannelsLast: Bool = false) -> [String: [Int]] {
    let g = geometry
    var result: [String: [Int]] = [
      "text_model.embeddings.token_embedding.weight": [g.vocabulary, g.text.hidden],
      "text_model.embeddings.position_embedding.weight": [g.positions, g.text.hidden],
      "vision_model.embeddings.class_embedding": [g.vision.hidden],
      "vision_model.embeddings.patch_embedding.weight": patchChannelsLast
        ? [g.vision.hidden, g.patchSize, g.patchSize, 3]
        : [g.vision.hidden, 3, g.patchSize, g.patchSize],
      "vision_model.embeddings.position_embedding.weight": [g.visionPositions, g.vision.hidden],
      "text_projection.weight": [g.projection, g.text.hidden],
      "visual_projection.weight": [g.projection, g.vision.hidden],
      "logit_scale": [],
    ]
    for (name, tower) in [("text_model", g.text), ("vision_model", g.vision)] {
      for layer in 0..<tower.layers {
        let prefix = "\(name).encoder.layers.\(layer)."
        for projection in ["q_proj", "k_proj", "v_proj", "out_proj"] {
          result[prefix + "self_attn.\(projection).weight"] = [tower.hidden, tower.hidden]
          result[prefix + "self_attn.\(projection).bias"] = [tower.hidden]
        }
        result[prefix + "mlp.fc1.weight"] = [tower.intermediate, tower.hidden]
        result[prefix + "mlp.fc1.bias"] = [tower.intermediate]
        result[prefix + "mlp.fc2.weight"] = [tower.hidden, tower.intermediate]
        result[prefix + "mlp.fc2.bias"] = [tower.hidden]
        for norm in ["layer_norm1", "layer_norm2"] {
          result[prefix + norm + ".weight"] = [tower.hidden]
          result[prefix + norm + ".bias"] = [tower.hidden]
        }
      }
    }
    for norm in ["text_model.final_layer_norm", "vision_model.pre_layrnorm", "vision_model.post_layernorm"] {
      let size = norm.hasPrefix("text_model") ? g.text.hidden : g.vision.hidden
      result[norm + ".weight"] = [size]
      result[norm + ".bias"] = [size]
    }
    return result
  }

  static func validateHeader(_ header: [String: Any], dataBytes: UInt64, geometry: Geometry) throws {
    let patch = (header["vision_model.embeddings.patch_embedding.weight"] as? [String: Any])?["shape"]
    var expected = tensors(geometry, patchChannelsLast:
      (try? shape(patch)) == [geometry.vision.hidden, geometry.patchSize, geometry.patchSize, 3])
    let buffers = positionBuffers(geometry)
    for (name, positions) in buffers where header[name] != nil { expected[name] = [1, positions] }
    guard Set(header.keys.filter { $0 != "__metadata__" }) == Set(expected.keys) else {
      throw invalid("CLIP weights must contain both complete original towers, projections and trained logit scale.")
    }
    var ranges: [(UInt64, UInt64)] = []
    for (name, expectedShape) in expected {
      guard let tensor = header[name] as? [String: Any],
        let dtype = tensor["dtype"] as? String,
        let width = (buffers[name] == nil ? ["F32": 4, "F16": 2, "BF16": 2] : ["I64": 8])[dtype],
        try shape(tensor["shape"]) == expectedShape,
        let rawOffsets = tensor["data_offsets"] as? [Any], rawOffsets.count == 2 else {
        throw invalid("Invalid CLIP tensor shape or data type: \(name).")
      }
      let offsets = try rawOffsets.map(unsigned)
      var size = UInt64(width)
      for dimension in expectedShape {
        let (next, overflow) = size.multipliedReportingOverflow(by: UInt64(dimension))
        guard !overflow else { throw invalid("CLIP tensor size overflow.") }
        size = next
      }
      guard offsets[0] <= offsets[1], offsets[1] <= dataBytes, offsets[1] - offsets[0] == size else {
        throw invalid("Invalid CLIP tensor byte range: \(name).")
      }
      ranges.append((offsets[0], offsets[1]))
    }
    var cursor: UInt64 = 0
    for range in ranges.sorted(by: { $0.0 < $1.0 }) {
      guard range.0 == cursor else { throw invalid("CLIP tensor ranges overlap or leave gaps.") }
      cursor = range.1
    }
    guard cursor == dataBytes else { throw invalid("CLIP weights have unvalidated trailing bytes.") }
  }

  static func inspectWeights(_ url: URL, fileBytes: UInt64, geometry: Geometry) throws {
    let input = try FileHandle(forReadingFrom: url)
    defer { try? input.close() }
    guard let first = try input.read(upToCount: 8), first.count == 8 else {
      throw invalid("Incomplete CLIP safetensors header.")
    }
    let length = first.enumerated().reduce(UInt64(0)) { $0 | UInt64($1.element) << ($1.offset * 8) }
    guard length >= 2, length <= 16 << 20, fileBytes >= 8 + length,
      let bytes = try input.read(upToCount: Int(length)), bytes.count == Int(length),
      let header = try JSONSerialization.jsonObject(with: bytes) as? [String: Any] else {
      throw invalid("Invalid CLIP safetensors header.")
    }
    try validateHeader(header, dataBytes: fileBytes - 8 - length, geometry: geometry)
    for (name, count) in positionBuffers(geometry) where header[name] != nil {
      let tensor = header[name] as! [String: Any]
      let offsets = try (tensor["data_offsets"] as! [Any]).map(unsigned)
      try input.seek(toOffset: 8 + length + offsets[0])
      guard let data = try input.read(upToCount: count * 8), data.count == count * 8 else {
        throw invalid("Incomplete CLIP absolute position buffer.")
      }
      for position in 0..<count {
        let value = (0..<8).reduce(UInt64(0)) { $0 | UInt64(data[position * 8 + $1]) << ($1 * 8) }
        guard value == UInt64(position) else { throw invalid("CLIP position buffers must contain the original absolute sequence.") }
      }
    }
    let scale = header["logit_scale"] as! [String: Any]
    let offsets = try (scale["data_offsets"] as! [Any]).map(unsigned)
    try input.seek(toOffset: 8 + length + offsets[0])
    let width = Int(offsets[1] - offsets[0])
    guard let bytes = try input.read(upToCount: width), bytes.count == width else {
      throw invalid("Incomplete CLIP trained logit scale.")
    }
    let bits = bytes.enumerated().reduce(UInt32(0)) { $0 | UInt32($1.element) << ($1.offset * 8) }
    let value: Float
    switch scale["dtype"] as! String {
    case "F32": value = Float(bitPattern: bits)
    case "F16": value = Float(Float16(bitPattern: UInt16(bits)))
    default: value = Float(bitPattern: bits << 16)
    }
    guard value.isFinite, exp(value).isFinite, exp(value) > 0 else {
      throw invalid("CLIP trained logit scale must produce a finite positive scale.")
    }
  }

  static func positionBuffers(_ geometry: Geometry) -> [String: Int] {
    ["text_model.embeddings.position_ids": geometry.positions,
     "vision_model.embeddings.position_ids": geometry.visionPositions]
  }

  private static func number(_ value: Any) -> NSNumber? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
      number.doubleValue.isFinite else { return nil }
    return number
  }

  private static func integer(_ value: Any?, range: ClosedRange<Int>) throws -> Int {
    guard let value, let number = number(value), let result = Int(exactly: number.doubleValue),
      range.contains(result) else { throw invalid("CLIP geometry and token IDs must be bounded integers.") }
    return result
  }

  private static func unsigned(_ value: Any) throws -> UInt64 {
    guard let number = number(value), let result = UInt64(exactly: number.doubleValue),
      result <= 4 << 30 else { throw invalid("CLIP tensor offsets must be bounded integers.") }
    return result
  }

  private static func shape(_ value: Any?) throws -> [Int] {
    guard let values = value as? [Any] else { throw invalid("Invalid CLIP tensor shape.") }
    return try values.map { try integer($0, range: 1...262_144) }
  }

  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }
}
