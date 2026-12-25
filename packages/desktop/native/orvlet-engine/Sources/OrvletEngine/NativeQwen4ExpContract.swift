// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Adapted from Osaurus vmlx-swift Qwen4Exp (MIT); see THIRD-PARTY-NOTICES.md.
// Modified by Orvlet: strict text-only admission, n-gram hashing, a pread PLE table reader (indexed
// shards or the sushi merged table), EXL3 bank admission and YaRN rotary.

import Darwin
import Foundation

#if canImport(CryptoKit)
  import CryptoKit
#else
  import Crypto
#endif

/// Source-derived admission contract for Qwen3.8-Flash-Next (`model_type:
/// qwen4_exp`, `Qwen4ExpForConditionalGeneration`). It validates the declared
/// text geometry before any neural layer is constructed and refuses every
/// variant the port has not reviewed (specs/qwen4-exp-architecture.md).
struct NativeQwen4ExpContract: Sendable {
  enum LayerKind: Sendable, Equatable {
    /// Gated DeltaNet linear attention with recurrent state.
    case linear
    /// Qwen sparse attention (full attention with the block indexer).
    case sparse
  }

  /// The checkpoint namespace the bundle's own quantization map names. The
  /// module tree follows it so per-layer quantization resolves unchanged.
  enum Namespace: Sendable, Equatable {
    /// `language_model.{embed_tokens,layers,hyper_connection_mixer}` and a
    /// root `lm_head` (Osaurus vmlx-swift and JANG/JANGH packs).
    case flat
    /// `language_model.model.*` and `language_model.lm_head` (mlx-vlm conversions).
    case nested
    /// `model.{embed_tokens,layers,hyper_connection_mixer}` and a root `lm_head`
    /// (OptiQ mixed-precision packs such as `mlx-community/Qwen3.8-Flash-Next-OptiQ-2bit`).
    case model
  }

  enum ComputeType: String, Sendable {
    case bfloat16, float16, float32
  }

  enum GateActivation: String, Sendable {
    case sigmoid, silu
  }

  struct LinearAttention: Sendable {
    let keyHeads: Int
    let valueHeads: Int
    let keyDimensions: Int
    let valueDimensions: Int
    let convolutionKernel: Int
    var keyWidth: Int { keyHeads * keyDimensions }
    var valueWidth: Int { valueHeads * valueDimensions }
    var convolutionWidth: Int { 2 * keyWidth + valueWidth }
  }

  struct Indexer: Sendable {
    let heads: Int
    let dimensions: Int
    let budget: Int
    let compressRatio: Int
    var blockTopK: Int { budget / compressRatio }
  }

  /// Hashed n-gram per-layer embedding (PLE). Layer ids are one-indexed in the
  /// configuration; `decoderLayers` holds the zero-based decoder indices.
  struct PLE: Sendable {
    let decoderLayers: [Int]
    let embedDimensions: Int
    let kernel: Int
    let ngram: Int
    let headsPerNgram: Int
    let vocabularyBase: Int
    let divisibleBy: Int
    let parts: Int
    let seed: Int
    let eos: Int
    var heads: Int { (ngram - 1) * headsPerNgram }
    var rowDimensions: Int { embedDimensions / heads }
    var contextLength: Int { ngram - 1 }
    /// Dilated convolution history: `(kernel - 1) * ngram` rows.
    var stateLength: Int { (kernel - 1) * ngram }
  }

  /// The sushi `ngram_table` declaration: one merged PLE row table stored as a
  /// safetensors-format file beside the shards (sushi@3fb7c409
  /// `src/qwen4_exp.zig`). Only the raw BF16 arm (`bits` 16) is read.
  struct ExternalNGramTable: Sendable, Equatable {
    let file: String
  }

  /// Text rotary spectrum. `default` rotates with `rope_theta`; `yarn`
  /// follows transformers `_compute_yarn_parameters` (inverse frequencies
  /// blended across the correction ramp, cos/sin scaled by the attention
  /// factor).
  struct Rotary: Sendable, Equatable {
    struct YaRN: Sendable, Equatable {
      let factor: Double
      let originalContext: Int
      let attentionFactor: Double?
      let mscale: Double?
      let mscaleAllDimensions: Double?
      let betaFast: Double
      let betaSlow: Double
      let truncate: Bool
    }

    let dimensions: Int
    let theta: Double
    let yarn: YaRN?

    /// Radians per position of each rotary pair (`dimensions / 2` values).
    var inverseFrequencies: [Double] {
      let d = Double(dimensions)
      let extrapolated = (0..<(dimensions / 2)).map { 1 / pow(theta, Double(2 * $0) / d) }
      guard let yarn else { return extrapolated }
      func correction(_ rotations: Double) -> Double {
        d * log(Double(yarn.originalContext) / (rotations * 2 * Double.pi)) / (2 * log(theta))
      }
      var low = correction(yarn.betaFast), high = correction(yarn.betaSlow)
      if yarn.truncate { (low, high) = (low.rounded(.down), high.rounded(.up)) }
      low = max(low, 0)
      high = min(high, d - 1)
      if low == high { high += 0.001 }
      return extrapolated.enumerated().map { index, inverse in
        let ramp = min(max((Double(index) - low) / (high - low), 0), 1)
        let keep = 1 - ramp
        return inverse / yarn.factor * (1 - keep) + inverse * keep
      }
    }

    /// Multiplier applied to the rotated query and key dimensions.
    var attentionFactor: Double {
      guard let yarn else { return 1 }
      if let declared = yarn.attentionFactor { return declared }
      func mscale(_ scale: Double, _ m: Double) -> Double { scale <= 1 ? 1 : 0.1 * m * log(scale) + 1 }
      if let m = yarn.mscale, let all = yarn.mscaleAllDimensions, m != 0, all != 0 {
        return mscale(yarn.factor, m) / mscale(yarn.factor, all)
      }
      return mscale(yarn.factor, 1)
    }
  }

  let namespace: Namespace
  /// EXL3 routed experts (sushi packs); nil for affine and JANGH2 packs.
  let expertQuant: NativeEXL3ExpertQuant?
  let ngramTable: ExternalNGramTable?
  let rotary: Rotary
  /// Rotary spectrum for the native MTP head (`text_config.mtp.rope_theta`, else `rotary`).
  let mtpRotary: Rotary
  let layerCount: Int
  let hiddenDimensions: Int
  let attentionHeads: Int
  let kvHeads: Int
  let headDimensions: Int
  let rotaryDimensions: Int
  let ropeTheta: Double
  let linear: LinearAttention
  let layerKinds: [LayerKind]
  let expertCount: Int
  let routes: Int
  let expertDimensions: Int
  let sharedExpertDimensions: Int
  let normalizeRoutes: Bool
  let normEpsilon: Double
  let vocabularySize: Int
  let contextLimit: Int
  let hyperConnections: Int
  let hyperLowRank: Int
  let gateActivation: GateActivation
  let indexer: Indexer
  let ple: PLE?
  let computeType: ComputeType?
  /// 1 when checkpoint norm weights are centered at zero (applied as
  /// `1 + weight`); 0 when the bundle declares the shift already applied.
  let normShift: Float
  let mtpLayers: Int

  var hyperWidth: Int { hyperConnections * hiddenDimensions }

  /// Zero-based PLE slot of a decoder layer, if it hosts one.
  func pleIndex(layer: Int) -> Int? { ple?.decoderLayers.firstIndex(of: layer) }

  static func invalid(_ message: String) -> CoreFailure {
    .init(code: "invalid_model", message: "Qwen3.8-Flash-Next (qwen4_exp): " + message)
  }

  init(data: Data) throws {
    guard data.count <= 16 * 1024 * 1024,
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { throw Self.invalid("config.json is not a bounded JSON object.") }
    try self.init(root: root)
  }

