// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Explicitly enabled synthetic full-model owner qualification; never a release verdict.
@Suite(.serialized)
struct NativeMoEOwnerQualificationRow3247Tests {
  static let enabled = ProcessInfo.processInfo.environment["ORVLET_TEST_SINGLE_SORT_OWNER"] == "1"

  private func root(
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


  private func seed(_ model: Module) throws {
    var weights: [String: MLXArray] = [:]
    // Sort names so fixture values do not depend on parameter enumeration order.
    for (index, entry) in model.parameters().flattened().sorted(by: { $0.0 < $1.0 }).enumerated() {
      let (key, tensor) = entry
      if tensor.dtype == .uint32 {
        let words = (0..<tensor.size).map { UInt32(truncatingIfNeeded: ($0 &* 2_654_435_761) ^ (index &* 40_503)) }
        weights[key] = MLXArray(words, tensor.shape)
      } else {
        let values = (0..<tensor.size).map { Float(sin(Double(index * 7 + $0) * 0.13)) * 0.02 }
        var array = MLXArray(values, tensor.shape)
        if key.hasSuffix("tq2_scales") { array = abs(array) + 0.002 }
        if key.hasSuffix("norm.weight") || key.hasSuffix("layernorm.weight") { array = array + 1 }
        weights[key] = array.asType(tensor.dtype)
      }
    }
    try model.update(parameters: ModuleParameters.unflattened(weights), verify: .all)
    model.train(false)
    eval(model.parameters().flattened().map { $0.1 })
  }

  private func tensor(_ array: MLXArray) -> [String: Any] {
    ["shape": array.shape, "dtype": String(describing: array.dtype),
     "base64": array.asData(access: .copy).data.base64EncodedString()]
  }

  @Test(.enabled(if: NativeMoEOwnerQualificationRow3247Tests.enabled))
  func fullOwnerArm() throws {
    let env = ProcessInfo.processInfo.environment
    let owner = try #require(env["ORVLET_SINGLE_SORT_OWNER"])
    let tokens = try #require(Int(env["ORVLET_SINGLE_SORT_TOKENS"] ?? ""))
    let destination = try #require(env["ORVLET_SINGLE_SORT_RECEIPT"])
    #expect(owner == "glm" || owner == "jangh")
    #expect([32, 65].contains(tokens))
    guard ["glm", "jangh"].contains(owner), [32, 65].contains(tokens) else { return }
    MetalLibraryAnchor.register
    Memory.memoryLimit = 512 * 1024 * 1024
    Memory.cacheLimit = 32 * 1024 * 1024
    let candidate = env["ORVLET_ENGINE_SINGLE_SORT_MOE"] == "1"
    #expect(NativeMoEPrefillPacking.enabled == candidate)
    let forward: (MLXArray, [KVCache]) -> MLXArray
    let newCache: () throws -> [KVCache]
    let module: Module
    let routedLayerCount: Int
    if owner == "glm" {
      let c = try contract(root())
      routedLayerCount = c.routedLayers.count
      let model = try NativeGlm5NextModel(c)
      module = model
      forward = { model($0, cache: $1) }
      newCache = { try model.newCache(parameters: nil) }
    } else {
      let data = try NativeJANGHDecodeTests.contractData(bits: 2)
      let c = try NativeNaiveN05Contract(data: data)
      routedLayerCount = c.routedLayers.filter { $0 }.count
      let banks = try NativeJANGHFormatContract(configuration: data)
      let model = try NativeNaiveN05FlashModel(c, routedFactory: { layer, config in
        try NativeJANGHExperts(contract: banks, layer: layer, config: config)
      })
      module = model
      forward = { model($0, cache: $1) }
      newCache = { try model.newCache(parameters: nil) }
    }
    try #require(routedLayerCount > 0)
    try seed(module)
    let prompt = MLXArray((0..<tokens).map { Int32(($0 * 7 + 3) % 64) }).reshaped(1, tokens)
    eval(prompt)
    let directory = URL(fileURLWithPath: destination)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    // Publish the arm identity first so crashes still have a concrete retained input receipt.
    let identity: [String: Any] = ["owner": owner, "tokens": tokens, "candidate": candidate,
      "fixture": "deterministic-full-model-v2", "accepted": false, "warmups": 2,
      "routedLayerCount": routedLayerCount,
      "mlxMemoryLimitBytes": Memory.memoryLimit, "mlxCacheLimitBytes": Memory.cacheLimit]
    try JSONSerialization.data(withJSONObject: identity, options: [.prettyPrinted, .sortedKeys])
      .write(to: directory.appendingPathComponent("input.json"), options: .atomic)
    do {
      let cache = try newCache()
      let output = forward(prompt, cache)
      let graph = exportToDot([output] + cache.flatMap { $0.state })
      try graph.write(to: directory.appendingPathComponent("prefill.dot"), atomically: true, encoding: .utf8)
      let labels = ["ArgSort", "CustomKernel"]
      func counts(_ dot: String) -> [String: Int] {
        Dictionary(uniqueKeysWithValues: labels.map { label in
          (label, dot.components(separatedBy: "label =\"\(label)\"").count - 1)
        })
      }
      let observed = counts(graph)
      var engagement: [String: Any] = ["observed": observed, "accepted": false,
        "evidence": "MLX DOT topology; not a hardware dispatch counter"]
      if candidate {
        let reference = URL(fileURLWithPath: try #require(env["ORVLET_SINGLE_SORT_REFERENCE_RECEIPT"]))
        let input = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: reference.appendingPathComponent("input.json"))) as? [String: Any])
        try #require(input["fixture"] as? String == "deterministic-full-model-v2")
        try #require(input["owner"] as? String == owner)
        try #require(input["tokens"] as? Int == tokens)
        try #require(input["candidate"] as? Bool == false)
        try #require(input["routedLayerCount"] as? Int == routedLayerCount)
        let previous = counts(try String(contentsOf: reference.appendingPathComponent("prefill.dot"), encoding: .utf8))
        let previousSorts = try #require(previous["ArgSort"])
        let observedSorts = try #require(observed["ArgSort"])
        let previousKernels = try #require(previous["CustomKernel"])
        let observedKernels = try #require(observed["CustomKernel"])
        #expect(previousSorts - observedSorts == routedLayerCount)
        #expect(observedKernels - previousKernels == routedLayerCount)
        engagement["reference"] = previous
      } else {
        #expect(try #require(observed["ArgSort"]) >= 2 * routedLayerCount)
      }
      try JSONSerialization.data(withJSONObject: engagement, options: [.prettyPrinted, .sortedKeys])
        .write(to: directory.appendingPathComponent("engagement.json"), options: .atomic)
      eval(output)
      Stream.gpu.synchronize()
    }
    func run(retain: Bool) throws -> [String: Any] {
      let cache = try newCache()
      Stream.gpu.synchronize()
      let start = DispatchTime.now().uptimeNanoseconds
      var output = forward(prompt, cache)
      eval(output)
      Stream.gpu.synchronize()
      let prefillEnd = DispatchTime.now().uptimeNanoseconds
      #expect(abs(output).max().item(Float.self).isFinite)
      var logits: [[String: Any]] = retain ? [tensor(output)] : []
      var states: [[[[String: Any]]]] = []
      var metadata: [[[String]]] = []
      var offsets: [[Int]] = []
      func capture() {
        guard retain else { return }
        states.append(cache.map { $0.state.map { tensor($0) } })
        metadata.append(cache.map { $0.metaState })
        offsets.append(cache.map { $0.offset })
      }
      capture()
      var generated: [Int32] = []
      var decodeNanoseconds: [UInt64] = []
      for _ in 0..<4 {
        let next = argMax(output[0, -1, 0...]).item(Int32.self)
        generated.append(next)
        Stream.gpu.synchronize()
        let before = DispatchTime.now().uptimeNanoseconds
        output = forward(MLXArray([next]).reshaped(1, 1), cache)
        eval(output)
        Stream.gpu.synchronize()
        decodeNanoseconds.append(DispatchTime.now().uptimeNanoseconds - before)
        #expect(abs(output).max().item(Float.self).isFinite)
        if retain { logits.append(tensor(output)) }
        capture()
      }
      let end = DispatchTime.now().uptimeNanoseconds
      #expect(cache.allSatisfy { $0.offset == tokens + 4 })
      #expect(Memory.peakMemory <= 512 * 1024 * 1024)
      return ["prefillNanoseconds": prefillEnd - start, "decodeNanoseconds": decodeNanoseconds,
        "forwardNanoseconds": prefillEnd - start + decodeNanoseconds.reduce(0, +),
        "wallIncludingReceiptCaptureNanoseconds": end - start, "generatedGreedyIDs": generated,
        "logits": logits, "cacheStates": states, "cacheMetadata": metadata, "cacheOffsets": offsets,
        "activeBytes": Memory.activeMemory, "cacheBytes": Memory.cacheMemory,
        "peakBytes": Memory.peakMemory, "synchronized": true]
    }
    for _ in 0..<2 { _ = try run(retain: false) }
    let measurement = try run(retain: true)
    try JSONSerialization.data(withJSONObject: measurement, options: [.prettyPrinted, .sortedKeys])
      .write(to: directory.appendingPathComponent("result.json"), options: .atomic)
  }
}
