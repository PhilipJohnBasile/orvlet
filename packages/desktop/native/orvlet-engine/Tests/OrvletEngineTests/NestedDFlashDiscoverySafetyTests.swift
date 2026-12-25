// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) covering:
// - CARBON-02: Nested `<model_dir>/dflash2/` profile compatibility gating, VLM vision trade-off,
//   and `NativeMLXEngine.replaceDraft` activation when `profile.draftModel == nil`.
// - ASTRA-05: Signature admission for auto-discovered nested `dflash2/` companions under an
//   unsigned parent (unknown, trusted, tampered, revoked, and downgrade protection).
// - ASTRA-12: Concrete draft artifact fingerprinting invalidating resident slots on in-place
//   replacement and rejecting mid-load mutation before slot publication.
// - ASTRA-13: Bounded regular-file reads (`O_NOFOLLOW`, realpath containment, separate config
//   and receipt byte caps) for nested `<model_dir>/dflash2/` discovery.
// - ASTRA-14: Exact integer boundary validation without process traps in Wisp-2.0 and Wisp-2.1
//   contracts (`Int.max`, `Int.min`, `2^63` / `Double(Int.max)`, fractions, and booleans).

import CryptoKit
import Darwin
import Foundation
import MLX
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct NestedDFlashDiscoverySafetyTests {

  // MARK: - Fixtures (Pure CPU / Filesystem Only)

  private func makeTempDir(prefix: String = "orvlet-nested-dflash") throws -> URL {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("\(prefix)-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  private func makeTargetConfig(
    modelType: String = "qwen3",
    hiddenSize: Int = 32,
    layers: Int = 4,
    heads: Int = 4,
    kvHeads: Int = 2,
    headDim: Int = 8,
    intermediateSize: Int = 64,
    vocabSize: Int = 64
  ) -> [String: Any] {
    [
      "model_type": modelType,
      "architectures": ["Qwen3ForCausalLM"],
      "hidden_size": hiddenSize,
      "num_hidden_layers": layers,
      "num_attention_heads": heads,
      "num_key_value_heads": kvHeads,
      "head_dim": headDim,
      "intermediate_size": intermediateSize,
      "vocab_size": vocabSize,
      "max_position_embeddings": 1024,
      "rms_norm_eps": 1e-6,
      "rope_theta": 10000.0,
      "tie_word_embeddings": true,
    ]
  }

  private func makeDFlashConfig(
    hiddenSize: Int = 32,
    targetLayers: Int = 4,
    heads: Int = 4,
    kvHeads: Int = 2,
    headDim: Int = 8,
    intermediateSize: Int = 64,
    vocabSize: Int = 64,
    blockSize: Int = 6,
    targetLayerIDs: [Int] = [0, 2]
  ) -> [String: Any] {
    [
      "architectures": ["DFlash2DraftModel"],
      "model_type": "qwen3",
      "is_causal": false,
      "attention_bias": false,
      "hidden_act": "silu",
      "hidden_size": hiddenSize,
      "intermediate_size": intermediateSize,
      "num_attention_heads": heads,
      "num_key_value_heads": kvHeads,
      "head_dim": headDim,
      "num_hidden_layers": 1,
      "num_target_layers": targetLayers,
      "layer_types": ["sliding_attention"],
      "rms_norm_eps": 1e-6,
      "sliding_window": 32,
      "use_sliding_window": true,
      "tie_word_embeddings": false,
      "vocab_size": vocabSize,
      "rope_parameters": ["rope_theta": 10000.0, "rope_type": "default"],
      "dflash_config": [
        "block_size": blockSize,
        "conv_group_size": 8,
        "conv_kernel_size": 2,
        "mask_token_id": 0,
        "output_multiplier": 1.0,
        "selector_rank": 8,
        "selector_top_k": 4,
        "target_layer_ids": targetLayerIDs,
        "tap_shift": 0,
      ] as [String: Any],
    ]
  }

  /// Writes a valid synthetic target MLX directory and nested `<target>/dflash2/` package on pure CPU.
  private func createTargetWithNestedDFlash(
    in root: URL,
    includeRealDFlashWeights: Bool = false
  ) throws -> (targetDir: URL, dflashDir: URL, entry: EngineCatalogEntry) {
    let targetDir = root.appendingPathComponent("target-model", isDirectory: true)
    let dflashDir = targetDir.appendingPathComponent("dflash2", isDirectory: true)
    try FileManager.default.createDirectory(at: dflashDir, withIntermediateDirectories: true)

    let targetConfigData = try JSONSerialization.data(withJSONObject: makeTargetConfig(), options: [.sortedKeys])
    try targetConfigData.write(to: targetDir.appendingPathComponent("config.json"))
    try Data("{}".utf8).write(to: targetDir.appendingPathComponent("tokenizer.json"))
    try Data("{}".utf8).write(to: targetDir.appendingPathComponent("tokenizer_config.json"))

    let draftConfigData = try JSONSerialization.data(withJSONObject: makeDFlashConfig(), options: [.sortedKeys])
    try draftConfigData.write(to: dflashDir.appendingPathComponent("config.json"))

    if includeRealDFlashWeights {
      try Device.withDefaultDevice(.cpu) {
        let targetWeights: [String: MLXArray] = [
          "model.norm.weight": MLXArray.ones([32], dtype: .float32),
        ]
        eval(Array(targetWeights.values))
        try MLX.save(
          arrays: targetWeights,
          metadata: ["format": "mlx"],
          url: targetDir.appendingPathComponent("model.safetensors")
        )
        let parsed = try NativeDFlashDraftConfiguration.parse(
          draftConfigData,
          target: .init(hiddenSize: 32, layers: 4, vocabularySize: 64)
        )
        let draftArrays = NativeDFlashTests.randomWeights(parsed, seed: 4242, fanIn: true)
          .mapValues { $0.asType(.float32) }
        eval(Array(draftArrays.values))
        try MLX.save(
          arrays: draftArrays,
          metadata: ["format": "mlx"],
          url: dflashDir.appendingPathComponent("model.safetensors")
        )
      }
    } else {
      try Data("SYNTHETIC_TARGET_WEIGHTS_V1".utf8)
        .write(to: targetDir.appendingPathComponent("model.safetensors"))
      try Data("SYNTHETIC_DFLASH_WEIGHTS_V1".utf8)
        .write(to: dflashDir.appendingPathComponent("model.safetensors"))
    }

    let entry = EngineCatalogEntry(
      id: "fixture/target-model",
      name: "target-model",
      source: "library",
      format: "mlx",
      path: targetDir.path,
      sizeBytes: 1024,
      quantization: nil
    )
    return (targetDir, dflashDir, entry)
  }

  @discardableResult
  private func signDirectory(
    _ location: URL,
    key: Curve25519.Signing.PrivateKey = .init(),
    publisher: String = "Fixture Publisher"
  ) throws -> String {
    let (root, sidecar, entrypoint) = ModelArtifactSignature.paths(location)
    let inventory = try ModelArtifactSignature.inventory(root: root, entrypoint: entrypoint)
    let files: [[String: Any]] = try inventory.keys.sorted().map { name in
      let data = try Data(contentsOf: root.appendingPathComponent(name))
      return [
        "path": name,
        "size": data.count,
        "sha256": ModelArtifactSignature.hex(SHA256.hash(data: data)),
      ]
    }
    let payload = try ModelArtifactSignature.canonical([
      "version": 1,
      "publisher": publisher,
      "entrypoint": entrypoint,
      "files": files,
    ])
    let signature = try key.signature(for: ModelArtifactSignature.domain + payload)
    let envelope = try ModelArtifactSignature.canonical([
      "version": 1,
      "algorithm": "Ed25519",
      "publicKey": key.publicKey.rawRepresentation.base64EncodedString(),
      "signature": signature.base64EncodedString(),
      "payload": payload.base64EncodedString(),
    ])
    try envelope.write(to: sidecar)
    return ModelArtifactSignature.hex(SHA256.hash(data: key.publicKey.rawRepresentation))
  }

  private func makeHost(entries: [EngineCatalogEntry], stateDir: URL) -> EngineModelHost {
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.stateDirectory = stateDir.path
    return EngineModelHost(
      governor: EngineGovernor(observeSystem: false),
      options: options,
      scanCatalog: { _ in EngineCatalogScan(entries: entries, folders: []) }
    )
  }

  // MARK: - CARBON-02: Profile Compatibility Gating, VLM Trade-Off & `replaceDraft` Activation

  @Test func carbon02NestedDFlash2AutoEligibilityGatesAllIncompatibleOptions() async throws {
    let root = try makeTempDir(prefix: "orvlet-carbon02-gate")
    let state = try makeTempDir(prefix: "orvlet-carbon02-state")
    defer {
      try? FileManager.default.removeItem(at: root)
      try? FileManager.default.removeItem(at: state)
    }

    let (_, dflashDir, targetEntry) = try createTargetWithNestedDFlash(in: root)
    let host = makeHost(entries: [targetEntry], stateDir: state)

    // Default compatible MLX load discovers and resolves nested `dflash2/`.
    let defaultProfile = NativeLoadProfile()
    #expect(EngineModelHost.isNestedDFlash2AutoEligible(profile: defaultProfile, targetFormat: "mlx", environment: [:]))
    let discovered = await host.nestedDFlash2DraftDirectory(for: defaultProfile, target: targetEntry, environment: [:])
    #expect(discovered?.standardizedFileURL.resolvingSymlinksInPath().path == dflashDir.standardizedFileURL.resolvingSymlinksInPath().path)
    let resolvedDefault = try await host.resolveEffectiveDraft(profile: defaultProfile, target: targetEntry, environment: [:])
    #expect(resolvedDefault != nil)
    #expect(resolvedDefault?.isNested == true)

    // Explicit opt-out env disables nested discovery.
    #expect(!EngineModelHost.isNestedDFlash2AutoEligible(
      profile: defaultProfile,
      targetFormat: "mlx",
      environment: ["ORVLET_DISABLE_NESTED_DFLASH": "1"]
    ))
    #expect(await host.nestedDFlash2DraftDirectory(
      for: defaultProfile,
      target: targetEntry,
      environment: ["ORVLET_DISABLE_NESTED_DFLASH": "1"]
    ) == nil)

    // GGUF targets are ineligible.
    #expect(!EngineModelHost.isNestedDFlash2AutoEligible(profile: defaultProfile, targetFormat: "gguf", environment: [:]))

    // Every incompatible load option must bypass nested auto-discovery so valid loads never fail.
    let incompatibleProfiles: [(String, NativeLoadProfile)] = [
      ("mtpDepth", { var p = NativeLoadProfile(); p.mtpDepth = 3; return p }()),
      ("mtpAssistant", { var p = NativeLoadProfile(); p.mtpAssistant = "other/assistant"; return p }()),
      ("mtpAdapter", { var p = NativeLoadProfile(); p.mtpAdapter = "adapter-1"; return p }()),
      ("selfSpeculation", { var p = NativeLoadProfile(); p.selfSpeculation = .ngramSimple; return p }()),
      ("adapter", { var p = NativeLoadProfile(); p.adapter = "lora-1"; return p }()),
      ("adapters", { var p = NativeLoadProfile(); p.adapters = [NativeAdapterWeight(id: "lora-1", weight: 1.0)]; return p }()),
      ("kvCacheMode", { var p = NativeLoadProfile(); p.kvCacheMode = .turboQuantBalanced; return p }()),
      ("kvPrecision=int8", { var p = NativeLoadProfile(); p.kvPrecision = .int8; return p }()),
      ("kvPrecision=int4", { var p = NativeLoadProfile(); p.kvPrecision = .int4; return p }()),
      ("explicitAsymmetricKV", { var p = NativeLoadProfile(); p.kvKeyBits = 8; p.kvValueBits = 4; return p }()),
      ("pagedKVCache", { var p = NativeLoadProfile(); p.pagedKVCache = true; return p }()),
      ("kvHotCacheMB", { var p = NativeLoadProfile(); p.kvHotCacheMB = 128; return p }()),
      ("isq", { var p = NativeLoadProfile(); p.isq = try! NativeInSituQuantization.profile(weightBits: 4); return p }()),
      ("gpuLayers", { var p = NativeLoadProfile(); p.gpuLayers = 8; return p }()),
      ("fusedDecode", { var p = NativeLoadProfile(); p.fusedDecode = MegakernelDecode.Tuning(); return p }()),
      ("expertShare", { var p = NativeLoadProfile(); p.expertShare = 50; return p }()),
      ("parallel>1", { var p = NativeLoadProfile(); p.parallel = 2; return p }()),
    ]
    for (label, profile) in incompatibleProfiles {
      #expect(
        !EngineModelHost.isNestedDFlash2AutoEligible(profile: profile, targetFormat: "mlx", environment: [:]),
        "Expected \(label) to disable nested dflash2 auto-discovery"
      )
      #expect(
        await host.nestedDFlash2DraftDirectory(for: profile, target: targetEntry, environment: [:]) == nil,
        "Expected nestedDFlash2DraftDirectory to return nil for \(label)"
      )
      #expect(
        try await host.resolveEffectiveDraft(profile: profile, target: targetEntry, environment: [:]) == nil,
        "Expected resolveEffectiveDraft to return nil for \(label)"
      )
    }

    // Empty adapters array remains compatible.
    var emptyAdapters = NativeLoadProfile()
    emptyAdapters.adapters = []
    #expect(EngineModelHost.isNestedDFlash2AutoEligible(profile: emptyAdapters, targetFormat: "mlx", environment: [:]))

    // VLM target preservation trade-off (`preservesDFlashVisionTarget`):
    #expect(NativeMLXEngine.preservesDFlashVisionTarget(isDFlashDraft: true, promptReuseEnabled: false, family: "qwen3_5"))
    #expect(!NativeMLXEngine.preservesDFlashVisionTarget(isDFlashDraft: true, promptReuseEnabled: true, family: "qwen3_5"))
    #expect(!NativeMLXEngine.preservesDFlashVisionTarget(isDFlashDraft: true, promptReuseEnabled: false, family: "qwen3_5_moe"))
    #expect(!NativeMLXEngine.preservesDFlashVisionTarget(isDFlashDraft: false, promptReuseEnabled: false, family: "qwen3_5"))
  }

  @Test func carbon02ReplaceDraftActivatesNestedDFlashPackageWhenProfileDraftModelIsNilOnPureCPU() async throws {
    let root = try makeTempDir(prefix: "orvlet-carbon02-replace")
    defer { try? FileManager.default.removeItem(at: root) }

    let (targetDir, dflashDir, _) = try createTargetWithNestedDFlash(in: root, includeRealDFlashWeights: true)
    let targetSelection = try await LocalMLXModel.inspect(targetDir)
    let draftSelection = try await LocalMLXModel.inspectDraftPackage(dflashDir)

    let defaultProfile = NativeLoadProfile()
    #expect(defaultProfile.draftModel == nil)
    #expect(
      NativeMLXEngine.effectiveDraftIdentifier(for: draftSelection, profile: defaultProfile)
        == draftSelection.identity
    )

    let engine = NativeMLXEngine(core: EngineGovernor(observeSystem: false))
    await engine.configureDraftTestingState(
      selection: targetSelection,
      kvPrecision: .float16,
      dflashPackageLoader: { draft, id, main, core, proposals in
        try Device.withDefaultDevice(.cpu) {
          try NativeDFlashDraftPackage.loadSync(draft, id: id, main: main, core: core, proposals: proposals)
        }
      }
    )

    // Activate nested DFlash 2 drafter with `profile.draftModel == nil` (the exact P0 bug).
    try await engine.replaceDraft(draftSelection, profile: defaultProfile)

    let loaded = await engine.dflashDraft
    #expect(loaded != nil, "replaceDraft must activate NativeDFlashDraftPackage when profile.draftModel is nil")
    #expect(loaded?.id == draftSelection.identity)
    #expect(loaded?.selection.identity == draftSelection.identity)
    #expect(loaded?.proposals == 5)
    #expect(defaultProfile.draftModel == nil, "saved profile.draftModel must remain nil")

    // Updating draftTokens on the same nested package keeps its loaded weights and updates proposal count.
    var narrowProfile = NativeLoadProfile()
    narrowProfile.draftTokens = 3
    try await engine.replaceDraft(draftSelection, profile: narrowProfile)
    let narrowed = await engine.dflashDraft
    #expect(narrowed?.id == draftSelection.identity)
    #expect(narrowed?.proposals == 3)

    // Explicit `profile.draftModel` takes precedence as the effective identifier.
    var explicitProfile = NativeLoadProfile()
    explicitProfile.draftModel = "library/explicit/dflash2"
    #expect(
      NativeMLXEngine.effectiveDraftIdentifier(for: draftSelection, profile: explicitProfile)
        == "library/explicit/dflash2"
    )

    // Passing nil drops the active DFlash 2 drafter cleanly.
    try await engine.replaceDraft(nil, profile: defaultProfile)
    #expect(await engine.dflashDraft == nil)
  }

  // MARK: - ASTRA-05: Signed Nested `dflash2/` Companion Signature Admission

  @Test func astra05SignedNestedDFlash2CompanionAdmissionUnderUnsignedParent() async throws {
    let root = try makeTempDir(prefix: "orvlet-astra05-sig")
    let state = try makeTempDir(prefix: "orvlet-astra05-state")
    defer {
      try? FileManager.default.removeItem(at: root)
      try? FileManager.default.removeItem(at: state)
    }

    let (targetDir, dflashDir, targetEntry) = try createTargetWithNestedDFlash(in: root)
    // Parent remains UNSIGNED while nested `dflash2/` carries an Ed25519 signature.
    let key = Curve25519.Signing.PrivateKey()
    let fingerprint = try signDirectory(dflashDir, key: key, publisher: "Nested Draft Publisher")
    let host = makeHost(entries: [targetEntry], stateDir: state)
    let defaultProfile = NativeLoadProfile()

    // 1. Unknown publisher on nested `dflash2/` under an unsigned parent MUST fail closed.
    do {
      _ = try await host.resolveEffectiveDraft(profile: defaultProfile, target: targetEntry, environment: [:])
      Issue.record("Expected unknown signed nested dflash2 companion to fail admission")
    } catch let failure as CoreFailure {
      #expect(failure.code == "model_signature")
    }

    // 2. Explicitly trusting the publisher fingerprint admits the nested companion.
    let trustedView = try await host.modelSignatures.decide(
      model: "\(targetEntry.id)/dflash2",
      location: dflashDir,
      fingerprint: fingerprint,
      decision: "trusted"
    )
    #expect(trustedView.allowed && trustedView.status == "trusted")

    let resolved = try #require(
      try await host.resolveEffectiveDraft(profile: defaultProfile, target: targetEntry, environment: [:])
    )
    #expect(resolved.isNested)
    #expect(resolved.signatureModel == "\(targetEntry.id)/dflash2")

    // Install matching resident slot and verify reuse succeeds while intact & trusted.
    let canonicalTarget = targetDir.resolvingSymlinksInPath().standardizedFileURL.path
    let revision = await host.currentLibraryRevisionForTesting()
    await host.installSlotForTesting(EngineModelSlot(
      entry: targetEntry,
      engine: NativeMLXEngine(core: EngineGovernor(observeSystem: false)),
      identity: "synthetic-target-id",
      at: Date(),
      seconds: 0.1,
      profile: defaultProfile,
      callerProfile: defaultProfile,
      catalogRevision: revision,
      artifactPath: canonicalTarget,
      draftPath: resolved.canonicalPath,
      draftFingerprint: resolved.fingerprint,
      alias: nil,
      lastUsed: .now,
      idleSince: Date(),
      idleDeadline: nil,
      expiryGeneration: 1,
      activeRequests: 0
    ))
    let reused = try await host.loadOwnedForTesting(targetEntry.id, profile: nil, allowReload: false)
    #expect(reused == false)

    // 3. Tampering with signed nested companion weights fails admission on BOTH resolution and slot reuse.
    let weightsURL = dflashDir.appendingPathComponent("model.safetensors")
    let originalWeights = try Data(contentsOf: weightsURL)
    try Data("TAMPERED_DFLASH_WEIGHTS_!!".utf8).write(to: weightsURL)

    do {
      _ = try await host.resolveEffectiveDraft(profile: defaultProfile, target: targetEntry, environment: [:])
      Issue.record("Expected tampered signed nested dflash2 weights to fail admission")
    } catch let failure as CoreFailure {
      #expect(failure.code == "model_signature")
    }
    do {
      _ = try await host.loadOwnedForTesting(targetEntry.id, profile: nil, allowReload: false)
      Issue.record("Expected resident slot reuse to fail closed on tampered nested dflash2 weights")
    } catch let failure as CoreFailure {
      #expect(failure.code == "model_signature")
    }
    do {
      try await host.revalidateResolvedDraft(resolved)
      Issue.record("Expected post-load revalidation to fail closed on tampered nested dflash2 weights")
    } catch let failure as CoreFailure {
      #expect(failure.code == "model_signature")
    }

    // 4. Tampering with signed nested companion `config.json` (making it invalid JSON while sidecar stays)
    //    MUST fail closed with `model_signature` rather than silently skipping the drafter.
    try originalWeights.write(to: weightsURL)
    let configURL = dflashDir.appendingPathComponent("config.json")
    let originalConfig = try Data(contentsOf: configURL)
    try Data("{corrupt json".utf8).write(to: configURL)
    do {
      _ = try await host.resolveEffectiveDraft(profile: defaultProfile, target: targetEntry, environment: [:])
      Issue.record("Expected tampered config.json under signed nested dflash2 to fail closed")
    } catch let failure as CoreFailure {
      #expect(failure.code == "model_signature")
    }

    // 5. Restore intact files, then REVOKE publisher -> refused on both resolution and slot reuse.
    try originalConfig.write(to: configURL)
    let revokedView = try await host.modelSignatures.decide(
      model: "\(targetEntry.id)/dflash2",
      location: dflashDir,
      fingerprint: fingerprint,
      decision: "revoked"
    )
    #expect(!revokedView.allowed && revokedView.status == "revoked")

    do {
      _ = try await host.resolveEffectiveDraft(profile: defaultProfile, target: targetEntry, environment: [:])
      Issue.record("Expected revoked nested dflash2 publisher to fail admission")
    } catch let failure as CoreFailure {
      #expect(failure.code == "model_signature")
    }
    do {
      _ = try await host.loadOwnedForTesting(targetEntry.id, profile: nil, allowReload: false)
      Issue.record("Expected resident slot reuse to fail closed after nested publisher revocation")
    } catch let failure as CoreFailure {
      #expect(failure.code == "model_signature")
    }

    // 6. Downgrade protection: deleting `.orvlet-signature.json` from a previously pinned signed companion fails closed.
    let state2 = try makeTempDir(prefix: "orvlet-astra05-state2")
    defer { try? FileManager.default.removeItem(at: state2) }
    let host2 = makeHost(entries: [targetEntry], stateDir: state2)
    _ = try await host2.modelSignatures.decide(
      model: "\(targetEntry.id)/dflash2",
      location: dflashDir,
      fingerprint: fingerprint,
      decision: "trusted"
    )
    _ = try await host2.resolveEffectiveDraft(profile: defaultProfile, target: targetEntry, environment: [:])
    try FileManager.default.removeItem(at: dflashDir.appendingPathComponent(ModelArtifactSignature.filename))
    do {
      _ = try await host2.resolveEffectiveDraft(profile: defaultProfile, target: targetEntry, environment: [:])
      Issue.record("Expected sidecar removal downgrade on previously trusted nested dflash2 to fail closed")
    } catch let failure as CoreFailure {
      #expect(failure.code == "model_signature")
    }
  }

  // MARK: - ASTRA-12: In-Place Drafter Replacement Invalidates Resident Slot & Mid-Load Publication

  @Test func astra12InPlaceDrafterReplacementInvalidatesResidentSlotAndBlocksMidLoadPublication() async throws {
    let root = try makeTempDir(prefix: "orvlet-astra12-replace")
    let state = try makeTempDir(prefix: "orvlet-astra12-state")
    defer {
      try? FileManager.default.removeItem(at: root)
      try? FileManager.default.removeItem(at: state)
    }

    let (targetDir, dflashDir, targetEntry) = try createTargetWithNestedDFlash(in: root)
    let host = makeHost(entries: [targetEntry], stateDir: state)
    let defaultProfile = NativeLoadProfile()

    let resolved1 = try #require(
      try await host.resolveEffectiveDraft(profile: defaultProfile, target: targetEntry, environment: [:])
    )
    let canonicalTarget = targetDir.resolvingSymlinksInPath().standardizedFileURL.path
    let revision = await host.currentLibraryRevisionForTesting()

    await host.installSlotForTesting(EngineModelSlot(
      entry: targetEntry,
      engine: NativeMLXEngine(core: EngineGovernor(observeSystem: false)),
      identity: "synthetic-target-id",
      at: Date(),
      seconds: 0.1,
      profile: defaultProfile,
      callerProfile: defaultProfile,
      catalogRevision: revision,
      artifactPath: canonicalTarget,
      draftPath: resolved1.canonicalPath,
      draftFingerprint: resolved1.fingerprint,
      alias: nil,
      lastUsed: .now,
      idleSince: Date(),
      idleDeadline: nil,
      expiryGeneration: 1,
      activeRequests: 0
    ))

    // Unchanged companion reuses the resident slot cleanly.
    #expect(try await host.loadOwnedForTesting(targetEntry.id, profile: nil, allowReload: false) == false)

    // Replace the unsigned companion weights IN PLACE (same path, same library revision, same byte length!).
    let weightsURL = dflashDir.appendingPathComponent("model.safetensors")
    try Data("SYNTHETIC_DFLASH_WEIGHTS_V2".utf8).write(to: weightsURL)

    let resolved2 = try #require(
      try await host.resolveEffectiveDraft(profile: defaultProfile, target: targetEntry, environment: [:])
    )
    #expect(resolved2.canonicalPath == resolved1.canonicalPath)
    #expect(resolved2.fingerprint != resolved1.fingerprint)

    // Resident slot reuse MUST be invalidated even though path and libraryRevision did not change.
    do {
      _ = try await host.loadOwnedForTesting(targetEntry.id, profile: nil, allowReload: false)
      Issue.record("Expected in-place drafter replacement to invalidate resident slot reuse")
    } catch let failure as CoreFailure {
      #expect(failure.code == "model_not_found")
    }

    // Mid-load revalidation before slot publication MUST reject a companion whose bytes changed after resolution.
    do {
      try await host.revalidateResolvedDraft(resolved1)
      Issue.record("Expected revalidateResolvedDraft to reject companion mutated during load")
    } catch let failure as CoreFailure {
      #expect(failure.code == "provider_changed")
    }
    // Revalidation of the newly resolved companion succeeds while unchanged.
    try await host.revalidateResolvedDraft(resolved2)

    // Removing the nested `dflash2/` companion in place also invalidates the resident slot.
    try FileManager.default.removeItem(at: dflashDir)
    #expect(try await host.resolveEffectiveDraft(profile: defaultProfile, target: targetEntry, environment: [:]) == nil)
    do {
      _ = try await host.loadOwnedForTesting(targetEntry.id, profile: nil, allowReload: false)
      Issue.record("Expected removal of nested dflash2 companion to invalidate resident slot reuse")
    } catch let failure as CoreFailure {
      #expect(failure.code == "model_not_found")
    }

    // Explicit catalog draft replaced in place also invalidates resident slot reuse.
    let explicitDraftDir = root.appendingPathComponent("explicit-draft", isDirectory: true)
    try FileManager.default.createDirectory(at: explicitDraftDir, withIntermediateDirectories: true)
    let draftConfigData = try JSONSerialization.data(withJSONObject: makeDFlashConfig(), options: [.sortedKeys])
    try draftConfigData.write(to: explicitDraftDir.appendingPathComponent("config.json"))
    let explicitWeightsURL = explicitDraftDir.appendingPathComponent("model.safetensors")
    try Data("EXPLICIT_DFLASH_WEIGHTS_V1".utf8).write(to: explicitWeightsURL)

    let explicitEntry = EngineCatalogEntry(
      id: "fixture/explicit-draft",
      name: "explicit-draft",
      source: "library",
      format: "mlx",
      path: explicitDraftDir.path,
      sizeBytes: 512,
      quantization: nil
    )
    let explicitHost = makeHost(entries: [targetEntry, explicitEntry], stateDir: state)
    var explicitProfile = NativeLoadProfile()
    explicitProfile.draftModel = explicitEntry.id

    let explicitResolved1 = try #require(
      try await explicitHost.resolveEffectiveDraft(profile: explicitProfile, target: targetEntry, environment: [:])
    )
    let explicitRev = await explicitHost.currentLibraryRevisionForTesting()
    await explicitHost.installSlotForTesting(EngineModelSlot(
      entry: targetEntry,
      engine: NativeMLXEngine(core: EngineGovernor(observeSystem: false)),
      identity: "synthetic-target-id",
      at: Date(),
      seconds: 0.1,
      profile: explicitProfile,
      callerProfile: explicitProfile,
      catalogRevision: explicitRev,
      artifactPath: canonicalTarget,
      draftPath: explicitResolved1.canonicalPath,
      draftFingerprint: explicitResolved1.fingerprint,
      alias: nil,
      lastUsed: .now,
      idleSince: Date(),
      idleDeadline: nil,
      expiryGeneration: 1,
      activeRequests: 0
    ))
    #expect(try await explicitHost.loadOwnedForTesting(targetEntry.id, profile: nil, allowReload: false) == false)

    try Data("EXPLICIT_DFLASH_WEIGHTS_V2".utf8).write(to: explicitWeightsURL)
    let explicitResolved2 = try #require(
      try await explicitHost.resolveEffectiveDraft(profile: explicitProfile, target: targetEntry, environment: [:])
    )
    #expect(explicitResolved2.canonicalPath == explicitResolved1.canonicalPath)
    #expect(explicitResolved2.fingerprint != explicitResolved1.fingerprint)
    do {
      _ = try await explicitHost.loadOwnedForTesting(targetEntry.id, profile: nil, allowReload: false)
      Issue.record("Expected in-place replacement of explicit catalog draft to invalidate resident slot reuse")
    } catch let failure as CoreFailure {
      #expect(failure.code == "model_not_found")
    }
  }

  // MARK: - ASTRA-13: Bounded Regular-File Reads & Child Symlink Escape Rejection

  @Test func astra13NestedDFlash2RejectsOversizedFilesAndChildSymlinkEscapes() async throws {
    let root = try makeTempDir(prefix: "orvlet-astra13-bounds")
    let outsideDir = try makeTempDir(prefix: "orvlet-astra13-outside")
    defer {
      try? FileManager.default.removeItem(at: root)
      try? FileManager.default.removeItem(at: outsideDir)
    }

    let modelDir = root.appendingPathComponent("model", isDirectory: true)
    let dflashDir = modelDir.appendingPathComponent("dflash2", isDirectory: true)
    try FileManager.default.createDirectory(at: dflashDir, withIntermediateDirectories: true)

    let baseConfig = #"{"architectures":["DFlash2DraftModel"],"dflash_config":{"block_size":8},"model_type":"qwen3"}"#
    let outsideConfig = outsideDir.appendingPathComponent("config.json")
    try Data(baseConfig.utf8).write(to: outsideConfig)
    let outsideReceipt = outsideDir.appendingPathComponent("wisp_spec_receipt.json")
    try Data(#"{"verified":true}"#.utf8).write(to: outsideReceipt)

    // 1. Exact config cap succeeds; `maximumConfigBytes + 1` fails closed.
    let exactConfigPadding = NativeNestedDraftContract.maximumConfigBytes - baseConfig.utf8.count
    let exactConfigData = Data((baseConfig + String(repeating: " ", count: exactConfigPadding)).utf8)
    #expect(exactConfigData.count == NativeNestedDraftContract.maximumConfigBytes)
    try exactConfigData.write(to: dflashDir.appendingPathComponent("config.json"))
    #expect(NativeDFlashDraftConfiguration.discoverNestedPackage(in: modelDir) != nil)
    #expect(try NativeNestedDraftContract.discoverNestedDFlash2(in: modelDir).wispSpecReceiptVerified == false)

    let oversizedConfigData = exactConfigData + Data(" ".utf8)
    #expect(oversizedConfigData.count == NativeNestedDraftContract.maximumConfigBytes + 1)
    try oversizedConfigData.write(to: dflashDir.appendingPathComponent("config.json"))
    #expect(NativeDFlashDraftConfiguration.discoverNestedPackage(in: modelDir) == nil)
    #expect(throws: CoreFailure.self) {
      _ = try NativeNestedDraftContract.discoverNestedDFlash2(in: modelDir)
    }

    // Restore valid config for receipt cap & symlink checks.
    try Data(baseConfig.utf8).write(to: dflashDir.appendingPathComponent("config.json"))

    // 2. Separate receipt cap: exact `maximumSpecReceiptBytes` succeeds; +1 fails closed.
    #expect(NativeNestedDraftContract.maximumSpecReceiptBytes < NativeNestedDraftContract.maximumConfigBytes)
    let baseReceipt = #"{"verified":true}"#
    let exactReceiptPadding = NativeNestedDraftContract.maximumSpecReceiptBytes - baseReceipt.utf8.count
    let exactReceiptData = Data((baseReceipt + String(repeating: " ", count: exactReceiptPadding)).utf8)
    #expect(exactReceiptData.count == NativeNestedDraftContract.maximumSpecReceiptBytes)
    let receiptURL = dflashDir.appendingPathComponent("wisp_spec_receipt.json")
    try exactReceiptData.write(to: receiptURL)
    #expect(try NativeNestedDraftContract.discoverNestedDFlash2(in: modelDir, requireSpecReceipt: true).wispSpecReceiptVerified)

    let oversizedReceiptData = exactReceiptData + Data(" ".utf8)
    try oversizedReceiptData.write(to: receiptURL)
    #expect(throws: CoreFailure.self) {
      _ = try NativeNestedDraftContract.discoverNestedDFlash2(in: modelDir, requireSpecReceipt: false)
    }

    // Non-boolean `"verified": 1` in receipt fails closed.
    try Data(#"{"verified":1}"#.utf8).write(to: receiptURL)
    #expect(throws: CoreFailure.self) {
      _ = try NativeNestedDraftContract.discoverNestedDFlash2(in: modelDir, requireSpecReceipt: false)
    }

    // 3. Child symlink escape for `wisp_spec_receipt.json` (both valid outside target and dangling link).
    try FileManager.default.removeItem(at: receiptURL)
    try FileManager.default.createSymbolicLink(at: receiptURL, withDestinationURL: outsideReceipt)
    #expect(throws: CoreFailure.self) {
      _ = try NativeNestedDraftContract.discoverNestedDFlash2(in: modelDir, requireSpecReceipt: false)
    }

    try FileManager.default.removeItem(at: receiptURL)
    try FileManager.default.createSymbolicLink(
      atPath: receiptURL.path,
      withDestinationPath: outsideDir.appendingPathComponent("does-not-exist.json").path
    )
    #expect(throws: CoreFailure.self) {
      _ = try NativeNestedDraftContract.discoverNestedDFlash2(in: modelDir, requireSpecReceipt: false)
    }
    try FileManager.default.removeItem(at: receiptURL)

    // 4. Child symlink escape for `config.json`.
    let configURL = dflashDir.appendingPathComponent("config.json")
    try FileManager.default.removeItem(at: configURL)
    try FileManager.default.createSymbolicLink(at: configURL, withDestinationURL: outsideConfig)
    #expect(NativeDFlashDraftConfiguration.discoverNestedPackage(in: modelDir) == nil)
    #expect(throws: CoreFailure.self) {
      _ = try NativeNestedDraftContract.discoverNestedDFlash2(in: modelDir)
    }

    // 5. Symlinked `dflash2/` subdirectory escaping `modelDir`.
    try FileManager.default.removeItem(at: dflashDir)
    try FileManager.default.createSymbolicLink(at: dflashDir, withDestinationURL: outsideDir)
    #expect(NativeDFlashDraftConfiguration.discoverNestedPackage(in: modelDir) == nil)
    #expect(throws: CoreFailure.self) {
      _ = try NativeNestedDraftContract.discoverNestedDFlash2(in: modelDir)
    }

    // 6. Unsafe subdirectory traversal strings are refused.
    for badSubdir in ["", "/", "/etc", ".", "..", "../outside", "a/../b", "a//b", "a\\b", "dflash2\0"] {
      #expect(NativeDFlashDraftConfiguration.discoverNestedPackage(in: modelDir, subdirectory: badSubdir) == nil)
      #expect(throws: CoreFailure.self) {
        _ = try NativeNestedDraftContract.discoverNestedDFlash2(in: modelDir, subdirectory: badSubdir)
      }
    }
  }

  // MARK: - ASTRA-14: Integer Boundary Validation Without Process Traps

  @Test func astra14Wisp20AndWisp21ExactIntBoundaryValidationWithoutTrapping() throws {
    let parsers: [(String, (Any?) -> Int?)] = [
      ("Wisp-2.1", NativeWisp21Eagle3Contract.exactInt),
      ("Wisp-2.0", NativeWisp2MTPContract.exactInt),
    ]

    for (label, parse) in parsers {
      // Exact integer boundaries preserved without lossy Double rounding (including 0 and 1, which
      // bridge to Bool on Darwin `is Bool` checks unless checked via `CFBooleanGetTypeID`).
      #expect(parse(0) == 0, "\(label) must accept Swift 0")
      #expect(parse(1) == 1, "\(label) must accept Swift 1")
      #expect(parse(NSNumber(value: 0)) == 0, "\(label) must accept NSNumber(0)")
      #expect(parse(NSNumber(value: 1)) == 1, "\(label) must accept NSNumber(1)")
      let json01 = try #require(try JSONSerialization.jsonObject(with: Data(#"{"z":0,"o":1,"t":true,"f":false}"#.utf8)) as? [String: Any])
      #expect(parse(json01["z"]) == 0, "\(label) must accept JSON 0")
      #expect(parse(json01["o"]) == 1, "\(label) must accept JSON 1")
      #expect(parse(json01["t"]) == nil, "\(label) must reject JSON true")
      #expect(parse(json01["f"]) == nil, "\(label) must reject JSON false")
      #expect(parse(Int.max) == Int.max, "\(label) must preserve Int.max")
      #expect(parse(Int.min) == Int.min, "\(label) must preserve Int.min")
      #expect(parse(Int64.max) == Int.max, "\(label) must preserve Int64.max")
      #expect(parse(Int64.min) == Int.min, "\(label) must preserve Int64.min")
      #expect(parse(UInt64(Int.max)) == Int.max, "\(label) must preserve UInt64(Int.max)")
      #expect(parse(NSNumber(value: Int64.max)) == Int.max, "\(label) must preserve NSNumber(Int64.max)")
      #expect(parse(NSNumber(value: Int64.min)) == Int.min, "\(label) must preserve NSNumber(Int64.min)")
      #expect(parse(NSDecimalNumber(string: "9223372036854775807")) == Int.max, "\(label) must preserve exact decimal Int.max")
      #expect(parse(NSDecimalNumber(string: "-9223372036854775808")) == Int.min, "\(label) must preserve exact decimal Int.min")

      // Critical trap regression: `Double(Int.max)` rounds to `2^63` on 64-bit Swift and must return nil, never trap!
      #expect(parse(Double(Int.max)) == nil, "\(label) must return nil for Double(Int.max) (2^63)")
      #expect(parse(NSNumber(value: Double(Int.max))) == nil, "\(label) must return nil for NSNumber(Double(Int.max))")
      #expect(parse(Double(Int.min)) == Int.min, "\(label) must preserve exact Double(Int.min) (-2^63)")
      #expect(parse(UInt64(Int.max) + 1) == nil, "\(label) must return nil for 2^63 UInt64")
      #expect(parse(UInt64.max) == nil, "\(label) must return nil for UInt64.max")
      #expect(parse(NSDecimalNumber(string: "9223372036854775808")) == nil, "\(label) must return nil for decimal 2^63")

      // Non-finite and fractional floats rejected.
      #expect(parse(Double.nan) == nil, "\(label) must reject NaN")
      #expect(parse(Double.infinity) == nil, "\(label) must reject +Inf")
      #expect(parse(-Double.infinity) == nil, "\(label) must reject -Inf")
      #expect(parse(1e30) == nil, "\(label) must reject 1e30")
      #expect(parse(1.5) == nil, "\(label) must reject 1.5")
      #expect(parse(-0.25) == nil, "\(label) must reject -0.25")
      #expect(parse(NSDecimalNumber(string: "3.5")) == nil, "\(label) must reject decimal 3.5")

      // Exact integral floats accepted.
      #expect(parse(0.0) == 0, "\(label) must accept 0.0")
      #expect(parse(-0.0) == 0, "\(label) must accept -0.0")
      #expect(parse(3.0) == 3, "\(label) must accept 3.0")
      #expect(parse(-42.0) == -42, "\(label) must accept -42.0")

      // Booleans and non-numbers rejected.
      #expect(parse(true) == nil, "\(label) must reject Swift true")
      #expect(parse(false) == nil, "\(label) must reject Swift false")
      #expect(parse(NSNumber(value: true)) == nil, "\(label) must reject NSNumber(true)")
      #expect(parse(NSNumber(value: false)) == nil, "\(label) must reject NSNumber(false)")
      #expect(parse("3") == nil, "\(label) must reject String")
      #expect(parse(NSNull()) == nil, "\(label) must reject NSNull")
      #expect(parse(nil) == nil, "\(label) must reject nil")
    }

    // End-to-end JSON payload parsing for both Wisp-2.1 and Wisp-2.0 with `2^63` (`9223372036854775808` / `9223372036854775808.0`).
    let root = try makeTempDir(prefix: "orvlet-astra14-json")
    defer { try? FileManager.default.removeItem(at: root) }

    for badNumber in ["9223372036854775808", "9223372036854775808.0", "18446744073709551615", "true", "3.5"] {
      let wisp21Dir = root.appendingPathComponent("w21-\(UUID().uuidString)", isDirectory: true)
      try FileManager.default.createDirectory(at: wisp21Dir, withIntermediateDirectories: true)
      let wisp21Config = """
      {
        "schema_version": "wisp_qwen2_eagle3_v2",
        "hidden_size": \(badNumber),
        "num_hidden_layers": 28,
        "intermediate_size": 8960,
        "num_attention_heads": 12,
        "num_key_value_heads": 2,
        "vocab_size": 151936,
        "draft_vocab_size": 65536,
        "tap_layers": [2, 13, 27],
        "enable_3tap_fusion": true,
        "fusion_mode": "eagle3_prenorm",
        "recurrent_norm_mode": "prenorm"
      }
      """
      try Data(wisp21Config.utf8).write(to: wisp21Dir.appendingPathComponent("mtp_config.json"))
      #expect(throws: CoreFailure.self) {
        _ = try NativeWisp21Eagle3Contract.inspect(directory: wisp21Dir)
      }

      let wisp20Dir = root.appendingPathComponent("w20-\(UUID().uuidString)", isDirectory: true)
      try FileManager.default.createDirectory(at: wisp20Dir, withIntermediateDirectories: true)
      let wisp20Config = """
      {
        "schema_version": "wisp_mtp_config_v2",
        "draft_vocab_size": \(badNumber),
        "full_vocab_size": 151936,
        "recommended_draft_depth": 3
      }
      """
      try Data(wisp20Config.utf8).write(to: wisp20Dir.appendingPathComponent("mtp_config.json"))
      #expect(throws: CoreFailure.self) {
        _ = try NativeWisp2MTPContract.inspect(directory: wisp20Dir)
      }
    }

  }
}
