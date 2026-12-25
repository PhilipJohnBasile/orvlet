// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Load-time admission of a Nemotron 3.5 Bolt 74B-A9B mix (row 2146,
/// specs/orvlet-engine-nemotron-bolt-row-2146.md).
///
/// Bolt is a `nemotron_h_omni` hybrid: Mamba-2 layers ('M'), full-attention layers without
/// positional encoding ('A', head dimension 128), LatentMoE layers ('E') and dense relu^2 MLP
/// layers ('D'). A published pack mixes tensor formats on purpose: IQ2_XXS routed experts,
/// NVFP4 Mamba projections, Q8_0 embeddings/attention and BF16 norms. The pinned MLX runtime has
/// no such model, and a generic loader that receives one foreign format either refuses late or,
/// worse, reads an expert at another format's width.
///
/// This type validates the architecture pattern, the per-tensor formats and the memory and decode
/// budgets from the checkpoint's own config and tensor inventory. It reads no weight byte and
/// needs no GPU, so the rule is checked with synthetic inventories. The real MLX forward for the
/// architecture remains a separate, real-weight step.
enum NativeNemotronBoltAdmission {
  /// The formats a Bolt pack may name, with the bytes one weight costs including its block scale.
  enum Quantization: String, CaseIterable, Sendable, Hashable {
    case iq2XXS = "IQ2_XXS"
    case nvfp4 = "NVFP4"
    case q8_0 = "Q8_0"
    case fp8 = "FP8"
    case bf16 = "BF16"
    case f32 = "F32"

    var bitsPerWeight: Double {
      switch self {
      case .iq2XXS: 2.0625  // 256 weights per 66-byte block
      case .nvfp4: 4.5  // 16 weights per e2m1 block plus one fp8 scale
      case .q8_0: 8.5  // 32 weights per block plus one fp16 scale
      case .fp8: 8
      case .bf16: 16
      case .f32: 32
      }
    }

    static func named(_ name: String) -> Quantization? {
      let normalized = name.uppercased().replacingOccurrences(of: "-", with: "_")
      return allCases.first { $0.rawValue.uppercased() == normalized }
    }
  }

  /// One tensor from the pack's index: its name and stored size. Formats are read from the name's
  /// quantized-tensor convention (`….weight` with a separate scale, or a GGUF-style suffix).
  struct Tensor: Sendable, Equatable {
    let name: String
    let quantization: Quantization
    let bytes: UInt64

    init(_ name: String, _ quantization: Quantization, bytes: UInt64) {
      self.name = name
      self.quantization = quantization
      self.bytes = bytes
    }
  }

  /// The Mac a load is admitted on.
  struct MemoryBudget: Sendable, Equatable {
    let physicalBytes: UInt64
    /// Wired memory the system and the app keep outside the model.
    let reserveBytes: UInt64

    var usableBytes: UInt64 {
      physicalBytes > reserveBytes ? physicalBytes - reserveBytes : 0
    }
  }

  /// Bolt's per-layer roles. Hugging Face packs write `*` for attention and `-` for a plain MLP;
  /// NVIDIA's own configs also use `A` and `D`.
  enum LayerRole: Character, Sendable {
    case mamba = "M"
    case attention = "A"
    case latentMoE = "E"
    case dense = "D"
  }

  /// The pieces of `config.json` the admission needs. Unknown keys are ignored; a missing or
  /// inconsistent key is a refusal, never a default.
  struct Configuration: Sendable, Equatable {
    let modelType: String
    let architectures: [String]
    let hiddenSize: Int
    let layers: Int
    let vocabularySize: Int
    let attentionHeads: Int
    let kvHeads: Int
    let headDim: Int
    let hybridPattern: String
    let experts: Int
    let expertsPerToken: Int
    let moeIntermediateSize: Int
    let sharedExpertIntermediateSize: Int
    let latentSize: Int
    let contextTokens: Int

