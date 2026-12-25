// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.

import CryptoKit
import Foundation
import MLX
import MLXLLM
import MLXLMCommon

/// Local, data-only model selection. No remote code or automatic downloads.
struct LocalMLXModel: Sendable {
  static let maximumContextTokens = 1_048_576

  struct FileIdentity: Equatable, Sendable {
    let name: String
    let path: String
    let size: UInt64
    let inode: UInt64
    let modified: Date
  }
  let directory: URL
  var identity: String
  /// Immutable effective template at load; artifact validation still uses `files`.
  var chatTemplate: EngineChatTemplateBinding? = nil
  let label: String
  /// The ceiling every turn is admitted under: the trained window when
  /// inspected, and the context chosen at load once loaded.
  var contextTokens: Int
  /// Resident weight bytes: the files' size, or the quantized size after in-situ quantization.
  var weightsBytes: UInt64
  let kvBytesPerToken: UInt64
  let files: [FileIdentity]
  let loader: NativeModelLoader
  let loadConfiguration: NativeModelLoadConfiguration
  var gguf: GGUFModelMetadata? = nil
  /// How an MLX checkpoint's cache is laid out. Nil for GGUF, whose runtime
  /// allocates its whole context per turn.
  var cacheGeometry: KVCacheGeometry? = nil
  /// Declared output vocabulary for validating persisted prompt-boundary rows.
  var vocabularySize: Int? = nil
  /// The largest single safetensors file (bounds the buffered-load fallback).
  var largestWeightFileBytes: UInt64 = 0
  /// Indexed payload bytes per safetensors shard (row 1725). Empty when the checkpoint has no
  /// safetensors index and `weightsBytes` keeps the files' own lengths.
  var weightShardBytes: [String: UInt64] = [:]
  /// Payload bytes of vision-only tensors (`visual.*`, `vision_tower.*`, `vision_model.*`,
  /// multimodal projectors, etc.) skipped when this multimodal checkpoint loads text-only.
  var visionWeightsBytes: UInt64 = 0
  /// Memory-mapped routed-expert bytes macOS may evict and re-read from SSD
  /// (specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md, "Expert streaming").
  var streamableExpertBytes: UInt64 = 0
  /// A GGUF mixture of experts' routed-expert geometry, from its headers (row 1974).
  var ggufMoE: NativeGGUFMoEGeometry? = nil
  /// Row 2435: a block-diffusion checkpoint's denoising steps per block and confidence threshold;
  /// nil for autoregressive models.
  var denoisingSteps: Int? = nil
  var denoisingThreshold: Double? = nil
  enum Capability: String, Hashable, Sendable {
    case chat
    case vision
  }

  /// True for a checkpoint with its own quantization metadata (or a GGUF artifact): the row 3010
  /// chip tuning must not apply load-time quantization to it.
  var isQuantized: Bool = false
  /// Capabilities exposed by this inspected model (e.g., `.vision` for MLX VLMs and GGUF models
  /// paired with a sibling `mmproj*.gguf` projector).
  var capabilities: Set<Capability> = [.chat]
  /// Sibling `mmproj*.gguf` vision projector discovered alongside a GGUF chat model, if any.
  var ggufVisionProjector: URL? = nil
  /// Whether this model accepts image inputs in chat turns.
  var supportsVision: Bool { capabilities.contains(.vision) || loader == .vision }

  /// Resident weight bytes for a load using `effectiveLoader`: excludes vision-only tensors when
  /// loading a multimodal MLX checkpoint through the text-only language loader.
  func effectiveWeightsBytes(for effectiveLoader: NativeModelLoader) -> UInt64 {
    guard effectiveLoader == .language, visionWeightsBytes > 0, weightsBytes > visionWeightsBytes else {
      return weightsBytes
    }
    return weightsBytes - visionWeightsBytes
  }

