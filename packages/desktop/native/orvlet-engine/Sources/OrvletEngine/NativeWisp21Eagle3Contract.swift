// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLXLMCommon

// MARK: - Wisp-2.1 (`wisp_qwen2_eagle3_v2`) Bundle Contract

/// Validated Wisp-2.1 EAGLE-3 v2 bundle contract (`mtp_config.json` + `mtp_eagle3.safetensors` +
/// `d2t.npy` + `t2d.npy` + `config.json`; `specs/orvlet-engine-wisp21-eagle3.md`).
///
/// Supports both `Wisp-2.1-1.5B-Pro-MLX` (28 layers, `tap_layers: [2, 13, 27]`, `H = 1536`) and
/// `Wisp-2.1-0.5B-Fast-MLX` (24 layers, `tap_layers: [2, 11, 23]`, `H = 896`), as well as any
/// schema-compliant Pure-FA Qwen2 EAGLE-3 v2 bundle. Fails closed on any schema mismatch,
/// digest mismatch, non-bijective vocabulary map, missing Qwen2.5 stop token, or unexpected
/// sidecar tensor.
struct NativeWisp21Eagle3Contract: Sendable, Equatable {
  static let configFileName = "mtp_config.json"
  static let defaultSidecarFile = "mtp_eagle3.safetensors"
  static let defaultD2TFile = "d2t.npy"
  static let defaultT2DFile = "t2d.npy"
  static let defaultTrunkFile = "model.safetensors"
  static let supportedSchemaVersion = "wisp_qwen2_eagle3_v2"
  static let supportedNonianSchemaVersion = "nonian_qwen2_eagle3_v1"
  static let supportedSchemaVersions: Set<String> = [supportedSchemaVersion, supportedNonianSchemaVersion]
  static let schemaPrefix = "wisp_qwen2_eagle3_"
  static let nonianSchemaPrefix = "nonian_qwen2_eagle3_"
  static let drafterModelType = "wisp21_qwen2_eagle3"
  static let nonianDrafterModelType = "nonian_qwen2_eagle3"
  static let defaultRecommendedDraftDepth = 3
  static let maximumConfigBytes: UInt64 = 1024 * 1024
  static let qwen2VocabSize = 151_936
  static let qwen2FirstSpecialID = 151_643

  /// All 8 Qwen2.5-Coder FIM / EOS stop tokens that must be mapped inside `d2t.npy` for
  /// 151,936-vocab Wisp-2.1 checkpoints.
  static let qwen2PinnedStopIDs: [Int32] = [
    151_643, // <|endoftext|>
    151_645, // <|im_end|>
    151_659, // <|fim_prefix|>
    151_660, // <|fim_middle|>
    151_661, // <|fim_suffix|>
    151_662, // <|fim_pad|>
    151_663, // <|repo_name|>
    151_664, // <|file_sep|>
  ]

  static let allowedRuntimeScaleDTypes: Set<String> = ["float32", "float16", "bfloat16"]
  static let allowedRecurrentNormModes: Set<String> = ["prenorm", "eagle31_postnorm"]

  let schemaVersion: String
  let modelType: String
  let sidecarFile: String
  let d2tFile: String
  let t2dFile: String
  let trunkFile: String
  let hiddenSize: Int
  let numHiddenLayers: Int
  let intermediateSize: Int
  let numAttentionHeads: Int
  let numKeyValueHeads: Int
  let mtpNumKVHeads: Int
  let headDim: Int
  let vocabSize: Int
  let draftVocabSize: Int
  let tapLayers: [Int]
  let enable3TapFusion: Bool
  let fusionMode: String
  let recurrentNormMode: String
  let quantizedMTP8Bit: Bool
  let bits: Int
  let groupSize: Int
  let runtimeScaleDType: String
  let recommendedDraftDepth: Int
  let hvdGating: Bool
  let pldMaxDraft: Int
  let trunkSHA256: String?
  let mtpSHA256: String?
  let d2tSHA256: String?
  let t2dSHA256: String?
  let d2tTokens: [Int32]
  let t2dTokens: [Int32]