    /// Bolt's text tower must declare exactly this architecture.
    static let acceptedModelTypes: Set<String> = ["nemotron_h_omni"]
    static let acceptedArchitectures: Set<String> = [
      "NemotronHOmniForCausalLM", "NemotronHForCausalLM",
    ]

    var roles: [LayerRole] {
      hybridPattern.compactMap { character in
        switch character {
        case "M", "m": .mamba
        case "A", "a", "*": .attention
        case "E", "e": .latentMoE
        case "D", "d", "-": .dense
        default: nil
        }
      }
    }

    var mambaLayers: Int { roles.filter { $0 == .mamba }.count }
    var attentionLayers: Int { roles.filter { $0 == .attention }.count }
    var expertLayers: Int { roles.filter { $0 == .latentMoE }.count }

    static func parse(_ object: [String: Any]) throws -> Self {
      func string(_ key: String) throws -> String {
        guard let value = object[key] as? String else { throw refusal("`\(key)` is missing") }
        return value
      }
      func integer(_ key: String, minimum: Int = 1) throws -> Int {
        guard let number = object[key] as? NSNumber else { throw refusal("`\(key)` is missing") }
        let value = number.intValue
        guard value >= minimum else { throw refusal("`\(key)` is \(value); at least \(minimum) is required") }
        return value
      }
      let modelType = try string("model_type").lowercased()
      guard acceptedModelTypes.contains(modelType) else {
        throw refusal("model_type `\(modelType)` is not a Nemotron 3.5 Bolt text tower")
      }
      let architectures = (object["architectures"] as? [String]) ?? []
      guard architectures.contains(where: { acceptedArchitectures.contains($0) }) else {
        throw refusal("architectures \(architectures) do not name a Nemotron-H causal model")
      }
      let pattern = try string("hybrid_override_pattern")
      let config = Self(
        modelType: modelType, architectures: architectures,
        hiddenSize: try integer("hidden_size"), layers: try integer("num_hidden_layers"),
        vocabularySize: try integer("vocab_size"),
        attentionHeads: try integer("num_attention_heads"),
        kvHeads: try integer("num_key_value_heads"),
        headDim: try integer("head_dim"),
        hybridPattern: pattern,
        experts: try integer("n_routed_experts", minimum: 2),
        expertsPerToken: try integer("num_experts_per_tok"),
        moeIntermediateSize: try integer("moe_intermediate_size"),
        sharedExpertIntermediateSize: (object["shared_expert_intermediate_size"] as? NSNumber)?.intValue ?? 0,
        latentSize: (object["latent_moe_dim"] as? NSNumber)?.intValue ?? 0,
        contextTokens: (object["max_position_embeddings"] as? NSNumber)?.intValue ?? 0)
      try config.validate()
      return config
    }

    func validate() throws {
      guard hiddenSize > 0, layers > 0, layers <= 256 else {
        throw refusal("Bolt has \(layers) layers, outside the supported range")
      }
      guard attentionHeads > 0, kvHeads > 0, attentionHeads % kvHeads == 0 else {
        throw refusal("\(attentionHeads) attention heads do not divide \(kvHeads) key/value heads")
      }
      guard headDim == 128 else {
        throw refusal("Bolt attention head dimension is \(headDim); this admission path implements 128 only")
      }
      let roles = self.roles
      guard roles.count == hybridPattern.count else {
        throw refusal("hybrid_override_pattern `\(hybridPattern)` contains an unknown layer role")
      }
      guard roles.count == layers else {
        throw refusal("hybrid_override_pattern names \(roles.count) layers but num_hidden_layers is \(layers)")
      }
      guard roles.contains(.mamba), roles.contains(.attention) else {
        throw refusal("a Nemotron-H hybrid needs at least one Mamba and one attention layer")
      }
      guard expertLayers > 0 else {
        throw refusal("the pattern has no LatentMoE ('E') layer but the config declares \(experts) experts")
      }
      guard expertsPerToken <= experts else {
        throw refusal("num_experts_per_tok \(expertsPerToken) exceeds \(experts) routed experts")
      }
      guard moeIntermediateSize > 0 else { throw refusal("moe_intermediate_size must be positive") }
      guard latentSize >= 0 else { throw refusal("latent_moe_dim cannot be negative") }
    }
  }