  /// The model's real location: LM Studio often links a model folder (or the files in it) from
  /// elsewhere, and directory listing needs the target (specs/orvlet-engine.md, "Symlinked model
  /// folders"). Resolved once here; every later read uses the resolved URL. A dangling or looping
  /// link is reported instead of failing later with "Not a directory".
  static func resolvedModelLocation(_ directory: URL) throws -> URL {
    let standardized = directory.standardizedFileURL
    guard standardized.path.hasPrefix("/") else { throw invalid("Select an absolute model folder.") }
    let resolved = standardized.resolvingSymlinksInPath()
    // A link whose target cannot be resolved (missing, or a loop) is left unchanged by resolution.
    let isLink = (try? standardized.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) ?? false
    if isLink, !FileManager.default.fileExists(atPath: resolved.path) || resolved.path == standardized.path {
      throw invalid("The model link \(standardized.lastPathComponent) points to a missing or looping location.")
    }
    return resolved
  }

  static func inspect(_ directory: URL) async throws -> Self {
    let named = directory.standardizedFileURL
    let root = try resolvedModelLocation(directory)
    if named.pathExtension.lowercased() == "gguf" || named.lastPathComponent.hasPrefix("sha256-") {
      return try await inspectGGUF(named)
    }
    let urls = try artifacts(root)
    guard urls.count <= 512, urls.contains(where: { $0.pathExtension == "safetensors" }) else {
      throw invalid("The model folder needs completed safetensors weights.")
    }
    let configURL = root.appendingPathComponent("config.json")
    let configIdentity = try fileIdentity(configURL)
    guard configIdentity.size <= 16 * 1024 * 1024,
      let config = try JSONSerialization.jsonObject(with: Data(contentsOf: configURL))
        as? [String: Any],
      let rawModelType = config["model_type"] as? String
    else {
      throw invalid(
        "This model configuration does not declare a model_type the native memory estimator can read.")
    }
    let readiness = await NativeModelReadiness.inspect(root)
    guard let loader = readiness.loader else { throw invalid(readiness.reason) }
    // Row 2291: a dense MLP's gate and up projections must share one quantization format; refuse
    // the checkpoint now, naming the layer, instead of failing on the first fused request.
    try NativeDenseMLPFormatPreflight.validate(configuration: config)
    // Row 2295: an oMLX oQ mixed-precision pack is admitted from its metadata and index before any
    // weight is mapped; a stale or contradictory layout is refused by name.
    _ = try NativeOQFormatPreflight.validate(configuration: config, directory: root)
    // Row 1971: a 1- or 2-bit affine checkpoint is admitted from its config and tensor headers
    // before any weight is mapped (specs/low-bit-mlx-1bit-ternary-row-1971.md).
    _ = try NativeLowBitCheckpoint.validate(directory: root)

    // Full attention, sliding windows and recurrent state, each counted as the
    // pinned runtime builds its cache (ModelFit.swift). Where the config does
    // not say, layers count as full attention until the load measures the
    // caches the model actually builds; no list of architectures decides.
    let geometry = try KVCacheGeometry(config: config)
    let context = geometry.trainedContextTokens
    let kv = geometry.kvBytesPerToken
    guard try fileIdentity(root.appendingPathComponent("tokenizer_config.json")).size <= 128 * 1024 * 1024 else {
      throw invalid("Tokenizer file exceeds the native size limit.")
    }
    let hasTokenizerJSON = FileManager.default.fileExists(atPath: root.appendingPathComponent("tokenizer.json").path)
    let hasSentencePiece = FileManager.default.fileExists(atPath: root.appendingPathComponent("tokenizer.model").path)
    let hasDreamSlowBPE = NativeDreamByteBPETokenizer.isEligible(directory: root)
    if hasTokenizerJSON {
      guard try fileIdentity(root.appendingPathComponent("tokenizer.json")).size <= 128 * 1024 * 1024 else {
        throw invalid("Tokenizer file exceeds the native size limit.")
      }
    } else if hasSentencePiece {
      guard try fileIdentity(root.appendingPathComponent("tokenizer.model")).size <= 128 * 1024 * 1024 else {
        throw invalid("Tokenizer file exceeds the native size limit.")
      }
    } else if hasDreamSlowBPE {
      for required in ["vocab.json", "merges.txt"] {
        guard try fileIdentity(root.appendingPathComponent(required)).size <= 128 * 1024 * 1024 else {
          throw invalid("Tokenizer file exceeds the native size limit.")
        }
      }
    } else {
      throw invalid("The model folder needs a supported tokenizer (tokenizer.json, tokenizer.model, or Dream vocab.json + merges.txt).")
    }
    // Stat every file first; a model whose files are unchanged by the same
    // identity standard `validate()` enforces reuses its digest instead of
    // re-reading every weight byte (a 96 GB pack otherwise costs ~30 s per load).
    var identities: [FileIdentity] = []
    var weightBytes: UInt64 = 0
    var largestWeightFile: UInt64 = 0
    for url in urls {
      try Task.checkCancellation()
      let before = try fileIdentity(url)
      if url == configURL, before != configIdentity {
        throw invalid("Model configuration changed during inspection.")
      }
      if url.pathExtension == "safetensors" {
        let sum = weightBytes.addingReportingOverflow(before.size)
        guard !sum.overflow else { throw invalid("Model weights exceed the supported size.") }
        weightBytes = sum.partialValue
        largestWeightFile = max(largestWeightFile, before.size)
      } else if before.size > 128 * 1024 * 1024 {
        throw invalid("Model metadata is too large.")
      }
      identities.append(before)
    }
    let identity = try await contentIdentity(urls: urls, identities: identities)
    // Row 1725: a shard's length includes its JSON header and alignment padding; the index and the
    // shard headers give the tensor payload that actually becomes resident.
    let residency = try NativeSafetensorsIndex.inspect(directory: root)
    var result = Self(
      directory: root, identity: identity,
      label: displayName(named), contextTokens: context, weightsBytes: residency?.totalBytes ?? weightBytes,
      kvBytesPerToken: kv, files: identities, loader: loader,
      loadConfiguration: .init(directory: root, label: displayName(named), family: rawModelType))
    result.cacheGeometry = geometry
    result.isQuantized = config["quantization"] != nil || config["quantization_config"] != nil
    result.capabilities = loader == .vision ? [.chat, .vision] : [.chat]
    if let exposure = NativeCloverMoeContract.denoisingExposure(config: config) {
      result.denoisingSteps = exposure.steps
      result.denoisingThreshold = exposure.threshold
    } else if let exposure = NativeDreamDiffusionContract.denoisingExposure(config: config, directory: root) {
      result.denoisingSteps = exposure.steps
      result.denoisingThreshold = exposure.threshold
    }
    result.largestWeightFileBytes = largestWeightFile
    result.weightShardBytes = residency?.shards ?? [:]
    result.visionWeightsBytes = residency?.visionBytes
      ?? (config["vision_config"] != nil ? NativeSafetensorsIndex.unindexedVisionBytes(directory: root) : 0)
    result.streamableExpertBytes = NativeExpertStreaming.streamableBytes(directory: root)
    let textConfig = (config["text_config"] as? [String: Any])
      ?? (config["llm_config"] as? [String: Any]) ?? config
    if let count = textConfig["vocab_size"] as? Int, count > 0, count <= 2_097_152 { result.vocabularySize = count }
    try result.validate()
    return result
  }
  /// The digest of every artifact's name, size and bytes, reused while their file identities are
  /// unchanged (the same standard `validate()` enforces).
  static func contentIdentity(urls: [URL], identities: [FileIdentity]) async throws -> String {
    let digestKey = LocalMLXIdentityCache.key(identities)
    if let cached = LocalMLXIdentityCache.shared.lookup(digestKey) { return cached }
    var digest = SHA256()
    for (url, before) in zip(urls, identities) {
      digest.update(data: Data((before.name + "\u{0}" + String(before.size) + "\u{0}").utf8))
      let input = try FileHandle(forReadingFrom: url)
      do {
        while let chunk = try input.read(upToCount: 16 * 1024 * 1024), !chunk.isEmpty {
          try Task.checkCancellation()
          digest.update(data: chunk)
          await Task.yield()
        }
        try input.close()
      } catch {
        try? input.close()
        throw error
      }
      guard try fileIdentity(url) == before else {
        throw invalid("The model changed during inspection.")
      }
    }
    let identity = digest.finalize().map { String(format: "%02x", $0) }.joined()
    LocalMLXIdentityCache.shared.store(digestKey, identity: identity)
    return identity
  }

