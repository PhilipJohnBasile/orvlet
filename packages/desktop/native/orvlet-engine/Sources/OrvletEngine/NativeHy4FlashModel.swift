// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// Native Tencent Hy4-Flash adapter (`specs/orvlet-engine-hy4-flash.md`):
// - Exact Apple Silicon MLX implementation of `hy_v4_flash.py` (`nace-ai/Hy4-flash-MLX-3.1bit` / `tencent/Hy4-flash`)
// - Admits `hy_v4_flash`, `hy4_flash`, `hy4`, `hy_v4`, `hy_v4_vl`, `hunyuan_v4_flash`, `hunyuan_v4`
// - HyperConnections (`hc_attn_layer.hc_pre`, `hc_mlp_layer.hc_pre`, `model.hc_head`)
// - Gated MLA (`q_a_proj`, `q_b_proj`, `kv_a_proj_with_mqa`, `kv_b_proj`, `linear_gate`, `learnable_sink_param`, `post_proj_norm`)
//   + `CompressedIndexer` (`query_projection`, `head_weight_projection`, `token_key_projection`, `key_value_projection`, `key_gate_projection`, `intra_group_ape`)
// - LatentMoE (`gate` Router with sigmoid + `e_score_correction_bias`, `routed_expert_down_proj`, `switch_mlp` with `ClampedSwiGLU`,
//   `routed_expert_up_proj`, `shared_experts`, `combine_output_norm`), supporting affine and 2-bit `q2_0` (`PackedExperts`) weights
// - Production `EngramLayer` wired at layers `[1, 11, 21, 31]` (config layer IDs `[2, 12, 22, 32]`) backed by SSD-offloaded
//   `engram-iq4nl.gguf` + `engram-complete.json` (`NativeHy4FlashGGUFEngramReader`) with bounded `pread`, LRU hot cache, and telemetry
// - DFly2 speculative drafter & lossless temp-0 speculative verification

// MARK: - Architecture Contract

struct NativeHy4FlashContract: Equatable, Sendable {
  static let supportedModelTypes: Set<String> = [
    "hy_v4_flash", "hy4_flash", "hy4", "hy_v4", "hy_v4_vl", "hunyuan_v4_flash", "hunyuan_v4",
  ]
  static let maximumContextTokens = 1_048_576
  static let defaultTotalParameters: UInt64 = 224_000_000_000
  static let defaultEngramParameters: UInt64 = 64_000_000_000
  static let defaultActiveParameters: UInt64 = 12_000_000_000

  static func isHy4FlashModelType(_ modelType: String) -> Bool {
    supportedModelTypes.contains(modelType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
  }

  static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }

  struct LayerQuantSpec: Equatable, Sendable {
    let groupSize: Int
    let bits: Int
    let mode: String
  }

  enum LayerQuantOption: Equatable, Sendable {
    case skip
    case quantize(LayerQuantSpec)
  }

  struct MixedQuantization: Equatable, Sendable {
    let defaultSpec: LayerQuantSpec
    let perLayer: [String: LayerQuantOption]
    let q2LayerIndices: [Int]

    func option(for path: String) -> LayerQuantOption? {
      perLayer[path]
    }

    func effectiveSpec(for path: String) -> LayerQuantSpec? {
      if let opt = perLayer[path] {
        switch opt {
        case .skip: return nil
        case .quantize(let spec): return spec
        }
      }
      return defaultSpec
    }
  }

  struct LatentMoE: Equatable, Sendable {
    let latentDim: Int
    let numExperts: Int
    let expertsPerToken: Int
    let moeIntermediateSize: Int
    let numSharedExperts: Int
    let firstKDenseReplace: Int
    let nGroup: Int
    let topkGroup: Int
    let normTopkProb: Bool
    let routedScalingFactor: Float
    let swigluLimit: Float
    let mlpLayerTypes: [String]
  }

  struct EngramShardDescriptor: Codable, Equatable, Sendable {
    let layerID: Int
    let head: Int
    let relativePath: String
    let rows: Int
    let dimension: Int
    let expectedBytes: UInt64
  }

  struct GGUFTableBinding: Codable, Equatable, Sendable {
    let configLayerID: Int
    let layerIndex: Int
    let file: String
    let tensor: String
  }

  struct Engram: Equatable, Sendable {
    /// 0-based decoder layer indices (e.g. `[1, 11, 21, 31]` on `hy_v4_flash`).
    let layerIDs: [Int]
    /// 1-based config layer IDs as written in `engram_layer_ids` / `engram_layer_head_vocab_sizes` (e.g. `[2, 12, 22, 32]`).
    let configLayerIDs: [Int]
    /// Total rows per Engram layer (sum of `headVocabSizes` across all heads in that layer, or per-head rows in legacy configs).
    let numEmbeddings: [Int]
    let maxNgramSize: Int
    let nHeadPerNgram: Int
    let nEmbedPerNgram: Int
    let heads: Int
    let headDim: Int
    let vocabSize: Int
    let compressedVocabSize: Int
    let padTokenID: Int
    let fp8Embedding: Bool
    let seed: Int
    let lookupTableSize: Int
    let elementBytes: Int
    let headVocabSizesByLayer: [Int: [Int]]
    let headOffsetsByLayer: [Int: [Int]]
    let hashMultipliersByLayer: [Int: [Int64]]
    let ggufTablesByLayer: [Int: GGUFTableBinding]
    let shards: [EngramShardDescriptor]
    let usesNativeHyV4FlashSchema: Bool

    var engramSize: Int { (maxNgramSize - 1) * nEmbedPerNgram }

    var totalTableBytes: UInt64 {
      var total: UInt64 = 0
      for rows in numEmbeddings {
        let perRow = UInt64(headDim) &* UInt64(elementBytes)
        if usesNativeHyV4FlashSchema {
          total = total &+ (UInt64(rows) &* perRow)
        } else {
          total = total &+ (UInt64(rows) &* perRow &* UInt64(heads))
        }
      }
      return total
    }
  }

  struct DFly: Equatable, Sendable {
    let numDraftLayers: Int
    let blockSize: Int
    let hiddenSize: Int
    let intermediateSize: Int
    let maskTokenID: Int
    let targetLayerIDs: [Int]
  }

  let modelType: String
  let numHiddenLayers: Int
  let hiddenSize: Int
  let intermediateSize: Int
  let numAttentionHeads: Int
  let numKeyValueHeads: Int
  let swaNumAttentionHeads: Int
  let headDim: Int
  let qkNopeHeadDim: Int
  let qkRopeHeadDim: Int
  let vHeadDim: Int
  let swaQkNopeHeadDim: Int
  let swaQkRopeHeadDim: Int
  let swaVHeadDim: Int
  let qLoraRank: Int
  let kvLoraRank: Int
  let slidingWindow: Int
  let layerTypes: [String]
  let slidingRopeTheta: Float
  let indexedRopeTheta: Float
  let compressedIndexerCompressRatio: Int
  let compressedIndexerNumAttentionHeads: Int
  let compressedIndexerHeadDim: Int
  let compressedIndexerGroupTopk: Int
  let enableIHC: Bool
  let hcMult: Int
  let hcMagnitude: Float
  let hcEps: Float
  let imageTokenID: Int
  let videoTokenID: Int
  let vocabSize: Int
  let maxPositionEmbeddings: Int
  let ropeTheta: Float
  let rmsNormEps: Float
  let useQkNorm: Bool
  let attentionBias: Bool
  let tieWordEmbeddings: Bool
  let ropeScaling: [String: StringOrNumber]?
  let totalParameters: UInt64?
  let engramParameters: UInt64?
  let activeParameters: UInt64?
  let latentMoE: LatentMoE
  let engram: Engram?
  let dfly: DFly?
  let quantization: MixedQuantization?

  var candidateTopk: Int {
    compressedIndexerGroupTopk * compressedIndexerCompressRatio
  }

  static func decode(_ data: Data) throws -> Self {
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw invalid("The Hy4-Flash config.json is not a JSON object.")
    }
    guard let rawModelType = root["model_type"] as? String else {
      throw invalid("The Hy4-Flash config.json lacks model_type.")
    }
    let normalizedType = rawModelType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard supportedModelTypes.contains(normalizedType) else {
      throw invalid("This adapter loads Hy4-Flash model types (\(supportedModelTypes.sorted().joined(separator: ", "))) only, not '\(rawModelType)'.")
    }
    let text = root["text_config"] as? [String: Any] ?? root

    func scalarInt(_ keys: [String], in dict: [String: Any] = text) -> Int? {
      for key in keys {
        if let value = dict[key] as? Int { return value }
        if let list = dict[key] as? [Int], let first = list.first { return first }
        if let value = root[key] as? Int { return value }
        if let list = root[key] as? [Int], let first = list.first { return first }
      }
      return nil
    }
    func requireInt(_ keys: [String]) throws -> Int {
      guard let value = scalarInt(keys) else {
        throw invalid("The Hy4-Flash config lacks \(keys[0]).")
      }
      return value
    }
    func optionalFloat(_ keys: [String], default fallback: Float) -> Float {
      for key in keys {
        if let number = text[key] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() {
          return number.floatValue
        }
        if let number = root[key] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() {
          return number.floatValue
        }
      }
      return fallback
    }
    func optionalBool(_ keys: [String], default fallback: Bool) -> Bool {
      for key in keys {
        if let b = text[key] as? Bool { return b }
        if let b = root[key] as? Bool { return b }
      }
      return fallback
    }
    func optionalUInt64(_ keys: [String]) -> UInt64? {
      for key in keys {
        if let number = text[key] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.int64Value >= 0 {
          return number.uint64Value
        }
        if let number = root[key] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.int64Value >= 0 {
          return number.uint64Value
        }
      }
      return nil
    }

    let layers = try requireInt(["num_hidden_layers"])
    let hiddenSize = try requireInt(["hidden_size"])
    let vocabSize = try requireInt(["vocab_size"])
    let attentionHeads = try requireInt(["num_attention_heads"])
    let kvHeads = scalarInt(["num_key_value_heads"]) ?? attentionHeads
    let headDim = scalarInt(["head_dim", "attention_head_dim"])
      ?? (attentionHeads > 0 ? hiddenSize / attentionHeads : 0)
    let intermediateSize = scalarInt(["intermediate_size"])
      ?? scalarInt(["moe_intermediate_size"])
      ?? (hiddenSize * 4)
    let maxPos = scalarInt(["max_position_embeddings"]) ?? maximumContextTokens

    // Gated MLA + SWA geometry (defaults derived from core headDim when omitted in synthetic configs).
    let swaHeads = scalarInt(["swa_num_attention_heads"]) ?? attentionHeads
    let defaultRopeDim = max(2, (headDim / 2) - ((headDim / 2) % 2))
    let defaultNopeDim = max(1, headDim - defaultRopeDim)
    let qkNope = scalarInt(["qk_nope_head_dim"]) ?? defaultNopeDim
    let qkRope = scalarInt(["qk_rope_head_dim"]) ?? defaultRopeDim
    let vDim = scalarInt(["v_head_dim"]) ?? headDim
    let swaQkNope = scalarInt(["swa_qk_nope_head_dim"]) ?? qkNope
    let swaQkRope = scalarInt(["swa_qk_rope_head_dim"]) ?? qkRope
    let swaVDim = scalarInt(["swa_v_head_dim"]) ?? vDim
    let qLoraRank = scalarInt(["q_lora_rank"]) ?? hiddenSize
    let kvLoraRank = scalarInt(["kv_lora_rank"]) ?? headDim
    let slidingWindow = scalarInt(["sliding_window"]) ?? 512

    let rawLayerTypes = (text["layer_types"] as? [String]) ?? (root["layer_types"] as? [String])
    let layerTypes: [String]
    if let rawLayerTypes {
      guard rawLayerTypes.count == layers else {
        throw invalid("layer_types count (\(rawLayerTypes.count)) does not match num_hidden_layers (\(layers)).")
      }
      layerTypes = rawLayerTypes.map { $0 == "sliding_attention" ? "sliding_attention" : "indexed_attention" }
    } else {
      layerTypes = (0..<layers).map { i in (i < 2 || (i - 1) % 4 == 0) ? "indexed_attention" : "sliding_attention" }
    }

    let baseRopeTheta = optionalFloat(["rope_theta"], default: 10_000_000.0)
    var slidingTheta: Float = 10_000.0
    var indexedTheta: Float = normalizedType == "hy_v4_flash" ? 10_000_000.0 : baseRopeTheta
    if let rp = (text["rope_parameters"] as? [String: Any]) ?? (root["rope_parameters"] as? [String: Any]) {
      for (k, v) in rp {
        if let sub = v as? [String: Any], let num = sub["rope_theta"] as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() {
          if k == "sliding_attention" {
            slidingTheta = num.floatValue
          } else {
            indexedTheta = num.floatValue
          }
        }
      }
    }

    let ciRatio = scalarInt(["compressed_indexer_compress_ratio"]) ?? 4
    let ciHeads = scalarInt(["compressed_indexer_num_attention_heads", "index_n_heads"]) ?? max(1, attentionHeads / 2)
    let ciHeadDim = scalarInt(["compressed_indexer_head_dim", "index_head_dim"]) ?? max(qkRope, headDim)
    let ciGroupTopk = scalarInt(["compressed_indexer_group_topk"]) ?? 512

    let enableIHC = optionalBool(["enable_ihc"], default: true)
    let hcMult = scalarInt(["hc_mult"]) ?? (enableIHC ? 4 : 1)
    let hcMagnitude = optionalFloat(["hc_magnitude"], default: 2.0)
    let hcEps = optionalFloat(["hc_eps"], default: 1e-6)
    let imageTokenID = scalarInt(["image_token_id"]) ?? 120120
    let videoTokenID = scalarInt(["video_token_id"]) ?? 120124

    // LatentMoE geometry: `routed_expert_hidden_size` in real `hy_v4_flash` config, or `latent_moe_dim` / `moe_latent_dim`.
    let latentDim: Int
    if normalizedType == "hy_v4" || normalizedType == "hy_v4_vl" {
      latentDim = scalarInt(["routed_expert_hidden_size", "latent_moe_dim", "moe_latent_dim"]) ?? hiddenSize
    } else {
      latentDim = try requireInt(["routed_expert_hidden_size", "latent_moe_dim", "moe_latent_dim"])
    }
    let numExperts = try requireInt(["n_routed_experts", "num_experts"])
    let expertsPerToken = try requireInt(["num_experts_per_tok", "moe_topk"])
    let moeIntermediateSize = try requireInt(["moe_intermediate_size"])
    let numSharedExperts = scalarInt(["n_shared_experts", "num_shared_experts", "num_shared_expert"]) ?? 1
    let rawMlpTypes = (text["mlp_layer_types"] as? [String]) ?? (root["mlp_layer_types"] as? [String])
    let firstKDense: Int
    let mlpLayerTypes: [String]
    if let rawMlpTypes {
      guard rawMlpTypes.count == layers else {
        throw invalid("mlp_layer_types count (\(rawMlpTypes.count)) does not match num_hidden_layers (\(layers)).")
      }
      mlpLayerTypes = rawMlpTypes
      firstKDense = rawMlpTypes.prefix(while: { $0 == "dense" }).count
    } else {
      firstKDense = scalarInt(["first_k_dense_replace", "moe_layer_num_skipped"]) ?? 1
      let clamped = min(max(0, firstKDense), layers)
      mlpLayerTypes = Array(repeating: "dense", count: clamped) + Array(repeating: "sparse", count: max(0, layers - clamped))
    }
    let nGroup = scalarInt(["n_group"]) ?? 1
    let topkGroup = scalarInt(["topk_group"]) ?? 1
    let normTopkProb = optionalBool(["norm_topk_prob"], default: true)
    let routedScalingFactor = optionalFloat(["routed_scaling_factor"], default: 1.0)
    let swigluLimit = optionalFloat(["swiglu_limit"], default: 10.0)
    let latentMoE = LatentMoE(
      latentDim: latentDim,
      numExperts: numExperts,
      expertsPerToken: expertsPerToken,
      moeIntermediateSize: moeIntermediateSize,
      numSharedExperts: numSharedExperts,
      firstKDenseReplace: firstKDense,
      nGroup: nGroup,
      topkGroup: topkGroup,
      normTopkProb: normTopkProb,
      routedScalingFactor: routedScalingFactor,
      swigluLimit: swigluLimit,
      mlpLayerTypes: mlpLayerTypes
    )

