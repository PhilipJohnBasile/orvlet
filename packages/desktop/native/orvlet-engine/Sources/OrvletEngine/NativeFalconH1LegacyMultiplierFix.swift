// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Compatibility loader for legacy quantized MLX Falcon-H1 checkpoints
// (such as `mlx-community--Falcon-H1-3B-Instruct-4bit`) whose `conv1d.weight` was
// saved already transposed (`[C, K, 1]`) WITHOUT folding the Falcon-H1 μP multipliers
// into the projection weights. Pinned `FalconH1Model.sanitize` treats transposed
// `conv1d.weight` as proof that μP multipliers were already folded, leaving unfolded
// checkpoints with ~64x oversized `lm_head` and ~5.7x undersized `embed_tokens`.
//
// When a non-tied `falcon_h1` checkpoint has `embedding_multiplier / lm_head_multiplier > 20`
// yet `mean(|embed_tokens|) / mean(|lm_head|) < 10`, this loader folds the exact Falcon-H1
// μP multipliers into quantized `(scales, biases)` (exact for affine quantization since
// `m * (q * s + b) == q * (m * s) + (m * b)`) or unquantized `weight` tensors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

enum NativeFalconH1LegacyMultiplierFix {
  struct Multipliers: Equatable, Sendable {
    let embeddingMultiplier: Float
    let lmHeadMultiplier: Float
    let attentionInMultiplier: Float
    let attentionOutMultiplier: Float
    let ssmInMultiplier: Float
    let ssmOutMultiplier: Float
    let mlpGateMultiplier: Float
    let mlpDownMultiplier: Float
    let mambaDSSM: Int
    let mambaNGroups: Int
    let mambaDState: Int
    let mambaNHeads: Int
    let ssmMultipliers: [Float]
    let tieWordEmbeddings: Bool

    static func decode(from config: [String: Any]) -> Self? {
      guard (config["model_type"] as? String) == "falcon_h1" else { return nil }
      let tie = (config["tie_word_embeddings"] as? Bool) ?? false
      guard !tie else { return nil }
      func f(_ key: String, _ fallback: Float) -> Float {
        if let n = config[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.floatValue }
        return fallback
      }
      func i(_ key: String, _ fallback: Int) -> Int { (config[key] as? Int) ?? fallback }
      let embed = f("embedding_multiplier", 1.0)
      let lmHead = f("lm_head_multiplier", 1.0)
      guard lmHead > 0, (embed / lmHead) > 20.0 else { return nil }
      let mlpRaw = (config["mlp_multipliers"] as? [NSNumber])?.map(\.floatValue) ?? [1.0, 1.0]
      let ssmRaw = (config["ssm_multipliers"] as? [NSNumber])?.map(\.floatValue) ?? [1.0, 1.0, 1.0, 1.0, 1.0]
      guard mlpRaw.count >= 2, ssmRaw.count == 5 else { return nil }
      return Self(
        embeddingMultiplier: embed,
        lmHeadMultiplier: lmHead,
        attentionInMultiplier: f("attention_in_multiplier", 1.0),
        attentionOutMultiplier: f("attention_out_multiplier", 1.0),
        ssmInMultiplier: f("ssm_in_multiplier", 1.0),
        ssmOutMultiplier: f("ssm_out_multiplier", 1.0),
        mlpGateMultiplier: mlpRaw[0],
        mlpDownMultiplier: mlpRaw[1],
        mambaDSSM: i("mamba_d_ssm", 1536),
        mambaNGroups: i("mamba_n_groups", 1),
        mambaDState: i("mamba_d_state", 256),
        mambaNHeads: i("mamba_n_heads", 128),
        ssmMultipliers: ssmRaw,
        tieWordEmbeddings: tie
      )
    }

    func mupVector() -> MLXArray {
      let groupsTimeState = mambaNGroups * mambaDState
      let sizes = [mambaDSSM, mambaDSSM, groupsTimeState, groupsTimeState, mambaNHeads]
      let segments = zip(sizes, ssmMultipliers).map { size, m in
        MLX.broadcast(MLXArray(m), to: [size])
      }
      return concatenated(segments)
    }
  }

  /// Returns `true` when `embed_tokens` and `lm_head` magnitudes show that μP multipliers
  /// have NOT been folded into the checkpoint tensors yet.
  static func isUnfolded(weights: [String: MLXArray], metadata: [String: String]) -> Bool {
    if metadata["mlx_swift_lm.falcon_h1.scaling"] == "attention_qkv_runtime_key_v1" { return false }
    guard let embed = weights["model.embed_tokens.scales"] ?? weights["model.embed_tokens.weight"],
      let lmHead = weights["lm_head.scales"] ?? weights["lm_head.weight"]
    else { return false }
    let embedMag = MLX.mean(MLX.abs(embed.asType(.float32)))
    let lmHeadMag = MLX.mean(MLX.abs(lmHead.asType(.float32)))
    eval(embedMag, lmHeadMag)
    let em = embedMag.item(Float.self)
    let lm = lmHeadMag.item(Float.self)
    guard em.isFinite, lm.isFinite, lm > 0 else { return false }
    return (em / lm) < 10.0
  }