  init(root: [String: Any]) throws {
    guard root["model_type"] as? String == "qwen4_exp" else {
      throw Self.invalid("this configuration does not declare model_type qwen4_exp.")
    }
    if let architectures = root["architectures"] {
      guard let names = architectures as? [String],
        names.contains("Qwen4ExpForConditionalGeneration")
      else { throw Self.invalid("unreviewed architectures declaration.") }
    }
    // Routed experts other than MLX affine or JANGH2 banks: only EXL3 trellis
    // banks (sushi packs, specs/exl3-sushi-packs.md) are implemented.
    if let experts = root["expert_quant"], !(experts is NSNull) {
      let format = (experts as? [String: Any])?["format"] as? String ?? "unknown"
      guard format == "exl3" else {
        throw Self.invalid(
          "routed experts use the '\(format)' expert format, which this adapter does not "
            + "implement; only MLX affine, JANGH2 codebook and EXL3 trellis banks load. "
            + "Bytes are never reinterpreted.")
      }
      do {
        expertQuant = try NativeEXL3ExpertQuant(declaration: experts)
      } catch let failure as CoreFailure {
        throw Self.invalid(failure.message)
      }
    } else {
      expertQuant = nil
    }
    if let table = root["ngram_table"], !(table is NSNull) {
      ngramTable = try Self.externalTable(table)
    } else {
      ngramTable = nil
    }
    if let quant = root["quantization_config"] as? [String: Any], quant["quant_method"] != nil {
      throw Self.invalid("foreign quantization_config.quant_method layouts are not loaded.")
    }
    guard let text = root["text_config"] as? [String: Any] else {
      throw Self.invalid("text_config is required.")
    }
    for name in ["quantization", "quantization_config", "jangtq"]
    where text[name] != nil && !(text[name] is NSNull) {
      throw Self.invalid("nested text_config.\(name) ownership is not supported.")
    }
    if let storage = text["ple_storage"], !(storage is NSNull) {
      throw Self.invalid("text_config.ple_storage manifests are not supported.")
    }
    if let format = text["weight_format"] as? String, !format.isEmpty {
      throw Self.invalid("legacy weight_format '\(format)' (JANGTQ v1/TurboQuant) is not supported.")
    }
    let t = Fields(text)
    guard try t.string("model_type", default: nil) == "qwen4_exp_text" else {
      throw Self.invalid("text_config.model_type must be qwen4_exp_text.")
    }
    namespace = try Self.namespace(root)

    layerCount = try t.positive("num_hidden_layers", max: 1024)
    hiddenDimensions = try t.positive("hidden_size", max: 65_536)
    attentionHeads = try t.positive("num_attention_heads", max: 1024)
    kvHeads = try t.positive("num_key_value_heads", max: 1024)
    headDimensions = try t.positive(
      "head_dim", default: hiddenDimensions / attentionHeads, max: 4096)
    guard attentionHeads.isMultiple(of: kvHeads), headDimensions.isMultiple(of: 2) else {
      throw Self.invalid("attention head geometry is inconsistent.")
    }
    linear = LinearAttention(
      keyHeads: try t.positive("linear_num_key_heads", max: 1024),
      valueHeads: try t.positive("linear_num_value_heads", max: 1024),
      keyDimensions: try t.positive("linear_key_head_dim", max: 4096),
      valueDimensions: try t.positive("linear_value_head_dim", max: 4096),
      convolutionKernel: try t.positive("linear_conv_kernel_dim", max: 64))
    guard linear.valueHeads.isMultiple(of: linear.keyHeads) else {
      throw Self.invalid("linear value heads must be a multiple of linear key heads.")
    }
    expertCount = try t.positive("num_experts", max: 65_536)
    routes = try t.positive("num_experts_per_tok", max: 65_536)
    guard routes <= expertCount else { throw Self.invalid("routes exceed the expert count.") }
    expertDimensions = try t.positive("moe_intermediate_size", max: 1_048_576)
    sharedExpertDimensions = try t.positive("shared_expert_intermediate_size", max: 1_048_576)
    normalizeRoutes = try t.bool("norm_topk_prob", default: true)
    normEpsilon = try t.double("rms_norm_eps", default: nil)
    guard normEpsilon.isFinite, normEpsilon > 0, Float(normEpsilon) > 0 else {
      throw Self.invalid("rms_norm_eps must be positive and finite.")
    }
    vocabularySize = try t.positive("vocab_size", max: 16_777_216)
    contextLimit = try t.positive("max_position_embeddings", max: 1 << 30)
    hyperConnections = try t.positive("hc_count", default: 4, max: 64)
    hyperLowRank = try t.positive("hc_lowrank", default: 320, max: 1_048_576)
    guard hyperConnections > 1 else { throw Self.invalid("hc_count must exceed 1.") }
    guard try t.string("hidden_act", default: "silu") == "silu" else {
      throw Self.invalid("only the SiLU expert activation is implemented.")
    }
    guard let gate = GateActivation(rawValue: try t.string("output_gate_type", default: "sigmoid") ?? "")
    else { throw Self.invalid("output_gate_type must be sigmoid or silu.") }
    gateActivation = gate
    guard try t.bool("attention_bias", default: false) == false else {
      throw Self.invalid("attention biases are not implemented.")
    }
    for owner in [Fields(root), t] {
      if try owner.bool("tie_word_embeddings", default: false) {
        throw Self.invalid("tied word embeddings are not implemented.")
      }
    }
    if try t.bool("mtp_use_dedicated_embeddings", default: false) {
      throw Self.invalid("mtp_use_dedicated_embeddings is not supported.")
    }
    let mtpObject = text["mtp"] as? [String: Any]
    if let rawMTP = text["mtp"], !(rawMTP is NSNull), mtpObject == nil {
      throw Self.invalid("text_config.mtp must be an object.")
    }
    let mtpFields = mtpObject.map(Fields.init)
    let declaredMTPLayers = try t.nonNegative("mtp_num_hidden_layers", default: 0, max: 64)
    let nestedMTPLayers = try mtpFields?.nonNegative("num_hidden_layers", default: 0, max: 64) ?? 0
    if declaredMTPLayers > 0, nestedMTPLayers > 0, declaredMTPLayers != nestedMTPLayers {
      throw Self.invalid("text_config.mtp_num_hidden_layers contradicts text_config.mtp.num_hidden_layers.")
    }
    let nextnLayers = try t.nonNegative("num_nextn_predict_layers", default: 0, max: 64)
    let rootMTPLayers = try Fields(root).nonNegative("mtp_num_hidden_layers", default: 0, max: 64)
    let rootNextnLayers = try Fields(root).nonNegative("num_nextn_predict_layers", default: 0, max: 64)
    mtpLayers =
      declaredMTPLayers > 0 ? declaredMTPLayers
      : nestedMTPLayers > 0 ? nestedMTPLayers
      : nextnLayers > 0 ? nextnLayers
      : rootMTPLayers > 0 ? rootMTPLayers
      : rootNextnLayers
    var mtpRopeTheta: Double?
    if let mtpObject, let mtpFields {
      if let fromLayer = mtpObject["mtp_use_hidden_state_from_layer"], !(fromLayer is NSNull) {
        throw Self.invalid("text_config.mtp.mtp_use_hidden_state_from_layer is not reviewed.")
      }
      if let declaredTypes = mtpObject["layer_types"], !(declaredTypes is NSNull) {
        guard let names = declaredTypes as? [String], names.count == mtpLayers else {
          throw Self.invalid("text_config.mtp.layer_types must name every MTP layer.")
        }
        guard names.allSatisfy({ $0 == "full_attention" || $0 == "qwen_sparse_attention" }) else {
          throw Self.invalid("text_config.mtp.layer_types supports only full_attention/qwen_sparse_attention.")
        }
      }
      if let theta = try mtpFields.optionalDouble("rope_theta") {
        guard theta.isFinite, theta > 0 else {
          throw Self.invalid("text_config.mtp.rope_theta must be positive and finite.")
        }
        mtpRopeTheta = theta
      }
    }

    // Layer schedule: explicit layer_types are authoritative (mlx-vlm and vmlx).
    let kinds: [LayerKind]
    if let declared = text["layer_types"], !(declared is NSNull) {
      guard let names = declared as? [String], names.count == layerCount else {
        throw Self.invalid("layer_types must name every decoder layer.")
      }
      kinds = try names.map {
        switch $0 {
        case "linear_attention": return .linear
        case "full_attention", "qwen_sparse_attention": return .sparse
        default: throw Self.invalid("unsupported layer type '\($0)'.")
        }
      }
    } else {
      let interval = try t.positive("full_attention_interval", default: 4, max: 1024)
      kinds = (0..<layerCount).map { ($0 + 1).isMultiple(of: interval) ? .sparse : .linear }
    }
    layerKinds = kinds

    let indexerHeads = try t.positive("indexer_n_heads", default: 4, max: 1024)
    guard try t.positive("indexer_kv_heads", default: 1, max: 1024) == 1 else {
      throw Self.invalid("the QSA indexer requires indexer_kv_heads 1.")
    }
    let indexerDimensions = try t.positive("indexer_head_dim", default: 128, max: 4096)
    let budget = try t.positive("indexer_budget", default: 2048, max: 1 << 30)
    let ratio = try t.positive("indexer_compress_ratio", default: 4, max: 65_536)
    guard budget.isMultiple(of: ratio) else {
      throw Self.invalid("indexer_budget must be a multiple of indexer_compress_ratio.")
    }
    indexer = Indexer(
      heads: indexerHeads, dimensions: indexerDimensions, budget: budget, compressRatio: ratio)

    // Rotary: default and YaRN (rope_parameters) are reviewed; every other
    // scaled variant changes the frequencies differently and is refused.
    if let scaling = text["rope_scaling"], !(scaling is NSNull) {
      throw Self.invalid("rope_scaling is not reviewed for this family.")
    }
    var theta = try t.optionalDouble("rope_theta")
    var partial = try t.optionalDouble("partial_rotary_factor")
    var mropeSum: Int?
    var yarn: Rotary.YaRN?
    if let parameters = text["rope_parameters"], !(parameters is NSNull) {
      guard let object = parameters as? [String: Any] else {
        throw Self.invalid("rope_parameters must be an object.")
      }
      let p = Fields(object)
      let kind = try p.string("type", default: nil) ?? p.string("rope_type", default: "default")
      switch kind {
      case "default": break
      case "yarn": yarn = try Self.yarn(object, contextLimit: contextLimit)
      default:
        throw Self.invalid(
          "rope type '\(kind ?? "")' is not reviewed; only default and yarn rotary are implemented.")
      }
      for (name, value) in [("rope_theta", theta), ("partial_rotary_factor", partial)] {
        if let value, let declared = try p.optionalDouble(name), abs(declared - value) > 1e-9 * max(1, abs(value)) {
          throw Self.invalid("text_config.\(name) contradicts rope_parameters.")
        }
      }
      theta = try p.optionalDouble("rope_theta") ?? theta
      partial = try p.optionalDouble("partial_rotary_factor") ?? partial
      if let sections = object["mrope_section"], !(sections is NSNull) {
        guard let values = sections as? [Any], values.count == 3 else {
          throw Self.invalid("mrope_section must list three sections.")
        }
        let integers = try values.map { try Fields.integer($0, "mrope_section") }
        guard integers.allSatisfy({ $0 >= 0 }) else { throw Self.invalid("invalid mrope_section.") }
        mropeSum = integers.reduce(0, +)
      }
    }
    ropeTheta = theta ?? 10_000_000
    let fraction = partial ?? 0.25
    guard ropeTheta.isFinite, ropeTheta > 0, fraction.isFinite, fraction > 0, fraction <= 1 else {
      throw Self.invalid("rotary theta and partial factor must be positive and finite.")
    }
    rotaryDimensions = Int(Double(headDimensions) * fraction)
    guard rotaryDimensions > 0, rotaryDimensions.isMultiple(of: 2),
      rotaryDimensions <= headDimensions, rotaryDimensions <= indexerDimensions
    else { throw Self.invalid("rotary dimensions are inconsistent with the head widths.") }
    if let mropeSum, mropeSum * 2 != rotaryDimensions {
      throw Self.invalid("mrope_section does not cover the rotary dimensions.")
    }
    rotary = Rotary(dimensions: rotaryDimensions, theta: ropeTheta, yarn: yarn)
    mtpRotary = Rotary(dimensions: rotaryDimensions, theta: mtpRopeTheta ?? ropeTheta, yarn: yarn)

    if let ssm = try t.string("mamba_ssm_dtype", default: nil), ssm != "float32" {
      throw Self.invalid("only float32 recurrent state (mamba_ssm_dtype) is reviewed.")
    }
    if let dtype = try t.string("dtype", default: nil) {
      switch dtype.trimmingCharacters(in: .whitespaces).lowercased() {
      case "bfloat16", "bf16": computeType = .bfloat16
      case "float16", "fp16", "half": computeType = .float16
      case "float32", "fp32", "float": computeType = .float32
      default: throw Self.invalid("unsupported compute dtype '\(dtype)'.")
      }
    } else {
      computeType = nil
    }
    normShift = try Self.normShift(root, namespace: namespace)

    // PLE: the two references disagree on the default (mlx-vlm [] vs vmlx
    // [2]); an explicit declaration is required instead of choosing one.
    guard let declaredIds = text["ple_layer_ids"], !(declaredIds is NSNull),
      let rawIds = declaredIds as? [Any]
    else { throw Self.invalid("text_config.ple_layer_ids must be declared.") }
    let ids = try rawIds.map { try Fields.integer($0, "ple_layer_ids") }
    let layers = 1...layerCount
    guard zip(ids, ids.dropFirst()).allSatisfy({ $0 < $1 }), ids.allSatisfy({ layers.contains($0) })
    else { throw Self.invalid("ple_layer_ids must be strictly increasing one-indexed layers.") }
    guard ids.allSatisfy({ kinds[$0 - 1] == .linear }) else {
      throw Self.invalid("PLE is only defined on linear-attention layers.")
    }
    if ids.isEmpty {
      ple = nil
    } else {
      let ngram = try t.positive("ngram_size", default: 3, max: 8)
      let headsPerNgram = try t.positive("heads_per_ngram", default: 8, max: 64)
      let embed = try t.positive("ple_embed_dim", default: hiddenDimensions, max: 65_536)
      guard ngram >= 2, embed.isMultiple(of: (ngram - 1) * headsPerNgram) else {
        throw Self.invalid("ple_embed_dim must divide evenly across the n-gram heads.")
      }
      let seed: Int
      if let raw = text["seed"], !(raw is NSNull) {
        seed = try Fields.integer(raw, "seed")
      } else {
        seed = 1234
      }
      guard let eos = try Self.eos(text) ?? Self.eos(root) else {
        throw Self.invalid("PLE requires a declared eos_token_id for n-gram segmentation.")
      }
      let kernel = try t.positive("ple_conv_kernel_size", default: 4, max: 64)
      let base = try t.positive("ngram_vocab_size_base", default: 20_000_000, max: 1 << 40)
      let divisor = try t.positive("make_ngram_vocab_size_divisible_by", default: 128, max: 1 << 20)
      let parts = try t.positive("split_ngram_parts", default: 128, max: 65_536)
      guard base >= 2 else { throw Self.invalid("invalid ngram_vocab_size_base.") }
      ple = PLE(
        decoderLayers: ids.map { $0 - 1 }, embedDimensions: embed, kernel: kernel, ngram: ngram,
        headsPerNgram: headsPerNgram, vocabularyBase: base, divisibleBy: divisor, parts: parts,
        seed: seed, eos: eos)
    }
    // The sushi file holds one merged table, so it can serve exactly one slot.
    if ngramTable != nil, ple?.decoderLayers.count != 1 {
      throw Self.invalid("an external ngram_table serves exactly one declared PLE layer.")
    }
  }