    // Engram configuration: supports both the production `hy_v4_flash` schema (`engram_layer_head_vocab_sizes`,
    // 1-based `engram_layer_ids: [2, 12, 22, 32]`, `engram_gguf_tables`) and standalone/synthetic configs.
    var engram: Engram?
    if text["engram_layer_ids"] != nil || root["engram_layer_ids"] != nil {
      guard let rawLayerIDs = (text["engram_layer_ids"] as? [Int]) ?? (root["engram_layer_ids"] as? [Int]) else {
        throw invalid("engram_layer_ids must be an array of layer indices.")
      }
      let rawHeadVocabDict = (text["engram_layer_head_vocab_sizes"] as? [String: Any])
        ?? (root["engram_layer_head_vocab_sizes"] as? [String: Any])
      let usesNativeSchema = rawHeadVocabDict != nil
        || text["engram_n_head_per_ngram"] != nil
        || root["engram_n_head_per_ngram"] != nil

      let maxNgram = try requireInt(["engram_max_ngram_size"])
      let fp8Embedding = optionalBool(["engram_fp8_embedding"], default: usesNativeSchema)
      let seed = scalarInt(["engram_seed"]) ?? 0
      let lookupTableSize = scalarInt(["engram_lookup_table_size"]) ?? vocabSize

      if usesNativeSchema {
        let nHeadPerNgram = scalarInt(["engram_n_head_per_ngram"]) ?? 8
        let nEmbedPerNgram = scalarInt(["engram_n_embed_per_ngram"]) ?? 768
        guard nHeadPerNgram > 0, nEmbedPerNgram > 0, nEmbedPerNgram.isMultiple(of: nHeadPerNgram),
          (2...8).contains(maxNgram)
        else {
          throw invalid("Invalid Hy4-Flash engram_n_head_per_ngram or engram_n_embed_per_ngram geometry.")
        }
        let headDimVal = nEmbedPerNgram / nHeadPerNgram
        let totalHeads = (maxNgram - 1) * nHeadPerNgram
        let padID = try requireInt(["engram_pad_id", "engram_pad_token_id"])

        // Determine whether rawLayerIDs are 1-based config layer IDs (as in `hy_v4_flash.py`: `idx + 1 in engram_layer_ids`)
        // or 0-based decoder layer indices.
        let oneBasedMatches = rawHeadVocabDict.map { dict in
          rawLayerIDs.allSatisfy { dict[String($0)] != nil && (1...layers).contains($0) }
        } ?? rawLayerIDs.allSatisfy { (1...layers).contains($0) }
        let configLayerIDs = oneBasedMatches ? rawLayerIDs : rawLayerIDs.map { $0 + 1 }
        let decoderLayerIDs = oneBasedMatches ? rawLayerIDs.map { $0 - 1 } : rawLayerIDs

        var headVocabByLayer: [Int: [Int]] = [:]
        var headOffsetsByLayer: [Int: [Int]] = [:]
        var numEmbeddings: [Int] = []

        let rawOffsetsDict = (text["engram_head_offsets"] as? [String: Any])
          ?? (root["engram_head_offsets"] as? [String: Any])

        for (i, layerIdx) in decoderLayerIDs.enumerated() {
          let cid = configLayerIDs[i]
          let key = String(cid)
          var flatSizes: [Int] = []
          if let nested = rawHeadVocabDict?[key] as? [[Int]] {
            flatSizes = nested.flatMap { $0 }
          } else if let flat = rawHeadVocabDict?[key] as? [Int] {
            flatSizes = flat
          } else if let fallbackRows = scalarInt(["engram_num_embeddings"]) {
            flatSizes = Array(repeating: max(1, fallbackRows / max(1, totalHeads)), count: totalHeads)
          } else {
            throw invalid("engram_layer_head_vocab_sizes lacks entry for config layer '\(key)'.")
          }
          guard flatSizes.count == totalHeads, flatSizes.allSatisfy({ $0 > 0 }) else {
            throw invalid("engram_layer_head_vocab_sizes['\(key)'] must specify \(totalHeads) positive head sizes.")
          }
          var offsets: [Int] = []
          offsets.reserveCapacity(totalHeads)
          var running = 0
          for s in flatSizes {
            offsets.append(running)
            running += s
          }
          if let declaredOffsets = rawOffsetsDict?[key] as? [Int], declaredOffsets != offsets {
            throw invalid("engram_head_offsets['\(key)'] disagrees with cumulative engram_layer_head_vocab_sizes.")
          }
          headVocabByLayer[layerIdx] = flatSizes
          headOffsetsByLayer[layerIdx] = offsets
          numEmbeddings.append(running)
        }

        var multipliersByLayer: [Int: [Int64]] = [:]
        if let rawMults = (text["engram_hash_multipliers"] as? [String: Any])
          ?? (root["engram_hash_multipliers"] as? [String: Any])
        {
          for (i, layerIdx) in decoderLayerIDs.enumerated() {
            let key = String(configLayerIDs[i])
            if let nums = rawMults[key] as? [NSNumber] {
              let vals = nums.map(\.int64Value)
              guard vals.count == maxNgram, vals.allSatisfy({ $0 > 0 && ($0 & 1) == 1 }) else {
                throw invalid("engram_hash_multipliers['\(key)'] must contain \(maxNgram) positive odd 64-bit integers.")
              }
              multipliersByLayer[layerIdx] = vals
            }
          }
        }

        var ggufTablesByLayer: [Int: GGUFTableBinding] = [:]
        if let rawGGUF = (text["engram_gguf_tables"] as? [String: Any])
          ?? (root["engram_gguf_tables"] as? [String: Any])
        {
          for (i, layerIdx) in decoderLayerIDs.enumerated() {
            let cid = configLayerIDs[i]
            let key = String(cid)
            guard let entry = rawGGUF[key] as? [String: Any],
              let file = entry["file"] as? String, !file.isEmpty, !file.contains(".."), !file.hasPrefix("/"),
              let tensor = entry["tensor"] as? String,
              tensor == "model.layers.\(layerIdx).engram_layer.embedding.weight"
            else {
              throw invalid("engram_gguf_tables['\(key)'] has an invalid file or tensor binding.")
            }
            ggufTablesByLayer[layerIdx] = GGUFTableBinding(
              configLayerID: cid, layerIndex: layerIdx, file: file, tensor: tensor
            )
          }
        }

        engram = Engram(
          layerIDs: decoderLayerIDs,
          configLayerIDs: configLayerIDs,
          numEmbeddings: numEmbeddings,
          maxNgramSize: maxNgram,
          nHeadPerNgram: nHeadPerNgram,
          nEmbedPerNgram: nEmbedPerNgram,
          heads: totalHeads,
          headDim: headDimVal,
          vocabSize: vocabSize,
          compressedVocabSize: scalarInt(["engram_compressed_vocab_size"]) ?? max(1, min(lookupTableSize, vocabSize)),
          padTokenID: padID,
          fp8Embedding: fp8Embedding,
          seed: seed,
          lookupTableSize: lookupTableSize,
          elementBytes: 2,
          headVocabSizesByLayer: headVocabByLayer,
          headOffsetsByLayer: headOffsetsByLayer,
          hashMultipliersByLayer: multipliersByLayer,
          ggufTablesByLayer: ggufTablesByLayer,
          shards: [],
          usesNativeHyV4FlashSchema: true
        )
      } else {
        let numEmbeddings: [Int]
        if let perLayer = (text["engram_num_embeddings"] as? [Int]) ?? (root["engram_num_embeddings"] as? [Int]) {
          numEmbeddings = perLayer.count == 1 ? Array(repeating: perLayer[0], count: rawLayerIDs.count) : perLayer
        } else if let scalar = scalarInt(["engram_num_embeddings"]) {
          numEmbeddings = Array(repeating: scalar, count: rawLayerIDs.count)
        } else {
          throw invalid("The Hy4-Flash Engram config lacks engram_num_embeddings.")
        }
        guard numEmbeddings.count == rawLayerIDs.count else {
          throw invalid("engram_num_embeddings must specify one row count per Engram layer.")
        }
        let dtypeString = ((text["engram_dtype"] as? String) ?? (root["engram_dtype"] as? String) ?? "float32").lowercased()
        let elementBytes: Int
        switch dtypeString {
        case "float32", "fp32", "f32": elementBytes = 4
        case "float16", "fp16", "f16", "bfloat16", "bf16": elementBytes = 2
        default:
          throw invalid("Unsupported Hy4-Flash engram_dtype '\(dtypeString)'; expected float32, float16, or bfloat16.")
        }
        var shards: [EngramShardDescriptor] = []
        if let rawShards = (text["engram_shards"] as? [[String: Any]]) ?? (root["engram_shards"] as? [[String: Any]]) {
          for item in rawShards {
            guard let layerID = item["layer_id"] as? Int,
              let head = item["head"] as? Int,
              let path = item["path"] as? String,
              let rows = item["rows"] as? Int,
              let dim = item["dimension"] as? Int,
              let bytesNumber = item["bytes"] as? NSNumber,
              CFGetTypeID(bytesNumber) != CFBooleanGetTypeID(),
              bytesNumber.int64Value > 0
            else {
              throw invalid("A Hy4-Flash engram_shards entry is missing required fields (layer_id, head, path, rows, dimension, bytes).")
            }
            shards.append(EngramShardDescriptor(
              layerID: layerID, head: head, relativePath: path, rows: rows, dimension: dim,
              expectedBytes: bytesNumber.uint64Value
            ))
          }
        }
        let heads = try requireInt(["engram_n_heads"])
        let headDimVal = try requireInt(["engram_head_dim"])
        let engramVocab = try requireInt(["engram_vocab_size"])
        let compressedVocab = try requireInt(["engram_compressed_vocab_size"])
        let padID = try requireInt(["engram_pad_token_id", "engram_pad_id"])
        let nOrders = max(1, maxNgram - 1)
        let nHeadPerNgram = max(1, heads)
        let totalOrderHeads = nOrders * nHeadPerNgram
        var headVocabByLayer: [Int: [Int]] = [:]
        var headOffsetsByLayer: [Int: [Int]] = [:]
        for (idx, layerID) in rawLayerIDs.enumerated() {
          let r = max(1, numEmbeddings[idx])
          let sizes = Array(repeating: r, count: totalOrderHeads)
          let offsets = (0..<totalOrderHeads).map { $0 * r }
          headVocabByLayer[layerID] = sizes
          headOffsetsByLayer[layerID] = offsets
        }
        engram = Engram(
          layerIDs: rawLayerIDs,
          configLayerIDs: rawLayerIDs.map { $0 + 1 },
          numEmbeddings: numEmbeddings,
          maxNgramSize: maxNgram,
          nHeadPerNgram: nHeadPerNgram,
          nEmbedPerNgram: nHeadPerNgram * headDimVal,
          heads: heads,
          headDim: headDimVal,
          vocabSize: engramVocab,
          compressedVocabSize: compressedVocab,
          padTokenID: padID,
          fp8Embedding: false,
          seed: seed,
          lookupTableSize: vocabSize,
          elementBytes: elementBytes,
          headVocabSizesByLayer: headVocabByLayer,
          headOffsetsByLayer: headOffsetsByLayer,
          hashMultipliersByLayer: [:],
          ggufTablesByLayer: [:],
          shards: shards,
          usesNativeHyV4FlashSchema: false
        )
      }
    }

    // DFly speculative verification metadata (supports both `dfly_target_kv_layers` + `speculative_config` and `dfly_target_layer_ids`).
    var dfly: DFly?
    let specConfig = (root["speculative_config"] as? [String: Any]) ?? (text["speculative_config"] as? [String: Any])
    let targetKVLayers = (root["dfly_target_kv_layers"] as? [Int])
      ?? (text["dfly_target_kv_layers"] as? [Int])
      ?? (text["dfly_target_layer_ids"] as? [Int])
      ?? (root["dfly_target_layer_ids"] as? [Int])
    let hasLegacyDFlyKey = text["dfly_block_size"] != nil || root["dfly_block_size"] != nil
      || text["dfly_num_draft_layers"] != nil || root["dfly_num_draft_layers"] != nil
    if hasLegacyDFlyKey || targetKVLayers != nil {
      guard let targetLayers = targetKVLayers else {
        throw invalid("The Hy4-Flash DFly config lacks dfly_target_layer_ids / dfly_target_kv_layers.")
      }
      let draftLayers = scalarInt(["dfly_num_draft_layers", "dfly_num_hidden_layers"]) ?? targetLayers.count
      let blockSize = scalarInt(["dfly_block_size"])
        ?? (specConfig?["num_speculative_tokens"] as? Int)
        ?? 5
      let dflyHidden = scalarInt(["dfly_hidden_size"]) ?? hiddenSize
      let dflyIntermediate = scalarInt(["dfly_intermediate_size"]) ?? (hiddenSize * 3)
      let maskTokenID = scalarInt(["dfly_mask_token_id"]) ?? 120009
      dfly = DFly(
        numDraftLayers: draftLayers,
        blockSize: blockSize,
        hiddenSize: dflyHidden,
        intermediateSize: dflyIntermediate,
        maskTokenID: maskTokenID,
        targetLayerIDs: targetLayers
      )
    }

    // Mixed per-layer quantization parsing (`config.json` `quantization` dictionary).
    var parsedQuantization: MixedQuantization?
    if let quantDict = (root["quantization"] as? [String: Any]) ?? (text["quantization"] as? [String: Any]),
      let defBits = quantDict["bits"] as? Int,
      let defGroup = quantDict["group_size"] as? Int
    {
      let defMode = ((quantDict["mode"] as? String) ?? "affine").lowercased()
      let defaultSpec = LayerQuantSpec(groupSize: defGroup, bits: defBits, mode: defMode)
      let reservedKeys: Set<String> = ["bits", "group_size", "mode", "quant_method", "linear_class", "quantization_mode"]
      var perLayer: [String: LayerQuantOption] = [:]
      for (key, value) in quantDict where !reservedKeys.contains(key) {
        if let flag = value as? Bool {
          if !flag { perLayer[key] = .skip }
          continue
        }
        guard let sub = value as? [String: Any] else {
          throw invalid("Hy4-Flash quantization entry '\(key)' must be a boolean false or a quantization object.")
        }
        let b = (sub["bits"] as? Int) ?? defBits
        let g = (sub["group_size"] as? Int) ?? defGroup
        let m = ((sub["mode"] as? String) ?? defMode).lowercased()
        guard [2, 3, 4, 5, 6, 8].contains(b), [32, 64, 128].contains(g),
          ["affine", "q2_0", "mxfp4", "mxfp8", "nvfp4"].contains(m)
        else {
          throw invalid("Unsupported Hy4-Flash per-layer quantization spec for '\(key)' (mode=\(m), bits=\(b), group_size=\(g)).")
        }
        if m == "q2_0", (b != 2 || g != 64) {
          throw invalid("Hy4-Flash q2_0 override for '\(key)' requires bits=2 and group_size=64.")
        }
        perLayer[key] = .quantize(LayerQuantSpec(groupSize: g, bits: b, mode: m))
      }

      var q2Layers: [Int] = []
      for layer in 0..<layers {
        let roles = ["gate", "up", "down"].map { "model.layers.\(layer).mlp.switch_mlp.\($0)_proj" }
        let isQ2 = roles.map { key -> Bool in
          if case .quantize(let spec)? = perLayer[key] { return spec.mode == "q2_0" }
          return false
        }
        if isQ2.contains(true) {
          guard isQ2.allSatisfy({ $0 }) else {
            throw invalid("Hy4-Flash Q2_0 override on layer \(layer) requires gate_proj, up_proj, and down_proj to all use mode q2_0.")
          }
          q2Layers.append(layer)
        }
      }
      parsedQuantization = MixedQuantization(
        defaultSpec: defaultSpec,
        perLayer: perLayer,
        q2LayerIndices: q2Layers
      )
    }

    var ropeScaling: [String: StringOrNumber]?
    if let rawScaling = (text["rope_scaling"] as? [String: Any]) ?? (root["rope_scaling"] as? [String: Any]),
      let scalingData = try? JSONSerialization.data(withJSONObject: rawScaling)
    {
      ropeScaling = try? JSONDecoder.json5().decode([String: StringOrNumber].self, from: scalingData)
    }

    let contract = Self(
      modelType: normalizedType,
      numHiddenLayers: layers,
      hiddenSize: hiddenSize,
      intermediateSize: intermediateSize,
      numAttentionHeads: attentionHeads,
      numKeyValueHeads: kvHeads,
      swaNumAttentionHeads: swaHeads,
      headDim: headDim,
      qkNopeHeadDim: qkNope,
      qkRopeHeadDim: qkRope,
      vHeadDim: vDim,
      swaQkNopeHeadDim: swaQkNope,
      swaQkRopeHeadDim: swaQkRope,
      swaVHeadDim: swaVDim,
      qLoraRank: qLoraRank,
      kvLoraRank: kvLoraRank,
      slidingWindow: slidingWindow,
      layerTypes: layerTypes,
      slidingRopeTheta: slidingTheta,
      indexedRopeTheta: indexedTheta,
      compressedIndexerCompressRatio: ciRatio,
      compressedIndexerNumAttentionHeads: ciHeads,
      compressedIndexerHeadDim: ciHeadDim,
      compressedIndexerGroupTopk: ciGroupTopk,
      enableIHC: enableIHC,
      hcMult: hcMult,
      hcMagnitude: hcMagnitude,
      hcEps: hcEps,
      imageTokenID: imageTokenID,
      videoTokenID: videoTokenID,
      vocabSize: vocabSize,
      maxPositionEmbeddings: maxPos,
      ropeTheta: baseRopeTheta,
      rmsNormEps: optionalFloat(["rms_norm_eps"], default: 1e-5),
      useQkNorm: optionalBool(["use_qk_norm", "qk_norm"], default: true),
      attentionBias: optionalBool(["attention_bias"], default: false),
      tieWordEmbeddings: optionalBool(["tie_word_embeddings"], default: false),
      ropeScaling: ropeScaling,
      totalParameters: optionalUInt64(["total_parameters"]),
      engramParameters: optionalUInt64(["engram_parameters"]),
      activeParameters: optionalUInt64(["active_parameters"]),
      latentMoE: latentMoE,
      engram: engram,
      dfly: dfly,
      quantization: parsedQuantization
    )
    try contract.validate()
    return contract
  }

  func validate() throws {
    guard Self.supportedModelTypes.contains(modelType) else {
      throw Self.invalid("Unsupported Hy4-Flash model_type '\(modelType)'.")
    }
    guard (1...1024).contains(numHiddenLayers), hiddenSize > 0, intermediateSize > 0, vocabSize > 0 else {
      throw Self.invalid("The Hy4-Flash core dimensions are out of range.")
    }
    guard numAttentionHeads > 0, (1...numAttentionHeads).contains(numKeyValueHeads),
      numAttentionHeads.isMultiple(of: numKeyValueHeads), headDim > 0,
      swaNumAttentionHeads > 0,
      qkNopeHeadDim > 0, qkRopeHeadDim > 0, qkRopeHeadDim.isMultiple(of: 2), vHeadDim > 0,
      swaQkNopeHeadDim > 0, swaQkRopeHeadDim > 0, swaQkRopeHeadDim.isMultiple(of: 2), swaVHeadDim > 0,
      qLoraRank > 0, kvLoraRank > 0, slidingWindow > 0,
      compressedIndexerCompressRatio >= 1,
      compressedIndexerNumAttentionHeads > 0,
      compressedIndexerHeadDim >= qkRopeHeadDim,
      compressedIndexerGroupTopk >= 1,
      hcMult >= 1, hcMagnitude > 0, hcEps > 0
    else {
      throw Self.invalid("The Hy4-Flash attention, compressed indexer, or HyperConnection geometry is invalid.")
    }
    guard (1...Self.maximumContextTokens).contains(maxPositionEmbeddings) else {
      throw Self.invalid("Hy4-Flash max_position_embeddings must be between 1 and \(Self.maximumContextTokens) (1M context).")
    }
    guard (1...hiddenSize).contains(latentMoE.latentDim),
      latentMoE.numExperts >= 2,
      (1...latentMoE.numExperts).contains(latentMoE.expertsPerToken),
      latentMoE.moeIntermediateSize > 0,
      latentMoE.numSharedExperts >= 0,
      (0...numHiddenLayers).contains(latentMoE.firstKDenseReplace),
      latentMoE.nGroup >= 1,
      (1...latentMoE.nGroup).contains(latentMoE.topkGroup),
      latentMoE.routedScalingFactor.isFinite, latentMoE.routedScalingFactor > 0,
      latentMoE.swigluLimit.isFinite, latentMoE.swigluLimit > 0
    else {
      throw Self.invalid("The Hy4-Flash LatentMoE geometry is invalid.")
    }
    if let engram {
      let validPad: Bool = engram.usesNativeHyV4FlashSchema
        ? (0..<vocabSize).contains(engram.padTokenID)
        : (0..<engram.compressedVocabSize).contains(engram.padTokenID)
      guard !engram.layerIDs.isEmpty,
        engram.layerIDs.allSatisfy({ (0..<numHiddenLayers).contains($0) }),
        Set(engram.layerIDs).count == engram.layerIDs.count,
        engram.numEmbeddings.count == engram.layerIDs.count,
        engram.numEmbeddings.allSatisfy({ $0 > 0 }),
        (2...8).contains(engram.maxNgramSize),
        engram.heads > 0, engram.headDim > 0,
        engram.vocabSize == vocabSize,
        (1...engram.vocabSize).contains(engram.compressedVocabSize),
        validPad
      else {
        throw Self.invalid("The Hy4-Flash Engram declaration is inconsistent with the model.")
      }
      if !engram.shards.isEmpty {
        var seenPairs: Set<String> = []
        let expectedLayerSet = Set(engram.layerIDs)
        let rowsByLayer = Dictionary(uniqueKeysWithValues: zip(engram.layerIDs, engram.numEmbeddings))
        for shard in engram.shards {
          guard expectedLayerSet.contains(shard.layerID),
            (0..<engram.heads).contains(shard.head),
            !shard.relativePath.isEmpty,
            !shard.relativePath.hasPrefix("/"),
            !shard.relativePath.split(separator: "/").contains(".."),
            shard.rows == rowsByLayer[shard.layerID],
            shard.dimension == engram.headDim
          else {
            throw Self.invalid("A Hy4-Flash Engram shard descriptor ('\(shard.relativePath)') does not match the Engram table geometry.")
          }
          let (p1, o1) = UInt64(shard.rows).multipliedReportingOverflow(by: UInt64(shard.dimension))
          let (expectedBytes, o2) = p1.multipliedReportingOverflow(by: UInt64(engram.elementBytes))
          guard !o1, !o2, shard.expectedBytes == expectedBytes else {
            throw Self.invalid("A Hy4-Flash Engram shard descriptor ('\(shard.relativePath)') declares mismatched byte length.")
          }
          let pairKey = "\(shard.layerID):\(shard.head)"
          guard seenPairs.insert(pairKey).inserted else {
            throw Self.invalid("Duplicate Hy4-Flash Engram shard descriptor for layer \(shard.layerID) head \(shard.head).")
          }
        }
      }
    }
    if let dfly {
      guard dfly.numDraftLayers >= 1,
        (2...16).contains(dfly.blockSize),
        dfly.hiddenSize > 0,
        !dfly.targetLayerIDs.isEmpty,
        Set(dfly.targetLayerIDs).count == dfly.targetLayerIDs.count,
        dfly.targetLayerIDs.allSatisfy({ (0..<numHiddenLayers).contains($0) })
      else {
        throw Self.invalid("The Hy4-Flash DFly speculative head declaration is invalid.")
      }
    }
  }
}

