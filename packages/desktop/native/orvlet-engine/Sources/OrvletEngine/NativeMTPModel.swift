// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import MLXLLM
import MLXVLM

/// The MTP head a target ships: either the MTPLX `mtp.safetensors` sidecar, or the oQ checkpoint's
/// embedded `mtp.*` / `language_model.mtp.*` tensors, which are staged into that sidecar shape.
enum NativeMTPSidecar {
  case file(LocalMLXModel.FileIdentity)
  case embedded([String: MLXArray])
  case glmTrailingLayer(Int)
}

/// The selected target model's own multi-token prediction head. The MTP sidecar is a separate
/// checkpoint artifact, but it is not a second target model and never supplies unverified output.
///
/// The ordinary MLX loader follows `model.safetensors.index.json`; a target index may intentionally
/// omit `mtp.safetensors`. MTP is therefore loaded from a private directory containing only the
/// checked target config and a link to that one checked sidecar. Its automatic weight discovery
/// cannot see or load the target's main shards a second time.
final class NativeMTPModel: @unchecked Sendable {
  static let depthRange = 1...3
  static let sidecarName = "mtp.safetensors"

  let container: MTPDrafterContainer
  /// Serializes drafter module calls across concurrent streams without holding the container's
  /// serial access for a whole generation (rows 2020/2126/2133/2298).
  let draftLock = NSLock()
  let configuredDepth: Int
  private let depthFeedback: NativeMTPDepthFeedback
  var depth: Int { depthFeedback.depth }
  let maximumBlockSize: Int?
  let requiresGreedySampling: Bool
  let selectionIdentity: String
  /// Whether image turns may run through this head. True only for a registered Gemma 4 assistant
  /// pair (specs/orvlet-engine-gemma4-mtp-v153-row-1274.md); the Qwen VLM sidecar drafts text only.
  let acceptsImages: Bool
  /// The installed assistant checkpoint's catalog id when the head is a separate assistant drafter.
  let assistantID: String?
  /// The Qwen sidecar's private staging directory; nil for an assistant loaded from its own folder.
  private let staging: NativeMTPStaging?
  /// The trained MTP-head adapter fused into this drafter at load (specs/train-mtp-adapters.md).
  let adapterID: String?
  /// Validated Wisp-2 `wisp_mtp_config_v2` contract when loaded from a Wisp-2 sidecar bundle
  /// (`specs/orvlet-engine-wisp2-mtp.md`); nil for all other MTP heads.
  let wisp2Contract: NativeWisp2MTPContract?
  /// Validated Wisp-2.1 `wisp_qwen2_eagle3_v2` contract when loaded from a Wisp-2.1 EAGLE-3 v2
  /// bundle (`specs/orvlet-engine-wisp21-eagle3.md`); nil for all other MTP heads.
  let wisp21Contract: NativeWisp21Eagle3Contract?
  var isWisp2: Bool { wisp2Contract != nil || wisp21Contract != nil }
  var isWisp21: Bool { wisp21Contract != nil }
  /// For an EAGLE-3 head (specs/orvlet-engine-eagle3-speculation-row-603.md): the target decoder
  /// layers whose input residual stream the head reads. The target emits them only while this head
  /// is loaded.
  let eagle3AuxiliaryLayers: [Int]?
  /// The EAGLE-3 head's weights identity (catalog id, size, modification time), part of the
  /// draft-tree cost table key (specs/orvlet-engine-dynamic-draft-trees.md).
  let eagle3HeadIdentity: String?
  /// Per-load acceptance scale of the draft-tree planner.
  let draftTreeAcceptance = NativeDraftTreeAcceptance()
  private let draftTreeLock = NSLock()
  private var draftTreeTable: NativeDraftTreeCostTable?
  /// This Mac's measured cost table for the loaded pair; nil keeps the chain.
  var draftTreeCosts: NativeDraftTreeCostTable? {
    get { draftTreeLock.withLock { draftTreeTable } }
    set { draftTreeLock.withLock { draftTreeTable = newValue } }
  }
  /// `LocalMLXModel.weightsBytes` already counts every selected safetensors artifact, including
  /// this sidecar, in the target's resident reservation. This lease adds only the private MTP KV
  /// cache and its bounded allocation overhead.
  private let cacheLease: NativeMemoryLease
  private let mlxPoolLease: EngineMLXMemoryPool.Lease
  private let telemetry = NativeMTPTelemetry()

  /// Candidate depths admitted by the loaded, pinned drafter runtime. The iterator's
  /// target-cache limit is checked again when a request is constructed because it may
  /// clamp the requested block independently of the MTP head.
  var supportedDepths: [Int] { Self.supportedDepths(maximumBlockSize: maximumBlockSize) }
  /// Row 1723 speed-gate source key: EAGLE-3 heads track separately from native MTP heads.
  var speedGateSource: String { eagle3AuxiliaryLayers != nil ? "eagle" : "mtp" }

  private init(container: MTPDrafterContainer, depth: Int, maximumBlockSize: Int?, requiresGreedySampling: Bool,
    selectionIdentity: String, acceptsImages: Bool = false, assistantID: String? = nil, adapterID: String? = nil,
    wisp2Contract: NativeWisp2MTPContract? = nil,
    wisp21Contract: NativeWisp21Eagle3Contract? = nil,
    staging: NativeMTPStaging?, cacheLease: NativeMemoryLease, mlxPoolLease: EngineMLXMemoryPool.Lease) {
    self.container = container
    self.configuredDepth = depth
    self.depthFeedback = NativeMTPDepthFeedback(depth: depth,
      supportedDepths: Self.supportedDepths(maximumBlockSize: maximumBlockSize))
    self.maximumBlockSize = maximumBlockSize
    self.requiresGreedySampling = requiresGreedySampling
    self.selectionIdentity = selectionIdentity
    self.acceptsImages = acceptsImages
    self.assistantID = assistantID
    self.adapterID = adapterID
    self.wisp2Contract = wisp2Contract
    self.wisp21Contract = wisp21Contract
    self.eagle3AuxiliaryLayers = nil
    self.eagle3HeadIdentity = nil
    self.staging = staging
    self.cacheLease = cacheLease
    self.mlxPoolLease = mlxPoolLease
  }

  /// An EAGLE-3 head loaded from its own folder (`headID` is its catalog id).
  init(eagle3 container: MTPDrafterContainer, depth: Int, maximumBlockSize: Int?, selectionIdentity: String,
    headID: String, headIdentity: String, auxiliaryLayers: [Int], cacheLease: NativeMemoryLease,
    mlxPoolLease: EngineMLXMemoryPool.Lease) {
    self.container = container
    self.configuredDepth = depth
    self.depthFeedback = NativeMTPDepthFeedback(depth: depth,
      supportedDepths: Self.supportedDepths(maximumBlockSize: maximumBlockSize))
    self.maximumBlockSize = maximumBlockSize
    self.requiresGreedySampling = false
    self.selectionIdentity = selectionIdentity
    self.acceptsImages = false
    self.assistantID = headID
    self.adapterID = nil
    self.wisp2Contract = nil
    self.wisp21Contract = nil
    self.eagle3AuxiliaryLayers = auxiliaryLayers
    self.eagle3HeadIdentity = headIdentity
    self.staging = nil
    self.cacheLease = cacheLease
    self.mlxPoolLease = mlxPoolLease
  }

  var acceptance: Double? { telemetry.acceptance }

  /// Fixed-size count summary for the latest completed request, owned by this target's MTP head.
  var latestVerification: NativeSpeculativeVerification? { telemetry.latestVerification }

