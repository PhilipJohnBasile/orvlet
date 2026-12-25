// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation

/// A single resolved draft companion (explicit catalog draft or auto-discovered nested
/// `<model_dir>/dflash2/` package) bound to its canonical path and concrete artifact fingerprint.
struct EngineResolvedDraft: Sendable, Equatable {
  enum Source: Sendable, Equatable {
    case explicit(EngineCatalogEntry)
    case nestedDFlash2(modelID: String, location: URL)
  }

  enum InspectionKind: Sendable, Equatable {
    case draftPackage
    case model
  }

  let source: Source
  let inspectionKind: InspectionKind
  let canonicalPath: String
  let fingerprint: String

  var location: URL {
    switch source {
    case .explicit(let entry): entry.location
    case .nestedDFlash2(_, let location): location
    }
  }

  var signatureModel: String {
    switch source {
    case .explicit(let entry): entry.id
    case .nestedDFlash2(let modelID, _): modelID
    }
  }

  var isNested: Bool {
    if case .nestedDFlash2 = source { return true }
    return false
  }

  var isGGUF: Bool {
    if case .explicit(let entry) = source { return entry.format == "gguf" }
    return false
  }
}

/// Presets, aliases, residency and draft models for `EngineModelHost`
/// (specs/orvlet-engine-runtime-parity.md, "Presets, aliases and per-model defaults").
extension EngineModelHost {
  /// The presets checked against the chat models on this Mac.
  func presetTable() async -> EnginePresetTable {
    let presets = options.presets ?? []
    guard !presets.isEmpty else { return EnginePresetTable([], modelIDs: []) }
    let ids = Set(await models().filter { $0.kind == "chat" }.map(\.id))
    return EnginePresetTable(presets, modelIDs: ids)
  }

  /// The model a request's name means, the alias it used, and the request with the preset's defaults.
  func resolvePreset(_ name: String, _ request: LocalInferenceRequest) async throws
    -> (model: String, alias: String?, request: LocalInferenceRequest) {
    let table = await presetTable()
    let (model, alias) = table.resolve(name)
    var resolved = table.applying(model: model, alias: alias, to: request)
    // The checkpoint's own recommendation fills only what neither the request nor a preset set: an MLX folder's
    // generation_config.json, or a GGUF file's general.sampling.* metadata, as llama.cpp applies it (row 2459).
    if request.rawPrompt == nil, let entry = await models().first(where: { $0.id == model }),
      let defaults = await Self.checkpointDefaults(entry) {
      resolved = defaults.applying(to: resolved)
    }
    try resolved.controls.validate(resolved)
    return (model, alias, resolved)
  }

  /// The sampling defaults the model's own files publish, or nil.
  static func checkpointDefaults(_ entry: EngineCatalogEntry) async -> EngineCheckpointDefaults? {
    let url = URL(fileURLWithPath: entry.path)
    return entry.format == "gguf" ? await GGUFSamplingDefaults.load(file: url) : await EngineCheckpointDefaults.load(directory: url)
  }

  /// The effective sampling values for the model with the source of each (specs/engine-model-tuning.md, row 2304).
  func samplingDefaults(model name: String) async throws -> [EngineCheckpointDefaults.SourcedValue] {
    let table = await presetTable()
    let (model, alias) = table.resolve(name)
    guard let entry = await models().first(where: { $0.id == model }) else {
      throw CoreFailure(code: "model_not_found", message: "No model named '\(name)' was found on this Mac.")
    }
    let empty = LocalInferenceRequest(messages: [], tools: [], toolChoice: .none, parallelTools: true)
    let afterPreset = table.applying(model: model, alias: alias, to: empty)
    let card = await Self.checkpointDefaults(entry)
    return (card ?? EngineCheckpointDefaults()).explain(request: empty, afterPreset: afterPreset)
  }

