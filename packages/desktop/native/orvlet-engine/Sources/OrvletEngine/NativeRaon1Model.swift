// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Native MLX Swift decoder for the KRAFTON Raon-1 family (Apache-2.0), rows #3340, #3355 and #3389
// (`specs/orvlet-engine-raon1-mini.md`):
// - `raon1_mini` (KRAFTON/Raon-1-mini, 28.8B/4.3B active): 25 layers on a 4-stream Raon_mHC residual,
//   18 Raon Delta Attention (RDA) layers + 7 compressed NoPE gated MLA layers, layer-0 dense SiTU-GLU
//   MLP + 128-expert top-6 sigmoid MoE with 1 shared expert (MXFP8 experts loaded natively as MLX
//   `mxfp8` without dequantizing), untied head, per-request reasoning-effort steering (`NO_THINKING_ALPHA
//   = 0.1` for `none`, `0.0` unsteered for `max`), and 4-stream DFlash2 residual capture.
// - `raon1_nano` (KRAFTON/Raon-1-nano, 3.1B): 24 layers on the same 4-stream Raon_mHC + 18 RDA +
//   6 compressed NoPE gated MLA trunk, dense SiLU-gated MLP, layout-2 per-layer embeddings (PLE), and
//   head tied to the input embedding.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// MARK: - Task-local steering and multi-stream DFlash2 capture

/// Single owner for the active request's resolved Raon activation-steering alpha.
/// Binding via task-local prevents concurrent or back-to-back requests from mutating shared model state.
enum RaonSteeringSelection {
  @TaskLocal static var alpha: Float?

  static func resolveAlpha(for model: any LanguageModel, request: LocalInferenceRequest) throws -> Float? {
    guard let raon = model as? RaonNativeModel, !raon.configuration.steeringLayers.isEmpty else {
      return nil
    }
    let effort: String?
    if let explicit = request.rawReasoningEffort ?? request.reasoningEffort {
      effort = explicit
    } else if request.thinking == false {
      effort = "none"
    } else {
      effort = nil
    }
    return try raon.configuration.steeringCoefficient(effort: effort)
  }

  /// Prompt reuse key suffix binding the resolved steering alpha so cached prefixes from different
  /// reasoning efforts never collide.
  static func keySuffix(alpha: Float?) -> String {
    guard let alpha else { return "" }
    return String(format: "/raon-steer:%.6g", alpha)
  }
}

/// Task-local sink capturing 4-stream post-layer residuals `[B, T, streams, hidden]` for DFlash2.
final class RaonLayerCapture: @unchecked Sendable {
  @TaskLocal static var current: RaonLayerCapture?
  let layerIDs: Set<Int>
  var values: [Int: MLXArray] = [:]

  init(layerIDs: [Int]) {
    self.layerIDs = Set(layerIDs)
  }
}

// MARK: - Direct packed MXFP8 readiness admission

enum RaonDirectPackedAdmission {
  static func isDirectPackedCandidate(family: String, config: [String: Any]) -> Bool {
    guard family.lowercased() == "raon1_mini" else { return false }
    let inner = (config["text_config"] as? [String: Any]) ?? config
    guard let quant = (config["quantization_config"] as? [String: Any])
      ?? (inner["quantization_config"] as? [String: Any]),
      let method = quant["quant_method"] as? String
    else { return false }
    return method.lowercased() == "mxfp8"
  }
}

// MARK: - Configuration

struct RaonNativeConfiguration: Sendable {
  let modelType: String
  let hiddenSize: Int
  let layers: Int
  let heads: Int
  let vocabularySize: Int
  let intermediateSize: Int
  let rmsNormEps: Float
  let mlaLatentNormEps: Float
  let qLoraRank: Int
  let kvLoraRank: Int
  let qkNopeHeadDim: Int
  let qkRopeHeadDim: Int
  let vHeadDim: Int
  let mlaOutputGate: Bool
  let streams: Int
  let postFactor: Float
  let selectorEps: Float
  let rdaHeads: Int
  let rdaHeadDim: Int
  let convKernel: Int
  let gateLowerBound: Float?
  /// Zero-based indices of the RDA (linear attention) layers; every other layer is MLA.
  let rdaLayers: Set<Int>
  let rdaDecayRank: Int
  let perLayerEmbeddingDim: Int
  let tieWordEmbeddings: Bool
  let hiddenAct: String
  let situBeta: Float
  let situLinearBeta: Float
  let firstDenseLayers: Int
  let experts: Int
  let expertsPerToken: Int
  let moeIntermediateSize: Int
  let sharedExperts: Int
  let renormalize: Bool
  let routedScalingFactor: Float
  let steeringLayers: Set<Int>
  let steeringAlpha: [String: Float]
  let steeringDefault: String?
  let maxPositionEmbeddings: Int
  let mxfp8Experts: Bool

  static let supportedModelTypes: Set<String> = ["raon1_nano", "raon1_mini"]

  /// Authoritative thinking-off steering strength from KRAFTON's pinned `modeling_raon1_mini.py`
  /// (`NO_THINKING_ALPHA = 0.1`) and `README.md` when `config.json`'s `none` entry is `<= 0` or omitted.
  static let noThinkingAlpha: Float = 0.1

  var isMini: Bool { modelType == "raon1_mini" }
  var mlaLayerCount: Int { layers - rdaLayers.count }

  func isRDALayer(_ index: Int) -> Bool { rdaLayers.contains(index) }
  func isMoELayer(_ index: Int) -> Bool { experts > 0 && index >= firstDenseLayers }