  /// Fast directory check used to route Wisp-2.1 loads without colliding with Wisp-2.0
  /// (`wisp_mtp_config_v2`) or ordinary `MLXLLM.Qwen2Model` checkpoints.
  static func declaredSchemaVersion(directory: URL) -> String? {
    let configURL = directory.appendingPathComponent(configFileName)
    guard FileManager.default.fileExists(atPath: configURL.path),
      let identity = try? LocalMLXModel.fileIdentity(configURL),
      identity.size > 0, identity.size <= maximumConfigBytes,
      let data = try? Data(contentsOf: configURL),
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return nil }
    return root["schema_version"] as? String
  }

  static func isWisp21Directory(_ directory: URL) -> Bool {
    guard let schema = declaredSchemaVersion(directory: directory) else { return false }
    return supportedSchemaVersions.contains(schema)
      || schema.hasPrefix(schemaPrefix)
      || schema.hasPrefix(nonianSchemaPrefix)
  }

  /// Validates a Wisp-2.1 EAGLE-3 v2 bundle fail-closed.
  /// Returns `nil` when `mtp_config.json` is absent or belongs to Wisp-2.0 (`wisp_mtp_config_v2`).
  /// Throws a typed `CoreFailure` whenever a Wisp-2.1 schema is declared but invalid or corrupt.
  static func inspect(
    directory: URL,
    configRoot: [String: Any]? = nil,
    verifyTrunkSHA256: Bool = true
  ) throws -> NativeWisp21Eagle3Contract? {
    let configURL = directory.appendingPathComponent(configFileName)
    guard FileManager.default.fileExists(atPath: configURL.path) else { return nil }

    let configIdentity: LocalMLXModel.FileIdentity
    do {
      configIdentity = try LocalMLXModel.fileIdentity(configURL)
    } catch {
      throw invalid("Wisp-2.1 \(configFileName) is unreadable.")
    }
    guard configIdentity.size > 0, configIdentity.size <= maximumConfigBytes,
      let mtpData = try? Data(contentsOf: configURL),
      let mtpRoot = try? JSONSerialization.jsonObject(with: mtpData) as? [String: Any]
    else {
      throw invalid("Wisp-2.1 \(configFileName) is not a valid JSON object.")
    }

    guard let schemaVersion = mtpRoot["schema_version"] as? String else {
      return nil
    }
    // Leave Wisp-2.0 (`wisp_mtp_config_v2`) to `NativeWisp2MTPContract`.
    if schemaVersion == NativeWisp2MTPContract.supportedSchemaVersion {
      return nil
    }
    guard supportedSchemaVersions.contains(schemaVersion) else {
      if schemaVersion.hasPrefix(schemaPrefix) || schemaVersion.hasPrefix(nonianSchemaPrefix) {
        throw unsupported(
          "Unsupported Wisp-2.1 / Nonian EAGLE-3 schema_version '\(schemaVersion)'; expected '\(supportedSchemaVersion)' or '\(supportedNonianSchemaVersion)'.")
      }
      return nil
    }

    let modelType = (mtpRoot["model_type"] as? String) ?? ""
    guard modelType == "qwen2" else {
      throw unsupported("Wisp-2.1 EAGLE-3 v2 requires model_type 'qwen2', got '\(modelType)'.")
    }

    let sidecarFile = (mtpRoot["sidecar_file"] as? String) ?? defaultSidecarFile
    let d2tFile = (mtpRoot["d2t_file"] as? String) ?? defaultD2TFile
    let t2dFile = (mtpRoot["t2d_file"] as? String) ?? defaultT2DFile
    let trunkFile = (mtpRoot["trunk_file"] as? String) ?? defaultTrunkFile

    guard isSafeComponent(sidecarFile), sidecarFile.hasSuffix(".safetensors") else {
      throw invalid("Wisp-2.1 \(configFileName) declares an unsafe sidecar_file '\(sidecarFile)'.")
    }
    guard isSafeComponent(d2tFile), d2tFile.hasSuffix(".npy") else {
      throw invalid("Wisp-2.1 \(configFileName) declares an unsafe d2t_file '\(d2tFile)'.")
    }
    guard isSafeComponent(t2dFile), t2dFile.hasSuffix(".npy") else {
      throw invalid("Wisp-2.1 \(configFileName) declares an unsafe t2d_file '\(t2dFile)'.")
    }
    guard isSafeComponent(trunkFile), trunkFile.hasSuffix(".safetensors") else {
      throw invalid("Wisp-2.1 \(configFileName) declares an unsafe trunk_file '\(trunkFile)'.")
    }

    let enable3Tap = (mtpRoot["enable_3tap_fusion"] as? Bool) ?? false
    guard enable3Tap else {
      throw unsupported("Wisp-2.1 EAGLE-3 v2 requires enable_3tap_fusion=true.")
    }
    let fusionMode = (mtpRoot["fusion_mode"] as? String) ?? ""
    guard fusionMode == "eagle3_prenorm" else {
      throw unsupported(
        "Wisp-2.1 EAGLE-3 v2 requires fusion_mode 'eagle3_prenorm', got '\(fusionMode)'.")
    }
    let recurrentNormMode = (mtpRoot["recurrent_norm_mode"] as? String) ?? "prenorm"
    guard allowedRecurrentNormModes.contains(recurrentNormMode) else {
      throw unsupported("Wisp-2.1 declares unsupported recurrent_norm_mode '\(recurrentNormMode)'.")
    }

    guard let hiddenSize = exactInt(mtpRoot["hidden_size"]), hiddenSize > 0,
      let numHiddenLayers = exactInt(mtpRoot["num_hidden_layers"]), (3 ... 256).contains(numHiddenLayers),
      let intermediateSize = exactInt(mtpRoot["intermediate_size"]), intermediateSize > 0,
      let numAttentionHeads = exactInt(mtpRoot["num_attention_heads"]), numAttentionHeads > 0,
      let numKeyValueHeads = exactInt(mtpRoot["num_key_value_heads"]), numKeyValueHeads > 0,
      hiddenSize % numAttentionHeads == 0,
      numAttentionHeads % numKeyValueHeads == 0
    else {
      throw invalid("Wisp-2.1 \(configFileName) declares invalid Qwen2 trunk geometry.")
    }
    let headDim = hiddenSize / numAttentionHeads

    let mtpNumKVHeads = exactInt(mtpRoot["mtp_num_kv_heads"]) ?? numKeyValueHeads
    guard mtpNumKVHeads > 0, mtpNumKVHeads <= numAttentionHeads,
      numAttentionHeads % mtpNumKVHeads == 0
    else {
      throw invalid(
        "Wisp-2.1 \(configFileName) mtp_num_kv_heads (\(mtpNumKVHeads)) must divide num_attention_heads (\(numAttentionHeads)).")
    }

    guard let rawTaps = mtpRoot["tap_layers"] as? [Any], rawTaps.count == 3 else {
      throw invalid("Wisp-2.1 \(configFileName) tap_layers must contain exactly 3 layer indices.")
    }
    let tapLayers = try rawTaps.map { item -> Int in
      guard let v = exactInt(item) else {
        throw invalid("Wisp-2.1 \(configFileName) tap_layers must contain exact integers.")
      }
      return v
    }
    guard tapLayers[0] >= 0,
      tapLayers[0] < tapLayers[1],
      tapLayers[1] < tapLayers[2],
      tapLayers[2] < numHiddenLayers
    else {
      throw invalid(
        "Wisp-2.1 \(configFileName) tap_layers \(tapLayers) must be strictly ascending within 0..<\(numHiddenLayers).")
    }

    guard let vocabSize = exactInt(mtpRoot["vocab_size"]),
      let draftVocabSize = exactInt(mtpRoot["draft_vocab_size"]),
      vocabSize > 0, draftVocabSize > 0, draftVocabSize <= vocabSize
    else {
      throw invalid("Wisp-2.1 \(configFileName) declares invalid vocab_size or draft_vocab_size.")
    }

    let quantizedMTP8Bit = (mtpRoot["quantized_mtp_8bit"] as? Bool) ?? true
    let bits = exactInt(mtpRoot["bits"]) ?? 8
    let groupSize = exactInt(mtpRoot["group_size"]) ?? 64
    if quantizedMTP8Bit {
      guard bits == 8, [32, 64, 128].contains(groupSize) else {
        throw invalid("Wisp-2.1 quantized MTP requires bits=8 and valid group_size, got bits=\(bits), group_size=\(groupSize).")
      }
    }
    let runtimeScaleDType = ((mtpRoot["runtime_scale_dtype"] as? String) ?? "float32").lowercased()
    guard allowedRuntimeScaleDTypes.contains(runtimeScaleDType) else {
      throw invalid("Wisp-2.1 declares unsupported runtime_scale_dtype '\(runtimeScaleDType)'.")
    }

    let extraMeta = mtpRoot["extra_meta"] as? [String: Any]
    let specPolicy = extraMeta?["spec_policy"] as? [String: Any]

    let recommendedDepth: Int
    if let rawDepth = mtpRoot["recommended_draft_depth"] {
      guard let parsedDepth = exactInt(rawDepth), NativeMTPModel.depthRange.contains(parsedDepth) else {
        throw invalid("Wisp-2.1 \(configFileName) recommended_draft_depth must be between 1 and 3.")
      }
      recommendedDepth = parsedDepth
    } else if let rawPolicyDepth = specPolicy?["draft_depth"],
      let parsedPolicyDepth = exactInt(rawPolicyDepth),
      NativeMTPModel.depthRange.contains(parsedPolicyDepth)
    {
      recommendedDepth = parsedPolicyDepth
    } else {
      recommendedDepth = defaultRecommendedDraftDepth
    }

    let hvdGating = (specPolicy?["hvd_gating"] as? Bool) ?? (extraMeta?["hvd_gating"] as? Bool) ?? false
    let rawPLDMaxDraft = exactInt(specPolicy?["pld_max_draft"]) ?? exactInt(extraMeta?["pld_max_draft"]) ?? 3
    let pldMaxDraft = max(1, min(rawPLDMaxDraft, 4))

    let trunkSHA = try optionalSHA256(mtpRoot["trunk_safetensors_sha256"], field: "trunk_safetensors_sha256")
    let mtpSHA = try optionalSHA256(mtpRoot["mtp_safetensors_sha256"], field: "mtp_safetensors_sha256")
    let d2tSHA = try optionalSHA256(mtpRoot["d2t_sha256"], field: "d2t_sha256")
    let t2dSHA = try optionalSHA256(mtpRoot["t2d_sha256"], field: "t2d_sha256")

    // Cross-check config.json trunk geometry.
    let root: [String: Any]
    if let configRoot {
      root = configRoot
    } else {
      let modelConfigURL = directory.appendingPathComponent("config.json")
      guard let modelData = try? Data(contentsOf: modelConfigURL),
        modelData.count <= 16 * 1024 * 1024,
        let parsed = try? JSONSerialization.jsonObject(with: modelData) as? [String: Any]
      else {
        throw invalid("Wisp-2.1 validation requires a readable config.json.")
      }
      root = parsed
    }

    let cfgModelType = (root["model_type"] as? String) ?? ""
    guard cfgModelType == "qwen2" else {
      throw unsupported("Wisp-2.1 requires a 'qwen2' config.json, got '\(cfgModelType)'.")
    }
    guard exactInt(root["hidden_size"]) == hiddenSize,
      exactInt(root["num_hidden_layers"]) == numHiddenLayers,
      exactInt(root["intermediate_size"]) == intermediateSize,
      exactInt(root["num_attention_heads"]) == numAttentionHeads,
      exactInt(root["num_key_value_heads"]) == numKeyValueHeads,
      exactInt(root["vocab_size"]) == vocabSize
    else {
      throw invalid("Wisp-2.1 \(configFileName) trunk dimensions disagree with config.json.")
    }

    // Validate sidecar file header & SHA-256.
    let sidecarURL = directory.appendingPathComponent(sidecarFile)
    let sidecarIdentity: LocalMLXModel.FileIdentity
    do {
      sidecarIdentity = try LocalMLXModel.fileIdentity(sidecarURL)
    } catch {
      throw invalid("Wisp-2.1 EAGLE-3 sidecar '\(sidecarFile)' is missing or unreadable.")
    }
    guard sidecarIdentity.size > 8 else {
      throw invalid("Wisp-2.1 EAGLE-3 sidecar '\(sidecarFile)' is empty or truncated.")
    }
    _ = try validateSidecarHeader(
      at: sidecarURL,
      size: sidecarIdentity.size,
      hiddenSize: hiddenSize,
      intermediateSize: intermediateSize,
      headDim: headDim,
      numAttentionHeads: numAttentionHeads,
      mtpNumKVHeads: mtpNumKVHeads,
      quantized: quantizedMTP8Bit,
      bits: bits,
      groupSize: groupSize
    )
    if let mtpSHA {
      let actual = try streamingSHA256Hex(at: sidecarURL)
      guard actual == mtpSHA else {
        throw invalid("Wisp-2.1 sidecar '\(sidecarFile)' SHA-256 does not match \(configFileName).")
      }
    }

    // Verify trunk SHA-256 if present and requested.
    if verifyTrunkSHA256, let trunkSHA {
      let trunkURL = directory.appendingPathComponent(trunkFile)
      guard FileManager.default.fileExists(atPath: trunkURL.path) else {
        throw invalid("Wisp-2.1 trunk file '\(trunkFile)' is missing.")
      }
      let actual = try streamingSHA256Hex(at: trunkURL)
      guard actual == trunkSHA else {
        throw invalid("Wisp-2.1 trunk '\(trunkFile)' SHA-256 does not match \(configFileName).")
      }
    }

    // Load and validate d2t.npy and t2d.npy bijection + pinned Qwen2.5 stop tokens.
    let d2tURL = directory.appendingPathComponent(d2tFile)
    let d2tTokens = try NativeWisp2NPYReader.loadInt32Vector(
      at: d2tURL,
      expectedCount: draftVocabSize,
      fullVocabSize: vocabSize,
      expectedSHA256: d2tSHA
    )

    let t2dURL = directory.appendingPathComponent(t2dFile)
    let t2dTokens = try loadAndVerifyT2D(
      at: t2dURL,
      d2t: d2tTokens,
      vocabSize: vocabSize,
      expectedSHA256: t2dSHA
    )

    if vocabSize == qwen2VocabSize {
      for stopID in qwen2PinnedStopIDs {
        guard Int(stopID) < t2dTokens.count, t2dTokens[Int(stopID)] >= 0 else {
          throw invalid("Wisp-2.1 d2t/t2d map is missing pinned Qwen2.5 stop token ID \(stopID).")
        }
      }
    }

    return NativeWisp21Eagle3Contract(
      schemaVersion: schemaVersion,
      modelType: modelType,
      sidecarFile: sidecarFile,
      d2tFile: d2tFile,
      t2dFile: t2dFile,
      trunkFile: trunkFile,
      hiddenSize: hiddenSize,
      numHiddenLayers: numHiddenLayers,
      intermediateSize: intermediateSize,
      numAttentionHeads: numAttentionHeads,
      numKeyValueHeads: numKeyValueHeads,
      mtpNumKVHeads: mtpNumKVHeads,
      headDim: headDim,
      vocabSize: vocabSize,
      draftVocabSize: draftVocabSize,
      tapLayers: tapLayers,
      enable3TapFusion: enable3Tap,
      fusionMode: fusionMode,
      recurrentNormMode: recurrentNormMode,
      quantizedMTP8Bit: quantizedMTP8Bit,
      bits: bits,
      groupSize: groupSize,
      runtimeScaleDType: runtimeScaleDType,
      recommendedDraftDepth: recommendedDepth,
      hvdGating: hvdGating,
      pldMaxDraft: pldMaxDraft,
      trunkSHA256: trunkSHA,
      mtpSHA256: mtpSHA,
      d2tSHA256: d2tSHA,
      t2dSHA256: t2dSHA,
      d2tTokens: d2tTokens,
      t2dTokens: t2dTokens
    )
  }

  /// Resolves automatic draft depth (`3`) for Wisp-2.1 default MLX loads when `ORVLET_WISP2_MTP != "0"`.
  static func recommendedAutoDepth(
    directory: URL,
    environment: [String: String] = ProcessInfo.processInfo.environment
  ) throws -> Int? {
    guard environment[NativeWisp2MTPContract.autoDisableEnvironmentKey] != "0" else { return nil }
    guard isWisp21Directory(directory) else { return nil }
    return try inspect(directory: directory, verifyTrunkSHA256: false)?.recommendedDraftDepth
  }

  // MARK: - Sidecar Header Allowlist Validation

  static let requiredDenseTensorNames: Set<String> = [
    "norm_early.weight",
    "norm_mid.weight",
    "norm_late.weight",
    "fc_fuse.weight",
    "pre_fc_norm_embedding.weight",
    "pre_fc_norm_hidden.weight",
    "layers.0.input_layernorm.weight",
    "layers.0.post_attention_layernorm.weight",
    "layers.0.self_attn.q_proj.bias",
    "layers.0.self_attn.k_proj.bias",
    "layers.0.self_attn.v_proj.bias",
    "norm.weight",
  ]

  static let linearProjectionBases: [String] = [
    "fc",
    "layers.0.self_attn.q_proj",
    "layers.0.self_attn.k_proj",
    "layers.0.self_attn.v_proj",
    "layers.0.self_attn.o_proj",
    "layers.0.mlp.gate_proj",
    "layers.0.mlp.up_proj",
    "layers.0.mlp.down_proj",
  ]

  static func expectedSidecarTensorNames(quantized: Bool) -> Set<String> {
    var names = requiredDenseTensorNames
    for base in linearProjectionBases {
      names.insert("\(base).weight")
      if quantized {
        names.insert("\(base).scales")
        names.insert("\(base).biases")
      }
    }
    return names
  }

  @discardableResult
  static func validateSidecarHeader(
    at url: URL,
    size: UInt64,
    hiddenSize: Int,
    intermediateSize: Int,
    headDim: Int,
    numAttentionHeads: Int,
    mtpNumKVHeads: Int,
    quantized: Bool,
    bits: Int,
    groupSize: Int
  ) throws -> Set<String> {
    let file = try FileHandle(forReadingFrom: url)
    defer { try? file.close() }
    let prefix = try readExactly(8, from: file)
    let headerLength = prefix.withUnsafeBytes { $0.loadUnaligned(as: UInt64.self).littleEndian }
    guard headerLength > 0, headerLength <= 16 * 1024 * 1024,
      headerLength <= UInt64(Int.max), 8 + headerLength < size
    else {
      throw unsupported("Wisp-2.1 EAGLE-3 sidecar has an invalid safetensors header.")
    }
    let bytes = try readExactly(Int(headerLength), from: file)
    guard let header = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
      !header.isEmpty, header.count <= 1024
    else {
      throw unsupported("Wisp-2.1 EAGLE-3 sidecar header is not a valid JSON object.")
    }

    let payloadBytes = size - 8 - headerLength
    let expectedNames = expectedSidecarTensorNames(quantized: quantized)
    let kvDim = mtpNumKVHeads * headDim
    let qDim = numAttentionHeads * headDim
    let expectedDenseShapes: [String: [Int]] = [
      "norm_early.weight": [hiddenSize],
      "norm_mid.weight": [hiddenSize],
      "norm_late.weight": [hiddenSize],
      "fc_fuse.weight": [hiddenSize, hiddenSize * 3],
      "pre_fc_norm_embedding.weight": [hiddenSize],
      "pre_fc_norm_hidden.weight": [hiddenSize],
      "layers.0.input_layernorm.weight": [hiddenSize],
      "layers.0.post_attention_layernorm.weight": [hiddenSize],
      "layers.0.self_attn.q_proj.bias": [qDim],
      "layers.0.self_attn.k_proj.bias": [kvDim],
      "layers.0.self_attn.v_proj.bias": [kvDim],
      "norm.weight": [hiddenSize],
    ]

    let linearDims: [String: (out: Int, inDim: Int)] = [
      "fc": (hiddenSize, hiddenSize * 2),
      "layers.0.self_attn.q_proj": (qDim, hiddenSize),
      "layers.0.self_attn.k_proj": (kvDim, hiddenSize),
      "layers.0.self_attn.v_proj": (kvDim, hiddenSize),
      "layers.0.self_attn.o_proj": (hiddenSize, qDim),
      "layers.0.mlp.gate_proj": (intermediateSize, hiddenSize),
      "layers.0.mlp.up_proj": (intermediateSize, hiddenSize),
      "layers.0.mlp.down_proj": (hiddenSize, intermediateSize),
    ]
    let packFactor = 32 / max(1, bits)

    var seen = Set<String>()
    for (name, raw) in header where name != "__metadata__" {
      guard expectedNames.contains(name), let descriptor = raw as? [String: Any],
        let offsets = descriptor["data_offsets"] as? [NSNumber], offsets.count == 2,
        let shape = descriptor["shape"] as? [Int],
        let dtype = descriptor["dtype"] as? String
      else {
        throw unsupported("Wisp-2.1 EAGLE-3 sidecar contains unexpected or malformed tensor '\(name)'.")
      }
      guard let start = exactInt(offsets[0]),
        let end = exactInt(offsets[1]),
        start >= 0, end >= start, UInt64(end) <= payloadBytes
      else {
        throw unsupported("Wisp-2.1 EAGLE-3 sidecar tensor '\(name)' has invalid byte offsets.")
      }
      if let expectedShape = expectedDenseShapes[name] {
        guard shape == expectedShape else {
          throw invalid("Wisp-2.1 sidecar tensor '\(name)' shape \(shape) does not match expected \(expectedShape).")
        }
      } else {
        for (base, dims) in linearDims where name.hasPrefix("\(base).") {
          if quantized {
            if name == "\(base).weight" {
              guard dtype == "U32", dims.inDim % packFactor == 0,
                shape == [dims.out, dims.inDim / packFactor]
              else {
                throw invalid("Wisp-2.1 quantized sidecar tensor '\(name)' has invalid dtype/shape (\(dtype), \(shape)).")
              }
            } else if name == "\(base).scales" || name == "\(base).biases" {
              guard dims.inDim % groupSize == 0,
                shape == [dims.out, dims.inDim / groupSize]
              else {
                throw invalid("Wisp-2.1 quantized sidecar tensor '\(name)' has invalid shape \(shape).")
              }
            }
          } else if name == "\(base).weight" {
            guard shape == [dims.out, dims.inDim] else {
              throw invalid("Wisp-2.1 dense sidecar tensor '\(name)' shape \(shape) does not match expected [\([dims.out, dims.inDim])].")
            }
          }
        }
      }
      seen.insert(name)
    }
    let missing = expectedNames.subtracting(seen).sorted()
    guard missing.isEmpty else {
      throw invalid("Wisp-2.1 EAGLE-3 sidecar is missing required tensors: \(missing.prefix(4).joined(separator: ", ")).")
    }
    return seen
  }

  // MARK: - Strict `t2d.npy` Bijection Validation

  static func loadAndVerifyT2D(
    at url: URL,
    d2t: [Int32],
    vocabSize: Int,
    expectedSHA256: String?
  ) throws -> [Int32] {
    let identity: LocalMLXModel.FileIdentity
    do {
      identity = try LocalMLXModel.fileIdentity(url)
    } catch {
      throw invalid("Wisp-2.1 t2d map '\(url.lastPathComponent)' is missing or unreadable.")
    }
    guard identity.size > 10, identity.size <= NativeWisp2NPYReader.maximumFileBytes else {
      throw invalid("Wisp-2.1 t2d map '\(url.lastPathComponent)' has an invalid file size.")
    }
    let data: Data
    do {
      data = try Data(contentsOf: url)
    } catch {
      throw invalid("Wisp-2.1 t2d map '\(url.lastPathComponent)' could not be read.")
    }
    guard UInt64(data.count) == identity.size else {
      throw invalid("Wisp-2.1 t2d map changed while being validated.")
    }
    if let expectedSHA256 {
      let actual = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
      guard actual == expectedSHA256 else {
        throw invalid("Wisp-2.1 t2d.npy SHA-256 does not match mtp_config.json.")
      }
    }
    let t2d = try parseSignedInt32Vector(data: data, expectedCount: vocabSize)
    var mappedCount = 0
    for (targetID, draftID) in t2d.enumerated() {
      if draftID == -1 {
        continue
      }
      guard draftID >= 0, Int(draftID) < d2t.count else {
        throw invalid("Wisp-2.1 t2d.npy entry \(targetID) has out-of-range draft ID \(draftID).")
      }
      guard Int(d2t[Int(draftID)]) == targetID else {
        throw invalid("Wisp-2.1 d2t/t2d bijection failed at target token \(targetID) -> draft \(draftID).")
      }
      mappedCount += 1
    }
    guard mappedCount == d2t.count else {
      throw invalid("Wisp-2.1 t2d.npy mapped count (\(mappedCount)) does not match d2t.npy length (\(d2t.count)).")
    }
    for (draftIdx, targetID) in d2t.enumerated() {
      guard Int(targetID) >= 0, Int(targetID) < t2d.count, Int(t2d[Int(targetID)]) == draftIdx else {
        throw invalid("Wisp-2.1 d2t[\(draftIdx)]=\(targetID) does not invert through t2d.npy.")
      }
    }
    return t2d
  }

  /// Parses a 1-D little-endian `<i4` NumPy `.npy` vector allowing signed values (e.g., `-1` in `t2d.npy`).
  static func parseSignedInt32Vector(data: Data, expectedCount: Int) throws -> [Int32] {
    let magic: [UInt8] = [0x93, 0x4E, 0x55, 0x4D, 0x50, 0x59]
    guard expectedCount > 0, data.count >= 10 else {
      throw invalid("Wisp-2.1 t2d.npy is truncated before its NumPy header.")
    }
    let bytes = [UInt8](data.prefix(12))
    guard Array(bytes.prefix(6)) == magic else {
      throw invalid("Wisp-2.1 t2d.npy has an invalid NumPy magic header.")
    }
    let major = bytes[6]
    let minor = bytes[7]
    let headerPrefixBytes: Int
    let headerLength: Int
    if major == 1 && minor == 0 {
      headerPrefixBytes = 10
      headerLength = Int(UInt16(bytes[8]) | (UInt16(bytes[9]) << 8))
    } else if (major == 2 || major == 3) && minor == 0 {
      guard data.count >= 12 else {
        throw invalid("Wisp-2.1 t2d.npy is truncated before its v\(major) header length.")
      }
      headerPrefixBytes = 12
      let rawLength = UInt32(bytes[8])
        | (UInt32(bytes[9]) << 8)
        | (UInt32(bytes[10]) << 16)
        | (UInt32(bytes[11]) << 24)
      guard rawLength <= UInt32(NativeWisp2NPYReader.maximumHeaderBytes) else {
        throw invalid("Wisp-2.1 t2d.npy header exceeds the safety limit.")
      }
      headerLength = Int(rawLength)
    } else {
      throw invalid("Wisp-2.1 t2d.npy uses unsupported NumPy version \(major).\(minor).")
    }

    guard headerLength > 0, headerLength <= NativeWisp2NPYReader.maximumHeaderBytes else {
      throw invalid("Wisp-2.1 t2d.npy header length is invalid.")
    }
    let payloadOffset = headerPrefixBytes + headerLength
    guard payloadOffset <= data.count else {
      throw invalid("Wisp-2.1 t2d.npy is truncated inside its header.")
    }
    let headerData = data.subdata(in: headerPrefixBytes ..< payloadOffset)
    guard let headerString = String(data: headerData, encoding: major == 3 ? .utf8 : .ascii)
      ?? String(data: headerData, encoding: .isoLatin1)
    else {
      throw invalid("Wisp-2.1 t2d.npy header could not be decoded.")
    }
    let parsed = try NativeWisp2NPYReader.parseHeaderDictionary(headerString)
    guard parsed.descr == "<i4" || parsed.descr == "=i4" else {
      throw invalid("Wisp-2.1 t2d.npy must store little-endian int32 (<i4), got '\(parsed.descr)'.")
    }
    guard !parsed.fortranOrder else {
      throw invalid("Wisp-2.1 t2d.npy must use C-contiguous order (fortran_order=False).")
    }
    guard parsed.shape == [expectedCount] else {
      throw invalid("Wisp-2.1 t2d.npy shape \(parsed.shape) does not match expected [\(expectedCount)].")
    }
    let (expectedPayloadBytes, overflow) = expectedCount.multipliedReportingOverflow(by: 4)
    guard !overflow, data.count - payloadOffset == expectedPayloadBytes else {
      throw invalid("Wisp-2.1 t2d.npy payload byte count does not match shape [\(expectedCount)].")
    }
    var values = [Int32]()
    values.reserveCapacity(expectedCount)
    data.withUnsafeBytes { rawBuffer in
      let base = rawBuffer.baseAddress!.advanced(by: payloadOffset)
      for idx in 0 ..< expectedCount {
        let raw = base.loadUnaligned(fromByteOffset: idx * 4, as: UInt32.self).littleEndian
        values.append(Int32(bitPattern: raw))
      }
    }
    return values
  }

  /// Constant-memory streaming SHA-256 hex digest (1 MiB chunks) for multi-GB safetensors bundles.
  static func streamingSHA256Hex(at url: URL) throws -> String {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var hasher = SHA256()
    let chunkSize = 1024 * 1024
    while true {
      let chunk = try autoreleasepool { try handle.read(upToCount: chunkSize) }
      guard let chunk, !chunk.isEmpty else { break }
      hasher.update(data: chunk)
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  private static func readExactly(_ count: Int, from file: FileHandle) throws -> Data {
    var result = Data()
    result.reserveCapacity(count)
    while result.count < count {
      guard let next = try file.read(upToCount: count - result.count), !next.isEmpty else {
        throw unsupported("Wisp-2.1 sidecar ended before its safetensors header was complete.")
      }
      result.append(next)
    }
    return result
  }

  private static func optionalSHA256(_ raw: Any?, field: String) throws -> String? {
    guard let raw, !(raw is NSNull) else { return nil }
    guard let str = raw as? String else {
      throw invalid("Wisp-2.1 \(field) must be a hex string.")
    }
    let cleaned = str.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard cleaned.count == 64, cleaned.utf8.allSatisfy({
      (48 ... 57).contains($0) || (97 ... 102).contains($0)
    }) else {
      throw invalid("Wisp-2.1 \(field) is not a valid 64-character SHA-256 hex digest.")
    }
    return cleaned
  }

  private static func isSafeComponent(_ name: String) -> Bool {
    !name.isEmpty && name != "." && name != ".."
      && !name.contains("/") && !name.contains("\\") && !name.contains("\0")
  }

  static func exactInt(_ raw: Any?) -> Int? {
    guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    if !(number is NSDecimalNumber), CFNumberIsFloatType(number) {
      return Int(exactly: number.doubleValue)
    }
    return Int(exactly: number)
  }

  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }

  private static func unsupported(_ message: String) -> CoreFailure {
    CoreFailure(code: "unavailable_capability", message: message)
  }
}

