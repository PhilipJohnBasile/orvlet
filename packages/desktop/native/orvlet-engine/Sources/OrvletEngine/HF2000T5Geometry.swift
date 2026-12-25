// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Modified by Orvlet: bounded original T5 graph geometry and complete tensor admission.
// Copyright 2020, The T5 Authors and HuggingFace Inc.
// See third-party/t5-adapter-NOTICE.md for source and full license notices.
// Internal original-graph component baseline; no runtime support claim.
import Foundation
import CoreFoundation

enum HF2000T5Failure: Error, Equatable {
  case invalid(String)
}

struct HF2000T5Geometry: Equatable {
  let vocabulary: Int
  let channels: Int
  let keyValue: Int
  let feedForward: Int
  let heads: Int
  let encoderLayers: Int
  let decoderLayers: Int
  let buckets: Int
  let maxDistance: Int
  let epsilon: Float
  let gatedGELU: Bool
  let tiedHead: Bool
  let start: Int
  let eos: Int
  let pad: Int

  init(json: [String: Any]) throws {
    func int(_ key: String, default fallback: Int? = nil, range: ClosedRange<Int>) throws -> Int {
      guard let raw = json[key] else {
        if let fallback { return fallback }
        throw HF2000T5Failure.invalid("The original T5 configuration is missing \(key).")
      }
      guard let n = raw as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
        n.doubleValue.isFinite, n.doubleValue.rounded(.towardZero) == n.doubleValue,
        n.doubleValue >= Double(range.lowerBound), n.doubleValue <= Double(range.upperBound)
      else { throw HF2000T5Failure.invalid("The original T5 \(key) must be an integer in the supported range.") }
      return n.intValue
    }
    func boolean(_ key: String, default fallback: Bool) throws -> Bool {
      guard let raw = json[key] else { return fallback }
      guard let n = raw as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID()
      else { throw HF2000T5Failure.invalid("The original T5 \(key) must be a boolean.") }
      return n.boolValue
    }
    guard json["model_type"] as? String == "t5",
      json["architectures"] as? [String] == ["T5ForConditionalGeneration"],
      try boolean("is_encoder_decoder", default: false),
      !(try boolean("is_decoder", default: false)),
      json["auto_map"] == nil, json["quantization_config"] == nil
    else { throw HF2000T5Failure.invalid("This core requires an original dense T5 conditional-generation graph.") }
    vocabulary = try int("vocab_size", range: 1...1_048_576)
    channels = try int("d_model", range: 1...16_384)
    keyValue = try int("d_kv", range: 1...1024)
    feedForward = try int("d_ff", range: 1...65_536)
    heads = try int("num_heads", range: 1...256)
    encoderLayers = try int("num_layers", range: 1...128)
    decoderLayers = try int("num_decoder_layers", default: encoderLayers, range: 1...128)
    buckets = try int("relative_attention_num_buckets", default: 32, range: 4...256)
    maxDistance = try int("relative_attention_max_distance", default: 128, range: 4...65_536)
    guard buckets % 2 == 0, maxDistance > buckets / 2 else {
      throw HF2000T5Failure.invalid("The original T5 relative bucket geometry is unsupported.")
    }
    let epsRaw = json["layer_norm_epsilon"] ?? NSNumber(value: 1e-6)
    guard let eps = epsRaw as? NSNumber, CFGetTypeID(eps) != CFBooleanGetTypeID(),
      eps.doubleValue.isFinite, eps.doubleValue > 0, eps.doubleValue <= 0.01,
      eps.floatValue.isFinite, eps.floatValue > 0
    else { throw HF2000T5Failure.invalid("The original T5 RMSNorm epsilon is invalid.") }
    epsilon = eps.floatValue
    let projection = json["feed_forward_proj"] as? String ?? "relu"
    guard projection == "relu" || projection == "gated-gelu" else {
      throw HF2000T5Failure.invalid("This core does not implement the original T5 feed-forward projection.")
    }
    if json["feed_forward_proj"] != nil, !(json["feed_forward_proj"] is String) {
      throw HF2000T5Failure.invalid("The original T5 feed-forward declaration must be a string.")
    }
    gatedGELU = projection == "gated-gelu"
    tiedHead = try boolean("tie_word_embeddings", default: true)
    start = try int("decoder_start_token_id", range: 0...(vocabulary-1))
    eos = try int("eos_token_id", range: 0...(vocabulary-1))
    pad = try int("pad_token_id", range: 0...(vocabulary-1))
  }

  /// Required independent trained tensors; optional tied aliases require full
  /// original payload equivalence before canonicalization, outside this geometry.
  var requiredShapes: [String: [Int]] {
    var result = ["shared.weight": [vocabulary, channels]]
    func attention(_ prefix: String) {
      for name in ["q", "k", "v"] { result[prefix+".\(name).weight"] = [heads*keyValue, channels] }
      result[prefix+".o.weight"] = [channels, heads*keyValue]
    }
    func feed(_ prefix: String) {
      for name in gatedGELU ? ["wi_0", "wi_1"] : ["wi"] {
        result[prefix+".DenseReluDense.\(name).weight"] = [feedForward, channels]
      }
      result[prefix+".DenseReluDense.wo.weight"] = [channels, feedForward]
      result[prefix+".layer_norm.weight"] = [channels]
    }
    for (stack, count) in [("encoder", encoderLayers), ("decoder", decoderLayers)] {
      for i in 0..<count {
        let prefix = "\(stack).block.\(i).layer"
        attention(prefix+".0.SelfAttention")
        result[prefix+".0.layer_norm.weight"] = [channels]
        if i == 0 { result[prefix+".0.SelfAttention.relative_attention_bias.weight"] = [buckets, heads] }
        if stack == "decoder" {
          attention(prefix+".1.EncDecAttention")
          result[prefix+".1.layer_norm.weight"] = [channels]
        }
        feed(prefix+(stack == "encoder" ? ".1" : ".2"))
      }
      result[stack+".final_layer_norm.weight"] = [channels]
    }
    if !tiedHead { result["lm_head.weight"] = [vocabulary, channels] }
    return result
  }

  /// Coordinates are bounded before arithmetic. Future decoder positions bucket
  /// to zero, then the separate causal mask excludes those logits completely.
  func bucket(query: Int, key: Int, decoder: Bool) throws -> Int32 {
    guard (0..<65_536).contains(query), (0..<65_536).contains(key) else {
      throw HF2000T5Failure.invalid("The original T5 relative positions exceed the bounded core.")
    }
    let relative = key-query
    let count = decoder ? buckets : buckets/2
    let exact = count/2
    let distance = decoder ? max(-relative, 0) : abs(relative)
    let sign = !decoder && relative > 0 ? count : 0
    if distance < exact { return Int32(sign+distance) }
    let divisor = Float(Foundation.log(Double(maxDistance)/Double(exact)))
    let scaled = log(Float(distance)/Float(exact))/divisor*Float(count-exact)
    return Int32(sign+min(exact+Int(scaled), count-1))
  }
}
