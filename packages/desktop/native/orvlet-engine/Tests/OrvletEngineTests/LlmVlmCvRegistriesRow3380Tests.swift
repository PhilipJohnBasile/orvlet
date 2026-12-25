// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for the LLM, VLM,
// and CV family registries, mirroring the shared TypeScript reference in
// `packages/shared/test/council-r4-seat2-wave-a4b.test.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct LlmVlmCvRegistriesRow3380Tests {
  private func num(_ value: Double) -> FamilyJSONValue3380 { .number(value) }
  private func str(_ value: String) -> FamilyJSONValue3380 { .string(value) }
  private func obj(_ pairs: [(String, FamilyJSONValue3380)]) -> FamilyJSONValue3380 {
    .object(Dictionary(uniqueKeysWithValues: pairs))
  }

  @Test func registryKeySetsMatchTS() {
    #expect(llmRegistry3380.keys.sorted() == [
      "afm7", "dbrx", "exaone", "hrm_text", "internlm3", "k2_horizon", "klear",
      "mellum", "minicpm3", "nemotron", "nemotron_nas", "olmo", "phi3small",
      "phixtral", "raon1_mini", "talkie", "telechat3", "xing4_0", "youtu_llm",
    ])
    #expect(vlmTypeRegistry3380.keys.sorted() == [
      "aya_vision", "ernie4_5_moe_vl", "florence2", "granite4_vision", "granite_vision",
      "hunyuan_vl", "idefics2", "jina_vlm", "kimi_vl", "llava", "llava_next",
      "llava_onevision", "llava_onevision2", "minicpmv4_6", "minicpmv4_7",
      "minimax_m3_vl", "molmo", "molmo2", "molmo_point", "moondream2", "moondream3",
      "phi3_v", "phi4_siglip", "phi4mm", "plamo2vl", "youtu_vl", "zaya1_vl",
    ])
    #expect(cvRegistry3380.keys.sorted() == [
      "dinov2", "gliner2_5", "locateanything", "moge3", "rfdetr", "rt_detr_v2",
      "sam3", "sam3_1", "sam3d_body", "sam3d_objects", "sapiens2", "video_depth_anything",
      "yolo11",
    ])
  }

  @Test func dbrxReadsNestedMetadataAndRejectsInconsistentGeometry() {
    let config = obj([
      ("model_type", str("dbrx")), ("n_heads", num(8)), ("d_model", num(128)),
      ("n_layers", num(2)), ("vocab_size", num(256)),
      ("attn_config", obj([("kv_n_heads", num(4)), ("rope_theta", num(10000))])),
      ("ffn_config", obj([("moe_top_k", num(2)), ("moe_num_experts", num(4))])),
    ])
    let weights = ["transformer.wte.weight", "transformer.blocks.0.attn.weight"]
    #expect(admitLLM3380(config, weights))
    for change in [
      ("d_model", num(129)), ("n_heads", num(3)),
      ("ffn_config", obj([])), ("attn_config", obj([])), ("model_type", str("constructor")),
    ] {
      var record: [String: FamilyJSONValue3380] = [:]
      if case .object(let existing) = config { record = existing }
      record[change.0] = change.1
      #expect(!admitLLM3380(.object(record), weights), "change \(change.0)")
    }
    #expect(!admitLLM3380(config, Array(weights.dropFirst())))
    #expect(!admitLLM3380(config, ["transformer.wte.", "transformer.blocks.00.weight"]))
  }

  @Test func everyVisionContractBindsEncoderProjectionTokenAndLimits() {
    for (family, p) in vlmTypeRegistry3380 {
      let config = obj([
        ("model_type", str(family)),
        ("vision_config", obj([("model_type", str(p.encoder))])),
        ("image_token_id", num(51)),
      ])
      let weights = [p.projector.hasSuffix(".") ? p.projector + "weight" : p.projector]
      let image = VLMImage3380(width: 224, height: 224, tiles: 1, placeholderId: 51)
      #expect(admitVLM3380(family, config, weights, image))
      #expect(!admitVLM3380(family, config, weights,
                            VLMImage3380(width: 224, height: 224, tiles: 1, placeholderId: 52)))
      #expect(!admitVLM3380(family, config, weights,
                            VLMImage3380(width: 0, height: 224, tiles: 1, placeholderId: 51)))
      #expect(!admitVLM3380(family, config, weights,
                            VLMImage3380(width: 224, height: p.maxSide + 1, tiles: 1, placeholderId: 51)))
      #expect(!admitVLM3380(family, config, weights,
                            VLMImage3380(width: 224, height: 224, tiles: p.maxTiles + 1, placeholderId: 51)))
      #expect(!admitVLM3380(family, config, [], image))
      let badVision = obj([
        ("model_type", str(family)), ("vision_config", obj([])), ("image_token_id", num(51)),
      ])
      #expect(!admitVLM3380(family, badVision, weights, image))
    }
  }

  @Test func backbonesDistinguishTokenImageAndFrameGeometries() {
    for (family, p) in cvRegistry3380 {
      var pairs: [(String, FamilyJSONValue3380)] = [
        ("task", str(p.task)), ("input", str(p.input)), ("output", str(p.output)),
      ]
      if p.input == "text" {
        pairs.append(("tokens", num(32)))
      } else {
        pairs.append(("width", num(448)))
        pairs.append(("height", num(448)))
        if p.input == "video" { pairs.append(("frames", num(2))) }
      }
      let manifest = obj(pairs)
      #expect(admitBackbone3380(family, manifest))
      var badPairs = pairs
      badPairs[2] = ("output", str("text"))
      #expect(!admitBackbone3380(family, obj(badPairs)))
      var nanRecord: [String: FamilyJSONValue3380] = Dictionary(uniqueKeysWithValues: pairs)
      nanRecord["tokens"] = num(.nan)
      nanRecord["width"] = num(0)
      #expect(!admitBackbone3380(family, .object(nanRecord)))
    }
  }

  @Test func allDecoderProfilesRequireCompleteMetadataAndEveryNamespace() {
    for (family, p) in llmRegistry3380 {
      var config: [String: FamilyJSONValue3380] = ["model_type": str(family)]
      func set(_ path: String, _ value: FamilyJSONValue3380) {
        let parts = path.split(separator: ".").map(String.init)
        guard let parent = parts.first else { preconditionFailure("Empty config field") }
        if parts.count > 1 {
          var nested: [String: FamilyJSONValue3380] = [:]
          if case .object(let existing)? = config[parent] { nested = existing }
          nested[parts[1]] = value
          config[parent] = .object(nested)
        } else {
          config[parent] = value
        }
      }
      for key in p.required { set(key, num(2)) }
      set(p.width, num(128))
      set(p.heads, num(8))
      set(p.kv, num(8))
      set(p.depth, num(1))
      set(p.vocabulary, num(256))
      set(p.rope, num(p.rope == "rotary_dim" ? 8 : 10000))
      if family == "raon1_mini" {
        config["mla_use_nope"] = .bool(true)
        config["rope_parameters"] = .null
      }
      if family == "mellum" {
        config["rope_parameters"] = obj([("full_attention", obj([("rope_theta", num(10000))]))])
      }
      if family == "k2_horizon" {
        config["num_experts"] = num(0)
        config["num_experts_per_tok"] = num(0)
      }
      if family == "nemotron_nas" {
        config["block_configs"] = .array([obj([
          ("attention", obj([("no_op", .bool(false)), ("n_heads_in_group", num(4))])),
          ("ffn", obj([("no_op", .bool(false))])),
        ])])
      }
      let weights = p.prefixes.map { $0 + "weight" }
      #expect(admitLLM3380(.object(config), weights))
      for key in Array(config.keys) {
        if key == "num_key_value_heads" && family == "nemotron_nas" { continue }
        var incomplete = config
        incomplete.removeValue(forKey: key)
        #expect(!admitLLM3380(.object(incomplete), weights))
      }
      for remove in weights {
        #expect(!admitLLM3380(.object(config), weights.filter { $0 != remove }))
      }
    }
  }
}