// MARK: - Fit & Memory Estimator (isolated from ModelFit.swift)

struct NativeHy4FlashFitEstimate: Equatable, Sendable {
  let contextTokens: Int
  let residentTrunkBytes: UInt64
  let kvCacheBytes: UInt64
  let engramStagingBytes: UInt64
  let ssdMappedEngramBytes: UInt64
  let budgetBytes: UInt64

  var residentRequiredBytes: UInt64 {
    residentTrunkBytes &+ kvCacheBytes &+ engramStagingBytes
  }
  var fitsResident: Bool { residentRequiredBytes <= budgetBytes }
  var headroomBytes: UInt64 { fitsResident ? budgetBytes - residentRequiredBytes : 0 }
}

extension NativeHy4FlashContract {
  /// Estimates unified-memory residency separately from SSD-staged `mmap` / `pread` Engram tables.
  func estimateFit(
    budgetBytes: UInt64,
    contextTokens requestedContext: Int,
    weightBitsPerParam: Double = 4.0,
    kvBytesPerElement: Int = 2,
    engramStagingBytes: UInt64 = 64 * 1024 * 1024
  ) throws -> NativeHy4FlashFitEstimate {
    guard requestedContext > 0, requestedContext <= maxPositionEmbeddings else {
      throw Self.invalid("Requested Hy4-Flash context (\(requestedContext)) exceeds max_position_embeddings (\(maxPositionEmbeddings)).")
    }
    guard weightBitsPerParam > 0, kvBytesPerElement > 0 else {
      throw Self.invalid("Weight precision and KV element size must be positive.")
    }
    let totalParams = totalParameters ?? Self.defaultTotalParameters
    let engramParams = engram != nil ? (engramParameters ?? Self.defaultEngramParameters) : 0
    let trunkParams = totalParams > engramParams ? (totalParams - engramParams) : totalParams
    let residentTrunkBytes = UInt64((Double(trunkParams) * weightBitsPerParam / 8.0).rounded(.up))
    let perTokenKV = UInt64(2) &* UInt64(numHiddenLayers) &* UInt64(numKeyValueHeads)
      &* UInt64(headDim) &* UInt64(kvBytesPerElement)
    let kvCacheBytes = perTokenKV &* UInt64(requestedContext)
    let ssdMappedEngramBytes: UInt64
    if let engram {
      let fromTable = engram.totalTableBytes
      let fromParams = UInt64((Double(engramParams) * Double(engram.elementBytes)).rounded(.up))
      ssdMappedEngramBytes = max(fromTable, fromParams)
    } else {
      ssdMappedEngramBytes = 0
    }
    let staging = engram != nil ? engramStagingBytes : 0
    return NativeHy4FlashFitEstimate(
      contextTokens: requestedContext,
      residentTrunkBytes: residentTrunkBytes,
      kvCacheBytes: kvCacheBytes,
      engramStagingBytes: staging,
      ssdMappedEngramBytes: ssdMappedEngramBytes,
      budgetBytes: budgetBytes
    )
  }
}

// MARK: - Memory-Mapped SSD-Staged Engram Lookup & Prefetch Telemetry

struct NativeHy4FlashEngramTelemetry: Codable, Equatable, Sendable {
  var prefetchedBytes: UInt64 = 0
  var hitCount: Int = 0
  var missCount: Int = 0
  var residentBytes: UInt64 = 0
  var peakResidentBytes: UInt64 = 0
  var mappedTableBytes: UInt64 = 0
  var shardCount: Int = 0
  var rowsFetched: Int = 0
  var bytesRead: UInt64 = 0
  var stalls: Int = 0
  var stallSeconds: Double = 0

  var hits: Int {
    get { hitCount }
    set { hitCount = newValue }
  }
  var misses: Int {
    get { missCount }
    set { missCount = newValue }
  }
  var stallMs: Double {
    get { stallSeconds * 1000.0 }
    set { stallSeconds = newValue / 1000.0 }
  }
}

/// One Hy4-Flash Engram lookup table mapped directly from SSD (`PROT_READ`, `MAP_PRIVATE`).
/// Refuses missing, unreadable, truncated, oversized, or out-of-bounds accesses; never zero-fills.
final class NativeHy4FlashEngramTable: @unchecked Sendable {
  let layerID: Int
  let head: Int
  let rows: Int
  let dimension: Int
  let byteLength: Int
  let url: URL
  private let base: UnsafeMutableRawPointer

  init(url: URL, layerID: Int = 0, head: Int = 0, rows: Int, dimension: Int) throws {
    guard rows > 0, dimension > 0 else {
      throw NativeHy4FlashContract.invalid("Hy4-Flash Engram table dimensions must be positive (layer \(layerID), head \(head)).")
    }
    let (elements, overflow1) = rows.multipliedReportingOverflow(by: dimension)
    let (expected, overflow2) = elements.multipliedReportingOverflow(by: MemoryLayout<Float>.size)
    guard !overflow1, !overflow2, expected > 0 else {
      throw NativeHy4FlashContract.invalid("Hy4-Flash Engram table byte size overflows (layer \(layerID), head \(head)).")
    }
    let fd = open(url.path, O_RDONLY)
    guard fd >= 0 else {
      throw NativeHy4FlashContract.invalid("Missing or unreadable Hy4-Flash Engram table '\(url.lastPathComponent)' for layer \(layerID) head \(head); Orvlet refuses to zero-fill Engram tables.")
    }
    defer { close(fd) }
    var info = stat()
    guard fstat(fd, &info) == 0 else {
      throw NativeHy4FlashContract.invalid("Unable to stat Hy4-Flash Engram table '\(url.lastPathComponent)'.")
    }
    guard info.st_size == off_t(expected) else {
      throw NativeHy4FlashContract.invalid(
        "Hy4-Flash Engram table '\(url.lastPathComponent)' has \(info.st_size) bytes but contract requires exactly \(expected) bytes (\(rows) x \(dimension) float32); truncated or mismatched tables are refused and never zero-filled."
      )
    }
    guard let mapped = mmap(nil, expected, PROT_READ, MAP_PRIVATE, fd, 0), mapped != MAP_FAILED else {
      throw NativeHy4FlashContract.invalid("Hy4-Flash Engram table '\(url.lastPathComponent)' could not be memory-mapped.")
    }
    self.url = url
    self.layerID = layerID
    self.head = head
    self.rows = rows
    self.dimension = dimension
    self.byteLength = expected
    self.base = mapped
  }

  deinit {
    munmap(base, byteLength)
  }

  func validateRow(_ row: Int) throws {
    guard (0..<rows).contains(row) else {
      throw NativeHy4FlashContract.invalid(
        "Hy4-Flash Engram row index \(row) is out of bounds for table layer \(layerID) head \(head) (rows: \(rows)); out-of-bounds rows are refused and never zero-filled."
      )
    }
  }

  func readRow(_ row: Int, into destination: UnsafeMutablePointer<Float>) throws {
    try validateRow(row)
    let offset = row * dimension * MemoryLayout<Float>.size
    let source = base.advanced(by: offset).assumingMemoryBound(to: Float.self)
    destination.update(from: source, count: dimension)
  }

  func adviseWillNeed(_ rowIndices: [Int]) throws {
    for row in rowIndices { try validateRow(row) }
    let page = Int(getpagesize())
    let rowBytes = dimension * MemoryLayout<Float>.size
    for row in rowIndices {
      let offset = row * rowBytes
      let alignedStart = (offset / page) * page
      let length = min(byteLength - alignedStart, (offset - alignedStart) + rowBytes)
      _ = madvise(base.advanced(by: alignedStart), length, MADV_WILLNEED)
    }
  }

  static func openAll(contract: NativeHy4FlashContract, directory: URL) throws -> [Int: [NativeHy4FlashEngramTable]] {
    guard let engram = contract.engram else { return [:] }
    let shardMap: [String: NativeHy4FlashContract.EngramShardDescriptor] = Dictionary(
      uniqueKeysWithValues: engram.shards.map { ("\($0.layerID):\($0.head)", $0) }
    )
    var opened: [Int: [NativeHy4FlashEngramTable]] = [:]
    for (idx, layerID) in engram.layerIDs.enumerated() {
      let rows = engram.numEmbeddings[idx]
      var headTables: [NativeHy4FlashEngramTable] = []
      headTables.reserveCapacity(engram.heads)
      for head in 0..<engram.heads {
        let relative = shardMap["\(layerID):\(head)"]?.relativePath ?? "engram-\(layerID)-\(head).f32"
        let url = directory.appendingPathComponent(relative)
        let table = try NativeHy4FlashEngramTable(
          url: url, layerID: layerID, head: head, rows: rows, dimension: engram.headDim
        )
        headTables.append(table)
      }
      opened[layerID] = headTables
    }
    return opened
  }
}

/// Bounded asynchronous prefetcher for Hy4-Flash mmap/SSD Engram lookup tables.
final class NativeHy4FlashEngramPrefetcher: @unchecked Sendable {
  let enabled: Bool
  let maxStagingBytes: UInt64
  private let lock = NSLock()
  private var telemetryState = NativeHy4FlashEngramTelemetry()
  private var pending: [Int: PendingRead] = [:]
  private let queue = DispatchQueue(label: "orvlet.hy4flash.engram.prefetch", qos: .userInitiated)

  private final class PendingRead: @unchecked Sendable {
    let group = DispatchGroup()
    let buffer: UnsafeMutablePointer<Float>
    let rowCount: Int
    let byteCount: UInt64
    var readError: Error?

    init(rowCount: Int, dimension: Int) {
      self.rowCount = rowCount
      self.byteCount = UInt64(rowCount * dimension * MemoryLayout<Float>.size)
      self.buffer = UnsafeMutablePointer<Float>.allocate(capacity: max(1, rowCount * dimension))
    }

    deinit {
      buffer.deallocate()
    }
  }

  init(enabled: Bool = true, maxStagingBytes: UInt64 = 64 * 1024 * 1024) {
    self.enabled = enabled
    self.maxStagingBytes = max(4096, maxStagingBytes)
  }

  func registerMappedTables(_ tables: [Int: [NativeHy4FlashEngramTable]]) {
    var totalBytes: UInt64 = 0
    var count = 0
    for list in tables.values {
      for table in list {
        totalBytes &+= UInt64(table.byteLength)
        count += 1
      }
    }
    lock.withLock {
      telemetryState.mappedTableBytes = totalBytes
      telemetryState.shardCount = count
    }
  }

  var telemetry: NativeHy4FlashEngramTelemetry {
    lock.withLock { telemetryState }
  }

  func prefetch(key: Int, table: NativeHy4FlashEngramTable, rows: [Int]) throws {
    guard enabled, !rows.isEmpty else { return }
    for row in rows { try table.validateRow(row) }
    let byteCount = UInt64(rows.count * table.dimension * MemoryLayout<Float>.size)
    let admitted = lock.withLock { () -> Bool in
      guard telemetryState.residentBytes &+ byteCount <= maxStagingBytes else { return false }
      telemetryState.residentBytes &+= byteCount
      telemetryState.peakResidentBytes = max(telemetryState.peakResidentBytes, telemetryState.residentBytes)
      telemetryState.prefetchedBytes &+= byteCount
      return true
    }
    guard admitted else { return }
    try table.adviseWillNeed(rows)
    let job = PendingRead(rowCount: rows.count, dimension: table.dimension)
    job.group.enter()
    queue.async {
      do {
        for (index, row) in rows.enumerated() {
          try table.readRow(row, into: job.buffer.advanced(by: index * table.dimension))
        }
      } catch {
        job.readError = error
      }
      job.group.leave()
    }
    let replaced = lock.withLock { () -> PendingRead? in
      let old = pending.updateValue(job, forKey: key)
      if let old {
        telemetryState.residentBytes = telemetryState.residentBytes >= old.byteCount
          ? telemetryState.residentBytes - old.byteCount : 0
      }
      return old
    }
    replaced?.group.wait()
  }

  func gather(key: Int, table: NativeHy4FlashEngramTable, rows: [Int]) throws -> MLXArray {
    for row in rows { try table.validateRow(row) }
    let staged = lock.withLock { pending.removeValue(forKey: key) }
    let started = Date()
    let byteCount = UInt64(rows.count * table.dimension * MemoryLayout<Float>.size)
    var values = [Float](repeating: 0, count: rows.count * table.dimension)

    if let staged, staged.rowCount == rows.count {
      let alreadyReady = staged.group.wait(timeout: .now()) == .success
      if !alreadyReady { staged.group.wait() }
      lock.withLock {
        telemetryState.residentBytes = telemetryState.residentBytes >= staged.byteCount
          ? telemetryState.residentBytes - staged.byteCount : 0
      }
      if let error = staged.readError { throw error }
      values.withUnsafeMutableBufferPointer { dst in
        guard let base = dst.baseAddress else { return }
        base.update(from: staged.buffer, count: rows.count * table.dimension)
      }
      lock.withLock {
        if alreadyReady {
          telemetryState.hitCount += rows.count
        } else {
          telemetryState.missCount += rows.count
          telemetryState.stalls += 1
          telemetryState.stallSeconds += Date().timeIntervalSince(started)
        }
        telemetryState.rowsFetched += rows.count
        telemetryState.bytesRead &+= byteCount
      }
      return MLXArray(values, [rows.count, table.dimension])
    }

    if let staged {
      staged.group.wait()
      lock.withLock {
        telemetryState.residentBytes = telemetryState.residentBytes >= staged.byteCount
          ? telemetryState.residentBytes - staged.byteCount : 0
      }
    }

    try values.withUnsafeMutableBufferPointer { dst in
      guard let base = dst.baseAddress else { return }
      for (index, row) in rows.enumerated() {
        try table.readRow(row, into: base.advanced(by: index * table.dimension))
      }
    }
    lock.withLock {
      telemetryState.missCount += rows.count
      if enabled {
        telemetryState.stalls += 1
        telemetryState.stallSeconds += Date().timeIntervalSince(started)
      }
      telemetryState.rowsFetched += rows.count
      telemetryState.bytesRead &+= byteCount
    }
    return MLXArray(values, [rows.count, table.dimension])
  }
}

// MARK: - Exact hy_v4_flash.py Math & Primitives

enum NativeHy4FlashMath {
  /// `float(np.finfo(np.float32).eps)` (2^-23 = 1.1920929e-7).
  static let torchRmsEps: Float = Float.ulpOfOne
  static let fp8E4M3Max: Float = 448.0

  /// `rms_norm_like_torch`: normalize in fp32 via single-kernel `MLXFast.rmsNorm`, round to the input dtype, then scale by weight.
  static func rmsNormLikeTorch(_ x: MLXArray, weight: MLXArray?, eps: Float) -> MLXArray {
    let xf = x.dtype == .float32 ? x : x.asType(.float32)
    let unit = NativeInkling2Kernels.unitWeightF32(dim: xf.dim(-1))
    let y = MLXFast.rmsNorm(xf, weight: unit, eps: eps).asType(x.dtype)
    guard let weight else { return y }
    let wt = weight.dtype == x.dtype ? weight : weight.asType(x.dtype)
    return wt * y
  }