  static func decode(from data: Data) throws -> RaonNativeConfiguration {
    guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw raonNativeInvalid("Raon config.json is not an object.")
    }
    func int(_ key: String, _ fallback: Int? = nil) throws -> Int {
      if let value = json[key] as? Int { return value }
      if let value = json[key] as? Double, value.rounded() == value { return Int(value) }
      if let fallback { return fallback }
      throw raonNativeInvalid("Raon config.json is missing \(key).")
    }
    func float(_ key: String, _ fallback: Float) -> Float {
      (json[key] as? Double).map(Float.init) ?? (json[key] as? Int).map(Float.init) ?? fallback
    }
    let modelType = json["model_type"] as? String ?? ""
    guard supportedModelTypes.contains(modelType) else {
      throw raonNativeInvalid("Unsupported Raon model_type \(modelType).")
    }
    let layers = try int("num_hidden_layers")
    let headDim = try int("head_dim", 128)
    let rda = json["rda_config"] as? [String: Any] ?? [:]
    let rdaOneBased = (rda["rda_layers"] as? [Int]) ?? []
    let rdaLayers = Set(rdaOneBased.map { $0 - 1 })
    guard rdaLayers.allSatisfy({ (0..<layers).contains($0) }) else {
      throw raonNativeInvalid("Raon rda_layers must name 1-based decoder layers.")
    }
    if let mlaOneBased = rda["mla_layers"] as? [Int] {
      let mlaLayers = Set(mlaOneBased.map { $0 - 1 })
      guard mlaLayers.isDisjoint(with: rdaLayers),
        mlaLayers.count + rdaLayers.count == layers,
        mlaLayers.allSatisfy({ (0..<layers).contains($0) })
      else {
        throw raonNativeInvalid("Raon rda_layers and mla_layers must partition 1...\(layers).")
      }
    }
    let steering = json["reasoning_effort_steering"] as? [String: Any]
    var alpha: [String: Float] = [:]
    for (key, value) in steering?["alpha"] as? [String: Any] ?? [:] {
      if let number = value as? Double { alpha[key] = Float(number) }
      else if let number = value as? Int { alpha[key] = Float(number) }
    }
    if let defaultEffort = steering?["default"] as? String, defaultEffort.lowercased() == "none" {
      throw raonNativeInvalid("Raon reasoning_effort_steering default cannot be none.")
    }
    let quantization = json["quantization_config"] as? [String: Any]
    let mxfp8 = (quantization?["quant_method"] as? String)?.lowercased() == "mxfp8"
      && (quantization?["dequantize"] as? Bool) != true
    let hiddenAct = json["hidden_act"] as? String ?? "silu"
    guard hiddenAct == "silu" || hiddenAct == "situ" else {
      throw raonNativeInvalid("Raon hidden_act must be silu or situ.")
    }
    let config = RaonNativeConfiguration(
      modelType: modelType,
      hiddenSize: try int("hidden_size"),
      layers: layers,
      heads: try int("num_attention_heads"),
      vocabularySize: try int("vocab_size"),
      intermediateSize: try int("intermediate_size"),
      rmsNormEps: float("rms_norm_eps", modelType == "raon1_mini" ? 1e-5 : 1e-6),
      mlaLatentNormEps: float("mla_latent_norm_eps", 1e-6),
      qLoraRank: try int("q_lora_rank"),
      kvLoraRank: try int("kv_lora_rank"),
      qkNopeHeadDim: try int("qk_nope_head_dim"),
      qkRopeHeadDim: try int("qk_rope_head_dim"),
      vHeadDim: try int("v_head_dim"),
      mlaOutputGate: json["mla_use_output_gate"] as? Bool ?? true,
      streams: try int("raon_mhc_streams", 4),
      postFactor: float("raon_mhc_post_factor", 2),
      selectorEps: float("raon_mhc_selector_eps", 1e-5),
      rdaHeads: try (rda["num_heads"] as? Int) ?? int("num_attention_heads"),
      rdaHeadDim: (rda["head_dim"] as? Int) ?? headDim,
      convKernel: (rda["conv_kernel_size"] as? Int) ?? 4,
      gateLowerBound: rda.keys.contains("gate_lower_bound")
        ? ((rda["gate_lower_bound"] as? Double).map(Float.init)
          ?? (rda["gate_lower_bound"] as? Int).map(Float.init))
        : -5,
      rdaLayers: rdaLayers,
      rdaDecayRank: try int("rda_decay_rank", 128),
      perLayerEmbeddingDim: try int("per_layer_embedding_dim", 0),
      tieWordEmbeddings: json["tie_word_embeddings"] as? Bool ?? (modelType == "raon1_nano"),
      hiddenAct: hiddenAct,
      situBeta: float("activation_situ_beta", 4),
      situLinearBeta: float("activation_situ_linear_beta", 25),
      firstDenseLayers: try int("first_k_dense_replace", 0),
      experts: try int("num_experts", 0),
      expertsPerToken: try int("num_experts_per_token", 0),
      moeIntermediateSize: try int("moe_intermediate_size", 0),
      sharedExperts: try int("num_shared_experts", 0),
      renormalize: json["moe_renormalize"] as? Bool ?? true,
      routedScalingFactor: float("routed_scaling_factor", 1),
      steeringLayers: Set((steering?["layers"] as? [Int]) ?? []),
      steeringAlpha: alpha,
      steeringDefault: steering?["default"] as? String,
      maxPositionEmbeddings: try int("max_position_embeddings", 262_144),
      mxfp8Experts: mxfp8)
    guard config.hiddenSize > 0, config.layers > 0, config.streams >= 2,
      config.rdaHeadDim > 0, config.rdaHeadDim.isMultiple(of: 32),
      config.perLayerEmbeddingDim >= 0,
      config.experts == 0 || (1...config.experts).contains(config.expertsPerToken)
    else { throw raonNativeInvalid("Raon config.json has an invalid shape.") }
    if (json["per_layer_embedding_dim"] as? Int ?? 0) > 0,
      (json["per_layer_embedding_layout_version"] as? Int ?? 2) != 2
    {
      throw raonNativeInvalid("Only Raon per-layer embedding layout version 2 is supported.")
    }
    return config
  }

  /// Reasoning-effort steering coefficient for one request:
  /// - `nil`: configured default effort (`high` -> `0.05` in release).
  /// - `"none"`: thinking off (`alpha["none"] > 0 ? alpha["none"] : 0.1`, matching KRAFTON's
  ///   `modeling_raon1_mini.py`, `README.md`, vLLM, llama.cpp, and MLX `raon_mlx_model.py`).
  /// - `"max"`: `0.0` (unsteered, zero vector injection).
  func steeringCoefficient(effort: String?) throws -> Float {
    guard !steeringLayers.isEmpty else { return 0 }
    let key = (effort ?? steeringDefault ?? "none").lowercased()
    if key == "none" {
      let configured = steeringAlpha["none"] ?? 0
      return configured > 0 ? configured : Self.noThinkingAlpha
    }
    guard let value = steeringAlpha[key], value.isFinite, (0...1).contains(value) else {
      throw raonNativeInvalid("Unknown Raon reasoning effort \(key).")
    }
    return value
  }
}

func raonNativeInvalid(_ message: String) -> CoreFailure {
  CoreFailure(code: "invalid_model", message: message)
}

// MARK: - Primitives

/// RMSNorm with float32 statistics and a plain gamma, rounded once to the input dtype.
final class RaonRMSNorm: Module {
  let weight: MLXArray
  let eps: Float

  init(dimensions: Int, eps: Float) {
    self.weight = MLXArray.ones([dimensions])
    self.eps = eps
  }

  func callAsFunction(_ x: MLXArray, keepFP32: Bool = false) -> MLXArray {
    let value = x.asType(.float32)
    let normed = value * rsqrt(mean(value * value, axis: -1, keepDims: true) + eps) * weight.asType(.float32)
    return keepFP32 ? normed : normed.asType(x.dtype)
  }
}

enum RaonMHCConstants {
  /// Orthonormal Helmert basis Q in R^{n x (n-1)} with Q^T Q = I and Q^T 1 = 0.
  static func helmert(_ n: Int) -> MLXArray {
    var values = [Float](repeating: 0, count: n * (n - 1))
    for k in 1..<n {
      let scale = Float(1 / (Double(k) * (Double(k) + 1)).squareRoot())
      for row in 0..<k { values[row * (n - 1) + (k - 1)] = scale }
      values[k * (n - 1) + (k - 1)] = -Float(k) * scale
    }
    return MLXArray(values, [n, n - 1])
  }

  static func eye(_ n: Int) -> MLXArray { MLX.eye(n, dtype: .float32) }

  /// B = (I + 11^T / n) / 2.
  static func chart(_ n: Int) -> MLXArray {
    0.5 * (MLX.eye(n, dtype: .float32) + MLXArray.ones([n, n], dtype: .float32) * (Float(1) / Float(n)))
  }
}

final class RaonMHCStreamMix: Module {
  @ParameterInfo(key: "phi_z") var phiZ: MLXArray
  @ParameterInfo(key: "alpha_z") var alphaZ: MLXArray
  @ParameterInfo(key: "b_z") var bZ: MLXArray
  @ParameterInfo(key: "eta") var eta: MLXArray

