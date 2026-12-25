// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

// MARK: - Synthetic Wisp-2.1 (`wisp_qwen2_eagle3_v2`) CPU Fixture

private enum Wisp21SyntheticFixture {
  static let hiddenSize = 64
  static let intermediateSize = 128
  static let vocabSize = 128
  static let draftVocabSize = 64
  static let attentionHeads = 4
  static let groupSize = 64
  static let bits = 8

  /// Non-identity 64-entry `d2t` spanning `0..<128`.
  static let d2tTokens: [Int32] = {
    var ids: [Int32] = []
    for i in 0 ..< 32 { ids.append(Int32(i * 2)) }
    for i in 0 ..< 32 { ids.append(Int32(65 + i * 2)) }
    return ids
  }()

  static func makeT2D(from d2t: [Int32], vocabSize: Int) -> [Int32] {
    var t2d = Array(repeating: Int32(-1), count: vocabSize)
    for (draftIdx, targetID) in d2t.enumerated() {
      t2d[Int(targetID)] = Int32(draftIdx)
    }
    return t2d
  }

  static func encodeNPY(values: [Int32]) -> Data {
    let headerDict = "{'descr': '<i4', 'fortran_order': False, 'shape': (\(values.count),), }"
    var headerBytes = Data(headerDict.utf8)
    let remainder = (10 + headerBytes.count + 1) % 64
    let pad = remainder == 0 ? 0 : (64 - remainder)
    if pad > 0 { headerBytes.append(contentsOf: repeatElement(UInt8(0x20), count: pad)) }
    headerBytes.append(UInt8(0x0A))

    var out = Data([0x93, 0x4E, 0x55, 0x4D, 0x50, 0x59, 1, 0])
    var len = UInt16(headerBytes.count).littleEndian
    out.append(Data(bytes: &len, count: 2))
    out.append(headerBytes)
    for value in values {
      var le = UInt32(bitPattern: value).littleEndian
      out.append(Data(bytes: &le, count: 4))
    }
    return out
  }

  static func sha256Hex(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
  }

  struct BuiltBundle {
    let directory: URL
    let contract: NativeWisp21Eagle3Contract
    let config: NativeWisp21Qwen2Configuration
  }