  /// `torch_rms_norm`: normalize in fp32 with `TORCH_RMS_EPS` and `weight.astype(fp32)` via single-kernel `MLXFast.rmsNorm`, then round once to `x.dtype`.
  static func torchRMSNorm(_ x: MLXArray, weight: MLXArray?) -> MLXArray {
    let xf = x.dtype == .float32 ? x : x.asType(.float32)
    let wF32 = weight.map { $0.dtype == .float32 ? $0 : $0.asType(.float32) }
      ?? NativeInkling2Kernels.unitWeightF32(dim: xf.dim(-1))
    return MLXFast.rmsNorm(xf, weight: wF32, eps: torchRmsEps).asType(x.dtype)
  }

  /// Interleaved-pair RoPE on the whole last axis (`rope_like_torch` in `hy_v4_flash.py`).
  static func ropeLikeTorch(_ x: MLXArray, positions: MLXArray, invFreq: MLXArray) -> MLXArray {
    let freqs = positions.asType(.float32)[0..., .newAxis] * invFreq[.newAxis, 0...]
    let cosVal = cos(freqs).asType(x.dtype).asType(.float32)
    let sinVal = sin(freqs).asType(x.dtype).asType(.float32)
    let xf = x.asType(.float32)
    let shape = xf.shape
    let halfDim = shape[shape.count - 1] / 2
    let pairs = xf.reshaped(Array(shape.dropLast()) + [halfDim, 2])
    let x0 = pairs[.ellipsis, 0]
    let x1 = pairs[.ellipsis, 1]
    let out = stacked([x0 * cosVal - x1 * sinVal, x1 * cosVal + x0 * sinVal], axis: -1)
    return out.reshaped(shape).asType(x.dtype)
  }

  static func finfoMin(for dtype: DType) -> MLXArray {
    switch dtype {
    case .float16:
      return MLXArray(Float(-65504.0)).asType(.float16)
    case .bfloat16:
      return MLXArray(Float(-3.3895313892515355e38)).asType(.bfloat16)
    default:
      return MLXArray(-Float.greatestFiniteMagnitude).asType(dtype)
    }
  }

  /// `sink_attention_like_torch`: scores in `q.dtype`, masked with `finfo(dt).min`, fp32 softmax over `[scores, sink]`,
  /// sink column dropped, probabilities rounded to `v.dtype` before the value matmul.
  static func sinkAttentionLikeTorch(
    q: MLXArray, k: MLXArray, v: MLXArray, scale: Float, mask: MLXArray, sinks: MLXArray
  ) -> MLXArray {
    let dt = q.dtype
    var w = matmul(q, k.transposed(0, 1, 3, 2)) * MLXArray(scale).asType(dt)
    w = MLX.where(mask, w, finfoMin(for: dt)).asType(.float32)
    let B = w.dim(0), H = w.dim(1), T = w.dim(2), S = w.dim(3)
    let sink = broadcast(sinks.asType(.float32).reshaped(1, H, 1, 1), to: [B, H, T, 1])
    var wWithSink = concatenated([w, sink], axis: -1)
    wWithSink = wWithSink - wWithSink.max(axis: -1, keepDims: true)
    let p = softmax(wWithSink, axis: -1)[.ellipsis, ..<S].asType(v.dtype)
    return matmul(p, v)
  }

  /// `fp8_e4m3_round_trip` in activation dtype: per-row `amax / 448` scale, round to E4M3 (nearest even, subnormals below `2^-6`),
  /// dequantize, and return `x + (q - x)`.
  static func fp8E4M3RoundTrip(_ x: MLXArray) -> MLXArray {
    let dt = x.dtype
    let maxVal = MLXArray(fp8E4M3Max).asType(dt)
    let epsVal = MLXArray(Float(1e-12)).asType(dt)
    let scale = maximum(abs(x).max(axis: -1, keepDims: true), epsVal) / maxVal
    let v = clip(x / scale, min: MLXArray(-fp8E4M3Max).asType(dt), max: maxVal).asType(.float32)
    let a = abs(v)
    let minNormal: Float = pow(2.0, -6.0)
    let e = floor(log2(maximum(a, MLXArray(minNormal))))
    let step = pow(MLXArray(Float(2.0)), e - 3.0)
    var r = round(a / step) * step
    r = minimum(r, MLXArray(fp8E4M3Max))
    let q = (sign(v) * r).asType(dt) * scale
    return x + (q - x)
  }
}

final class NativeHy4FlashRMSNorm: Module, UnaryLayer {
  @ParameterInfo(key: "weight") var weight: MLXArray
  let eps: Float

  init(dimensions: Int, eps: Float) {
    self.eps = eps
    self._weight.wrappedValue = MLXArray.ones([dimensions])
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    NativeHy4FlashMath.rmsNormLikeTorch(x, weight: weight, eps: eps)
  }
}

final class NativeHy4FlashTorchRMSNorm: Module, UnaryLayer {
  @ParameterInfo(key: "weight") var weight: MLXArray

  init(dimensions: Int) {
    self._weight.wrappedValue = MLXArray.ones([dimensions])
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    NativeHy4FlashMath.torchRMSNorm(x, weight: weight)
  }
}

// MARK: - HyperConnections (`HyperConnection`, `HCWrap`, `HyperHead`)

final class NativeHy4FlashHyperConnection: Module {
  @ParameterInfo(key: "hc_fn") var hcFn: MLXArray
  @ParameterInfo(key: "hc_base") var hcBase: MLXArray
  @ParameterInfo(key: "hc_scale") var hcScale: MLXArray
  let n: Int
  let eps: Float
  let hcEps: Float
  let magnitude: Float

  init(_ c: NativeHy4FlashContract) {
    let n = c.hcMult
    self.n = n
    self.eps = c.rmsNormEps
    self.hcEps = c.hcEps
    self.magnitude = c.hcMagnitude
    self._hcFn.wrappedValue = MLXArray.zeros([2 * n, n * c.hiddenSize], dtype: .float32)
    self._hcBase.wrappedValue = MLXArray.zeros([2 * n], dtype: .float32)
    self._hcScale.wrappedValue = MLXArray.zeros([2], dtype: .float32)
    super.init()
  }

  func callAsFunction(_ streams: MLXArray) -> (post: MLXArray, out: MLXArray) {
    let B = streams.dim(0), T = streams.dim(1), N = streams.dim(2), D = streams.dim(3)
    let flat = streams.reshaped(B, T, N * D).asType(.float32)
    let rs = rsqrt(mean(flat * flat, axis: -1, keepDims: true) + eps)
    let mixes = matmul(flat, hcFn.asType(.float32).T) * rs
    let base = hcBase.asType(.float32)
    let scale = hcScale.asType(.float32)
    let pre = sigmoid(mixes[.ellipsis, ..<n] * scale[0] + base[..<n]) + hcEps
    let post = magnitude * sigmoid(mixes[.ellipsis, n...] * scale[1] + base[n...]) + hcEps
    let out = sum(pre[.ellipsis, .newAxis] * streams.asType(.float32), axis: 2)
    return (post, out.asType(streams.dtype))
  }
}

final class NativeHy4FlashHCWrap: Module {
  @ModuleInfo(key: "hc_pre") var hcPre: NativeHy4FlashHyperConnection

  init(_ c: NativeHy4FlashContract) {
    self._hcPre.wrappedValue = NativeHy4FlashHyperConnection(c)
    super.init()
  }
}

final class NativeHy4FlashHyperHead: Module, UnaryLayer {
  @ParameterInfo(key: "hc_head_fn") var hcHeadFn: MLXArray
  @ParameterInfo(key: "hc_head_base") var hcHeadBase: MLXArray
  @ParameterInfo(key: "hc_head_scale") var hcHeadScale: MLXArray
  let eps: Float
  let hcEps: Float

  init(_ c: NativeHy4FlashContract) {
    let n = c.hcMult
    self.eps = c.rmsNormEps
    self.hcEps = c.hcEps
    self._hcHeadFn.wrappedValue = MLXArray.zeros([n, n * c.hiddenSize], dtype: .float32)
    self._hcHeadBase.wrappedValue = MLXArray.zeros([n], dtype: .float32)
    self._hcHeadScale.wrappedValue = MLXArray.zeros([1], dtype: .float32)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let B = x.dim(0), T = x.dim(1), N = x.dim(2), D = x.dim(3)
    let flat = x.reshaped(B, T, N * D).asType(.float32)
    let rs = rsqrt(mean(flat * flat, axis: -1, keepDims: true) + eps)
    let mixes = matmul(flat, hcHeadFn.asType(.float32).T) * rs
    let pre = sigmoid(mixes * hcHeadScale.asType(.float32) + hcHeadBase.asType(.float32)) + hcEps
    return sum(pre[.ellipsis, .newAxis] * x.asType(.float32), axis: 2).asType(x.dtype)
  }
}

// MARK: - Hy4-Flash KV Cache (`NativeHy4FlashKVCache`)

/// Wraps `KVCacheSimple` with `CompressedIndexer` token keys (`hyIndexTK`), pooled group keys (`hyIndexGK`),
/// DFly recall mask (`hyRecall`), and Engram n-gram token history (`hyTokens`), all rolling back cleanly on `trim(_:)`.
final class NativeHy4FlashKVCache: KVCache {
  private var dense = KVCacheSimple()
  var hyIndexTK: MLXArray?
  var hyIndexGK: MLXArray?
  var hyIndexGroups: Int = 0
  var hyRecall: MLXArray?
  var hyTokens: [[Int64]]?

  var offset: Int { dense.offset }
  var maxSize: Int? { dense.maxSize }
  var step: Int {
    get { dense.step }
    set { dense.step = newValue }
  }
  var state: [MLXArray] {
    get { dense.state }
    set { dense.state = newValue }
  }
  var metaState: [String] {
    get { dense.metaState }
    set { dense.metaState = newValue }
  }
  var isTrimmable: Bool { dense.isTrimmable }

  func innerState() -> [MLXArray] {
    dense.innerState() + [hyIndexTK, hyIndexGK, hyRecall].compactMap { $0 }
  }

  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    dense.update(keys: keys, values: values)
  }

  func makeMask(
    n: Int, windowSize: Int?, returnArray: Bool
  ) -> MLXFast.ScaledDotProductAttentionMaskMode {
    dense.makeMask(n: n, windowSize: windowSize, returnArray: returnArray)
  }

  @discardableResult
  func trim(_ n: Int) -> Int {
    let trimmed = dense.trim(n)
    if let tokens = hyTokens {
      hyTokens = tokens.map { Array($0.prefix(offset)) }
    }
    return trimmed
  }

  func copy() -> any KVCache {
    let cloned = NativeHy4FlashKVCache()
    cloned.step = step
    cloned.state = state
    cloned.metaState = metaState
    cloned.hyIndexTK = hyIndexTK
    cloned.hyIndexGK = hyIndexGK
    cloned.hyIndexGroups = hyIndexGroups
    cloned.hyRecall = hyRecall
    cloned.hyTokens = hyTokens
    return cloned
  }
}

// MARK: - CompressedIndexer & Gated MLA Attention

final class NativeHy4FlashCompressedIndexer: Module {
  @ModuleInfo(key: "query_projection") var queryProjection: Linear
  @ModuleInfo(key: "head_weight_projection") var headWeightProjection: Linear
  @ModuleInfo(key: "token_key_projection") var tokenKeyProjection: Linear
  @ModuleInfo(key: "token_key_norm") var tokenKeyNorm: NativeHy4FlashRMSNorm
  @ModuleInfo(key: "key_value_projection") var keyValueProjection: Linear
  @ModuleInfo(key: "key_gate_projection") var keyGateProjection: Linear
  @ModuleInfo(key: "key_norm") var keyNorm: NativeHy4FlashRMSNorm
  @ParameterInfo(key: "intra_group_ape") var intraGroupApe: MLXArray

  let ratio: Int
  let nHeads: Int
  let headDim: Int
  let groupTopk: Int
  let ropeDim: Int
  let _invFreq: MLXArray

  init(_ c: NativeHy4FlashContract) {
    let h = c.compressedIndexerNumAttentionHeads
    let d = c.compressedIndexerHeadDim
    self.ratio = c.compressedIndexerCompressRatio
    self.nHeads = h
    self.headDim = d
    self.groupTopk = c.compressedIndexerGroupTopk
    self.ropeDim = c.qkRopeHeadDim
    let theta = c.indexedRopeTheta
    let half = c.qkRopeHeadDim / 2
    let exponents = (0..<half).map { Float(2 * $0) / Float(c.qkRopeHeadDim) }
    self._invFreq = MLXArray(exponents.map { 1.0 / pow(theta, $0) })

    self._queryProjection.wrappedValue = Linear(c.qLoraRank, h * d, bias: false)
    self._headWeightProjection.wrappedValue = Linear(c.hiddenSize, h, bias: false)
    self._tokenKeyProjection.wrappedValue = Linear(c.hiddenSize, d, bias: false)
    self._tokenKeyNorm.wrappedValue = NativeHy4FlashRMSNorm(dimensions: d, eps: c.rmsNormEps)
    self._keyValueProjection.wrappedValue = Linear(d, d, bias: false)
    self._keyGateProjection.wrappedValue = Linear(d, d, bias: false)
    self._keyNorm.wrappedValue = NativeHy4FlashRMSNorm(dimensions: d, eps: c.rmsNormEps)
    self._intraGroupApe.wrappedValue = MLXArray.zeros([c.compressedIndexerCompressRatio, d], dtype: .float32)
    super.init()
  }

  private func ropeTail(_ x: MLXArray, positions: MLXArray) -> MLXArray {
    let keepCols = headDim - ropeDim
    guard keepCols > 0 else {
      return NativeHy4FlashMath.ropeLikeTorch(x, positions: positions, invFreq: _invFreq)
    }
    let headPart = x[.ellipsis, ..<keepCols]
    let tailPart = NativeHy4FlashMath.ropeLikeTorch(x[.ellipsis, keepCols...], positions: positions, invFreq: _invFreq)
    return concatenated([headPart, tailPart], axis: -1)
  }

  func tokenKeys(_ x: MLXArray) -> MLXArray {
    tokenKeyNorm(tokenKeyProjection(x))
  }

  func pool(_ tokenKeys: MLXArray, g0: Int) -> MLXArray {
    let B = tokenKeys.dim(0), n = tokenKeys.dim(1), d = tokenKeys.dim(2)
    let G = n / ratio
    let x = tokenKeys.reshaped(B, G, ratio, d).asType(.float32)
    let gateProj = matmul(x, keyGateProjection.weight.asType(.float32).T)
    let valProj = matmul(x, keyValueProjection.weight.asType(.float32).T)
    let gates = softmax(gateProj + intraGroupApe.asType(.float32), axis: 2)
    let pooled = sum(valProj * gates, axis: 2)
    let keys = keyNorm(pooled).asType(tokenKeys.dtype)
    let groupPositions = MLXArray((0..<G).map { Int32((g0 + $0) * ratio) })
    return ropeTail(keys, positions: groupPositions)
  }

  func groupLogits(_ x: MLXArray, qResid: MLXArray, groupKeys: MLXArray, positions: MLXArray) -> MLXArray {
    let B = x.dim(0), T = x.dim(1)
    let H = nHeads, d = headDim
    var q = queryProjection(qResid).reshaped(B, T, H, d).transposed(0, 2, 1, 3)
    q = ropeTail(q, positions: positions).asType(.float32)
    let hwScale = pow(Float(H), -0.5) * pow(Float(d), -0.5)
    let hw = headWeightProjection(x).asType(.float32) * hwScale
    let gk = groupKeys.asType(.float32)[0..., .newAxis, 0..., 0...].transposed(0, 1, 3, 2)
    let scores = maximum(matmul(q, gk), MLXArray(Float(0.0)))
    let logits = matmul(hw[0..., 0..., .newAxis, 0...], scores.transposed(0, 2, 1, 3)).squeezed(axis: -2)
    let G = groupKeys.dim(1)
    let gIndices = MLXArray((0..<G).map(Int32.init))[.newAxis, 0...]
    let qGroups = floorDivide(positions.asType(.int32), MLXArray(Int32(ratio)))[0..., .newAxis]
    return MLX.where(gIndices .>= qGroups, MLXArray(-Float.infinity), logits)
  }

  func recall(_ x: MLXArray, qResid: MLXArray, groupKeys: MLXArray, positions: MLXArray, nKeys: Int) -> MLXArray {
    let B = x.dim(0), T = x.dim(1)
    let r = ratio, G = groupKeys.dim(1)
    let logits = groupLogits(x, qResid: qResid, groupKeys: groupKeys, positions: positions)
    let qg = floorDivide(positions.asType(.int32), MLXArray(Int32(r)))
    let k = min(max(1, groupTopk - 1), G)
    let picked = argPartition(-logits, kth: k - 1, axis: -1)[.ellipsis, ..<k]
    let nGroups = (nKeys + r - 1) / r
    var sel = putAlong(
      MLXArray.zeros([B, T, nGroups], dtype: .bool), picked, values: MLXArray(true), axis: -1
    )
    let allGroups = MLXArray((0..<nGroups).map(Int32.init))[.newAxis, 0...]
    sel = sel .|| (allGroups .== qg[0..., .newAxis])
    let keyGroupIndices = MLXArray((0..<nKeys).map { Int32($0 / r) })
    return take(sel, keyGroupIndices, axis: -1)
  }
}

final class NativeHy4FlashAttention: Module {
  let sliding: Bool
  let numHeads: Int
  let nope: Int
  let rope: Int
  let vDim: Int
  let qkDim: Int
  let kvLoraRank: Int
  let scale: Float
  let window: Int
  let candidateTopk: Int
  let _invFreq: MLXArray