// MARK: - S-1 Incremental Hash-Dict Suffix PLD Drafter

/// O(1) incremental n-gram (`minNgram...maxNgram`) hash-table Suffix Prompt Lookup Drafter
/// matching Wisp-2.1 `SuffixPLDDrafter` (`specs/orvlet-engine-wisp21-eagle3.md`, Section 4).
///
/// Indexes both prompt tokens and newly verified generated tokens so repeated identifiers,
/// structural boilerplate, and loop idioms are drafted at zero model cost while every candidate
/// remains verified by the Qwen2 target and synchronized into `mtp_kv` via PM-8 trim-and-replay.
final class NativeWisp21SuffixPLDDrafter: NativeSpeculativeCandidateSource, @unchecked Sendable {
  let identifier = "wisp21SuffixPLD"
  let minNgram: Int
  let maxNgram: Int
  let maxDraft: Int
  let hvdGating: Bool

  private let lock = NSLock()
  private var history: [Int] = []
  /// For each n-gram length `n`, maps the n-token tuple to the most recent start index in `history`.
  private var tables: [Int: [[Int]: Int]] = [:]
  private var proposed = 0
  private var accepted = 0

  init(
    promptTokens: [Int] = [],
    minNgram: Int = 3,
    maxNgram: Int = 8,
    maxDraft: Int = 3,
    hvdGating: Bool = false
  ) {
    self.minNgram = max(2, minNgram)
    self.maxNgram = max(self.minNgram, maxNgram)
    self.maxDraft = max(1, maxDraft)
    self.hvdGating = hvdGating
    for n in self.minNgram ... self.maxNgram {
      tables[n] = [:]
    }
    if !promptTokens.isEmpty {
      reset(promptTokens)
    }
  }