  /// A DFlash 2 draft package (specs/dflash2-speculation.md, "Draft slot"): a draft-only checkpoint
  /// that is never loaded as a chat model, so it has no chat readiness or tokenizer to inspect. Its
  /// files, identity and size are taken exactly as for a model; `NativeDFlashDraftPackage` checks its
  /// configuration and tensors when it loads next to a target.
  static func inspectDraftPackage(_ directory: URL) async throws -> Self {
    let named = directory.standardizedFileURL
    let root = try resolvedModelLocation(directory)
    let dspark = NativeDSparkDraftConfiguration.isPackage(root)
    guard root.path.hasPrefix("/"), NativeDFlashDraftConfiguration.isPackage(root) || dspark else {
      throw invalid("Select an absolute DFlash 2 or DSpark draft package folder.")
    }
    let urls = try artifacts(root)
    guard urls.count <= 64, urls.contains(where: { $0.pathExtension == "safetensors" }) else {
      throw invalid("The draft package needs completed safetensors weights.")
    }
    var identities: [FileIdentity] = []
    var weightBytes: UInt64 = 0
    var largestWeightFile: UInt64 = 0
    for url in urls {
      try Task.checkCancellation()
      let file = try fileIdentity(url)
      if url.pathExtension == "safetensors" {
        let sum = weightBytes.addingReportingOverflow(file.size)
        guard !sum.overflow else { throw invalid("Model weights exceed the supported size.") }
        weightBytes = sum.partialValue
        largestWeightFile = max(largestWeightFile, file.size)
      } else if file.size > 128 * 1024 * 1024 {
        throw invalid("Model metadata is too large.")
      }
      identities.append(file)
    }
    let configURL = root.appendingPathComponent("config.json")
    guard let configFile = identities.first(where: { $0.name == "config.json" }), configFile.size <= 1024 * 1024,
      let config = try JSONSerialization.jsonObject(with: Data(contentsOf: configURL)) as? [String: Any] else {
      throw invalid("The draft package needs a readable config.json.")
    }
    let identity = try await contentIdentity(urls: urls, identities: identities)
    try NativeDenseMLPFormatPreflight.validate(configuration: config, isDraftPackage: true)
    let residency = try NativeSafetensorsIndex.inspect(directory: root)
    let context = (config["max_position_embeddings"] as? Int).map { min(max($0, 1), maximumContextTokens) } ?? 1
    var result = Self(
      directory: root, identity: identity, label: displayName(named), contextTokens: context,
      weightsBytes: residency?.totalBytes ?? weightBytes, kvBytesPerToken: 0, files: identities, loader: .language,
      loadConfiguration: .init(directory: root, label: displayName(named), family: dspark ? "dspark_draft" : "dflash2_draft"))
    result.largestWeightFileBytes = largestWeightFile
    result.weightShardBytes = residency?.shards ?? [:]
    try result.validate()
    return result
  }