  @ModuleInfo(key: "q_a_proj") var qAProj: Linear
  @ModuleInfo(key: "q_a_layernorm") var qALayerNorm: NativeHy4FlashRMSNorm
  @ModuleInfo(key: "q_b_proj") var qBProj: Linear
  @ModuleInfo(key: "kv_a_proj_with_mqa") var kvAProjWithMQA: Linear
  @ModuleInfo(key: "kv_a_layernorm") var kvALayerNorm: NativeHy4FlashRMSNorm
  @ModuleInfo(key: "kv_b_proj") var kvBProj: Linear
  @ModuleInfo(key: "linear_gate") var linearGate: Linear
  @ModuleInfo(key: "o_proj") var oProj: Linear
  @ModuleInfo(key: "post_proj_norm") var postProjNorm: NativeHy4FlashRMSNorm
  @ParameterInfo(key: "learnable_sink_param") var learnableSinkParam: MLXArray
  @ModuleInfo(key: "compressed_indexer") var compressedIndexer: NativeHy4FlashCompressedIndexer?

  init(_ c: NativeHy4FlashContract, layerIdx: Int) {
    let s = c.layerTypes[layerIdx] == "sliding_attention"
    self.sliding = s
    let H = s ? c.swaNumAttentionHeads : c.numAttentionHeads
    self.numHeads = H
    self.nope = s ? c.swaQkNopeHeadDim : c.qkNopeHeadDim
    self.rope = s ? c.swaQkRopeHeadDim : c.qkRopeHeadDim
    self.vDim = s ? c.swaVHeadDim : c.vHeadDim
    self.qkDim = self.nope + self.rope
    self.kvLoraRank = c.kvLoraRank
    self.scale = pow(Float(self.qkDim), -0.5)
    self.window = c.slidingWindow
    self.candidateTopk = c.candidateTopk

    let theta = s ? c.slidingRopeTheta : c.indexedRopeTheta
    let ropeDim = s ? c.swaQkRopeHeadDim : c.qkRopeHeadDim
    let half = ropeDim / 2
    let exponents = (0..<half).map { Float(2 * $0) / Float(ropeDim) }
    self._invFreq = MLXArray(exponents.map { 1.0 / pow(theta, $0) })

    self._qAProj.wrappedValue = Linear(c.hiddenSize, c.qLoraRank, bias: false)
    self._qALayerNorm.wrappedValue = NativeHy4FlashRMSNorm(dimensions: c.qLoraRank, eps: c.rmsNormEps)
    self._qBProj.wrappedValue = Linear(c.qLoraRank, H * self.qkDim, bias: false)
    self._kvAProjWithMQA.wrappedValue = Linear(c.hiddenSize, c.kvLoraRank + self.rope, bias: false)
    self._kvALayerNorm.wrappedValue = NativeHy4FlashRMSNorm(dimensions: c.kvLoraRank, eps: c.rmsNormEps)
    self._kvBProj.wrappedValue = Linear(c.kvLoraRank, H * (self.nope + self.vDim), bias: false)
    self._linearGate.wrappedValue = Linear(c.hiddenSize, H * self.vDim, bias: false)
    self._oProj.wrappedValue = Linear(H * self.vDim, c.hiddenSize, bias: false)
    self._postProjNorm.wrappedValue = NativeHy4FlashRMSNorm(dimensions: c.hiddenSize, eps: c.rmsNormEps)
    self._learnableSinkParam.wrappedValue = MLXArray.zeros([H], dtype: .float32)
    if !s {
      self._compressedIndexer.wrappedValue = NativeHy4FlashCompressedIndexer(c)
    }
    super.init()
  }

  private final class AbsorbedKVCache: @unchecked Sendable {
    var wUk: MLXArray?
    var wUvT: MLXArray?
  }

  private let absorbedCache = AbsorbedKVCache()

  override func update(
    parameters: ModuleParameters, verify: Module.VerifyUpdate, path: [String] = [], modulePath: [String] = []
  ) throws -> Self {
    absorbedCache.wUk = nil
    absorbedCache.wUvT = nil
    return try super.update(parameters: parameters, verify: verify, path: path, modulePath: modulePath)
  }

  private func absorbedKVWeights(dtype: DType) -> (wUk: MLXArray, wUvT: MLXArray)? {
    guard type(of: kvBProj) == Linear.self, kvBProj.bias == nil else { return nil }
    if let uk = absorbedCache.wUk, let uvT = absorbedCache.wUvT, uk.dtype == dtype {
      return (uk, uvT)
    }
    let w = kvBProj.weight.dtype == dtype ? kvBProj.weight : kvBProj.weight.asType(dtype)
    let shaped = w.reshaped([numHeads, nope + vDim, kvLoraRank])
    let uk = contiguous(shaped[0..., ..<nope, 0...])
    let uvT = contiguous(shaped[0..., nope..., 0...].swappedAxes(-1, -2))
    absorbedCache.wUk = uk
    absorbedCache.wUvT = uvT
    return (uk, uvT)
  }

  func callAsFunction(_ x: MLXArray, positions: MLXArray, cache: KVCache?) -> MLXArray {
    let B = x.dim(0), T = x.dim(1)
    let H = numHeads
    let gate = linearGate(x).reshaped(B, T, H, vDim)

    let qResid = qALayerNorm(qAProj(x))
    let q = qBProj(qResid).reshaped(B, T, H, qkDim).transposed(0, 2, 1, 3)
    let qPass = q[.ellipsis, ..<nope]
    var qRot = q[.ellipsis, nope...]

    let ckv = kvAProjWithMQA(x)
    var kPass = kvALayerNorm(ckv[.ellipsis, ..<kvLoraRank]).reshaped(B, 1, T, kvLoraRank)
    var kRot = ckv[.ellipsis, kvLoraRank...].reshaped(B, 1, T, rope)

    qRot = NativeHy4FlashMath.ropeLikeTorch(qRot, positions: positions, invFreq: _invFreq)
    kRot = NativeHy4FlashMath.ropeLikeTorch(kRot, positions: positions, invFreq: _invFreq)

    let offset = cache?.offset ?? 0
    if let cache {
      (kPass, kRot) = cache.update(keys: kPass, values: kRot)
    }
    var S = kPass.dim(2)

    var recall: MLXArray?
    if !sliding, let ci = compressedIndexer {
      recall = indexerRecall(ci: ci, x: x, qResid: qResid, positions: positions, cache: cache, offset: offset, S: S)
      if let hyCache = cache as? NativeHy4FlashKVCache {
        hyCache.hyRecall = recall
      }
    }

    var start = 0
    if sliding {
      start = max(0, offset - (window - 1))
      if start > 0 {
        kPass = kPass[0..., 0..., start..., 0...]
        kRot = kRot[0..., 0..., start..., 0...]
        S = kPass.dim(2)
      }
    }

    var out: MLXArray
    if T == 1, recall == nil,
      NativeDecodeHotPathFlags.gpuAvailable,
      NativeDecodeHotPathFlags.envFlagNotZero("ORVLET_HY4_ABSORB_KV"),
      let (wUk, wUvT) = absorbedKVWeights(dtype: qPass.dtype)
    {
      // O(1) absorbed MLA decode: project query into kv_lora_rank once and attend directly over
      // compact latent KV without re-projecting all S cached tokens through kv_b_proj.
      let qAbsorbed = matmul(qPass, wUk) // [B, H, 1, kvLoraRank]
      let qFull = concatenated([qAbsorbed, qRot], axis: -1) // [B, H, 1, kvLoraRank + rope]
      let kFull = concatenated([kPass, kRot], axis: -1) // [B, 1, S, kvLoraRank + rope]
      let latentOut = MLXFast.scaledDotProductAttention(
        queries: qFull,
        keys: kFull,
        values: kPass,
        scale: scale,
        mask: .none,
        sinks: learnableSinkParam.asType(qFull.dtype)
      )
      out = matmul(latentOut, wUvT) // [B, H, 1, vDim]
    } else {
      let kv = kvBProj(kPass).reshaped(B, S, H, nope + vDim).transposed(0, 2, 1, 3)
      let kNope = kv[.ellipsis, ..<nope]
      let values = kv[.ellipsis, nope...]
      let keys = concatenated([kNope, broadcast(kRot, to: [B, H, S, rope])], axis: -1)
      let queries = concatenated([qPass, qRot], axis: -1)

      let qpos = MLXArray((offset..<(offset + T)).map(Int32.init))[0..., .newAxis]
      let kpos = MLXArray((start..<(start + S)).map(Int32.init))[.newAxis, 0...]
      var mask = kpos .<= qpos
      if sliding {
        mask = mask .&& (kpos .> (qpos - Int32(window)))
      }
      var fullMask = mask[.newAxis, .newAxis, 0..., 0...]
      if let recall {
        fullMask = fullMask .&& recall[0..., .newAxis, 0..., 0...]
      }

      out = NativeHy4FlashMath.sinkAttentionLikeTorch(
        q: queries, k: keys, v: values, scale: scale, mask: fullMask, sinks: learnableSinkParam
      )
    }
    out = out.transposed(0, 2, 1, 3) * sigmoid(gate)
    return postProjNorm(oProj(out.reshaped(B, T, H * vDim)))
  }

  private func indexerRecall(
    ci: NativeHy4FlashCompressedIndexer,
    x: MLXArray,
    qResid: MLXArray,
    positions: MLXArray,
    cache: KVCache?,
    offset: Int,
    S: Int
  ) -> MLXArray? {
    let r = ci.ratio
    let tk = ci.tokenKeys(x)
    let G = S / r
    guard let hyCache = cache as? NativeHy4FlashKVCache else {
      if S <= candidateTopk { return nil }
      return ci.recall(x, qResid: qResid, groupKeys: ci.pool(tk[0..., ..<(G * r), 0...], g0: 0), positions: positions, nKeys: S)
    }

    var buf: MLXArray
    if let existing = hyCache.hyIndexTK, offset > 0 {
      buf = concatenated([existing[0..., ..<offset, 0...], tk], axis: 1)
    } else {
      buf = tk
    }
    hyCache.hyIndexTK = buf
    let valid = min(hyCache.hyIndexGroups, offset / r)
    hyCache.hyIndexGroups = valid
    if S <= candidateTopk {
      return nil
    }
    var gbuf: MLXArray
    if G > valid {
      let newGroups = ci.pool(buf[0..., (valid * r)..<(G * r), 0...], g0: valid)
      if let existingG = hyCache.hyIndexGK, valid > 0 {
        gbuf = concatenated([existingG[0..., ..<valid, 0...], newGroups], axis: 1)
      } else {
        gbuf = newGroups
      }
    } else if let existingG = hyCache.hyIndexGK {
      gbuf = existingG[0..., ..<G, 0...]
    } else {
      gbuf = ci.pool(buf[0..., ..<(G * r), 0...], g0: 0)
    }
    hyCache.hyIndexGK = gbuf
    hyCache.hyIndexGroups = G
    return ci.recall(x, qResid: qResid, groupKeys: gbuf[0..., ..<G, 0...], positions: positions, nKeys: S)
  }
}

// MARK: - Dense MLP, Router, Q2_0 PackedExperts, and LatentMoE

final class NativeHy4FlashDenseMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "up_proj") var up: Linear
  @ModuleInfo(key: "down_proj") var down: Linear
  @ModuleInfo(key: "post_fc2_norm") var postFc2Norm: NativeHy4FlashRMSNorm?

  init(dimensions: Int, hiddenDimensions: Int, rmsNormEps: Float = 1e-5, residualSublayer: Bool = false) {
    self._gate.wrappedValue = Linear(dimensions, hiddenDimensions, bias: false)
    self._up.wrappedValue = Linear(dimensions, hiddenDimensions, bias: false)
    self._down.wrappedValue = Linear(hiddenDimensions, dimensions, bias: false)
    if residualSublayer {
      self._postFc2Norm.wrappedValue = NativeHy4FlashRMSNorm(dimensions: dimensions, eps: rmsNormEps)
    }
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let y = down(silu(gate(x)) * up(x))
    return postFc2Norm?(y) ?? y
  }
}

/// 2-bit `q2_0` expert projection (`PackedExperts` in `gsq_score.py`):
/// stores `weight` (`U32 [E, O, I*2/32]`) and `scales` (`F16 [E, O, I/64]`), promoting `x` and `scales`
/// to FP32 with `biases = -scales` for `gatherQuantizedMM(..., mode: .affine, bits: 2, groupSize: 64)`.
final class NativeHy4FlashQ2SwitchLinear: SwitchLinear {
  @ModuleInfo(key: "scales") var scales: MLXArray
  private var _q2Weight: MLXArray
  let groupSize: Int
  let bits: Int

  init(inputDims: Int, outputDims: Int, numExperts: Int, groupSize: Int = 64, bits: Int = 2) {
    self.groupSize = groupSize
    self.bits = bits
    let packedCols = max(1, (inputDims * bits) / 32)
    let groupCols = max(1, inputDims / groupSize)
    self._scales.wrappedValue = MLXArray.zeros([numExperts, outputDims, groupCols], dtype: .float16)
    let packedWeight = MLXArray.zeros([numExperts, outputDims, packedCols], dtype: .uint32)
    self._q2Weight = packedWeight
    super.init(
      inputDims: inputDims,
      outputDims: outputDims,
      numExperts: numExperts,
      weight: packedWeight,
      bias: nil
    )
    self.freeze()
  }

  @discardableResult
  override func update(
    parameters: ModuleParameters,
    verify: VerifyUpdate,
    path: [String] = [],
    modulePath: [String] = []
  ) throws -> Self {
    _ = try super.update(parameters: parameters, verify: verify, path: path, modulePath: modulePath)
    if case .value(let w) = self.parameters()["weight"] {
      self._q2Weight = w
    }
    return self
  }

  override func callAsFunction(
    _ x: MLXArray, _ indices: MLXArray, sortedIndices: Bool = false
  ) -> MLXArray {
    let s32 = scales.asType(.float32)
    let lhsIdx = sortedIndices ? nil : NativeHotPathLHSIndexCache.indices(
      lhsBatchDims: Array(x.shape.dropLast(2)), rhsDims: indices.shape)
    return MLX.gatherQuantizedMM(
      x.asType(.float32),
      _q2Weight,
      scales: s32,
      biases: -s32,
      lhsIndices: lhsIdx,
      rhsIndices: indices,
      transpose: true,
      groupSize: groupSize,
      bits: bits,
      mode: .affine,
      sortedIndices: sortedIndices
    ).asType(x.dtype)
  }
}

final class NativeHy4FlashRouter: Module {
  @ParameterInfo(key: "weight") var weight: MLXArray
  @ParameterInfo(key: "e_score_correction_bias") var eScoreCorrectionBias: MLXArray
  let topK: Int
  let nGroup: Int
  let topkGroup: Int
  let norm: Bool
  let scaling: Float
  let nExperts: Int

  init(_ c: NativeHy4FlashContract) {
    let moe = c.latentMoE
    self.topK = moe.expertsPerToken
    self.nGroup = moe.nGroup
    self.topkGroup = moe.topkGroup
    self.norm = moe.normTopkProb
    self.scaling = moe.routedScalingFactor
    self.nExperts = moe.numExperts
    self._weight.wrappedValue = MLXArray.zeros([moe.numExperts, c.hiddenSize])
    self._eScoreCorrectionBias.wrappedValue = MLXArray.zeros([moe.numExperts], dtype: .float32)
    super.init()
  }

  func callAsFunction(_ x: MLXArray) -> (indices: MLXArray, weights: MLXArray) {
    let logits = matmul(x.asType(.float32), weight.asType(.float32).T)
    let scores = sigmoid(logits)
    var choice = scores + eScoreCorrectionBias.asType(.float32)
    if nGroup > 1, topkGroup < nGroup {
      var g = choice.reshaped(Array(choice.shape.dropLast()) + [nGroup, -1])
      let gscore = sum(top(g, k: 2, axis: -1), axis: -1)
      let dropCount = nGroup - topkGroup
      let drop = argPartition(gscore, kth: dropCount - 1, axis: -1)[.ellipsis, ..<dropCount]
      g = putAlong(g, drop[.ellipsis, .newAxis], values: MLXArray(-Float.infinity, dtype: g.dtype), axis: -2)
      choice = g.reshaped(choice.shape)
    }
    let k = min(max(1, topK), nExperts)
    let inds = argPartition(-choice, kth: k - 1, axis: -1)[.ellipsis, ..<k]
    var w = takeAlong(scores, inds, axis: -1)
    if norm {
      w = w / (sum(w, axis: -1, keepDims: true) + 1e-20)
    }
    return (inds, w * scaling)
  }
}

final class NativeHy4FlashLatentMoE: Module, UnaryLayer {
  let contract: NativeHy4FlashContract
  @ModuleInfo(key: "gate") var gate: NativeHy4FlashRouter
  @ModuleInfo(key: "switch_mlp") var switchMLP: SwitchGLU
  @ModuleInfo(key: "shared_experts") var sharedExperts: NativeHy4FlashDenseMLP?
  @ModuleInfo(key: "routed_expert_down_proj") var routedExpertDownProj: Linear
  @ModuleInfo(key: "routed_expert_up_proj") var routedExpertUpProj: Linear
  @ModuleInfo(key: "combine_output_norm") var combineOutputNorm: NativeHy4FlashRMSNorm

  init(_ contract: NativeHy4FlashContract) {
    self.contract = contract
    let moe = contract.latentMoE
    let limit = moe.swigluLimit
    self._gate.wrappedValue = NativeHy4FlashRouter(contract)
    self._switchMLP.wrappedValue = SwitchGLU(
      inputDims: moe.latentDim,
      hiddenDims: moe.moeIntermediateSize,
      numExperts: moe.numExperts,
      activation: MLXNN.silu,
      activationProduct: { gateVal, upVal in
        let clampedGate = minimum(gateVal, MLXArray(limit, dtype: gateVal.dtype))
        let clampedUp = clip(upVal, min: MLXArray(-limit, dtype: upVal.dtype), max: MLXArray(limit, dtype: upVal.dtype))
        return silu(clampedGate) * clampedUp
      }
    )
    if moe.numSharedExperts > 0 {
      self._sharedExperts.wrappedValue = NativeHy4FlashDenseMLP(
        dimensions: contract.hiddenSize,
        hiddenDimensions: moe.moeIntermediateSize * moe.numSharedExperts,
        rmsNormEps: contract.rmsNormEps,
        residualSublayer: false
      )
    }
    self._routedExpertDownProj.wrappedValue = Linear(contract.hiddenSize, moe.latentDim, bias: false)
    self._routedExpertUpProj.wrappedValue = Linear(moe.latentDim, contract.hiddenSize, bias: false)
    self._combineOutputNorm.wrappedValue = NativeHy4FlashRMSNorm(dimensions: contract.hiddenSize, eps: contract.rmsNormEps)
    super.init()
  }