  var proposedCount: Int { lock.withLock { proposed } }
  var acceptedCount: Int { lock.withLock { accepted } }
  var isActive: Bool { true }

  func reset(_ promptTokens: [Int]) {
    lock.withLock {
      history.removeAll(keepingCapacity: true)
      for n in minNgram ... maxNgram {
        tables[n]?.removeAll(keepingCapacity: true)
      }
      appendUnlocked(promptTokens)
    }
  }

  func append(_ tokens: [Int]) {
    lock.withLock {
      appendUnlocked(tokens)
    }
  }

  func propose(limit: Int) -> [Int] {
    guard limit > 0 else { return [] }
    return lock.withLock {
      let count = history.count
      guard count >= minNgram + 1 else { return [] }
      let upperN = min(maxNgram, count - 1)
      guard upperN >= minNgram else { return [] }
      for m in stride(from: upperN, through: minNgram, by: -1) {
        let key = Array(history[(count - m) ..< count])
        guard let pos = tables[m]?[key] else { continue }
        let followStart = pos + m
        // Never propose past the current cursor end (ignore self-match).
        guard followStart < count else { continue }
        let desired = (m >= 6 && limit > maxDraft) ? min(limit, maxDraft + 1) : min(limit, maxDraft)
        let followEnd = min(count, followStart + desired)
        let candidates = Array(history[followStart ..< followEnd])
        guard !candidates.isEmpty else { continue }
        if hvdGating && isDegenerateConstantLoop(matchedKey: key, candidates: candidates) {
          return []
        }
        return candidates
      }
      return []
    }
  }