  func validate() throws {
    if let gguf {
      guard files.count == gguf.artifactURLs.count, !files.isEmpty else {
        throw Self.invalid("The selected GGUF artifact set changed. Reload the model.")
      }
      for (url, file) in zip(gguf.artifactURLs, files) {
        guard try Self.fileIdentity(url) == file else {
          throw Self.invalid("The selected GGUF shard changed. Reload the model: " + url.lastPathComponent)
        }
      }
      return
    }
    // A Flint folder's weight shards must be exactly the ones its manifest lists (specs/flint-manifest-shard-set.md).
    if let problem = HubModelFiles.manifestProblem(directory) { throw Self.invalid(problem + " Remove or replace the folder and load again.") }
    guard try Self.artifacts(directory).map(\.lastPathComponent) == files.map(\.name) else {
      throw Self.invalid("The selected model artifact set changed. Reload the model.")
    }
    for file in files {
      guard try Self.fileIdentity(directory.appendingPathComponent(file.name)) == file else {
        throw Self.invalid("The selected model files changed. Reload the model.")
      }
    }
  }
  static func inspectGGUF(_ url: URL) async throws -> Self {
    let resolved = try resolvedModelLocation(url)
    if GGUFVisionSupport.isProjectorFile(url) || GGUFVisionSupport.isProjectorFile(resolved) {
      throw CoreFailure(
        code: GGUFModelMetadata.notAChatModel,
        message: "GGUF multimodal projector files (mmproj*.gguf) cannot be loaded as standalone chat models; select the companion GGUF model instead."
      )
    }
    let metadata = try GGUFModelMetadata.inspect(url)
    let cacheKey = LocalMLXIdentityCache.key(metadata.artifactFiles)
    if let cachedIdentity = LocalMLXIdentityCache.shared.lookup(cacheKey) {
      var weights: UInt64 = 0
      for file in metadata.artifactFiles {
        let sum = weights.addingReportingOverflow(file.size)
        guard !sum.overflow else { throw invalid("GGUF file sizes overflow.") }
        weights = sum.partialValue
      }
      let first = metadata.artifactURLs[0]
      let label = GGUFArtifactSet.splitName(first.lastPathComponent)?.prefix ?? first.deletingPathExtension().lastPathComponent
      let projector = GGUFVisionSupport.discoverProjector(for: first)
      var result = Self(directory: first, identity: cachedIdentity,
        label: label, contextTokens: metadata.contextTokens, weightsBytes: max(weights, metadata.tensorBytes),
        kvBytesPerToken: metadata.kvBytesPerToken, files: metadata.artifactFiles, loader: .gguf,
        loadConfiguration: .init(directory: first, label: label, family: metadata.architecture), gguf: metadata)
      result.ggufMoE = metadata.moeGeometry
      result.isQuantized = true
      result.ggufVisionProjector = projector
      result.capabilities = projector != nil ? [.chat, .vision] : [.chat]
      try result.validate()
      return result
    }
    var digest = SHA256()
    var weights: UInt64 = 0
    for (artifact, before) in zip(metadata.artifactURLs, metadata.artifactFiles) {
      try Task.checkCancellation()
      guard before == (try fileIdentity(artifact)) else { throw invalid("GGUF changed during inspection.") }
      // Preserve existing single-file SHA identities. Multi-file identities bind
      // ordered filenames, lengths and every byte, not just the first shard.
      if metadata.artifactURLs.count > 1 {
        digest.update(data: Data((before.name + "\u{0}" + String(before.size) + "\u{0}").utf8))
      }
      let input = try FileHandle(forReadingFrom: artifact)
      do {
        while let chunk = try input.read(upToCount: 4 << 20), !chunk.isEmpty {
          try Task.checkCancellation()
          digest.update(data: chunk)
          await Task.yield()
        }
        try input.close()
      } catch { try? input.close(); throw error }
      guard before == (try fileIdentity(artifact)) else { throw invalid("GGUF changed during inspection.") }
      let sum = weights.addingReportingOverflow(before.size)
      guard !sum.overflow else { throw invalid("GGUF file sizes overflow.") }
      weights = sum.partialValue
    }
    let first = metadata.artifactURLs[0]
    let label = GGUFArtifactSet.splitName(first.lastPathComponent)?.prefix ?? first.deletingPathExtension().lastPathComponent
    let computedIdentity = digest.finalize().map { String(format: "%02x", $0) }.joined()
    LocalMLXIdentityCache.shared.store(cacheKey, identity: computedIdentity)
    let projector = GGUFVisionSupport.discoverProjector(for: first)
    var result = Self(directory: first, identity: computedIdentity,
      label: label, contextTokens: metadata.contextTokens, weightsBytes: max(weights, metadata.tensorBytes),
      kvBytesPerToken: metadata.kvBytesPerToken, files: metadata.artifactFiles, loader: .gguf,
      loadConfiguration: .init(directory: first, label: label, family: metadata.architecture), gguf: metadata)
    result.ggufMoE = metadata.moeGeometry
    result.isQuantized = true
    result.ggufVisionProjector = projector
    result.capabilities = projector != nil ? [.chat, .vision] : [.chat]
    try result.validate()
    return result
  }
  private static func artifacts(_ directory: URL) throws -> [URL] {
    try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
      .filter {
        let name = $0.lastPathComponent
        return name != ModelIntegrity.stampFile
          && (["safetensors", "json", "jinja", "model"].contains($0.pathExtension)
            || name == "merges.txt" || name == "tokenizer.model")
      }
      .sorted { $0.lastPathComponent < $1.lastPathComponent }
  }
  static func displayName(_ directory: URL) -> String {
    let parent = directory.deletingLastPathComponent()
    let repository = parent.deletingLastPathComponent().lastPathComponent
    if parent.lastPathComponent == "snapshots", repository.hasPrefix("models--") {
      return repository.dropFirst("models--".count).replacingOccurrences(of: "--", with: "/")
    }
    return directory.lastPathComponent
  }
  func generationEstimate(tokens: Int) throws -> NativeMemoryEstimate {
    guard tokens > 0, tokens <= contextTokens else {
      throw Self.invalid("Context exceeds this model's window.")
    }
    let cache: UInt64
    if let gguf {
      cache = try gguf.cacheBytes(tokens: tokens)
    } else {
      cache = try Self.checkedProduct([kvBytesPerToken, UInt64(tokens)])
    }
    return NativeMemoryEstimate(
      cacheBytes: cache,
      scratchBytes: 2 << 30, overheadBytes: 512 << 20)
  }
  /// How an MLX turn with this response limit is admitted: sized to what each
  /// model call holds, with this model's window as the ceiling.
  func turnPlan(
    maximumTokens: Int,
    precision: KVCachePrecision = .float16,
    asymmetric: AsymmetricKVPrecision? = nil
  ) -> NativeTurnAdmissionPlan {
    let cacheCost: KVCacheCost
    if let asymmetric, !asymmetric.isFullPrecision, let geometry = cacheGeometry {
      cacheCost = geometry.cost(asymmetric)
    } else {
      cacheCost = cacheGeometry?.cost(precision) ?? KVCacheCost(bytesPerToken: kvBytesPerToken)
    }
    return NativeTurnAdmissionPlan(
      cache: cacheCost,
      contextTokens: contextTokens, maximumTokens: maximumTokens)
  }
  static func checkedProduct(_ values: [UInt64]) throws -> UInt64 {
    try values.reduce(1) { product, value in
      let result = product.multipliedReportingOverflow(by: value)
      guard !result.overflow else { throw invalid("Model memory geometry overflows.") }
      return result.partialValue
    }
  }
  static func fileIdentity(_ url: URL) throws -> FileIdentity {
    let target = url.resolvingSymlinksInPath()
    let attributes = try FileManager.default.attributesOfItem(atPath: target.path)
    guard attributes[.type] as? FileAttributeType == .typeRegular,
      let size = attributes[.size] as? NSNumber, size.uint64Value > 0,
      let inode = attributes[.systemFileNumber] as? NSNumber,
      let date = attributes[.modificationDate] as? Date
    else { throw invalid("Model selection contains a missing or non-file artifact.") }
    return FileIdentity(
      name: url.lastPathComponent, path: target.path, size: size.uint64Value,
      inode: inode.uint64Value, modified: date)
  }
  private static func invalid(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_input", message: message)
  }
}