  init(streams: Int, hidden: Int) {
    let m = (streams - 1) * (streams - 1)
    _phiZ.wrappedValue = MLXArray.zeros([m, streams * hidden])
    _alphaZ.wrappedValue = MLXArray.ones([])
    _bZ.wrappedValue = MLXArray.zeros([m])
    _eta.wrappedValue = MLXArray.zeros([], dtype: .float32)
  }
}

private struct RaonMHCBasis {
  let helmert: MLXArray
  let identity: MLXArray
  let chart: MLXArray

  init(streams: Int) {
    helmert = RaonMHCConstants.helmert(streams)
    identity = RaonMHCConstants.eye(streams)
    chart = RaonMHCConstants.chart(streams)
  }
}

/// One Raon_mHC site: selects the branch input from the streams and mixes the branch output back.
final class RaonMHC: Module {
  @ParameterInfo(key: "phi_pre") var phiPre: MLXArray
  @ParameterInfo(key: "phi_post") var phiPost: MLXArray
  @ParameterInfo(key: "alpha_pre") var alphaPre: MLXArray
  @ParameterInfo(key: "alpha_post") var alphaPost: MLXArray
  @ParameterInfo(key: "b_pre") var bPre: MLXArray
  @ParameterInfo(key: "b_post") var bPost: MLXArray
  @ModuleInfo(key: "res") var res: RaonMHCStreamMix
  let streams: Int
  let eps: Float
  let postFactor: Float
  /// Non-parameter deterministic constants (`Q`, `I`, `B`) stored in a helper struct so MLX `Module`
  /// reflection does not treat them as checkpoint parameters.
  private let basis: RaonMHCBasis

  init(_ config: RaonNativeConfiguration) {
    let n = config.streams, c = config.hiddenSize
    streams = n
    eps = config.selectorEps
    postFactor = config.postFactor
    _phiPre.wrappedValue = MLXArray.zeros([n, n * c])
    _phiPost.wrappedValue = MLXArray.zeros([n, n * c])
    _alphaPre.wrappedValue = MLXArray.ones([])
    _alphaPost.wrappedValue = MLXArray.ones([])
    _bPre.wrappedValue = MLXArray.zeros([n])
    _bPost.wrappedValue = MLXArray.zeros([n])
    _res.wrappedValue = RaonMHCStreamMix(streams: n, hidden: c)
    basis = RaonMHCBasis(streams: n)
  }

  /// `stream [B, T, n, C]` -> float32 `h_pre [N, n]`, `h_post [N, n]`, `h_res [N, n, n]` for N = B*T.
  func route(_ stream: MLXArray) -> (MLXArray, MLXArray, MLXArray) {
    let n = streams
    let rows = stream.dim(0) * stream.dim(1)
    let flat = stream.reshaped([rows, n * stream.dim(-1)])
    let weight = concatenated([phiPre, phiPost, res.phiZ], axis: 0).asType(flat.dtype)
    let flatF32 = flat.asType(.float32)
    let inverse = rsqrt(mean(flatF32 * flatF32, axis: -1, keepDims: true) + eps)
    // RMS scale applied after the model-dtype selector GEMM, as in training.
    let z = matmul(flat, weight.T).asType(.float32) * inverse
    let tPre = alphaPre.asType(.float32) * z[0..., 0..<n] + bPre.asType(.float32)
    let tPost = alphaPost.asType(.float32) * z[0..., n..<(2 * n)] + bPost.asType(.float32)
    let tZ = res.alphaZ.asType(.float32) * z[0..., (2 * n)...] + res.bZ.asType(.float32)
    let hPre = sigmoid(tPre)
    let hPost = postFactor * sigmoid(tPost)
    let nm = n - 1
    let e = matmul(matmul(basis.helmert, tZ.reshaped([rows, nm, nm])), basis.helmert.T)
    let rho = maximum((-e / basis.chart).max(axes: [-2, -1]), MLXArray(Float(0)))
    let phi = basis.chart + e / (1 + rho).reshaped([rows, 1, 1])
    let gamma = sigmoid(res.eta.asType(.float32))
    let hRes = (1 - gamma) * basis.identity + gamma * phi
    return (hPre, hPost, hRes)
  }

  /// `[N, n, C]` float32 streams -> `[N, C]` branch input in the model dtype.
  static func aggregate(_ streamF32: MLXArray, _ hPre: MLXArray, dtype: DType) -> MLXArray {
    matmul(hPre.expandedDimensions(axis: 1), streamF32).squeezed(axis: 1).asType(dtype)
  }

  /// Residual mixing plus the branch write-back, rounded once to the model dtype.
  static func mix(_ streamF32: MLXArray, _ branchOut: MLXArray, _ hPost: MLXArray, _ hRes: MLXArray, dtype: DType)
    -> MLXArray
  {
    let mixed = matmul(hRes, streamF32)
    return (mixed + hPost.expandedDimensions(axis: -1) * branchOut.asType(.float32).expandedDimensions(axis: 1))
      .asType(dtype)
  }
}

// MARK: - RDA (Raon Delta Attention)

/// Depthwise causal convolution (no bias) whose weight is stored as `[channels, kernel]`.
final class RaonShortConv: Module {
  let weight: MLXArray
  let kernel: Int

  init(channels: Int, kernel: Int) {
    self.weight = MLXArray.zeros([channels, kernel])
    self.kernel = kernel
  }

  /// `x [B, T, C]` raw rows and the previous raw window `[B, K-1, C]` -> (silu(conv) `[B, T, C]`, new window).
  func callAsFunction(_ x: MLXArray, state: MLXArray?) -> (MLXArray, MLXArray) {
    let t = x.dim(1)
    let previous = state?.asType(x.dtype)
      ?? MLXArray.zeros([x.dim(0), kernel - 1, x.dim(2)], dtype: x.dtype)
    let padded = concatenated([previous, x], axis: 1)
    let paddedF32 = padded.asType(.float32)
    let w = weight.asType(.float32)
    var accumulated = paddedF32[0..., 0..<t, 0...] * w[0..., 0]
    for j in 1..<kernel {
      accumulated = accumulated + paddedF32[0..., j..<(j + t), 0...] * w[0..., j]
    }
    let window = padded[0..., t..., 0...]
    return (silu(accumulated).asType(x.dtype), window)
  }
}

enum RaonDeltaRecurrence {
  /// V-first delta rule with a per-key-channel decay, float32 state `[B, H, V, K]`.
  /// `q, k [B, T, H, K]`, `v [B, T, H, V]`, `decay [B, T, H, K]` (exp of the log decay), `beta [B, T, H]`,
  /// all float32. Returns `out [B, T, H, V]` (float32) and the final state.
  static func run(q: MLXArray, k: MLXArray, v: MLXArray, decay: MLXArray, beta: MLXArray, state: MLXArray?)
    -> (MLXArray, MLXArray)
  {
    let b = k.dim(0), h = k.dim(2), dk = k.dim(3), dv = v.dim(3)
    let initial = state?.asType(.float32) ?? MLXArray.zeros([b, h, dv, dk], dtype: .float32)
    if Device.defaultDevice().deviceType == .gpu, dk.isMultiple(of: 32), dv.isMultiple(of: 4) {
      let outputs = RaonDeltaKernel.shared(
        [q, k, v, decay, beta, initial, MLXArray(Int32(q.dim(1)))],
        template: [("Dk", dk), ("Dv", dv), ("H", h)],
        grid: (32, dv, b * h),
        threadGroup: (32, 4, 1),
        outputShapes: [[b, q.dim(1), h, dv], initial.shape],
        outputDTypes: [.float32, .float32])
      return (outputs[0], outputs[1])
    }
    return ops(q: q, k: k, v: v, decay: decay, beta: beta, state: initial)
  }