  func record(_ info: GenerateCompletionInfo, depth: Int, adaptDepth: Bool) {
    telemetry.record(proposed: info.proposedDraftTokens, accepted: info.acceptedDraftTokens,
      passthroughReason: info.passthroughReason, verification: info.speculativeDecodingTelemetry)
    if adaptDepth, let counts = info.speculativeDecodingTelemetry {
      depthFeedback.record(depth: depth, proposed: counts.draftTokenCount, accepted: counts.acceptedDraftTokenCount)
    }
  }

  /// `depth` is the number of candidate tokens; MLX's iterator counts the verifier bonus position
  /// too, so a depth of 1, 2 or 3 maps to block sizes 2, 3 or 4.
  static func blockSize(depth: Int, maximumBlockSize: Int?) throws -> Int {
    guard depthRange.contains(depth) else {
      throw CoreFailure(code: "invalid_input", message: "mtpDepth must be from 1 to 3.")
    }
    let size = depth + 1
    guard maximumBlockSize.map({ size <= $0 }) ?? true else {
      throw CoreFailure(code: "unavailable_capability",
        message: "The selected model's native MTP head cannot produce the requested verification depth.")
    }
    return size
  }

  static func supportedDepths(maximumBlockSize: Int?) -> [Int] {
    depthRange.filter { (try? blockSize(depth: $0, maximumBlockSize: maximumBlockSize)) != nil }
  }

  static func load(_ selection: LocalMLXModel, depth: Int, adapter: EngineResolvedMTPAdapter? = nil,
    textOnly: Bool = false, core: EngineGovernor) async throws -> NativeMTPModel {
    guard depthRange.contains(depth) else {
      throw CoreFailure(code: "invalid_input", message: "mtpDepth must be from 1 to 3.")
    }
    try selection.validate()
    guard selection.loader == .language || selection.loader == .vision else {
      throw unsupported("Native MTP requires a local MLX language model with its own compatible MTP head.")
    }
    let metadata = try inspect(selection)
    _ = try blockSize(depth: depth, maximumBlockSize: metadata.maximumRequestedBlockSize)
    let cacheBytes = try privateCacheBytes(metadata: metadata, contextTokens: selection.contextTokens)
    let cacheLease = try core.reserveModelMemory(
      NativeMemoryEstimate(weightsBytes: metadata.additionalWeightBytes, cacheBytes: cacheBytes, overheadBytes: 128 << 20), job: UUID().uuidString,
      advice: "Load the model with a shorter context or without native MTP.")

    try Task.checkCancellation()
    if let wisp21 = metadata.wisp21 {
      await NativeWisp21Eagle3Registration.register()
      let factory = MTPDrafterModelFactory.shared
      let mlxPoolLease = EngineMLXMemoryPool.shared.acquire()
      defer { withExtendedLifetime(mlxPoolLease) {} }
      let context = try NativeWisp21Eagle3Registration.loadDirect(
        directory: selection.directory, contract: wisp21)
      guard context.model is NativeWisp21Eagle3DraftModel else {
        throw CoreFailure(code: "provider_failure", message: "Wisp-2.1 bundle did not resolve to NativeWisp21Eagle3DraftModel.")
      }
      try Task.checkCancellation()
      try selection.validate()
      let container = factory._wrap(context)
      let capabilities = await container.perform {
        (maximumBlockSize: $0.model.maximumBlockSize, requiresGreedySampling: $0.model.requiresGreedySampling)
      }
      guard supportedDepths(maximumBlockSize: capabilities.maximumBlockSize).contains(depth) else {
        throw CoreFailure(code: "unavailable_capability",
          message: "The selected Wisp-2.1 EAGLE-3 runtime does not support the requested depth.")
      }
      return NativeMTPModel(container: container, depth: depth, maximumBlockSize: capabilities.maximumBlockSize,
        requiresGreedySampling: capabilities.requiresGreedySampling,
        selectionIdentity: selection.identity, adapterID: adapter?.id, wisp21Contract: wisp21,
        staging: nil, cacheLease: cacheLease, mlxPoolLease: mlxPoolLease)
    }
    let sidecar: NativeMTPSidecar
    if case .glmTrailingLayer(let layer) = metadata.sidecar {
      guard let embedded = try embeddedMTP(selection, trailingLayer: layer) else {
        throw unsupported("No GLM NextN tensors were found.")
      }
      sidecar = .embedded(embedded.arrays)
    } else {
      sidecar = metadata.sidecar
    }
    let staging = try NativeMTPStaging(selection: selection, sidecar: sidecar,
      drafterModelType: metadata.drafterModelType, textOnly: textOnly || metadata.wisp2 != nil)
    await Qwen35TextMTPRegistration.register()
    await Qwen35VLMMTPRegistration.register()
    await NemotronHMTPRegistration.register()
    await NativeQwen4ExpMTPRegistration.register()
    await NativeWisp2MTPRegistration.register()
    await NativeGlm53FlashDrafter.register()
    let factory = MTPDrafterModelFactory.shared
    let configuration = ModelConfiguration(directory: staging.directory, defaultPrompt: "")
    var resolved = configuration.resolved(modelDirectory: staging.directory, tokenizerDirectory: staging.directory)
    // The staging directory is proven to contain exactly one safetensors file: the target's MTP
    // sidecar. `allFilesPresent` is safe here and remains unsafe for the full target directory.
    resolved.weightFileSelection = .allFilesPresent
    let mlxPoolLease = EngineMLXMemoryPool.shared.acquire()
    defer { withExtendedLifetime(mlxPoolLease) {} }
    let context: MTPDrafterContext
    if let wisp2 = metadata.wisp2 {
      context = try await NativeWisp2MTPRegistration.$activeLoadContext.withValue(
        .init(contract: wisp2, preconvertedNorms: metadata.wisp2PreconvertedNorms)
      ) {
        try await factory._load(configuration: resolved, tokenizerLoader: NativeMLXTokenizerLoader())
      }
      guard context.model is NativeWisp2MTPDraftModel else {
        throw CoreFailure(code: "provider_failure", message: "Wisp-2 MTP bundle did not resolve to NativeWisp2MTPDraftModel.")
      }
    } else {
      context = try await factory._load(configuration: resolved, tokenizerLoader: NativeMLXTokenizerLoader())
    }
    try Task.checkCancellation()
    try selection.validate()
    let container = factory._wrap(context)
    let capabilities = await container.perform {
      (maximumBlockSize: $0.model.maximumBlockSize, requiresGreedySampling: $0.model.requiresGreedySampling)
    }
    guard supportedDepths(maximumBlockSize: capabilities.maximumBlockSize).contains(depth) else {
      throw CoreFailure(code: "unavailable_capability",
        message: "The selected model's loaded MTP runtime does not support the requested depth.")
    }
    if let adapter {
      // The adapter was resolved against this exact selection; its delta changes only the private
      // drafter's head parameters, never the target model.
      guard adapter.baseCheckpointSHA256 == selection.identity.lowercased() else {
        throw CoreFailure(code: "invalid_input", message: "The MTP adapter was trained on another checkpoint.")
      }
      try await container.perform { context in
        guard let module = context.model as? Module else {
          throw CoreFailure(code: "unavailable_capability", message: "The loaded MTP drafter cannot take an adapter.")
        }
        try adapter.apply(to: module)
        eval(module.parameters())
      }
    }
    try await container.perform { context in
      try (context.model as? NativeQwen4ExpMTPDraftModel)?.prepare()
    }
    return NativeMTPModel(container: container, depth: depth, maximumBlockSize: capabilities.maximumBlockSize,
      requiresGreedySampling: capabilities.requiresGreedySampling,
      selectionIdentity: selection.identity, adapterID: adapter?.id, wisp2Contract: metadata.wisp2,
      staging: staging, cacheLease: cacheLease, mlxPoolLease: mlxPoolLease)
  }