  /// Whether the named model (or preset alias) always writes a reasoning span, from its checkpoint's published defaults.
  func alwaysReasons(model name: String) async -> Bool {
    let (model, _) = await presetTable().resolve(name)
    guard let entry = await models().first(where: { $0.id == model }) else { return false }
    if entry.format == "gguf" {
      return await Task.detached(priority: .utility) {
        guard let metadata = try? GGUFModelMetadata.inspect(URL(fileURLWithPath: entry.path)) else { return false }
        if metadata.architecture == "step35" {
          return EngineReasoningControls.read(template: metadata.template)?.defaultEnabled == true
        }
        return NativeModelLoadConfiguration.isR1AlwaysOnThinkTemplate(metadata.template)
      }.value
    }
    let directory = URL(fileURLWithPath: entry.path)
    if let defaults = await EngineCheckpointDefaults.load(directory: directory), defaults.alwaysReasons { return true }
    // An R1-style checkpoint (DeepSeek-R1 distills) has no generation_config.json, so the defaults above are nil, yet its
    // template opens the reasoning span and the native chat input refuses a request that says thinking is off (row 2910).
    return await Task.detached(priority: .utility) { () -> Bool in
      let data = try? Data(contentsOf: directory.appendingPathComponent("config.json"))
      let config = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
      let family = config?["model_type"] as? String ?? ""
      return NativeModelLoadConfiguration.requiresReasoning(label: entry.id, family: family, directory: directory)
    }.value
  }

  /// Whether the named model belongs to a family whose prompt owns the reasoning span (Flint, LFM2.5; row 2461), read from
  /// the checkpoint's `config.json` model type.
  func keepsUnfinishedReasoning(model name: String) async -> Bool {
    let (model, _) = await presetTable().resolve(name)
    guard let entry = await models().first(where: { $0.id == model }) else { return false }
    if entry.format == "gguf" {
      return await Task.detached(priority: .utility) {
        guard let metadata = try? GGUFModelMetadata.inspect(URL(fileURLWithPath: entry.path)) else { return false }
        if metadata.architecture == "step35" {
          return EngineReasoningControls.read(template: metadata.template)?.defaultEnabled == true
        }
        return NativeModelLoadConfiguration.isR1AlwaysOnThinkTemplate(metadata.template)
      }.value
    }
    return await EngineCheckpointDefaults.promptOwnsReasoning(directory: URL(fileURLWithPath: entry.path))
  }

  /// The load settings a request's model is loaded with, or nil to keep that model's current slot.
  /// An alias always names its settings; a plain id uses defaults only when it has no resident slot.
  func presetProfile(model: String, alias: String?) async -> NativeLoadProfile? {
    let table = await presetTable()
    if let alias, let preset = table.preset(model: model, alias: alias) { return preset.profile }
    guard slots[model] == nil else { return nil }
    return table.preset(model: model, alias: nil)?.profile
  }

  /// The draft model a load names, inspected (nil when none). A draft has its target's format: an MLX
  /// text model for an MLX target, a GGUF chat model for a GGUF target
  /// (specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md). A mismatch is refused before
  /// anything loads.
  /// Whether `profile` is compatible with automatic nested `<model_dir>/dflash2/` drafter
  /// discovery (matching `wisp2AutoEligible` and `MLXEngine.load` draft-model guards so valid user
  /// load options are never rejected by an implicit nested drafter).
  static func isNestedDFlash2AutoEligible(
    profile: NativeLoadProfile,
    targetFormat: String,
    environment: [String: String] = ProcessInfo.processInfo.environment
  ) -> Bool {
    profile.draftModel == nil
      && profile.mtpAssistant == nil
      && profile.mtpAdapter == nil
      && profile.mtpDepth == nil
      && profile.selfSpeculation == nil
      && profile.adapter == nil
      && profile.adapters?.isEmpty != false
      && profile.kvCacheMode == nil
      && profile.kvPrecision == .float16
      && profile.explicitAsymmetricKVPrecision == nil
      && profile.pagedKVCache != true
      && profile.kvHotCacheMB == nil
      && profile.isq == nil
      && profile.gpuLayers == nil
      && profile.fusedDecode == nil
      && profile.expertShare == nil
      && (profile.parallel ?? 1) <= 1
      && targetFormat != "gguf"
      && environment["ORVLET_DISABLE_NESTED_DFLASH"] != "1"
  }

