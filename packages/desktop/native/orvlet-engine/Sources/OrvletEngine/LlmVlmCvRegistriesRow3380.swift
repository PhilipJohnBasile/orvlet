// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the LLM, VLM, and CV family registries in
// `packages/shared/src/wave-a4/llm-vlm-and-cv-family-registries.ts`.
// No networking or I/O. Configs are JSON values, mirroring the TS
// `unknown`-typed contract surface.

import Foundation

enum FamilyJSONValue3380: Equatable, Sendable {
  case null
  case bool(Bool)
  case number(Double)
  case string(String)
  case array([FamilyJSONValue3380])
  case object([String: FamilyJSONValue3380])
}

private func familyAsRecord3380(_ value: FamilyJSONValue3380?) -> [String: FamilyJSONValue3380]? {
  guard case .object(let record)? = value else { return nil }
  return record
}

private func familyField3380(_ config: [String: FamilyJSONValue3380], _ path: String) -> FamilyJSONValue3380? {
  var current: FamilyJSONValue3380? = .object(config)
  for key in path.split(separator: ".") {
    guard let record = familyAsRecord3380(current), let next = record[String(key)] else { return nil }
    current = next
  }
  return current
}

private func familyPositive3380(_ value: FamilyJSONValue3380?) -> Bool {
  guard case .number(let number)? = value, number.isFinite, number == number.rounded(),
        number > 0, number <= 9_007_199_254_740_991 else { return false }
  return true
}

private func familyNumber3380(_ value: FamilyJSONValue3380?) -> Double? {
  guard case .number(let number)? = value else { return nil }
  return number
}

private func familyString3380(_ value: FamilyJSONValue3380?) -> String? {
  guard case .string(let string)? = value else { return nil }
  return string
}

private func familyHasWeights3380(_ names: [String], _ prefix: String) -> Bool {
  if prefix.hasSuffix(".") {
    return names.contains { $0.hasPrefix(prefix) && $0.count > prefix.count }
  }
  return names.contains { $0 == prefix }
}

struct DecoderProfile3380: Equatable, Sendable {
  let architecture: String
  let width: String
  let heads: String
  let kv: String
  let depth: String
  let vocabulary: String
  let prefixes: [String]
  let required: [String]
  let rope: String
}

private func decoder3380(_ architecture: String, geometry: String = "hidden_size num_attention_heads num_key_value_heads num_hidden_layers vocab_size",
                         prefixes: String = "model.embed_tokens. model.layers.0.",
                         required: String = "", rope: String = "rope_theta") -> DecoderProfile3380 {
  let parts = geometry.split(separator: " ").map(String.init)
  return .init(architecture: architecture, width: parts[0], heads: parts[1], kv: parts[2],
               depth: parts[3], vocabulary: parts[4],
               prefixes: prefixes.split(separator: " ").map(String.init),
               required: required.split(separator: " ").map(String.init).filter { !$0.isEmpty },
               rope: rope)
}