  /// Loads an already-installed Gemma 4 assistant checkpoint as the selected Gemma 4 VLM target's
  /// MTP drafter (specs/orvlet-engine-gemma4-mtp-v153-row-1274.md). The assistant is a separate
  /// folder, so its weights are not in the target's resident reservation: they are reserved here
  /// together with the drafter's bounded working overhead. Nothing is staged, downloaded or
  /// rewritten; the target decides every emitted token.
  static func loadAssistant(_ selection: LocalMLXModel, assistant: EngineCatalogEntry, depth: Int,
    core: EngineGovernor) async throws -> NativeMTPModel {
    guard depthRange.contains(depth) else {
      throw CoreFailure(code: "invalid_input", message: "mtpDepth must be from 1 to 3.")
    }
    try selection.validate()
    guard selection.loader == .vision else {
      throw unsupported("A Gemma 4 assistant drafts for a local Gemma 4 MLX vision-language target.")
    }
    let targetFamily = selection.loadConfiguration.family
    let prepared = try NativeGemma4AssistantMTPRow1274.prepareLocal(
      directory: URL(fileURLWithPath: assistant.path, isDirectory: true), targetFamily: targetFamily)
    // The drafter attends over the target's shared key/value state and keeps no cache of its own;
    // its working set is its weights plus activations for one block, bounded by this overhead.
    let lease = try core.reserveModelMemory(
      NativeMemoryEstimate(weightsBytes: prepared.weightsBytes, overheadBytes: 256 << 20), job: UUID().uuidString,
      advice: "Load the model with a shorter context or without the Gemma 4 assistant.")
    try Task.checkCancellation()
    let mlxPoolLease = EngineMLXMemoryPool.shared.acquire()
    defer { withExtendedLifetime(mlxPoolLease) {} }
    let loaded = try await NativeGemma4AssistantMTPRow1274.load(prepared)
    try Task.checkCancellation()
    try selection.validate()
    let capabilities = await loaded.container.perform {
      (maximumBlockSize: $0.model.maximumBlockSize, requiresGreedySampling: $0.model.requiresGreedySampling)
    }
    guard supportedDepths(maximumBlockSize: capabilities.maximumBlockSize).contains(depth) else {
      throw CoreFailure(code: "unavailable_capability",
        message: "The selected Gemma 4 assistant does not support the requested depth.")
    }
    return NativeMTPModel(container: loaded.container, depth: depth, maximumBlockSize: capabilities.maximumBlockSize,
      requiresGreedySampling: capabilities.requiresGreedySampling, selectionIdentity: selection.identity,
      acceptsImages: NativeGemma4AssistantMTPRow1274.acceptsImages(
        targetFamily: targetFamily, assistantFamily: loaded.assistantFamily, hasImages: true),
      assistantID: assistant.id, staging: nil, cacheLease: lease, mlxPoolLease: mlxPoolLease)
  }

  /// Whether a checkpoint's index embeds an MTP head (`mtp.*`, `language_model.mtp.*`, `model.mtp.*`,
  /// or `model.language_model.mtp.*`). Pinned VLM loaders (Qwen3.5 VLM) skip their tensor sanitizer
  /// for MLX-format shards, so such a pack cannot load as a vision model unless its model class
  /// always sanitizes MLX shards (`NativeQwen4ExpModel`).
  static func hasEmbeddedHead(_ directory: URL) -> Bool {
    let url = directory.appendingPathComponent("model.safetensors.index.json")
    guard let data = try? Data(contentsOf: url), data.count <= 64 * 1024 * 1024,
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let weightMap = root["weight_map"] as? [String: String]
    else { return false }
    return weightMap.keys.contains { Self.normalizedEmbeddedMTPName($0) != nil }
  }

  /// Normalizes any embedded MTP tensor or quantization key to the canonical `mtp.*` namespace,
  /// or returns nil for keys outside the MTP head.
  static func normalizedEmbeddedMTPName(_ key: String) -> String? {
    for prefix in ["model.language_model.mtp.", "language_model.mtp.", "model.mtp.", "mtp."]
    where key.hasPrefix(prefix) {
      return "mtp." + String(key.dropFirst(prefix.count))
    }
    return nil
  }

  private struct CheckpointMetadata {
    let sidecar: NativeMTPSidecar
    let maximumRequestedBlockSize: Int?
    /// The `model_type` the private staging config names, which selects the pinned drafter
    /// registration and therefore whether its loader adds 1 to the head's RMSNorm weights.
    let drafterModelType: String?
    let cacheLayers: Int
    let kvHeads: Int
    let headDimension: Int
    /// Extra per-token per-layer bytes for model-specific attention lanes (e.g. qwen4_exp QSA indexer).
    let extraPerTokenLayerBytes: UInt64
    var wisp2: NativeWisp2MTPContract? = nil
    var wisp2PreconvertedNorms: Bool = false
    var wisp21: NativeWisp21Eagle3Contract? = nil
    var additionalWeightBytes: UInt64 = 0
  }

