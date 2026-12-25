// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct NativeGlm53ParityTests {
  init() { MetalLibraryAnchor.register }

  private struct Reference: Decodable {
    let flash: [Float]
    let dsa: [Float]
    let indices: [[Int]]
  }

  private func reference() throws -> Reference {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return try JSONDecoder().decode(Reference.self, from: Data(contentsOf: root.appendingPathComponent("fixtures/glm53/reference.json")))
  }

  private func tensor(_ path: String, _ shape: [Int]) -> MLXArray {
    let offset = path.utf8.enumerated().reduce(0) { $0 + ($1.offset + 1) * Int($1.element) } % 251
    let base: Float = path.contains("norm") && path.hasSuffix("weight") ? 1 : 0
    let values = (0..<shape.reduce(1, *)).map { n -> Float in
      let i = n + offset
      return base + Float((i * 73 + i * i % 113) % 251 - 125) / 1024
    }
    return MLXArray(values, shape)
  }

  private func populate(_ module: Module) throws {
    let values = module.parameters().flattened().map { ($0.0, tensor($0.0, $0.1.shape)) }
    try module.update(parameters: ModuleParameters.unflattened(values), verify: [.all])
  }

  private func dsaConfig() -> [String: Any] {
    ["model_type": "glm_moe_dsa", "vocab_size": 11, "hidden_size": 8, "intermediate_size": 12,
      "moe_intermediate_size": 8, "num_hidden_layers": 3, "num_attention_heads": 2,
      "num_key_value_heads": 2, "n_shared_experts": 1, "n_routed_experts": 4,
      "routed_scaling_factor": 2.5, "num_experts_per_tok": 2, "first_k_dense_replace": 3,
      "n_group": 1, "topk_group": 1, "norm_topk_prob": true, "kv_lora_rank": 4,
      "q_lora_rank": 4, "qk_rope_head_dim": 2, "qk_nope_head_dim": 4, "v_head_dim": 4,
      "max_position_embeddings": 2048, "rms_norm_eps": 1e-5, "attention_bias": false,
      "index_n_heads": 2, "index_head_dim": 4, "index_topk": 2,
      "indexer_types": ["full", "shared", "full"], "rope_parameters": ["rope_type": "default", "rope_theta": 10000],
      "rope_interleave": true, "indexer_rope_interleave": true]
  }

  private func flash() throws -> NativeGlm5NextContract {
    try NativeGlm5NextContract(data: JSONSerialization.data(withJSONObject: NativeGlm5NextTests().root()))
  }

  @Test func flashHeadMatchesNumPy() throws {
    let drafter = try NativeGlm53FlashDrafter(flash())
    try populate(drafter)
    let hidden = drafter.mtp.forward(embedding: tensor("embedding", [1, 3, 64]),
      hidden: tensor("hidden", [1, 3, 64]), cache: NativeGlm5NextIndexedCache())
    let logits = matmul(hidden, tensor("output.weight", [11, 64]).T)
    let difference = try abs(logits.reshaped(-1) - MLXArray(reference().flash)).max().item(Float.self)
    print("GLM Flash NextN NumPy max abs logit error", difference)
    #expect(difference <= 1e-4)
  }

  @Test(arguments: [false, true])
  func flashDraftVerifiedGreedyMatchesPlain(forceAcceptance: Bool) throws {
    let c = try flash()
    let target = try NativeGlm5NextModel(c)
    let drafter = try NativeGlm53FlashDrafter(c)
    try populate(target)
    try populate(drafter)
    if forceAcceptance {
      // The target and drafter borrow the same output projection. Tied logits
      // make both choose index zero, exercising a verified acceptance on every round.
      try target.head.update(parameters: ModuleParameters.unflattened([("weight", MLXArray.zeros(target.head.weight.shape))]), verify: [.all])
    }
    let input = LMInput(tokens: MLXArray([Int32(3), 4, 1, 5]))
    let params = GenerateParameters(maxTokens: 12, temperature: 0)
    var plain = try TokenIterator(input: input, model: target, cache: target.newCache(parameters: nil), parameters: params)
    var spec = try MTPSpeculativeTokenIterator(input: input, mainModel: target, drafter: drafter,
      mainCache: target.newCache(parameters: nil), parameters: params, blockSize: 2)
    var expected: [Int] = [], actual: [Int] = []
    while let token = plain.next() { expected.append(token) }
    while let token = spec.next() { actual.append(token) }
    print("GLM Flash greedy", actual, "proposed", spec.proposedDraftTokens, "accepted", spec.acceptedDraftTokens)
    #expect(spec.proposedDraftTokens > 0)
    if forceAcceptance { #expect(spec.acceptedDraftTokens == spec.proposedDraftTokens) }
    else { #expect(spec.acceptedDraftTokens < spec.proposedDraftTokens) }
    #expect(actual.count == 12 && actual == expected)
  }

  @Test func dsaFullAndCachedLogitsAndIndexerMatchNumPy() throws {
    let c = try NativeGlmDSAConfiguration(data: JSONSerialization.data(withJSONObject: dsaConfig()))
    let model = NativeGlmDSAModel(c)
    try populate(model)
    let ids = MLXArray([Int32(1), 4, 2, 6, 3], [1, 5])
    let expected = try reference()
    let logits = model(ids, cache: nil)
    let err = abs(logits.reshaped(-1) - MLXArray(expected.dsa)).max().item(Float.self)
    var h = model.model.embedding(ids)
    var selected: MLXArray?
    var fullLayers = 0
    for layer in model.model.layers {
      h = layer(h, cache: nil, selection: &selected)
      if layer.attention.indexer != nil {
        #expect(selected![0, 0, -1].asArray(Int32.self).map(Int.init) == expected.indices[fullLayers])
        fullLayers += 1
      }
    }
    let caches = try model.newCache(parameters: nil)
    let prefix = model(ids[0..., ..<3], cache: caches)
    let chunk = model(ids[0..., 3..<4], cache: caches)
    let last = model(ids[0..., 4...], cache: caches)
    let cached = concatenated([prefix, chunk, last], axis: 1)
    let cachedError = abs(cached.reshaped(-1) - MLXArray(expected.dsa)).max().item(Float.self)
    print("GLM DSA NumPy max abs logit errors, full and cached", err, cachedError)
    #expect(err <= 1e-4 && cachedError <= 1e-4)
    let fit = try KVCacheGeometry(config: dsaConfig())
    #expect(fit.sharedLatentBytesPerLayer == 12 && fit.compressedPoolBytesPerToken == 16)
    #expect(caches.map { $0.state[1].dim(-1) } == [6, 2, 6])
  }

  @Test(arguments: [false, true])
  func flashLoaderUsesTheCheckpointHead(sidecar: Bool) async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: dir) }
    let prefix = sidecar ? "mtp." : "model.language_model.layers.3."
    var json = NativeGlm5NextTests().root()
    json["quantization"] = ["bits": 4, "group_size": 32,
      (sidecar ? "mtp.eh_proj" : "model.layers.3.eh_proj"): ["bits": 8, "group_size": 32]]
    try JSONSerialization.data(withJSONObject: json).write(to: dir.appendingPathComponent("config.json"))
    for name in ["tokenizer", "tokenizer_config"] { try Data("{}".utf8).write(to: dir.appendingPathComponent(name + ".json")) }
    let c = try flash()
    let head = try NativeGlm53FlashDrafter(c)
    try populate(head)
    try EnginePartialQuantization.quantize(model: head, groupSize: 32, bits: 8, mode: .affine) { path, _ in path == "mtp.eh_proj" }
    var target = Dictionary(uniqueKeysWithValues: try NativeGlm5NextModel(c).parameters().flattened())
    var draft: [String: MLXArray] = [:]
    for (key, value) in head.parameters().flattened() {
      let name = key.dropFirst(4).replacingOccurrences(of: "shared_norm.", with: "shared_head.norm.")
        .replacingOccurrences(of: "mlp.e_score_correction_bias", with: "mlp.gate.e_score_correction_bias")
      if name.hasPrefix("mlp.switch_mlp.") {
        for expert in 0..<c.expertCount {
          draft[prefix + name.replacingOccurrences(of: "mlp.switch_mlp.", with: "mlp.experts.\(expert).")] = value[expert]
        }
      } else { draft[prefix + name] = value }
    }
    if sidecar {
      try MLX.save(arrays: draft, url: dir.appendingPathComponent("mtp.safetensors"))
    } else {
      target.merge(draft) { _, new in new }
    }
    try MLX.save(arrays: target, url: dir.appendingPathComponent("model.safetensors"))
    try JSONSerialization.data(withJSONObject: ["weight_map": target.mapValues { _ in "model.safetensors" }])
      .write(to: dir.appendingPathComponent("model.safetensors.index.json"))
    let selection = try await LocalMLXModel.inspect(dir)
    let loaded = try await NativeMTPModel.load(selection, depth: 1, core: EngineGovernor(observeSystem: false))
    #expect(loaded.supportedDepths == [1])
    let result = try await loaded.container.perform { context in
      let drafter = try #require(context.model as? NativeGlm53FlashDrafter)
      let projection = try #require(drafter.mtp.fusion as? QuantizedLinear)
      return (projection.bits, drafter.mtp.mlp.experts.parameters().flattened().count)
    }
    #expect(result.0 == 8 && result.1 == 3)
  }

  @Test func dsaBlockFP8DispatchMatchesExpandedWeights() throws {
    var json = dsaConfig()
    json["first_k_dense_replace"] = 1
    json["quantization_config"] = ["quant_method": "fp8", "fmt": "e4m3", "weight_block_size": [128, 128]]
    let c = try NativeGlmDSAConfiguration(data: JSONSerialization.data(withJSONObject: json))
    let model = NativeGlmDSAModel(c)
    try populate(model)
    var raw = Dictionary(uniqueKeysWithValues: model.parameters().flattened())
    var expanded = raw
    for (key, w) in raw where key.hasSuffix(".weight") && (key.contains(".switch_mlp.") || key.contains(".q_a_proj.")) {
      let code = toFP8(w)
      let shape = Array(w.shape.dropLast(2)) + [1, 1]
      let scale = (arange(shape.reduce(1, *)).asType(.float32) + 1).reshaped(shape) / 3
      raw[key] = code
      raw[key + "_scale_inv"] = scale
      expanded[key] = fromFP8(code, dtype: .float32) * scale
    }
    let reference = NativeGlmDSAModel(c)
    try reference.update(parameters: ModuleParameters.unflattened(expanded), verify: [.all])
    try model.update(parameters: ModuleParameters.unflattened(model.sanitize(weights: raw)), verify: [.all])
    let ids = MLXArray([Int32(1), 4, 2, 6, 3], [1, 5])
    let diff = abs(model(ids, cache: nil) - reference(ids, cache: nil)).max().item(Float.self)
    print("GLM DSA packed FP8 versus expanded max abs logit error", diff)
    #expect(diff <= 1e-4)
  }

  @Test func dsaAbsorbedMLAMatchesOriginalProjections() throws {
    var json = dsaConfig()
    let raw = try NativeGlmDSAModel(NativeGlmDSAConfiguration(data: JSONSerialization.data(withJSONObject: json)))
    try populate(raw)
    json["quantization"] = ["group_size": 32, "bits": 4]
    let model = try NativeGlmDSAModel(NativeGlmDSAConfiguration(data: JSONSerialization.data(withJSONObject: json)))
    var weights = Dictionary(uniqueKeysWithValues: raw.parameters().flattened())
    for i in 0..<3 {
      let stem = "model.layers.\(i).self_attn."
      let original = weights.removeValue(forKey: stem + "kv_b_proj.weight")
      let matrix = try #require(original).reshaped(2, 8, 4)
      weights[stem + "embed_q.weight"] = matrix[0..., ..<4, 0...].swappedAxes(-1, -2)
      weights[stem + "unembed_out.weight"] = matrix[0..., 4..., 0...]
    }
    try model.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
    let ids = MLXArray([Int32(1), 4, 2, 6, 3], [1, 5])
    let diff = abs(model(ids, cache: nil) - raw(ids, cache: nil)).max().item(Float.self)
    #expect(diff <= 1e-4)
  }

  @Test func fp8ExpertProjectionUsesBothScaleAxesAtPartialTileBoundaries() {
    let codes = toFP8(tensor("fp8.codes", [3, 130, 152]))
    let scales = tensor("fp8.scales", [3, 2, 2]) + 1
    let x = tensor("fp8.input", [2, 1, 152])
    let ids = MLXArray([Int32(2), 0])
    let result = NativeGlmDSAFP8.project(x, indices: ids, weight: codes, scales: scales)
    let expandedScales = repeated(repeated(scales, count: 128, axis: 1), count: 128, axis: 2)[0..., ..<130, ..<152]
    let reference = matmul(x, (fromFP8(codes, dtype: .float32) * expandedScales)[ids].swappedAxes(-1, -2))
    #expect(abs(result - reference).max().item(Float.self) <= 1e-4)
  }

  @Test func dsaFourBitAbsorbedProjectionsMatchDequantizedLogits() throws {
    var json = dsaConfig()
    json["quantization"] = ["group_size": 32, "bits": 4]
    json["kv_lora_rank"] = 32
    json["qk_nope_head_dim"] = 32
    json["v_head_dim"] = 32
    let c = try NativeGlmDSAConfiguration(data: JSONSerialization.data(withJSONObject: json))
    let packed = NativeGlmDSAModel(c), expanded = NativeGlmDSAModel(c)
    try populate(packed)
    var weights = Dictionary(uniqueKeysWithValues: packed.parameters().flattened())
    try EnginePartialQuantization.quantize(model: packed, groupSize: 32, bits: 4, mode: .affine) { path, _ in
      path.hasSuffix(".embed_q") || path.hasSuffix(".unembed_out")
    }
    let parameters = Dictionary(uniqueKeysWithValues: packed.parameters().flattened())
    for key in weights.keys where key.hasSuffix(".embed_q.weight") || key.hasSuffix(".unembed_out.weight") {
      let stem = String(key.dropLast("weight".count))
      let biases: MLXArray = try #require(parameters[stem + "biases"])
      weights[key] = try dequantized(#require(parameters[key]), scales: #require(parameters[stem + "scales"]),
        biases: biases, groupSize: 32, bits: 4)
    }
    try expanded.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
    let ids = MLXArray([Int32(1), 4, 2, 6, 3], [1, 5])
    let error = abs(packed(ids, cache: nil) - expanded(ids, cache: nil)).max().item(Float.self)
    print("GLM DSA affine 4-bit versus expanded max abs logit error", error)
    #expect(error <= 1e-4)
  }

  @Test func dsaSplitLoadsOnlyOwnedWeightsAndMatchesSerial() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: dir) }
    let data = try JSONSerialization.data(withJSONObject: dsaConfig())
    try data.write(to: dir.appendingPathComponent("config.json"))
    let model = try NativeGlmDSAModel(NativeGlmDSAConfiguration(data: data))
    try populate(model)
    let weights = Dictionary(uniqueKeysWithValues: model.parameters().flattened())
    try MLX.save(arrays: weights, url: dir.appendingPathComponent("model.safetensors"))
    let config = try DistributedQwen3StageConfiguration.load(directory: dir, allowDSA: true)
    let plans = try DistributedQwen3TensorPlanRow1633.make(configuration: config, size: 2)
    #expect(plans.map(\.layerRange) == [0..<2, 2..<3])
    let manifest = try DistributedPipelineModelManifest.load(directory: dir, configuration: config)
    let shards = try plans.map { try #require(makeDistributedDecoderShard(configuration: config, plan: $0) as? DistributedGlmDSAShard) }
    let bytes = try shards.map { try $0.loadWeights(manifest: manifest) }
    #expect(bytes.reduce(0, +) == weights.values.reduce(0) { $0 + $1.nbytes })
    let ids = MLXArray([Int32(1), 4, 2, 6, 3], [1, 5])
    let intermediate = shards[0].localForward(shards[0].embed(ids), caches: shards[0].newCaches())
    let final = shards[1].localForward(intermediate, caches: shards[1].newCaches())
    #expect(abs(shards[0].logits(final) - model(ids, cache: nil)).max().item(Float.self) == 0)
  }
}