let llmRegistry3380: [String: DecoderProfile3380] = [
  "internlm3": decoder3380("dense", required: "intermediate_size"),
  "minicpm3": decoder3380("dense", required: "kv_lora_rank q_lora_rank qk_rope_head_dim qk_nope_head_dim"),
  "telechat3": decoder3380("dense", required: "intermediate_size max_position_embeddings"),
  "youtu_llm": decoder3380("dense", required: "kv_lora_rank q_lora_rank v_head_dim"),
  "klear": decoder3380("MoE", required: "num_experts_per_tok"),
  "afm7": decoder3380("dense", geometry: "hidden_dim num_heads num_kv_heads num_layers vocab_size",
                      prefixes: "model.embedding. model.layers.0.", required: "num_kv_reuse_layers"),
  "mellum": decoder3380("MoE", required: "num_experts num_experts_per_tok", rope: "rope_parameters"),
  "exaone": decoder3380("dense", geometry: "hidden_size num_attention_heads num_key_value_heads num_layers vocab_size",
                        prefixes: "transformer.wte. transformer.h.0."),
  "olmo": decoder3380("dense", geometry: "d_model n_heads n_heads n_layers vocab_size",
                      prefixes: "model.transformer.wte. model.transformer.blocks.0.", required: "mlp_hidden_size"),
  "nemotron": decoder3380("dense"),
  "nemotron_nas": decoder3380("NAS"),
  "dbrx": decoder3380("MoE", geometry: "d_model n_heads attn_config.kv_n_heads n_layers vocab_size",
                      prefixes: "transformer.wte. transformer.blocks.0.",
                      required: "ffn_config.moe_num_experts ffn_config.moe_top_k", rope: "attn_config.rope_theta"),
  "phi3small": decoder3380("dense", required: "dense_attention_every_n_layers blocksparse_block_size",
                           rope: "rope_embedding_base"),
  "phixtral": decoder3380("MoE", geometry: "model_dim num_heads num_heads num_layers num_vocab",
                          prefixes: "transformer.embd.wte. transformer.h.0.",
                          required: "num_local_experts num_experts_per_tok", rope: "rotary_dim"),
  "talkie": decoder3380("dense", geometry: "hidden_size num_attention_heads num_attention_heads num_hidden_layers vocab_size",
                        prefixes: "model.embed. model.blocks.0.", required: "head_dim"),
  "xing4_0": decoder3380("MoE", required: "num_experts_per_tok"),
  "hrm_text": decoder3380("recurrent", prefixes: "model.embed_tokens. model.L_module.layers.0. model.H_module.layers.0.",
                          required: "H_cycles L_cycles"),
  "raon1_mini": decoder3380("recurrent", geometry: "hidden_size num_attention_heads rda_config.num_heads num_hidden_layers vocab_size",
                            required: "kv_lora_rank q_lora_rank", rope: "mla_use_nope"),
  "k2_horizon": decoder3380("dense/MoE", required: "layernorm_num_groups rope_head_dim"),
]

func admitLLM3380(_ configInput: FamilyJSONValue3380, _ tensorNames: [String]) -> Bool {
  guard let config = familyAsRecord3380(configInput), let modelType = familyString3380(config["model_type"]) else {
    return false
  }
  let family = modelType == "nemotron-nas" ? "nemotron_nas" : modelType
  guard let profile = llmRegistry3380[family] else { return false }
  let width = familyField3380(config, profile.width)
  let heads = familyField3380(config, profile.heads)
  let kv = family == "nemotron_nas" ? heads : familyField3380(config, profile.kv)
  guard familyPositive3380(width), familyPositive3380(heads), familyPositive3380(kv),
        Int(familyNumber3380(width)!) % Int(familyNumber3380(heads)!) == 0,
        Int(familyNumber3380(heads)!) % Int(familyNumber3380(kv)!) == 0 else { return false }
  if family == "nemotron_nas" {
    guard let blocks = config["block_configs"], case .array(let items) = blocks,
          familyPositive3380(config["num_hidden_layers"]),
          let numLayers = familyNumber3380(config["num_hidden_layers"]),
          items.count == Int(numLayers) else { return false }
    for block in items {
      guard let blockRecord = familyAsRecord3380(block),
            let attention = familyAsRecord3380(blockRecord["attention"]),
            familyAsRecord3380(blockRecord["ffn"]) != nil,
            let noOp = attention["no_op"], case .bool(let noOpFlag) = noOp else { return false }
      if !noOpFlag {
        guard familyPositive3380(attention["n_heads_in_group"]),
              Int(familyNumber3380(heads)!) % Int(familyNumber3380(attention["n_heads_in_group"])!) == 0 else {
          return false
        }
      }
    }
  }
  if family == "k2_horizon" {
    let experts = familyNumber3380(config["num_experts"])
    let perTok = familyNumber3380(config["num_experts_per_tok"])
    let dense = experts == 0 && perTok == 0
    let moe = familyPositive3380(config["num_experts"]) && familyPositive3380(config["num_experts_per_tok"])
      && perTok! <= experts!
    guard dense || moe else { return false }
  }
  let rope = familyField3380(config, profile.rope)
  if profile.rope == "mla_use_nope" {
    guard rope == .bool(true), config["rope_parameters"] == .null else { return false }
  } else if profile.rope == "rope_parameters" {
    guard let ropeRecord = familyAsRecord3380(rope), !ropeRecord.isEmpty,
          ropeRecord.values.allSatisfy({ familyAsRecord3380($0)?["rope_theta"].map(familyPositive3380) == true }) else {
      return false
    }
  } else {
    guard let ropeNumber = familyNumber3380(rope), ropeNumber.isFinite, ropeNumber > 0 else { return false }
    if profile.rope == "rotary_dim" {
      guard familyPositive3380(rope), ropeNumber == ropeNumber.rounded(),
            ropeNumber.truncatingRemainder(dividingBy: 2) == 0,
            ropeNumber <= familyNumber3380(width)! / familyNumber3380(heads)! else { return false }
    }
  }
  return [profile.depth, profile.vocabulary].allSatisfy { familyPositive3380(familyField3380(config, $0)) }
    && profile.required.allSatisfy { familyPositive3380(familyField3380(config, $0)) }
    && profile.prefixes.allSatisfy { familyHasWeights3380(tensorNames, $0) }
}