  private static func inspect(_ selection: LocalMLXModel) throws -> CheckpointMetadata {
    let configURL = selection.directory.appendingPathComponent("config.json")
    guard let configFile = selection.files.first(where: { $0.name == "config.json" }),
      try LocalMLXModel.fileIdentity(configURL) == configFile,
      configFile.size <= 16 * 1024 * 1024,
      let root = try JSONSerialization.jsonObject(with: Data(contentsOf: configURL)) as? [String: Any]
    else { throw unsupported("Native MTP needs an unchanged, readable config.json.") }
    let text = (root["text_config"] as? [String: Any])
      ?? (root["llm_config"] as? [String: Any]) ?? root
    let modelType = (text["model_type"] as? String) ?? (root["model_type"] as? String)
    // Wisp-2.1 EAGLE-3 v2 (`wisp_qwen2_eagle3_v2`, `specs/orvlet-engine-wisp21-eagle3.md`):
    // Pure Full-Attention Qwen2 trunk paired with unprefixed `mtp_eagle3.safetensors` + `d2t`/`t2d`.
    if let wisp21 = try NativeWisp21Eagle3Contract.inspect(directory: selection.directory, configRoot: root) {
      let sidecarURL = selection.directory.appendingPathComponent(wisp21.sidecarFile)
      let file = try LocalMLXModel.fileIdentity(sidecarURL)
      if let recorded = selection.files.first(where: { $0.name == wisp21.sidecarFile }), recorded != file {
        throw unsupported("The Wisp-2.1 EAGLE-3 sidecar changed after model inspection.")
      }
      guard targetWeightSelectionExcludesMTP(selection, sidecar: wisp21.sidecarFile) else {
        throw unsupported("The target's normal weight selection may include the Wisp-2.1 EAGLE-3 sidecar; this checkpoint cannot be loaded safely.")
      }
      return CheckpointMetadata(
        sidecar: .file(file),
        maximumRequestedBlockSize: 4,
        drafterModelType: NativeWisp21Eagle3Contract.drafterModelType,
        cacheLayers: 1,
        kvHeads: wisp21.mtpNumKVHeads,
        headDimension: wisp21.headDim,
        extraPerTokenLayerBytes: 0,
        wisp21: wisp21
      )
    }
    // Row 2010: Nemotron-H keeps its head in `mtp.*` of the main shards, described by
    // `mtp_layers_block_type` (specs/mtp-head-admission-rows-2010-2013.md); its private cache holds
    // one key/value pair per attention block of the head.
    let isNemotronH = modelType == "nemotron_h" || modelType == "nemotron_h_omni"
    let isQwen4Exp = modelType == "qwen4_exp" || modelType == "qwen4_exp_text"
    if ["glm5_next", "glm5_next_text"].contains(modelType ?? "") {
      return try inspectGlmFlash(selection, root: root)
    }
    guard isNemotronH || isQwen4Exp || ["qwen3_5", "qwen3_5_moe", "qwen3_5_text", "qwen3_5_moe_text"]
      .contains(modelType ?? "")
    else {
      throw unsupported("No native MTP adapter is registered for this target model type.")
    }
    let layerCount: Int
    if isNemotronH {
      let blocks = (text["mtp_layers_block_type"] as? [String])
        ?? (root["mtp_layers_block_type"] as? [String]) ?? []
      let nextn = (text["num_nextn_predict_layers"] as? Int)
        ?? (root["num_nextn_predict_layers"] as? Int) ?? 0
      guard !blocks.isEmpty, blocks.count <= 8, blocks.allSatisfy({ ["attention", "moe"].contains($0) }),
        nextn >= 1
      else { throw unsupported("The target config does not declare a supported Nemotron-H MTP head.") }
      layerCount = blocks.filter { $0 == "attention" }.count
    } else if isQwen4Exp {
      let mtpObject = text["mtp"] as? [String: Any]
      layerCount =
        (text["mtp_num_hidden_layers"] as? Int)
        ?? (mtpObject?["num_hidden_layers"] as? Int)
        ?? (text["num_nextn_predict_layers"] as? Int)
        ?? (root["mtp_num_hidden_layers"] as? Int)
        ?? (root["num_nextn_predict_layers"] as? Int)
        ?? 0
    } else {
      layerCount = (text["mtp_num_hidden_layers"] as? Int) ?? (root["mtp_num_hidden_layers"] as? Int) ?? 0
    }
    guard (1...32).contains(layerCount) else {
      throw unsupported("The target config does not declare a supported MTP head depth.")
    }
    guard let kvHeads = text["num_key_value_heads"] as? Int, (1...4096).contains(kvHeads),
      let headDimension = (text["head_dim"] as? Int)
        ?? ((text["hidden_size"] as? Int).flatMap { hidden in
          (text["num_attention_heads"] as? Int).flatMap { heads in heads > 0 && hidden % heads == 0 ? hidden / heads : nil }
        }), (1...65_536).contains(headDimension)
    else { throw unsupported("The target config does not provide safe MTP cache dimensions.") }
    let extraPerTokenLayerBytes: UInt64
    if isQwen4Exp {
      let indexerDim = (text["indexer_head_dim"] as? Int) ?? 128
      let compressRatio = max(1, (text["indexer_compress_ratio"] as? Int) ?? 4)
      guard (1...4096).contains(indexerDim) else {
        throw unsupported("The target config does not provide safe qwen4_exp MTP indexer dimensions.")
      }
      // Raw 16-bit indexer keys plus derived pooled block keys (matches KVCacheGeometry).
      extraPerTokenLayerBytes = UInt64(indexerDim * 2) + UInt64((indexerDim * 2 + compressRatio - 1) / compressRatio)
    } else {
      extraPerTokenLayerBytes = 0
    }

    // Wisp-2 native MTP bundle (`mtp_config.json` + `mtp.safetensors` + `d2t.npy`;
    // `specs/orvlet-engine-wisp2-mtp.md`). Fails closed whenever `mtp_config.json` is present and invalid.
    if let wisp2 = try NativeWisp2MTPContract.inspect(directory: selection.directory, configRoot: root) {
      let sidecarURL = selection.directory.appendingPathComponent(wisp2.sidecarFile)
      let file = try LocalMLXModel.fileIdentity(sidecarURL)
      if let recorded = selection.files.first(where: { $0.name == wisp2.sidecarFile }), recorded != file {
        throw unsupported("The Wisp-2 MTP sidecar changed after model inspection.")
      }
      guard targetWeightSelectionExcludesMTP(selection) else {
        throw unsupported("The target's normal weight selection may include the MTP sidecar; this checkpoint cannot be loaded safely with native MTP.")
      }
      let convention = try sidecarNormConvention(at: sidecarURL, size: file.size)
      if wisp2.normsShifted == true && convention == .zeroCentred {
        throw CoreFailure(code: "invalid_input",
          message: "Wisp-2 meta.json declares shifted norms, but mtp.safetensors stores zero-centred norms.")
      }
      if wisp2.normsShifted == false && convention == .final {
        throw CoreFailure(code: "invalid_input",
          message: "Wisp-2 meta.json declares unshifted norms, but mtp.safetensors stores shifted norms.")
      }
      let preconverted = wisp2.normsShifted ?? (convention != .zeroCentred)
      return CheckpointMetadata(
        sidecar: .file(file),
        maximumRequestedBlockSize: 4,
        drafterModelType: NativeWisp2MTPContract.drafterModelType,
        cacheLayers: wisp2.numMTPLayers,
        kvHeads: kvHeads,
        headDimension: headDimension,
        extraPerTokenLayerBytes: 0,
        wisp2: wisp2,
        wisp2PreconvertedNorms: preconverted
      )
    }

    let sidecar: NativeMTPSidecar
    let convention: NormConvention
    if let file = selection.files.first(where: { $0.name == sidecarName }), file.size > 8,
      try LocalMLXModel.fileIdentity(selection.directory.appendingPathComponent(sidecarName)) == file
    {
      guard targetWeightSelectionExcludesMTP(selection) else {
        throw unsupported("The target's normal weight selection may include the MTP sidecar; this checkpoint cannot be loaded safely with native MTP.")
      }
      try validateSidecarHeader(at: URL(fileURLWithPath: file.path), size: file.size)
      convention = try sidecarNormConvention(at: URL(fileURLWithPath: file.path), size: file.size)
      sidecar = .file(file)
    } else if let embedded = try embeddedMTP(selection) {
      // An oQ or Nemotron-H checkpoint keeps its MTP head in the main shards; the target sanitizer
      // drops those tensors, and this runtime stages exactly them as the sidecar it loads.
      guard !embedded.arrays.isEmpty else {
        throw unsupported("The target's embedded MTP head contains no weights.")
      }
      var arrays = embedded.arrays
      if isNemotronH {
        if let plan = try NativeMTPHeadAdmission.plan(directory: selection.directory, configuration: root) {
          _ = try NativeMTPHeadAdmission.requireComplete(plan)
        }
        arrays = try normalizeNemotronHEmbeddedWeights(arrays, configuration: root)
      }
      convention = try normConvention(arrays)
      sidecar = .embedded(arrays)
    } else {
      throw unsupported("The selected target has no completed native MTP sidecar.")
    }
    let drafterModelType = try drafterModelType(rootModelType: root["model_type"] as? String, convention: convention)
    // The pinned Qwen3.5, Nemotron-H, and qwen4_exp heads chain their own output for up to three candidates
    // (block size 4); the loaded drafter's runtime capability is checked again after loading.
    return CheckpointMetadata(sidecar: sidecar, maximumRequestedBlockSize: 4, drafterModelType: drafterModelType,
      cacheLayers: layerCount, kvHeads: kvHeads, headDimension: headDimension,
      extraPerTokenLayerBytes: extraPerTokenLayerBytes, wisp2: nil, wisp2PreconvertedNorms: false)
  }