  func installQ2Experts() {
    let moe = contract.latentMoE
    let q2Gate = NativeHy4FlashQ2SwitchLinear(
      inputDims: moe.latentDim, outputDims: moe.moeIntermediateSize, numExperts: moe.numExperts
    )
    let q2Up = NativeHy4FlashQ2SwitchLinear(
      inputDims: moe.latentDim, outputDims: moe.moeIntermediateSize, numExperts: moe.numExperts
    )
    let q2Down = NativeHy4FlashQ2SwitchLinear(
      inputDims: moe.moeIntermediateSize, outputDims: moe.latentDim, numExperts: moe.numExperts
    )
    _ = try? switchMLP.update(
      modules: ModuleChildren.unflattened([
        "gate_proj": q2Gate,
        "up_proj": q2Up,
        "down_proj": q2Down,
      ]),
      verify: .none
    )
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    let (inds, w) = gate(x)
    var y = switchMLP(routedExpertDownProj(x), inds)
    y = sum(y * w[.ellipsis, .newAxis], axis: -2).asType(x.dtype)
    y = routedExpertUpProj(y)
    if let sharedExperts {
      y = y + sharedExperts(x)
    }
    return combineOutputNorm(y)
  }
}

// MARK: - Production EngramLayer (`NativeHy4FlashEngramLayer`)

final class NativeHy4FlashEngramLayer: Module {
  let layerIndex: Int
  let configLayerID: Int
  let headSizes: [Int]
  let headOffsets: [Int]
  let totalRows: Int
  let nHeads: Int
  let nHeadPerNgram: Int
  let maxNgram: Int
  let headDim: Int
  let engramSize: Int
  let hiddenSize: Int
  let hcMult: Int
  let fp8: Bool
  let seed: Int
  let padID: Int
  let configuredMultipliers: [Int64]?

  @ParameterInfo(key: "lookup_table") var lookupTable: MLXArray
  @ModuleInfo(key: "lookup_per_head_norms") var lookupPerHeadNorms: [NativeHy4FlashTorchRMSNorm]
  @ModuleInfo(key: "value_proj") var valueProj: Linear
  @ModuleInfo(key: "key_projs") var keyProjs: [Linear]
  @ModuleInfo(key: "norm_key") var normKey: [NativeHy4FlashTorchRMSNorm]
  @ModuleInfo(key: "norm_query") var normQuery: [NativeHy4FlashTorchRMSNorm]
  @ParameterInfo(key: "unified_pre_gamma") var unifiedPreGamma: MLXArray
  @ParameterInfo(key: "unified_per_hc_scales") var unifiedPerHcScales: [MLXArray]

  private let lock = NSLock()
  private var cachedLookupTable: [Int64]?
  private var cachedMultipliers: [Int64]?
  private var ggufReader: NativeHy4FlashGGUFEngramReader?
  private var inMemoryRows: [Float]?
  private var inMemoryHotCache: Set<Int> = []
  private var localTelemetry = NativeHy4FlashEngramTelemetry()

  init(_ c: NativeHy4FlashContract, engram: NativeHy4FlashContract.Engram, layerIndex: Int, configLayerID: Int) {
    self.layerIndex = layerIndex
    self.configLayerID = configLayerID
    let sizes = engram.headVocabSizesByLayer[layerIndex]
      ?? Array(repeating: max(1, engram.numEmbeddings.first ?? 128), count: (engram.maxNgramSize - 1) * engram.nHeadPerNgram)
    self.headSizes = sizes
    var offsets: [Int] = []
    offsets.reserveCapacity(sizes.count)
    var running = 0
    for s in sizes {
      offsets.append(running)
      running += s
    }
    self.headOffsets = engram.headOffsetsByLayer[layerIndex] ?? offsets
    self.totalRows = running
    self.nHeads = sizes.count
    self.nHeadPerNgram = engram.nHeadPerNgram
    self.maxNgram = engram.maxNgramSize
    self.headDim = engram.headDim
    let eSize = sizes.count * engram.headDim
    self.engramSize = eSize
    self.hiddenSize = c.hiddenSize
    self.hcMult = c.hcMult
    self.fp8 = engram.fp8Embedding
    self.seed = engram.seed
    self.padID = engram.padTokenID
    self.configuredMultipliers = engram.hashMultipliersByLayer[layerIndex]

    self._lookupTable.wrappedValue = MLXArray.zeros([engram.lookupTableSize], dtype: .int32)
    self._lookupPerHeadNorms.wrappedValue = (0..<sizes.count).map { _ in
      NativeHy4FlashTorchRMSNorm(dimensions: engram.headDim)
    }
    self._valueProj.wrappedValue = Linear(eSize, c.hiddenSize, bias: true)
    self._keyProjs.wrappedValue = (0..<c.hcMult).map { _ in
      Linear(eSize, c.hiddenSize, bias: true)
    }
    self._normKey.wrappedValue = (0..<c.hcMult).map { _ in
      NativeHy4FlashTorchRMSNorm(dimensions: c.hiddenSize)
    }
    self._normQuery.wrappedValue = (0..<c.hcMult).map { _ in
      NativeHy4FlashTorchRMSNorm(dimensions: c.hiddenSize)
    }
    self._unifiedPreGamma.wrappedValue = MLXArray.ones([c.hiddenSize])
    self._unifiedPerHcScales.wrappedValue = (0..<c.hcMult).map { _ in
      MLXArray.zeros([c.hiddenSize])
    }

    // For tiny synthetic unit-test models (<= 65,536 total rows) instantiated without a GGUF file on disk,
    // keep a deterministic non-zero row table so forward passes exercise the full Engram gated residual
    // and telemetry pipeline without allocating multi-million-row tables in RAM.
    if running <= 65_536 {
      var synth = [Float](repeating: 0, count: running * engram.headDim)
      for r in 0..<running {
        for d in 0..<engram.headDim {
          synth[r * engram.headDim + d] = sin(Float(r * 31 + d * 7 + configLayerID) * 0.13) * 0.25
        }
      }
      self.inMemoryRows = synth
      self.localTelemetry.mappedTableBytes = UInt64(synth.count * MemoryLayout<Float>.size)
      self.localTelemetry.shardCount = 1
    }
    super.init()
  }

  func attachGGUFReader(_ reader: NativeHy4FlashGGUFEngramReader?) {
    lock.withLock {
      self.ggufReader = reader
    }
  }

  func installInMemoryEmbedding(_ weight: MLXArray) {
    eval(weight)
    let flat = weight.asType(.float32).asArray(Float.self)
    lock.withLock {
      self.inMemoryRows = flat
      self.inMemoryHotCache.removeAll()
      self.localTelemetry.mappedTableBytes = UInt64(flat.count * MemoryLayout<Float>.size)
      self.localTelemetry.shardCount = 1
    }
  }

  func invalidateCachedHashState() {
    lock.withLock {
      cachedLookupTable = nil
      cachedMultipliers = nil
    }
  }

  /// Adopts the checkpoint's exact 1-D `lookup_table` length (e.g. unpadded tokenizer size `120818`
  /// when `vocab_size` is padded to `120832` for matmul alignment) before strict parameter loading.
  func adoptLookupTableShape(_ length: Int, dtype: DType) {
    guard length > 0 else { return }
    if lookupTable.ndim != 1 || lookupTable.dim(0) != length || lookupTable.dtype != dtype {
      _ = try? self.update(
        parameters: ModuleParameters.unflattened(["lookup_table": MLXArray.zeros([length], dtype: dtype)]),
        verify: []
      )
    }
    invalidateCachedHashState()
  }

  var telemetry: NativeHy4FlashEngramTelemetry {
    lock.withLock {
      if let ggufReader { return ggufReader.telemetry }
      return localTelemetry
    }
  }

  private func hashState() -> (table: [Int64], multipliers: [Int64]) {
    if let state = lock.withLock({ () -> ([Int64], [Int64])? in
      guard let t = cachedLookupTable, let m = cachedMultipliers else { return nil }
      return (t, m)
    }) {
      return state
    }
    eval(lookupTable)
    let i32 = lookupTable.asType(.int32).asArray(Int32.self)
    let table = i32.map(Int64.init)
    let mults: [Int64]
    if let configuredMultipliers, configuredMultipliers.count == maxNgram {
      mults = configuredMultipliers
    } else {
      let maxVal = table.max() ?? 0
      let compressedVocab = max(1, maxVal + 1)
      mults = NativeHy4FlashNumPyPCG64.engramMultipliers(
        seed: seed,
        configLayerID: configLayerID,
        compressedVocab: compressedVocab,
        maxNgramSize: maxNgram
      )
    }
    lock.withLock {
      cachedLookupTable = table
      cachedMultipliers = mults
    }
    return (table, mults)
  }

  /// Maps `[B, T, maxNgram]` token IDs to `[B * T * nHeads]` global table row indices.
  func computeRows(ngramTokens: [[[Int64]]]) -> (flatRows: [Int], B: Int, T: Int) {
    let (table, mult) = hashState()
    let n = table.count
    let padCompressed: Int64 = (n > 0 && padID >= 0 && padID < n) ? table[padID] : 0
    let B = ngramTokens.count
    let T = ngramTokens.first?.count ?? 0
    var flatRows: [Int] = []
    flatRows.reserveCapacity(B * T * nHeads)

    for b in 0..<B {
      for t in 0..<T {
        let ngram = ngramTokens[b][t]
        var mixed = [Int64](repeating: 0, count: maxNgram)
        for o in 0..<maxNgram {
          let tok = o < ngram.count ? ngram[o] : Int64(padID)
          let comp: Int64
          if tok >= 0, tok < Int64(n) {
            comp = table[Int(tok)]
          } else {
            comp = padCompressed
          }
          mixed[o] = comp &* mult[o]
        }
        for size in 2...maxNgram {
          var mix = mixed[0]
          for off in 1..<size {
            mix ^= mixed[off]
          }
          let start = (size - 2) * nHeadPerNgram
          for h in 0..<nHeadPerNgram {
            let headIdx = start + h
            let modulus = Int64(headSizes[headIdx])
            let rem = ((mix % modulus) + modulus) % modulus
            let row = Int(rem) + headOffsets[headIdx]
            flatRows.append(row)
          }
        }
      }
    }
    return (flatRows, B, T)
  }

  private func fetchEmbeddings(flatRows: [Int], B: Int, T: Int) throws -> MLXArray {
    if let reader = lock.withLock({ ggufReader }) {
      let (values, _) = try reader.lookup(layerIndex: layerIndex, rows: flatRows)
      return MLXArray(values, [B, T, nHeads, headDim])
    }
    return try lock.withLock {
      guard let inMemoryRows else {
        throw NativeHy4FlashContract.invalid(
          "Hy4-Flash Engram layer \(layerIndex) requires an attached engram-iq4nl.gguf reader; Orvlet refuses to zero-fill Engram tables."
        )
      }
      var gathered = [Float](repeating: 0, count: flatRows.count * headDim)
      let rowByteSize = UInt64(headDim * MemoryLayout<Float>.size)
      for (i, row) in flatRows.enumerated() {
        guard (0..<totalRows).contains(row) else {
          throw NativeHy4FlashContract.invalid(
            "Hy4-Flash Engram row \(row) is out of bounds for layer \(layerIndex) (rows: \(totalRows))."
          )
        }
        let srcBase = row * headDim
        let dstBase = i * headDim
        for d in 0..<headDim {
          gathered[dstBase + d] = inMemoryRows[srcBase + d]
        }
        if inMemoryHotCache.contains(row) {
          localTelemetry.hitCount += 1
        } else {
          inMemoryHotCache.insert(row)
          localTelemetry.missCount += 1
          localTelemetry.bytesRead &+= rowByteSize
        }
        localTelemetry.rowsFetched += 1
      }
      let res = UInt64(inMemoryHotCache.count) * rowByteSize
      localTelemetry.residentBytes = res
      localTelemetry.peakResidentBytes = max(localTelemetry.peakResidentBytes, res)
      return MLXArray(gathered, [B, T, nHeads, headDim])
    }
  }

  func callAsFunction(_ h: MLXArray, flatRows: [Int], keep: MLXArray) throws -> MLXArray {
    let B = h.dim(0), T = h.dim(1)
    var emb = try fetchEmbeddings(flatRows: flatRows, B: B, T: T).asType(h.dtype)
    if fp8 {
      emb = NativeHy4FlashMath.fp8E4M3RoundTrip(emb)
    }
    let normedHeads = (0..<nHeads).map { i in
      lookupPerHeadNorms[i](emb[0..., 0..., i, 0...])
    }
    let flatEmb = stacked(normedHeads, axis: 2).reshaped(B, T, nHeads * headDim)

    let invSqrtHidden = pow(Float(hiddenSize), -0.5)
    var gatesList: [MLXArray] = []
    gatesList.reserveCapacity(hcMult)
    for c in 0..<hcMult {
      let key = normKey[c](keyProjs[c](flatEmb))
      let query = normQuery[c](h[0..., 0..., c, 0...])
      var g = sum((key * query).asType(.float32), axis: -1).asType(h.dtype)
      g = (g.asType(.float32) * invSqrtHidden).asType(h.dtype)
      g = sqrt(maximum(abs(g), MLXArray(Float(1e-6)).asType(g.dtype))) * sign(g)
      gatesList.append(sigmoid(g))
    }
    let gates = stacked(gatesList, axis: 2)[.ellipsis, .newAxis] // [B, T, hcMult, 1]

    let main = unifiedPreGamma.asType(h.dtype) * NativeHy4FlashMath.torchRMSNorm(valueProj(flatEmb), weight: nil)
    let branches = (0..<hcMult).map { c in
      unifiedPerHcScales[c].asType(h.dtype) * main
    }
    let branch = stacked(branches, axis: 2)
    let out = gates * main[0..., 0..., .newAxis, 0...] + branch
    return MLX.where(keep[0..., 0..., .newAxis, .newAxis], out, MLXArray.zeros(like: out))
  }
}

// MARK: - DecoderLayer & DFly2 Speculative Drafter Modules

final class NativeHy4FlashDecoderLayer: Module {
  @ModuleInfo(key: "self_attn") var selfAttn: NativeHy4FlashAttention
  let mlp: UnaryLayer
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: NativeHy4FlashRMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: NativeHy4FlashRMSNorm
  @ModuleInfo(key: "hc_attn_layer") var hcAttnLayer: NativeHy4FlashHCWrap
  @ModuleInfo(key: "hc_mlp_layer") var hcMlpLayer: NativeHy4FlashHCWrap
  @ModuleInfo(key: "engram_layer") var engramLayer: NativeHy4FlashEngramLayer?

  init(_ contract: NativeHy4FlashContract, layerIdx: Int) {
    self._selfAttn.wrappedValue = NativeHy4FlashAttention(contract, layerIdx: layerIdx)
    let isSparse = layerIdx < contract.latentMoE.mlpLayerTypes.count
      ? (contract.latentMoE.mlpLayerTypes[layerIdx] == "sparse")
      : (layerIdx >= contract.latentMoE.firstKDenseReplace)
    if isSparse {
      self.mlp = NativeHy4FlashLatentMoE(contract)
    } else {
      self.mlp = NativeHy4FlashDenseMLP(
        dimensions: contract.hiddenSize,
        hiddenDimensions: contract.intermediateSize,
        rmsNormEps: contract.rmsNormEps,
        residualSublayer: true
      )
    }
    self._inputLayerNorm.wrappedValue = NativeHy4FlashRMSNorm(dimensions: contract.hiddenSize, eps: contract.rmsNormEps)
    self._postAttentionLayerNorm.wrappedValue = NativeHy4FlashRMSNorm(dimensions: contract.hiddenSize, eps: contract.rmsNormEps)
    self._hcAttnLayer.wrappedValue = NativeHy4FlashHCWrap(contract)
    self._hcMlpLayer.wrappedValue = NativeHy4FlashHCWrap(contract)
    if let engram = contract.engram, let pos = engram.layerIDs.firstIndex(of: layerIdx) {
      let configID = pos < engram.configLayerIDs.count ? engram.configLayerIDs[pos] : (layerIdx + 1)
      self._engramLayer.wrappedValue = NativeHy4FlashEngramLayer(
        contract, engram: engram, layerIndex: layerIdx, configLayerID: configID
      )
    }
    super.init()
  }

  func callAsFunction(
    _ h: MLXArray,
    positions: MLXArray,
    cache: KVCache?,
    engramFlatRows: [Int]? = nil,
    engramKeep: MLXArray? = nil
  ) throws -> MLXArray {
    let dt = h.dtype
    var cur = h
    if let engramLayer, let engramFlatRows, let engramKeep {
      cur = cur + (try engramLayer(cur, flatRows: engramFlatRows, keep: engramKeep))
    }
    var res = cur
    let (postAttn, xAttnIn) = hcAttnLayer.hcPre(cur)
    let xAttnOut = selfAttn(inputLayerNorm(xAttnIn), positions: positions, cache: cache)
    cur = (postAttn[.ellipsis, .newAxis] * xAttnOut.asType(.float32)[0..., 0..., .newAxis, 0...] + res.asType(.float32)).asType(dt)
    res = cur
    let (postMlp, xMlpIn) = hcMlpLayer.hcPre(cur)
    let xMlpOut = mlp(postAttentionLayerNorm(xMlpIn))
    return (postMlp[.ellipsis, .newAxis] * xMlpOut.asType(.float32)[0..., 0..., .newAxis, 0...] + res.asType(.float32)).asType(dt)
  }
}

final class NativeHy4FlashModelInner: Module {
  let contract: NativeHy4FlashContract
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  @ModuleInfo(key: "layers") var layers: [NativeHy4FlashDecoderLayer]
  @ModuleInfo(key: "norm") var norm: NativeHy4FlashRMSNorm
  @ModuleInfo(key: "hc_head") var hcHead: NativeHy4FlashHyperHead

  init(_ contract: NativeHy4FlashContract) {
    self.contract = contract
    self._embedTokens.wrappedValue = Embedding(embeddingCount: contract.vocabSize, dimensions: contract.hiddenSize)
    self._layers.wrappedValue = (0..<contract.numHiddenLayers).map {
      NativeHy4FlashDecoderLayer(contract, layerIdx: $0)
    }
    self._norm.wrappedValue = NativeHy4FlashRMSNorm(dimensions: contract.hiddenSize, eps: contract.rmsNormEps)
    self._hcHead.wrappedValue = NativeHy4FlashHyperHead(contract)
    super.init()
  }