  static func ops(q: MLXArray, k: MLXArray, v: MLXArray, decay: MLXArray, beta: MLXArray, state: MLXArray)
    -> (MLXArray, MLXArray)
  {
    var state = state
    var outputs: [MLXArray] = []
    for t in 0..<q.dim(1) {
      state = state * decay[0..., t].expandedDimensions(axis: -2)
      let kt = k[0..., t]
      let predicted = (state * kt.expandedDimensions(axis: -2)).sum(axis: -1)
      let error = v[0..., t] - predicted
      state = state + beta[0..., t].expandedDimensions(axes: [-1, -2])
        * error.expandedDimensions(axis: -1) * kt.expandedDimensions(axis: -2)
      outputs.append((state * q[0..., t].expandedDimensions(axis: -2)).sum(axis: -1))
    }
    return (stacked(outputs, axis: 1), state)
  }
}

private enum RaonDeltaKernel {
  static let shared = MLXFast.metalKernel(
    name: "orvlet_raon_rda_delta_v1",
    inputNames: ["q", "k", "v", "decay", "beta", "state_in", "T"],
    outputNames: ["y", "state_out"],
    source: """
      auto n = thread_position_in_grid.z;
      auto b_idx = n / H;
      auto h_idx = n % H;
      constexpr int n_per_t = Dk / 32;
      auto q_ = q + b_idx * T * H * Dk + h_idx * Dk;
      auto k_ = k + b_idx * T * H * Dk + h_idx * Dk;
      auto g_ = decay + b_idx * T * H * Dk + h_idx * Dk;
      auto v_ = v + b_idx * T * H * Dv + h_idx * Dv;
      y += b_idx * T * H * Dv + h_idx * Dv;
      auto beta_ = beta + b_idx * T * H + h_idx;
      auto dk_idx = thread_position_in_threadgroup.x;
      auto dv_idx = thread_position_in_grid.y;
      auto i_state = state_in + (n * Dv + dv_idx) * Dk;
      auto o_state = state_out + (n * Dv + dv_idx) * Dk;
      float state[n_per_t];
      for (int i = 0; i < n_per_t; ++i) {
        state[i] = i_state[n_per_t * dk_idx + i];
      }
      for (int t = 0; t < T; ++t) {
        float kv_mem = 0.0f;
        for (int i = 0; i < n_per_t; ++i) {
          auto s = n_per_t * dk_idx + i;
          state[i] = state[i] * g_[s];
          kv_mem += state[i] * k_[s];
        }
        kv_mem = simd_sum(kv_mem);
        float delta = (v_[dv_idx] - kv_mem) * beta_[0];
        float out = 0.0f;
        for (int i = 0; i < n_per_t; ++i) {
          auto s = n_per_t * dk_idx + i;
          state[i] = state[i] + k_[s] * delta;
          out += state[i] * q_[s];
        }
        out = simd_sum(out);
        if (thread_index_in_simdgroup == 0) {
          y[dv_idx] = out;
        }
        q_ += H * Dk;
        k_ += H * Dk;
        g_ += H * Dk;
        v_ += H * Dv;
        y += H * Dv;
        beta_ += H;
      }
      for (int i = 0; i < n_per_t; ++i) {
        o_state[n_per_t * dk_idx + i] = state[i];
      }
      """)
}

/// Raon Delta Attention: gated delta-rule linear attention with short convolutions and a write gate.
final class RaonRDA: Module {
  @ModuleInfo(key: "q_proj") var qProj: Linear
  @ModuleInfo(key: "k_proj") var kProj: Linear
  @ModuleInfo(key: "v_proj") var vProj: Linear
  @ModuleInfo(key: "q_conv1d") var qConv: RaonShortConv
  @ModuleInfo(key: "k_conv1d") var kConv: RaonShortConv
  @ModuleInfo(key: "v_conv1d") var vConv: RaonShortConv
  @ModuleInfo(key: "f_a_proj") var fAProj: Linear
  @ModuleInfo(key: "f_b_proj") var fBProj: Linear
  @ModuleInfo(key: "b_proj") var bProj: Linear
  @ModuleInfo(key: "rda_w_proj") var rdaWProj: Linear
  @ModuleInfo(key: "g_proj") var gProj: Linear
  @ParameterInfo(key: "A_log") var aLog: MLXArray
  @ParameterInfo(key: "dt_bias") var dtBias: MLXArray
  @ModuleInfo(key: "o_norm") var oNorm: RaonRMSNorm
  @ModuleInfo(key: "o_proj") var oProj: Linear
  let heads: Int
  let headDim: Int
  let lowerBound: Float?

  init(_ config: RaonNativeConfiguration) {
    let hidden = config.hiddenSize
    heads = config.rdaHeads
    headDim = config.rdaHeadDim
    lowerBound = config.gateLowerBound
    let projection = heads * headDim
    _qProj.wrappedValue = Linear(hidden, projection, bias: false)
    _kProj.wrappedValue = Linear(hidden, projection, bias: false)
    _vProj.wrappedValue = Linear(hidden, projection, bias: false)
    _qConv.wrappedValue = RaonShortConv(channels: projection, kernel: config.convKernel)
    _kConv.wrappedValue = RaonShortConv(channels: projection, kernel: config.convKernel)
    _vConv.wrappedValue = RaonShortConv(channels: projection, kernel: config.convKernel)
    _fAProj.wrappedValue = Linear(hidden, config.rdaDecayRank, bias: false)
    _fBProj.wrappedValue = Linear(config.rdaDecayRank, projection, bias: false)
    _bProj.wrappedValue = Linear(hidden, heads, bias: false)
    _rdaWProj.wrappedValue = Linear(hidden, heads, bias: false)
    _gProj.wrappedValue = Linear(hidden, projection, bias: false)
    _aLog.wrappedValue = MLXArray.zeros([heads], dtype: .float32)
    _dtBias.wrappedValue = MLXArray.zeros([projection], dtype: .float32)
    _oNorm.wrappedValue = RaonRMSNorm(dimensions: headDim, eps: config.rmsNormEps)
    _oProj.wrappedValue = Linear(projection, hidden, bias: false)
  }

