// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 1633 source suite: the tensor-parallel plan, its fail-closed divisibility checks, tensor
/// slicing (including packed quantized weights) and the block math. The partial sums of every
/// rank's shard reproduce row 1113's full Qwen3 block over a prefill and a cached decode step.
/// The reduction here is an in-process sum; the two-process ring run is `orvlet-engine mlx-tp-generate`.
@Suite struct DistributedMLXTensorParallelRow1633Tests {
  private static func configuration(heads: Int = 4, kvHeads: Int = 2, intermediate: Int = 128,
    quantization: DistributedQwen3StageConfiguration.Quantization? = nil) -> DistributedQwen3StageConfiguration {
    DistributedQwen3StageConfiguration(hiddenSize: 64, hiddenLayers: 2, intermediateSize: intermediate, attentionHeads: heads,
      kvHeads: kvHeads, headDim: 16, vocabularySize: 32, maxPositionEmbeddings: 512, rmsNormEps: 1e-6, ropeTheta: 1_000_000,
      ropeScaling: nil, tieWordEmbeddings: true, quantization: quantization)
  }

  @Test func planSplitsHeadsKVHeadsAndIntermediateContiguously() throws {
    let plans = try DistributedQwen3TensorPlanRow1633.make(configuration: Self.configuration(), size: 2)
    #expect(plans.count == 2)
    #expect(plans[0].heads == 0..<2 && plans[1].heads == 2..<4)
    #expect(plans[0].kvHeads == 0..<1 && plans[1].kvHeads == 1..<2)
    #expect(plans[0].intermediate == 0..<64 && plans[1].intermediate == 64..<128)
    // Qwen3-0.6B's shape: 16 heads, 8 key/value heads, 3072 intermediate.
    let qwen = DistributedQwen3StageConfiguration(hiddenSize: 1024, hiddenLayers: 28, intermediateSize: 3072, attentionHeads: 16,
      kvHeads: 8, headDim: 128, vocabularySize: 151_936, maxPositionEmbeddings: 40960, rmsNormEps: 1e-6, ropeTheta: 1_000_000,
      ropeScaling: nil, tieWordEmbeddings: true, quantization: .init(groupSize: 64, bits: 4, mode: .affine))
    let qwenPlans = try DistributedQwen3TensorPlanRow1633.make(configuration: qwen, size: 2)
    #expect(qwenPlans[1].heads == 8..<16 && qwenPlans[1].kvHeads == 4..<8 && qwenPlans[1].intermediate == 1536..<3072)
  }