  /// Builds `[B, T, maxNgram]` token history for Engram hashing, storing the cumulative prefix on `cache[0]`.
  private func buildNgramTokens(inputs: MLXArray, cache: [KVCache]?) -> (ngrams: [[[Int64]]], keep: MLXArray) {
    let B = inputs.dim(0), T = inputs.dim(1)
    let padID = Int64(contract.engram?.padTokenID ?? 120002)
    let maxNgram = contract.engram?.maxNgramSize ?? 3
    let skipIDs: Set<Int64> = [
      Int64(contract.imageTokenID),
      Int64(contract.videoTokenID),
      padID,
    ]
    eval(inputs)
    let rawTokens = inputs.asType(.int64).asArray(Int64.self)
    let offset = cache?.first?.offset ?? 0
    let hyCache0 = cache?.first as? NativeHy4FlashKVCache

    var fullHistory: [[Int64]] = []
    fullHistory.reserveCapacity(B)
    var keepFlat: [Bool] = []
    keepFlat.reserveCapacity(B * T)

    for b in 0..<B {
      let existing: [Int64]
      if let hist = hyCache0?.hyTokens, b < hist.count, offset > 0 {
        existing = Array(hist[b].prefix(offset))
      } else {
        existing = []
      }
      var rowTokens: [Int64] = []
      rowTokens.reserveCapacity(T)
      for t in 0..<T {
        let tok = rawTokens[b * T + t]
        rowTokens.append(tok)
        keepFlat.append(!skipIDs.contains(tok))
      }
      fullHistory.append(existing + rowTokens)
    }
    if let hyCache0 {
      hyCache0.hyTokens = fullHistory
    }

    var ngrams: [[[Int64]]] = []
    ngrams.reserveCapacity(B)
    for b in 0..<B {
      let full = fullHistory[b]
      let base = full.count - T
      var bNgrams = Array(
        repeating: Array(repeating: padID, count: maxNgram),
        count: T
      )
      for o in 0..<maxNgram {
        for t in 0..<T {
          let p = base + t - o
          if p >= 0, p < full.count {
            bNgrams[t][o] = full[p]
          }
        }
      }
      ngrams.append(bNgrams)
    }
    return (ngrams, MLXArray(keepFlat, [B, T]))
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]? = nil) throws -> MLXArray {
    let B = inputs.dim(0), T = inputs.dim(1)
    let offset = cache?.first?.offset ?? 0
    let positions = MLXArray((offset..<(offset + T)).map(Int32.init))

    var engramRowsByLayer: [Int: [Int]] = [:]
    var engramKeep: MLXArray?
    if contract.engram != nil, layers.contains(where: { $0.engramLayer != nil }) {
      let (ngrams, keep) = buildNgramTokens(inputs: inputs, cache: cache)
      engramKeep = keep
      for (i, layer) in layers.enumerated() {
        if let engramLayer = layer.engramLayer {
          engramRowsByLayer[i] = engramLayer.computeRows(ngramTokens: ngrams).flatRows
        }
      }
    }

    let x = embedTokens(inputs)
    var h = broadcast(x[0..., 0..., .newAxis, 0...], to: [B, T, contract.hcMult, contract.hiddenSize])
    for (index, layer) in layers.enumerated() {
      h = try layer(
        h,
        positions: positions,
        cache: cache?[index],
        engramFlatRows: engramRowsByLayer[index],
        engramKeep: engramKeep
      )
    }
    return norm(hcHead(h))
  }
}

final class NativeHy4FlashModel: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let contract: NativeHy4FlashContract
  let vocabularySize: Int
  let kvHeads: [Int]
  let model: NativeHy4FlashModelInner
  @ModuleInfo(key: "lm_head") var lmHead: Linear?
  private var quantizationApplied = false
  private var attachedGGUFEngramReader: NativeHy4FlashGGUFEngramReader?

  var loraLayers: [Module] { model.layers }

  init(_ contract: NativeHy4FlashContract, engramReader: NativeHy4FlashGGUFEngramReader? = nil) {
    self.contract = contract
    self.vocabularySize = contract.vocabSize
    self.kvHeads = Array(repeating: 1, count: contract.numHiddenLayers)
    self.model = NativeHy4FlashModelInner(contract)
    if !contract.tieWordEmbeddings {
      self._lmHead.wrappedValue = Linear(contract.hiddenSize, contract.vocabSize, bias: false)
    }
    super.init()
    if let engramReader {
      attachEngramReader(engramReader)
    } else if let prepared = NativeHy4FlashPreflight.prepared?.engramReader {
      attachEngramReader(prepared)
    }
  }

  func attachEngramReader(_ reader: NativeHy4FlashGGUFEngramReader?) {
    self.attachedGGUFEngramReader = reader
    for layer in model.layers {
      layer.engramLayer?.attachGGUFReader(reader)
    }
  }

  /// Aggregated Engram paging telemetry across the attached GGUF container reader or active Engram layers.
  var engramTelemetry: NativeHy4FlashEngramTelemetry {
    if let attachedGGUFEngramReader {
      return attachedGGUFEngramReader.telemetry
    }
    var merged = NativeHy4FlashEngramTelemetry()
    for layer in model.layers {
      guard let t = layer.engramLayer?.telemetry else { continue }
      merged.prefetchedBytes &+= t.prefetchedBytes
      merged.hitCount += t.hitCount
      merged.missCount += t.missCount
      merged.residentBytes &+= t.residentBytes
      merged.peakResidentBytes &+= t.peakResidentBytes
      merged.mappedTableBytes &+= t.mappedTableBytes
      merged.shardCount += t.shardCount
      merged.rowsFetched += t.rowsFetched
      merged.bytesRead &+= t.bytesRead
      merged.stalls += t.stalls
      merged.stallSeconds += t.stallSeconds
    }
    return merged
  }

  func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0..<contract.numHiddenLayers).map { _ in NativeHy4FlashKVCache() }
  }

  /// Applies mixed per-layer affine and 2-bit `q2_0` (`PackedExperts`) quantization from `contract.quantization`
  /// and/or incoming weight `.scales` keys.
  func applyContractQuantization(weights: [String: MLXArray]? = nil) {
    if let quant = contract.quantization, !quantizationApplied {
      for q2Layer in quant.q2LayerIndices where q2Layer < model.layers.count {
        if let moe = model.layers[q2Layer].mlp as? NativeHy4FlashLatentMoE {
          moe.installQ2Experts()
        }
      }
      let q2Set = Set(quant.q2LayerIndices)
      MLXNN.quantize(model: self) { path, module in
        if path.contains(".mlp.switch_mlp.") {
          for q2Layer in q2Set where path.hasPrefix("model.layers.\(q2Layer).mlp.switch_mlp.") {
            return nil
          }
        }
        if let weights {
          guard weights["\(path).scales"] != nil else { return nil }
        }
        if let opt = quant.option(for: path) {
          switch opt {
          case .skip:
            return nil
          case .quantize(let spec):
            guard spec.mode == "affine" else { return nil }
            return (spec.groupSize, spec.bits, .affine)
          }
        }
        if weights != nil {
          return (quant.defaultSpec.groupSize, quant.defaultSpec.bits, .affine)
        }
        return nil
      }
      if weights != nil {
        quantizationApplied = true
      }
    } else if let weights, let quant = contract.quantization {
      let q2Set = Set(quant.q2LayerIndices)
      MLXNN.quantize(model: self) { path, module in
        if module is Quantized || module is NativeHy4FlashQ2SwitchLinear { return nil }
        for q2Layer in q2Set where path.hasPrefix("model.layers.\(q2Layer).mlp.switch_mlp.") {
          return nil
        }
        guard weights["\(path).scales"] != nil else { return nil }
        if let spec = quant.effectiveSpec(for: path), spec.mode == "affine" {
          return (spec.groupSize, spec.bits, .affine)
        }
        return nil
      }
    }
  }

  private func lmHeadFP32(_ h: MLXArray) -> MLXArray {
    let hf = h.asType(.float32)
    guard let headModule = lmHead else {
      if let qEmbed = model.embedTokens as? QuantizedEmbedding {
        return MLX.quantizedMM(
          hf,
          qEmbed.weight,
          scales: qEmbed.scales.asType(.float32),
          biases: qEmbed.biases?.asType(.float32),
          transpose: true,
          groupSize: qEmbed.groupSize,
          bits: qEmbed.bits,
          mode: qEmbed.mode
        )
      }
      return matmul(hf, model.embedTokens.weight.asType(.float32).T)
    }
    if let qLinear = headModule as? QuantizedLinear {
      return MLX.quantizedMM(
        hf,
        qLinear.weight,
        scales: qLinear.scales.asType(.float32),
        biases: qLinear.biases?.asType(.float32),
        transpose: true,
        groupSize: qLinear.groupSize,
        bits: qLinear.bits,
        mode: qLinear.mode
      )
    }
    return matmul(hf, headModule.weight.asType(.float32).T)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    do {
      let hidden = try model(inputs, cache: cache)
      return lmHeadFP32(hidden)
    } catch {
      preconditionFailure("NativeHy4FlashModel forward failed: \(error.localizedDescription)")
    }
  }

  /// Strict forward method throwing `CoreFailure` when an SSD-offloaded Engram lookup fails.
  func forwardThrowing(_ inputs: MLXArray, cache: [KVCache]?) throws -> MLXArray {
    let hidden = try model(inputs, cache: cache)
    return lmHeadFP32(hidden)
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var result = weights
    let unflattened = ModuleParameters.unflattened(weights)
    if let lm = unflattened["language_model"] {
      result = Dictionary(uniqueKeysWithValues: lm.flattened())
    }

    // Intercept any in-memory `multi_head_embedding.embedding.weight` tensors and install them into
    // the corresponding `EngramLayer` while preserving all `model.layers.<L>.engram_layer.*` parameters!
    for layerIdx in 0..<contract.numHiddenLayers {
      let embKey = "model.layers.\(layerIdx).engram_layer.multi_head_embedding.embedding.weight"
      if let embWeight = result.removeValue(forKey: embKey) {
        model.layers[layerIdx].engramLayer?.installInMemoryEmbedding(embWeight)
      }
      if let lookupWeight = result["model.layers.\(layerIdx).engram_layer.lookup_table"] {
        if lookupWeight.ndim == 1, lookupWeight.dim(0) > 0 {
          model.layers[layerIdx].engramLayer?.adoptLookupTableShape(lookupWeight.dim(0), dtype: lookupWeight.dtype)
        } else {
          model.layers[layerIdx].engramLayer?.invalidateCachedHashState()
        }
      }
    }

    result = result.filter { key, _ in
      !key.contains("rotary_emb.inv_freq")
        && !key.hasPrefix("vit.")
        && !key.hasPrefix("dfly.")
        && !key.hasPrefix("model.dfly_layers.")
        && !key.hasPrefix("engram.")
        && (!contract.tieWordEmbeddings || !key.hasPrefix("lm_head."))
    }

    // Stack unfused per-expert weights into SwitchGLU banks when present.
    let numExperts = contract.latentMoE.numExperts
    for layer in 0..<contract.numHiddenLayers {
      let prefix = "model.layers.\(layer).mlp."
      for proj in ["gate_proj", "up_proj", "down_proj"] {
        for suffix in ["weight", "scales", "biases"] {
          let firstKey = "\(prefix)experts.0.\(proj).\(suffix)"
          guard result[firstKey] != nil else { continue }
          var stacked: [MLXArray] = []
          stacked.reserveCapacity(numExperts)
          for expert in 0..<numExperts {
            let key = "\(prefix)experts.\(expert).\(proj).\(suffix)"
            if let tensor = result.removeValue(forKey: key) {
              stacked.append(tensor)
            }
          }
          if stacked.count == numExperts {
            result["\(prefix)switch_mlp.\(proj).\(suffix)"] = MLX.stacked(stacked, axis: 0)
          }
        }
      }
    }

    applyContractQuantization(weights: result)
    return result
  }
}

// MARK: - MLX Architecture Registration & Directory Preflight

struct NativeHy4FlashPreparedBundle: Sendable {
  let configurationDigest: String
  let directory: URL
  let contract: NativeHy4FlashContract
  let engramReader: NativeHy4FlashGGUFEngramReader?

  static func digest(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }
}

/// Lightweight `UserInputProcessor` for `NativeHy4FlashModel` loads when `NativeHy4FlashPreflight`
/// bypasses `MLXLMCommon.BaseConfiguration` for `q2_0` expert packs.
private struct NativeHy4FlashUserInputProcessor: UserInputProcessor {
  let tokenizer: any Tokenizer
  let configuration: ModelConfiguration
  let messageGenerator: any MessageGenerator

  func prepare(input: UserInput) throws -> LMInput {
    let messages = messageGenerator.generate(from: input)
    do {
      let promptTokens = try tokenizer.applyChatTemplate(
        messages: messages,
        tools: input.tools,
        additionalContext: input.additionalContext
      )
      return LMInput(tokens: MLXArray(promptTokens))
    } catch TokenizerError.missingChatTemplate {
      let prompt = messages
        .compactMap { $0["content"] as? String }
        .joined(separator: "\n\n")
      return LMInput(tokens: MLXArray(tokenizer.encode(text: prompt)))
    }
  }
}

enum NativeHy4FlashPreflight {
  @TaskLocal static var prepared: NativeHy4FlashPreparedBundle?

  private static func resolveSafetensorURLs(in directory: URL) throws -> [URL] {
    let indexURL = directory.appendingPathComponent("model.safetensors.index.json")
    if let data = try? Data(contentsOf: indexURL),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let weightMap = root["weight_map"] as? [String: String]
    {
      let shards = Set(weightMap.values).filter { NativeSafetensorsIndex.isSafeShardPath($0) }.sorted()
      if !shards.isEmpty {
        return shards.map { directory.appendingPathComponent($0) }
      }
    }
    let names = ((try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? [])
      .filter { $0.hasSuffix(".safetensors") }
      .sorted()
    return names.map { directory.appendingPathComponent($0) }
  }

  static func inspect(directory: URL) throws -> NativeHy4FlashPreparedBundle? {
    let configURL = directory.appendingPathComponent("config.json")
    guard let data = try? Data(contentsOf: configURL), data.count <= 16 * 1024 * 1024,
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let rawType = root["model_type"] as? String,
      NativeHy4FlashContract.isHy4FlashModelType(rawType)
    else {
      return nil
    }
    let contract = try NativeHy4FlashContract.decode(data)

    // Verify conversion_hy4_gsq.json if present in the directory.
    let conversionURL = directory.appendingPathComponent("conversion_hy4_gsq.json")
    if FileManager.default.fileExists(atPath: conversionURL.path) {
      let convData = try Data(contentsOf: conversionURL)
      _ = try NativeHy4FlashConversionManifest.decode(convData)
    }

    var engramReader: NativeHy4FlashGGUFEngramReader?
    if let engram = contract.engram {
      let receiptURL = directory.appendingPathComponent("engram-complete.json")
      if !engram.ggufTablesByLayer.isEmpty || FileManager.default.fileExists(atPath: receiptURL.path) {
        let ggufFileName = engram.ggufTablesByLayer.values.first?.file ?? "engram-iq4nl.gguf"
        let ggufURL = directory.appendingPathComponent(ggufFileName)
        engramReader = try NativeHy4FlashGGUFEngramReader(ggufURL: ggufURL, receiptURL: receiptURL)
      }
    }

    return NativeHy4FlashPreparedBundle(
      configurationDigest: NativeHy4FlashPreparedBundle.digest(data),
      directory: directory,
      contract: contract,
      engramReader: engramReader
    )
  }

  /// Loads a `hy_v4_flash` / `hy4_flash` container directly when the checkpoint declares `q2_0`
  /// expert planes or SSD-offloaded `engram-iq4nl.gguf` tables, avoiding `MLXLMCommon.BaseConfiguration`'s
  /// affine-only `QuantizationMode` parser while honoring `LLMModelFactory.orvletWeightLoading`.
  static func loadIfApplicable(_ selected: LocalMLXModel) async throws -> ModelContainer? {
    guard let bundle = try inspect(directory: selected.directory) else { return nil }
    return try await $prepared.withValue(bundle) {
      let resolved = selected.loadConfiguration.resolved
      let modelDirectory = selected.directory
      let hy4Model = NativeHy4FlashModel(bundle.contract, engramReader: bundle.engramReader)
      let tokenizerLoader = NativeMLXTokenizerLoader(
        templates: selected.chatTemplate?.sources,
        isolated: selected.chatTemplate?.custom == true
      )
      async let tokenizerTask = tokenizerLoader.load(from: modelDirectory)

      let weightURLs = try resolveSafetensorURLs(in: modelDirectory)
      let skipPredicate = OrvletSkippedWeights.predicate(for: modelDirectory)
      if let customLoading = LLMModelFactory.orvletWeightLoading {
        try await customLoading.load(hy4Model, weightURLs, nil)
      } else {
        var weights: [String: MLXArray] = [:]
        var metadata: [String: String] = [:]
        for url in weightURLs {
          let (arrays, fileMetadata) = try loadArraysAndMetadata(url: url, stream: .gpu)
          for (key, value) in arrays {
            if skipPredicate?(key) == true { continue }
            weights[key] = value
          }
          metadata.merge(fileMetadata) { _, new in new }
        }
        weights = hy4Model.sanitize(weights: weights, metadata: metadata)
        try hy4Model.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
        weights = [:]
        try hy4Model.prepare()
        eval(hy4Model)
      }

      let tokenizer = try await tokenizerTask
      var eosTokenIds = resolved.eosTokenIds
      let configObj = (try? JSONSerialization.jsonObject(with: Data(contentsOf: modelDirectory.appendingPathComponent("config.json")))) as? [String: Any]
      let textObj = (configObj?["text_config"] as? [String: Any]) ?? configObj
      if let eos = textObj?["eos_token_id"] as? Int {
        eosTokenIds.insert(eos)
      } else if let eosArr = textObj?["eos_token_id"] as? [Int] {
        eosTokenIds.formUnion(eosArr)
      }
      if let genData = try? Data(contentsOf: modelDirectory.appendingPathComponent("generation_config.json")),
        let genObj = (try? JSONSerialization.jsonObject(with: genData)) as? [String: Any]
      {
        if let eos = genObj["eos_token_id"] as? Int {
          eosTokenIds = [eos]
        } else if let eosArr = genObj["eos_token_id"] as? [Int] {
          eosTokenIds = Set(eosArr)
        }
      }

      let modelConfig = ModelConfiguration(
        directory: modelDirectory,
        tokenizerSource: nil,
        defaultPrompt: resolved.defaultPrompt,
        extraEOSTokens: resolved.extraEOSTokens,
        stopStrings: resolved.stopStrings,
        eosTokenIds: eosTokenIds,
        toolCallFormat: resolved.toolCallFormat,
        reasoningConfig: resolved.reasoningConfig ?? .thinkTagsWithEnableThinking,
        messageGenerator: resolved.messageGenerator
      )
      let messageGenerator: any MessageGenerator =
        resolved.messageGenerator ?? hy4Model.messageGenerator(tokenizer: tokenizer)
      let processor = NativeHy4FlashUserInputProcessor(
        tokenizer: tokenizer,
        configuration: modelConfig,
        messageGenerator: messageGenerator
      )
      return ModelContainer(
        context: ModelContext(
          configuration: modelConfig,
          model: hy4Model,
          processor: processor,
          tokenizer: tokenizer
        )
      )
    }
  }
}

enum NativeHy4FlashArchitectureRegistration {
  private static let registration = Task {
    for modelType in NativeHy4FlashContract.supportedModelTypes.sorted() {
      if await !LLMTypeRegistry.shared.contains(modelType) {
        await LLMTypeRegistry.shared.registerModelType(modelType) { data in
          let contract = try NativeHy4FlashContract.decode(data)
          return NativeHy4FlashModel(contract, engramReader: NativeHy4FlashPreflight.prepared?.engramReader)
        }
      }
    }
    ChatConventionsRegistry.shared.register(Hy4FlashConventionsResolver())
  }