  /// Cache slots: 0 = raw q|k|v convolution windows `[B, K-1, 3*P]`, 1 = float32 recurrent state.
  func callAsFunction(_ hidden: MLXArray, cache: ArraysCache?) -> MLXArray {
    let b = hidden.dim(0), t = hidden.dim(1)
    let dtype = hidden.dtype
    let projection = heads * headDim
    let gate = gProj(hidden)
    let betaRaw = bProj(hidden).asType(.float32)
    let writeDelta = rdaWProj(hidden).asType(.float32)
    let decayRaw = fBProj(fAProj(hidden))

    var qHistory: MLXArray? = nil, kHistory: MLXArray? = nil, vHistory: MLXArray? = nil
    if let windows = cache?[0] {
      qHistory = windows[0..., 0..., 0..<projection]
      kHistory = windows[0..., 0..., projection..<(2 * projection)]
      vHistory = windows[0..., 0..., (2 * projection)...]
    }
    let (qConv, qWindow) = qConv(qProj(hidden), state: qHistory)
    let (kConv, kWindow) = kConv(kProj(hidden), state: kHistory)
    let (vConv, vWindow) = vConv(vProj(hidden), state: vHistory)
    cache?[0] = concatenated([qWindow, kWindow, vWindow], axis: -1)

    let q4 = qConv.reshaped([b, t, heads, headDim])
    let k4 = kConv.reshaped([b, t, heads, headDim])
    let v4 = vConv.reshaped([b, t, heads, headDim])
    // l2-normalise q/k in float32 (eps 1e-6), scale q by key_dim^-0.5 in the model dtype.
    let q = (l2Normalize(q4).asType(dtype) * Float(1 / Double(headDim).squareRoot())).asType(.float32)
    let k = l2Normalize(k4).asType(dtype).asType(.float32)
    let decay = decayRaw.asType(.float32).reshaped([b, t, heads, headDim])
      + dtBias.asType(.float32).reshaped([heads, headDim])
    let scaled = exp(aLog.asType(.float32)).reshaped([1, 1, heads, 1]) * decay
    let logAlpha: MLXArray
    if let lowerBound {
      logAlpha = lowerBound * sigmoid(scaled)
    } else {
      logAlpha = -softplus(scaled)
    }
    let beta = sigmoid(betaRaw).asType(dtype).asType(.float32)
    // Write gate sigmoid(beta + delta) over erase gate sigmoid(beta), applied as a float32 value scale.
    let ratio = exp(logSigmoid(betaRaw + writeDelta) - logSigmoid(betaRaw))
    let v = (v4.asType(.float32) * ratio.expandedDimensions(axis: -1)).asType(dtype).asType(.float32)

    let (out, finalState) = RaonDeltaRecurrence.run(
      q: q, k: k, v: v, decay: exp(logAlpha), beta: beta, state: cache?[1])
    cache?[1] = finalState
    let normed = oNorm(out.asType(dtype).reshaped([-1, headDim]), keepFP32: true)
    let gated = (normed * sigmoid(gate.asType(.float32).reshaped([-1, headDim]))).asType(dtype)
    return oProj(gated.reshaped([b, t, projection]))
  }

  private func l2Normalize(_ x: MLXArray) -> MLXArray {
    let value = x.asType(.float32)
    let norm = sqrt((value * value).sum(axis: -1, keepDims: true))
    return value / maximum(norm, MLXArray(Float(1e-6)))
  }
}

// MARK: - Compressed NoPE gated MLA

private final class RaonMLAFactorCache: @unchecked Sendable {
  private let lock = NSLock()
  private var cached: (MLXArray, MLXArray)?

  func value(_ build: () -> (MLXArray, MLXArray)) -> (MLXArray, MLXArray) {
    lock.lock()
    defer { lock.unlock() }
    if let cached { return cached }
    let built = build()
    cached = built
    return built
  }

  func clear() {
    lock.lock()
    cached = nil
    lock.unlock()
  }
}

/// Multi-head latent attention without positional encoding and with a sigmoid output gate.
///
/// The trimmable `KVCacheSimple` stores compressed `(kLatent [B, 1, S, kvLoraRank], kExtra [B, 1, S, extra])`
/// (1,152 bytes/token/layer in BF16 = 8,064 bytes/token across 7 MLA layers on Raon-1 Mini). Single-token
/// decode and short cached continuations/verify blocks run absorbed compressed attention without
/// decompressing the KV history; cold prefill runs expanded `kv_b_proj(kLatent)` + SDPA.
final class RaonMLA: Module {
  /// Diagnostic/test override forcing absorbed attention for any sequence length.
  @TaskLocal static var forceAbsorbed: Bool = false

  @ModuleInfo(key: "q_a_proj") var qAProj: Linear
  @ModuleInfo(key: "q_a_layernorm") var qANorm: RaonRMSNorm
  @ModuleInfo(key: "q_b_proj") var qBProj: Linear
  @ModuleInfo(key: "kv_a_proj_with_mqa") var kvAProj: Linear
  @ModuleInfo(key: "kv_a_layernorm") var kvANorm: RaonRMSNorm
  @ModuleInfo(key: "kv_b_proj") var kvBProj: Linear
  @ModuleInfo(key: "g_proj") var gProj: Linear?
  @ModuleInfo(key: "o_proj") var oProj: Linear
  let heads: Int
  let nope: Int
  let extra: Int
  let valueDim: Int
  let latentRank: Int
  let scale: Float
  private let factors = RaonMLAFactorCache()

  init(_ config: RaonNativeConfiguration) {
    let hidden = config.hiddenSize
    heads = config.heads
    nope = config.qkNopeHeadDim
    extra = config.qkRopeHeadDim
    valueDim = config.vHeadDim
    latentRank = config.kvLoraRank
    scale = Float(1 / Double(nope + extra).squareRoot())
    _qAProj.wrappedValue = Linear(hidden, config.qLoraRank, bias: false)
    _qANorm.wrappedValue = RaonRMSNorm(dimensions: config.qLoraRank, eps: config.mlaLatentNormEps)
    _qBProj.wrappedValue = Linear(config.qLoraRank, heads * (nope + extra), bias: false)
    _kvAProj.wrappedValue = Linear(hidden, config.kvLoraRank + extra, bias: false)
    _kvANorm.wrappedValue = RaonRMSNorm(dimensions: config.kvLoraRank, eps: config.mlaLatentNormEps)
    _kvBProj.wrappedValue = Linear(config.kvLoraRank, heads * (nope + valueDim), bias: false)
    _gProj.wrappedValue = config.mlaOutputGate ? Linear(hidden, heads * valueDim, bias: false) : nil
    _oProj.wrappedValue = Linear(heads * valueDim, hidden, bias: false)
  }

  @discardableResult
  override func update(
    parameters: ModuleParameters, verify: VerifyUpdate, path: [String] = [], modulePath: [String] = []
  ) throws -> Self {
    if parameters["kv_b_proj"] != nil { factors.clear() }
    return try super.update(parameters: parameters, verify: verify, path: path, modulePath: modulePath)
  }

  /// Dequantized per-head `kv_b_proj` halves: `wUk [H, nope, rank]` and `wUvT [H, rank, vDim]`.
  private func kvFactors() -> (MLXArray, MLXArray) {
    factors.value {
      var w = kvBProj.weight
      if let q = kvBProj as? QuantizedLinear {
        w = dequantized(
          w, scales: q.scales, biases: q.biases, groupSize: q.groupSize, bits: q.bits, mode: q.mode)
      }
      w = w.reshaped([heads, nope + valueDim, latentRank])
      let wUk = w[0..., ..<nope, 0...]
      let wUvT = w[0..., nope..., 0...].swappedAxes(-1, -2)
      eval(wUk, wUvT)
      return (wUk, wUvT)
    }
  }