  /// Validates the sushi `ngram_table` declaration. The file must sit in the
  /// model folder; quantized tables (bits 2...8) are refused until reviewed.
  private static func externalTable(_ declaration: Any) throws -> ExternalNGramTable {
    guard let object = declaration as? [String: Any], let file = object["file"] as? String,
      !file.isEmpty, !file.hasPrefix("."), !file.contains("/"), !file.contains("\\")
    else { throw invalid("ngram_table must name a file inside the model folder.") }
    let fields = Fields(object)
    let bits = try fields.positive("bits", max: 64)
    let group = try fields.nonNegative("group_size", default: 0, max: 1 << 20)
    guard bits == 16, group == 0 else {
      throw invalid(
        "the \(bits)-bit n-gram table (\(file)) is not read; only the raw bf16 sushi table is implemented.")
    }
    return ExternalNGramTable(file: file)
  }

  private static let yarnKeys: Set<String> = [
    "type", "rope_type", "rope_theta", "partial_rotary_factor", "mrope_section", "mrope_interleaved",
    "factor", "original_max_position_embeddings", "attention_factor", "beta_fast", "beta_slow",
    "mscale", "mscale_all_dim", "truncate",
  ]

  /// transformers `rope_parameters` for `rope_type: yarn`; unknown keys refuse.
  private static func yarn(_ object: [String: Any], contextLimit: Int) throws -> Rotary.YaRN {
    if let unknown = object.keys.sorted().first(where: { !yarnKeys.contains($0) }) {
      throw invalid("yarn rope parameter '\(unknown)' is not reviewed.")
    }
    let p = Fields(object)
    guard let factor = try p.optionalDouble("factor"), factor.isFinite, factor >= 1 else {
      throw invalid("yarn rope_parameters.factor must be a finite number of at least 1.")
    }
    let original = try p.positive("original_max_position_embeddings", default: contextLimit, max: 1 << 30)
    // transformers treats an absent or zero beta as its default (`or 32`, `or 1`).
    let betaFast = try p.optionalDouble("beta_fast").flatMap { $0 == 0 ? nil : $0 } ?? 32
    let betaSlow = try p.optionalDouble("beta_slow").flatMap { $0 == 0 ? nil : $0 } ?? 1
    let attention = try p.optionalDouble("attention_factor")
    let mscale = try p.optionalDouble("mscale"), all = try p.optionalDouble("mscale_all_dim")
    guard betaFast.isFinite, betaSlow.isFinite, betaFast > 0, betaSlow > 0,
      attention.map({ $0.isFinite && $0 > 0 }) ?? true,
      [mscale, all].allSatisfy({ $0?.isFinite ?? true })
    else { throw invalid("yarn rope parameters must be positive and finite.") }
    return .init(
      factor: factor, originalContext: original, attentionFactor: attention, mscale: mscale,
      mscaleAllDimensions: all, betaFast: betaFast, betaSlow: betaSlow,
      truncate: try p.bool("truncate", default: true))
  }

  /// Namespace evidence comes only from module paths the bundle's own
  /// quantization map names; JANGH2 bank entries use the converter's bank
  /// namespace and are excluded.
  static func namespace(_ root: [String: Any]) throws -> Namespace {
    var nested = false, flat = false, directModel = false
    for name in ["quantization", "quantization_config"] {
      guard let map = root[name] as? [String: Any] else { continue }
      for (key, value) in map where key.contains(".") {
        if let mode = (value as? [String: Any])?["mode"] as? String,
          mode == "jangtq2" || mode == "jangt"
        {
          continue
        }
        if key.hasPrefix("language_model.model.") || key == "language_model.lm_head" {
          nested = true
        } else if ["language_model.layers.", "language_model.embed_tokens", "language_model.hyper_connection_mixer"]
          .contains(where: key.hasPrefix)
        {
          flat = true
        } else if ["model.layers.", "model.embed_tokens", "model.hyper_connection_mixer"]
          .contains(where: key.hasPrefix)
        {
          directModel = true
        } else if key.hasPrefix("model.language_model.") {
          throw invalid("quantization entry '\(key)' uses a namespace whose modules this adapter cannot match.")
        }
      }
    }
    let matchedCount = [nested, flat, directModel].filter { $0 }.count
    guard matchedCount <= 1 else {
      throw invalid("the quantization map mixes two checkpoint namespaces.")
    }
    if nested { return .nested }
    if directModel { return .model }
    return .flat
  }

