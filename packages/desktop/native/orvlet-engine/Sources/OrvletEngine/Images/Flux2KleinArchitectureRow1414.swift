// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Joint validation for the supported FLUX.2 Klein transformer and Qwen3 encoder configurations.

import Foundation

struct Flux2KleinArchitectureRow1414: Sendable, Equatable {
  enum Capacity: Sendable, Equatable { case klein4B, klein9B }

  let capacity: Capacity
  let isDistilled: Bool
  let hiddenSize: Int
  let hiddenLayers: Int
  let intermediateSize: Int
  let attentionHeads: Int
  let keyValueHeads: Int
  let headDimension: Int
  let vocabularySize: Int
  let tieWordEmbeddings: Bool
  let rmsNormEpsilon: Float
  let ropeTheta: Float
  let maximumPositionEmbeddings: Int
  let imageChannels: Int
  let imageOutputChannels: Int
  let transformerLayers: Int
  let singleTransformerLayers: Int
  let transformerHeads: Int
  let transformerHeadDimension: Int
  let jointAttentionDimension: Int
  let rotaryAxes: [Int]
  let timestepGuidanceChannels: Int
  let transformerRopeTheta: Int
  let transformerEpsilon: Float
  let mlpRatio: Double

  init(transformer: [String: Any], textEncoder: [String: Any], isDistilled: Bool) throws {
    let transformerClass = transformer["_class_name"] as? String
    let textArchitectures = textEncoder["architectures"] as? [String] ?? []
    guard transformerClass == "Flux2Transformer2DModel",
      textEncoder["model_type"] as? String == "qwen3",
      textArchitectures.contains("Qwen3ForCausalLM") else {
      throw ImageModelFailure.invalidModel("FLUX.2 Klein requires a Flux2Transformer2DModel and a Qwen3ForCausalLM encoder.")
    }

    hiddenSize = textEncoder["hidden_size"] as? Int ?? 0
    hiddenLayers = textEncoder["num_hidden_layers"] as? Int ?? 0
    intermediateSize = textEncoder["intermediate_size"] as? Int ?? 0
    attentionHeads = textEncoder["num_attention_heads"] as? Int ?? 0
    keyValueHeads = textEncoder["num_key_value_heads"] as? Int ?? 0
    headDimension = textEncoder["head_dim"] as? Int ?? 0
    vocabularySize = textEncoder["vocab_size"] as? Int ?? 0
    tieWordEmbeddings = textEncoder["tie_word_embeddings"] as? Bool ?? false
    rmsNormEpsilon = Float(textEncoder["rms_norm_eps"] as? Double ?? 0)
    ropeTheta = Float(textEncoder["rope_theta"] as? Double ?? 0)
    maximumPositionEmbeddings = textEncoder["max_position_embeddings"] as? Int ?? 0
    imageChannels = transformer["in_channels"] as? Int ?? 0
    imageOutputChannels = transformer["out_channels"] as? Int ?? imageChannels
    transformerLayers = transformer["num_layers"] as? Int ?? 0
    singleTransformerLayers = transformer["num_single_layers"] as? Int ?? 0
    transformerHeads = transformer["num_attention_heads"] as? Int ?? 0
    transformerHeadDimension = transformer["attention_head_dim"] as? Int ?? 0
    jointAttentionDimension = transformer["joint_attention_dim"] as? Int ?? 0
    rotaryAxes = transformer["axes_dims_rope"] as? [Int] ?? []
    timestepGuidanceChannels = transformer["timestep_guidance_channels"] as? Int ?? 0
    transformerRopeTheta = transformer["rope_theta"] as? Int ?? 0
    transformerEpsilon = Float(transformer["eps"] as? Double ?? 0)
    mlpRatio = transformer["mlp_ratio"] as? Double ?? 0
    self.isDistilled = isDistilled

    guard textEncoder["attention_bias"] as? Bool == false,
      (textEncoder["hidden_act"] as? String ?? "") == "silu",
      textEncoder["use_sliding_window"] as? Bool != true,
      textEncoder["rope_scaling"] == nil || textEncoder["rope_scaling"] is NSNull,
      hiddenLayers >= 28,
      headDimension == 128,
      keyValueHeads == 8,
      vocabularySize == 151_936,
      rmsNormEpsilon == 1e-6,
      ropeTheta == 1_000_000,
      maximumPositionEmbeddings == 40_960,
      imageChannels == 128,
      imageOutputChannels == 128,
      transformerHeadDimension == 128,
      rotaryAxes == [32, 32, 32, 32],
      transformer["guidance_embeds"] as? Bool == false,
      mlpRatio == 3,
      timestepGuidanceChannels == 256,
      transformerRopeTheta == 2_000,
      transformerEpsilon == 1e-6,
      (transformer["patch_size"] as? Int ?? 0) == 1 else {
      throw ImageModelFailure.invalidModel("The FLUX.2 Klein transformer and Qwen3 encoder configuration is unsupported.")
    }

    if hiddenSize == 2_560, intermediateSize == 9_728, attentionHeads == 32,
      hiddenLayers == 36, transformerLayers == 5, singleTransformerLayers == 20,
      transformerHeads == 24, jointAttentionDimension == 7_680 {
      capacity = .klein4B
    } else if hiddenSize == 4_096, intermediateSize == 12_288, attentionHeads == 32,
      hiddenLayers == 36, transformerLayers == 8, singleTransformerLayers == 24,
      transformerHeads == 32, jointAttentionDimension == 12_288 {
      capacity = .klein9B
    } else {
      throw ImageModelFailure.invalidModel("The FLUX.2 Klein model dimensions do not match a supported 4B or 9B configuration.")
    }

    guard jointAttentionDimension == 3 * hiddenSize else {
      throw ImageModelFailure.invalidModel("The FLUX.2 Klein transformer context width does not match its three selected Qwen3 states.")
    }
  }
}
