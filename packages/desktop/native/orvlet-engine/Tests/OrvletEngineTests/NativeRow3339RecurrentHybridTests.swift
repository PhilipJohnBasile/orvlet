// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing

@testable import OrvletEngine

/// Pure-CPU verification suite for Row 3339 native MLX Swift recurrent & hybrid decoders
/// (`mamba`, `falcon_mamba`, `olmo_hybrid`, `recurrent_gemma`, `rwkv7`), grounded in
/// `state-spaces/mamba-130m-hf` and `mlx_lm 0.32.2` reference outputs
/// (`specs/orvlet-engine-row3339-recurrent-hybrid-decoders.md`).
@Suite(.serialized)
struct NativeRow3339RecurrentHybridTests {

  // MARK: - Bit-identical deterministic weight generator (matches Python mlx_lm reference script)

  private static func fnv1a64(_ string: String) -> UInt64 {
    var hash: UInt64 = 0xcbf29ce484222325
    for byte in string.utf8 {
      hash ^= UInt64(byte)
      hash = hash &* 0x100000001b3
    }
    return hash
  }

  private static func splitmix64(_ x: UInt64) -> UInt64 {
    var z = x &+ 0x9e3779b97f4a7c15
    z = (z ^ (z >> 30)) &* 0xbf58476d1ce4e5b9
    z = (z ^ (z >> 27)) &* 0x94d049bb133111eb
    return z ^ (z >> 31)
  }

  private static func detArray(
    _ name: String, shape: [Int], scale: Float = 0.15, biasOne: Bool = false
  ) -> MLXArray {
    let count = shape.reduce(1, *)
    let seed = fnv1a64(name)
    var vals: [Float] = []
    vals.reserveCapacity(count)
    let denom = Double(1 << 24)
    for i in 0..<count {
      let u = splitmix64(seed &+ UInt64(i))
      let f = Float((Double(u >> 40) / denom) * 2.0 - 1.0)
      vals.append(biasOne ? (1.0 + f * scale) : (f * scale))
    }
    return MLXArray(vals).reshaped(shape)
  }

  private static func populateDeterministic(
    _ model: Module, normOneSubstrings: [String] = []
  ) throws -> [String: MLXArray] {
    let flat = Dictionary(uniqueKeysWithValues: model.parameters().flattened())
    var weights: [String: MLXArray] = [:]
    weights.reserveCapacity(flat.count)
    for key in flat.keys.sorted() {
      let arr = flat[key]!
      if key.hasSuffix(".A_log") {
        weights[key] = detArray(key, shape: arr.shape, scale: 0.3, biasOne: false) - Float(0.5)
      } else if normOneSubstrings.contains(where: { key.contains($0) }) {
        weights[key] = detArray(key, shape: arr.shape, scale: 0.1, biasOne: true)
      } else {
        weights[key] = detArray(key, shape: arr.shape, scale: 0.15, biasOne: false)
      }
    }
    try model.update(parameters: ModuleParameters.unflattened(weights), verify: .all)
    MLX.eval(model.parameters())
    return weights
  }