  private static func normShift(_ root: [String: Any], namespace: Namespace) throws -> Float {
    if let jang = root["jang_config"] as? [String: Any],
      let convention = jang["norm_convention"], !(convention is NSNull)
    {
      guard let text = convention as? String, text.lowercased() == "runtime_plus1_applied" else {
        throw invalid("unreviewed jang_config.norm_convention.")
      }
      return 0
    }
    // OptiQ / mlx-lm `.model` namespace packs (such as `mlx-community/Qwen3.8-Flash-Next-OptiQ-2bit`)
    // fold the `+1` zero-centered RMSNorm shift into the checkpoint weights at conversion time.
    if root["optiq_vision"] is [String: Any] || namespace == .model {
      return 0
    }
    return 1
  }

  private static func eos(_ object: [String: Any]) throws -> Int? {
    guard let value = object["eos_token_id"], !(value is NSNull) else { return nil }
    if let list = value as? [Any] {
      guard let first = list.first else { return nil }
      return try Fields.integer(first, "eos_token_id")
    }
    return try Fields.integer(value, "eos_token_id")
  }
}

/// Typed, strict JSON field access: absent values use the reference default,
/// explicit nulls and wrong types are refused.
private struct Fields {
  let object: [String: Any]
  init(_ object: [String: Any]) { self.object = object }

  static func integer(_ value: Any, _ name: String) throws -> Int {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else {
      throw NativeQwen4ExpContract.invalid("\(name) must be an integer.")
    }
    let double = number.doubleValue
    guard double.isFinite, double == double.rounded(), abs(double) < 9.0e15 else {
      throw NativeQwen4ExpContract.invalid("\(name) must be an integer.")
    }
    return number.intValue
  }

  private func present(_ name: String) throws -> Any? {
    guard let value = object[name] else { return nil }
    guard !(value is NSNull) else { throw NativeQwen4ExpContract.invalid("\(name) must not be null.") }
    return value
  }

  func positive(_ name: String, default fallback: Int? = nil, max: Int) throws -> Int {
    let value = try present(name).map { try Self.integer($0, name) } ?? fallback
    guard let value, value > 0, value <= max else {
      throw NativeQwen4ExpContract.invalid("\(name) must be a positive integer within bounds.")
    }
    return value
  }

  func nonNegative(_ name: String, default fallback: Int, max: Int) throws -> Int {
    let value = try present(name).map { try Self.integer($0, name) } ?? fallback
    guard value >= 0, value <= max else {
      throw NativeQwen4ExpContract.invalid("\(name) is out of bounds.")
    }
    return value
  }

  func optionalDouble(_ name: String) throws -> Double? {
    guard let value = try present(name) else { return nil }
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else {
      throw NativeQwen4ExpContract.invalid("\(name) must be a number.")
    }
    return number.doubleValue
  }

  func double(_ name: String, default fallback: Double?) throws -> Double {
    guard let value = try optionalDouble(name) ?? fallback else {
      throw NativeQwen4ExpContract.invalid("\(name) is required.")
    }
    return value
  }

  func bool(_ name: String, default fallback: Bool) throws -> Bool {
    guard let value = try present(name) else { return fallback }
    guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else {
      throw NativeQwen4ExpContract.invalid("\(name) must be a boolean.")
    }
    return number.boolValue
  }

  func string(_ name: String, default fallback: String?) throws -> String? {
    guard let value = try present(name) else { return fallback }
    guard let text = value as? String else {
      throw NativeQwen4ExpContract.invalid("\(name) must be a string.")
    }
    return text
  }
}

// MARK: - Hashed n-gram rows

/// Deterministic n-gram row ids for the PLE table. Integer semantics follow
/// the reference bit-for-bit: wrapping int64 multiply, XOR mixing and a
/// remainder with the (positive) divisor's sign.
enum NativeQwen4ExpNGramHash {
  static let gamma: UInt64 = 0x9E37_79B9_7F4A_7C15
  static let mix1: UInt64 = 0xBF58_476D_1CE4_E5B9
  static let mix2: UInt64 = 0x94D0_49BB_1331_11EB
  static let layerSeedPrime: UInt64 = 10007

  static func splitmix64(_ value: UInt64) -> UInt64 {
    var v = value &+ gamma
    v = (v ^ (v >> 30)) &* mix1
    v = (v ^ (v >> 27)) &* mix2
    return v ^ (v >> 31)
  }

  /// Odd multipliers, one per n-gram shift, for one PLE slot.
  static func layerMultipliers(vocabulary: Int, ngram: Int, pleIndex: Int, seed: Int) -> [Int64] {
    let multiplierMax = UInt64(Int64.max) / UInt64(max(vocabulary, 1))
    let halfBound = max(1, multiplierMax / 2)
    let base = UInt64(bitPattern: Int64(seed)) &+ layerSeedPrime &* UInt64(pleIndex)
    return (0..<ngram).map { index in
      let value = base &+ gamma &* UInt64(index + 1)
      return Int64(bitPattern: 2 &* (splitmix64(value) % halfBound) &+ 1)
    }
  }

  static func isPrime(_ value: Int) -> Bool {
    if value < 2 { return false }
    if value % 2 == 0 { return value == 2 }
    var divisor = 3
    while divisor * divisor <= value {
      if value % divisor == 0 { return false }
      divisor += 2
    }
    return true
  }

  /// The `count` consecutive primes strictly greater than `start`.
  static func primes(after start: Int, count: Int) -> [Int] {
    var result: [Int] = []
    result.reserveCapacity(count)
    var candidate = start
    while result.count < count {
      candidate += 1
      if isPrime(candidate) { result.append(candidate) }
    }
    return result
  }

  /// Per-head prime vocabulary sizes and running offsets for one PLE slot.
  static func headLayout(heads: Int, pleIndex: Int, base: Int) -> (sizes: [Int64], offsets: [Int64], total: Int64) {
    let all = primes(after: base - 1, count: (pleIndex + 1) * heads)
    let sizes = all.suffix(heads).map(Int64.init)
    var offsets: [Int64] = []
    var total: Int64 = 0
    for size in sizes {
      offsets.append(total)
      total += size
    }
    return (sizes, offsets, total)
  }

  /// EOS-segmented right shift: a context that would cross an EOS (or the
  /// history start) reads EOS instead of the previous segment.
  static func shiftRightIgnoringEOS(_ row: [Int64], shift: Int, eos: Int64) -> [Int64] {
    guard shift > 0 else { return row }
    var output = [Int64](repeating: eos, count: row.count)
    var lastEOS = -1
    for index in row.indices {
      let segmentStart = lastEOS + 1
      if index - segmentStart >= shift, index - shift >= 0 { output[index] = row[index - shift] }
      if row[index] == eos { lastEOS = index }
    }
    return output
  }

  /// Row ids `[history.count rows][length][heads]` flattened, for the final
  /// `length` positions of each history row.
  static func rows(
    history: [[Int64]], length: Int, multipliers: [Int64], sizes: [Int64], offsets: [Int64],
    ngram: Int, headsPerNgram: Int, eos: Int64
  ) -> [Int64] {
    let heads = (ngram - 1) * headsPerNgram
    var output: [Int64] = []
    output.reserveCapacity(history.count * length * heads)
    for row in history {
      let shifted = (0..<ngram).map { shiftRightIgnoringEOS(row, shift: $0, eos: eos) }
      for position in (row.count - length)..<row.count {
        for order in 2...ngram {
          var mixed = shifted[0][position] &* multipliers[0]
          for shift in 1..<order { mixed ^= shifted[shift][position] &* multipliers[shift] }
          let first = (order - 2) * headsPerNgram
          for head in first..<(first + headsPerNgram) {
            var remainder = mixed % sizes[head]
            if remainder < 0 { remainder += sizes[head] }
            output.append(remainder + offsets[head])
          }
        }
      }
    }
    return output
  }
}

/// Hash constants of one PLE slot, derived once from the contract.
struct NativeQwen4ExpPLELayout: Sendable {
  let multipliers: [Int64]
  let sizes: [Int64]
  let offsets: [Int64]
  /// Rows the table must hold: the head total padded to `divisibleBy`.
  let paddedRows: Int64

  init(_ ple: NativeQwen4ExpContract.PLE, vocabulary: Int, pleIndex: Int) {
    multipliers = NativeQwen4ExpNGramHash.layerMultipliers(
      vocabulary: vocabulary, ngram: ple.ngram, pleIndex: pleIndex, seed: ple.seed)
    let layout = NativeQwen4ExpNGramHash.headLayout(
      heads: ple.heads, pleIndex: pleIndex, base: ple.vocabularyBase)
    sizes = layout.sizes
    offsets = layout.offsets
    let divisor = Int64(ple.divisibleBy)
    paddedRows = (layout.total + divisor - 1) / divisor * divisor
  }
}

// MARK: - PLE table sources

/// Row storage of one PLE slot. Rows are returned as row-major Float32 values.
protocol NativeQwen4ExpPLESource: AnyObject, Sendable {
  var rowCount: Int64 { get }
  var rowDimensions: Int { get }
  func gather(_ rows: [Int64]) throws -> [Float]
  /// Starts reading `rows` ahead of the `gather` that will need them, so the file reads overlap
  /// the GPU work of the layers before this PLE layer (row 2403). A source without a read to hide
  /// keeps the default: nothing.
  func prefetch(_ rows: [Int64])
}

extension NativeQwen4ExpPLESource {
  func prefetch(_ rows: [Int64]) {}
}