  func callAsFunction(_ hidden: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?)
    -> MLXArray
  {
    let b = hidden.dim(0), t = hidden.dim(1)
    let dtype = hidden.dtype
    let before = cache?.offset ?? 0
    let queries = qBProj(qANorm(qAProj(hidden))).reshaped([b, t, heads, nope + extra]).transposed(0, 2, 1, 3)
    let kvFull = kvAProj(hidden)
    var kLatent = kvANorm(kvFull[0..., 0..., 0..<latentRank]).reshaped([b, 1, t, latentRank])
    var kExtra = kvFull[0..., 0..., latentRank...].reshaped([b, 1, t, extra])
    if let cache {
      (kLatent, kExtra) = cache.update(keys: kLatent, values: kExtra)
    }
    let total = kLatent.dim(2)
    let rowExact = (cache as? NativeRowExactAttentionCache)?.active == true && t > 1
    let useAbsorbed = Self.forceAbsorbed || rowExact || t == 1 || total > t * 4

    var context: MLXArray
    if useAbsorbed {
      let (wUk, wUvT) = kvFactors()
      let qNope = queries[0..., 0..., 0..., 0..<nope]
      let qExtra = queries[0..., 0..., 0..., nope...]
      let qAbsorbed = matmul(qNope, wUk.expandedDimensions(axis: 0).asType(dtype))
      let qFull = concatenated([qAbsorbed, qExtra], axis: -1)
      let kFull = concatenated([kLatent, kExtra], axis: -1)
      let latentOut: MLXArray
      if rowExact {
        // Exact per-row absorbed causal attention matching single-token decode for DFlash2 verification.
        var rows: [MLXArray] = []
        rows.reserveCapacity(t)
        for row in 0..<t {
          let end = before + row + 1
          rows.append(
            MLXFast.scaledDotProductAttention(
              queries: qFull[0..., 0..., row..<(row + 1), 0...],
              keys: kFull[0..., 0..., 0..<end, 0...],
              values: kLatent[0..., 0..., 0..<end, 0...],
              scale: scale,
              mask: .none))
        }
        latentOut = concatenated(rows, axis: 2)
      } else {
        latentOut = MLXFast.scaledDotProductAttention(
          queries: qFull, keys: kFull, values: kLatent, scale: scale, mask: mask)
      }
      context = matmul(latentOut, wUvT.expandedDimensions(axis: 0).asType(latentOut.dtype))
    } else {
      let kv = kvBProj(kLatent.squeezed(axis: 1)).reshaped([b, total, heads, nope + valueDim])
      let kNope = kv[0..., 0..., 0..., 0..<nope]
      let values = kv[0..., 0..., 0..., nope...].transposed(0, 2, 1, 3)
      let sharedKey = kExtra.transposed(0, 2, 1, 3)  // [B, total, 1, extra]
      let keys = concatenated(
        [kNope, broadcast(sharedKey, to: [b, total, heads, extra])], axis: -1
      ).transposed(0, 2, 1, 3)
      context = MLXFast.scaledDotProductAttention(
        queries: queries, keys: keys, values: values, scale: scale, mask: mask)
    }
    context = context.transposed(0, 2, 1, 3).reshaped([b, t, heads * valueDim])
    if let gProj {
      // The NoPE path evaluates the gate in the activation dtype.
      context = context * sigmoid(gProj(hidden).asType(.float32)).asType(dtype)
    }
    return oProj(context.asType(dtype))
  }
}

// MARK: - MLPs, MoE and per-layer embedding

enum RaonActivation {
  /// SiTU-GLU in float32: beta*tanh(g/beta)*sigmoid(g) * linear_beta*tanh(v/linear_beta).
  static func situGLU(gate: MLXArray, value: MLXArray, beta: Float, linearBeta: Float) -> MLXArray {
    let g = gate.asType(.float32), v = value.asType(.float32)
    return (beta * tanh(g / beta) * sigmoid(g)) * (linearBeta * tanh(v / linearBeta))
  }

  static func gated(_ config: RaonNativeConfiguration, gate: MLXArray, value: MLXArray) -> MLXArray {
    if config.hiddenAct == "situ" {
      return situGLU(gate: gate, value: value, beta: config.situBeta, linearBeta: config.situLinearBeta)
    }
    return silu(gate.asType(.float32)) * value.asType(.float32)
  }
}

final class RaonDenseMLP: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gateProj: Linear
  @ModuleInfo(key: "up_proj") var upProj: Linear
  @ModuleInfo(key: "down_proj") var downProj: Linear
  let config: RaonNativeConfiguration

  init(_ config: RaonNativeConfiguration, intermediate: Int) {
    self.config = config
    _gateProj.wrappedValue = Linear(config.hiddenSize, intermediate, bias: false)
    _upProj.wrappedValue = Linear(config.hiddenSize, intermediate, bias: false)
    _downProj.wrappedValue = Linear(intermediate, config.hiddenSize, bias: false)
  }

  func callAsFunction(_ x: MLXArray) -> MLXArray {
    downProj(RaonActivation.gated(config, gate: gateProj(x), value: upProj(x)).asType(x.dtype))
  }
}

/// Sigmoid router with the aux-loss-free selection bias (`e_score_correction_bias`).
final class RaonRouter: Module {
  let weight: MLXArray
  @ParameterInfo(key: "e_score_correction_bias") var correctionBias: MLXArray
  let topK: Int
  let renormalize: Bool
  let scaling: Float

  init(_ config: RaonNativeConfiguration) {
    weight = MLXArray.zeros([config.experts, config.hiddenSize])
    _correctionBias.wrappedValue = MLXArray.zeros([config.experts], dtype: .float32)
    topK = config.expertsPerToken
    renormalize = config.renormalize
    scaling = config.routedScalingFactor
  }

  /// `[N, C]` -> (top-k expert indices `[N, k]`, float32 routing weights `[N, k]`).
  func callAsFunction(_ x: MLXArray) -> (MLXArray, MLXArray) {
    let scores = sigmoid(matmul(x.asType(.float32), weight.asType(.float32).T))
    let biased = scores + correctionBias.asType(.float32)
    let top = argPartition(-biased, kth: topK - 1, axis: -1)[0..., 0..<topK]
    var chosen = takeAlong(scores, top, axis: -1)
    if renormalize { chosen = chosen / (chosen.sum(axis: -1, keepDims: true) + 1e-20) }
    return (top, chosen * scaling)
  }
}

/// Routed SiTU-GLU experts as stacked SwitchLinear projections plus the always-on shared expert.
final class RaonMoE: Module {
  @ModuleInfo(key: "gate") var gate: RaonRouter
  @ModuleInfo(key: "switch_mlp") var switchMLP: RaonSwitchExperts
  @ModuleInfo(key: "shared_experts") var sharedExperts: RaonDenseMLP?
  @ParameterInfo(key: "reasoning_effort_steering") var steering: MLXArray?
  let config: RaonNativeConfiguration

  init(_ config: RaonNativeConfiguration, steered: Bool) {
    self.config = config
    _gate.wrappedValue = RaonRouter(config)
    _switchMLP.wrappedValue = RaonSwitchExperts(config)
    _sharedExperts.wrappedValue = config.sharedExperts > 0
      ? RaonDenseMLP(config, intermediate: config.moeIntermediateSize * config.sharedExperts) : nil
    _steering.wrappedValue = steered ? MLXArray.zeros([config.hiddenSize], dtype: .float32) : nil
  }

  func callAsFunction(_ x: MLXArray, steeringAlpha: Float) -> MLXArray {
    let shape = x.shape
    let flat = x.reshaped([-1, shape.last!])
    let (indices, weights) = gate(flat)
    let routed = switchMLP(flat, indices: indices)  // [N, k, C]
    // Routed outputs accumulate in float32 and round once; the shared expert adds in the model dtype.
    var out = (routed.asType(.float32) * weights.expandedDimensions(axis: -1)).sum(axis: 1).asType(x.dtype)
    if let sharedExperts { out = out + sharedExperts(flat) }
    if let steering, steeringAlpha != 0 {
      // bf16(fp32(moe_out) + alpha * c), as vLLM and the reference apply it per request.
      out = (out.asType(.float32) + steeringAlpha * steering.asType(.float32)).asType(x.dtype)
    }
    return out.reshaped(shape)
  }
}

