// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon

/// Another checkpoint's Qwen3.5-family MTP head, loaded as the draft of a Prism Hadamard Qwen3.5
/// target that has no head of its own (specs/orvlet-engine-bonsai-speculative-decoding.md, "Borrowed
/// MTP head"). The load's `draftModel` names the source folder; only its `mtp.safetensors` is read.
/// The head shares the target's embedding and vocabulary head and reads the target's final hidden
/// state, so its source must have the target's hidden size and vocabulary.
final class NativeMTPHeadDraft: @unchecked Sendable {
  static let sidecarName = "mtp.safetensors"
  static let runtimeName = "mtplx_runtime.json"
  static let defaultProposals = 3
  static let proposalRange = 1 ... 7

  let id: String
  let selection: LocalMLXModel
  let container: MTPDrafterContainer
  let proposals: Int
  let telemetry: NativeDraftTelemetry
  private let staging: NativeMTPHeadStaging
  private let lease: NativeMemoryLease

  private init(id: String, selection: LocalMLXModel, container: MTPDrafterContainer, proposals: Int,
    telemetry: NativeDraftTelemetry, staging: NativeMTPHeadStaging, lease: NativeMemoryLease) {
    self.id = id; self.selection = selection; self.container = container; self.proposals = proposals
    self.telemetry = telemetry; self.staging = staging; self.lease = lease
  }

  /// Whether a folder carries a Qwen3.5-family MTP head this path could read (metadata only).
  static func isSource(_ directory: URL) -> Bool {
    if isBundledPrismSidecarSource(directory) { return true }
    guard FileManager.default.fileExists(atPath: directory.appendingPathComponent(sidecarName).path),
      let root = HubModelFiles.json(directory.appendingPathComponent("config.json")) else { return false }
    let text = root["text_config"] as? [String: Any] ?? root
    let type = (text["model_type"] as? String) ?? (root["model_type"] as? String) ?? ""
    return ["qwen3_5", "qwen3_5_text"].contains(type) && (text["mtp_num_hidden_layers"] as? Int ?? 0) >= 1
  }

  /// Whether a Prism Hadamard Qwen3.5 folder carries the separately published Bonsai 2.5 MTP v2
  /// sidecar (`mtp/mtp-v2-head.safetensors`, specs/orvlet-engine-prism-hadamard-qwen35.md).
  static func isBundledPrismSidecarSource(_ directory: URL) -> Bool {
    guard NativePrismHadamardQwen35Contract.declares(directory: directory),
      FileManager.default.fileExists(
        atPath: directory.appendingPathComponent(NativePrismHadamardBonsai25VLM.sidecarPath).path)
    else { return false }
    return true
  }

  /// `draftTokens` for a borrowed head: 1 to 7 proposals per round, 3 when unset.
  static func proposals(_ requested: Int?) throws -> Int {
    guard let requested else { return defaultProposals }
    guard proposalRange.contains(requested) else {
      throw CoreFailure(code: "invalid_input",
        message: "draftTokens must be from \(proposalRange.lowerBound) to \(proposalRange.upperBound) for an MTP head draft.")
    }
    return requested
  }

  /// The same loaded head with another proposal count.
  func with(proposals requested: Int?) throws -> NativeMTPHeadDraft {
    let count = try Self.proposals(requested)
    return count == proposals ? self : NativeMTPHeadDraft(id: id, selection: selection, container: container,
      proposals: count, telemetry: telemetry, staging: staging, lease: lease)
  }

  /// The head's storage as read from the sidecar header: MLX affine planes with this group and
  /// width, or floating point (nil).
  struct Quantization: Equatable { let groupSize: Int; let bits: Int }