  private static func inspectGlmFlash(_ selection: LocalMLXModel, root: [String: Any]) throws -> CheckpointMetadata {
    let c = try NativeGlm5NextContract(data: JSONSerialization.data(withJSONObject: root))
    guard c.mtpLayerCount == 1 else { throw unsupported("GLM NextN requires a single head.") }
    let sidecar: NativeMTPSidecar
    var additionalWeightBytes: UInt64 = 0
    if let file = selection.files.first(where: { $0.name == sidecarName }) {
      guard try LocalMLXModel.fileIdentity(selection.directory.appendingPathComponent(sidecarName)) == file,
        targetWeightSelectionExcludesMTP(selection) else { throw unsupported("Unsafe GLM NextN sidecar selection.") }
      try validateSidecarHeader(at: URL(fileURLWithPath: file.path), size: file.size)
      sidecar = .file(file)
      if !selection.weightShardBytes.isEmpty && selection.weightShardBytes[file.name] == nil {
        additionalWeightBytes = file.size
      }
    } else {
      sidecar = .glmTrailingLayer(c.layerCount)
    }
    // Price the entire transactional indexer + latent cache explicitly; it has no ordinary K/V pair.
    return CheckpointMetadata(sidecar: sidecar, maximumRequestedBlockSize: 2, drafterModelType: "glm5_next",
      cacheLayers: 1, kvHeads: 1, headDimension: 0,
      extraPerTokenLayerBytes: glmCacheBytesPerToken(c), additionalWeightBytes: additionalWeightBytes)
  }

  static func glmCacheBytesPerToken(_ contract: NativeGlm5NextContract) -> UInt64 {
    UInt64(contract.kvLoraRank + 1 + contract.indexWidth) * 2
  }

  /// Stacks unfused `mtp.layers.<i>.mixer.experts.<e>.{up_proj,down_proj}` tensors into the
  /// `switch_mlp.{fc1,fc2}` layout expected by `NemotronHMTPDraftModel` (row 2010). Checkpoints
  /// that already store stacked `switch_mlp.*` tensors pass through unchanged.
  static func normalizeNemotronHEmbeddedWeights(
    _ arrays: [String: MLXArray], configuration: [String: Any]
  ) throws -> [String: MLXArray] {
    let text = (configuration["text_config"] as? [String: Any])
      ?? (configuration["llm_config"] as? [String: Any]) ?? configuration
    let blocks = (text["mtp_layers_block_type"] as? [String])
      ?? (configuration["mtp_layers_block_type"] as? [String]) ?? []
    let expertCount = (text["n_routed_experts"] as? Int)
      ?? (configuration["n_routed_experts"] as? Int) ?? 0
    guard expertCount > 0 else { return arrays }
    var result = arrays
    for (index, kind) in blocks.enumerated() where kind == "moe" {
      let prefix = "mtp.layers.\(index).mixer"
      for (source, target) in [("up_proj", "fc1"), ("down_proj", "fc2")] {
        let stackedWeight = "\(prefix).switch_mlp.\(target).weight"
        guard result[stackedWeight] == nil,
          result["\(prefix).experts.0.\(source).weight"] != nil else { continue }
        for suffix in ["weight", "scales", "biases"] {
          let firstKey = "\(prefix).experts.0.\(source).\(suffix)"
          guard result[firstKey] != nil else {
            if suffix == "weight" {
              throw unsupported("The target's embedded Nemotron-H MTP head is missing \(firstKey).")
            }
            continue
          }
          var slices: [MLXArray] = []
          slices.reserveCapacity(expertCount)
          for expert in 0 ..< expertCount {
            let key = "\(prefix).experts.\(expert).\(source).\(suffix)"
            guard let slice = result.removeValue(forKey: key) else {
              throw unsupported("The target's embedded Nemotron-H MTP head is missing \(key).")
            }
            slices.append(slice)
          }
          result["\(prefix).switch_mlp.\(target).\(suffix)"] = MLX.stacked(slices)
        }
      }
    }
    return result
  }

  struct EmbeddedMTP {
    let arrays: [String: MLXArray]
  }

  /// Reads the MTP tensors an oQ or Nemotron-H checkpoint embeds in its main shards (or single
  /// `model.safetensors` file). The names are normalized to the `mtp.*` contract of
  /// `mtp.safetensors`; no other tensor is touched.
  static func embeddedMTP(_ selection: LocalMLXModel, trailingLayer: Int? = nil) throws -> EmbeddedMTP? {
    let trailing = trailingLayer.map { ["model.language_model.layers.\($0).", "model.layers.\($0)."] } ?? []
    let prefixes = trailing + ["mtp.", "language_model.mtp.", "model.mtp.", "model.language_model.mtp."]
    func normalize(_ name: String) -> String? {
      prefixes.first(where: name.hasPrefix).map { "mtp." + name.dropFirst($0.count) }
    }
    let indexURL = selection.directory.appendingPathComponent("model.safetensors.index.json")
    guard let data = try? Data(contentsOf: indexURL) else {
      let singleURL = selection.directory.appendingPathComponent("model.safetensors")
      guard FileManager.default.fileExists(atPath: singleURL.path) else { return nil }
      let loaded = try NativeSafetensorsSlice.load(url: singleURL, names: [],
        prefixes: prefixes, device: .cpu)
      guard !loaded.arrays.isEmpty else { return nil }
      var arrays: [String: MLXArray] = [:]
      for (name, array) in loaded.arrays {
        guard let normalized = normalize(name), arrays[normalized] == nil else {
          throw unsupported("The target's embedded MTP head contains \(name), which is outside mtp.*.")
        }
        arrays[normalized] = array
      }
      return EmbeddedMTP(arrays: arrays)
    }
    guard data.count <= 64 * 1024 * 1024,
      let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let weightMap = root["weight_map"] as? [String: String], !weightMap.isEmpty
    else { throw unsupported("The target's safetensors index is not readable for its embedded MTP head.") }
    var byShard: [String: [String]] = [:]
    var seen = Set<String>()
    for (tensor, shard) in weightMap {
      guard let normalized = normalize(tensor) else { continue }
      guard !shard.isEmpty, !shard.contains("/"), !shard.contains("\\"), shard.hasSuffix(".safetensors"),
        seen.insert(normalized).inserted
      else { throw unsupported("The target's embedded MTP head has an unsafe or duplicate tensor name.") }
      byShard[shard, default: []].append(tensor)
    }
    guard !byShard.isEmpty else { return nil }
    var arrays: [String: MLXArray] = [:]
    for shard in byShard.keys.sorted() {
      let url = selection.directory.appendingPathComponent(shard)
      let selection = try NativeSafetensorsSlice.load(url: url, names: Set(byShard[shard]!),
        prefixes: [], device: .cpu)
      for (name, array) in selection.arrays {
        guard let normalized = normalize(name) else {
          throw unsupported("The target's embedded MTP head contains \(name), which is outside mtp.*.")
        }
        arrays[normalized] = array
      }
    }
    return EmbeddedMTP(arrays: arrays)
  }