  /// Folds Falcon-H1 μP multipliers into unfolded quantized `(scales, biases)` or dense `weight` tensors.
  static func foldUnfoldedMultipliers(
    _ weights: [String: MLXArray], multipliers: Multipliers, metadata: [String: String]
  ) -> [String: MLXArray] {
    guard isUnfolded(weights: weights, metadata: metadata) else { return weights }
    let inProjScale = multipliers.ssmInMultiplier * multipliers.mupVector()
    var result = weights

    func scaleTensor(baseKey: String, scalar: Float) {
      guard scalar != 1.0 else { return }
      if let scales = result["\(baseKey).scales"] {
        result["\(baseKey).scales"] = (scales.asType(.float32) * scalar).asType(scales.dtype)
        if let biases = result["\(baseKey).biases"] {
          result["\(baseKey).biases"] = (biases.asType(.float32) * scalar).asType(biases.dtype)
        }
      } else if let weight = result["\(baseKey).weight"] {
        result["\(baseKey).weight"] = (weight.asType(.float32) * scalar).asType(weight.dtype)
      }
    }

    func scaleTensorRowwise(baseKey: String, rowVector: MLXArray) {
      if let scales = result["\(baseKey).scales"] {
        guard scales.dim(0) == rowVector.dim(0) else { return }
        let factor = rowVector[0..., .newAxis]
        result["\(baseKey).scales"] = (scales.asType(.float32) * factor).asType(scales.dtype)
        if let biases = result["\(baseKey).biases"] {
          result["\(baseKey).biases"] = (biases.asType(.float32) * factor).asType(biases.dtype)
        }
      } else if let weight = result["\(baseKey).weight"] {
        guard weight.dim(0) == rowVector.dim(0) else { return }
        let factor = rowVector[0..., .newAxis]
        result["\(baseKey).weight"] = (weight.asType(.float32) * factor).asType(weight.dtype)
      }
    }

    var baseKeys = Set<String>()
    for key in weights.keys {
      for suffix in [".weight", ".scales", ".biases"] where key.hasSuffix(suffix) {
        baseKeys.insert(String(key.dropLast(suffix.count)))
        break
      }
    }

    for baseKey in baseKeys {
      if baseKey == "model.embed_tokens" {
        scaleTensor(baseKey: baseKey, scalar: multipliers.embeddingMultiplier)
      } else if baseKey == "lm_head" {
        scaleTensor(baseKey: baseKey, scalar: multipliers.lmHeadMultiplier)
      } else if baseKey.hasSuffix(".q_proj") || baseKey.hasSuffix(".k_proj") || baseKey.hasSuffix(".v_proj") {
        scaleTensor(baseKey: baseKey, scalar: multipliers.attentionInMultiplier)
      } else if baseKey.hasSuffix(".o_proj") {
        scaleTensor(baseKey: baseKey, scalar: multipliers.attentionOutMultiplier)
      } else if baseKey.hasSuffix(".out_proj") {
        scaleTensor(baseKey: baseKey, scalar: multipliers.ssmOutMultiplier)
      } else if baseKey.hasSuffix(".gate_proj") {
        scaleTensor(baseKey: baseKey, scalar: multipliers.mlpGateMultiplier)
      } else if baseKey.hasSuffix(".down_proj") {
        scaleTensor(baseKey: baseKey, scalar: multipliers.mlpDownMultiplier)
      } else if baseKey.hasSuffix(".in_proj") {
        scaleTensorRowwise(baseKey: baseKey, rowVector: inProjScale)
      }
    }
    return result
  }

  static func weightLoading(directory: URL) -> OrvletWeightLoading? {
    guard let config = HubModelFiles.json(directory.appendingPathComponent("config.json")),
      let multipliers = Multipliers.decode(from: config)
    else { return nil }
    return OrvletWeightLoading { model, weightURLs, perLayerQuantization in
      var (weights, metadata) = try orvletLoadWeightArrays(urls: weightURLs)
      weights = model.sanitize(weights: weights, metadata: metadata)
      weights = Self.foldUnfoldedMultipliers(weights, multipliers: multipliers, metadata: metadata)
      if let perLayerQuantization {
        quantize(model: model) { path, _ in
          if weights["\(path).scales"] != nil {
            return perLayerQuantization.quantization(layer: path)?.asTuple
          }
          return nil
        }
      }
      try model.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
      weights = [:]
      try model.prepare()
      eval(model)
    }
  }
}