  /// Creates a genuine quantized 8-bit (`group_size = 64`) Wisp-2.1 bundle strictly on CPU
  /// (`Device.withDefaultDevice(.cpu)`), writing `config.json`, `model.safetensors`,
  /// `mtp_eagle3.safetensors` (exact 36 tensors with dense FP32 `fc_fuse`), `d2t.npy`,
  /// `t2d.npy`, and `mtp_config.json` with verified inline SHA-256 digests.
  static func createBundle(
    numHiddenLayers: Int = 6,
    numKeyValueHeads: Int = 1,
    mtpNumKVHeads: Int = 1,
    tapLayers: [Int] = [1, 3, 5],
    quantized: Bool = true,
    runtimeScaleDType: String = "float32",
    recurrentNormMode: String = "prenorm",
    seed: UInt64 = 21_2026
  ) throws -> BuiltBundle {
    try Device.withDefaultDevice(.cpu) {
      MLXRandom.seed(seed)
      let dir = FileManager.default.temporaryDirectory
        .appendingPathComponent("orvlet-wisp21-test-" + UUID().uuidString, isDirectory: true)
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)

      let config = NativeWisp21Qwen2Configuration(
        hiddenSize: hiddenSize,
        hiddenLayers: numHiddenLayers,
        intermediateSize: intermediateSize,
        attentionHeads: attentionHeads,
        kvHeads: numKeyValueHeads,
        rmsNormEps: 1e-6,
        vocabularySize: vocabSize,
        ropeTheta: 1_000_000.0,
        ropeTraditional: false,
        ropeScaling: nil,
        tieWordEmbeddings: true
      )

      var configDict: [String: Any] = [
        "architectures": ["Qwen2ForCausalLM"],
        "model_type": "qwen2",
        "hidden_size": hiddenSize,
        "num_hidden_layers": numHiddenLayers,
        "intermediate_size": intermediateSize,
        "num_attention_heads": attentionHeads,
        "num_key_value_heads": numKeyValueHeads,
        "rms_norm_eps": 1e-6,
        "rope_theta": 1_000_000.0,
        "tie_word_embeddings": true,
        "vocab_size": vocabSize,
        "eos_token_id": 122,
        "bos_token_id": 122,
      ]
      if quantized {
        configDict["quantization"] = ["bits": bits, "group_size": groupSize]
        configDict["quantization_config"] = ["bits": bits, "group_size": groupSize]
      }
      let configData = try JSONSerialization.data(withJSONObject: configDict, options: [.sortedKeys])
      try configData.write(to: dir.appendingPathComponent("config.json"))

      // Build and save Qwen2 trunk (`model.safetensors`).
      let trunk = NativeWisp21Qwen2TargetModel(config, tapLayers: tapLayers)
      if quantized {
        MLXNN.quantize(model: trunk) { _, module in
          (module is Linear || module is Embedding) ? (groupSize: groupSize, bits: bits, mode: .affine) : nil
        }
      }
      if let targetDType = NativeWisp21Precision.mlxDType(for: runtimeScaleDType) {
        _ = try NativeWisp21Precision.castFloatingParameters(in: trunk, to: targetDType)
      }
      let trunkFlat = Dictionary(uniqueKeysWithValues: trunk.parameters().flattened())
      eval(Array(trunkFlat.values))
      let trunkURL = dir.appendingPathComponent("model.safetensors")
      try MLX.save(arrays: trunkFlat, metadata: ["format": "mlx"], url: trunkURL)

      // Build and save `d2t.npy` + `t2d.npy`.
      let t2dTokens = makeT2D(from: d2tTokens, vocabSize: vocabSize)
      let d2tData = encodeNPY(values: d2tTokens)
      let t2dData = encodeNPY(values: t2dTokens)
      let d2tURL = dir.appendingPathComponent("d2t.npy")
      let t2dURL = dir.appendingPathComponent("t2d.npy")
      try d2tData.write(to: d2tURL)
      try t2dData.write(to: t2dURL)

      // Build synthetic draft contract shell to initialize `NativeWisp21Eagle3DraftModel`.
      let shellContract = NativeWisp21Eagle3Contract(
        schemaVersion: NativeWisp21Eagle3Contract.supportedSchemaVersion,
        modelType: "qwen2",
        sidecarFile: NativeWisp21Eagle3Contract.defaultSidecarFile,
        d2tFile: NativeWisp21Eagle3Contract.defaultD2TFile,
        t2dFile: NativeWisp21Eagle3Contract.defaultT2DFile,
        trunkFile: NativeWisp21Eagle3Contract.defaultTrunkFile,
        hiddenSize: hiddenSize,
        numHiddenLayers: numHiddenLayers,
        intermediateSize: intermediateSize,
        numAttentionHeads: attentionHeads,
        numKeyValueHeads: numKeyValueHeads,
        mtpNumKVHeads: mtpNumKVHeads,
        headDim: hiddenSize / attentionHeads,
        vocabSize: vocabSize,
        draftVocabSize: draftVocabSize,
        tapLayers: tapLayers,
        enable3TapFusion: true,
        fusionMode: "eagle3_prenorm",
        recurrentNormMode: recurrentNormMode,
        quantizedMTP8Bit: quantized,
        bits: bits,
        groupSize: groupSize,
        runtimeScaleDType: runtimeScaleDType,
        recommendedDraftDepth: 3,
        hvdGating: false,
        pldMaxDraft: 3,
        trunkSHA256: nil,
        mtpSHA256: nil,
        d2tSHA256: nil,
        t2dSHA256: nil,
        d2tTokens: d2tTokens,
        t2dTokens: t2dTokens
      )
      let drafter = NativeWisp21Eagle3DraftModel(config, contract: shellContract)
      if quantized {
        // Keep `fc_fuse` strictly unquantized dense FP32, matching live Wisp-2.1 bundles.
        MLXNN.quantize(model: drafter) { path, module in
          guard path != "fc_fuse", module is Linear else { return nil }
          return (groupSize: groupSize, bits: bits, mode: .affine)
        }
      }
      _ = try NativeWisp21Precision.castFloatingParameters(in: drafter, to: .float32)
      let mtpFlat = Dictionary(uniqueKeysWithValues: drafter.parameters().flattened())
      eval(Array(mtpFlat.values))
      let sidecarURL = dir.appendingPathComponent("mtp_eagle3.safetensors")
      try MLX.save(arrays: mtpFlat, metadata: ["format": "mlx"], url: sidecarURL)

      let trunkSHA = try NativeWisp21Eagle3Contract.streamingSHA256Hex(at: trunkURL)
      let mtpSHA = try NativeWisp21Eagle3Contract.streamingSHA256Hex(at: sidecarURL)
      let d2tSHA = sha256Hex(d2tData)
      let t2dSHA = sha256Hex(t2dData)

      let mtpConfig: [String: Any] = [
        "schema_version": "wisp_qwen2_eagle3_v2",
        "model_type": "qwen2",
        "hidden_size": hiddenSize,
        "num_hidden_layers": numHiddenLayers,
        "intermediate_size": intermediateSize,
        "num_attention_heads": attentionHeads,
        "num_key_value_heads": numKeyValueHeads,
        "mtp_num_kv_heads": mtpNumKVHeads,
        "vocab_size": vocabSize,
        "draft_vocab_size": draftVocabSize,
        "tap_layers": tapLayers,
        "enable_3tap_fusion": true,
        "fusion_mode": "eagle3_prenorm",
        "recurrent_norm_mode": recurrentNormMode,
        "quantized_mtp_8bit": quantized,
        "bits": bits,
        "group_size": groupSize,
        "runtime_scale_dtype": runtimeScaleDType,
        "trunk_safetensors_sha256": trunkSHA,
        "mtp_safetensors_sha256": mtpSHA,
        "d2t_sha256": d2tSHA,
        "t2d_sha256": t2dSHA,
      ]
      try JSONSerialization.data(withJSONObject: mtpConfig, options: [.sortedKeys])
        .write(to: dir.appendingPathComponent("mtp_config.json"))

      let validated = try #require(
        try NativeWisp21Eagle3Contract.inspect(directory: dir, verifyTrunkSHA256: true)
      )
      return BuiltBundle(directory: dir, contract: validated, config: config)
    }
  }

  static func loadTargetOnCPU(bundle: BuiltBundle) throws -> NativeWisp21Qwen2TargetModel {
    try Device.withDefaultDevice(.cpu) {
      let model = NativeWisp21Qwen2TargetModel(bundle.config, tapLayers: bundle.contract.tapLayers)
      let weights = try MLX.loadArrays(url: bundle.directory.appendingPathComponent("model.safetensors"))
      NativeWisp21Precision.quantizeModulesMatchingWeights(
        model,
        weights: weights,
        groupSize: bundle.contract.groupSize,
        bits: bundle.contract.bits
      )
      try model.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
      if let dt = NativeWisp21Precision.mlxDType(for: bundle.contract.runtimeScaleDType) {
        _ = try NativeWisp21Precision.castFloatingParameters(in: model, to: dt)
      }
      eval(model)
      return model
    }
  }

  static func greedyAR(
    target: NativeWisp21Qwen2TargetModel,
    promptTokens: [Int],
    maxNewTokens: Int
  ) -> [Int] {
    Device.withDefaultDevice(.cpu) {
      let cache = target.newCache(parameters: nil)
      var out = target(MLXArray(promptTokens.map(Int32.init)).expandedDimensions(axis: 0), cache: cache)
      var generated: [Int] = []
      generated.reserveCapacity(maxNewTokens)
      var nextTok = argMax(out[0..., -1, 0...], axis: -1).item(Int.self)
      generated.append(nextTok)
      for _ in 1 ..< maxNewTokens {
        out = target(MLXArray([Int32(nextTok)]).expandedDimensions(axis: 0), cache: cache)
        nextTok = argMax(out[0..., -1, 0...], axis: -1).item(Int.self)
        generated.append(nextTok)
      }
      return generated
    }
  }
}