  static func load(_ source: LocalMLXModel, id: String, main: LocalMLXModel, proposals requested: Int?,
    core: EngineGovernor) async throws -> NativeMTPHeadDraft {
    let proposals = try proposals(requested)
    guard source.loader == .language || source.loader == .vision else {
      throw unsupported("An MTP head draft needs a local MLX Qwen3.5-family checkpoint.")
    }
    guard NativePrismHadamardQwen35Contract.declares(directory: main.directory) else {
      throw unsupported("An MTP head from another checkpoint drafts only for a Prism Hadamard Qwen3.5 model (a model without its own MTP head).")
    }
    try source.validate()
    let target = try textConfiguration(main.directory)
    let head = try textConfiguration(source.directory)
    for key in ["hidden_size", "vocab_size"] {
      guard let a = target[key] as? Int, let b = head[key] as? Int, a == b else {
        throw unsupported("The MTP head's \(key) differs from the loaded model's.")
      }
    }
    guard let kvHeads = head["num_key_value_heads"] as? Int, let headDim = head["head_dim"] as? Int,
      kvHeads > 0, headDim > 0 else {
      throw unsupported("The MTP head's config does not give its attention cache dimensions.")
    }
    // The head's weights, plus one full-attention key/value row per served token (float32 at most).
    let cacheBytes = try LocalMLXModel.checkedProduct([UInt64(kvHeads), UInt64(headDim), 2 * 4, UInt64(main.contextTokens)])

    if Self.isBundledPrismSidecarSource(source.directory) {
      let sourceConfigData = try Data(contentsOf: source.directory.appendingPathComponent("config.json"))
      let geometry = try NativePrismHadamardBonsai25VLM.textGeometry(configuration: sourceConfigData)
      guard let binding = try NativePrismHadamardBonsai25VLM.discoverHead(in: source.directory, geometry: geometry) else {
        throw unsupported("The Bonsai 2.5 MTP v2 sidecar (\(NativePrismHadamardBonsai25VLM.sidecarPath)) is missing.")
      }
      let lease = try core.reserveModelMemory(
        NativeMemoryEstimate(weightsBytes: binding.source.size, cacheBytes: cacheBytes, overheadBytes: 128 << 20),
        job: UUID().uuidString, advice: "Load the model without the MTP head draft, or free memory first.")
      try Task.checkCancellation()
      let sidecarURL = URL(fileURLWithPath: binding.source.path)
      let sliced = try NativeSafetensorsSlice.load(
        url: sidecarURL, names: Set(binding.tensorNames.keys), prefixes: [], device: .cpu)
      guard try LocalMLXModel.fileIdentity(sidecarURL) == binding.source else {
        throw unsupported("The Bonsai 2.5 MTP v2 sidecar changed while loading.")
      }
      var renamed: [String: MLXArray] = [:]
      renamed.reserveCapacity(binding.tensorNames.count)
      for (original, targetName) in binding.tensorNames {
        guard let array = sliced.arrays[original] else {
          throw unsupported("The Bonsai 2.5 MTP v2 sidecar is missing tensor \(original).")
        }
        renamed[targetName] = array
      }
      var stagedHead = head
      stagedHead["mtp_num_hidden_layers"] = 1
      stagedHead["mtp_use_dedicated_embeddings"] = !binding.sharesTargetEmbeddingAndHead
      let config: [String: Any] = [
        "model_type": binding.normsArePreshifted ? "qwen3_5_mtp" : "qwen3_5",
        "text_config": stagedHead,
        "quantization": ["group_size": binding.quantization.groupSize, "bits": binding.quantization.bits],
      ]
      let staging = try NativeMTPHeadStaging(config: config, arrays: renamed)
      return try await finishLoad(source: source, id: id, proposals: proposals, staging: staging, lease: lease)
    }

    guard head["mtp_num_hidden_layers"] as? Int == 1 else {
      throw unsupported("Only one-layer Qwen3.5-family MTP heads are supported as drafts.")
    }
    guard let sidecar = source.files.first(where: { $0.name == sidecarName }), sidecar.size > 8,
      try LocalMLXModel.fileIdentity(source.directory.appendingPathComponent(sidecarName)) == sidecar else {
      throw unsupported("The MTP head's mtp.safetensors is missing or changed.")
    }
    try NativeMTPModel.validateSidecarHeader(at: URL(fileURLWithPath: sidecar.path), size: sidecar.size)
    let header = try NativePrismHadamardSafetensors(url: URL(fileURLWithPath: sidecar.path))
    let quantization = try storage(header.tensors, hidden: head["hidden_size"] as? Int ?? 0)
    let preshifted = try normsArePreshifted(source.directory)
    let lease = try core.reserveModelMemory(
      NativeMemoryEstimate(weightsBytes: sidecar.size, cacheBytes: cacheBytes, overheadBytes: 128 << 20),
      job: UUID().uuidString, advice: "Load the model without the MTP head draft, or free memory first.")
    try Task.checkCancellation()
    var config: [String: Any] = ["model_type": preshifted ? "qwen3_5_mtp" : "qwen3_5", "text_config": head]
    if let quantization { config["quantization"] = ["group_size": quantization.groupSize, "bits": quantization.bits] }
    let staging = try NativeMTPHeadStaging(config: config, sidecar: sidecar)
    return try await finishLoad(source: source, id: id, proposals: proposals, staging: staging, lease: lease)
  }

  private static func finishLoad(source: LocalMLXModel, id: String, proposals: Int,
    staging: NativeMTPHeadStaging, lease: NativeMemoryLease) async throws -> NativeMTPHeadDraft {
    await Qwen35TextMTPRegistration.register()
    let configuration = ModelConfiguration(directory: staging.directory, defaultPrompt: "")
    var resolved = configuration.resolved(modelDirectory: staging.directory, tokenizerDirectory: staging.directory)
    // The staging folder holds exactly config.json and the one checked sidecar.
    resolved.weightFileSelection = .allFilesPresent
    let factory = MTPDrafterModelFactory.shared
    let context = try await factory._load(configuration: resolved, tokenizerLoader: NativeMLXTokenizerLoader())
    try Task.checkCancellation()
    try source.validate()
    let container = factory._wrap(context)
    let stateful = await container.perform { $0.model is any StatefulMTPDrafterModel }
    guard stateful else { throw unsupported("The loaded MTP head cannot keep its own draft state.") }
    return NativeMTPHeadDraft(id: id, selection: source, container: container, proposals: proposals,
      telemetry: NativeDraftTelemetry(), staging: staging, lease: lease)
  }