/// `ORVLET_QWEN4_PLE_PREFETCH=0` (or `false`/`off`) runs the non-overlapped path for parity and
/// speed comparisons (row 2403). Any other value, or no value, keeps the overlap on.
enum NativeQwen4ExpPLEPrefetch {
  static var enabled: Bool {
    guard let raw = getenv("ORVLET_QWEN4_PLE_PREFETCH") else { return true }
    let value = String(cString: raw).lowercased()
    return !(value == "0" || value == "false" || value == "off")
  }
}

/// Header descriptors of one safetensors file plus a descriptor for `pread`.
/// Payloads are never mapped; only requested rows are read.
final class NativeQwen4ExpSafetensorsFile: @unchecked Sendable {
  struct Tensor: Sendable {
    let dtype: String
    let shape: [Int]
    let start: UInt64
    let end: UInt64
  }

  let url: URL
  let size: UInt64
  let tensors: [String: Tensor]
  let metadata: [String: String]
  private let descriptor: Int32

  init(url: URL) throws {
    let fd = Darwin.open(url.path, O_RDONLY | O_CLOEXEC)
    guard fd >= 0 else { throw NativeQwen4ExpContract.invalid("cannot open \(url.lastPathComponent).") }
    do {
      var status = stat()
      guard fstat(fd, &status) == 0, (status.st_mode & S_IFMT) == S_IFREG, status.st_size >= 8 else {
        throw NativeQwen4ExpContract.invalid("\(url.lastPathComponent) is not a safetensors file.")
      }
      let fileSize = UInt64(status.st_size)
      let prefix = try Self.read(fd, url: url, fileSize: fileSize, range: 0..<8)
      let length = prefix.withUnsafeBytes { UInt64(littleEndian: $0.loadUnaligned(as: UInt64.self)) }
      guard length >= 2, length <= 64 * 1024 * 1024, length <= fileSize - 8 else {
        throw NativeQwen4ExpContract.invalid("invalid safetensors header in \(url.lastPathComponent).")
      }
      let header = try Self.read(fd, url: url, fileSize: fileSize, range: 8..<(8 + length))
      guard let object = try? JSONSerialization.jsonObject(with: header) as? [String: Any] else {
        throw NativeQwen4ExpContract.invalid("invalid safetensors header in \(url.lastPathComponent).")
      }
      let dataStart = 8 + length
      metadata = (object["__metadata__"] as? [String: Any])?.compactMapValues { $0 as? String } ?? [:]
      var parsed: [String: Tensor] = [:]
      var ranges: [(UInt64, UInt64)] = []
      for (name, raw) in object where name != "__metadata__" {
        guard let entry = raw as? [String: Any], let dtype = entry["dtype"] as? String,
          let shape = entry["shape"] as? [Int], shape.allSatisfy({ $0 >= 0 }),
          let offsets = entry["data_offsets"] as? [Int], offsets.count == 2,
          offsets[0] >= 0, offsets[1] >= offsets[0],
          dataStart + UInt64(offsets[1]) <= fileSize
        else {
          throw NativeQwen4ExpContract.invalid("invalid tensor entry \(name) in \(url.lastPathComponent).")
        }
        let start = dataStart + UInt64(offsets[0]), end = dataStart + UInt64(offsets[1])
        parsed[name] = Tensor(dtype: dtype, shape: shape, start: start, end: end)
        if end > start { ranges.append((start, end)) }
      }
      ranges.sort { $0.0 < $1.0 }
      for index in ranges.indices.dropFirst() where ranges[index - 1].1 > ranges[index].0 {
        throw NativeQwen4ExpContract.invalid("overlapping tensors in \(url.lastPathComponent).")
      }
      self.url = url
      self.size = fileSize
      self.tensors = parsed
      self.descriptor = fd
    } catch {
      Darwin.close(fd)
      throw error
    }
  }

  deinit { Darwin.close(descriptor) }

  /// Reads `count` bytes at an absolute file offset into `buffer`.
  func read(at offset: UInt64, count: Int, into buffer: UnsafeMutableRawPointer) throws {
    guard offset <= size, UInt64(count) <= size - offset else {
      throw NativeQwen4ExpContract.invalid("PLE read outside \(url.lastPathComponent).")
    }
    var completed = 0
    while completed < count {
      let amount = Darwin.pread(
        descriptor, buffer.advanced(by: completed), count - completed,
        off_t(offset) + off_t(completed))
      if amount < 0, errno == EINTR { continue }
      guard amount > 0 else {
        throw NativeQwen4ExpContract.invalid("PLE read failed in \(url.lastPathComponent).")
      }
      completed += amount
    }
  }

  private static func read(_ fd: Int32, url: URL, fileSize: UInt64, range: Range<UInt64>) throws -> Data {
    var data = Data(count: Int(range.count))
    var completed = 0
    let count = Int(range.count)
    while completed < count {
      let amount = data.withUnsafeMutableBytes { bytes -> Int in
        Darwin.pread(fd, bytes.baseAddress!.advanced(by: completed), count - completed,
          off_t(range.lowerBound) + off_t(completed))
      }
      if amount < 0, errno == EINTR { continue }
      guard amount > 0 else {
        throw NativeQwen4ExpContract.invalid("cannot read the header of \(url.lastPathComponent).")
      }
      completed += amount
    }
    return data
  }
}

/// File-backed PLE rows: the checkpoint's row shards stay on disk and only the
/// requested rows (plus their affine group metadata) are read with `pread`.
/// Accepts unquantized F16/BF16/F32 rows and MLX affine rows of any reviewed
/// width; widths and group sizes are derived from the tensor shapes and the
/// contract row width, never assumed from a pack name.
final class NativeQwen4ExpPLEFileTable: NativeQwen4ExpPLESource, @unchecked Sendable {
  struct Shard {
    let weightFile: NativeQwen4ExpSafetensorsFile
    let weight: NativeQwen4ExpSafetensorsFile.Tensor
    let scaleFile: NativeQwen4ExpSafetensorsFile?
    let scales: NativeQwen4ExpSafetensorsFile.Tensor?
    let biasFile: NativeQwen4ExpSafetensorsFile?
    let biases: NativeQwen4ExpSafetensorsFile.Tensor?
    let bits: Int?
    let groupSize: Int?
    let rows: Int
  }