  func record(proposed count: Int, accepted hits: Int, emitted: [Int]) {
    lock.withLock {
      proposed += count
      accepted += hits
      appendUnlocked(emitted)
    }
  }

  private func appendUnlocked(_ tokens: [Int]) {
    guard !tokens.isEmpty else { return }
    let oldCount = history.count
    history.append(contentsOf: tokens)
    let newCount = history.count
    for n in minNgram ... maxNgram {
      guard newCount >= n else { continue }
      // Leave the trailing n-gram unindexed until a subsequent token arrives so lookup never
      // self-matches the active tail at `pos == count - n`.
      let startIdx = max(0, oldCount - n)
      let endExclusive = newCount - n
      guard startIdx < endExclusive else { continue }
      var table = tables[n] ?? [:]
      for start in startIdx ..< endExclusive {
        let key = Array(history[start ..< (start + n)])
        table[key] = start
      }
      tables[n] = table
    }
  }

  private func isDegenerateConstantLoop(matchedKey: [Int], candidates: [Int]) -> Bool {
    if let firstKey = matchedKey.first, matchedKey.allSatisfy({ $0 == firstKey }) {
      return true
    }
    if candidates.count >= 2, let firstCand = candidates.first,
      candidates.allSatisfy({ $0 == firstCand })
    {
      return true
    }
    return false
  }
}