  private static func captureAndRestoreRollback(
    cache: [KVCache], at position: Int, step: () -> (MLXArray, MLXArray)
  ) throws {
    let leafMap = CachePath.map(cache)
    var snapshots: [CachePath: ExactLeafSnapshot] = [:]
    for (path, leaf) in leafMap {
      let tx = try #require(
        leaf as? TransactionalPromptLeaf,
        "Cache leaf at \(path) must conform to TransactionalPromptLeaf")
      #expect(leaf.offset == position, "Leaf at \(path) offset \(leaf.offset) != \(position)")
      if tx.promptCheckpointKind == .snapshot {
        let snap = try #require(
          tx.capturePromptSnapshot(at: position),
          "Snapshot capture failed at \(path)")
        snapshots[path] = snap
      }
    }
    let (decode1, decode2) = step()
    MLX.eval(decode1, decode2)

    var prepared: [PreparedLeafRestore] = []
    for (path, leaf) in leafMap.sorted(by: { $0.key < $1.key }) {
      let tx = try #require(leaf as? TransactionalPromptLeaf)
      let snap = tx.promptCheckpointKind == .snapshot ? snapshots[path] : nil
      let restore = try #require(
        tx.prepareRestore(snap, at: position),
        "prepareRestore failed at \(path)")
      prepared.append(restore)
    }
    for restore in prepared {
      #expect(restore.apply(), "Restore apply failed for target position \(position)")
    }
    for (path, leaf) in leafMap {
      #expect(leaf.offset == position, "Leaf \(path) offset after rollback \(leaf.offset) != \(position)")
    }

    let (replay1, replay2) = step()
    MLX.eval(replay1, replay2)
    let rbDiff1 = abs(replay1 - decode1).max().item(Float.self)
    let rbDiff2 = abs(replay2 - decode2).max().item(Float.self)
    #expect(rbDiff1 == 0, "Rollback step1 must be bit-exact, got \(rbDiff1)")
    #expect(rbDiff2 == 0, "Rollback step2 must be bit-exact, got \(rbDiff2)")
  }

  private static func maxAbsDiff(_ actual: [Float], _ expected: [Float]) -> Float {
    precondition(actual.count == expected.count)
    return zip(actual, expected).reduce(Float(0)) { max($0, abs($1.0 - $1.1)) }
  }

  // MARK: - 1. Real On-Disk Checkpoint CPU Parity (`state-spaces--mamba-130m-hf`)

  @Test func verifiesRealMamba130MCheckpointCPUParityAndRollback() async throws {
    guard let modelsDir = ProcessInfo.processInfo.environment["ORVLET_LOCAL_MODELS_DIR"],
      !modelsDir.isEmpty
    else {
      print("SKIP: ORVLET_LOCAL_MODELS_DIR not set")
      return
    }
    let modelDir = URL(fileURLWithPath: modelsDir, isDirectory: true)
      .appendingPathComponent("state-spaces--mamba-130m-hf", isDirectory: true)
    let configURL = modelDir.appendingPathComponent("config.json")
    let weightsURL = modelDir.appendingPathComponent("model.safetensors")
    guard FileManager.default.fileExists(atPath: configURL.path),
      FileManager.default.fileExists(atPath: weightsURL.path)
    else {
      print("SKIP: real checkpoint not mounted at \(modelDir.path)")
      return
    }

    await NativePopularModelFamiliesRegistration.registerAll()
    let configData = try Data(contentsOf: configURL)
    let loaded = try await LLMTypeRegistry.shared.createModel(
      configuration: configData, modelType: "mamba")
    let model = try #require(loaded as? NativeMambaModel)

    try Device.withDefaultDevice(.cpu) {
      let rawWeights = try MLX.loadArrays(url: weightsURL, stream: .cpu)
      #expect(rawWeights["backbone.layers.0.mixer.conv1d.weight"]?.shape == [1536, 1, 4])
      let sanitized = model.sanitize(weights: rawWeights)
      #expect(sanitized["backbone.layers.0.mixer.conv1d.weight"]?.shape == [1536, 4, 1])
      try model.update(parameters: ModuleParameters.unflattened(sanitized), verify: .all)
      MLX.eval(model.parameters())

      let promptIDs: [Int32] = [510, 3234, 273, 6181, 310]
      let step1ID: Int32 = 247
      let step2ID: Int32 = 1270

      let prompt = MLXArray(promptIDs).reshaped(1, promptIDs.count)
      let tok1 = MLXArray([step1ID]).reshaped(1, 1)
      let tok2 = MLXArray([step2ID]).reshaped(1, 1)
      let full = MLXArray(promptIDs + [step1ID, step2ID]).reshaped(1, promptIDs.count + 2)

      let cache = model.newCache(parameters: nil)
      #expect(cache.count == 24)
      #expect(cache.allSatisfy { $0 is MambaCache })

      let prefillLogits = model(prompt, cache: cache)
      MLX.eval(prefillLogits)
      let prefillLast = prefillLogits[0, -1, 0...]
      MLX.eval(prefillLast)

      // Golden Python `mlx_lm 0.32.2` CPU outputs on `state-spaces/mamba-130m-hf`.
      let pyPrefillHead: [Float] = [
        -25.12089, -36.56259, -23.04718, -21.74841, -24.37010, -26.63507, -25.64541, -25.55178,
      ]
      let pyStep1Head: [Float] = [
        61.16759, 46.69439, 60.43629, 63.08115, 58.14283, 58.11423, 60.23727, 61.74813,
      ]
      let pyStep2Head: [Float] = [
        54.45213, 40.99189, 56.13038, 57.03747, 50.61227, 50.45885, 54.76995, 56.27643,
      ]

      let swiftPrefillHead = prefillLast[..<8].asArray(Float.self)
      let prefillPyDiff = Self.maxAbsDiff(swiftPrefillHead, pyPrefillHead)
      let prefillTop5 = argSort(prefillLast * Float(-1))[..<5].asArray(Int32.self)
      #expect(prefillTop5 == [247, 253, 417, 271, 275])
      #expect(prefillPyDiff < 5e-4, "Real mamba-130m prefill diff vs mlx_lm: \(prefillPyDiff)")

      // Verify transactional rollback across all 24 MambaCache layers AND capture decode1/decode2.
      var capturedDecode1: MLXArray?
      var capturedDecode2: MLXArray?
      try Self.captureAndRestoreRollback(cache: cache, at: promptIDs.count) {
        let d1 = model(tok1, cache: cache)
        let d2 = model(tok2, cache: cache)
        if capturedDecode1 == nil {
          capturedDecode1 = d1
          capturedDecode2 = d2
        }
        return (d1, d2)
      }

      let decode1 = try #require(capturedDecode1)
      let decode2 = try #require(capturedDecode2)
      let d1Vec = decode1[0, 0, 0...]
      let d2Vec = decode2[0, 0, 0...]
      MLX.eval(d1Vec, d2Vec)

      let step1PyDiff = Self.maxAbsDiff(d1Vec[..<8].asArray(Float.self), pyStep1Head)
      let step2PyDiff = Self.maxAbsDiff(d2Vec[..<8].asArray(Float.self), pyStep2Head)
      let step1Top5 = argSort(d1Vec * Float(-1))[..<5].asArray(Int32.self)
      let step2Top5 = argSort(d2Vec * Float(-1))[..<5].asArray(Int32.self)
      #expect(step1Top5 == [1270, 1077, 187, 1175, 2586])
      #expect(step2Top5 == [285, 2586, 5674, 2846, 187])
      #expect(step1PyDiff < 5e-4, "Real mamba-130m step1 diff vs mlx_lm: \(step1PyDiff)")
      #expect(step2PyDiff < 5e-4, "Real mamba-130m step2 diff vs mlx_lm: \(step2PyDiff)")

      // Full uncached 7-token forward pass vs cached continuation parity on real 130M weights.
      let fullLogits = model(full, cache: nil)
      MLX.eval(fullLogits)
      let fullDiff1 = abs(fullLogits[0..., 5..<6, 0...] - decode1).max().item(Float.self)
      let fullDiff2 = abs(fullLogits[0..., 6..<7, 0...] - decode2).max().item(Float.self)
      #expect(fullDiff1 < 5e-4, "Real mamba-130m full vs cached step1 diff: \(fullDiff1)")
      #expect(fullDiff2 < 5e-4, "Real mamba-130m full vs cached step2 diff: \(fullDiff2)")

      print(
        "[row3339 mamba-130m-hf CPU parity] py_prefill_max_diff=\(prefillPyDiff) "
          + "py_step1_max_diff=\(step1PyDiff) py_step2_max_diff=\(step2PyDiff) "
          + "full_vs_cached=(\(fullDiff1), \(fullDiff2)) rollback_diff=0.0")
    }
  }

  // MARK: - 2. Falcon-Mamba (`falcon_mamba`) CPU Parity, Sanitization & Rollback

  @Test func verifiesFalconMambaCPUParitySanitizeAndRollback() async throws {
    let json = """
    {
      "model_type": "falcon_mamba",
      "vocab_size": 32,
      "hidden_size": 16,
      "intermediate_size": 32,
      "state_size": 4,
      "num_hidden_layers": 2,
      "conv_kernel": 4,
      "use_bias": false,
      "use_conv_bias": true,
      "time_step_rank": 4,
      "tie_word_embeddings": true,
      "mixer_rms_eps": 1e-6
    }
    """
    await NativePopularModelFamiliesRegistration.registerAll()
    let model = try #require(
      try await LLMTypeRegistry.shared.createModel(
        configuration: Data(json.utf8), modelType: "falcon_mamba") as? NativeMambaModel)
    #expect(model.args.useBcdtRms == true)

    try Device.withDefaultDevice(.cpu) {
      let raw = try Self.populateDeterministic(
        model, normOneSubstrings: [".norm.weight", "norm_f.weight", ".D"])

      // Verify PyTorch conv1d [C, 1, K] transpose & tied lm_head dropping in sanitize().
      var torchWeights = raw
      let convKey = "backbone.layers.0.mixer.conv1d.weight"
      torchWeights[convKey] = raw[convKey]!.swappedAxes(1, 2)
      torchWeights["lm_head.weight"] = MLXArray.zeros([32, 16])
      let sanitized = model.sanitize(weights: torchWeights)
      #expect(sanitized["lm_head.weight"] == nil)
      #expect(sanitized[convKey]?.shape == [32, 4, 1])
      try model.update(parameters: ModuleParameters.unflattened(sanitized), verify: .all)
      MLX.eval(model.parameters())

      let prompt = MLXArray([Int32(1), 5, 9, 3, 12]).reshaped(1, 5)
      let tok1 = MLXArray([Int32(7)]).reshaped(1, 1)
      let tok2 = MLXArray([Int32(15)]).reshaped(1, 1)
      let full = MLXArray([Int32(1), 5, 9, 3, 12, 7, 15]).reshaped(1, 7)

      let cache = model.newCache(parameters: nil)
      let prefill = model(prompt, cache: cache)
      MLX.eval(prefill)

      var d1Opt: MLXArray?
      var d2Opt: MLXArray?
      try Self.captureAndRestoreRollback(cache: cache, at: 5) {
        let d1 = model(tok1, cache: cache)
        let d2 = model(tok2, cache: cache)
        if d1Opt == nil { d1Opt = d1; d2Opt = d2 }
        return (d1, d2)
      }
      let d1 = try #require(d1Opt)
      let d2 = try #require(d2Opt)

      let pyPrefill: [Float] = [
        0.0477605, 0.0112094, -0.0593979, -0.1566037, 0.3273017, -0.2499352, -0.151318, 0.0565429,
      ]
      let pyStep1: [Float] = [
        -0.0486271, 0.498349, -0.165976, -0.1161097, 0.1448286, 0.0399659, -0.2232781, 1.4288298,
      ]
      let pyStep2: [Float] = [
        -0.2395862, 0.1243734, -0.4430878, 0.25817, -0.0349497, 0.0247058, 0.0468755, 0.7080074,
      ]

      #expect(Self.maxAbsDiff(prefill[0, -1, ..<8].asArray(Float.self), pyPrefill) < 1e-4)
      #expect(Self.maxAbsDiff(d1[0, 0, ..<8].asArray(Float.self), pyStep1) < 1e-4)
      #expect(Self.maxAbsDiff(d2[0, 0, ..<8].asArray(Float.self), pyStep2) < 1e-4)

      let fullLogits = model(full, cache: nil)
      MLX.eval(fullLogits)
      #expect(abs(fullLogits[0..., 5..<6, 0...] - d1).max().item(Float.self) < 1e-5)
      #expect(abs(fullLogits[0..., 6..<7, 0...] - d2).max().item(Float.self) < 1e-5)
    }
  }

  // MARK: - 3. OLMo-Hybrid (`olmo_hybrid`) CPU Parity (`allow_neg_eigval` true & false) & Rollback

  @Test func verifiesOlmoHybridBothNegEigvalModesCPUParitySanitizeAndRollback() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()

    func runCase(
      allowNegEigval: Bool,
      pyPrefill: [Float], pyStep1: [Float], pyStep2: [Float]
    ) async throws -> [Float] {
      let json = """
      {
        "model_type": "olmo_hybrid",
        "vocab_size": 32,
        "hidden_size": 16,
        "intermediate_size": 32,
        "num_hidden_layers": 2,
        "num_attention_heads": 2,
        "num_key_value_heads": 2,
        "head_dim": 8,
        "rms_norm_eps": 1e-6,
        "layer_norm_epsilon": 1e-5,
        "max_position_embeddings": 128,
        "linear_num_key_heads": 2,
        "linear_num_value_heads": 4,
        "linear_key_head_dim": 4,
        "linear_value_head_dim": 4,
        "linear_conv_kernel_dim": 4,
        "linear_allow_neg_eigval": \(allowNegEigval ? "true" : "false"),
        "tie_word_embeddings": false,
        "attention_bias": false,
        "rope_parameters": { "rope_theta": 10000.0 },
        "layer_types": ["linear_attention", "full_attention"]
      }
      """
      let model = try #require(
        try await LLMTypeRegistry.shared.createModel(
          configuration: Data(json.utf8), modelType: "olmo_hybrid") as? NativeOlmoHybridModel)

      return try Device.withDefaultDevice(.cpu) {
        let raw = try Self.populateDeterministic(
          model,
          normOneSubstrings: [
            "layernorm.weight", "q_norm.weight", "k_norm.weight", "o_norm.weight",
            "model.norm.weight",
          ])

        // Verify PyTorch conv1d [C, 1, K] sanitization on all 3 depthwise convolutions.
        var torchWeights = raw
        for suffix in ["q_conv1d.weight", "k_conv1d.weight", "v_conv1d.weight"] {
          let key = "model.layers.0.linear_attn.\(suffix)"
          torchWeights[key] = raw[key]!.swappedAxes(1, 2)
        }
        let sanitized = model.sanitize(weights: torchWeights)
        #expect(sanitized["model.layers.0.linear_attn.q_conv1d.weight"]?.shape == [8, 4, 1])
        #expect(sanitized["model.layers.0.linear_attn.v_conv1d.weight"]?.shape == [16, 4, 1])
        try model.update(parameters: ModuleParameters.unflattened(sanitized), verify: .all)
        MLX.eval(model.parameters())

        let prompt = MLXArray([Int32(2), 6, 10, 4, 14]).reshaped(1, 5)
        let tok1 = MLXArray([Int32(8)]).reshaped(1, 1)
        let tok2 = MLXArray([Int32(19)]).reshaped(1, 1)
        let full = MLXArray([Int32(2), 6, 10, 4, 14, 8, 19]).reshaped(1, 7)

        let cache = model.newCache(parameters: nil)
        #expect(cache.count == 2)
        #expect(cache[0] is NativeRecurrentArraysCache)
        #expect(cache[1] is KVCacheSimple)
        let topo = KVCacheTopology(try model.cacheStatus(parameters: nil))
        #expect(topo.layers == [.state, .attention])

        let prefill = model(prompt, cache: cache)
        MLX.eval(prefill)

        var d1Opt: MLXArray?
        var d2Opt: MLXArray?
        try Self.captureAndRestoreRollback(cache: cache, at: 5) {
          let d1 = model(tok1, cache: cache)
          let d2 = model(tok2, cache: cache)
          if d1Opt == nil { d1Opt = d1; d2Opt = d2 }
          return (d1, d2)
        }
        let d1 = try #require(d1Opt)
        let d2 = try #require(d2Opt)

        let prefillArr = prefill[0, -1, ..<8].asArray(Float.self)
        let d1Arr = d1[0, 0, ..<8].asArray(Float.self)
        let d2Arr = d2[0, 0, ..<8].asArray(Float.self)
        #expect(Self.maxAbsDiff(prefillArr, pyPrefill) < 1e-4)
        #expect(Self.maxAbsDiff(d1Arr, pyStep1) < 1e-4)
        #expect(Self.maxAbsDiff(d2Arr, pyStep2) < 1e-4)

        let fullLogits = model(full, cache: nil)
        MLX.eval(fullLogits)
        #expect(abs(fullLogits[0..., 5..<6, 0...] - d1).max().item(Float.self) < 1e-5)
        #expect(abs(fullLogits[0..., 6..<7, 0...] - d2).max().item(Float.self) < 1e-5)
        return d1Arr
      }
    }

    let negTrueStep1 = try await runCase(
      allowNegEigval: true,
      pyPrefill: [
        -0.301631, 0.6186379, 0.0843229, 0.4248478, 0.5060446, 0.3710475, -0.3197973, 0.3519592,
      ],
      pyStep1: [
        0.3186045, 0.1625396, -0.1084273, 0.4964419, -0.0912409, -0.4937563, -0.0250551, 0.2903333,
      ],
      pyStep2: [
        0.2706773, 0.1652359, -0.052334, 0.5562506, 0.0800586, -0.1275861, -0.4439407, 0.2247903,
      ])

    let negFalseStep1 = try await runCase(
      allowNegEigval: false,
      pyPrefill: [
        -0.2929346, 0.5815532, 0.0790315, 0.4509651, 0.5115207, 0.4057413, -0.3453938, 0.3287674,
      ],
      pyStep1: [
        0.2924502, 0.265721, -0.0655602, 0.4930005, 0.1240166, -0.3231142, -0.0760261, 0.3406026,
      ],
      pyStep2: [
        0.2539079, 0.1642494, -0.0640035, 0.5609249, 0.1356132, -0.0857676, -0.4499684, 0.1946718,
      ])

    // Confirm `linear_allow_neg_eigval` actively changes GDN dynamics.
    #expect(Self.maxAbsDiff(negTrueStep1, negFalseStep1) > 0.05)
  }

  // MARK: - 4. RecurrentGemma (`recurrent_gemma`) CPU Parity, Sanitization & Rollback

  @Test func verifiesRecurrentGemmaCPUParitySanitizeAndRollback() async throws {
    let json = """
    {
      "model_type": "recurrent_gemma",
      "vocab_size": 32,
      "hidden_size": 16,
      "intermediate_size": 32,
      "num_hidden_layers": 3,
      "num_attention_heads": 2,
      "num_key_value_heads": 1,
      "conv1d_width": 4,
      "rms_norm_eps": 1e-6,
      "rope_theta": 10000.0,
      "attention_window_size": 4,
      "logits_soft_cap": 30.0,
      "attention_bias": false,
      "embeddings_scale_by_sqrt_dim": true,
      "block_types": ["recurrent", "recurrent", "attention"]
    }
    """
    await NativePopularModelFamiliesRegistration.registerAll()
    let model = try #require(
      try await LLMTypeRegistry.shared.createModel(
        configuration: Data(json.utf8), modelType: "recurrent_gemma") as? NativeRecurrentGemmaModel)

    try Device.withDefaultDevice(.cpu) {
      let raw = try Self.populateDeterministic(model, normOneSubstrings: [])

      var torchWeights = raw
      let convKey = "model.layers.0.temporal_block.conv_1d.weight"
      torchWeights[convKey] = raw[convKey]!.swappedAxes(1, 2)
      let sanitized = model.sanitize(weights: torchWeights)
      #expect(sanitized[convKey]?.shape == [16, 4, 1])
      try model.update(parameters: ModuleParameters.unflattened(sanitized), verify: .all)
      MLX.eval(model.parameters())

      let prompt = MLXArray([Int32(1), 4, 8, 12, 3]).reshaped(1, 5)
      let tok1 = MLXArray([Int32(6)]).reshaped(1, 1)
      let tok2 = MLXArray([Int32(11)]).reshaped(1, 1)
      let full = MLXArray([Int32(1), 4, 8, 12, 3, 6, 11]).reshaped(1, 7)

      let cache = model.newCache(parameters: nil)
      #expect(cache.count == 3)
      #expect(cache[0] is MambaCache)
      #expect(cache[1] is MambaCache)
      #expect(cache[2] is RotatingKVCache)

      let prefill = model(prompt, cache: cache)
      MLX.eval(prefill)

      var d1Opt: MLXArray?
      var d2Opt: MLXArray?
      try Self.captureAndRestoreRollback(cache: cache, at: 5) {
        let d1 = model(tok1, cache: cache)
        let d2 = model(tok2, cache: cache)
        if d1Opt == nil { d1Opt = d1; d2Opt = d2 }
        return (d1, d2)
      }
      let d1 = try #require(d1Opt)
      let d2 = try #require(d2Opt)

      let pyPrefill: [Float] = [
        0.4633822, 0.2309384, 0.2558885, -0.6915166, 0.3925712, 0.073484, -0.2571987, 0.9168363,
      ]
      let pyStep1: [Float] = [
        -0.2772956, 0.103029, -0.0945951, -0.2462672, 0.236767, 0.6828947, -0.3971425, -0.5234455,
      ]
      let pyStep2: [Float] = [
        -0.0304863, 0.0473403, -0.1566762, -0.6058944, 0.0622858, 0.2995852, -0.2775114, -0.0490229,
      ]

      #expect(Self.maxAbsDiff(prefill[0, -1, ..<8].asArray(Float.self), pyPrefill) < 1e-4)
      #expect(Self.maxAbsDiff(d1[0, 0, ..<8].asArray(Float.self), pyStep1) < 1e-4)
      #expect(Self.maxAbsDiff(d2[0, 0, ..<8].asArray(Float.self), pyStep2) < 1e-4)

      let fullLogits = model(full, cache: nil)
      MLX.eval(fullLogits)
      #expect(abs(fullLogits[0..., 5..<6, 0...] - d1).max().item(Float.self) < 1e-5)
      #expect(abs(fullLogits[0..., 6..<7, 0...] - d2).max().item(Float.self) < 1e-5)
    }
  }

  // MARK: - 5. RWKV-7 (`rwkv7`) CPU Parity, Sanitization & Rollback

  @Test func verifiesRwkv7CPUParitySanitizeAndRollback() async throws {
    let json = """
    {
      "model_type": "rwkv7",
      "vocab_size": 32,
      "hidden_size": 16,
      "intermediate_size": 32,
      "norm_eps": 1e-5,
      "head_dim": 8,
      "num_hidden_layers": 2,
      "a_low_rank_dim": 8,
      "v_low_rank_dim": 8,
      "gate_low_rank_dim": 8,
      "decay_low_rank_dim": 8,
      "tie_word_embeddings": false
    }
    """
    await NativePopularModelFamiliesRegistration.registerAll()
    let model = try #require(
      try await LLMTypeRegistry.shared.createModel(
        configuration: Data(json.utf8), modelType: "rwkv7") as? NativeRwkv7Model)

    try Device.withDefaultDevice(.cpu) {
      let raw = try Self.populateDeterministic(
        model, normOneSubstrings: ["_norm.weight", "model.norm.weight"])
      #expect(raw["model.layers.0.attn.w_lora.lora.0.weight"] != nil)
      #expect(raw["model.layers.0.attn.w_lora.lora.2.bias"] != nil)
      #expect(!raw.keys.contains(where: { $0.contains("projIn") || $0.contains("projOut") }))

      // Verify flat [hidden_size] reshaping in sanitize() for k_k, k_a, and g_norm.
      var flatWeights = raw
      for key in [
        "model.layers.0.attn.k_k", "model.layers.0.attn.k_a",
        "model.layers.0.attn.g_norm.weight", "model.layers.0.attn.g_norm.bias",
      ] {
        flatWeights[key] = raw[key]!.reshaped([16])
      }
      let sanitized = model.sanitize(weights: flatWeights)
      #expect(sanitized["model.layers.0.attn.k_k"]?.shape == [2, 8])
      #expect(sanitized["model.layers.0.attn.g_norm.weight"]?.shape == [2, 8])
      try model.update(parameters: ModuleParameters.unflattened(sanitized), verify: .all)
      MLX.eval(model.parameters())

      let prompt = MLXArray([Int32(3), 7, 11, 2, 15]).reshaped(1, 5)
      let tok1 = MLXArray([Int32(9)]).reshaped(1, 1)
      let tok2 = MLXArray([Int32(4)]).reshaped(1, 1)
      let full = MLXArray([Int32(3), 7, 11, 2, 15, 9, 4]).reshaped(1, 7)

      let cache = model.newCache(parameters: nil)
      #expect(cache.count == 2)
      #expect(cache.allSatisfy { $0 is NativeRecurrentArraysCache })
      let topo = KVCacheTopology(try model.cacheStatus(parameters: nil))
      #expect(topo.layers == [.state, .state])

      let prefill = model(prompt, cache: cache)
      MLX.eval(prefill)

      var d1Opt: MLXArray?
      var d2Opt: MLXArray?
      try Self.captureAndRestoreRollback(cache: cache, at: 5) {
        let d1 = model(tok1, cache: cache)
        let d2 = model(tok2, cache: cache)
        if d1Opt == nil { d1Opt = d1; d2Opt = d2 }
        return (d1, d2)
      }
      let d1 = try #require(d1Opt)
      let d2 = try #require(d2Opt)

      let pyPrefill: [Float] = [
        0.2051099, 0.4267009, -0.0727917, -0.0987642, 0.0441972, 0.2003686, -0.23357, 0.4489848,
      ]
      let pyStep1: [Float] = [
        -0.0112129, 0.1595921, 0.3190678, 0.0775931, -0.1965179, 0.1318579, -0.3310525, 0.5642849,
      ]
      let pyStep2: [Float] = [
        0.3920381, 0.3565564, -0.5061771, 0.0433016, -0.1578801, -0.73219, 0.2004359, 0.6594554,
      ]

      #expect(Self.maxAbsDiff(prefill[0, -1, ..<8].asArray(Float.self), pyPrefill) < 1e-4)
      #expect(Self.maxAbsDiff(d1[0, 0, ..<8].asArray(Float.self), pyStep1) < 1e-4)
      #expect(Self.maxAbsDiff(d2[0, 0, ..<8].asArray(Float.self), pyStep2) < 1e-4)

      let fullLogits = model(full, cache: nil)
      MLX.eval(fullLogits)
      #expect(abs(fullLogits[0..., 5..<6, 0...] - d1).max().item(Float.self) < 1e-5)
      #expect(abs(fullLogits[0..., 6..<7, 0...] - d2).max().item(Float.self) < 1e-5)
    }
  }

  // MARK: - 6. ModelFit Pricing & Registry Coverage Across All Five Families

  @Test func pricesModelFitGeometriesAndRegistersAllFiveRow3339Families() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()
    for family in ["mamba", "falcon_mamba", "olmo_hybrid", "recurrent_gemma", "rwkv7"] {
      #expect(NativeModelFamilies.registered(family), "\(family) must be registered in NativeModelFamilies")
      #expect(NativeModelFamilies.language.contains(family))
      #expect(await LLMTypeRegistry.shared.contains(family), "\(family) must be in LLMTypeRegistry")
    }

    // 1. Mamba-130M config (attention-free: no num_attention_heads, no max_position_embeddings).
    let mamba130mConfig: [String: Any] = [
      "model_type": "mamba",
      "vocab_size": 50280,
      "hidden_size": 768,
      "intermediate_size": 1536,
      "state_size": 16,
      "num_hidden_layers": 24,
      "conv_kernel": 4,
      "time_step_rank": 48,
      "use_bias": false,
      "use_conv_bias": true,
    ]
    let mambaGeom = try KVCacheGeometry(config: mamba130mConfig)
    #expect(mambaGeom.layers == 24)
    #expect(mambaGeom.fullAttentionLayers == 0)
    #expect(mambaGeom.slidingLayers == 0)
    #expect(mambaGeom.stateLayers == 24)
    let expectedMambaState: UInt64 = 107_520 // 3 * 1536 * 2 + 1536 * 16 * 4
    #expect(mambaGeom.stateBytesPerLayer == expectedMambaState)
    #expect(mambaGeom.kvBytesPerToken == 0)
    #expect(mambaGeom.refusesQuantizedKV == true)

    // Also validate against a local on-disk config.json if ORVLET_LOCAL_MODELS_DIR is mounted.
    if let modelsDir = ProcessInfo.processInfo.environment["ORVLET_LOCAL_MODELS_DIR"],
      !modelsDir.isEmpty
    {
      let realConfigURL = URL(fileURLWithPath: modelsDir, isDirectory: true)
        .appendingPathComponent("state-spaces--mamba-130m-hf/config.json")
      if FileManager.default.fileExists(atPath: realConfigURL.path) {
        let data = try Data(contentsOf: realConfigURL)
        let obj = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let realGeom = try KVCacheGeometry(config: obj)
        #expect(realGeom.layers == 24 && realGeom.stateLayers == 24 && realGeom.fullAttentionLayers == 0)
      }
    }

    // 2. OLMo-Hybrid default schedule (layer_types omitted -> i % 4 == 3 full, else linear).
    let olmoConfig: [String: Any] = [
      "model_type": "olmo_hybrid",
      "vocab_size": 100352,
      "hidden_size": 4096,
      "intermediate_size": 11008,
      "num_hidden_layers": 32,
      "num_attention_heads": 32,
      "num_key_value_heads": 8,
      "head_dim": 128,
      "max_position_embeddings": 65536,
      "linear_num_key_heads": 16,
      "linear_num_value_heads": 32,
      "linear_key_head_dim": 128,
      "linear_value_head_dim": 128,
      "linear_conv_kernel_dim": 4,
    ]
    let olmoGeom = try KVCacheGeometry(config: olmoConfig)
    #expect(olmoGeom.layers == 32)
    #expect(olmoGeom.fullAttentionLayers == 8)
    #expect(olmoGeom.stateLayers == 24)
    let expectedOlmoState: UInt64 = 2_146_304 // 3 * (2 * 16 * 128 + 32 * 128) * 2 + 32 * 128 * 128 * 4
    #expect(olmoGeom.stateBytesPerLayer == expectedOlmoState)

    // 3. RecurrentGemma-2B (legacy `_block_types`, MQA local attention + RG-LRU).
    let rgConfig: [String: Any] = [
      "model_type": "recurrent_gemma",
      "vocab_size": 256000,
      "hidden_size": 2560,
      "intermediate_size": 7680,
      "num_hidden_layers": 26,
      "num_attention_heads": 10,
      "num_key_value_heads": 1,
      "conv1d_width": 4,
      "attention_window_size": 2048,
      "_block_types": ["recurrent", "recurrent", "attention"],
    ]
    let rgGeom = try KVCacheGeometry(config: rgConfig)
    #expect(rgGeom.layers == 26)
    #expect(rgGeom.fullAttentionLayers == 0)
    #expect(rgGeom.slidingLayers == 8)
    #expect(rgGeom.stateLayers == 18)
    #expect(rgGeom.slidingWindow == 2048)
    #expect(rgGeom.kvHeads == 1)
    let expectedRgState: UInt64 = 25_600 // 3 * 2560 * 2 + 2560 * 4
    #expect(rgGeom.stateBytesPerLayer == expectedRgState)
    #expect(rgGeom.refusesQuantizedKV == true)

    // 4. RWKV-7 (attention-free: no num_attention_heads, no max_position_embeddings).
    let rwkvConfig: [String: Any] = [
      "model_type": "rwkv7",
      "vocab_size": 65536,
      "hidden_size": 2048,
      "intermediate_size": 7168,
      "head_dim": 64,
      "num_hidden_layers": 24,
    ]
    let rwkvGeom = try KVCacheGeometry(config: rwkvConfig)
    #expect(rwkvGeom.layers == 24)
    #expect(rwkvGeom.fullAttentionLayers == 0)
    #expect(rwkvGeom.stateLayers == 24)
    let expectedRwkvState: UInt64 = 270_336 // 2 * 2048 * 2 + 32 * 64 * 64 * 2
    #expect(rwkvGeom.stateBytesPerLayer == expectedRwkvState)
    #expect(rwkvGeom.refusesQuantizedKV == true)
  }
}