// MARK: - Pure-CPU Wisp-2.1 Tests

@Suite("Native Wisp-2.1 EAGLE-3 v2 (Pure CPU)")
struct NativeWisp21Eagle3Tests {

  @Test func validatesSynthetic15BProAnd05BFastContractsAndAutoDepth() throws {
    let proBundle = try Wisp21SyntheticFixture.createBundle(
      numHiddenLayers: 6, numKeyValueHeads: 1, mtpNumKVHeads: 1, tapLayers: [1, 3, 5]
    )
    defer { try? FileManager.default.removeItem(at: proBundle.directory) }

    #expect(proBundle.contract.schemaVersion == "wisp_qwen2_eagle3_v2")
    #expect(proBundle.contract.tapLayers == [1, 3, 5])
    #expect(proBundle.contract.recommendedDraftDepth == 3)
    #expect(proBundle.contract.d2tTokens.count == 64)
    #expect(proBundle.contract.t2dTokens.count == 128)
    #expect(NativeWisp21Eagle3Contract.isWisp21Directory(proBundle.directory))
    #expect(try NativeWisp2MTPContract.recommendedAutoDepth(directory: proBundle.directory, environment: [:]) == 3)
    #expect(
      try NativeWisp2MTPContract.recommendedAutoDepth(
        directory: proBundle.directory,
        environment: [NativeWisp2MTPContract.autoDisableEnvironmentKey: "0"]
      ) == nil
    )

    // 0.5B-Fast-style geometry (`mtp_num_kv_heads == 2` dividing `num_attention_heads == 4`).
    let fastBundle = try Wisp21SyntheticFixture.createBundle(
      numHiddenLayers: 4, numKeyValueHeads: 2, mtpNumKVHeads: 2, tapLayers: [0, 2, 3], seed: 21_050
    )
    defer { try? FileManager.default.removeItem(at: fastBundle.directory) }