  static let supportedBits: Set<Int> = [2, 3, 4, 5, 6, 8]
  /// Accepted checkpoint spellings of one layer's row shards (vmlx/JANG,
  /// mlx-vlm and raw Hugging Face); the layout must still resolve uniquely.
  private static let pattern = try! NSRegularExpression(
    pattern: #"^(?:model\.language_model\.|language_model\.model\.|language_model\.|model\.)layers\.(\d+)\.ple\.(?:ple_embedding\.)?ngram_embedding\.shard(?:s\.|_)(\d+)\.(weight|scales|biases)$"#)

  let rowCount: Int64
  let rowDimensions: Int
  private let shards: [Shard]
  private let starts: [Int64]
  /// One prefetch slot per table (row 2403): the rows a coming gather will need, read ahead on a
  /// background queue while the GPU runs the layers before this PLE layer.
  private let prefetchQueue = DispatchQueue(label: "orvlet.qwen4.ple.prefetch", qos: .userInitiated)
  private let prefetchState = NSLock()
  private var prefetchRows: [Int64] = []
  private var prefetchedValues: [Float] = []
  /// Row 2533: bounded LRU of decoded rows (nil when the policy is `off`).
  let rowCachePolicy: NativeQwen4ExpPLERowCachePolicy
  private(set) var rowCache: NativeQwen4ExpPLERowCache?
  /// `off` policy: the whole table, decoded once on first use.
  private let residentLock = NSLock()
  private var resident: [Float]?

  /// Counters of the row cache, or nil when the table is fully resident.
  var rowCacheCounters: NativeQwen4ExpPLERowCache.Counters? { rowCache?.snapshot }
  /// True once the whole table is in memory (`off` policy after the first gather).
  var isFullyResident: Bool { residentLock.lock(); defer { residentLock.unlock() }; return resident != nil }

  /// Tensor names in a weight map that belong to some PLE row table.
  static func isTableTensor(_ name: String) -> Bool {
    pattern.firstMatch(in: name, range: NSRange(name.startIndex..., in: name)) != nil
  }

  init(
    directory: URL, weightMap: [String: String], decoderLayer: Int,
    layout: NativeQwen4ExpPLELayout, ple: NativeQwen4ExpContract.PLE,
    bitMap: [String: Any]?, files: inout [String: NativeQwen4ExpSafetensorsFile],
    rowCachePolicy: NativeQwen4ExpPLERowCachePolicy = .current()
  ) throws {
    var named: [Int: [String: String]] = [:]
    for name in weightMap.keys {
      let range = NSRange(name.startIndex..., in: name)
      guard let match = Self.pattern.firstMatch(in: name, range: range),
        let layer = Int(name[Range(match.range(at: 1), in: name)!]), layer == decoderLayer,
        let shard = Int(name[Range(match.range(at: 2), in: name)!])
      else { continue }
      let role = String(name[Range(match.range(at: 3), in: name)!])
      guard named[shard, default: [:]][role] == nil else {
        throw NativeQwen4ExpContract.invalid("duplicate PLE \(role) for layer \(decoderLayer) shard \(shard).")
      }
      named[shard, default: [:]][role] = name
    }
    guard named.keys.sorted() == Array(0..<ple.parts) else {
      throw NativeQwen4ExpContract.invalid(
        "layer \(decoderLayer) PLE table must have exactly \(ple.parts) indexed row shards.")
    }
    func file(_ tensor: String) throws -> NativeQwen4ExpSafetensorsFile {
      guard let name = weightMap[tensor], !name.isEmpty, !name.contains("/"), !name.contains("\\"),
        name.hasSuffix(".safetensors")
      else { throw NativeQwen4ExpContract.invalid("invalid PLE shard file for \(tensor).") }
      if let opened = files[name] { return opened }
      let opened = try NativeQwen4ExpSafetensorsFile(url: directory.appendingPathComponent(name))
      files[name] = opened
      return opened
    }
    func tensor(_ name: String, in owner: NativeQwen4ExpSafetensorsFile) throws -> NativeQwen4ExpSafetensorsFile.Tensor {
      guard let entry = owner.tensors[name] else {
        throw NativeQwen4ExpContract.invalid("indexed PLE tensor \(name) is missing from its shard.")
      }
      return entry
    }
    let width = ple.rowDimensions
    var built: [Shard] = []
    var starts: [Int64] = []
    var total: Int64 = 0
    for shard in 0..<ple.parts {
      let names = named[shard]!
      guard let weightName = names["weight"] else {
        throw NativeQwen4ExpContract.invalid("PLE shard \(shard) has no weight tensor.")
      }
      let weightFile = try file(weightName)
      let weight = try tensor(weightName, in: weightFile)
      guard weight.shape.count == 2, weight.shape[0] > 0 else {
        throw NativeQwen4ExpContract.invalid("PLE shard \(shard) weight must be a 2-D row table.")
      }
      let rows = weight.shape[0]
      var entry: Shard
      if weight.dtype == "U32" {
        guard let scaleName = names["scales"], let biasName = names["biases"] else {
          throw NativeQwen4ExpContract.invalid("affine PLE shard \(shard) needs scales and biases.")
        }
        let scaleFile = try file(scaleName), biasFile = try file(biasName)
        let scales = try tensor(scaleName, in: scaleFile), biases = try tensor(biasName, in: biasFile)
        let packedBits = weight.shape[1] * 32
        guard packedBits.isMultiple(of: width), Self.supportedBits.contains(packedBits / width),
          scales.shape.count == 2, scales.shape[0] == rows, scales.shape[1] > 0,
          width.isMultiple(of: scales.shape[1]), biases.shape == scales.shape,
          ["F16", "BF16", "F32"].contains(scales.dtype), biases.dtype == scales.dtype,
          weight.end - weight.start == UInt64(rows * weight.shape[1] * 4)
        else { throw NativeQwen4ExpContract.invalid("PLE shard \(shard) affine geometry is inconsistent.") }
        let bits = packedBits / width, group = width / scales.shape[1]
        if let declared = Self.declaredSpec(bitMap, layer: decoderLayer, shard: shard),
          declared != (bits, group)
        {
          throw NativeQwen4ExpContract.invalid("PLE shard \(shard) contradicts jang_config.bit_map.")
        }
        entry = Shard(
          weightFile: weightFile, weight: weight, scaleFile: scaleFile, scales: scales,
          biasFile: biasFile, biases: biases, bits: bits, groupSize: group, rows: rows)
      } else {
        let element = ["F16": 2, "BF16": 2, "F32": 4][weight.dtype]
        guard let element, weight.shape[1] == width, names["scales"] == nil, names["biases"] == nil,
          weight.end - weight.start == UInt64(rows * width * element)
        else { throw NativeQwen4ExpContract.invalid("PLE shard \(shard) row storage is not supported.") }
        entry = Shard(
          weightFile: weightFile, weight: weight, scaleFile: nil, scales: nil, biasFile: nil,
          biases: nil, bits: nil, groupSize: nil, rows: rows)
      }
      built.append(entry)
      starts.append(total)
      total += Int64(rows)
    }
    guard total == layout.paddedRows else {
      throw NativeQwen4ExpContract.invalid(
        "layer \(decoderLayer) PLE table holds \(total) rows; the configuration requires \(layout.paddedRows).")
    }
    shards = built
    self.starts = starts
    rowCount = total
    rowDimensions = width
    self.rowCachePolicy = rowCachePolicy
    rowCache = Self.makeCache(rowCachePolicy, width: width)
  }

  private static func makeCache(_ policy: NativeQwen4ExpPLERowCachePolicy, width: Int) -> NativeQwen4ExpPLERowCache? {
    if case .bounded(let bytes) = policy { return NativeQwen4ExpPLERowCache(budgetBytes: bytes, rowDimensions: width) }
    return nil
  }

  /// The sushi merged table (`ngram_table.bin`): a safetensors-format file
  /// whose single BF16 `weight` `[rows, rowDimensions]` holds every hashed
  /// row of the one PLE slot (sushi@3fb7c409 `src/qwen4_exp.zig`, bits-16
  /// arm, `__metadata__.format` `mlx-serve-ngram`). Rows are read by `pread`.
  init(
    mergedTable url: URL, layout: NativeQwen4ExpPLELayout, ple: NativeQwen4ExpContract.PLE,
    rowCachePolicy: NativeQwen4ExpPLERowCachePolicy = .current()
  ) throws {
    let file = try NativeQwen4ExpSafetensorsFile(url: url)
    let name = url.lastPathComponent
    if let format = file.metadata["format"], format != "mlx-serve-ngram" {
      throw NativeQwen4ExpContract.invalid("\(name) declares the unknown table format '\(format)'.")
    }
    guard file.metadata["bits"] == "16", (file.metadata["group_size"] ?? "0") == "0" else {
      throw NativeQwen4ExpContract.invalid("\(name) is not a raw bf16 n-gram table.")
    }
    let width = ple.rowDimensions
    guard file.tensors.count == 1, let weight = file.tensors["weight"], weight.dtype == "BF16",
      weight.shape == [Int(layout.paddedRows), width],
      weight.end - weight.start == UInt64(layout.paddedRows) * UInt64(width) * 2
    else {
      throw NativeQwen4ExpContract.invalid(
        "\(name) must hold one BF16 weight [\(layout.paddedRows), \(width)] for this configuration.")
    }
    shards = [
      Shard(
        weightFile: file, weight: weight, scaleFile: nil, scales: nil, biasFile: nil, biases: nil,
        bits: nil, groupSize: nil, rows: Int(layout.paddedRows))
    ]
    starts = [0]
    rowCount = layout.paddedRows
    rowDimensions = width
    self.rowCachePolicy = rowCachePolicy
    rowCache = Self.makeCache(rowCachePolicy, width: width)
  }

  private static func declaredSpec(_ bitMap: [String: Any]?, layer: Int, shard: Int) -> (Int, Int)? {
    guard let bitMap else { return nil }
    for (key, value) in bitMap {
      guard key.hasSuffix(".ngram_embedding.shards.\(shard).weight"),
        key.contains("layers.*.ple.") || key.contains("layers.\(layer).ple."),
        let spec = value as? [String: Any], let bits = spec["bits"] as? Int,
        let group = spec["group_size"] as? Int
      else { continue }
      return (bits, group)
    }
    return nil
  }

  func gather(_ rows: [Int64]) throws -> [Float] {
    guard !rows.isEmpty else { return [] }
    // A prefetch for exactly these rows is joined here instead of read twice (row 2403).
    prefetchState.lock()
    let prefetched = prefetchRows == rows
    prefetchState.unlock()
    if prefetched {
      prefetchQueue.sync {}
      prefetchState.lock()
      let values = prefetchRows == rows && prefetchedValues.count == rows.count * rowDimensions
        ? prefetchedValues : []
      if !values.isEmpty {
        prefetchRows = []
        prefetchedValues = []
      }
      prefetchState.unlock()
      if values.count == rows.count * rowDimensions { return values }
    }
    return try gatherThroughPolicy(rows)
  }

  /// Row 2533: `off` serves every row from the whole table decoded once; a bounded policy serves
  /// cached rows and reads only the misses from disk.
  private func gatherThroughPolicy(_ rows: [Int64]) throws -> [Float] {
    let width = rowDimensions
    if case .off = rowCachePolicy {
      residentLock.lock(); defer { residentLock.unlock() }
      if resident == nil {
        guard rowCount * Int64(width) <= Int64(Int32.max) * 4 else {
          throw NativeQwen4ExpContract.invalid("the PLE table is too large to load whole; use a bounded row cache.")
        }
        resident = try readRows(Array(0..<rowCount))
      }
      var output = [Float](repeating: 0, count: rows.count * width)
      for (index, row) in rows.enumerated() {
        guard row >= 0, row < rowCount else { throw NativeQwen4ExpContract.invalid("PLE row \(row) is outside the table.") }
        let start = Int(row) * width
        output.replaceSubrange(index * width..<(index + 1) * width, with: resident![start..<(start + width)])
      }
      return output
    }
    guard let cache = rowCache else { return try readRows(rows) }
    var output = [Float](repeating: 0, count: rows.count * width)
    var missing: [Int64] = [], missingSlots: [Int] = []
    for (index, row) in rows.enumerated() {
      if let hit = cache.lookup(row) {
        output.replaceSubrange(index * width..<(index + 1) * width, with: hit)
      } else { missing.append(row); missingSlots.append(index) }
    }
    if !missing.isEmpty {
      let fetched = try readRows(missing)
      for (offset, slot) in missingSlots.enumerated() {
        let values = Array(fetched[offset * width..<(offset + 1) * width])
        output.replaceSubrange(slot * width..<(slot + 1) * width, with: values)
        cache.insert(missing[offset], values)
      }
    }
    return output
  }

  /// Row reads for a coming PLE layer, issued before the GPU runs the layers between the forward
  /// input and that layer (row 2403). Only one prefetch is kept: a decode step's single-token
  /// request replaces a stale prefill request.
  func prefetch(_ rows: [Int64]) {
    guard !rows.isEmpty else { return }
    prefetchState.lock()
    if prefetchRows == rows { prefetchState.unlock(); return }
    prefetchRows = rows
    prefetchedValues = []
    prefetchState.unlock()
    prefetchQueue.async { [weak self] in
      guard let self else { return }
      // Row 2403 + row 2533: route prefetch through the active row-cache policy so warm cache hits
      // never re-read or re-dequantize from disk, and cold misses populate the bounded LRU cache
      // while overlapping the GPU work of earlier layers.
      let values = (try? self.gatherThroughPolicy(rows)) ?? []
      self.prefetchState.lock()
      if self.prefetchRows == rows { self.prefetchedValues = values }
      self.prefetchState.unlock()
    }
  }

  private func readRows(_ rows: [Int64]) throws -> [Float] {
    let width = rowDimensions
    var output = [Float](repeating: 0, count: rows.count * width)
    let failure = NativeQwen4ExpFirstError()
    try output.withUnsafeMutableBufferPointer { buffer in
      let base = buffer.baseAddress!
      let pointer = UncheckedPointer(base)
      // SSD latency dominates single-row reads; spread larger gathers over
      // cores. Every row writes only its own output range.
      let chunk = 8
      let chunks = (rows.count + chunk - 1) / chunk
      if chunks <= 1 {
        for (index, row) in rows.enumerated() { try readRow(row, into: base + index * width) }
      } else {
        DispatchQueue.concurrentPerform(iterations: chunks) { part in
          let range = (part * chunk)..<min(rows.count, (part + 1) * chunk)
          for index in range {
            do { try self.readRow(rows[index], into: pointer.value + index * width) } catch {
              failure.record(error)
              return
            }
          }
        }
      }
    }
    if let error = failure.error { throw error }
    return output
  }

  private func readRow(_ row: Int64, into destination: UnsafeMutablePointer<Float>) throws {
    guard row >= 0, row < rowCount else {
      throw NativeQwen4ExpContract.invalid("PLE row \(row) is outside the table.")
    }
    var low = 0, high = starts.count
    while low < high {
      let mid = (low + high) / 2
      if starts[mid] <= row { low = mid + 1 } else { high = mid }
    }
    let shard = shards[low - 1]
    let local = Int(row - starts[low - 1])
    let width = rowDimensions
    guard let bits = shard.bits, let group = shard.groupSize, let scales = shard.scales,
      let biases = shard.biases, let scaleFile = shard.scaleFile, let biasFile = shard.biasFile
    else {
      let element = shard.weight.dtype == "F32" ? 4 : 2
      var bytes = [UInt8](repeating: 0, count: width * element)
      try bytes.withUnsafeMutableBytes {
        try shard.weightFile.read(
          at: shard.weight.start + UInt64(local * width * element), count: width * element,
          into: $0.baseAddress!)
      }
      for column in 0..<width {
        destination[column] = Self.float(bytes, at: column, dtype: shard.weight.dtype)
      }
      return
    }
    let words = shard.weight.shape[1]
    var packed = [UInt32](repeating: 0, count: words + 1)
    try packed.withUnsafeMutableBytes {
      try shard.weightFile.read(
        at: shard.weight.start + UInt64(local * words * 4), count: words * 4, into: $0.baseAddress!)
    }
    let groups = width / group
    let metaElement = scales.dtype == "F32" ? 4 : 2
    var scaleBytes = [UInt8](repeating: 0, count: groups * metaElement)
    var biasBytes = [UInt8](repeating: 0, count: groups * metaElement)
    try scaleBytes.withUnsafeMutableBytes {
      try scaleFile.read(
        at: scales.start + UInt64(local * groups * metaElement), count: groups * metaElement,
        into: $0.baseAddress!)
    }
    try biasBytes.withUnsafeMutableBytes {
      try biasFile.read(
        at: biases.start + UInt64(local * groups * metaElement), count: groups * metaElement,
        into: $0.baseAddress!)
    }
    // MLX affine packing: one continuous LSB-first bitstream per row over
    // little-endian UInt32 words; value = code * scale + bias per group.
    let mask = UInt64((1 << bits) - 1)
    for column in 0..<width {
      let bit = column * bits
      let word = bit >> 5, shift = UInt64(bit & 31)
      let pair = UInt64(UInt32(littleEndian: packed[word]))
        | (UInt64(UInt32(littleEndian: packed[word + 1])) << 32)
      let code = Float((pair >> shift) & mask)
      let g = column / group
      destination[column] =
        code * Self.float(scaleBytes, at: g, dtype: scales.dtype)
        + Self.float(biasBytes, at: g, dtype: biases.dtype)
    }
  }

  private static func float(_ bytes: [UInt8], at index: Int, dtype: String) -> Float {
    bytes.withUnsafeBytes { raw in
      switch dtype {
      case "F32":
        return Float(bitPattern: UInt32(littleEndian: raw.loadUnaligned(fromByteOffset: index * 4, as: UInt32.self)))
      case "BF16":
        let bits = UInt16(littleEndian: raw.loadUnaligned(fromByteOffset: index * 2, as: UInt16.self))
        return Float(bitPattern: UInt32(bits) << 16)
      default:
        let bits = UInt16(littleEndian: raw.loadUnaligned(fromByteOffset: index * 2, as: UInt16.self))
        return Float(Float16(bitPattern: bits))
      }
    }
  }
}

private struct UncheckedPointer: @unchecked Sendable {
  let value: UnsafeMutablePointer<Float>
  init(_ value: UnsafeMutablePointer<Float>) { self.value = value }
}

private final class NativeQwen4ExpFirstError: @unchecked Sendable {
  private let lock = NSLock()
  private var first: Error?
  var error: Error? { lock.withLock { first } }
  func record(_ error: Error) { lock.withLock { if first == nil { first = error } } }
}

// MARK: - Directory preflight

/// What the directory preflight admitted for one load: the exact config bytes
/// it validated, the optional JANGH sidecar, and the opened PLE row tables.
struct NativeQwen4ExpPreparedBundle: Sendable {
  let configurationDigest: String
  let sidecar: Data?
  let tables: [Int: any NativeQwen4ExpPLESource]
  /// Admitted EXL3 banks of every decoder layer (empty unless `expert_quant`
  /// declares EXL3).
  var exl3Banks: [Int: [NativeEXL3Bank]] = [:]