  /// The same norm-convention classification as `sidecarNormConvention`, read from the embedded
  /// arrays instead of a file.
  private static func normConvention(_ arrays: [String: MLXArray]) throws -> NormConvention {
    let queryKeySuffixes = ["self_attn.q_norm.weight", "self_attn.k_norm.weight"]
    let lowSuffixes = ["input_layernorm.weight", "post_attention_layernorm.weight",
      "pre_fc_norm_hidden.weight", "pre_fc_norm_embedding.weight"]
    var queryKeyMeans: [Double] = [], lowMeans: [Double] = []
    for (name, array) in arrays where name.hasPrefix("mtp.") {
      guard array.ndim == 1, array.size > 0, array.dtype.isFloatingPoint else { continue }
      let isQueryKey = queryKeySuffixes.contains { name.hasSuffix($0) }
      let isLow = lowSuffixes.contains { name.hasSuffix($0) }
      guard isQueryKey || isLow else { continue }
      let mean = array.asType(.float32).mean().item(Float.self)
      guard mean.isFinite else { continue }
      if isQueryKey { queryKeyMeans.append(Double(mean)) } else { lowMeans.append(Double(mean)) }
    }
    guard let queryKey = queryKeyMeans.max(), let low = lowMeans.min() else { return .unknown }
    return queryKey < 1.25 && low < 0.5 ? .zeroCentred : .final
  }

  /// The target is loaded through the pinned factory's ordinary `automatic` weight selection. Prove
  /// that it selects target shards without this MTP artifact before allowing the separate factory
  /// load; otherwise the same sidecar could be loaded twice or folded into the target model.
  static func targetWeightSelectionExcludesMTP(
    _ selection: LocalMLXModel,
    sidecar: String = NativeMTPModel.sidecarName
  ) -> Bool {
    let directory = selection.directory
    let indexURL = directory.appendingPathComponent("model.safetensors.index.json")
    if FileManager.default.fileExists(atPath: indexURL.path) {
      guard let indexFile = selection.files.first(where: { $0.name == indexURL.lastPathComponent }),
        indexFile.size <= 64 * 1024 * 1024,
        let data = try? Data(contentsOf: indexURL),
        let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let weightMap = root["weight_map"] as? [String: String], !weightMap.isEmpty,
        weightMap.count <= 250_000 else { return false }
      let paths = Array(Set(weightMap.values))
      let allIndexedFilesPresent = paths.allSatisfy { path in
        !path.isEmpty && !path.hasPrefix("/") && !path.split(separator: "/").contains("..")
          && FileManager.default.fileExists(atPath: directory.appendingPathComponent(path).path)
      }
      if allIndexedFilesPresent {
        return !weightMap.keys.contains(where: { $0.hasPrefix("mtp.") })
          && !paths.contains(where: { URL(fileURLWithPath: $0).lastPathComponent == sidecar })
      }
    }

    // With no usable index the pinned loader selects model*.safetensors, then weight*.safetensors,
    // then every safetensors file. A recognized target shard makes the fallback exclude mtp.*.
    return selection.files.contains { file in
      file.name != sidecar && file.name.hasSuffix(".safetensors")
        && (file.name.hasPrefix("model") || file.name.hasPrefix("weight"))
    }
  }

  /// How the sidecar stores its RMSNorm weights. Qwen3.5 checkpoints exported from the reference
  /// weights keep them zero-centred (the loader must add 1); converted MLX sidecars, including the
  /// MTPLX releases, already store the final `1 + w` values. Loading a converted head through the
  /// zero-centred path adds 1 a second time and degrades every proposal.
  enum NormConvention: Equatable { case zeroCentred, final, unknown }

  /// Classifies the head's 1-D norm weights by their means: final query/key norms sit at 1.7 or
  /// more and zero-centred ones near 0.75; final input/post/pre-fc norms sit at 0.85 or more and
  /// zero-centred ones below 0.5. Zero-centred needs both signals, as in the MTPLX loader.
  static func sidecarNormConvention(at url: URL, size: UInt64) throws -> NormConvention {
    let file = try FileHandle(forReadingFrom: url)
    defer { try? file.close() }
    let prefix = try readExactly(8, from: file)
    let headerLength = prefix.withUnsafeBytes { $0.loadUnaligned(as: UInt64.self).littleEndian }
    guard headerLength > 0, headerLength <= 16 * 1024 * 1024, 8 + headerLength < size,
      let header = try JSONSerialization.jsonObject(with: readExactly(Int(headerLength), from: file)) as? [String: Any]
    else { throw unsupported("The target's native MTP sidecar has an invalid safetensors header.") }
    let queryKeySuffixes = ["self_attn.q_norm.weight", "self_attn.k_norm.weight"]
    let lowSuffixes = ["input_layernorm.weight", "post_attention_layernorm.weight",
      "pre_fc_norm_hidden.weight", "pre_fc_norm_embedding.weight"]
    var queryKeyMeans: [Double] = []
    var lowMeans: [Double] = []
    for (name, raw) in header.sorted(by: { $0.key < $1.key }) where name.hasPrefix("mtp.") {
      let isQueryKey = queryKeySuffixes.contains { name.hasSuffix($0) }
      let isLow = lowSuffixes.contains { name.hasSuffix($0) }
      guard isQueryKey || isLow, let descriptor = raw as? [String: Any],
        let shape = descriptor["shape"] as? [Int], shape.count == 1, (1...65_536).contains(shape[0]),
        let dtype = descriptor["dtype"] as? String,
        let offsets = descriptor["data_offsets"] as? [NSNumber], offsets.count == 2 else { continue }
      let width: Int
      switch dtype { case "BF16", "F16": width = 2; case "F32": width = 4; default: continue }
      let start = offsets[0].uint64Value, end = offsets[1].uint64Value
      guard end >= start, end - start == UInt64(shape[0] * width), 8 + headerLength + end <= size else { continue }
      try file.seek(toOffset: 8 + headerLength + start)
      let bytes = try readExactly(Int(end - start), from: file)
      let mean = bytes.withUnsafeBytes { buffer -> Double in
        var total = 0.0
        for index in 0..<shape[0] {
          switch dtype {
          case "BF16":
            let bits = UInt32(buffer.loadUnaligned(fromByteOffset: index * 2, as: UInt16.self).littleEndian) << 16
            total += Double(Float(bitPattern: bits))
          case "F16":
            total += Double(Float(Float16(bitPattern: buffer.loadUnaligned(fromByteOffset: index * 2, as: UInt16.self).littleEndian)))
          default:
            total += Double(Float(bitPattern: buffer.loadUnaligned(fromByteOffset: index * 4, as: UInt32.self).littleEndian))
          }
        }
        return total / Double(shape[0])
      }
      guard mean.isFinite else { continue }
      if isQueryKey { queryKeyMeans.append(mean) } else { lowMeans.append(mean) }
    }
    guard let queryKey = queryKeyMeans.max(), let low = lowMeans.min() else { return .unknown }
    return queryKey < 1.25 && low < 0.5 ? .zeroCentred : .final
  }

  /// Selects the pinned registration whose norm handling matches the sidecar. A nested Qwen3.5
  /// config with final-convention norms is staged as `qwen3_5_mtp`, the pinned registration that
  /// keeps them unchanged; every other combination keeps its own type or is refused.
  static func drafterModelType(rootModelType: String?, convention: NormConvention) throws -> String? {
    switch (rootModelType, convention) {
    case ("qwen3_5", .final), ("qwen3_5_moe", .final): return "qwen3_5_mtp"
    case ("qwen3_5_mtp", .zeroCentred):
      throw unsupported("The target config declares converted MTP norms, but the sidecar stores zero-centred ones.")
    case ("qwen3_5_text", .final):
      throw unsupported("This flat Qwen3.5 text config has no pinned MTP registration for converted head norms.")
    default: return rootModelType
    }
  }

