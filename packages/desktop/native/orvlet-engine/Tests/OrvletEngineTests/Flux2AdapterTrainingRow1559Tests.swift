// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXNN
import Testing

@testable import OrvletEngine

/// specs/diffusion-adapter-training-row-1559.md, "Second supported base: FLUX.2 Klein": artifact
/// admission by family, the flow-matching objective, the sigma policy, the merge round trip through the
/// engine loader and the LoRA-aware split-K projection. The real 4B run is the receipt's CLI acceptance.
@Suite(.serialized) struct Flux2AdapterTrainingRow1559Tests {
  init() { MetalLibraryAnchor.register }

  func temporaryFolder() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-flux2-train-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  let fingerprint = String(repeating: "cd", count: 32)

  func kleinBase(_ folder: URL) -> DiffusionAdapterBaseRow1559 {
    DiffusionAdapterBaseRow1559(folder: folder, fingerprint: fingerprint, family: .flux2Klein, isDistilled: true)
  }

  /// Writes an adapter with the given tensors and metadata overrides.
  func write(
    _ tensors: [String: MLXArray], to url: URL, metadata overrides: [String: String?] = [:]
  ) throws {
    var metadata = [
      "orvlet.format": DiffusionAdapterArtifactRow1559.format,
      "orvlet.version": DiffusionAdapterArtifactRow1559.version,
      "orvlet.family": "flux2-klein", "orvlet.mode": "caption", "orvlet.rank": "2", "orvlet.alpha": "4",
      "orvlet.base_fingerprint": fingerprint, "orvlet.dataset_license": "CC0", "orvlet.settings_sha256": "00",
    ]
    for (key, value) in overrides { metadata[key] = value }
    try DiffusionAdapterTrainerRow1559.safetensorsData(tensors: tensors, metadata: metadata).write(to: url)
  }

  func pair(_ layer: String, outputs: Int = 6, inputs: Int = 5, rank: Int = 2, prefix: String = "transformer.")
    -> [String: MLXArray] {
    [
      "\(prefix)\(layer).lora_A.weight": MLXRandom.normal([rank, inputs], key: MLXRandom.key(1)),
      "\(prefix)\(layer).lora_B.weight": MLXRandom.normal([outputs, rank], key: MLXRandom.key(2)),
      "\(prefix)\(layer).alpha": MLXArray([Float(4)]),
    ]
  }

  // MARK: Admission

  @Test func attentionProjectionTableCoversDoubleAndSingleBlocksOnly() {
    let accepted = [
      "transformer.transformer_blocks.0.attn.to_q", "transformer.transformer_blocks.4.attn.to_out.0",
      "transformer.transformer_blocks.1.attn.add_k_proj", "transformer.transformer_blocks.2.attn.to_add_out",
      "transformer.single_transformer_blocks.19.attn.to_qkv_mlp_proj",
      "transformer.single_transformer_blocks.3.attn.to_out.0",
    ]
    for layer in accepted {
      #expect(DiffusionAdapterArtifactRow1559.isAttentionProjection(layer, family: .flux2Klein), "\(layer)")
    }
    let refused = [
      "transformer.transformer_blocks.0.ff.linear_in", "transformer.transformer_blocks.0.ff_context.linear_out",
      "transformer.single_transformer_blocks.0.attn.to_q", "transformer.transformer_blocks.0.attn.to_out",
      "transformer.transformer_blocks.x.attn.to_q", "transformer.x_embedder", "transformer.proj_out",
      "transformer.double_stream_modulation_img.linear", "transformer.transformer_blocks.0.attn.norm_q",
      "text_encoder.model.layers.0.self_attn.q_proj", "transformer.transformer_blocks.0.attn.to_q.extra",
    ]
    for layer in refused {
      #expect(!DiffusionAdapterArtifactRow1559.isAttentionProjection(layer, family: .flux2Klein), "\(layer)")
    }
    #expect(DiffusionAdapterArtifactRow1559.isAttentionProjection("unet.down.0.attn1.to_q", family: .stableDiffusion))
    #expect(!DiffusionAdapterArtifactRow1559.isAttentionProjection("transformer.transformer_blocks.0.attn.to_q", family: .stableDiffusion))
  }