  static func digest(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }
}

/// Metadata-only admission of a `qwen4_exp` model directory, before any
/// weight byte is loaded: JANGH2 bank headers are cross-checked against the
/// architecture, and every PLE row shard header is validated and opened for
/// `pread`. The prepared bundle is bound for the duration of one load so the
/// registry's creator (which receives only config bytes) builds a complete
/// model or refuses; no process-wide state is kept.
enum NativeQwen4ExpPreflight {
  @TaskLocal static var prepared: NativeQwen4ExpPreparedBundle?

  /// Runs the preflight, then `load` with the prepared bundle bound. Other
  /// families pass through unchanged.
  static func loading<Result>(directory: URL, _ load: () async throws -> Result) async throws -> Result {
    let bundle = try inspect(directory: directory)
    return try await $prepared.withValue(bundle) { try await load() }
  }

  /// Nil when the directory does not declare `qwen4_exp`.
  static func inspect(directory: URL) throws -> NativeQwen4ExpPreparedBundle? {
    let configURL = directory.appendingPathComponent("config.json")
    guard let data = try? Data(contentsOf: configURL), data.count <= 16 * 1024 * 1024,
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      root["model_type"] as? String == "qwen4_exp"
    else { return nil }
    let contract = try NativeQwen4ExpContract(root: root)
    let sidecarURL = directory.appendingPathComponent("jang_config.json")
    let sidecar = FileManager.default.fileExists(atPath: sidecarURL.path)
      ? try Data(contentsOf: sidecarURL) : nil
    let jangh = NativeJANGHFormatContract.declaresCustomFormat(configuration: data, sidecar: sidecar)
    if jangh {
      guard contract.expertQuant == nil else {
        throw NativeQwen4ExpContract.invalid("JANGH2 banks and EXL3 expert_quant cannot both own the routed experts.")
      }
      try inspectBanks(directory: directory, configuration: data, sidecar: sidecar, contract: contract)
    }
    var weightMap: [String: String]?
    func index(_ purpose: String) throws -> [String: String] {
      if let weightMap { return weightMap }
      let indexURL = directory.appendingPathComponent("model.safetensors.index.json")
      guard let indexData = try? Data(contentsOf: indexURL),
        let index = try? JSONSerialization.jsonObject(with: indexData) as? [String: Any],
        let map = index["weight_map"] as? [String: String]
      else { throw NativeQwen4ExpContract.invalid("\(purpose) requires model.safetensors.index.json.") }
      weightMap = map
      return map
    }
    var tables: [Int: any NativeQwen4ExpPLESource] = [:]
    var files: [String: NativeQwen4ExpSafetensorsFile] = [:]
    if let ple = contract.ple {
      let map = try index("the PLE table")
      if let external = contract.ngramTable {
        guard !map.keys.contains(where: NativeQwen4ExpPLEFileTable.isTableTensor) else {
          throw NativeQwen4ExpContract.invalid("the PLE rows are declared both in ngram_table and in indexed shards.")
        }
        tables[ple.decoderLayers[0]] = try NativeQwen4ExpPLEFileTable(
          mergedTable: directory.appendingPathComponent(external.file),
          layout: NativeQwen4ExpPLELayout(ple, vocabulary: contract.vocabularySize, pleIndex: 0), ple: ple)
      } else {
        let bitMap = (root["jang_config"] as? [String: Any])?["bit_map"] as? [String: Any]
        for (slot, layer) in ple.decoderLayers.enumerated() {
          tables[layer] = try NativeQwen4ExpPLEFileTable(
            directory: directory, weightMap: map, decoderLayer: layer,
            layout: NativeQwen4ExpPLELayout(ple, vocabulary: contract.vocabularySize, pleIndex: slot),
            ple: ple, bitMap: bitMap, files: &files)
        }
      }
      try checkUnitTableScale(directory: directory, weightMap: map, files: &files)
    }
    var bundle = NativeQwen4ExpPreparedBundle(
      configurationDigest: NativeQwen4ExpPreparedBundle.digest(data), sidecar: sidecar, tables: tables)
    if let quant = contract.expertQuant {
      bundle.exl3Banks = try exl3Banks(weightMap: try index("EXL3 expert admission"), quant: quant, contract: contract) {
        try header(directory.appendingPathComponent($0))
      }
    }
    return bundle
  }