// MARK: - Safe Qwen2.5 FIM Assembly & Serving Stops

public enum NativeWisp21FIMFormat: String, Sendable, Equatable, Codable {
  case spm
  case psm
}

public enum NativeWisp21FIMStopMode: String, Sendable, Equatable, Codable {
  case token
  case line
  case block
}

/// Structured Fill-in-the-Middle request specification passed through `LocalInferenceRequest` so
/// `NativeMTPGeneration` and `NativeAPIGeneration` assemble exact neutralized token IDs with the
/// active model tokenizer (`specs/orvlet-engine-wisp21-eagle3.md`, Section 6).
public struct LocalFIMWorkspaceHeader: Sendable, Equatable {
  public let repo: String
  public let target: String
  public let siblings: [NativeFIMRetriever.Sibling]
  public let identity: String

  var byteCount: Int {
    repo.utf8.count + target.utf8.count + siblings.reduce(0) { $0 + $1.path.utf8.count + $1.content.utf8.count }
  }
}

public struct LocalFIMPromptSpec: Sendable, Equatable {
  public static let defaultMaxPromptTokens = 1792
  public let header: LocalFIMWorkspaceHeader?
  var cacheKeySuffix: String { header.map { "/fim/" + $0.identity } ?? "/fim/no-header" }
  public let prefix: String
  public let suffix: String
  public let format: NativeWisp21FIMFormat
  public let maxPromptTokens: Int
  public let stopMode: NativeWisp21FIMStopMode
  public let trimSuffixOverlap: Bool