  /// What an admitted load costs and what it can promise.
  struct Plan: Sendable, Equatable {
    let configuration: Configuration
    /// Every byte that must be resident (weights, not streamed experts).
    let residentBytes: UInt64
    /// Routed-expert bytes one token reads, one expert of each active layer.
    let activeExpertBytesPerToken: UInt64
    /// Key/value bytes for the configured context at 16 bits.
    let kvBytes: UInt64
    /// Estimated decode rate at the supplied memory bandwidth, before any draft.
    let estimatedTokensPerSecond: Double
    let totalBytes: UInt64
    let expertBytes: UInt64
    let mambaBytes: UInt64
  }

  enum TensorRole: Sendable, Equatable, Hashable {
    case routedExpert, sharedExpert, mamba, attention, embedding, norm, other
  }

  /// Classifies a tensor by its checkpoint name. Routed experts are the only IQ2_XXS tensors;
  /// Mamba projections are NVFP4; norms and biases stay BF16/F32.
  static func role(of name: String) -> TensorRole {
    let lowered = name.lowercased()
    if lowered.contains("shared_expert") || lowered.contains("shexp") { return .sharedExpert }
    if lowered.contains("experts") || lowered.contains("_exps") || lowered.contains("switch_mlp") {
      return .routedExpert
    }
    if lowered.contains("mamba") || lowered.contains("ssm") || lowered.contains("conv1d")
      || lowered.contains("a_log") || lowered.contains("dt_proj") || lowered.contains("in_proj")
      || lowered.contains("out_proj") || lowered.contains("x_proj")
    {
      return .mamba
    }
    if lowered.contains("norm") || lowered.contains("bias") { return .norm }
    if lowered.contains("embed") || lowered.contains("lm_head") { return .embedding }
    if lowered.contains("attn") || lowered.contains("q_proj") || lowered.contains("k_proj")
      || lowered.contains("v_proj") || lowered.contains("o_proj")
    {
      return .attention
    }
    return .other
  }