  /// `text_config` (or the top level) of a folder's config.json.
  static func textConfiguration(_ directory: URL) throws -> [String: Any] {
    guard let root = HubModelFiles.json(directory.appendingPathComponent("config.json")) else {
      throw unsupported("A readable config.json is required.")
    }
    return root["text_config"] as? [String: Any] ?? root
  }

  /// MLX affine planes (inferred from `mtp.fc`, then required of every projection) or floating point.
  static func storage(_ tensors: [String: NativePrismHadamardSafetensors.Tensor], hidden: Int) throws -> Quantization? {
    guard hidden > 0, let fc = tensors["mtp.fc.weight"], fc.shape.count == 2, fc.shape[0] == hidden else {
      throw unsupported("The MTP head has no fc projection of the model's hidden size.")
    }
    guard let scales = tensors["mtp.fc.scales"] else {
      guard fc.shape[1] == 2 * hidden, ["BF16", "F16", "F32"].contains(fc.dtype) else {
        throw unsupported("The MTP head's fc projection has an unsupported layout.")
      }
      guard !tensors.keys.contains(where: { $0.hasSuffix(".scales") }) else {
        throw unsupported("The MTP head is only partly quantized.")
      }
      return nil
    }
    guard fc.dtype == "U32", scales.shape.count == 2, scales.shape[1] > 0, (2 * hidden) % scales.shape[1] == 0,
      (fc.shape[1] * 32) % (2 * hidden) == 0 else {
      throw unsupported("The MTP head's quantized fc projection has an unsupported layout.")
    }
    let result = Quantization(groupSize: (2 * hidden) / scales.shape[1], bits: (fc.shape[1] * 32) / (2 * hidden))
    guard [4, 8].contains(result.bits), [32, 64, 128].contains(result.groupSize) else {
      throw unsupported("The MTP head is quantized with an unsupported width or group size.")
    }
    for (name, tensor) in tensors where name.hasSuffix(".weight") && tensors[String(name.dropLast(7)) + ".scales"] != nil {
      guard tensor.dtype == "U32" else { throw unsupported("The MTP head's quantized \(name) is not stored as uint32.") }
    }
    return result
  }

  /// Whether the head's norm weights are stored with MLX's `+1` already applied. Only MTPLX packs
  /// record this: `mtp_norm_layout: raw_hf_delta` in `mtplx_runtime.json` means raw Hugging Face
  /// weights; an MTPLX pack without that field stores its own (shifted) layout. Anything else is
  /// refused rather than guessed.
  static func normsArePreshifted(_ directory: URL) throws -> Bool {
    guard let runtime = HubModelFiles.json(directory.appendingPathComponent(runtimeName)) else {
      throw unsupported("The MTP head's norm layout is not recorded (no \(runtimeName)); it cannot be loaded as a draft.")
    }
    switch runtime["mtp_norm_layout"] as? String {
    case "raw_hf_delta": return false
    case nil: return true
    case let other?: throw unsupported("The MTP head's norm layout \(other) is not supported.")
    }
  }

  private static func unsupported(_ message: String) -> CoreFailure {
    CoreFailure(code: "unavailable_capability", message: message)
  }
}

/// Temporary factory input for a borrowed head: a generated config.json and a link to the checked
/// sidecar, nothing else, removed when the head is released.
final class NativeMTPHeadStaging: @unchecked Sendable {
  let directory: URL

  init(config: [String: Any], sidecar: LocalMLXModel.FileIdentity) throws {
    directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-mtp-head-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    do {
      try JSONSerialization.data(withJSONObject: config, options: [.sortedKeys])
        .write(to: directory.appendingPathComponent("config.json"))
      try FileManager.default.createSymbolicLink(at: directory.appendingPathComponent(NativeMTPHeadDraft.sidecarName),
        withDestinationURL: URL(fileURLWithPath: sidecar.path))
      try Self.verifyContents(in: directory)
    } catch {
      try? FileManager.default.removeItem(at: directory)
      throw error
    }
  }

  /// Writes renamed tensors (e.g. Bonsai 2.5 `mtp/mtp-v2-head.safetensors` remapped to `mtp.*`)
  /// into the private staging directory for `MTPDrafterModelFactory`.
  init(config: [String: Any], arrays: [String: MLXArray]) throws {
    directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-mtp-head-" + UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
    do {
      try JSONSerialization.data(withJSONObject: config, options: [.sortedKeys])
        .write(to: directory.appendingPathComponent("config.json"))
      try MLX.save(arrays: arrays, metadata: ["format": "mlx"],
        url: directory.appendingPathComponent(NativeMTPHeadDraft.sidecarName))
      try Self.verifyContents(in: directory)
    } catch {
      try? FileManager.default.removeItem(at: directory)
      throw error
    }
  }

  private static func verifyContents(in directory: URL) throws {
    let visible = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
      .map(\.lastPathComponent).sorted()
    guard visible == ["config.json", NativeMTPHeadDraft.sidecarName] else {
      throw CoreFailure(code: "invalid_input", message: "MTP head staging contains unexpected files.")
    }
  }

  deinit { try? FileManager.default.removeItem(at: directory) }
}