  @Test func planFailsClosedOnShapesThatDoNotDivide() {
    #expect(throws: CoreFailure.self) { try DistributedQwen3TensorPlanRow1633.make(configuration: Self.configuration(), size: 1) }
    #expect(throws: CoreFailure.self) {
      try DistributedQwen3TensorPlanRow1633.make(configuration: Self.configuration(heads: 6, kvHeads: 3), size: 2)
    }
    #expect(throws: CoreFailure.self) {
      try DistributedQwen3TensorPlanRow1633.make(configuration: Self.configuration(intermediate: 130), size: 4)
    }
    // o_proj's input slice (4 heads × 16 / 2 = 32) is narrower than a 64-wide quantization group.
    #expect(throws: CoreFailure.self) {
      try DistributedQwen3TensorPlanRow1633.make(configuration: Self.configuration(quantization: .init(groupSize: 64, bits: 4, mode: .affine)), size: 2)
    }
  }

  @Test func placementTextBindsEveryRankRangeAndTheManifest() throws {
    let plans = try DistributedQwen3TensorPlanRow1633.make(configuration: Self.configuration(), size: 2)
    let text = DistributedQwen3TensorPlanRow1633.placementText(plans, manifestDigest: "abc")
    #expect(text.hasPrefix("row1633-megatron-tp-v1|abc|2|reduce=float32"))
    #expect(text.contains("|1:h2-4:kv1-2:i64-128"))
    #expect(text != DistributedQwen3TensorPlanRow1633.placementText(plans, manifestDigest: "abd"))
  }

  @Test func splitClassifiesColumnRowAndReplicatedTensors() {
    typealias Plan = DistributedQwen3TensorPlanRow1633
    for name in ["layers.3.self_attn.q_proj.weight", "layers.3.self_attn.k_proj.scales", "layers.0.self_attn.v_proj.biases",
                 "layers.1.mlp.gate_proj.weight", "layers.1.mlp.up_proj.weight"] {
      #expect(Plan.split(forLocalName: name) == .outputs)
    }
    for name in ["layers.3.self_attn.o_proj.weight", "layers.1.mlp.down_proj.scales"] { #expect(Plan.split(forLocalName: name) == .inputs) }
    for name in ["layers.3.self_attn.q_norm.weight", "layers.3.self_attn.k_norm.weight", "layers.1.input_layernorm.weight",
                 "layers.1.post_attention_layernorm.weight"] {
      #expect(Plan.split(forLocalName: name) == .replicated)
    }
  }

  @Test func shardCopiesExactlyTheOwnedSlice() throws {
    let plans = try DistributedQwen3TensorPlanRow1633.make(configuration: Self.configuration(), size: 2)
    let full = MLXArray(0..<Int32(24)).reshaped(4, 6)
    let rows = try plans[1].shard(full, split: .outputs)
    let columns = try plans[1].shard(full, split: .inputs)
    #expect(rows.shape == [2, 6] && arrayEqual(rows, full[2..<4]).item(Bool.self))
    #expect(columns.shape == [4, 3] && arrayEqual(columns, full[0..., 3..<6]).item(Bool.self))
    #expect(throws: CoreFailure.self) { try plans[0].shard(MLXArray(0..<Int32(15)).reshaped(3, 5), split: .outputs) }
  }

  /// Builds a full row 1113 block with random weights and the matching shards, then checks that the
  /// in-process sum of every rank's partials reproduces the block over prefill and one decode step.
  private func blockEquivalence(size: Int, quantized: Bool) throws -> Float {
    MLXRandom.seed(1633)
    let quantization: DistributedQwen3StageConfiguration.Quantization? = quantized ? .init(groupSize: 32, bits: 4, mode: .affine) : nil
    let args = Self.configuration(quantization: quantization)
    let full = DistributedQwen3Block(args)
    // RMSNorm weights start at one; perturb them so replication is actually exercised.
    var perturbed: [String: MLXArray] = [:]
    for (name, value) in full.parameters().flattened() where name.hasSuffix("norm.weight") {
      perturbed[name] = value + MLXRandom.uniform(low: -0.5, high: 0.5, value.shape)
    }
    try full.update(parameters: ModuleParameters.unflattened(perturbed), verify: [])
    if quantized { quantize(model: full) { _, _ in (32, 4, .affine) } }
    eval(full)
    let plans = try DistributedQwen3TensorPlanRow1633.make(configuration: args, size: size)
    let parameters = full.parameters().flattened()
    var shards: [DistributedQwen3TensorBlockRow1633] = []
    for plan in plans {
      let shard = DistributedQwen3TensorBlockRow1633(args, plan: plan)
      var weights: [String: MLXArray] = [:]
      for (name, value) in parameters {
        weights[name] = try plan.shard(value, split: DistributedQwen3TensorPlanRow1633.split(forLocalName: "layers.0." + name))
      }
      if quantized { quantize(model: shard) { path, _ in weights["\(path).scales"] != nil ? (32, 4, .affine) : nil } }
      try shard.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
      eval(shard)
      shards.append(shard)
    }
    let fullCache = KVCacheSimple()
    let shardCaches = shards.map { _ in KVCacheSimple() }
    var difference: Float = 0
    for length in [5, 1] {
      let x = MLXRandom.normal([1, length, args.hiddenSize])
      let mask = createAttentionMask(h: x, cache: fullCache)
      let expected = full(x, mask: mask, cache: fullCache)
      // Each rank's partial once per step (each call appends to that rank's own KV cache).
      var attention = shards[0].attention.partial(shards[0].inputLayerNorm(x), mask: mask, cache: shardCaches[0])
      for index in 1..<shards.count {
        attention = attention + shards[index].attention.partial(shards[index].inputLayerNorm(x), mask: mask, cache: shardCaches[index])
      }
      #expect(attention.dtype == .float32)
      let h = x + attention.asType(x.dtype)
      var mlp = shards[0].mlp.partial(shards[0].postAttentionLayerNorm(h))
      for index in 1..<shards.count { mlp = mlp + shards[index].mlp.partial(shards[index].postAttentionLayerNorm(h)) }
      #expect(mlp.dtype == .float32)
      let actual = h + mlp.asType(h.dtype)
      #expect(actual.shape == expected.shape)
      difference = max(difference, abs(actual - expected).max().item(Float.self) / max(abs(expected).max().item(Float.self), 1e-6))
    }
    #expect(shardCaches.allSatisfy { $0.offset == 6 } && fullCache.offset == 6)
    print("row1633 random block size \(size) quantized \(quantized): relative difference \(difference)")
    return difference
  }

  /// The kernel floor: the same float32 matrix product evaluated whole and as two column halves.
  /// Any difference is the GPU matmul kernel's shape-dependent arithmetic, not the shard plan.
  @Test func splitMatmulKernelFloor() {
    MLXRandom.seed(7)
    let x = MLXRandom.normal([5, 64])
    let w = MLXRandom.normal([64, 128])
    let whole = matmul(x, w)
    let halves = concatenated([matmul(x, w[0..., 0..<64]), matmul(x, w[0..., 64..<128])], axis: 1)
    let rows = matmul(x[0..., 0..<32], w[0..<32]) + matmul(x[0..., 32..<64], w[32..<64])
    let cpu = Device.withDefaultDevice(.cpu) { matmul(x, w) }
    func relative(_ a: MLXArray, _ b: MLXArray) -> Float { abs(a - b).max().item(Float.self) / abs(b).max().item(Float.self) }
    print("row1633 kernel floor: columns \(relative(halves, whole)) rows \(relative(rows, whole)) gpu-vs-cpu \(relative(whole, cpu)) rows-vs-cpu \(relative(rows, cpu))")
    // Splitting the reduction (row-parallel) only reorders a float32 sum.
    #expect(relative(rows, whole) < 1e-5)
    // On this GPU the float32 matmul itself is ~1e-3 from a CPU evaluation (2026-10-20, M5 Max:
    // 8.4e-4), and kernel choice depends on the output width, so column slices are bounded by that.
    #expect(relative(halves, whole) <= max(2 * relative(whole, cpu), 1e-5))
  }

  @Test func shardPartialsReproduceTheFullBlock() throws {
    // Bounded by the GPU float32 matmul floor above (narrow per-rank k/v widths pick other kernels).
    #expect(try blockEquivalence(size: 2, quantized: false) < 2e-3)
  }

  @Test func shardPartialsReproduceTheFullBlockWithPackedQuantizedSlices() throws {
    #expect(try blockEquivalence(size: 2, quantized: true) < 2e-3)
  }

  /// Real-checkpoint check, run only where the owner's Qwen3-0.6B bf16 copy exists: layer 0 of the
  /// real model, full block versus the sum of two shards' partials, in bf16. Reports how far the
  /// tensor-parallel block is from the single-process block and from a float32 evaluation of it.
  @Test func realQwen3LayerZeroShardsStayWithinBF16Rounding() throws {
    let directory = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(".orvlet/models/mlx-community--Qwen3-0.6B-bf16")
    guard FileManager.default.fileExists(atPath: directory.appendingPathComponent("config.json").path) else { return }
    let args = try DistributedQwen3StageConfiguration.load(directory: directory)
    let manifest = try DistributedPipelineModelManifest.load(directory: directory, configuration: args)
    let url = manifest.directory.appendingPathComponent(manifest.files[0].name)
    let selection = try NativeSafetensorsSlice.load(url: url, names: [], prefixes: ["model.layers.0.", "model.embed_tokens."], device: .gpu)
    var layer: [String: MLXArray] = [:]
    for (name, value) in selection.arrays where name.hasPrefix("model.layers.0.") { layer[String(name.dropFirst("model.layers.0.".count))] = value }
    let full = DistributedQwen3Block(args)
    try full.update(parameters: ModuleParameters.unflattened(layer), verify: [.all])
    let wide = DistributedQwen3Block(args)
    try wide.update(parameters: ModuleParameters.unflattened(layer.mapValues { $0.asType(.float32) }), verify: [.all])
    let plans = try DistributedQwen3TensorPlanRow1633.make(configuration: args, size: 2)
    let shards = try plans.map { plan -> DistributedQwen3TensorBlockRow1633 in
      let shard = DistributedQwen3TensorBlockRow1633(args, plan: plan)
      var weights: [String: MLXArray] = [:]
      for (name, value) in layer { weights[name] = try plan.shard(value, split: DistributedQwen3TensorPlanRow1633.split(forLocalName: "layers.0." + name)) }
      try shard.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
      return shard
    }
    let embedding = selection.arrays["model.embed_tokens.weight"]!
    let x = embedding[MLXArray([Int32(151644), 872, 198, 785, 2326, 6028, 7987, 304, 825, 2805, 11652, 13])][.newAxis, .ellipsis]
    let mask = createAttentionMask(h: x, cache: nil as KVCache?)
    let single = full.attention(full.inputLayerNorm(x), mask: mask, cache: nil)
    let exact = wide.attention(wide.inputLayerNorm(x.asType(.float32)), mask: mask, cache: nil)
    let parts = shards.map { $0.attention.partial($0.inputLayerNorm(x), mask: mask, cache: nil) }
    let tensor = (parts[0] + parts[1]).asType(.bfloat16)
    let ulp = abs(single.asType(.float32)).max().item(Float.self) / 128
    let tensorToSingle = abs(tensor.asType(.float32) - single.asType(.float32)).max().item(Float.self)
    let singleToExact = abs(single.asType(.float32) - exact).max().item(Float.self)
    let tensorToExact = abs(tensor.asType(.float32) - exact).max().item(Float.self)
    print("row1633 real layer0 attention: |tp-single| \(tensorToSingle) |single-f32| \(singleToExact) |tp-f32| \(tensorToExact) maxULP≈\(ulp)")
    let mlpSingle = full.mlp(full.postAttentionLayerNorm(x))
    let mlpExact = wide.mlp(wide.postAttentionLayerNorm(x.asType(.float32)))
    let mlpParts = shards.map { $0.mlp.partial($0.postAttentionLayerNorm(x)) }
    let mlpTensor = (mlpParts[0] + mlpParts[1]).asType(.bfloat16)
    let mlpTensorToSingle = abs(mlpTensor.asType(.float32) - mlpSingle.asType(.float32)).max().item(Float.self)
    let mlpSingleToExact = abs(mlpSingle.asType(.float32) - mlpExact).max().item(Float.self)
    let mlpTensorToExact = abs(mlpTensor.asType(.float32) - mlpExact).max().item(Float.self)
    print("row1633 real layer0 mlp: |tp-single| \(mlpTensorToSingle) |single-f32| \(mlpSingleToExact) |tp-f32| \(mlpTensorToExact)")
    // The tensor-parallel block is no further from the float32 evaluation than the single-process
    // bf16 block is (plus one bf16 rounding of the result).
    #expect(tensorToExact <= singleToExact * 2 + ulp)
    #expect(mlpTensorToExact <= mlpSingleToExact * 2 + abs(mlpSingle.asType(.float32)).max().item(Float.self) / 128)
  }

  /// Whole real model, in process: two shards loaded through the row 1633 loader, partials summed
  /// in rank order, versus row 1113's full single stage, over prefill and decode steps.
  @Test func realQwen3WholeModelShardsMatchTheSingleStage() throws {
    let directory = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(".orvlet/models/mlx-community--Qwen3-0.6B-bf16")
    guard FileManager.default.fileExists(atPath: directory.appendingPathComponent("config.json").path) else { return }
    let args = try DistributedQwen3StageConfiguration.load(directory: directory)
    let manifest = try DistributedPipelineModelManifest.load(directory: directory, configuration: args)
    let single = try DistributedQwen3Stage(configuration: args, firstLayer: 0, endLayerExclusive: args.hiddenLayers, coordinator: true)
    try single.loadWeights(manifest: manifest)
    let plans = try DistributedQwen3TensorPlanRow1633.make(configuration: args, size: 2)
    let shards = plans.map { DistributedQwen3TensorShardRow1633(configuration: args, plan: $0) }
    for shard in shards { try shard.loadWeights(manifest: manifest) }
    let singleCaches = single.newCaches()
    let shardCaches = shards.map { $0.newCaches() }
    var tokens: [Int32] = [151644, 872, 198, 785, 2326, 6028, 7987, 304, 825, 2805, 11652, 13]
    var worst: Float = 0
    var sameTokens = true
    for _ in 0..<8 {
      let embedded = single.embed(MLXArray(tokens)[.newAxis, .ellipsis])
      let expected = single.logits(single(embedded, caches: singleCaches)[0..., (-1)..., 0...])[0, -1, 0...].asType(.float32)
      var x = shards[0].embed(MLXArray(tokens)[.newAxis, .ellipsis])
      let mask = createAttentionMask(h: x, cache: shardCaches[0].first)
      for index in 0..<args.hiddenLayers {
        var attention = MLXArray.zeros(x.shape, dtype: .float32)
        for (rank, shard) in shards.enumerated() {
          let layer = shard.layers[index]
          attention = attention + layer.attention.partial(layer.inputLayerNorm(x), mask: mask, cache: shardCaches[rank][index])
        }
        let h = x + attention.asType(x.dtype)
        var mlp = MLXArray.zeros(h.shape, dtype: .float32)
        for shard in shards { mlp = mlp + shard.layers[index].mlp.partial(shard.layers[index].postAttentionLayerNorm(h)) }
        x = h + mlp.asType(h.dtype)
      }
      let actual = shards[0].logits(x[0..., (-1)..., 0...])[0, -1, 0...].asType(.float32)
      let difference = abs(actual - expected).max().item(Float.self)
      worst = max(worst, difference)
      print("row1633 real whole-model step: logit difference \(difference), argmax single \(argMax(expected).item(Int.self)) tp \(argMax(actual).item(Int.self))")
      sameTokens = sameTokens && argMax(expected).item(Int.self) == argMax(actual).item(Int.self)
      tokens = [Int32(argMax(expected).item(Int.self))]
    }
    // Layer 0 is bit-identical in attention and within one bf16 ulp in the MLP (test above); over
    // 28 layers those rare one-ulp roundings grow to ~0.2 logits (2026-10-20: 0.17–0.22).
    #expect(sameTokens)
    #expect(worst <= 0.5)
  }

  @Test func eachShardHoldsOnlyItsShareOfTheBlock() throws {
    let args = Self.configuration()
    let plans = try DistributedQwen3TensorPlanRow1633.make(configuration: args, size: 2)
    let full = DistributedQwen3Block(args)
    let shard = DistributedQwen3TensorBlockRow1633(args, plan: plans[0])
    let fullShapes = Dictionary(uniqueKeysWithValues: full.parameters().flattened().map { ($0.0, $0.1.shape) })
    let shardShapes = Dictionary(uniqueKeysWithValues: shard.parameters().flattened().map { ($0.0, $0.1.shape) })
    #expect(Set(fullShapes.keys) == Set(shardShapes.keys))
    #expect(shardShapes["self_attn.q_proj.weight"] == [32, 64] && fullShapes["self_attn.q_proj.weight"] == [64, 64])
    #expect(shardShapes["self_attn.k_proj.weight"] == [16, 64])
    #expect(shardShapes["self_attn.o_proj.weight"] == [64, 32])
    #expect(shardShapes["mlp.down_proj.weight"] == [64, 64] && fullShapes["mlp.down_proj.weight"] == [64, 128])
    #expect(shardShapes["input_layernorm.weight"] == [64])
  }
}