    #expect(fastBundle.contract.numHiddenLayers == 4)
    #expect(fastBundle.contract.mtpNumKVHeads == 2)
    #expect(fastBundle.contract.tapLayers == [0, 2, 3])
  }

  @Test func rejectsCorruptAndInvalidContractsFailClosed() throws {
    let base = try Wisp21SyntheticFixture.createBundle()
    defer { try? FileManager.default.removeItem(at: base.directory) }

    func cloneDir() throws -> URL {
      let copy = FileManager.default.temporaryDirectory
        .appendingPathComponent("orvlet-wisp21-neg-" + UUID().uuidString, isDirectory: true)
      try FileManager.default.copyItem(at: base.directory, to: copy)
      return copy
    }

    func mutateMTPConfig(in dir: URL, _ mutate: (inout [String: Any]) -> Void) throws {
      let url = dir.appendingPathComponent("mtp_config.json")
      var root = try #require(
        try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
      )
      mutate(&root)
      try JSONSerialization.data(withJSONObject: root, options: [.sortedKeys]).write(to: url)
    }

    // 1. Unsupported schema_version (Wisp-2.1 and Nonian) + valid Nonian v1 schema
    do {
      let d = try cloneDir(); defer { try? FileManager.default.removeItem(at: d) }
      try mutateMTPConfig(in: d) { $0["schema_version"] = "wisp_qwen2_eagle3_v99" }
      #expect(throws: CoreFailure.self) {
        _ = try NativeWisp21Eagle3Contract.inspect(directory: d)
      }
      try mutateMTPConfig(in: d) { $0["schema_version"] = "nonian_qwen2_eagle3_v99" }
      #expect(throws: CoreFailure.self) {
        _ = try NativeWisp21Eagle3Contract.inspect(directory: d)
      }
      try mutateMTPConfig(in: d) { $0["schema_version"] = "nonian_qwen2_eagle3_v1" }
      let nonianContract = try NativeWisp21Eagle3Contract.inspect(directory: d)
      #expect(nonianContract?.schemaVersion == "nonian_qwen2_eagle3_v1")
      #expect(NativeWisp21Eagle3Contract.isWisp21Directory(d) == true)
    }

    // 2. Invalid mtp_num_kv_heads divisor
    do {
      let d = try cloneDir(); defer { try? FileManager.default.removeItem(at: d) }
      try mutateMTPConfig(in: d) { $0["mtp_num_kv_heads"] = 3 }
      #expect(throws: CoreFailure.self) {
        _ = try NativeWisp21Eagle3Contract.inspect(directory: d)
      }
    }

    // 3. Non-ascending tap_layers
    do {
      let d = try cloneDir(); defer { try? FileManager.default.removeItem(at: d) }
      try mutateMTPConfig(in: d) { $0["tap_layers"] = [3, 3, 5] }
      #expect(throws: CoreFailure.self) {
        _ = try NativeWisp21Eagle3Contract.inspect(directory: d)
      }
    }

    // 4. Path traversal in sidecar_file
    do {
      let d = try cloneDir(); defer { try? FileManager.default.removeItem(at: d) }
      try mutateMTPConfig(in: d) { $0["sidecar_file"] = "../escape.safetensors" }
      #expect(throws: CoreFailure.self) {
        _ = try NativeWisp21Eagle3Contract.inspect(directory: d)
      }
    }

    // 5. SHA-256 mismatch on d2t.npy
    do {
      let d = try cloneDir(); defer { try? FileManager.default.removeItem(at: d) }
      try mutateMTPConfig(in: d) { $0["d2t_sha256"] = String(repeating: "0", count: 64) }
      #expect(throws: CoreFailure.self) {
        _ = try NativeWisp21Eagle3Contract.inspect(directory: d)
      }
    }

    // 6. Non-bijective t2d.npy (break inversion + update its SHA so bijection itself fails)
    do {
      let d = try cloneDir(); defer { try? FileManager.default.removeItem(at: d) }
      var badT2D = Wisp21SyntheticFixture.makeT2D(from: Wisp21SyntheticFixture.d2tTokens, vocabSize: 128)
      badT2D[0] = -1
      let badData = Wisp21SyntheticFixture.encodeNPY(values: badT2D)
      try badData.write(to: d.appendingPathComponent("t2d.npy"))
      try mutateMTPConfig(in: d) { $0["t2d_sha256"] = Wisp21SyntheticFixture.sha256Hex(badData) }
      #expect(throws: CoreFailure.self) {
        _ = try NativeWisp21Eagle3Contract.inspect(directory: d)
      }
    }

    // 7. Unexpected extra tensor inside mtp_eagle3.safetensors
    do {
      let d = try cloneDir(); defer { try? FileManager.default.removeItem(at: d) }
      try Device.withDefaultDevice(.cpu) {
        let url = d.appendingPathComponent("mtp_eagle3.safetensors")
        var arrays = try MLX.loadArrays(url: url)
        arrays["rogue.weight"] = MLXArray.zeros([4], dtype: .float32)
        eval(Array(arrays.values))
        try MLX.save(arrays: arrays, metadata: ["format": "mlx"], url: url)
        let newSHA = try NativeWisp21Eagle3Contract.streamingSHA256Hex(at: url)
        try mutateMTPConfig(in: d) { $0["mtp_safetensors_sha256"] = newSHA }
      }
      #expect(throws: CoreFailure.self) {
        _ = try NativeWisp21Eagle3Contract.inspect(directory: d)
      }
    }
  }

  @Test func verifiesLiveLocalWisp21BundleHeadersAndDigestsOnPureCPUIfConfigured() throws {
    guard let rawRoot = ProcessInfo.processInfo.environment["ORVLET_LOCAL_MODELS_DIR"]?
      .trimmingCharacters(in: .whitespacesAndNewlines),
      !rawRoot.isEmpty
    else {
      return
    }
    let rootURL = URL(fileURLWithPath: rawRoot, isDirectory: true)
    let candidateDirs = [
      rootURL,
      rootURL.appendingPathComponent("Wisp-2.1-1.5B-Pro-MLX", isDirectory: true),
    ]
    guard let liveDir = candidateDirs.first(where: {
      FileManager.default.fileExists(atPath: $0.appendingPathComponent("mtp_config.json").path)
    }) else {
      return
    }
    // Pure-CPU file metadata, JSON, safetensors header allowlist, d2t/t2d bijection, 8 pinned
    // Qwen2.5 stops, and streaming SHA-256 verification (ZERO GPU/Metal!).
    let contract = try #require(
      try NativeWisp21Eagle3Contract.inspect(directory: liveDir, verifyTrunkSHA256: true)
    )
    #expect(contract.schemaVersion == "wisp_qwen2_eagle3_v2")
    #expect(contract.modelType == "qwen2")
    #expect(contract.numHiddenLayers == 28)
    #expect(contract.hiddenSize == 1536)
    #expect(contract.intermediateSize == 8960)
    #expect(contract.numAttentionHeads == 12)
    #expect(contract.numKeyValueHeads == 2)
    #expect(contract.mtpNumKVHeads == 2)
    #expect(contract.tapLayers == [2, 13, 27])
    #expect(contract.vocabSize == 151_936)
    #expect(contract.draftVocabSize == 65_536)
    #expect(contract.runtimeScaleDType == "float32")
    #expect(contract.recommendedDraftDepth == 3)
  }

  @Test func threeTapFusionPreNormRecurrenceD2THeadAndSeparateQKVParityOnCPU() throws {
    let bundle = try Wisp21SyntheticFixture.createBundle()
    defer { try? FileManager.default.removeItem(at: bundle.directory) }

    try Device.withDefaultDevice(.cpu) {
      let target = try Wisp21SyntheticFixture.loadTargetOnCPU(bundle: bundle)
      let drafterCtx = try NativeWisp21Eagle3Registration.loadDirect(
        directory: bundle.directory, contract: bundle.contract
      )
      let drafter = try #require(drafterCtx.model as? NativeWisp21Eagle3DraftModel)

      // Verify `fc_fuse` stayed dense FP32 while `fc` is quantized 8-bit with FP32 scales.
      #expect(!(drafter.fcFuse is QuantizedLinear))
      #expect(drafter.fcFuse.weight.dtype == .float32)
      let qFC = try #require(drafter.fc as? QuantizedLinear)
      #expect(qFC.bits == 8)
      #expect(qFC.groupSize == 64)
      #expect(qFC.scales.dtype == .float32)

      // 1. Verify pre-final-norm 3-tap capture shape `[1, L, 3*H]` and `fuse3Tap`.
      let tokens = MLXArray([Int32](1 ... 10)).expandedDimensions(axis: 0)
      var emitState = LMOutput.State()
      emitState[mtpEmitFlagKey] = true
      let out = target(LMInput.Text(tokens: tokens), cache: target.newCache(parameters: nil), state: emitState)
      let taps = try #require(out.state?[mtpLastHiddenStatesKey])
      #expect(taps.shape == [1, 10, Wisp21SyntheticFixture.hiddenSize * 3])
      let fused = drafter.fuse3Tap(taps)
      eval(fused)
      #expect(fused.shape == [1, 10, Wisp21SyntheticFixture.hiddenSize])

      // 2. Verify quantize-then-slice `d2t` draft logits match full target head gathered at `d2t`.
      let probeHidden = MLXRandom.normal([1, 4, Wisp21SyntheticFixture.hiddenSize]).asType(.float32)
      let slicedLogits = drafter.draftLogits(normedHidden: probeHidden, target: target)
      let fullLogits = target.model.embedTokens.asLinear(probeHidden)[0..., 0..., drafter.d2tArray]
      eval(slicedLogits, fullLogits)
      let maxHeadDiff = abs(slicedLogits - fullLogits).max().item(Float.self)
      #expect(maxHeadDiff < 1e-4, "Quantize-then-slice d2t head diverged by \(maxHeadDiff)")

      // 3. Verify pre-norm recurrence: `seedHidden` holds un-normed `out_raw`, while logits use `out_normed`.
      let (rawOut, normedOut) = drafter.stepBlock(
        inputsEmbeds: target.model.embedTokens(tokens),
        hiddenStates: fused,
        cache: drafter.makeState(parameters: nil).cache,
        positionOffset: 1
      )
      eval(rawOut, normedOut)
      let rawVsNormDiff = abs(rawOut - normedOut).max().item(Float.self)
      #expect(rawVsNormDiff > 1e-3, "Expected pre-norm out_raw and post-norm out_normed to differ")

      var state = drafter.makeState(parameters: nil)
      drafter.prepareDrafterState(
        target: target,
        promptTokens: tokens,
        targetHidden: taps,
        firstBonus: MLXArray([Int32(7)]),
        positionDeltas: nil,
        state: &state,
        sampler: ArgMaxSampler()
      )
      let seedToken = try #require(state.seedToken).item(Int32.self)
      #expect(bundle.contract.d2tTokens.contains(seedToken))

      // 4. Verify T > 32 (`L = 40`) separate-QKV prefill parity against chunked `32 + 8` KV forward.
      let longPrompt = (0 ..< 40).map { Int32(($0 * 7 + 3) % Wisp21SyntheticFixture.vocabSize) }
      let fullLogits40 = target(MLXArray(longPrompt).expandedDimensions(axis: 0), cache: target.newCache(parameters: nil))
      let chunkCache = target.newCache(parameters: nil)
      _ = target(MLXArray(Array(longPrompt.prefix(32))).expandedDimensions(axis: 0), cache: chunkCache)
      let tailLogits8 = target(MLXArray(Array(longPrompt.suffix(8))).expandedDimensions(axis: 0), cache: chunkCache)
      eval(fullLogits40, tailLogits8)
      let maxPrefillDiff = abs(fullLogits40[0..., 32..., 0...] - tailLogits8).max().item(Float.self)
      #expect(maxPrefillDiff < 1e-4, "T > 32 separate-QKV vs T <= 32 parity diverged by \(maxPrefillDiff)")
    }
  }

  @Test func greedyTokenIdentityAcrossDepths1To3WithSuffixPLDAndPM8ReplayOnCPU() throws {
    let bundle = try Wisp21SyntheticFixture.createBundle()
    defer { try? FileManager.default.removeItem(at: bundle.directory) }

    try Device.withDefaultDevice(.cpu) {
      let target = try Wisp21SyntheticFixture.loadTargetOnCPU(bundle: bundle)
      let drafterCtx = try NativeWisp21Eagle3Registration.loadDirect(
        directory: bundle.directory, contract: bundle.contract
      )
      let drafter = try #require(drafterCtx.model as? NativeWisp21Eagle3DraftModel)

      // Repetitive prompt so S-1 Suffix PLD triggers alongside EAGLE-3 rounds.
      let prompt = [4, 10, 18, 26, 34, 42, 50, 10, 18, 26, 34, 42, 50, 10, 18, 26]
      let maxNewTokens = 18
      let expectedAR = Wisp21SyntheticFixture.greedyAR(
        target: target, promptTokens: prompt, maxNewTokens: maxNewTokens
      )

      for depth in 1 ... 3 {
        let pld = NativeWisp21SuffixPLDDrafter(promptTokens: prompt, maxDraft: depth, hvdGating: false)
        let source = MTPDraftCandidateSource(
          propose: { limit in pld.propose(limit: limit) },
          record: { p, a, e in pld.record(proposed: p, accepted: a, emitted: e) },
          isActive: { pld.isActive }
        )
        let params = GenerateParameters(maxTokens: maxNewTokens, temperature: 0.0)
        var iterator = try MTPSpeculativeTokenIterator(
          input: LMInput(tokens: MLXArray(prompt.map(Int32.init))),
          mainModel: target,
          drafter: drafter,
          mainCache: target.newCache(parameters: params),
          parameters: params,
          blockSize: depth + 1,
          candidateSource: source
        )
        var emitted: [Int] = []
        while let tok = iterator.next() {
          emitted.append(tok)
        }
        #expect(emitted == expectedAR, "Greedy mismatch at Wisp-2.1 depth \(depth)")
        #expect(iterator.proposedCount > 0, "Expected speculative proposals at depth \(depth)")
        #expect(pld.proposedCount > 0, "Expected S-1 Suffix PLD to propose on repetitive prompt")
      }
    }
  }

  @Test func suffixPLDDrafterHashDictDynamicWidthAndHVDGating() {
    let prompt = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 2, 3, 4, 5, 6, 7]
    let pld = NativeWisp21SuffixPLDDrafter(promptTokens: prompt, minNgram: 3, maxNgram: 8, maxDraft: 3, hvdGating: false)
    // Trailing 6-gram `[2, 3, 4, 5, 6, 7]` matched at index 1 -> extends to 4 tokens when limit >= 4.
    let proposals = pld.propose(limit: 4)
    #expect(proposals == [8, 9, 10, 2])

    // Incremental append indexes newly generated tokens for O(1) lookup.
    pld.record(proposed: 4, accepted: 3, emitted: [8, 9, 10, 11])
    #expect(pld.proposedCount == 4)
    #expect(pld.acceptedCount == 3)

    // HVD gating rejects degenerate constant-token loops while keeping real code patterns.
    let gated = NativeWisp21SuffixPLDDrafter(
      promptTokens: [7, 7, 7, 7, 7, 7, 7, 7], minNgram: 3, maxNgram: 8, maxDraft: 3, hvdGating: true
    )
    #expect(gated.propose(limit: 3).isEmpty)

    let gatedCode = NativeWisp21SuffixPLDDrafter(
      promptTokens: [11, 22, 33, 44, 55, 66, 11, 22, 33], minNgram: 3, maxNgram: 8, maxDraft: 3, hvdGating: true
    )
    #expect(gatedCode.propose(limit: 3) == [44, 55, 66])
  }

  @Test func pureFALCPPrefixCacheMinReuseGuardAndWarmParityOnCPU() throws {
    let bundle = try Wisp21SyntheticFixture.createBundle()
    defer { try? FileManager.default.removeItem(at: bundle.directory) }

    try Device.withDefaultDevice(.cpu) {
      let target = try Wisp21SyntheticFixture.loadTargetOnCPU(bundle: bundle)
      let drafterCtx = try NativeWisp21Eagle3Registration.loadDirect(
        directory: bundle.directory, contract: bundle.contract
      )
      let drafter = try #require(drafterCtx.model as? NativeWisp21Eagle3DraftModel)

      let prefixCache = NativeWisp21PrefixCache(minReuseLCP: 16)
      let key = "wisp21-test-key"

      // Prompt 1: 36 tokens (cold miss -> populate Pure-FA KV + 3-tap tensor).
      let prompt1 = (0 ..< 36).map { ($0 * 3 + 5) % Wisp21SyntheticFixture.vocabSize }
      let params = GenerateParameters(maxTokens: 12, temperature: 0.0)
      let adm1 = prefixCache.begin()
      #expect(prefixCache.take(admission: adm1, key: key, promptTokens: prompt1, requireTaps: true) == nil)

      let cache1 = target.newCache(parameters: params)
      let boundary1 = NativeWisp21PrefixBoundary(
        target, promptTokens: prompt1, reusedPositions: 0, retainedTaps: nil, emitTaps: true
      )
      let draft1 = NativeWisp21DraftPrefill(retained: nil)
      let coldDrafter = NativeSerializedStatefulMTPDrafter(base: drafter, lock: NSLock(), promptState: draft1)
      var iter1 = try MTPSpeculativeTokenIterator(
        input: LMInput(tokens: MLXArray(prompt1.map(Int32.init))),
        mainModel: boundary1,
        drafter: coldDrafter,
        mainCache: cache1,
        parameters: params,
        blockSize: 4
      )
      var out1: [Int] = []
      while let t = iter1.next() { out1.append(t) }
      #expect(out1 == Wisp21SyntheticFixture.greedyAR(target: target, promptTokens: prompt1, maxNewTokens: 12))

      let staged1 = prefixCache.stage(
        admission: adm1, key: key, promptTokens: prompt1, cache: cache1, retainedTaps: boundary1.capturedTaps, draftCache: draft1.captured
      )
      #expect(staged1)
      #expect(prefixCache.commit())
      #expect(prefixCache.stats.retainedTokens == 36)

      // Prompt 2: shares 24 tokens (>= 16 minReuseLCP) -> warm O(1) KV rewind + delta prefill.
      var prompt2 = Array(prompt1.prefix(24))
      prompt2.append(contentsOf: (0 ..< 14).map { ($0 * 5 + 1) % Wisp21SyntheticFixture.vocabSize })
      let expectedAR2 = Wisp21SyntheticFixture.greedyAR(target: target, promptTokens: prompt2, maxNewTokens: 12)

      let adm2 = prefixCache.begin()
      let taken2 = try #require(
        prefixCache.take(admission: adm2, key: key, promptTokens: prompt2, requireTaps: true)
      )
      #expect(taken2.reusedTokens == 24)
      #expect(taken2.retainedTaps?.shape == [1, 24, Wisp21SyntheticFixture.hiddenSize * 3])
      #expect(taken2.cache.allSatisfy { $0.offset == 24 })

      let privateKV = try #require(taken2.draftCache)
      #expect(!privateKV.isEmpty && privateKV.allSatisfy { $0.offset == 23 })
      let draft2 = NativeWisp21DraftPrefill(retained: privateKV)
      let warmDrafter = NativeSerializedStatefulMTPDrafter(base: drafter, lock: NSLock(), promptState: draft2)
      let boundary2 = NativeWisp21PrefixBoundary(
        target,
        promptTokens: prompt2,
        reusedPositions: taken2.reusedTokens,
        retainedTaps: taken2.retainedTaps,
        emitTaps: true
      )
      let wrapped2 = NativeMTPReusedPromptBoundary(
        boundary: boundary2, cache: taken2.cache, reusedTokens: taken2.reusedTokens
      )
      var iter2 = try MTPSpeculativeTokenIterator(
        input: LMInput(tokens: MLXArray(prompt2.map(Int32.init))),
        mainModel: wrapped2,
        drafter: warmDrafter,
        mainCache: taken2.cache,
        parameters: params,
        blockSize: 4
      )
      var warmOut2: [Int] = []
      while let t = iter2.next() { warmOut2.append(t) }
      #expect(warmOut2 == expectedAR2, "Warm Pure-FA LCP prefix reuse must match cold AR token-for-token")

      #expect(draft2.captured?.allSatisfy { $0.offset == prompt2.count - 1 } == true)
      // Re-stage prompt2, then verify prompt3 with only 15 shared tokens (< 16 on 34-token prompt)
      // refuses reuse per the min_reuse_lcp parity guard.
      #expect(prefixCache.stage(
        admission: adm2, key: key, promptTokens: prompt2, cache: taken2.cache, retainedTaps: boundary2.capturedTaps
      ))
      #expect(prefixCache.commit())

      var prompt3 = Array(prompt2.prefix(15))
      prompt3.append(contentsOf: Array(repeating: 99, count: 19))
      let adm3 = prefixCache.begin()
      #expect(prefixCache.take(admission: adm3, key: key, promptTokens: prompt3, requireTaps: true) == nil)

      // Lifecycle cleanup: wipe & memory pressure.
      let wiped = prefixCache.takeForWipe()
      #expect(wiped.cleared == 0)
      let pressure = prefixCache.releaseForMemoryPressure(level: .critical)
      #expect(pressure.cleared == 0)
    }
  }

  @Test func adjacentEditHeaderAndPrivateCacheRetainExactShiftedRows() throws {
    let indexes = WorkspaceFIMIndexes()
    let owner = String(repeating: "a", count: 64)
    func context(_ target: String, _ body: String, prefix: String = "return helper(") throws -> LocalFIMWorkspaceHeader {
      let request = try FIMCompletionsAPI.parse([
        "prefix": prefix, "suffix": ")", "workspace_index": [
          "owner": owner, "target": target, "files": ["lib/helper.py": body],
        ],
      ], indexes: indexes)
      return try #require(request.fimSpec.header)
    }
    let targetPath = "src/module.py"
    let header = try context(targetPath, "def helper(x): return 42")
    let adjacent = try context(targetPath, "def helper(x): return 42", prefix: "return helper(x")
    #expect(header.identity == adjacent.identity)
    let updated = try context(targetPath, "def helper(x): return 41")
    let moved = try context("another/module.py", "def helper(x): return 42")
    #expect(header.identity != updated.identity && header.identity != moved.identity)
    #expect(header.target == targetPath && header.repo == "workspace")
    #expect(header.siblings.map(\.path) == ["lib/helper.py"])
    let dialect = NativeFIMTokenizerDialect.qwen25Coder
    let ids = try NativeWisp21FIMHelpers.assemblePromptTokenIDs(prefix: "return helper(", header: header,
      suffix: ")", format: .spm, dialect: dialect, maxPromptTokens: 512) { Array($0.utf8).map(Int.init) }
    let marker = try #require(ids.firstIndex(of: dialect.fimPrefixID))
    #expect(ids.first == dialect.repoNameID && ids[marker + 1] == dialect.fimSuffixID)
    #expect(ids.prefix(marker).filter { $0 == dialect.fileSepID }.count == 2)
    #expect(!ids.suffix(from: marker).contains(dialect.fileSepID))
    #expect(throws: LocalAPIInputError.self) {
      _ = try FIMCompletionsAPI.parse(["prefix": "x", "workspace_index": [
        "owner": owner, "target": "../escape", "files": [:] as [String: String],
      ]], indexes: indexes)
    }
    try Device.withDefaultDevice(.cpu) {
      let cache = NativeWisp21PrefixCache()
      let admission = cache.begin()
      let prompt = Array(1 ... 40)
      let kv = KVCacheSimple()
      let main = KVCacheSimple()
      let rows = MLXArray(prompt.map(Float.init)).reshaped([1, 1, 40, 1])
      _ = kv.update(keys: rows, values: rows)
      _ = main.update(keys: rows, values: rows)
      let privatePrompt = NativeWisp21DraftPrefill(retained: nil)
      privatePrompt.capture([kv], promptCount: prompt.count)
      #expect(kv.offset == 40 && privatePrompt.captured?.first?.offset == 39)
      #expect(cache.stage(admission: admission, key: header.identity, promptTokens: prompt,
        cache: [main], retainedTaps: nil, draftCache: privatePrompt.captured))
      #expect(cache.commit())
      let next = Array(prompt.prefix(25)) + Array(repeating: 99, count: 6)
      let taken = try #require(cache.take(admission: cache.begin(), key: adjacent.identity, promptTokens: next, requireTaps: false))
      #expect(taken.reusedTokens == 25)
      let draftKV = try #require(taken.draftCache?.first)
      #expect(draftKV.offset == 24)
      #expect(draftKV.state[0].reshaped([-1]).asArray(Float.self) == Array(1 ... 24).map(Float.init))
    }
  }

  @Test func fimAssemblyServingStopsEndpointParsingAndSingleFlightCancellation() throws {
    // 1. Exact SPM & PSM Qwen2.5 token-ID layouts + sentinel neutralization.
    let fakeEncode: (String) -> [Int] = { text in
      Array(text.utf8).map { Int($0) + 100 }
    }
    let spmIDs = try NativeWisp21FIMHelpers.assemblePromptTokenIDs(
      prefix: "def add(a, b):\n    ",
      suffix: "\n    return c",
      format: .spm,
      dialect: .qwen25Coder,
      encodeNoSpecial: fakeEncode
    )
    #expect(spmIDs.prefix(2) == [151_659, 151_661])
    #expect(spmIDs.contains(151_660))
    let midIdx = try #require(spmIDs.firstIndex(of: 151_660))
    let expectedSuffix = fakeEncode("\n    return c")
    let expectedPrefix = fakeEncode("def add(a, b):\n    ")
    #expect(Array(spmIDs[2 ..< midIdx]) == expectedSuffix)
    #expect(Array(spmIDs[(midIdx + 1)...]) == expectedPrefix)

    let psmIDs = try NativeWisp21FIMHelpers.assemblePromptTokenIDs(
      prefix: "x = ",
      suffix: " + 1",
      format: .psm,
      dialect: .qwen25Coder,
      encodeNoSpecial: fakeEncode
    )
    #expect(psmIDs.first == 151_659)
    #expect(psmIDs.last == 151_660)
    #expect(psmIDs.contains(151_661))

    // Neutralizes control sentinels before encoding.
    var observedEncoded: [String] = []
    _ = try NativeWisp21FIMHelpers.assemblePromptTokenIDs(
      prefix: "a = '<|fim_middle|>'",
      suffix: "<|im_end|>",
      format: .spm,
      dialect: .qwen25Coder
    ) { cleaned in
      observedEncoded.append(cleaned)
      return [10, 20]
    }
    #expect(observedEncoded.allSatisfy { !$0.contains("<|fim_middle|>") && !$0.contains("<|im_end|>") })

    // Fail-closed rejection if tokenizer emits a reserved special token ID >= 151643.
    #expect(throws: CoreFailure.self) {
      _ = try NativeWisp21FIMHelpers.assemblePromptTokenIDs(
        prefix: "bad",
        suffix: "",
        format: .spm,
        dialect: .qwen25Coder
      ) { _ in [151_660] }
    }

    // 2. Serving stops (`line`, `block`, `trim_suffix_overlap`).
    let lineStopped = NativeWisp21FIMHelpers.applyServingStops(
      "return a + b\nprint(x)",
      rawFinishReason: "length",
      stopMode: .line,
      stopStrings: [],
      suffix: "",
      trimSuffixOverlap: false
    )
    #expect(lineStopped.text == "return a + b")
    #expect(lineStopped.finishReason == "stop")

    let blockStopped = NativeWisp21FIMHelpers.applyServingStops(
      "x = 1\ny = 2\n\nz = 3",
      rawFinishReason: "length",
      stopMode: .block,
      stopStrings: [],
      suffix: "",
      trimSuffixOverlap: false
    )
    #expect(blockStopped.text == "x = 1\ny = 2")
    #expect(blockStopped.finishReason == "stop")

    let trimmed = NativeWisp21FIMHelpers.applyServingStops(
      "return x + 1\n    return -1",
      rawFinishReason: "length",
      stopMode: .token,
      stopStrings: [],
      suffix: "\n    return -1\n",
      trimSuffixOverlap: true
    )
    #expect(trimmed.text == "return x + 1")
    #expect(trimmed.finishReason == "stop")

    // Overlap shorter than 8 chars is preserved untouched.
    let shortOverlap = NativeWisp21FIMHelpers.trimExactSuffixBoundary("abcde", suffix: "cde")
    #expect(!shortOverlap.trimmed)
    #expect(shortOverlap.text == "abcde")

    // 3. `/v1/fim/completions` request validation & refusal of unknown fields.
    let parsed = try FIMCompletionsAPI.parse([
      "prefix": "func foo() {",
      "suffix": "\n}",
      "fim_format": "spm",
      "stop_mode": "line",
      "trim_suffix_overlap": true,
      "max_tokens": 32,
      "stream": false,
    ])
    #expect(parsed.fimSpec.format == .spm)
    #expect(parsed.fimSpec.stopMode == .line)
    #expect(parsed.fimSpec.trimSuffixOverlap == true)
    #expect(parsed.apiRequest.inference.fimPrompt == parsed.fimSpec)
    #expect(parsed.apiRequest.inference.needsDirectGeneration)

    #expect(throws: LocalAPIInputError.self) {
      _ = try FIMCompletionsAPI.parse(["prefix": "x", "unknown_field": 1])
    }
    #expect(throws: LocalAPIInputError.self) {
      _ = try FIMCompletionsAPI.parse(["prefix": "x", "fim_format": "bogus"])
    }
    #expect(throws: LocalAPIInputError.self) {
      _ = try FIMCompletionsAPI.parse(["prefix": "", "suffix": ""])
    }

    // 4. Single-flight cancellation supersedes previous in-flight keystroke request.
    let controller = NativeWisp21SingleFlightController()
    let firstCancelled = LockedBox(false)
    let t1 = controller.acquire { firstCancelled.value = true }
    #expect(controller.isCurrent(t1))
    let t2 = controller.acquire {}
    #expect(firstCancelled.value)
    #expect(!controller.isCurrent(t1))
    #expect(controller.isCurrent(t2))
    controller.release(t2)
    #expect(!controller.isCurrent(t2))
  }

  @Test func nestedExtraMetaSpecPolicyIsParsedOnPureCPU() throws {
    let bundle = try Wisp21SyntheticFixture.createBundle()
    defer { try? FileManager.default.removeItem(at: bundle.directory) }
    let mtpURL = bundle.directory.appendingPathComponent("mtp_config.json")
    var root = try #require(
      try JSONSerialization.jsonObject(with: Data(contentsOf: mtpURL)) as? [String: Any]
    )
    root.removeValue(forKey: "recommended_draft_depth")
    root["extra_meta"] = [
      "spec_policy": [
        "draft_depth": 2,
        "hvd_gating": true,
        "pld_max_draft": 4,
      ],
    ]
    try JSONSerialization.data(withJSONObject: root, options: [.sortedKeys]).write(to: mtpURL)

    let parsed = try #require(
      try NativeWisp21Eagle3Contract.inspect(directory: bundle.directory, verifyTrunkSHA256: true)
    )
    #expect(parsed.recommendedDraftDepth == 2)
    #expect(parsed.hvdGating == true)
    #expect(parsed.pldMaxDraft == 4)
  }
}