struct VLMProfile3380: Equatable, Sendable {
  let encoder: String
  let projector: String
  let maxTiles: Int
  let maxSide: Int
}

private func vision3380(_ encoder: String, _ projector: String, _ maxTiles: Int = 16, _ maxSide: Int = 4096) -> VLMProfile3380 {
  .init(encoder: encoder, projector: projector, maxTiles: maxTiles, maxSide: maxSide)
}

let vlmTypeRegistry3380: [String: VLMProfile3380] = [
  "kimi_vl": vision3380("moonvit", "multi_modal_projector."),
  "minicpmv4_6": vision3380("minicpmv4_6_vision", "merger."),
  "minicpmv4_7": vision3380("minicpmv4_7_vision", "merger."),
  "phi4mm": vision3380("siglip2_vision_model", "mm_projector."),
  "phi4_siglip": vision3380("siglip2_vision_model", "mm_projector."),
  "phi3_v": vision3380("clip_vision_model", "model.vision_embed_tokens.img_projection."),
  "molmo": vision3380("molmo", "vision_tower.image_projector."),
  "molmo2": vision3380("molmo2", "vision_tower.image_projector."),
  "molmo_point": vision3380("molmo2", "connector.image_projector."),
  "moondream2": vision3380("moondream2_vision", "vision.proj_mlp."),
  "moondream3": vision3380("moondream3_vision", "vision.proj_mlp."),
  "aya_vision": vision3380("siglip_vision_model", "multi_modal_projector."),
  "granite_vision": vision3380("siglip_vision_model", "multi_modal_projector."),
  "granite4_vision": vision3380("siglip_vision_model", "layerwise_projectors."),
  "ernie4_5_moe_vl": vision3380("DFNRope_vision_transformer", "resampler_model."),
  "hunyuan_vl": vision3380("hunyuan_vl", "vision_tower.perceive."),
  "llava": vision3380("clip_vision_model", "multi_modal_projector.", 1),
  "llava_next": vision3380("clip_vision_model", "multi_modal_projector."),
  "llava_onevision": vision3380("siglip_vision_model", "multi_modal_projector."),
  "llava_onevision2": vision3380("siglip2_vision_model", "multi_modal_projector."),
  "idefics2": vision3380("siglip_vision_model", "connector."),
  "jina_vlm": vision3380("jina_vlm", "vl_connector."),
  "plamo2vl": vision3380("siglip_vision_model", "projector."),
  "youtu_vl": vision3380("siglip2_vision_model", "vision_tower.merger."),
  "zaya1_vl": vision3380("zaya1_vl", "vision_tower.merger."),
  "florence2": vision3380("davit", "image_projection", 1),
  "minimax_m3_vl": vision3380("minimax_m3_vl", "multi_modal_projector."),
]