  public init(
    prefix: String,
    header: LocalFIMWorkspaceHeader? = nil,
    suffix: String = "",
    format: NativeWisp21FIMFormat = .spm,
    maxPromptTokens: Int = LocalFIMPromptSpec.defaultMaxPromptTokens,
    stopMode: NativeWisp21FIMStopMode = .token,
    trimSuffixOverlap: Bool = false
  ) {
    self.header = header
    self.prefix = prefix
    self.suffix = suffix
    self.format = format
    self.maxPromptTokens = max(64, maxPromptTokens)
    self.stopMode = stopMode
    self.trimSuffixOverlap = trimSuffixOverlap
  }
}

/// Safe Qwen2.5 / Wisp-2.1 FIM token-ID assembly and serving stop post-processing.
enum NativeWisp21FIMHelpers {
  static let defaultMaxPromptTokens = 1792

  /// All 8 Qwen2.5 FIM and EOS stop token IDs.
  static let qwen2StopTokenIDs: Set<Int> = Set(NativeWisp21Eagle3Contract.qwen2PinnedStopIDs.map(Int.init))

  /// Stop token strings corresponding to the 8 Qwen2.5 FIM/EOS stop tokens.
  static let qwen2StopStrings: [String] = [
    "<|endoftext|>",
    "<|im_end|>",
    "<|fim_prefix|>",
    "<|fim_middle|>",
    "<|fim_suffix|>",
    "<|fim_pad|>",
    "<|repo_name|>",
    "<|file_sep|>",
  ]