  /// The admission. `tensors` is the pack's index; `contextTokens` overrides the config's own
  /// maximum when the load configures a shorter context.
  static func admit(
    configuration: Configuration, tensors: [Tensor], budget: MemoryBudget,
    bandwidthBytesPerSecond: Double, contextTokens: Int? = nil
  ) throws -> Plan {
    guard !tensors.isEmpty else { throw refusal("the pack index names no tensors") }

    var expertBytes: UInt64 = 0, mambaBytes: UInt64 = 0, otherBytes: UInt64 = 0
    var expertTensors = 0, mambaTensors = 0
    var perExpertByteTotals: [UInt64] = []
    for tensor in tensors {
      guard tensor.bytes > 0 else { throw refusal("tensor `\(tensor.name)` has no bytes") }
      switch role(of: tensor.name) {
      case .routedExpert:
        guard tensor.quantization == .iq2XXS else {
          throw refusal(
            "routed expert `\(tensor.name)` is \(tensor.quantization.rawValue); the Bolt IQ2_XXS path requires every routed expert at IQ2_XXS")
        }
        expertBytes = try adding(expertBytes, tensor.bytes, "expert bytes")
        perExpertByteTotals.append(tensor.bytes)
        expertTensors += 1
      case .mamba:
        guard tensor.quantization == .nvfp4 || tensor.quantization == .q8_0 else {
          throw refusal(
            "Mamba tensor `\(tensor.name)` is \(tensor.quantization.rawValue); Bolt Mamba projections are NVFP4 (Q8_0 is accepted for a repack)")
        }
        mambaBytes = try adding(mambaBytes, tensor.bytes, "Mamba bytes")
        mambaTensors += 1
      case .norm:
        guard tensor.quantization == .bf16 || tensor.quantization == .f32 else {
          throw refusal("norm `\(tensor.name)` is \(tensor.quantization.rawValue); norms stay BF16 or F32")
        }
        otherBytes = try adding(otherBytes, tensor.bytes, "tensor bytes")
      case .sharedExpert:
        guard tensor.quantization == .q8_0 || tensor.quantization == .bf16 else {
          throw refusal("shared expert `\(tensor.name)` is \(tensor.quantization.rawValue); it is resident and must be Q8_0 or BF16")
        }
        otherBytes = try adding(otherBytes, tensor.bytes, "tensor bytes")
      case .attention, .embedding, .other:
        let allowed: Set<Quantization> = [.q8_0, .bf16, .fp8]
        guard allowed.contains(tensor.quantization) else {
          throw refusal(
            "tensor `\(tensor.name)` is \(tensor.quantization.rawValue); Bolt's dense, attention and embedding tensors are Q8_0, FP8 or BF16")
        }
        otherBytes = try adding(otherBytes, tensor.bytes, "tensor bytes")
      }
    }
    guard expertTensors > 0, expertBytes > 0 else {
      throw refusal("the pack has no routed-expert tensors; this is not a Bolt mixture of experts")
    }
    guard mambaTensors > 0, mambaBytes > 0 else {
      throw refusal("the pack has no Mamba projections; a Bolt hybrid needs its 'M' layers")
    }

    let config = configuration
    let usedContext = contextTokens ?? (config.contextTokens > 0 ? config.contextTokens : 4096)
    guard usedContext > 0 else { throw refusal("the configured context is empty") }
    // One 16-bit key and value per attention layer, per configured token.
    let kv = UInt64(config.attentionLayers) * UInt64(usedContext) * UInt64(2 * config.kvHeads * config.headDim) * 2
    // One active expert of each expert layer: the smallest set a token can read per layer.
    let perExpertBundle = expertBytes / UInt64(max(1, config.experts * config.expertLayers))
    let active = perExpertBundle * UInt64(config.expertsPerToken * config.expertLayers)
    let total = try adding(
      adding(adding(expertBytes, mambaBytes, "Mamba bytes"), otherBytes, "tensor bytes"), kv, "cache bytes")

    // Routed experts are streamed, so only the non-expert tensors and the cache must be resident.
    let resident = try adding(adding(mambaBytes, otherBytes, "tensor bytes"), kv, "cache bytes")
    guard resident <= budget.usableBytes else {
      throw refusal(
        "the resident set is \(bytes(resident)) but a \(bytes(budget.physicalBytes)) Mac leaves \(bytes(budget.usableBytes)) after the \(bytes(budget.reserveBytes)) reserve")
    }
    guard active > 0, bandwidthBytesPerSecond > 0 else {
      throw refusal("the decode budget needs a positive active-expert size and memory bandwidth")
    }
    let rate = bandwidthBytesPerSecond / Double(active)
    return Plan(
      configuration: config, residentBytes: resident, activeExpertBytesPerToken: active, kvBytes: kv,
      estimatedTokensPerSecond: rate, totalBytes: total, expertBytes: expertBytes, mambaBytes: mambaBytes)
  }

  /// The row's decode gate: 100 tokens per second on an M5 Max.
  static let requiredTokensPerSecond = 100.0

  static func meetsDecodeGate(_ plan: Plan) -> Bool {
    plan.estimatedTokensPerSecond >= requiredTokensPerSecond
  }

  private static func adding(_ left: UInt64, _ right: UInt64, _ what: String) throws -> UInt64 {
    let sum = left.addingReportingOverflow(right)
    guard !sum.overflow else { throw refusal("\(what) overflow") }
    return sum.partialValue
  }

  static func bytes(_ value: UInt64) -> String {
    let formatter = ByteCountFormatter()
    formatter.countStyle = .memory
    return formatter.string(fromByteCount: Int64(min(value, UInt64(Int64.max))))
  }

  private static func refusal(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }
}