/// Stacked routed experts. Released Raon-1 Mini experts are MXFP8 (E4M3 values, E8M0 scales per 32),
/// which is MLX's native `mxfp8` quantization layout, so they load without dequantizing.
final class RaonSwitchExperts: Module {
  @ModuleInfo(key: "gate_proj") var gateProj: SwitchLinear
  @ModuleInfo(key: "up_proj") var upProj: SwitchLinear
  @ModuleInfo(key: "down_proj") var downProj: SwitchLinear
  let config: RaonNativeConfiguration

  init(_ config: RaonNativeConfiguration) {
    self.config = config
    let experts = config.experts, hidden = config.hiddenSize, inner = config.moeIntermediateSize
    if config.mxfp8Experts {
      func mxfp8(_ input: Int, _ output: Int) -> SwitchLinear {
        // Lazy zero placeholder avoids allocating 128-expert random float32 banks before checkpoint load.
        let placeholder = SwitchLinear(
          inputDims: input, outputDims: output, numExperts: experts,
          weight: MLXArray.zeros([experts, output, input], dtype: .bfloat16), bias: nil)
        return QuantizedSwitchLinear(placeholder, groupSize: 32, bits: 8, mode: .mxfp8)
      }
      _gateProj.wrappedValue = mxfp8(hidden, inner)
      _upProj.wrappedValue = mxfp8(hidden, inner)
      _downProj.wrappedValue = mxfp8(inner, hidden)
    } else {
      _gateProj.wrappedValue = SwitchLinear(
        inputDims: hidden, outputDims: inner, numExperts: experts,
        weight: MLXArray.zeros([experts, inner, hidden]), bias: nil)
      _upProj.wrappedValue = SwitchLinear(
        inputDims: hidden, outputDims: inner, numExperts: experts,
        weight: MLXArray.zeros([experts, inner, hidden]), bias: nil)
      _downProj.wrappedValue = SwitchLinear(
        inputDims: inner, outputDims: hidden, numExperts: experts,
        weight: MLXArray.zeros([experts, hidden, inner]), bias: nil)
    }
  }

  /// `x [N, C]`, `indices [N, k]` -> `[N, k, C]`.
  func callAsFunction(_ x: MLXArray, indices: MLXArray) -> MLXArray {
    let expanded = x.expandedDimensions(axes: [-2, -3])  // [N, 1, 1, C]
    let gate = gateProj(expanded, indices)
    let up = upProj(expanded, indices)
    let act = RaonActivation.gated(config, gate: gate, value: up).asType(x.dtype)
    return downProj(act, indices).squeezed(axis: -2)
  }
}

/// Model-level PLE (Raon-1 Nano): p = (RMSNorm(W_mp e) + sqrt(d) T[token]) / sqrt(2) per layer.
final class RaonPerLayerInputs: Module {
  @ParameterInfo(key: "table") var table: MLXArray
  @ParameterInfo(key: "embedding_projection") var embeddingProjection: MLXArray
  @ModuleInfo(key: "projection_norm") var projectionNorm: RaonRMSNorm
  let layers: Int
  let width: Int

  init(_ config: RaonNativeConfiguration) {
    layers = config.layers
    width = config.perLayerEmbeddingDim
    _table.wrappedValue = MLXArray.zeros([config.vocabularySize, layers * width])
    _embeddingProjection.wrappedValue = MLXArray.zeros([layers * width, config.hiddenSize])
    _projectionNorm.wrappedValue = RaonRMSNorm(dimensions: width, eps: config.rmsNormEps)
  }

  /// `ids [B, T]`, `embeddings [B, T, C]` -> `[B, T, layers, d]`.
  func callAsFunction(ids: MLXArray, embeddings: MLXArray) -> MLXArray {
    let b = ids.dim(0), t = ids.dim(1)
    let projected = projectionNorm(matmul(embeddings, embeddingProjection.T).reshaped([b, t, layers, width]))
    let rows = table[ids].reshaped([b, t, layers, width]) * Float(Double(width).squareRoot())
    return (projected + rows) * Float(1 / 2.0.squareRoot())
  }
}

/// Layer-level PLE (Raon-1 Nano): reads the post-MLP streams and adds the gated per-layer input to every stream.
final class RaonPerLayerInputGate: Module {
  @ParameterInfo(key: "gate") var gate: MLXArray
  @ParameterInfo(key: "projection") var projection: MLXArray
  @ModuleInfo(key: "output_norm") var outputNorm: RaonRMSNorm

  init(_ config: RaonNativeConfiguration) {
    _gate.wrappedValue = MLXArray.zeros([config.perLayerEmbeddingDim, config.hiddenSize])
    _projection.wrappedValue = MLXArray.zeros([config.hiddenSize, config.perLayerEmbeddingDim])
    _outputNorm.wrappedValue = RaonRMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
  }

  func callAsFunction(_ stream: MLXArray, layerInput: MLXArray) -> MLXArray {
    let hidden = stream.asType(.float32).mean(axis: 2).asType(gate.dtype)
    let projected = matmul(hidden, gate.T)
    let gated = geluApproximate(projected.asType(.float32)).asType(projected.dtype) * layerInput
    let delta = outputNorm(matmul(gated, projection.T))
    return stream + delta.asType(stream.dtype).expandedDimensions(axis: 2)
  }
}

// MARK: - Decoder

final class RaonDecoderLayer: Module {
  @ModuleInfo(key: "input_layernorm") var inputNorm: RaonRMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionNorm: RaonRMSNorm
  @ModuleInfo(key: "self_attn") var attention: Module
  @ModuleInfo(key: "self_attn_raon_mhc") var attentionMHC: RaonMHC
  @ModuleInfo(key: "mlp_raon_mhc") var mlpMHC: RaonMHC
  @ModuleInfo(key: "mlp") var mlp: RaonDenseMLP?
  @ModuleInfo(key: "moe") var moe: RaonMoE?
  @ModuleInfo(key: "per_layer_input_gate") var perLayerInputGate: RaonPerLayerInputGate?
  let isRDA: Bool

  init(_ config: RaonNativeConfiguration, index: Int) {
    isRDA = config.isRDALayer(index)
    _inputNorm.wrappedValue = RaonRMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    _postAttentionNorm.wrappedValue = RaonRMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    _attention.wrappedValue = isRDA ? RaonRDA(config) : RaonMLA(config)
    _attentionMHC.wrappedValue = RaonMHC(config)
    _mlpMHC.wrappedValue = RaonMHC(config)
    if config.isMoELayer(index) {
      _mlp.wrappedValue = nil
      _moe.wrappedValue = RaonMoE(config, steered: config.steeringLayers.contains(index))
    } else {
      _mlp.wrappedValue = RaonDenseMLP(config, intermediate: config.intermediateSize)
      _moe.wrappedValue = nil
    }
    _perLayerInputGate.wrappedValue = config.perLayerEmbeddingDim > 0 ? RaonPerLayerInputGate(config) : nil
  }