  /// Neutralizes untrusted cursor `prefix` and `suffix`, encodes via `encodeNoSpecial`
  /// (`addSpecialTokens: false`), rejects any forged special token ID `>= dialect.firstSpecialID`,
  /// enforces the 35%/65% suffix/prefix budget, and returns the exact FIM token sequence:
  /// - SPM: `[fim_prefix, fim_suffix, *s_ids, fim_middle, *p_ids]`
  /// - PSM: `[fim_prefix, *p_ids, fim_suffix, *s_ids, fim_middle]`
  static func assemblePromptTokenIDs(
    prefix: String,
    header: LocalFIMWorkspaceHeader? = nil,
    suffix: String = "",
    format: NativeWisp21FIMFormat = .spm,
    dialect: NativeFIMTokenizerDialect = .qwen25Coder,
    maxPromptTokens: Int = defaultMaxPromptTokens,
    encodeNoSpecial: (String) -> [Int]
  ) throws -> [Int] {
    do {
      return try NativeFIMRetriever.assembleRankedTokenIDs(
        repoName: header?.repo ?? "", targetPath: header?.target ?? "", siblings: header?.siblings ?? [],
        prefix: prefix, suffix: suffix, dialect: dialect, spm: format == .spm,
        maxPromptTokens: maxPromptTokens, encodePayload: encodeNoSpecial).ids
    } catch {
      throw CoreFailure(code: "invalid_input", message: error.localizedDescription)
    }
  }

  /// Trims the longest exact overlap (`minChars...maxChars`) where the end of `completion`
  /// duplicates the start of `suffix`.
  static func trimExactSuffixBoundary(
    _ completion: String,
    suffix: String,
    minChars: Int = 8,
    maxChars: Int = 128
  ) -> (text: String, trimmed: Bool) {
    guard !completion.isEmpty, !suffix.isEmpty else { return (completion, false) }
    let compChars = Array(completion)
    let sufChars = Array(suffix)
    let upper = min(compChars.count, min(sufChars.count, maxChars))
    guard upper >= minChars else { return (completion, false) }
    for length in stride(from: upper, through: minChars, by: -1) {
      let compStart = compChars.count - length
      var matched = true
      for idx in 0 ..< length {
        if compChars[compStart + idx] != sufChars[idx] {
          matched = false
          break
        }
      }
      if matched {
        return (String(compChars[0 ..< compStart]), true)
      }
    }
    return (completion, false)
  }

  /// Applies user stop strings, `stop_mode` (`token` / `line` / `block`), and optional exact
  /// suffix-boundary overlap trimming (`package_wisp21_mlx_runtime.py`).
  static func applyServingStops(
    _ rawText: String,
    rawFinishReason: String,
    stopMode: NativeWisp21FIMStopMode,
    stopStrings: [String],
    suffix: String,
    trimSuffixOverlap: Bool
  ) -> (text: String, finishReason: String) {
    var text = rawText
    var stopped = false

    for stop in stopStrings where !stop.isEmpty {
      if let range = text.range(of: stop) {
        text = String(text[..<range.lowerBound])
        stopped = true
      }
    }

    switch stopMode {
    case .token:
      break
    case .line:
      if let idx = text.firstIndex(where: { $0 == "\n" || $0 == "\r" }) {
        text = String(text[..<idx])
        stopped = true
      }
    case .block:
      if let range = text.range(of: "\r\n\r\n") ?? text.range(of: "\n\n") {
        text = String(text[..<range.lowerBound])
        stopped = true
      }
    }

    if trimSuffixOverlap, !suffix.isEmpty {
      let trimmed = trimExactSuffixBoundary(text, suffix: suffix)
      if trimmed.trimmed {
        text = trimmed.text
        stopped = true
      }
    }

    if stopped || rawFinishReason == "stop" {
      return (text, "stop")
    }
    if rawFinishReason == "cancelled" {
      return (text, "cancelled")
    }
    return (text, rawFinishReason)
  }
}
