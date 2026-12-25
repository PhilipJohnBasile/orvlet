// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct NativeGlm5NextTests {
  init() { MetalLibraryAnchor.register }

  // MARK: - Fixtures

  /// A small reviewed-geometry config: KDA, sparse MLA, KDA; dense then two
  /// routed feed-forwards; one declared (unbuilt) MTP layer and a vision tower.
  func root(
    text changes: [String: Any] = [:], linear linearChanges: [String: Any] = [:],
    root rootChanges: [String: Any] = [:]
  ) -> [String: Any] {
    var linear: [String: Any] = [
      "num_heads": 2, "head_dim": 32, "short_conv_kernel_size": 4, "gate_lower_bound": -5.0,
      "kda_layers": [0, 2], "full_attn_layers": [1],
    ]
    for (key, value) in linearChanges { linear[key] = value }
    var text: [String: Any] = [
      "model_type": "glm5_next_text", "hidden_size": 64, "num_hidden_layers": 3,
      "intermediate_size": 64, "vocab_size": 64, "max_position_embeddings": 4096,
      "rms_norm_eps": 1e-5, "num_attention_heads": 2, "num_key_value_heads": 2,
      "q_lora_rank": 32, "kv_lora_rank": 32, "qk_nope_head_dim": 16, "qk_rope_head_dim": 0,
      "mla_use_nope": true, "v_head_dim": 16, "index_n_heads": 2, "index_head_dim": 16,
      "index_topk": 8, "index_kpool": 4, "index_kpool_compress": true,
      "index_kpool_always_select_tail": true, "n_routed_experts": 8, "num_experts_per_tok": 2,
      "moe_intermediate_size": 32, "n_shared_experts": 1, "routed_scaling_factor": 2.5,
      "norm_topk_prob": true, "scoring_func": "sigmoid", "topk_method": "noaux_tc",
      "n_group": 1, "topk_group": 1, "mhc": true, "hc_mult": 2, "hc_sinkhorn_iters": 3,
      "hc_eps": 1e-6, "swiglu_limit": 10.0, "first_k_dense_replace": 1,
      "num_nextn_predict_layers": 1, "tie_word_embeddings": false,
      "layer_types": ["linear_attention", "deepseek_sparse_attention", "linear_attention"],
      "mlp_layer_types": ["dense", "sparse", "sparse"], "linear_attn_config": linear,
    ]
    for (key, value) in changes { text[key] = value }
    var object: [String: Any] = [
      "model_type": "glm5_next", "architectures": ["Glm5NextForConditionalGeneration"],
      "text_config": text, "vision_config": ["depth": 2, "hidden_size": 32],
      "tie_word_embeddings": false,
    ]
    for (key, value) in rootChanges { object[key] = value }
    return object
  }

  private func data(_ object: [String: Any]) throws -> Data {
    try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
  }

  private func contract(_ object: [String: Any]) throws -> NativeGlm5NextContract {
    try NativeGlm5NextContract(data: data(object))
  }

  private func expectInvalid(_ object: [String: Any], sourceLocation: SourceLocation = #_sourceLocation) {
    do {
      _ = try contract(object)
      Issue.record("expected an invalid_model refusal", sourceLocation: sourceLocation)
    } catch let failure as CoreFailure {
      #expect(failure.code == "invalid_model", sourceLocation: sourceLocation)
    } catch {
      Issue.record("unexpected error \(error)", sourceLocation: sourceLocation)
    }
  }

  // MARK: - Contract

  @Test func contractDecodesReviewedGeometry() throws {
    let c = try contract(root())
    #expect(c.layerCount == 3 && c.hiddenSize == 64 && c.vocabularySize == 64)
    #expect(c.attentionKinds == [.linear, .sparse, .linear])
    #expect(c.feedForwardKinds == [.dense, .sparse, .sparse])
    #expect(c.routedLayers == [1, 2])
    #expect(c.indexWidth == 33 && c.mtpLayerCount == 1 && c.declaresVision)
    #expect(NativeMTPModel.glmCacheBytesPerToken(c) == UInt64(c.kvLoraRank + 1 + 2 * c.indexHeadDim + 1) * 2)
    #expect(c.swigluLimit == 10 && c.hcMult == 2 && c.gateLowerBound == -5)
  }

  @Test func contractRefusesUnreviewedVariantsBeforeAllocation() {
    expectInvalid(root(root: ["model_type": "glm5"]))
    expectInvalid(root(root: ["tie_word_embeddings": true]))
    expectInvalid(root(text: ["model_type": "glm5_text"]))
    expectInvalid(root(text: ["qk_rope_head_dim": 64]))
    expectInvalid(root(text: ["mla_use_nope": false]))
    expectInvalid(root(text: ["mhc": false]))
    expectInvalid(root(text: ["scoring_func": "softmax"]))
    expectInvalid(root(text: ["topk_method": "greedy"]))
    expectInvalid(root(text: ["n_group": 2]))
    expectInvalid(root(text: ["index_kpool_compress": false]))
    expectInvalid(root(text: ["index_kpool_always_select_tail": false]))
    expectInvalid(root(text: ["layer_types": ["linear_attention", "linear_attention"]]))
    expectInvalid(root(text: ["layer_types": ["linear_attention", "full_attention", "linear_attention"]]))
    expectInvalid(root(text: ["mlp_layer_types": ["dense", "dense", "sparse"]]))
    expectInvalid(root(text: ["routed_scaling_factor": -1.0]))
    expectInvalid(root(text: ["num_experts_per_tok": 9]))
    expectInvalid(root(text: ["moe_intermediate_size": 48]))
    expectInvalid(root(text: ["index_topk": 10]))
    expectInvalid(root(text: ["hidden_size": NSNull()]))
    expectInvalid(root(linear: ["kda_layers": [0, 1]]))
    expectInvalid(root(linear: ["head_dim": 48]))
    expectInvalid(root(linear: ["gate_lower_bound": 1.0]))
    var missing = root()
    var text = missing["text_config"] as! [String: Any]
    text.removeValue(forKey: "linear_attn_config")
    missing["text_config"] = text
    expectInvalid(missing)
  }

  // MARK: - Checkpoint keys

  @Test func modelExposesCanonicalCheckpointPaths() throws {
    let model = try NativeGlm5NextModel(try contract(root()))
    let keys = Set(model.parameters().flattened().map(\.0))
    let expected = [
      "model.embed_tokens.weight", "model.norm.weight", "lm_head.weight",
      "model.layers.0.input_layernorm.weight", "model.layers.0.post_attention_layernorm.weight",
      "model.layers.0.attn_hc.fn", "model.layers.0.attn_hc.scale", "model.layers.0.ffn_hc.base",
      "model.layers.0.self_attn.q_proj.weight", "model.layers.0.self_attn.q_conv1d.weight",
      "model.layers.0.self_attn.A_log", "model.layers.0.self_attn.dt_bias",
      "model.layers.0.self_attn.f_a_proj.weight", "model.layers.0.self_attn.f_b_proj.weight",
      "model.layers.0.self_attn.g_a_proj.weight", "model.layers.0.self_attn.b_proj.weight",
      "model.layers.0.self_attn.o_norm.weight", "model.layers.0.self_attn.o_proj.weight",
      "model.layers.0.mlp.gate_proj.weight", "model.layers.0.mlp.down_proj.weight",
      "model.layers.1.self_attn.q_a_proj.weight", "model.layers.1.self_attn.q_a_layernorm.weight",
      "model.layers.1.self_attn.q_b_proj.weight", "model.layers.1.self_attn.kv_a_proj_with_mqa.weight",
      "model.layers.1.self_attn.kv_a_layernorm.weight", "model.layers.1.self_attn.kv_b_proj.weight",
      "model.layers.1.self_attn.indexer.wq_b.weight", "model.layers.1.self_attn.indexer.wk.weight",
      "model.layers.1.self_attn.indexer.k_norm.weight", "model.layers.1.self_attn.indexer.k_norm.bias",
      "model.layers.1.self_attn.indexer.weights_proj.weight",
      "model.layers.1.self_attn.indexer.index_kpool_compress_ape",
      "model.layers.1.self_attn.indexer.index_kpool_compress_gate",
      "model.layers.1.mlp.gate.weight", "model.layers.1.mlp.e_score_correction_bias",
      "model.layers.1.mlp.switch_mlp.gate_proj.weight", "model.layers.2.mlp.switch_mlp.down_proj.weight",
      "model.layers.1.mlp.shared_experts.up_proj.weight",
    ]
    for key in expected { #expect(keys.contains(key), "missing \(key)") }
    #expect(!keys.contains { $0.contains("visual") || $0.contains("layers.3.") })
    #expect(!keys.contains("model.layers.1.mlp.gate.e_score_correction_bias"))
    #expect(model.parameters().flattened().first { $0.0 == "model.layers.0.self_attn.q_conv1d.weight" }?.1.shape == [64, 4, 1])
  }

  @Test func sanitizeMapsCheckpointSpellingsAndDropsUnbuiltTowers() throws {
    let model = try NativeGlm5NextModel(try contract(root()))
    let raw: [String: MLXArray] = [
      "model.language_model.layers.0.attn_hc.hc_fn": MLXArray.zeros([8, 128]),
      "language_model.model.layers.0.ffn_hc.hc_scale": MLXArray.zeros([3]),
      "language_model.lm_head.weight": MLXArray.zeros([64, 64]),
      "model.layers.0.self_attn.q_conv1d": MLXArray.zeros([64, 4]),
      "model.layers.2.self_attn.k_conv1d.weight": MLXArray.zeros([64, 1, 4]),
      "model.layers.0.self_attn.o_norm": MLXArray.zeros([32]),
      "model.layers.1.mlp.switch_mlp.up_proj.tq2_packed": MLXArray.zeros([8, 32, 4], dtype: .uint32),
      "model.visual.blocks.0.attn.qkv.weight": MLXArray.zeros([4]),
      "visual.merger.proj.weight": MLXArray.zeros([4]),
      "model.language_model.visual.patch_embed.proj.weight": MLXArray.zeros([4]),
      "model.layers.3.eh_proj.weight": MLXArray.zeros([4]),
      "model.layers.3.mlp.switch_mlp.gate_proj.weight": MLXArray.zeros([4]),
      "model.mtp.layers.0.enorm.weight": MLXArray.zeros([4]),
    ]
    let out = model.sanitize(weights: raw)
    #expect(Set(out.keys) == [
      "model.layers.0.attn_hc.fn", "model.layers.0.ffn_hc.scale", "lm_head.weight",
      "model.layers.0.self_attn.q_conv1d.weight", "model.layers.2.self_attn.k_conv1d.weight",
      "model.layers.0.self_attn.o_norm.weight", "model.layers.1.mlp.switch_mlp.up_proj.tq2_packed",
    ])
    #expect(out["model.layers.0.self_attn.q_conv1d.weight"]?.shape == [64, 4, 1])
    #expect(out["model.layers.2.self_attn.k_conv1d.weight"]?.shape == [64, 4, 1])
    #expect(out["model.layers.0.self_attn.o_norm.weight"]?.shape == [32])
  }

  // MARK: - Registration and readiness

  @Test func registrationAndReadinessAdmitOnlyThisFamily() async throws {
    await NativeGlm5NextArchitectureRegistration.register()
    #expect(await LLMTypeRegistry.shared.contains("glm5_next"))
    let accepted = await NativeModelReadiness.assess(try data(root()), hasProcessor: true)
    #expect(accepted.loader == .language)
    #expect(accepted.canChat)
    let created = try await LLMTypeRegistry.shared.createModel(
      configuration: try data(root()), modelType: "glm5_next")
    #expect(created is NativeGlm5NextModel)
    #expect(created.toolCallFormat == .glm4)
    #expect(created.reasoningConfig?.promptStrategy == .alwaysOn)
    #expect(created.reasoningConfig?.startDelimiter == "<" + "think" + ">")
    let invalid = try data(root(text: ["qk_rope_head_dim": 64]))
    await #expect(throws: CoreFailure.self) {
      try await LLMTypeRegistry.shared.createModel(configuration: invalid, modelType: "glm5_next")
    }
    // A bundle admitted for other config bytes is stale and refused.
    let stale = NativeGlm5NextPreparedBundle(
      configurationDigest: NativeGlm5NextPreparedBundle.digest(Data("{}".utf8)), sidecar: nil)
    #expect(throws: CoreFailure.self) {
      try NativeGlm5NextModel.make(configuration: try data(root()), prepared: stale)
    }
  }

  @Test func mediaInputIsRefused() throws {
    let model = try NativeGlm5NextModel(try contract(root()))
    let input = LMInput(
      text: .init(tokens: MLXArray([Int32(1), 2])), image: .init(pixels: MLXArray.zeros([1, 3, 4, 4])))
    #expect(throws: CoreFailure.self) {
      _ = try model.prepare(input, cache: try model.newCache(parameters: nil), state: nil, prefill: .init())
    }
  }

  // MARK: - JANGH2 banks

  private func oddCubicLevels(bits: Int, alpha: Double, beta: Double) -> [Double] {
    (0..<(1 << bits)).map { index in
      let u = Double(index) - Double((1 << bits) - 1) / 2
      return u * (alpha + beta * u * u)
    }
  }

  private func janghRoot(layers: [Int] = [1, 2]) -> [String: Any] {
    let alpha = 0.893, beta = 0.05065
    var quantization: [String: Any] = ["group_size": 64, "bits": 8]
    for layer in layers {
      for role in ["gate_proj", "up_proj", "down_proj"] {
        quantization["model.layers.\(layer).mlp.switch_mlp.\(role)"] = [
          "mode": "jangtq2", "bits": 2, "rotation": "hadamard32",
        ]
      }
    }
    return root(root: [
      "quantization": quantization, "quantization_config": quantization,
      "jangtq": [
        "version": 2, "packing": "lsb-bitstream", "scale_dtype": "float16",
        "codebook_family": "odd-cubic", "rotation": "hadamard32",
        "codebooks": ["2": ["alpha": alpha, "beta": beta, "levels": oddCubicLevels(bits: 2, alpha: alpha, beta: beta)]],
      ],
    ])
  }

  @Test func janghBanksMustCoverExactlyTheRoutedLayers() throws {
    let model = try NativeGlm5NextModel.make(configuration: data(janghRoot()), prepared: nil)
    let keys = Set(model.parameters().flattened().map(\.0))
    #expect(keys.contains("model.layers.1.mlp.switch_mlp.gate_proj.tq2_packed"))
    #expect(keys.contains("model.layers.2.mlp.switch_mlp.down_proj.tq2_scales"))
    #expect(!keys.contains("model.layers.2.mlp.switch_mlp.down_proj.weight"))
    #expect(keys.contains("model.layers.2.mlp.shared_experts.gate_proj.weight"))
    #expect(throws: CoreFailure.self) {
      try NativeGlm5NextModel.make(configuration: data(janghRoot(layers: [1])), prepared: nil)
    }
    #expect(throws: CoreFailure.self) {
      try NativeGlm5NextModel.make(configuration: data(janghRoot(layers: [0, 1, 2])), prepared: nil)
    }
  }

  private struct TensorBytes {
    let name: String
    let dtype: String
    let shape: [Int]
    let bytes: Data
  }

  private func writeSafetensors(_ url: URL, _ tensors: [TensorBytes]) throws {
    var header: [String: Any] = [:]
    var body = Data()
    for tensor in tensors {
      header[tensor.name] = [
        "dtype": tensor.dtype, "shape": tensor.shape,
        "data_offsets": [body.count, body.count + tensor.bytes.count],
      ]
      body.append(tensor.bytes)
    }
    var json = try JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])
    while json.count % 8 != 0 { json.append(0x20) }
    var length = UInt64(json.count).littleEndian
    var file = Data(bytes: &length, count: 8)
    file.append(json)
    file.append(body)
    try file.write(to: url)
  }

  @Test func preflightValidatesBankHeadersBeforeLoad() throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("glm5-next-preflight-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    // Other families pass through.
    try data(["model_type": "llama"]).write(to: directory.appendingPathComponent("config.json"))
    #expect(try NativeGlm5NextPreflight.inspect(directory: directory) == nil)

    func banks(scaleShape: [Int]) throws {
      var tensors: [TensorBytes] = []
      for layer in [1, 2] {
        for role in ["gate_proj", "up_proj", "down_proj"] {
          let isDown = role == "down_proj"
          let rows = isDown ? 64 : 32, input = isDown ? 32 : 64
          let module = "model.layers.\(layer).mlp.switch_mlp.\(role)"
          tensors.append(TensorBytes(
            name: module + ".tq2_packed", dtype: "U32", shape: [8, rows, input * 2 / 32],
            bytes: Data(count: 8 * rows * input * 2 / 8)))
          let shape = layer == 2 && isDown ? scaleShape : [8, rows]
          tensors.append(TensorBytes(
            name: module + ".tq2_scales", dtype: "F16", shape: shape,
            bytes: Data(count: shape.reduce(1, *) * 2)))
        }
      }
      try writeSafetensors(directory.appendingPathComponent("model-00001.safetensors"), tensors)
      let map = Dictionary(uniqueKeysWithValues: tensors.map { ($0.name, "model-00001.safetensors") })
      try JSONSerialization.data(withJSONObject: ["weight_map": map])
        .write(to: directory.appendingPathComponent("model.safetensors.index.json"))
    }
    let config = try data(janghRoot())
    try config.write(to: directory.appendingPathComponent("config.json"))
    try banks(scaleShape: [8, 64])
    let admitted = try #require(try NativeGlm5NextPreflight.inspect(directory: directory))
    _ = try NativeGlm5NextModel.make(configuration: config, prepared: admitted)
    try banks(scaleShape: [8, 32])
    #expect(throws: CoreFailure.self) { try NativeGlm5NextPreflight.inspect(directory: directory) }
    // An invalid architecture is refused by the preflight too.
    try data(root(text: ["mhc": false])).write(to: directory.appendingPathComponent("config.json"))
    #expect(throws: CoreFailure.self) { try NativeGlm5NextPreflight.inspect(directory: directory) }
  }

  // MARK: - Forward

  private func seededWeights(_ model: Module) -> [String: MLXArray] {
    var weights: [String: MLXArray] = [:]
    for (index, (key, tensor)) in model.parameters().flattened().enumerated() {
      if tensor.dtype == .uint32 {
        let words = (0..<tensor.size).map { UInt32(truncatingIfNeeded: ($0 &* 2_654_435_761) ^ (index &* 40_503)) }
        weights[key] = MLXArray(words, tensor.shape)
        continue
      }
      let values = (0..<tensor.size).map { Float(sin(Double(index * 7 + $0) * 0.13)) * 0.08 }
      var array = MLXArray(values, tensor.shape)
      if key.hasSuffix("tq2_scales") { array = abs(array) + 0.02 }
      if key.hasSuffix("norm.weight") || key.hasSuffix("layernorm.weight") { array = array + 1 }
      weights[key] = tensor.dtype == array.dtype ? array : array.asType(tensor.dtype)
    }
    return weights
  }

  private func expectClose(
    _ got: MLXArray, _ want: MLXArray, tolerance: Float, sourceLocation: SourceLocation = #_sourceLocation
  ) {
    #expect(got.shape == want.shape, sourceLocation: sourceLocation)
    let a = got.asType(.float32).asArray(Float.self), b = want.asType(.float32).asArray(Float.self)
    var worst: Float = 0
    var finite = true
    for (x, y) in zip(a, b) {
      finite = finite && x.isFinite
      worst = max(worst, abs(x - y) / max(1, abs(y)))
    }
    #expect(finite, sourceLocation: sourceLocation)
    #expect(worst <= tolerance, "worst relative error \(worst)", sourceLocation: sourceLocation)
  }

  @Test func kdaKernelMatchesStepwiseReference() {
    let b = 1, t = 5, h = 2, dk = 32, dv = 32
    func seeded(_ shape: [Int], _ salt: Int) -> MLXArray {
      MLXArray((0..<shape.reduce(1, *)).map { Float(sin(Double($0 * 3 + salt) * 0.37)) * 0.5 }, shape)
    }
    let q = seeded([b, t, h, dk], 1), k = seeded([b, t, h, dk], 2), v = seeded([b, t, h, dv], 3)
    let g = sigmoid(seeded([b, t, h, dk], 4) * 4) * 0.5 + 0.5
    let beta = sigmoid(seeded([b, t, h], 5))
    let state = seeded([b, h, dv, dk], 6) * 0.1
    let (y, s) = NativeGlm5NextKDA.update(q: q, k: k, v: v, g: g, beta: beta, state: state)
    let (yr, sr) = NativeGlm5NextKDA.reference(q: q, k: k, v: v, g: g, beta: beta, state: state)
    eval(y, s, yr, sr)
    expectClose(y, yr, tolerance: 1e-4)
    expectClose(s, sr, tolerance: 1e-4)
  }

  private func checkContinuation(_ model: NativeGlm5NextModel, tolerance: Float) throws {
    // 24 tokens against index_topk 8 put most queries on the selected path.
    let ids: [Int32] = [3, 11, 7, 25, 9, 40, 12, 14, 63, 2, 31, 8, 7, 19, 5, 44, 27, 7, 50, 1, 6, 33, 21, 9]
    let full = model(MLXArray(ids).reshaped(1, ids.count), cache: nil)
    eval(full)
    #expect(full.shape == [1, 24, 64])

    let cache = try model.newCache(parameters: nil)
    var outputs: [MLXArray] = []
    var start = 0
    // The first chunk stays below index_topk (dense causal prefill); the rest select.
    for length in [6, 9, 5] {
      outputs.append(model(MLXArray(Array(ids[start..<(start + length)])).reshaped(1, length), cache: cache))
      eval(outputs.last!)
      start += length
    }
    let copied = cache.map { $0.copy() }
    let tail = MLXArray(Array(ids[20...])).reshaped(1, 4)
    let last = model(tail, cache: cache)
    let fromCopy = model(tail, cache: copied)
    eval(last, fromCopy)
    expectClose(fromCopy, last, tolerance: 0)
    outputs.append(last)
    #expect(cache.allSatisfy { $0.offset == 24 })
    expectClose(concatenated(outputs, axis: 1), full, tolerance: tolerance)

    // Token-by-token decode after a prefill matches the full forward too.
    let stepCache = try model.newCache(parameters: nil)
    _ = model(MLXArray(Array(ids[..<20])).reshaped(1, 20), cache: stepCache)
    for position in 20..<24 {
      let step = model(MLXArray([ids[position]]).reshaped(1, 1), cache: stepCache)
      eval(step)
      expectClose(step, full[0..., position..<(position + 1), 0...], tolerance: tolerance)
    }

    // The latent and indexer lanes trim together.
    let indexed = try #require(cache[1] as? NativeGlm5NextIndexedCache)
    #expect(indexed.state.count == 3)
    #expect(indexed.state[0].shape == [1, 1, 24, 32] && indexed.state[2].shape == [1, 24, 33])
    #expect(indexed.trim(4) == 4)
    #expect(indexed.offset == 20 && indexed.indexCount == 20)
  }

  /// Strict with `MLX_ENABLE_TF32=0`; MLX's default TF32 GPU matmuls round
  /// differently for differently shaped chunks, which bounds the agreement.
  private var continuationTolerance: Float {
    ProcessInfo.processInfo.environment["MLX_ENABLE_TF32"] == "0" ? 2e-4 : 3e-3
  }

  @Test func forwardWithCacheContinuationMatchesFullSequence() throws {
    let model = try NativeGlm5NextModel(try contract(root()))
    try model.update(parameters: ModuleParameters.unflattened(seededWeights(model)), verify: .all)
    try checkContinuation(model, tolerance: continuationTolerance)
  }

  @Test func denseContinuationMatchesFullSequence() throws {
    let model = try NativeGlm5NextModel(try contract(root(text: ["index_topk": 64])))
    try model.update(parameters: ModuleParameters.unflattened(seededWeights(model)), verify: .all)
    try checkContinuation(model, tolerance: continuationTolerance)
  }

  @Test func sparseSelectionIsLiveInTheForward() throws {
    // index_topk 4 with pool 4 keeps one pool plus the tail: later logits differ
    // from the dense causal model that selects everything.
    let sparse = try NativeGlm5NextModel(try contract(root(text: ["index_topk": 4])))
    let dense = try NativeGlm5NextModel(try contract(root(text: ["index_topk": 64])))
    try sparse.update(parameters: ModuleParameters.unflattened(seededWeights(sparse)), verify: .all)
    try dense.update(parameters: ModuleParameters.unflattened(seededWeights(dense)), verify: .all)
    let ids = MLXArray((0..<24).map { Int32(($0 * 13 + 5) % 64) }).reshaped(1, 24)
    let a = sparse(ids, cache: nil), b = dense(ids, cache: nil)
    eval(a, b)
    // Up to index_topk tokens both are exactly causal.
    expectClose(a[0..., ..<4, 0...], b[0..., ..<4, 0...], tolerance: 1e-5)
    let floor = abs(a[0..., ..<4, 0...] - b[0..., ..<4, 0...]).max().item(Float.self)
    let difference = abs(a[0..., 16..., 0...] - b[0..., 16..., 0...]).max().item(Float.self)
    print("GLM5 sparse selection: later-token difference \(difference), exactly-causal floor \(floor)")
    // With these small seeded weights the selection moves the later logits by about 3.6e-5 at full
    // float32 precision (measured 2026-10-24, MLX 0.32.3, MLX_ENABLE_TF32=0); TF32 matmul noise alone
    // reaches about 9e-5, so an absolute 1e-4 bound measured noise, not selection. Liveness is the
    // difference standing far above the two models' agreement where both are exactly causal.
    #expect(difference > 1e-6 && difference > 100 * floor, "difference \(difference), floor \(floor)")
  }

  @Test func janghBankForwardAgreesAcrossDecodeAndPrefillPaths() throws {
    let model = try NativeGlm5NextModel.make(configuration: data(janghRoot()), prepared: nil)
    try model.update(parameters: ModuleParameters.unflattened(seededWeights(model)), verify: .all)
    // 40 tokens x 2 routes take the batched bank path; 8-token steps the fused decode kernels.
    let ids = (0..<40).map { Int32(($0 * 13 + 5) % 64) }
    let full = model(MLXArray(ids).reshaped(1, 40), cache: nil)
    let cache = try model.newCache(parameters: nil)
    let first = model(MLXArray(Array(ids[..<32])).reshaped(1, 32), cache: cache)
    let second = model(MLXArray(Array(ids[32...])).reshaped(1, 8), cache: cache)
    eval(full, first, second)
    expectClose(concatenated([first, second], axis: 1), full, tolerance: 2e-3)
  }

  // MARK: - Memory pricing

  @Test func cacheGeometryPricesSharedLatentIndexerAndKDAState() throws {
    let geometry = try KVCacheGeometry(config: root())
    #expect(geometry.fullAttentionLayers == 1)
    #expect(geometry.stateLayers == 2)
    // One 16-bit latent row (rank 32) plus its 1-wide value stub.
    #expect(geometry.layerBytesPerToken == 32 * 2 + 2)
    #expect(geometry.compressedPoolBytesPerToken == UInt64(33 * 2))
    // (kernel - 1) rows of the 16-bit q|k|v width plus the F32 [Dv, Dk] state per head.
    let kda: UInt64 = 3 * (3 * 2 * 32) * 2 + 2 * 32 * 32 * 4
    #expect(geometry.stateBytesPerLayer == kda)
    #expect(geometry.quantizationGroupSize == nil)
  }
}