  /// Returns a validated nested `<model_dir>/dflash2/` companion drafter for compatible MLX loads
  /// off the Host actor, or nil when ineligible, disabled, or absent.
  func nestedDFlash2DraftDirectory(
    for profile: NativeLoadProfile,
    target: EngineCatalogEntry,
    environment: [String: String] = ProcessInfo.processInfo.environment
  ) async -> URL? {
    guard Self.isNestedDFlash2AutoEligible(profile: profile, targetFormat: target.format, environment: environment) else {
      return nil
    }
    let location = target.location
    return await Task.detached(priority: .utility) {
      try? NativeNestedDraftContract.discoverNestedDFlash2(
        in: location,
        subdirectory: "dflash2",
        requireSpecReceipt: false
      ).directory
    }.value
  }

  /// Discovers a nested `<model_dir>/dflash2/` directory off-actor. When the directory exists and
  /// carries a signature sidecar despite a tampered/malformed `config.json`, it is still surfaced
  /// with `validPackage == false` so signature admission fails closed instead of silently ignoring
  /// a tampered signed companion.
  private static func discoverNestedDFlash2Candidate(
    in targetLocation: URL
  ) async -> (directory: URL, validPackage: Bool)? {
    await Task.detached(priority: .utility) {
      if let discovered = try? NativeNestedDraftContract.discoverNestedDFlash2(
        in: targetLocation,
        subdirectory: "dflash2",
        requireSpecReceipt: false
      ) {
        return (discovered.directory, true)
      }
      if let opened = NativeDFlashDraftConfiguration.openContainedSubdirectory(
        in: targetLocation,
        subdirectory: "dflash2"
      ) {
        Darwin.close(opened.fd)
        if (try? ModelArtifactSignature.present(opened.directory)) == true {
          return (opened.directory, false)
        }
      }
      return nil
    }.value
  }