  /// The runtime model capability is checked again after loading; this metadata cap rejects
  /// depths the pinned heads cannot produce before load.
  static func validateSidecarHeader(at url: URL, size: UInt64) throws {
    let file = try FileHandle(forReadingFrom: url)
    defer { try? file.close() }
    let prefix = try readExactly(8, from: file)
    let headerLength = prefix.withUnsafeBytes { $0.loadUnaligned(as: UInt64.self).littleEndian }
    guard headerLength > 0, headerLength <= 16 * 1024 * 1024,
      headerLength <= UInt64(Int.max), 8 + headerLength < size
    else { throw unsupported("The target's native MTP sidecar has an invalid safetensors header.") }
    let bytes = try readExactly(Int(headerLength), from: file)
    guard let header = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
      !header.isEmpty, header.count <= 100_000
    else { throw unsupported("The target's native MTP sidecar has an invalid safetensors header.") }
    let payloadBytes = size - 8 - headerLength
    var tensors = 0
    for (name, raw) in header where name != "__metadata__" {
      guard name.hasPrefix("mtp."), let descriptor = raw as? [String: Any],
        let offsets = descriptor["data_offsets"] as? [NSNumber], offsets.count == 2
      else { throw unsupported("The target's native MTP sidecar contains weights outside its declared MTP head.") }
      let start = offsets[0].int64Value, end = offsets[1].int64Value
      guard offsets.allSatisfy({ $0.doubleValue.rounded(.towardZero) == $0.doubleValue }),
        start >= 0, end >= start, UInt64(end) <= payloadBytes
      else { throw unsupported("The target's native MTP sidecar has invalid tensor offsets.") }
      tensors += 1
    }
    guard tensors > 0 else { throw unsupported("The target's native MTP sidecar contains no MTP tensors.") }
  }

  /// Header-only check for whether a standalone `mtp.safetensors` sidecar contains prequantized
  /// `.scales` tensors (reads only the safetensors JSON header, zero weight bytes).
  static func sidecarHasQuantizedScales(at url: URL, size: UInt64) -> Bool {
    guard let file = try? FileHandle(forReadingFrom: url) else { return false }
    defer { try? file.close() }
    guard let prefix = try? readExactly(8, from: file) else { return false }
    let headerLength = prefix.withUnsafeBytes { $0.loadUnaligned(as: UInt64.self).littleEndian }
    guard headerLength > 0, headerLength <= 16 * 1024 * 1024, 8 + headerLength < size,
      let bytes = try? readExactly(Int(headerLength), from: file),
      let header = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any]
    else { return false }
    return header.keys.contains { $0.hasPrefix("mtp.") && $0.hasSuffix(".scales") }
  }

  /// Resolves the staged `quantization` map for an MTP head (`specs/qwen-execution-hardening.md` §17).
  ///
  /// Applies top-level `mtplx_mtp_quantization` when `prequantized == true` OR when `prequantized`
  /// is omitted and the MTP sidecar/embedded tensors carry `.scales` tensors (matching LayerFit
  /// checkpoints such as `netprojects/Qwen3.8-27B-think-pi-adapted-LayerFit-MLX-4bit`, which declare
  /// `mtplx_mtp_quantization: {bits: 8, group_size: 64, mode: "affine"}` without `"prequantized"`).
  /// Explicit `"prequantized": false` preserves trunk/unquantized handling. Normalized `mtp.*`
  /// per-module overrides from the trunk quantization section are layered on top, and unrelated
  /// `language_model.*` / `vision_tower.*` entries are dropped.
  static func resolvedStagingQuantization(
    configRoot root: [String: Any],
    hasPrequantizedTensors: Bool
  ) -> (quantization: [String: Any], usedMTPLXOverride: Bool)? {
    let declared = (root["quantization"] as? [String: Any])
      ?? (root["quantization_config"] as? [String: Any])
      ?? (root["text_config"] as? [String: Any])?["quantization"] as? [String: Any]
    var head: [String: Any] = [:]
    var usedMTPLXOverride = false
    if let mtplx = root["mtplx_mtp_quantization"] as? [String: Any],
      let bits = mtplx["bits"] as? Int,
      let group = mtplx["group_size"] as? Int
    {
      let prequantizedFlag = mtplx["prequantized"] as? Bool
      if prequantizedFlag == true || (prequantizedFlag == nil && hasPrequantizedTensors) {
        head["bits"] = bits
        head["group_size"] = group
        head["mode"] = (mtplx["mode"] as? String) ?? "affine"
        usedMTPLXOverride = true
      }
    }
    if !usedMTPLXOverride, let declared {
      for key in ["bits", "group_size", "mode"] {
        if let value = declared[key] { head[key] = value }
      }
    }
    if let declared {
      let layer = (root["text_config"] as? [String: Any])?["num_hidden_layers"] as? Int
        ?? root["num_hidden_layers"] as? Int
      let glmPrefixes = layer.map { ["model.language_model.layers.\($0).", "model.layers.\($0)."] } ?? []
      for (key, value) in declared {
        if root["model_type"] as? String == "glm5_next",
          let glmPrefix = glmPrefixes.first(where: key.hasPrefix)
        {
          head["mtp." + key.dropFirst(glmPrefix.count)] = value
        } else if let normalized = Self.normalizedEmbeddedMTPName(key) {
          head[normalized] = value
        }
      }
    }
    guard !head.isEmpty else { return nil }
    return (head, usedMTPLXOverride)
  }

  private static func readExactly(_ count: Int, from file: FileHandle) throws -> Data {
    var result = Data()
    result.reserveCapacity(count)
    while result.count < count {
      guard let next = try file.read(upToCount: count - result.count), !next.isEmpty else {
        throw unsupported("The target's native MTP sidecar ended before its header was complete.")
      }
      result.append(next)
    }
    return result
  }

  private static func privateCacheBytes(metadata: CheckpointMetadata, contextTokens: Int) throws -> UInt64 {
    guard contextTokens > 0 else { throw unsupported("The target's context is not available for MTP admission.") }
    // One full-attention key and value, both kept at 16-bit activation precision, for each MTP
    // layer, plus any model-specific auxiliary attention lane (e.g. qwen4_exp QSA indexer lane).
    let kvBytes = try LocalMLXModel.checkedProduct([
      UInt64(metadata.cacheLayers), UInt64(metadata.kvHeads), UInt64(metadata.headDimension), 4,
      UInt64(contextTokens),
    ])
    guard metadata.extraPerTokenLayerBytes > 0 else { return kvBytes }
    let extra = try LocalMLXModel.checkedProduct([
      UInt64(metadata.cacheLayers), metadata.extraPerTokenLayerBytes, UInt64(contextTokens),
    ])
    let (sum, overflow) = kvBytes.addingReportingOverflow(extra)
    guard !overflow else { throw unsupported("MTP private cache size overflowed.") }
    return sum
  }

  private static func unsupported(_ message: String) -> CoreFailure {
    CoreFailure(code: "unavailable_capability", message: message)
  }
}

/// Temporary factory input. Only config.json and the one validated sidecar are visible to the
/// pinned factory; retaining this owner until unload keeps the source link's lifetime explicit.
final class NativeMTPStaging: @unchecked Sendable {
  let directory: URL