  static func register() async {
    await registration.value
  }
}

private struct Hy4FlashConventionsResolver: ChatConventionsResolving {
  func reasoningConfig(modelId: String, modelType: String) -> ReasoningConfig? {
    NativeHy4FlashContract.isHy4FlashModelType(modelType) ? .thinkTagsWithEnableThinking : nil
  }
}

// MARK: - Synthetic End-to-End LatentMoE + Engram + DFly Speculative Runner

/// Small deterministic synthetic Hy4-Flash model exercising LatentMoE routing, memory-mapped
/// SSD-staged Engram tables, rollback-capable KV cache, and lossless DFly speculative verification.
final class NativeHy4FlashSyntheticModel {
  struct Config: Sendable {
    var vocabulary = 64
    var hidden = 32
    var heads = 2
    var layers = 2
    var latentDim = 16
    var numExperts = 4
    var expertsPerToken = 2
    var moeIntermediate = 24
    var engramLayers: [Int] = [0, 1]
    var engramRows = 127
    var engramHeads = 2
    var engramHeadDim = 8
    var maxNgram = 3
    var compressedVocabulary = 16
    var dflyBlockSize = 4
  }

  struct Expert {
    let gate: MLXArray
    let up: MLXArray
    let down: MLXArray
  }

  struct Layer {
    let q: MLXArray, k: MLXArray, v: MLXArray, o: MLXArray
    let router: MLXArray
    let latentDown: MLXArray
    let latentUp: MLXArray
    let experts: [Expert]
    let sharedGate: MLXArray, sharedUp: MLXArray, sharedDown: MLXArray
  }

  final class Cache {
    var keys: [MLXArray?]
    var values: [MLXArray?]
    var tokens: [Int] = []

    init(layers: Int) {
      keys = Array(repeating: nil, count: layers)
      values = Array(repeating: nil, count: layers)
    }

    func truncate(toTokenCount count: Int) {
      precondition(count >= 0 && count <= tokens.count)
      if count == tokens.count { return }
      tokens.removeSubrange(count..<tokens.count)
      for i in 0..<keys.count {
        if count == 0 {
          keys[i] = nil
          values[i] = nil
        } else {
          keys[i] = keys[i].map { $0[0..<count] }
          values[i] = values[i].map { $0[0..<count] }
        }
      }
    }
  }

  let config: Config
  let embedding: MLXArray
  let layers: [Layer]
  let head: MLXArray
  let engramProjection: [Int: MLXArray]
  let engramGate: [Int: MLXArray]
  let tables: [Int: [NativeHy4FlashEngramTable]]
  let hasher: NativeEngramHasher
  /// Test control: false reads row 0 for every position so tests can verify Engram hashing affects output.
  var hashed = true

  init(config: Config = Config(), tableDirectory: URL, seed: UInt64 = 4040) throws {
    self.config = config
    var key = MLXRandom.key(seed)
    func next(_ shape: [Int], scale: Float = 0.2) -> MLXArray {
      let parts = MLXRandom.split(key: key)
      key = parts.0
      return MLXRandom.normal(shape, key: parts.1) * scale
    }

    let d = config.hidden
    let l = config.latentDim
    let m = config.moeIntermediate
    embedding = next([config.vocabulary, d], scale: 1.0)
    layers = (0..<config.layers).map { _ in
      let experts = (0..<config.numExperts).map { _ in
        Expert(gate: next([l, m]), up: next([l, m]), down: next([m, l]))
      }
      return Layer(
        q: next([d, d]), k: next([d, d]), v: next([d, d]), o: next([d, d]),
        router: next([d, config.numExperts]),
        latentDown: next([d, l]),
        latentUp: next([l, d]),
        experts: experts,
        sharedGate: next([d, m]), sharedUp: next([d, m]), sharedDown: next([m, d])
      )
    }
    head = next([d, config.vocabulary], scale: 0.5)

    let engramWidth = config.engramHeads * (config.maxNgram - 1) * config.engramHeadDim
    var proj: [Int: MLXArray] = [:]
    var gate: [Int: MLXArray] = [:]
    var mapped: [Int: [NativeHy4FlashEngramTable]] = [:]
    try FileManager.default.createDirectory(at: tableDirectory, withIntermediateDirectories: true)
    for layerID in config.engramLayers {
      proj[layerID] = next([engramWidth, d], scale: 0.35)
      gate[layerID] = next([d, d], scale: 0.25)
      var headTables: [NativeHy4FlashEngramTable] = []
      for h in 0..<config.engramHeads {
        let url = tableDirectory.appendingPathComponent("engram-\(layerID)-\(h).f32")
        let values = next([config.engramRows, config.engramHeadDim], scale: 1.0)
        eval(values)
        try values.asArray(Float.self).withUnsafeBufferPointer { Data(buffer: $0) }.write(to: url)
        headTables.append(try NativeHy4FlashEngramTable(
          url: url, layerID: layerID, head: h, rows: config.engramRows, dimension: config.engramHeadDim
        ))
      }
      mapped[layerID] = headTables
    }
    self.engramProjection = proj
    self.engramGate = gate
    self.tables = mapped
    let compressed = (0..<config.vocabulary).map { Int32($0 % config.compressedVocabulary) }
    self.hasher = NativeEngramHasher(
      compressed: compressed,
      numEmbeddings: config.engramRows,
      maxNgramSize: config.maxNgram,
      heads: config.engramHeads,
      padTokenID: 0
    )
  }

  func newCache() -> Cache { Cache(layers: config.layers) }

  private func rmsNorm(_ x: MLXArray) -> MLXArray {
    x * rsqrt((x * x).mean(axis: -1, keepDims: true) + 1e-6)
  }

  private func linear(_ x: MLXArray, _ w: MLXArray) -> MLXArray {
    (x[.ellipsis, .newAxis] * w).sum(axis: -2)
  }

  private func attention(_ q: MLXArray, _ k: MLXArray, _ v: MLXArray, queryPositions: [Int]) -> MLXArray {
    let heads = config.heads, dh = config.hidden / heads
    let tq = q.dim(0), tk = k.dim(0)
    let qh = q.reshaped(tq, heads, dh).transposed(1, 0, 2)
    let kh = k.reshaped(tk, heads, dh).transposed(1, 0, 2)
    let vh = v.reshaped(tk, heads, dh).transposed(1, 0, 2)
    var scores = (qh[0..., 0..., .newAxis, 0...] * kh[0..., .newAxis, 0..., 0...]).sum(axis: -1) / sqrt(Float(dh))
    let positions = MLXArray(queryPositions.map(Int32.init)).reshaped(tq, 1)
    let keyPositions = MLXArray((0..<tk).map(Int32.init)).reshaped(1, tk)
    let mask = keyPositions .<= positions
    scores = MLX.where(mask.reshaped(1, tq, tk), scores, MLXArray(-Float.infinity))
    let weights = softmax(scores, axis: -1)
    let attended = (weights[0..., 0..., 0..., .newAxis] * vh[0..., .newAxis, 0..., 0...]).sum(axis: -2)
    return attended.transposed(1, 0, 2).reshaped(tq, heads * dh)
  }

  private func latentMoE(_ layer: Layer, _ x: MLXArray) -> MLXArray {
    let h = rmsNorm(x)
    let probs = softmax(linear(h, layer.router), axis: -1)
    let k = min(max(1, config.expertsPerToken), config.numExperts)
    let topIndices = argPartition(probs * (-1), kth: k - 1, axis: -1)[0..., ..<k]
    let topScores = takeAlong(probs, topIndices, axis: -1)
    let normScores = topScores / MLX.maximum(topScores.sum(axis: -1, keepDims: true), MLXArray(Float(1e-20)))
    let latent = linear(h, layer.latentDown)

    var expertOutputs: [MLXArray] = []
    expertOutputs.reserveCapacity(config.numExperts)
    for expert in layer.experts {
      let gated = silu(linear(latent, expert.gate)) * linear(latent, expert.up)
      expertOutputs.append(linear(gated, expert.down))
    }
    let stacked = MLX.stacked(expertOutputs, axis: 1)
    let gathered = takeAlong(stacked, topIndices[.ellipsis, .newAxis], axis: 1)
    let routedLatent = (gathered * normScores[.ellipsis, .newAxis]).sum(axis: 1)
    let routed = linear(routedLatent, layer.latentUp)
    let shared = linear(silu(linear(h, layer.sharedGate)) * linear(h, layer.sharedUp), layer.sharedDown)
    return routed + shared
  }

  func prefetchEngram(tokens: [Int], positions: Range<Int>, prefetcher: NativeHy4FlashEngramPrefetcher) throws {
    guard hashed else { return }
    let rows = hasher.rows(tokens: tokens, positions: positions)
    for layerID in config.engramLayers {
      for (h, table) in (tables[layerID] ?? []).enumerated() {
        try prefetcher.prefetch(key: layerID * 1000 + h, table: table, rows: rows.flatMap { $0[h] })
      }
    }
  }

  private func engram(
    layerID: Int, tokens: [Int], positions: Range<Int>, prefetcher: NativeHy4FlashEngramPrefetcher
  ) throws -> MLXArray? {
    guard let headTables = tables[layerID], let projection = engramProjection[layerID] else { return nil }
    let rows = hashed
      ? hasher.rows(tokens: tokens, positions: positions)
      : positions.map { _ in (0..<config.engramHeads).map { _ in Array(repeating: 0, count: config.maxNgram - 1) } }
    var perHead: [MLXArray] = []
    perHead.reserveCapacity(headTables.count)
    for (h, table) in headTables.enumerated() {
      let flat = rows.flatMap { $0[h] }
      let gathered = try prefetcher.gather(key: layerID * 1000 + h, table: table, rows: flat)
      perHead.append(gathered.reshaped(positions.count, (config.maxNgram - 1) * config.engramHeadDim))
    }
    return linear(concatenated(perHead, axis: 1), projection)
  }

  func forwardAllLogits(
    _ newTokens: [Int], cache: Cache, prefetcher: NativeHy4FlashEngramPrefetcher
  ) throws -> MLXArray {
    let start = cache.tokens.count
    cache.tokens += newTokens
    let positions = start..<cache.tokens.count
    try prefetchEngram(tokens: cache.tokens, positions: positions, prefetcher: prefetcher)
    var x = embedding[MLXArray(newTokens.map(Int32.init))]
    for (index, layer) in layers.enumerated() {
      let h = rmsNorm(x)
      let k = linear(h, layer.k)
      let v = linear(h, layer.v)
      let keys = cache.keys[index].map { concatenated([$0, k], axis: 0) } ?? k
      let values = cache.values[index].map { concatenated([$0, v], axis: 0) } ?? v
      cache.keys[index] = keys
      cache.values[index] = values
      x = x + linear(attention(linear(h, layer.q), keys, values, queryPositions: Array(positions)), layer.o)
      if let memory = try engram(layerID: index, tokens: cache.tokens, positions: positions, prefetcher: prefetcher),
        let gate = engramGate[index]
      {
        x = x + sigmoid(linear(rmsNorm(x), gate)) * memory
      }
      x = x + latentMoE(layer, x)
    }
    return linear(rmsNorm(x), head)
  }

  func forward(_ newTokens: [Int], cache: Cache, prefetcher: NativeHy4FlashEngramPrefetcher) throws -> MLXArray {
    let all = try forwardAllLogits(newTokens, cache: cache, prefetcher: prefetcher)
    return all[(all.dim(0) - 1)...]
  }
}

struct NativeHy4FlashDFlyResult: Equatable, Sendable {
  let tokens: [Int]
  let rounds: Int
  let proposedTokens: Int
  let acceptedTokens: Int
  let rejectedTokens: Int
  let targetCalls: Int
  let engramTelemetry: NativeHy4FlashEngramTelemetry
}

/// Lossless greedy (temperature 0) DFly speculative verifier over `NativeHy4FlashSyntheticModel`.
enum NativeHy4FlashDFlySpeculator {
  static func argmaxToken(_ logitsRow: MLXArray) -> Int {
    let values = logitsRow.asType(.float32).asArray(Float.self)
    var bestIndex = 0
    var bestValue = -Float.infinity
    for (idx, value) in values.enumerated() where value > bestValue {
      bestValue = value
      bestIndex = idx
    }
    return bestIndex
  }

  static func generatePlainGreedy(
    model: NativeHy4FlashSyntheticModel,
    prompt: [Int],
    maxNewTokens: Int,
    prefetcher: NativeHy4FlashEngramPrefetcher
  ) throws -> [Int] {
    guard !prompt.isEmpty, maxNewTokens > 0 else { return [] }
    let cache = model.newCache()
    var logits = try model.forward(prompt, cache: cache, prefetcher: prefetcher)
    eval(logits)
    var generated: [Int] = []
    generated.reserveCapacity(maxNewTokens)
    var nextToken = argmaxToken(logits[0])
    generated.append(nextToken)
    while generated.count < maxNewTokens {
      logits = try model.forward([nextToken], cache: cache, prefetcher: prefetcher)
      eval(logits)
      nextToken = argmaxToken(logits[0])
      generated.append(nextToken)
    }
    return generated
  }

  static func generateDFlyGreedy(
    model: NativeHy4FlashSyntheticModel,
    prompt: [Int],
    maxNewTokens: Int,
    blockSize: Int,
    prefetcher: NativeHy4FlashEngramPrefetcher,
    proposeBlock: (_ prefix: [Int], _ count: Int) throws -> [Int]
  ) throws -> NativeHy4FlashDFlyResult {
    guard !prompt.isEmpty, maxNewTokens > 0 else {
      return NativeHy4FlashDFlyResult(
        tokens: [], rounds: 0, proposedTokens: 0, acceptedTokens: 0, rejectedTokens: 0,
        targetCalls: 0, engramTelemetry: prefetcher.telemetry
      )
    }
    let effectiveBlock = max(1, blockSize)
    let cache = model.newCache()
    let prefillLogits = try model.forward(prompt, cache: cache, prefetcher: prefetcher)
    eval(prefillLogits)
    var targetCalls = 1
    var generated: [Int] = [argmaxToken(prefillLogits[0])]
    var rounds = 0
    var proposedTotal = 0
    var acceptedTotal = 0
    var rejectedTotal = 0

    while generated.count < maxNewTokens {
      let remaining = maxNewTokens - generated.count
      let draftCount = min(effectiveBlock, remaining)
      let currentToken = generated.last!
      let prefix = prompt + generated
      let rawDraft = try proposeBlock(prefix, draftCount)
      let draft = Array(rawDraft.prefix(draftCount))
      if draft.isEmpty {
        let stepLogits = try model.forward([currentToken], cache: cache, prefetcher: prefetcher)
        eval(stepLogits)
        targetCalls += 1
        generated.append(argmaxToken(stepLogits[0]))
        continue
      }

      rounds += 1
      proposedTotal += draft.count
      let baseCacheTokens = cache.tokens.count
      let verifyInput = [currentToken] + draft
      let verifyLogits = try model.forwardAllLogits(verifyInput, cache: cache, prefetcher: prefetcher)
      eval(verifyLogits)
      targetCalls += 1

      var matched = 0
      var correction: Int?
      for i in 0..<draft.count {
        let targetChoice = argmaxToken(verifyLogits[i])
        if targetChoice == draft[i] {
          matched += 1
        } else {
          correction = targetChoice
          break
        }
      }

      acceptedTotal += matched
      rejectedTotal += (draft.count - matched)

      if let correction {
        cache.truncate(toTokenCount: baseCacheTokens + 1 + matched)
        generated.append(contentsOf: draft.prefix(matched))
        if generated.count < maxNewTokens {
          generated.append(correction)
        }
      } else {
        generated.append(contentsOf: draft)
        if generated.count < maxNewTokens {
          let bonus = argmaxToken(verifyLogits[draft.count])
          generated.append(bonus)
        }
      }
    }

    return NativeHy4FlashDFlyResult(
      tokens: Array(generated.prefix(maxNewTokens)),
      rounds: rounds,
      proposedTokens: proposedTotal,
      acceptedTokens: acceptedTotal,
      rejectedTokens: rejectedTotal,
      targetCalls: targetCalls,
      engramTelemetry: prefetcher.telemetry
    )
  }
}

// MARK: - Catalog & License Metadata Helper

enum NativeHy4FlashCatalog {
  static let repository = "tencent/Hy4-flash"
  static let mlxRepository = "nace-ai/Hy4-flash-MLX-3.1bit"
  static let license: HubLicense = HubLicense.classify(
    id: "tencent-hy-license",
    name: "Tencent Hy License",
    link: "https://huggingface.co/tencent/Hy4-flash"
  )
}