  @Test func kleinArtifactIsAdmittedAndForeignArtifactsAreRefused() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    let base = kleinBase(folder)
    var tensors = pair("transformer_blocks.0.attn.to_q")
    tensors.merge(pair("single_transformer_blocks.1.attn.to_out.0")) { first, _ in first }
    let good = folder.appendingPathComponent("good.safetensors")
    try write(tensors, to: good)
    let header = try DiffusionAdapterArtifactRow1559.validate(good, base: base)
    #expect(header.rank == 2 && header.alpha == 4 && header.mode == .caption)

    func refused(_ name: String, tensors: [String: MLXArray], metadata: [String: String?] = [:], contains text: String,
      base: DiffusionAdapterBaseRow1559? = nil) throws {
      let file = folder.appendingPathComponent(name)
      try write(tensors, to: file, metadata: metadata)
      do {
        try DiffusionAdapterArtifactRow1559.validate(file, base: base ?? self.kleinBase(folder))
        Issue.record("\(name) should be refused")
      } catch let failure as CoreFailure {
        #expect(failure.message.contains(text), "\(name): \(failure.message)")
      }
    }
    // A Stable Diffusion adapter (no family key) on a Klein base, and a Klein adapter on a UNet base.
    try refused("sd.safetensors", tensors: pair("down_blocks.0.attn1.to_q", prefix: "unet."), metadata: ["orvlet.family": nil],
      contains: "stable-diffusion model")
    try refused("klein-on-sd.safetensors", tensors: tensors, contains: "flux2-klein model",
      base: DiffusionAdapterBaseRow1559(folder: folder, fingerprint: fingerprint))
    try refused("other-base.safetensors", tensors: tensors,
      metadata: ["orvlet.base_fingerprint": String(repeating: "00", count: 32)], contains: "different base model")
    try refused("unet-tensor.safetensors", tensors: pair("down_blocks.0.attn1.to_q", prefix: "unet."), contains: "outside the transformer")
    try refused("feed-forward.safetensors", tensors: pair("transformer_blocks.0.ff.linear_in"), contains: "not an attention projection")
    try refused("text-encoder.safetensors", tensors: pair("model.layers.0.self_attn.q_proj", prefix: "text_encoder."),
      contains: "outside the transformer")
    try refused("version2.safetensors", tensors: tensors, metadata: ["orvlet.version": "2"], contains: "version 2")
    try refused("no-format.safetensors", tensors: tensors, metadata: ["orvlet.format": nil], contains: "is not an orvlet-diffusion-lora")
    var incomplete = pair("transformer_blocks.0.attn.to_k")
    incomplete["transformer.transformer_blocks.0.attn.to_k.lora_B.weight"] = nil
    try refused("incomplete.safetensors", tensors: incomplete, contains: "incomplete")
    var rank = pair("transformer_blocks.0.attn.to_k", rank: 3)
    rank["transformer.transformer_blocks.0.attn.to_k.alpha"] = MLXArray([Float(4)])
    try refused("wrong-rank.safetensors", tensors: rank, contains: "unexpected dtype or rank")
  }

  @Test func kleinCommandSettingsRefusePairedEditAndUseKleinPreviewDefaults() throws {
    do {
      _ = try EngineDiffusionAdapterCommandRow1559.settings([:], mode: .pairedEdit, family: .flux2Klein, distilled: true)
      Issue.record("paired-edit must be refused for Klein")
    } catch let failure as CoreFailure {
      #expect(failure.code == "unavailable_capability" && failure.message.contains("caption mode only"))
    }
    let distilled = try EngineDiffusionAdapterCommandRow1559.settings([:], mode: .caption, family: .flux2Klein, distilled: true)
    #expect(distilled.previewSteps == 4 && distilled.guidance == 0)
    let base = try EngineDiffusionAdapterCommandRow1559.settings([:], mode: .caption, family: .flux2Klein, distilled: false)
    #expect(base.previewSteps == 28 && base.guidance == 4)
    let overridden = try EngineDiffusionAdapterCommandRow1559.settings(
      ["--preview-steps": "6", "--guidance": "2"], mode: .caption, family: .flux2Klein, distilled: false)
    #expect(overridden.previewSteps == 6 && overridden.guidance == 2)
    let stable = try EngineDiffusionAdapterCommandRow1559.settings([:], mode: .caption)
    #expect(stable.previewSteps == 20 && stable.guidance == 7.5)
  }

  // MARK: Objective and sigmas

  @Test func flowObjectiveTargetsTheVelocityTheInferenceLoopIntegrates() {
    let clean = MLXRandom.normal([1, 4, 8], key: MLXRandom.key(3))
    let noise = MLXRandom.normal([1, 4, 8], key: MLXRandom.key(4))
    for sigma: Float in [0.25, 0.6, 1] {
      let made = Flux2AdapterObjectiveRow1559.example(sigma: sigma, clean: clean, noise: noise)
      // One exact Euler step from sigma to 0 (the inference update) lands on the clean latent.
      let landed = made.noisy + (0 - sigma) * made.target
      #expect(abs(landed - clean).max().item(Float.self) < 1e-5)
    }
    let pure = Flux2AdapterObjectiveRow1559.example(sigma: 1, clean: clean, noise: noise)
    #expect(abs(pure.noisy - noise).max().item(Float.self) == 0)
  }

  @Test func sigmaPolicyTrainsDistilledCheckpointsOnTheirOwnScheduleOnly() throws {
    let configuration: [String: Any] = [
      "_class_name": "FlowMatchEulerDiscreteScheduler", "use_dynamic_shifting": true, "time_shift_type": "exponential",
      "use_beta_sigmas": false, "use_exponential_sigmas": false, "use_karras_sigmas": false, "invert_sigmas": false,
      "stochastic_sampling": false,
    ]
    var distilled = try Flux2AdapterSigmaPolicyRow1559(distilled: true, previewSteps: 4, imageTokens: 256, schedulerConfiguration: configuration)
    let schedule = try Flux2KleinScheduleRow1414(steps: 4, imageTokens: 256, configuration: configuration)
    #expect(distilled.discrete == Array(schedule.sigmas.dropLast()))
    #expect(distilled.evaluationSigmas == Array(schedule.sigmas.dropLast()))
    var generator = DiffusionAdapterGeneratorRow1559(seed: 9)
    let drawn = (0 ..< 64).map { _ in distilled.sample(&generator) }
    #expect(Set(drawn).isSubset(of: Set(schedule.sigmas.dropLast())) && Set(drawn).count > 1)

    var continuous = try Flux2AdapterSigmaPolicyRow1559(distilled: false, previewSteps: 28, imageTokens: 256, schedulerConfiguration: configuration)
    #expect(continuous.discrete == nil && continuous.evaluationSigmas.count == 5)
    #expect(continuous.evaluationSigmas == continuous.evaluationSigmas.sorted())
    let samples = (0 ..< 200).map { _ in continuous.sample(&generator) }
    #expect(samples.allSatisfy { $0 > 0 && $0 < 1 } && Set(samples).count > 50)
    // The shift only raises sigma (mu > 0), exactly as the inference schedule does.
    #expect(Flux2AdapterSigmaPolicyRow1559.shift(0.5, mu: 1.2) > 0.5)
  }

  @Test func vaeNormalizationIsTheInverseOfTheDecodersDenormalization() {
    let tokens = MLXRandom.normal([1, 6, 128], key: MLXRandom.key(8))
    let mean = MLXRandom.normal([128], key: MLXRandom.key(9))
    let variance = abs(MLXRandom.normal([128], key: MLXRandom.key(10))) + 0.5
    let normalized = Flux2KleinVAERow1414.normalize(tokens, mean: mean, variance: variance, epsilon: 1e-4)
    let restored = Flux2KleinVAERow1414.denormalize(normalized, mean: mean, variance: variance, epsilon: 1e-4)
    #expect(abs(restored - tokens).max().item(Float.self) < 1e-4)
  }

  // MARK: Loader round trip

  @Test func exportedKleinTensorsMergeThroughTheEngineLoaderAndUnmatchedTensorsAreRefused() throws {
    let folder = try temporaryFolder()
    defer { try? FileManager.default.removeItem(at: folder) }
    MLXRandom.seed(11)
    // Frozen base projections the adapter wraps, with Klein's real module paths.
    let paths = [
      "transformer_blocks.0.attn.to_q", "transformer_blocks.0.attn.to_out", "transformer_blocks.0.attn.add_k_proj",
      "single_transformer_blocks.2.attn.to_qkv_mlp_proj", "single_transformer_blocks.2.attn.to_out",
    ]
    var bases: [String: Linear] = [:]
    var layers: [(path: String, layer: DiffusionTrainableLoRALinearRow1559)] = []
    for (index, path) in paths.enumerated() {
      let base = Linear(12, 8, bias: false)
      bases[path] = base
      let layer = DiffusionTrainableLoRALinearRow1559(base: base, rank: 3, scale: 2.0 / 3.0, key: MLXRandom.key(UInt64(index) + 40))
      layer.update(parameters: ModuleParameters.unflattened(["lora_b": MLXRandom.normal([3, 8], key: MLXRandom.key(UInt64(index) + 70)) * 0.1]))
      layers.append((path, layer))
    }
    let tensors = Flux2AdapterTrainerRow1559.exportTensors(layers, alpha: 2)
    #expect(tensors.keys.contains("transformer.transformer_blocks.0.attn.to_out.0.lora_A.weight"))
    #expect(tensors.keys.contains("transformer.single_transformer_blocks.2.attn.to_qkv_mlp_proj.lora_B.weight"))
    #expect(tensors.keys.allSatisfy { $0.hasPrefix("transformer.") })
    let file = folder.appendingPathComponent("adapter.safetensors")
    try write(tensors, to: file, metadata: ["orvlet.rank": "3", "orvlet.alpha": "2"])
    try DiffusionAdapterArtifactRow1559.validate(file, base: kleinBase(folder))

    var weights = Dictionary(uniqueKeysWithValues: paths.map { ($0 + ".weight", bases[$0]!.weight) })
    let original = weights
    let resolved = try DiffusionLoRAsV153.resolve([.init(path: file.path, scale: 1)])
    try DiffusionLoRAsV153.merge(into: &weights, loras: resolved, family: .flux2Klein)
    let probe = MLXRandom.normal([2, 12], key: MLXRandom.key(5))
    for (path, layer) in layers {
      let key = path + ".weight"
      let merged = matmul(probe, weights[key]!.T)
      let expected = layer(probe)
      let shift = abs(expected - matmul(probe, original[key]!.T)).max().item(Float.self)
      let error = abs(merged - expected).max().item(Float.self)
      // Two different float32 GEMM paths (adapter forward vs merged weight) differ at ~1e-3 relative to the
      // output on this GPU's matmul units; the adapter's own shift is >20x larger, so a wrong merge (sign,
      // scale, transpose) still fails by a wide margin.
      #expect(shift > 1e-3 && error < 0.05 * shift, "\(path) error \(error) shift \(shift)")
      #expect(abs(weights[key]! - original[key]!).max().item(Float.self) > 0)
    }
    // Scale 0 is the identity: no weight moves.
    var identity = original
    let zero = try DiffusionLoRAsV153.resolve([.init(path: file.path, scale: 0)])
    try DiffusionLoRAsV153.merge(into: &identity, loras: zero, family: .flux2Klein)
    for key in original.keys { #expect(abs(identity[key]! - original[key]!).max().item(Float.self) == 0) }

    // A weight set that lacks one adapted layer must not silently skip its tensors.
    var missing = original
    missing["single_transformer_blocks.2.attn.to_out.weight"] = nil
    #expect(throws: (any Error).self) {
      try DiffusionLoRAsV153.merge(into: &missing, loras: resolved, family: .flux2Klein)
    }
  }

  // MARK: Training layer

  @Test func splitKProjectionKeepsTheAdapterTerm() {
    // The Klein 4B single-stream output at 512 x 512: [1,536, 12,288] x [12,288, 3,072] in bfloat16
    // routes to MLX's NAX split-K kernel, which returned inf/NaN on M5-class GPUs under MLX
    // 0.31.6 (the removed MLXNAXSplitKGuard routed around it). MLX 0.32.3 computes it correctly
    // on the plain path (MLXNAXSplitKGEMMRegressionTests), so the trainable layer must simply
    // stay finite and keep its low-rank term at this shape.
    let (rows, inputs, outputs) = (1_536, 12_288, 3_072)
    let base = Linear(inputs, outputs, bias: false)
    let weight = (MLXRandom.normal([outputs, inputs], key: MLXRandom.key(20)) * 0.01).asType(.bfloat16)
    base.update(parameters: ModuleParameters.unflattened(["weight": weight]))
    let layer = DiffusionTrainableLoRALinearRow1559(base: base, rank: 4, scale: 0.5, key: MLXRandom.key(21))
    layer.update(parameters: ModuleParameters.unflattened(["lora_b": MLXRandom.normal([4, outputs], key: MLXRandom.key(22))]))
    let values = MLXRandom.normal([1, rows, inputs], key: MLXRandom.key(23)).asType(.bfloat16)
    let baseReference = matmul(values.asType(.float32), weight.asType(.float32).T)
    let reference = baseReference + layer.adapterDelta(values)
    let direct = layer(values).asType(.float32)
    let plain = base(values).asType(.float32)
    eval(reference, direct, plain)
    func relative(_ x: MLXArray, _ y: MLXArray) -> Float {
      abs(x - y).max().item(Float.self) / abs(y).max().item(Float.self)
    }
    #expect(direct.sum().item(Float.self).isFinite)
    #expect(relative(direct, reference) < 2e-2)
    // The plain base projection alone matches the fp32 reference at the split-K shape.
    #expect(relative(plain, baseReference) < 2e-2)
    #expect(abs(direct - plain).max().item(Float.self) > 1e-2)
  }

  @Test func installingTheAdapterWrapsEightDoubleAndTwoSingleProjectionsPerBlock() throws {
    let transformer: [String: Any] = [
      "_class_name": "Flux2Transformer2DModel", "in_channels": 128, "out_channels": NSNull(), "num_layers": 5,
      "num_single_layers": 20, "attention_head_dim": 128, "num_attention_heads": 24, "joint_attention_dim": 7_680,
      "axes_dims_rope": [32, 32, 32, 32], "guidance_embeds": false, "mlp_ratio": 3.0, "timestep_guidance_channels": 256,
      "rope_theta": 2_000, "eps": 1e-6, "patch_size": 1,
    ]
    let encoder: [String: Any] = [
      "model_type": "qwen3", "architectures": ["Qwen3ForCausalLM"], "hidden_size": 2_560, "num_hidden_layers": 36,
      "intermediate_size": 9_728, "num_attention_heads": 32, "num_key_value_heads": 8, "head_dim": 128,
      "vocab_size": 151_936, "tie_word_embeddings": true, "rms_norm_eps": 1e-6, "rope_theta": 1_000_000.0,
      "max_position_embeddings": 40_960, "attention_bias": false, "hidden_act": "silu", "use_sliding_window": false,
    ]
    let architecture = try Flux2KleinArchitectureRow1414(transformer: transformer, textEncoder: encoder, isDistilled: true)
    // Weights are lazy random arrays; nothing here evaluates them, so the 4B shape costs no memory.
    let model = Flux2KleinTransformerRow1414(configuration: architecture)
    let layers = model.installAdapterLoRA(rank: 4, scale: 1, seed: 7)
    #expect(layers.count == 5 * 8 + 20 * 2)
    #expect(Set(layers.map(\.path)).count == layers.count)
    #expect(layers.contains { $0.path == "transformer_blocks.4.attn.to_add_out" })
    #expect(layers.contains { $0.path == "single_transformer_blocks.19.attn.to_qkv_mlp_proj" })
    let trainable = model.trainableParameters().flattened()
    #expect(trainable.count == layers.count * 2)
    #expect(trainable.allSatisfy { $0.0.hasSuffix(".lora_a") || $0.0.hasSuffix(".lora_b") })
    let exported = Flux2AdapterTrainerRow1559.exportTensors(layers, alpha: 4)
    #expect(exported.count == layers.count * 3)
    for (path, _) in layers {
      #expect(DiffusionAdapterArtifactRow1559.isAttentionProjection(
        "transformer." + (path.hasSuffix(".to_out") ? path + ".0" : path), family: .flux2Klein), "\(path)")
    }
  }
}