struct VLMImage3380: Equatable, Sendable {
  let width: Int
  let height: Int
  let tiles: Int
  let placeholderId: Int
}

func admitVLM3380(_ family: String, _ configInput: FamilyJSONValue3380, _ tensorNames: [String],
                  _ image: VLMImage3380) -> Bool {
  guard let config = familyAsRecord3380(configInput), let p = vlmTypeRegistry3380[family],
        familyString3380(config["model_type"]) == family else { return false }
  guard familyString3380(familyField3380(config, "vision_config.model_type")) == p.encoder,
        familyHasWeights3380(tensorNames, p.projector),
        image.placeholderId >= 0 || (family == "phi4mm" && image.placeholderId == -200) else { return false }
  let ids = [config["image_token_id"], config["image_token_index"], config["image_patch_id"]]
  guard ids.contains(where: { familyNumber3380($0) == Double(image.placeholderId) }),
        [config["image_token_id"], config["image_token_index"]].allSatisfy({
          $0 == nil || $0 == .null || familyNumber3380($0) == Double(image.placeholderId)
        }),
        image.width > 0, image.width <= p.maxSide, image.height > 0, image.height <= p.maxSide,
        image.tiles > 0, image.tiles <= p.maxTiles else { return false }
  return true
}

struct BackboneProfile3380: Equatable, Sendable {
  let task: String
  let input: String
  let output: String
  let stride: Int
}

private func backbone3380(_ task: String, _ input: String, _ output: String, _ stride: Int = 1) -> BackboneProfile3380 {
  .init(task: task, input: input, output: output, stride: stride)
}

let cvRegistry3380: [String: BackboneProfile3380] = [
  "sam3": backbone3380("segmentation", "image", "masks"),
  "sam3_1": backbone3380("segmentation", "image", "masks"),
  "sam3d_body": backbone3380("3D", "image", "body-mesh"),
  "sam3d_objects": backbone3380("3D", "image", "object-mesh"),
  "dinov2": backbone3380("features", "image", "patch-embeddings", 14),
  "yolo11": backbone3380("detection", "image", "boxes-scores-labels", 32),
  "rfdetr": backbone3380("detection", "image", "boxes-scores-labels"),
  "rt_detr_v2": backbone3380("detection", "image", "boxes-scores-labels", 32),
  "moge3": backbone3380("depth", "image", "points-depth-mask"),
  "video_depth_anything": backbone3380("depth", "video", "frame-depth", 14),
  "sapiens2": backbone3380("pose", "image", "keypoints"),
  "gliner2_5": backbone3380("zero-shot NER", "text", "labeled-spans"),
  "locateanything": backbone3380("detection", "image", "grounded-boxes"),
]

func admitBackbone3380(_ family: String, _ manifestInput: FamilyJSONValue3380) -> Bool {
  guard let manifest = familyAsRecord3380(manifestInput), let p = cvRegistry3380[family] else { return false }
  guard familyString3380(manifest["task"]) == p.task, familyString3380(manifest["input"]) == p.input,
        familyString3380(manifest["output"]) == p.output else { return false }
  if p.input == "text" {
    return familyPositive3380(manifest["tokens"]) && familyNumber3380(manifest["tokens"])! <= 8192
      && manifest["width"] == nil && manifest["height"] == nil
  }
  guard familyPositive3380(manifest["width"]), familyPositive3380(manifest["height"]),
        familyNumber3380(manifest["width"])! <= 8192, familyNumber3380(manifest["height"])! <= 8192,
        Int(familyNumber3380(manifest["width"])!) % p.stride == 0,
        Int(familyNumber3380(manifest["height"])!) % p.stride == 0 else { return false }
  if p.input == "video" {
    return familyPositive3380(manifest["frames"]) && familyNumber3380(manifest["frames"])! <= 1024
  }
  return manifest["frames"] == nil
}