  /// Computes a concrete artifact fingerprint over a draft companion's regular-file identities,
  /// metadata digests, and bounded safetensors/GGUF header (or full small-file) bytes off-actor.
  /// Any in-place file replacement, addition, removal, or concurrent mutation changes the digest
  /// or throws fail-closed.
  static func draftArtifactFingerprint(
    at location: URL,
    isGGUF: Bool,
    requireNoSymlinks: Bool
  ) async throws -> String {
    try await Task.detached(priority: .utility) {
      let fullHashThreshold: Int64 = 4 * 1024 * 1024
      let metadataCap = 1 * 1024 * 1024
      let ggufHeaderCap = 64 * 1024
      var hash = SHA256()
      hash.update(data: Data("orvlet.draft-artifact-fingerprint.v1\0".utf8))

      func updateInt64(_ value: Int64) {
        var le = value.littleEndian
        withUnsafeBytes(of: &le) { hash.update(bufferPointer: $0) }
      }
      func updateUInt64(_ value: UInt64) {
        var le = value.littleEndian
        withUnsafeBytes(of: &le) { hash.update(bufferPointer: $0) }
      }
      func updateStatIdentity(_ name: String, _ st: stat) {
        hash.update(data: Data((name + "\0").utf8))
        updateInt64(Int64(st.st_dev))
        updateUInt64(st.st_ino)
        updateInt64(st.st_size)
        updateInt64(Int64(st.st_mtimespec.tv_sec))
        updateInt64(Int64(st.st_mtimespec.tv_nsec))
        updateInt64(Int64(st.st_ctimespec.tv_sec))
        updateInt64(Int64(st.st_ctimespec.tv_nsec))
      }
      func readExactUpTo(_ fd: Int32, limit: Int) throws -> Data {
        var out = Data()
        out.reserveCapacity(min(limit, 64 * 1024))
        var buf = [UInt8](repeating: 0, count: 16 * 1024)
        while out.count < limit {
          let toRead = min(buf.count, limit - out.count)
          let n = buf.withUnsafeMutableBytes { ptr in
            Darwin.read(fd, ptr.baseAddress, toRead)
          }
          if n < 0 {
            if errno == EINTR { continue }
            throw CoreFailure(code: "invalid_model", message: "The draft model artifact could not be read.")
          }
          if n == 0 { break }
          out.append(contentsOf: buf[0 ..< n])
        }
        return out
      }
      func hashBoundedFD(_ fd: Int32, name: String, isSafetensors: Bool, isGGUFShard: Bool) throws {
        var before = stat()
        guard fstat(fd, &before) == 0, (before.st_mode & S_IFMT) == S_IFREG else {
          throw CoreFailure(code: "invalid_model", message: "The draft artifact '\(name)' is not a regular file.")
        }
        updateStatIdentity(name, before)
        if isSafetensors {
          if before.st_size <= fullHashThreshold {
            let content = try readExactUpTo(fd, limit: Int(fullHashThreshold) + 1)
            guard Int64(content.count) == before.st_size else {
              throw CoreFailure(code: "provider_changed", message: "The draft model changed during inspection.")
            }
            hash.update(data: content)
          } else {
            let prefix = try readExactUpTo(fd, limit: 8)
            hash.update(data: prefix)
            if prefix.count == 8 {
              var headerLen: UInt64 = 0
              for i in 0 ..< 8 { headerLen |= UInt64(prefix[i]) << UInt64(i * 8) }
              let boundedHeader = Int(min(headerLen, UInt64(metadataCap)))
              if boundedHeader > 0 {
                hash.update(data: try readExactUpTo(fd, limit: boundedHeader))
              }
            }
          }
        } else if isGGUFShard {
          let cap = before.st_size <= fullHashThreshold ? Int(before.st_size) : ggufHeaderCap
          if cap > 0 {
            hash.update(data: try readExactUpTo(fd, limit: cap))
          }
        } else {
          let cap = Int(min(before.st_size, Int64(metadataCap)))
          if cap > 0 {
            hash.update(data: try readExactUpTo(fd, limit: cap))
          }
        }
        var after = stat()
        guard fstat(fd, &after) == 0,
          ModelArtifactSignature.Identity(after) == ModelArtifactSignature.Identity(before)
        else {
          throw CoreFailure(code: "provider_changed", message: "The draft model changed during inspection.")
        }
      }

      if isGGUF {
        let resolved = try LocalMLXModel.resolvedModelLocation(location)
        let root = resolved.deletingLastPathComponent()
        let primary = resolved.lastPathComponent
        let split = GGUFArtifactSet.splitName(primary)
        let shardNames = split.map { s in (1 ... s.count).map { s.filename($0) } } ?? [primary]
        updateUInt64(UInt64(shardNames.count))
        for name in shardNames {
          let path = root.appendingPathComponent(name).path
          let fd = Darwin.open(path, O_RDONLY | O_CLOEXEC | O_NONBLOCK)
          guard fd >= 0 else {
            throw CoreFailure(code: "invalid_model", message: "The draft model file '\(name)' is unavailable.")
          }
          defer { Darwin.close(fd) }
          try hashBoundedFD(fd, name: name, isSafetensors: false, isGGUFShard: true)
        }
        let sidecar = ModelArtifactSignature.paths(resolved).sidecar
        let sidecarFD = Darwin.open(sidecar.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
        if sidecarFD >= 0 {
          defer { Darwin.close(sidecarFD) }
          try hashBoundedFD(sidecarFD, name: sidecar.lastPathComponent, isSafetensors: false, isGGUFShard: false)
        }
      } else {
        let root = location.standardizedFileURL.resolvingSymlinksInPath()
        let dirFlags = O_RDONLY | O_DIRECTORY | O_CLOEXEC | (requireNoSymlinks ? O_NOFOLLOW : 0)
        let dirFD = Darwin.open(root.path, dirFlags)
        guard dirFD >= 0 else {
          throw CoreFailure(code: "invalid_model", message: "The draft model folder is unavailable.")
        }
        defer { Darwin.close(dirFD) }

        let allNames = try FileManager.default.contentsOfDirectory(atPath: root.path)
        let relevant = allNames.filter { name in
          guard name != ModelIntegrity.stampFile else { return false }
          let ext = (name as NSString).pathExtension.lowercased()
          return ["safetensors", "json", "jinja", "model"].contains(ext)
            || name == "merges.txt"
            || name == "tokenizer.model"
        }.sorted()
        guard relevant.count <= 512 else {
          throw CoreFailure(code: "invalid_model", message: "The draft model folder exceeds the bounded artifact count.")
        }
        updateUInt64(UInt64(relevant.count))
        let openFlags = O_RDONLY | O_CLOEXEC | O_NONBLOCK | (requireNoSymlinks ? O_NOFOLLOW : 0)
        for name in relevant {
          guard NativeDFlashDraftConfiguration.isSafeFileName(name) else {
            throw CoreFailure(code: "invalid_model", message: "The draft model contains an unsafe artifact filename.")
          }
          let fd = Darwin.openat(dirFD, name, openFlags)
          guard fd >= 0 else {
            throw CoreFailure(
              code: "invalid_model",
              message: "The draft artifact '\(name)' cannot be opened safely."
            )
          }
          defer { Darwin.close(fd) }
          let isSafetensors = (name as NSString).pathExtension.lowercased() == "safetensors"
          try hashBoundedFD(fd, name: name, isSafetensors: isSafetensors, isGGUFShard: false)
        }
      }

      return ModelArtifactSignature.hex(hash.finalize())
    }.value
  }

  /// Resolves the single effective draft companion (explicit `profile.draftModel` or compatible
  /// nested `<model_dir>/dflash2/`), admits its signature through `ModelSignatureTrust`, and binds
  /// its canonical path and concrete artifact fingerprint before slot reuse or loading.
  func resolveEffectiveDraft(
    profile: NativeLoadProfile,
    target: EngineCatalogEntry,
    environment: [String: String] = ProcessInfo.processInfo.environment
  ) async throws -> EngineResolvedDraft? {
    guard let id = profile.draftModel else {
      guard Self.isNestedDFlash2AutoEligible(profile: profile, targetFormat: target.format, environment: environment) else {
        return nil
      }
      guard let candidate = await Self.discoverNestedDFlash2Candidate(in: target.location) else {
        return nil
      }
      let nestedModelID = "\(target.id)/dflash2"
      try await modelSignatures.admit(model: nestedModelID, location: candidate.directory)
      guard candidate.validPackage else { return nil }
      let canonicalPath = candidate.directory.resolvingSymlinksInPath().standardizedFileURL.path
      let fingerprint = try await Self.draftArtifactFingerprint(
        at: candidate.directory,
        isGGUF: false,
        requireNoSymlinks: true
      )
      return EngineResolvedDraft(
        source: .nestedDFlash2(modelID: nestedModelID, location: candidate.directory),
        inspectionKind: .draftPackage,
        canonicalPath: canonicalPath,
        fingerprint: fingerprint
      )
    }

    guard let entry = await entry(id) else {
      throw CoreFailure(code: "model_not_found", message: "The draft model '\(id)' is no longer in the Library.")
    }
    let isDraftPackage: Bool
    if entry.format != "gguf" {
      let location = entry.location
      isDraftPackage = await Task.detached(priority: .utility) {
        NativeDFlashDraftConfiguration.isPackage(location)
          || NativeDSparkDraftConfiguration.isPackage(location)
      }.value
    } else {
      isDraftPackage = false
    }
    if isDraftPackage {
      guard target.format != "gguf" else {
        throw CoreFailure(code: "unavailable_capability",
          message: "\(entry.name) cannot draft for \(target.name): a DFlash 2 draft drafts for MLX models.")
      }
      try await admitModelSignature(entry)
      let canonicalPath = entry.location.resolvingSymlinksInPath().standardizedFileURL.path
      let fingerprint = try await Self.draftArtifactFingerprint(
        at: entry.location,
        isGGUF: false,
        requireNoSymlinks: false
      )
      return EngineResolvedDraft(
        source: .explicit(entry),
        inspectionKind: .draftPackage,
        canonicalPath: canonicalPath,
        fingerprint: fingerprint
      )
    }
    guard entry.kind == "chat", entry.format == "mlx" || entry.format == "safetensors" || entry.format == "gguf" else {
      throw CoreFailure(code: "unavailable_capability", message: "\(entry.name) cannot be a draft model: drafts are MLX (quantized or 16-bit safetensors) or GGUF chat models.")
    }
    guard entry.format == target.format else {
      throw CoreFailure(code: "unavailable_capability", message: target.format == "gguf"
        ? "\(entry.name) cannot draft for \(target.name): a GGUF model's draft must be another local GGUF chat model."
        : "\(entry.name) cannot draft for \(target.name): an MLX model's draft must be another MLX text model.")
    }
    try await admitModelSignature(entry)
    let canonicalPath = entry.location.resolvingSymlinksInPath().standardizedFileURL.path
    let fingerprint = try await Self.draftArtifactFingerprint(
      at: entry.location,
      isGGUF: entry.format == "gguf",
      requireNoSymlinks: false
    )
    return EngineResolvedDraft(
      source: .explicit(entry),
      inspectionKind: .model,
      canonicalPath: canonicalPath,
      fingerprint: fingerprint
    )
  }

  /// Inspects an already-resolved draft companion without re-discovering nested directories.
  func inspectResolvedDraft(_ resolved: EngineResolvedDraft?) async throws -> LocalMLXModel? {
    guard let resolved else { return nil }
    switch resolved.inspectionKind {
    case .draftPackage:
      return try await LocalMLXModel.inspectDraftPackage(resolved.location)
    case .model:
      return try await LocalMLXModel.inspect(resolved.location)
    }
  }

  /// Re-admits signature trust and verifies that an already-resolved draft companion did not change
  /// on disk during loading before publishing or updating the resident slot.
  func revalidateResolvedDraft(_ resolved: EngineResolvedDraft?, inspected: LocalMLXModel? = nil) async throws {
    guard let resolved else { return }
    try await modelSignatures.admit(model: resolved.signatureModel, location: resolved.location)
    let currentPath = resolved.location.resolvingSymlinksInPath().standardizedFileURL.path
    let currentFingerprint = try await Self.draftArtifactFingerprint(
      at: resolved.location,
      isGGUF: resolved.isGGUF,
      requireNoSymlinks: resolved.isNested
    )
    guard currentPath == resolved.canonicalPath, currentFingerprint == resolved.fingerprint else {
      throw CoreFailure(code: "provider_changed", message: "The draft model changed during loading. Reload the model.")
    }
    try inspected?.validate()
  }

  func draftSelection(_ profile: NativeLoadProfile, target: EngineCatalogEntry) async throws -> LocalMLXModel? {
    let resolved = try await resolveEffectiveDraft(profile: profile, target: target)
    return try await inspectResolvedDraft(resolved)
  }

  /// The installed Gemma 4 assistant checkpoint a load names, as its catalog entry (nil when none).
  /// The entry must be a local MLX or safetensors folder that differs from the target; the engine's
  /// family and weight checks run before anything loads
  /// (specs/orvlet-engine-gemma4-mtp-v153-row-1274.md).
  func assistantSelection(_ profile: NativeLoadProfile, target: EngineCatalogEntry) async throws -> EngineCatalogEntry? {
    guard let id = profile.mtpAssistant else { return nil }
    guard let entry = await entry(id) else {
      throw CoreFailure(code: "model_not_found", message: "The MTP assistant '\(id)' was not found on this Mac.")
    }
    guard entry.id != target.id, entry.format == "mlx" || entry.format == "safetensors",
      entry.path.hasPrefix("/"), FileManager.default.fileExists(atPath: entry.path + "/config.json")
    else {
      throw CoreFailure(code: "unavailable_capability",
        message: "\(entry.name) cannot be an MTP assistant: choose an installed Gemma 4 assistant checkpoint folder.")
    }
    try await admitModelSignature(entry)
    return entry
  }

  /// The trained MTP-head adapter a load names, bound to the exact local checkpoint and tokenizer the
  /// load inspected (specs/train-mtp-adapters.md); nil when none.
  func mtpAdapterSelection(_ profile: NativeLoadProfile, entry: EngineCatalogEntry,
    selected: LocalMLXModel) throws -> EngineResolvedMTPAdapter? {
    guard let id = profile.mtpAdapter else { return nil }
    guard entry.format == "mlx" || entry.format == "safetensors" else {
      throw CoreFailure(code: "unavailable_capability", message: "MTP adapters apply to MLX models with their own MTP head.")
    }
    return try EngineResolvedMTPAdapter.resolve(id, adaptersDirectory: options.adaptersDirectory, baseModel: entry.id,
      baseCheckpointSHA256: selected.identity, tokenizerSHA256: try EngineResolvedMTPAdapter.tokenizerSHA256(for: selected))
  }

  /// The trained adapter (or stack of adapters) a load names, each checked against its record,
  /// format, and the model it loads onto (nil when none). MLX adapters apply to MLX/safetensors
  /// models; GGUF LoRA adapters apply to GGUF models.
  func adapterSelection(_ profile: NativeLoadProfile, entry: EngineCatalogEntry) throws -> EngineAdapterStack? {
    let requested = profile.adapters ?? profile.adapter.map { [NativeAdapterWeight(id: $0)] }
    guard let requested, !requested.isEmpty else { return nil }
    guard entry.format == "mlx" || entry.format == "safetensors" || entry.format == "gguf" else {
      throw CoreFailure(code: "unavailable_capability", message: "Adapters apply to MLX and GGUF models; \(entry.name) is \(entry.format.uppercased()).")
    }
    if let problem = NativeAdapterWeight.problem(requested) { throw CoreFailure(code: "invalid_input", message: problem) }
    let expectsGGUF = entry.format == "gguf"
    return EngineAdapterStack(members: try requested.map { item in
      let adapter = try EngineResolvedAdapter.resolve(item.id, adaptersDirectory: options.adaptersDirectory)
      guard adapter.baseModel == entry.id else {
        throw CoreFailure(code: "invalid_input",
          message: "The adapter '\(item.id)' was trained on \(adapter.baseModel), not \(entry.id). Load it with its base model.")
      }
      if expectsGGUF, adapter.format != .gguf {
        throw CoreFailure(code: "unavailable_capability",
          message: "The adapter '\(item.id)' is an MLX adapter and cannot load onto GGUF model \(entry.name).")
      }
      if !expectsGGUF, adapter.format == .gguf {
        throw CoreFailure(code: "invalid_input",
          message: "The adapter '\(item.id)' is a GGUF LoRA adapter and cannot load onto MLX model \(entry.name).")
      }
      return .init(adapter: adapter, weight: Float(item.weight))
    })
  }

  /// Whether this model/alias is protected from ordinary TTL and LRU eviction.
  func isModelPinned(_ model: String, alias: String? = nil) -> Bool {
    EngineModelSlots.isPinned(presetKeepLoaded: presetsWithoutCatalog().preset(model: model, alias: alias)?.keepLoaded == true,
      slot: slots[model]?.residency)
  }

  /// The effective model/alias TTL: zero while pinned, otherwise the slot's own setting, the
  /// preset's, or the engine default.
  func effectiveIdleUnloadSeconds(model: String, alias: String?, preset: EngineModelPreset? = nil) -> Int {
    let applied = preset ?? presetsWithoutCatalog().preset(model: model, alias: alias)
    return EngineModelSlots.idleSeconds(presetKeepLoaded: applied?.keepLoaded == true,
      presetSeconds: applied?.idleUnloadSeconds, slot: slots[model]?.residency, engineDefault: options.idleUnloadSeconds)
  }

  /// The presets without the catalog check, for decisions about the loaded model (whose id is known
  /// to be on this Mac).
  private func presetsWithoutCatalog() -> EnginePresetTable {
    let presets = options.presets ?? []
    return EnginePresetTable(presets, modelIDs: Set(presets.map(\.model)))
  }

  /// One listing entry per usable alias, after the models.
  func aliasListing(_ models: [LocalModelListing]) async -> [LocalModelListing] {
    let table = await presetTable()
    return table.aliases.keys.sorted().compactMap { alias -> LocalModelListing? in
      guard let preset = table.aliases[alias], let target = models.first(where: { $0.id == preset.model }) else { return nil }
      let loadedHere = target.loaded && slots[target.id]?.alias == alias
      var entry = LocalModelListing(id: alias, loaded: loadedHere, format: target.format,
        contextTokens: loadedHere ? target.contextTokens : nil)
      entry.aliasOf = preset.model
      entry.vision = target.vision
      entry.tools = target.tools
      entry.reasoning = target.reasoning
      entry.reasoningControls = target.reasoningControls
      return entry
    }
  }
}

extension EngineModelHost: OllamaModelfilePresetProviding {
  func ollamaPreset(for listing: LocalModelListing) async -> EngineModelPreset? {
    let table = await presetTable()
    let model = listing.aliasOf ?? listing.id
    let alias = listing.aliasOf == nil ? nil : listing.id
    return table.modelfilePreset(model: model, alias: alias)
  }
}

extension Array {
  var nilIfEmpty: Self? { isEmpty ? nil : self }
}