  /// `drafterModelType`, when it differs from the config's own `model_type`, is written into the
  /// private copy only; the source config is never modified.
  convenience init(selection: LocalMLXModel, sidecar: LocalMLXModel.FileIdentity,
    drafterModelType: String? = nil, textOnly: Bool = false) throws {
    try self.init(selection: selection, sidecar: .file(sidecar), drafterModelType: drafterModelType,
      textOnly: textOnly)
  }

  init(selection: LocalMLXModel, sidecar: NativeMTPSidecar,
    drafterModelType: String? = nil, textOnly: Bool = false) throws {
    directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-mtp-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    do {
      let config = selection.directory.appendingPathComponent("config.json")
      let staged = directory.appendingPathComponent("config.json")
      var root = (try JSONSerialization.jsonObject(with: Data(contentsOf: config)) as? [String: Any]) ?? [:]
      var rewritten = false
      if let drafterModelType, root["model_type"] as? String != drafterModelType {
        root["model_type"] = drafterModelType
        rewritten = true
      }
      // A target loaded through its text implementation (concurrent decode, rows 2133/2298, or a
      // DFlash 2 draft) needs the text MTP drafter: the shared factory otherwise selects the VLM
      // drafter from the retained vision sub-config, and that drafter requires a VLM target.
      if textOnly, root["vision_config"] != nil || root["audio_config"] != nil {
        root["vision_config"] = nil
        root["audio_config"] = nil
        rewritten = true
      }
      // An MTPLX or LayerFit sidecar declares its own head quantization, which can differ from the
      // trunk's (e.g., 4-bit trunk with 8-bit group-64 MTP head). Resolve it against the actual
      // prequantized tensor layout before staging.
      let hasPrequantizedMTPTensors: Bool
      switch sidecar {
      case .glmTrailingLayer:
        hasPrequantizedMTPTensors = false
      case .file(let file):
        hasPrequantizedMTPTensors = NativeMTPModel.sidecarHasQuantizedScales(
          at: URL(fileURLWithPath: file.path), size: file.size)
      case .embedded(let arrays):
        hasPrequantizedMTPTensors = arrays.keys.contains { $0.hasSuffix(".scales") }
      }
      let resolvedQuant = NativeMTPModel.resolvedStagingQuantization(
        configRoot: root, hasPrequantizedTensors: hasPrequantizedMTPTensors)
      if let resolvedQuant, resolvedQuant.usedMTPLXOverride {
        root["quantization"] = resolvedQuant.quantization
        root["quantization_config"] = resolvedQuant.quantization
        rewritten = true
      }
      switch sidecar {
      case .glmTrailingLayer:
        throw CoreFailure(code: "invalid_input", message: "GLM NextN tensors must be selected before staging.")
      case .file(let file):
        try FileManager.default.createSymbolicLink(
          at: directory.appendingPathComponent(NativeMTPModel.sidecarName),
          withDestinationURL: URL(fileURLWithPath: file.path))
      case .embedded(let arrays):
        guard !arrays.isEmpty, arrays.keys.allSatisfy({ $0.hasPrefix("mtp.") }) else {
          throw CoreFailure(code: "invalid_input", message: "The embedded MTP head has no mtp.* tensors.")
        }
        // Keep `vision_config` only when pairing an embedded Qwen3.5/3.6/3.8 MTP head with a
        // vision-loaded VLM target (`Qwen35VLMNextNDraftModel`). Text-only targets and non-VLM
        // MTP drafters drop `vision_config` so the shared factory chooses the text drafter.
        let effectiveModelType = (root["model_type"] as? String) ?? ""
        let supportsVLMMTPDrafter = ["qwen3_5", "qwen3_5_moe", "qwen3_5_mtp"].contains(effectiveModelType)
        if textOnly || selection.loader != .vision || !supportsVLMMTPDrafter {
          root["vision_config"] = nil
          root["audio_config"] = nil
        }
        rewritten = true
        // Rewrite only the resolved head base and normalized `mtp.*` overrides, dropping unrelated
        // `language_model.*` / `vision_tower.*` entries so a 4-bit LayerFit or 6-bit oQ trunk keeps
        // the head's 8-bit widths.
        if let resolvedQuant {
          root["quantization"] = resolvedQuant.quantization
          root["quantization_config"] = resolvedQuant.quantization
        }
        let url = directory.appendingPathComponent(NativeMTPModel.sidecarName)
        eval(Array(arrays.values))
        try MLX.save(arrays: arrays, metadata: ["format": "mlx"], url: url)
      }
      if rewritten {
        try JSONSerialization.data(withJSONObject: root, options: [.sortedKeys])
          .write(to: staged, options: .withoutOverwriting)
      } else {
        try FileManager.default.copyItem(at: config, to: staged)
      }
      let visible = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        .map(\.lastPathComponent).sorted()
      guard visible == ["config.json", NativeMTPModel.sidecarName] else {
        throw CoreFailure(code: "invalid_input", message: "MTP staging contains unexpected files.")
      }
    } catch {
      try? FileManager.default.removeItem(at: directory)
      throw error
    }
  }

  deinit { try? FileManager.default.removeItem(at: directory) }
}

/// Cumulative accepted/proposed counters belong to the loaded target's MTP head.
final class NativeMTPTelemetry: @unchecked Sendable {
  private let lock = NSLock()
  private var proposed = 0
  private var accepted = 0
  private var latestPassthroughReason: String?
  private var lastVerification: NativeSpeculativeVerification?

  var acceptance: Double? { lock.withLock { proposed > 0 ? Double(accepted) / Double(proposed) : nil } }
  var latestVerification: NativeSpeculativeVerification? { lock.withLock { lastVerification } }

  func record(proposed nextProposed: Int?, accepted nextAccepted: Int?, passthroughReason: String?,
    verification: SpeculativeDecodingTelemetry? = nil) {
    lock.withLock {
      if let nextProposed, let nextAccepted, nextProposed >= 0, nextAccepted >= 0, nextAccepted <= nextProposed {
        proposed += nextProposed
        accepted += nextAccepted
      }
      if let passthroughReason { latestPassthroughReason = passthroughReason }
      if let verification {
        lastVerification = NativeSpeculativeVerification(verification)
      }
    }
  }

  var passthroughReason: String? { lock.withLock { latestPassthroughReason } }
}

/// The loaded MTP head owns this bounded feedback; it never invents an unsupported depth.
final class NativeMTPDepthFeedback: @unchecked Sendable {
  private let lock = NSLock()
  private let supportedDepths: [Int]
  private var activeDepth: Int
  private var proposed = 0
  private var accepted = 0

  init(depth: Int, supportedDepths: [Int]) {
    self.activeDepth = depth
    self.supportedDepths = Array(Set(supportedDepths.filter(NativeMTPModel.depthRange.contains))).sorted()
  }

  var depth: Int { lock.withLock { activeDepth } }

  func record(depth: Int, proposed count: Int, accepted acceptedCount: Int) {
    lock.withLock {
      guard depth == activeDepth, count > 0, count <= 1_048_576,
        acceptedCount >= 0, acceptedCount <= count,
        let index = supportedDepths.firstIndex(of: activeDepth) else { return }
      proposed += count
      accepted += acceptedCount
      guard proposed >= 8 else { return }
      let rate = Double(accepted) / Double(proposed)
      if rate >= 0.80, index + 1 < supportedDepths.count { activeDepth = supportedDepths[index + 1] }
      else if rate <= 0.40, index > 0 { activeDepth = supportedDepths[index - 1] }
      proposed = 0
      accepted = 0
    }
  }
}