  /// `ngram_embedding.weight_scale` (a `[1]` scalar in sushi packs) has no
  /// reviewed meaning other than 1; any other value refuses instead of being
  /// silently dropped. Reads two to four bytes per declared scale.
  private static func checkUnitTableScale(
    directory: URL, weightMap: [String: String], files: inout [String: NativeQwen4ExpSafetensorsFile]
  ) throws {
    for (name, shard) in weightMap where name.hasSuffix(".ngram_embedding.weight_scale") {
      guard !shard.contains("/"), shard.hasSuffix(".safetensors") else {
        throw NativeQwen4ExpContract.invalid("invalid shard file for \(name).")
      }
      let file = try files[shard] ?? NativeQwen4ExpSafetensorsFile(url: directory.appendingPathComponent(shard))
      files[shard] = file
      guard let tensor = file.tensors[name], tensor.shape.reduce(1, *) == 1,
        let width = ["BF16": 2, "F16": 2, "F32": 4][tensor.dtype], tensor.end - tensor.start == UInt64(width)
      else { throw NativeQwen4ExpContract.invalid("\(name) must be one scalar.") }
      var bytes = [UInt8](repeating: 0, count: 4)
      try bytes.withUnsafeMutableBytes { try file.read(at: tensor.start, count: width, into: $0.baseAddress!) }
      let raw = bytes.withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) }
      let value: Float =
        switch tensor.dtype {
        case "F32": Float(bitPattern: UInt32(littleEndian: raw))
        case "BF16": Float(bitPattern: UInt32(UInt16(truncatingIfNeeded: UInt32(littleEndian: raw))) << 16)
        default: Float(Float16(bitPattern: UInt16(truncatingIfNeeded: UInt32(littleEndian: raw))))
        }
      guard value == 1 else {
        throw NativeQwen4ExpContract.invalid("\(name) is \(value); only a unit n-gram table scale is reviewed.")
      }
    }
  }

  /// 8-byte length plus JSON of one safetensors file, and the file size.
  static func header(_ url: URL) throws -> (Data, Int?) {
    guard let handle = try? FileHandle(forReadingFrom: url) else {
      throw NativeQwen4ExpContract.invalid("cannot open \(url.lastPathComponent).")
    }
    defer { try? handle.close() }
    let size = try handle.seekToEnd()
    try handle.seek(toOffset: 0)
    guard let prefix = try handle.read(upToCount: 8), prefix.count == 8 else {
      throw NativeQwen4ExpContract.invalid("\(url.lastPathComponent) is not a safetensors file.")
    }
    let length = prefix.withUnsafeBytes { UInt64(littleEndian: $0.loadUnaligned(as: UInt64.self)) }
    guard length <= 100_000_000, length <= size - 8, let json = try handle.read(upToCount: Int(length)),
      json.count == Int(length)
    else { throw NativeQwen4ExpContract.invalid("invalid safetensors header in \(url.lastPathComponent).") }
    return (prefix + json, Int(size))
  }

  private static let exl3Layer = try! NSRegularExpression(
    pattern: #"^(?:model\.language_model\.|language_model\.model\.|language_model\.|model\.)layers\.(\d+)\.mlp\.switch_mlp\.(?:gate|up|down)_proj$"#)

  /// Admits every indexed EXL3 shard header against `expert_quant` and the
  /// expert geometry, checks the index names each bank's tensors in the shard
  /// that holds them, and requires gate/up/down banks for every decoder
  /// layer. MTP banks are validated too; the MTP head itself is not built.
  static func exl3Banks(
    weightMap: [String: String], quant: NativeEXL3ExpertQuant, contract c: NativeQwen4ExpContract,
    header: (String) throws -> (Data, Int?)
  ) throws -> [Int: [NativeEXL3Bank]] {
    let shards = Set(weightMap.filter { $0.key.hasSuffix(".trellis") }.values)
    var layers: [Int: [NativeEXL3Bank]] = [:]
    var covered = Set<String>()
    for shard in shards.sorted() {
      guard !shard.isEmpty, !shard.contains("/"), !shard.contains("\\"), shard.hasSuffix(".safetensors") else {
        throw NativeQwen4ExpContract.invalid("invalid EXL3 shard file name \(shard).")
      }
      let (data, size) = try header(shard)
      let banks = try NativeEXL3Headers.admit(
        data, quant: quant, experts: c.expertCount, hidden: c.hiddenDimensions,
        intermediate: c.expertDimensions, fileSize: size)
      for bank in banks {
        for suffix in [".trellis", ".suh", ".svh"] {
          guard weightMap[bank.prefix + suffix] == shard else {
            throw NativeQwen4ExpContract.invalid("the index does not place \(bank.prefix)\(suffix) in \(shard).")
          }
          covered.insert(bank.prefix + suffix)
        }
        let range = NSRange(bank.prefix.startIndex..., in: bank.prefix)
        guard let match = exl3Layer.firstMatch(in: bank.prefix, range: range),
          let layer = Int(bank.prefix[Range(match.range(at: 1), in: bank.prefix)!])
        else {
          guard NativeQwen4ExpModel.isDropped(bank.prefix + ".trellis") else {
            throw NativeQwen4ExpContract.invalid("EXL3 bank \(bank.prefix) belongs to no decoder layer.")
          }
          continue
        }
        guard layer < c.layerCount else {
          throw NativeQwen4ExpContract.invalid("EXL3 bank \(bank.prefix) is outside the decoder layers.")
        }
        layers[layer, default: []].append(bank)
      }
    }
    if let stray = weightMap.keys.sorted().first(where: { key in
      [".trellis", ".suh", ".svh"].contains(where: key.hasSuffix) && !covered.contains(key)
    }) {
      throw NativeQwen4ExpContract.invalid("indexed EXL3 tensor \(stray) is not part of an admitted bank.")
    }
    for layer in 0..<c.layerCount {
      let roles = (layers[layer] ?? []).map { $0.prefix.split(separator: ".").last.map(String.init) ?? "" }.sorted()
      guard roles == ["down_proj", "gate_proj", "up_proj"] else {
        throw NativeQwen4ExpContract.invalid("decoder layer \(layer) needs exactly one EXL3 gate, up and down bank.")
      }
    }
    return layers
  }

  private static func inspectBanks(
    directory: URL, configuration: Data, sidecar: Data?, contract: NativeQwen4ExpContract
  ) throws {
    for legacy in ["jangtq_runtime.safetensors", "jangtq_stacked.safetensors"]
    where FileManager.default.fileExists(atPath: directory.appendingPathComponent(legacy).path) {
      throw NativeJANGHMetadata.invalid("JANGH cannot coexist with legacy JANGTQ runtime or overlay files")
    }
    let admission = try NativeQwen4ExpJANGHAdmission(configuration: configuration, sidecar: sidecar)
    guard admission.bankLayers == Set(0..<contract.layerCount) else {
      throw NativeJANGHMetadata.invalid("JANGH custom banks do not cover every qwen4_exp decoder layer")
    }
    let inventory = try NativeJANGHSafetensorsHeaders(directory: directory)
    for module in admission.contract.projections.keys {
      for suffix in [".tq_packed", ".tq_norms", ".weight", ".scales"]
      where inventory.headers[module + suffix] != nil {
        throw NativeJANGHMetadata.invalid("conflicting JANGH and legacy weight representation for \(module)")
      }
      guard let packed = inventory.headers[module + NativeJANGHFormatContract.packedSuffix],
        let scales = inventory.headers[module + NativeJANGHFormatContract.scalesSuffix]
      else { throw NativeJANGHMetadata.invalid("missing indexed JANGH bank \(module)") }
      let isDown = module.hasSuffix(".down_proj")
      try admission.contract.validateTensorHeaders(
        module: module, experts: contract.expertCount,
        inputDimensions: isDown ? contract.expertDimensions : contract.hiddenDimensions,
        outputDimensions: isDown ? contract.hiddenDimensions : contract.expertDimensions,
        packedShape: packed.shape, packedDType: packed.dtype,
        scalesShape: scales.shape, scalesDType: scales.dtype)
    }
  }
}