  func callAsFunction(
    _ stream: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?,
    perLayerInput: MLXArray?, steeringAlpha: Float
  ) -> MLXArray {
    let b = stream.dim(0), t = stream.dim(1), n = stream.dim(2), c = stream.dim(3)
    let dtype = stream.dtype
    var rows = stream.reshaped([b * t, n, c])

    var (hPre, hPost, hRes) = attentionMHC.route(stream)
    var streamF32 = rows.asType(.float32)
    var branchIn = inputNorm(RaonMHC.aggregate(streamF32, hPre, dtype: dtype)).reshaped([b, t, c])
    var branchOut: MLXArray
    if let rda = attention as? RaonRDA {
      branchOut = rda(branchIn, cache: cache as? ArraysCache)
    } else {
      branchOut = (attention as! RaonMLA)(branchIn, mask: mask, cache: cache)
    }
    rows = RaonMHC.mix(streamF32, branchOut.reshaped([b * t, c]), hPost, hRes, dtype: dtype)

    (hPre, hPost, hRes) = mlpMHC.route(rows.reshaped([b, t, n, c]))
    streamF32 = rows.asType(.float32)
    branchIn = postAttentionNorm(RaonMHC.aggregate(streamF32, hPre, dtype: dtype)).reshaped([b, t, c])
    if let moe {
      branchOut = moe(branchIn, steeringAlpha: steeringAlpha)
    } else {
      branchOut = mlp!(branchIn)
    }
    rows = RaonMHC.mix(streamF32, branchOut.reshaped([b * t, c]), hPost, hRes, dtype: dtype)
    var out = rows.reshaped([b, t, n, c])
    if let perLayerInputGate, let perLayerInput {
      out = perLayerInputGate(out, layerInput: perLayerInput)
    }
    return out
  }
}

final class RaonInnerModel: Module {
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
  @ModuleInfo(key: "per_layer_inputs") var perLayerInputs: RaonPerLayerInputs?
  let layers: [RaonDecoderLayer]
  @ModuleInfo(key: "norm") var norm: RaonRMSNorm
  let config: RaonNativeConfiguration

  init(_ config: RaonNativeConfiguration) {
    self.config = config
    _embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabularySize, dimensions: config.hiddenSize)
    _perLayerInputs.wrappedValue = config.perLayerEmbeddingDim > 0 ? RaonPerLayerInputs(config) : nil
    layers = (0..<config.layers).map { RaonDecoderLayer(config, index: $0) }
    _norm.wrappedValue = RaonRMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
  }

  func callAsFunction(_ ids: MLXArray, cache: [KVCache]?, steeringAlpha: Float) -> MLXArray {
    let embeddings = embedTokens(ids)
    let perLayer = perLayerInputs?(ids: ids, embeddings: embeddings)
    let b = ids.dim(0), t = ids.dim(1)
    var stream = broadcast(
      embeddings.expandedDimensions(axis: 2), to: [b, t, config.streams, config.hiddenSize])
    let attentionIndex = layers.firstIndex { !$0.isRDA }
    let mask = createAttentionMask(
      h: embeddings, cache: attentionIndex.flatMap { index in cache?[index] })
    let capture = RaonLayerCapture.current
    for (index, layer) in layers.enumerated() {
      stream = layer(
        stream, mask: mask, cache: cache?[index],
        perLayerInput: perLayer?[0..., 0..., index, 0...], steeringAlpha: steeringAlpha)
      if let capture, capture.layerIDs.contains(index) {
        capture.values[index] = stream
      }
    }
    return norm(stream.asType(.float32).mean(axis: 2).asType(embeddings.dtype))
  }
}

final class RaonNativeModel: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let configuration: RaonNativeConfiguration
  let kvHeads: [Int]
  let vocabularySize: Int
  @ModuleInfo(key: "model") var model: RaonInnerModel
  @ModuleInfo(key: "lm_head") var lmHead: Linear?
  /// Default reasoning-effort steering coefficient (`raon1_mini`); overridden per request by
  /// `RaonSteeringSelection.$alpha` without mutating shared model state.
  var steeringAlpha: Float

  init(_ configuration: RaonNativeConfiguration) {
    self.configuration = configuration
    vocabularySize = configuration.vocabularySize
    // Each MLA layer caches one shared compressed latent head `[B, 1, S, kv_lora_rank + qk_rope_head_dim]`.
    kvHeads = (0..<configuration.layers).map { configuration.isRDALayer($0) ? 0 : 1 }
    steeringAlpha = (try? configuration.steeringCoefficient(effort: nil)) ?? 0
    _model.wrappedValue = RaonInnerModel(configuration)
    _lmHead.wrappedValue = configuration.tieWordEmbeddings
      ? nil : Linear(configuration.hiddenSize, configuration.vocabularySize, bias: false)
  }

  var loraLayers: [Module] { model.layers }
  var toolCallFormat: ToolCallFormat? { .qwen35 }
  var reasoningConfig: ReasoningConfig? { .thinkTagsWithEnableThinking }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let activeAlpha = RaonSteeringSelection.alpha ?? steeringAlpha
    let hidden = model(inputs, cache: cache, steeringAlpha: activeAlpha)
    if let lmHead { return lmHead(hidden) }
    return model.embedTokens.asLinear(hidden)
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    model.layers.map { layer in
      layer.isRDA ? MambaCache() : KVCacheSimple()
    }
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var out: [String: MLXArray] = [:]
    var experts: [String: [Int: MLXArray]] = [:]
    for (key, value) in weights {
      if key.hasPrefix("mtp.") || key.hasPrefix("model.layers.\(configuration.layers).") { continue }
      if configuration.tieWordEmbeddings, key == "lm_head.weight" { continue }
      // model.layers.L.moe.experts.E.{gate,up,down}_proj.{weight,weight_scale_inv}
      if let range = key.range(of: ".moe.experts.") {
        let prefix = String(key[..<range.lowerBound])
        let rest = key[range.upperBound...].split(separator: ".", maxSplits: 1)
        guard rest.count == 2, let expert = Int(rest[0]) else { continue }
        let suffix = String(rest[1])
          .replacingOccurrences(of: ".weight_scale_inv", with: ".scales")
        experts["\(prefix).moe.switch_mlp.\(suffix)", default: [:]][expert] = value
        continue
      }
      out[key] = value
    }
    for (key, byExpert) in experts {
      let stackedValues = (0..<byExpert.count).compactMap { byExpert[$0] }
      guard stackedValues.count == configuration.experts else { continue }
      var stack = stacked(stackedValues, axis: 0)
      if key.hasSuffix(".weight"), configuration.mxfp8Experts {
        // E4M3 bytes -> MLX mxfp8 words: four 8-bit codes per uint32, little-endian.
        stack = stack.view(dtype: .uint8).view(dtype: .uint32)
      } else if key.hasSuffix(".scales") {
        stack = stack.view(dtype: .uint8)
      }
      out[key] = stack
    }
    return out
  }
}

// MARK: - Registration and conventions

enum NativeRaon1Registration {
  private static let registration = Task {
    for modelType in RaonNativeConfiguration.supportedModelTypes {
      if await !LLMTypeRegistry.shared.contains(modelType) {
        await LLMTypeRegistry.shared.registerModelType(modelType) { data in
          RaonNativeModel(try RaonNativeConfiguration.decode(from: data))
        }
      }
    }
    ChatConventionsRegistry.shared.register(RaonConventionsResolver())
  }

  static func register() async { await registration.value }
}

private struct RaonConventionsResolver: ChatConventionsResolving {
  func toolCallFormat(modelId: String, modelType: String) -> ToolCallFormat? {
    RaonNativeConfiguration.supportedModelTypes.contains(modelType.lowercased()) ? .qwen35 : nil
  }

  func reasoningConfig(modelId: String, modelType: String) -> ReasoningConfig? {
    RaonNativeConfiguration.supportedModelTypes.contains(modelType.lowercased())
      ? .thinkTagsWithEnableThinking : nil
  }
}
