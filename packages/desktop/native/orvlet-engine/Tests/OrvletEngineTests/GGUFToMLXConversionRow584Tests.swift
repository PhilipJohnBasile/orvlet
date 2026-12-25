// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// GGUF-to-MLX conversion (specs/vmlx-model-conversions.md, "GGUF to MLX conversion"). The mapping
// tests need no model. The real conversion runs only when ORVLET_ENGINE_TEST_GGUF_CONVERT names a
// local qwen3 or qwen3moe GGUF; its MLX output is written to a temporary folder, loaded through the
// engine and asked a question, then removed.

import Foundation
import MLX
import Testing

@testable import OrvletEngine

@Suite(.serialized) struct GGUFToMLXConversionRow584Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "4", count: 64)

  @Test func tensorNamesMapOnlyForReviewedArchitectures() {
    #expect(EngineGGUFToMLXCommand.mlxName("token_embd.weight", architecture: "qwen3") == "model.embed_tokens.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("output.weight", architecture: "qwen3") == "lm_head.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.3.attn_q.weight", architecture: "qwen3") == "model.layers.3.self_attn.q_proj.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.3.attn_k_norm.weight", architecture: "qwen3moe") == "model.layers.3.self_attn.k_norm.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ffn_gate.weight", architecture: "qwen3") == "model.layers.0.mlp.gate_proj.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ffn_gate.weight", architecture: "qwen3moe") == nil)
    #expect(EngineGGUFToMLXCommand.mlxName("blk.7.ffn_gate_exps.weight", architecture: "qwen3moe") == "model.layers.7.mlp.switch_mlp.gate_proj.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.7.ffn_down_exps.weight", architecture: "qwen3moe") == "model.layers.7.mlp.switch_mlp.down_proj.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.7.ffn_gate_inp.weight", architecture: "qwen3moe") == "model.layers.7.mlp.gate.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.7.ffn_gate_exps.weight", architecture: "qwen3") == nil)
    #expect(EngineGGUFToMLXCommand.mlxName("blk.1.attn_qkv.weight", architecture: "qwen3") == nil, "unreviewed tensors are rejected")
    #expect(EngineGGUFToMLXCommand.mlxName("rope_freqs.weight", architecture: "qwen3") == nil)
    #expect(!EngineGGUFToMLXCommand.quantizes("model.layers.0.input_layernorm.weight"))
    #expect(!EngineGGUFToMLXCommand.quantizes("model.layers.0.self_attn.q_norm.weight"))
    #expect(!EngineGGUFToMLXCommand.quantizes("model.layers.0.mlp.gate.weight"), "the router stays in 16-bit")
    #expect(EngineGGUFToMLXCommand.quantizes("model.layers.0.mlp.switch_mlp.gate_proj.weight"))
    #expect(EngineGGUFToMLXCommand.quantizes("model.embed_tokens.weight"))
  }

  @Test func configurationAndTokenizerComeFromMetadataAndFailClosed() throws {
    let metadata: [String: Any] = [
      "qwen3moe.block_count": 2, "qwen3moe.context_length": 4096, "qwen3moe.embedding_length": 64,
      "qwen3moe.attention.head_count": 4, "qwen3moe.attention.head_count_kv": 2, "qwen3moe.attention.key_length": 16,
      "qwen3moe.attention.layer_norm_rms_epsilon": 1e-6, "qwen3moe.rope.freq_base": 1e6,
      "qwen3moe.expert_count": 8, "qwen3moe.expert_used_count": 2, "qwen3moe.expert_feed_forward_length": 32,
      "tokenizer.ggml.model": "gpt2", "tokenizer.ggml.pre": "qwen2",
      "tokenizer.ggml.tokens": ["a", "b", "ab", "<|im_end|>", "<think>"], "tokenizer.ggml.token_type": [1, 1, 1, 3, 4],
      "tokenizer.ggml.merges": ["a b"], "tokenizer.ggml.eos_token_id": 3, "tokenizer.chat_template": "{{ messages }}",
    ]
    let config = try EngineGGUFToMLXCommand.configuration(metadata: metadata, architecture: "qwen3moe", vocabularySize: 5,
      tied: false, bits: 4, groupSize: 64)
    #expect(config["model_type"] as? String == "qwen3_moe")
    #expect(config["num_experts"] as? Int == 8 && config["num_experts_per_tok"] as? Int == 2)
    #expect(config["moe_intermediate_size"] as? Int == 32 && config["head_dim"] as? Int == 16)
    #expect(config["norm_topk_prob"] as? Bool == true)
    var missing = metadata
    missing["qwen3moe.expert_count"] = nil
    #expect(throws: CoreFailure.self) {
      try EngineGGUFToMLXCommand.configuration(metadata: missing, architecture: "qwen3moe", vocabularySize: 5, tied: false, bits: 4, groupSize: 64)
    }
    let files = try EngineGGUFToMLXCommand.tokenizerFiles(metadata: metadata)
    #expect(files.vocabularySize == 5)
    let added = files.tokenizer["added_tokens"] as? [[String: Any]] ?? []
    #expect(added.map { $0["content"] as? String } == ["<|im_end|>", "<think>"])
    #expect(added.map { $0["special"] as? Bool } == [true, false])
    #expect(((files.tokenizer["model"] as? [String: Any])?["vocab"] as? [String: Int])?.count == 3)
    #expect(files.config["eos_token"] as? String == "<|im_end|>")
    #expect(files.config["chat_template"] as? String == "{{ messages }}")
    var other = metadata
    other["tokenizer.ggml.pre"] = "llama-bpe"
    #expect(throws: CoreFailure.self) { try EngineGGUFToMLXCommand.tokenizerFiles(metadata: other) }
    other = metadata
    other["tokenizer.ggml.model"] = "llama"
    #expect(throws: CoreFailure.self) { try EngineGGUFToMLXCommand.tokenizerFiles(metadata: other) }
  }

  @Test func optionsRefuseUnsupportedChoices() throws {
    let parsed = try EngineGGUFToMLXCommand.parse(["--input", "a.gguf", "--output", "b"])
    #expect(parsed == .init(input: "a.gguf", output: "b"))
    #expect(throws: CoreFailure.self) { try EngineGGUFToMLXCommand.parse(["--input", "a.gguf", "--output", "b", "--bits", "3"]) }
    #expect(throws: CoreFailure.self) { try EngineGGUFToMLXCommand.parse(["--input", "a.gguf"]) }
  }

  @Test func row3353ModelTypeAliasesNormalizeAndAdmitConverterMetadata() throws {
    #expect(EngineGGUFToMLXCommand.canonicalModelType("unlimited_ocr") == "unlimited-ocr")
    #expect(EngineGGUFToMLXCommand.canonicalModelType("deepseek_v41_text") == "deepseek_v41")
    #expect(EngineGGUFToMLXCommand.canonicalModelType("NemotronH_Nano_Omni_Reasoning_V3") == "nemotron_h_nano_omni")
    #expect(EngineGGUFToMLXCommand.architectures.contains("unlimited_ocr"))
    #expect(EngineGGUFToMLXCommand.architectures.contains("deepseek_v41_text"))
    #expect(EngineGGUFToMLXCommand.architectures.contains("NemotronH_Nano_Omni_Reasoning_V3"))

    let ocrMeta: [String: Any] = [
      "unlimited_ocr.block_count": 12, "unlimited_ocr.context_length": 4096, "unlimited_ocr.embedding_length": 1280,
      "unlimited_ocr.feed_forward_length": 6848, "unlimited_ocr.attention.head_count": 10,
      "unlimited_ocr.attention.head_count_kv": 10, "unlimited_ocr.attention.layer_norm_rms_epsilon": 1e-6,
      "unlimited_ocr.rope.freq_base": 500_000.0, "unlimited_ocr.expert_count": 64,
      "unlimited_ocr.expert_used_count": 6, "unlimited_ocr.expert_feed_forward_length": 896,
    ]
    let ocrConfig = try EngineGGUFToMLXCommand.configuration(
      metadata: ocrMeta, architecture: "unlimited_ocr", vocabularySize: 129_280, tied: false, bits: 8, groupSize: 32)
    #expect(ocrConfig["model_type"] as? String == "unlimited-ocr")
    #expect(ocrConfig["n_routed_experts"] as? Int == 64)

    let dsMeta: [String: Any] = [
      "deepseek_v41_text.block_count": 4, "deepseek_v41_text.context_length": 8192,
      "deepseek_v41_text.embedding_length": 256, "deepseek_v41_text.feed_forward_length": 512,
      "deepseek_v41_text.attention.head_count": 8, "deepseek_v41_text.attention.head_count_kv": 8,
      "deepseek_v41_text.attention.kv_lora_rank": 64, "deepseek_v41_text.attention.layer_norm_rms_epsilon": 1e-6,
      "deepseek_v41_text.rope.freq_base": 10_000.0, "deepseek_v41_text.expert_count": 16,
      "deepseek_v41_text.expert_used_count": 2, "deepseek_v41_text.expert_feed_forward_length": 128,
    ]
    let dsConfig = try EngineGGUFToMLXCommand.configuration(
      metadata: dsMeta, architecture: "deepseek_v41_text", vocabularySize: 1024, tied: false, bits: 4, groupSize: 64)
    #expect(dsConfig["model_type"] as? String == "deepseek_v41")
    #expect(dsConfig["kv_lora_rank"] as? Int == 64)

    let nemotronMeta: [String: Any] = [
      "NemotronH_Nano_Omni_Reasoning_V3.block_count": 4,
      "NemotronH_Nano_Omni_Reasoning_V3.context_length": 8192,
      "NemotronH_Nano_Omni_Reasoning_V3.embedding_length": 256,
      "NemotronH_Nano_Omni_Reasoning_V3.feed_forward_length": 512,
      "NemotronH_Nano_Omni_Reasoning_V3.attention.head_count": 8,
      "NemotronH_Nano_Omni_Reasoning_V3.attention.head_count_kv": 2,
      "NemotronH_Nano_Omni_Reasoning_V3.attention.layer_norm_rms_epsilon": 1e-5,
      "NemotronH_Nano_Omni_Reasoning_V3.rope.freq_base": 10_000.0,
    ]
    let nemotronConfig = try EngineGGUFToMLXCommand.configuration(
      metadata: nemotronMeta, architecture: "NemotronH_Nano_Omni_Reasoning_V3",
      vocabularySize: 1024, tied: true, bits: 4, groupSize: 64)
    #expect(nemotronConfig["model_type"] as? String == "nemotron_h_nano_omni")
    #expect(EngineGGUFToMLXCommand.mlxName("token_embd.weight", architecture: "NemotronH_Nano_Omni_Reasoning_V3")
      == "backbone.embeddings.weight")
  }

  // MARK: - Row 3353 publication validation (pure-CPU, synthetic tensor lists)

  private func publicationTensors(_ architecture: String,
    _ entries: [(String, [Int])]) throws -> [(EngineGGUFToMLXCommand.Tensor, String)] {
    try entries.map { (ggufName, mlxShape) in
      let mlx = try #require(EngineGGUFToMLXCommand.mlxName(ggufName, architecture: architecture))
      let tensor = EngineGGUFToMLXCommand.Tensor(
        name: ggufName, typeName: "F32", dimensions: Array(mlxShape.reversed()),
        elements: mlxShape.reduce(1, *))
      return (tensor, mlx)
    }
  }

  private func publicationConfig(hidden: Int = 64, layers: Int = 1, heads: Int = 4, kvHeads: Int = 2,
    width: Int = 16, vocab: Int = 32, intermediate: Int = 128, tied: Bool = false,
    experts: Int? = nil, moeIntermediate: Int? = nil) -> [String: Any] {
    var config: [String: Any] = [
      "hidden_size": hidden, "num_hidden_layers": layers, "num_attention_heads": heads,
      "num_key_value_heads": kvHeads, "head_dim": width, "vocab_size": vocab,
      "intermediate_size": intermediate, "tie_word_embeddings": tied,
    ]
    if let experts { config["num_experts"] = experts }
    if let moeIntermediate { config["moe_intermediate_size"] = moeIntermediate }
    return config
  }

  private func denseEntries(norms: [String] = ["attn_norm", "ffn_norm"]) -> [(String, [Int])] {
    var entries: [(String, [Int])] = [
      ("token_embd.weight", [32, 64]), ("output_norm.weight", [64]), ("output.weight", [32, 64]),
    ]
    for norm in norms { entries.append(("blk.0.\(norm).weight", [64])) }
    entries += [
      ("blk.0.attn_q.weight", [64, 64]), ("blk.0.attn_k.weight", [32, 64]),
      ("blk.0.attn_v.weight", [32, 64]), ("blk.0.attn_output.weight", [64, 64]),
      ("blk.0.ffn_gate.weight", [128, 64]), ("blk.0.ffn_up.weight", [128, 64]),
      ("blk.0.ffn_down.weight", [64, 128]),
    ]
    return entries
  }

  @Test func row3353PublicationValidationAcceptsStandardLayouts() throws {
    let llama = try #require(EngineGGUFToMLXCommand.ArchitectureProfile.lookup("llama"))
    try llama.validatePublication(publicationTensors("llama", denseEntries()), configuration: publicationConfig())

    let gemma = try #require(EngineGGUFToMLXCommand.ArchitectureProfile.lookup("gemma3"))
    try gemma.validatePublication(
      publicationTensors("gemma3", denseEntries(norms: ["attn_norm", "ffn_norm", "post_attention_norm", "post_ffw_norm"])),
      configuration: publicationConfig())

    let phi = try #require(EngineGGUFToMLXCommand.ArchitectureProfile.lookup("phi3"))
    let phiEntries: [(String, [Int])] = [
      ("token_embd.weight", [32, 64]), ("output_norm.weight", [64]), ("output.weight", [32, 64]),
      ("blk.0.attn_norm.weight", [64]), ("blk.0.ffn_norm.weight", [64]),
      ("blk.0.attn_qkv.weight", [128, 64]), ("blk.0.attn_output.weight", [64, 64]),
      ("blk.0.ffn_gate_up.weight", [256, 64]), ("blk.0.ffn_down.weight", [64, 128]),
    ]
    try phi.validatePublication(publicationTensors("phi3", phiEntries), configuration: publicationConfig())

    let glm = try #require(EngineGGUFToMLXCommand.ArchitectureProfile.lookup("glm4"))
    let glmEntries: [(String, [Int])] = [
      ("token_embd.weight", [32, 64]), ("output_norm.weight", [64]), ("output.weight", [32, 64]),
      ("blk.0.attn_norm.weight", [64]), ("blk.0.ffn_norm.weight", [64]),
      ("blk.0.post_attention_norm.weight", [64]), ("blk.0.post_ffw_norm.weight", [64]),
      ("blk.0.attn_q.weight", [64, 64]), ("blk.0.attn_k.weight", [32, 64]),
      ("blk.0.attn_v.weight", [32, 64]), ("blk.0.attn_output.weight", [64, 64]),
      ("blk.0.ffn_gate_up.weight", [256, 64]), ("blk.0.ffn_down.weight", [64, 128]),
    ]
    try glm.validatePublication(publicationTensors("glm4", glmEntries), configuration: publicationConfig())

    let qwen2Moe = try #require(EngineGGUFToMLXCommand.ArchitectureProfile.lookup("qwen2moe"))
    let moeEntries: [(String, [Int])] = [
      ("token_embd.weight", [32, 64]), ("output_norm.weight", [64]), ("output.weight", [32, 64]),
      ("blk.0.attn_norm.weight", [64]), ("blk.0.ffn_norm.weight", [64]),
      ("blk.0.attn_q.weight", [64, 64]), ("blk.0.attn_k.weight", [32, 64]),
      ("blk.0.attn_v.weight", [32, 64]), ("blk.0.attn_output.weight", [64, 64]),
      ("blk.0.ffn_gate_inp.weight", [4, 64]),
      ("blk.0.ffn_gate_exps.weight", [4, 32, 64]), ("blk.0.ffn_up_exps.weight", [4, 32, 64]),
      ("blk.0.ffn_down_exps.weight", [4, 64, 32]),
      ("blk.0.ffn_gate_shexp.weight", [32, 64]), ("blk.0.ffn_up_shexp.weight", [32, 64]),
      ("blk.0.ffn_down_shexp.weight", [64, 32]),
      ("blk.0.ffn_gate_inp_shexp.weight", [4]),
    ]
    try qwen2Moe.validatePublication(publicationTensors("qwen2moe", moeEntries),
      configuration: publicationConfig(experts: 4, moeIntermediate: 32))
  }

  @Test func row3353PublicationValidationRefusesBadGeometryAndUnqualifiedLayouts() throws {
    let llama = try #require(EngineGGUFToMLXCommand.ArchitectureProfile.lookup("llama"))
    var wrongShape = denseEntries()
    wrongShape[5] = ("blk.0.attn_q.weight", [32, 64])
    #expect(throws: CoreFailure.self) {
      try llama.validatePublication(publicationTensors("llama", wrongShape), configuration: publicationConfig())
    }
    var missing = denseEntries()
    missing.removeLast()
    #expect(throws: CoreFailure.self) {
      try llama.validatePublication(publicationTensors("llama", missing), configuration: publicationConfig())
    }
    var duplicate = denseEntries()
    duplicate.append(("blk.0.attn_q.weight", [64, 64]))
    #expect(throws: CoreFailure.self) {
      try llama.validatePublication(publicationTensors("llama", duplicate), configuration: publicationConfig())
    }
    // Unqualified layouts refuse even with a complete-looking tensor list.
    for architecture in ["deepseek2", "nemotron_h", "lfm2", "qwen3_5", "gpt_oss"] {
      let profile = try #require(EngineGGUFToMLXCommand.ArchitectureProfile.lookup(architecture))
      #expect(throws: CoreFailure.self) {
        try profile.validatePublication([], configuration: publicationConfig())
      }
    }
  }

  @Test func row3353PublicationValidationAcceptsRemainingStandardFamilies() throws {
    // Mistral and Mistral 3 share the dense layout; Mistral 3 adds q/k norms.
    let mistral = try #require(EngineGGUFToMLXCommand.ArchitectureProfile.lookup("mistral"))
    try mistral.validatePublication(publicationTensors("mistral", denseEntries()), configuration: publicationConfig())
    let mistral3 = try #require(EngineGGUFToMLXCommand.ArchitectureProfile.lookup("mistral3"))
    var mistral3Entries = denseEntries()
    mistral3Entries.append(("blk.0.attn_q_norm.weight", [16]))
    mistral3Entries.append(("blk.0.attn_k_norm.weight", [16]))
    try mistral3.validatePublication(publicationTensors("mistral3", mistral3Entries), configuration: publicationConfig())

    // Gemma 4 shares the Gemma layout with Gemma 3.
    let gemma4 = try #require(EngineGGUFToMLXCommand.ArchitectureProfile.lookup("gemma4"))
    try gemma4.validatePublication(
      publicationTensors("gemma4", denseEntries(norms: ["attn_norm", "ffn_norm", "post_attention_norm", "post_ffw_norm"])),
      configuration: publicationConfig())

    // Qwen2 requires biases and full-width RoPE geometry (head_dim == hidden / heads).
    let qwen2 = try #require(EngineGGUFToMLXCommand.ArchitectureProfile.lookup("qwen2"))
    let qwen2Entries: [(String, [Int])] = [
      ("token_embd.weight", [32, 64]), ("output_norm.weight", [64]), ("output.weight", [32, 64]),
      ("blk.0.attn_norm.weight", [64]), ("blk.0.ffn_norm.weight", [64]),
      ("blk.0.attn_q.weight", [64, 64]), ("blk.0.attn_q.bias", [64]),
      ("blk.0.attn_k.weight", [32, 64]), ("blk.0.attn_k.bias", [32]),
      ("blk.0.attn_v.weight", [32, 64]), ("blk.0.attn_v.bias", [32]),
      ("blk.0.attn_output.weight", [64, 64]),
      ("blk.0.ffn_gate.weight", [128, 64]), ("blk.0.ffn_up.weight", [128, 64]),
      ("blk.0.ffn_down.weight", [64, 128]),
    ]
    try qwen2.validatePublication(publicationTensors("qwen2", qwen2Entries),
      configuration: publicationConfig(heads: 4, kvHeads: 2, width: 16))

    // DeepSeek V1 and GLM-4 MoE use the routed-expert layout with a shared expert.
    let deepseek = try #require(EngineGGUFToMLXCommand.ArchitectureProfile.lookup("deepseek"))
    let deepseekEntries: [(String, [Int])] = [
      ("token_embd.weight", [32, 64]), ("output_norm.weight", [64]), ("output.weight", [32, 64]),
      ("blk.0.attn_norm.weight", [64]), ("blk.0.ffn_norm.weight", [64]),
      ("blk.0.attn_q.weight", [64, 64]), ("blk.0.attn_k.weight", [32, 64]),
      ("blk.0.attn_v.weight", [32, 64]), ("blk.0.attn_output.weight", [64, 64]),
      ("blk.0.ffn_gate_inp.weight", [4, 64]),
      ("blk.0.ffn_gate_exps.weight", [4, 32, 64]), ("blk.0.ffn_up_exps.weight", [4, 32, 64]),
      ("blk.0.ffn_down_exps.weight", [4, 64, 32]),
      ("blk.0.ffn_gate_shexp.weight", [32, 64]), ("blk.0.ffn_up_shexp.weight", [32, 64]),
      ("blk.0.ffn_down_shexp.weight", [64, 32]),
    ]
    try deepseek.validatePublication(publicationTensors("deepseek", deepseekEntries),
      configuration: publicationConfig(experts: 4, moeIntermediate: 32))
    let glm4Moe = try #require(EngineGGUFToMLXCommand.ArchitectureProfile.lookup("glm4moe"))
    try glm4Moe.validatePublication(publicationTensors("glm4moe", deepseekEntries),
      configuration: publicationConfig(experts: 4, moeIntermediate: 32))

    // Unlimited-OCR (via its GGUF alias) uses the same routed-expert layout.
    let ocr = try #require(EngineGGUFToMLXCommand.ArchitectureProfile.lookup("unlimited_ocr"))
    try ocr.validatePublication(publicationTensors("unlimited_ocr", deepseekEntries),
      configuration: publicationConfig(experts: 4, moeIntermediate: 32))
  }

  @Test func row3353ConfigurationBuildsForRemainingStandardFamilies() throws {
    func meta(_ arch: String, experts: Bool = false) -> [String: Any] {
      var m: [String: Any] = [
        "\(arch).block_count": 2, "\(arch).context_length": 4096, "\(arch).embedding_length": 64,
        "\(arch).feed_forward_length": 128, "\(arch).attention.head_count": 4,
        "\(arch).attention.head_count_kv": 2, "\(arch).attention.key_length": 16,
        "\(arch).attention.layer_norm_rms_epsilon": 1e-6, "\(arch).rope.freq_base": 1e6,
      ]
      if experts {
        m["\(arch).expert_count"] = 4
        m["\(arch).expert_used_count"] = 2
        m["\(arch).expert_feed_forward_length"] = 32
      }
      return m
    }
    let mistral = try EngineGGUFToMLXCommand.configuration(metadata: meta("mistral"), architecture: "mistral",
      vocabularySize: 32, tied: false, bits: 4, groupSize: 64)
    #expect(mistral["model_type"] as? String == "mistral")
    #expect(mistral["hidden_act"] as? String == "silu")
    let gemma4 = try EngineGGUFToMLXCommand.configuration(metadata: meta("gemma4"), architecture: "gemma4",
      vocabularySize: 32, tied: false, bits: 4, groupSize: 64)
    #expect(gemma4["model_type"] as? String == "gemma4_text")
    #expect(gemma4["hidden_activation"] as? String == "gelu_pytorch_tanh")
    let qwen2 = try EngineGGUFToMLXCommand.configuration(metadata: meta("qwen2"), architecture: "qwen2",
      vocabularySize: 32, tied: false, bits: 4, groupSize: 64)
    #expect(qwen2["model_type"] as? String == "qwen2")
    let deepseek = try EngineGGUFToMLXCommand.configuration(metadata: meta("deepseek", experts: true),
      architecture: "deepseek", vocabularySize: 32, tied: false, bits: 4, groupSize: 64)
    #expect(deepseek["n_routed_experts"] as? Int == 4)
    #expect(deepseek["moe_intermediate_size"] as? Int == 32)
    let glm4Moe = try EngineGGUFToMLXCommand.configuration(metadata: meta("glm4moe", experts: true),
      architecture: "glm4moe", vocabularySize: 32, tied: false, bits: 4, groupSize: 64)
    #expect(glm4Moe["model_type"] as? String == "glm4_moe")
    #expect(glm4Moe["n_routed_experts"] as? Int == 4)
  }

  @Test func row3353AllFamiliesTensorConfigAndQuantizationPolicy() throws {
    // Non-quantized key policy covers norms, norm_f, layernorms, biases, routers, gates, and 1D convs.
    for unquantized in [
      "model.norm.weight", "backbone.norm_f.weight", "model.embedding_norm.weight",
      "model.layers.0.self_attn.q_layernorm.weight", "model.layers.0.self_attn.q_proj.bias",
      "model.layers.0.mlp.gate.weight", "model.layers.0.mlp.router.weight",
      "backbone.layers.0.mixer.gate.weight", "model.layers.0.mlp.shared_expert_gate.weight",
      "backbone.layers.0.mixer.conv1d.weight", "model.layers.0.conv.conv.weight",
    ] {
      #expect(!EngineGGUFToMLXCommand.quantizes(unquantized), "expected \(unquantized) to remain 16-bit")
    }
    for quantized in [
      "model.embed_tokens.weight", "lm_head.weight", "model.layers.0.self_attn.q_proj.weight",
      "model.layers.0.mlp.switch_mlp.gate_proj.weight", "backbone.layers.0.mixer.in_proj.weight",
      "backbone.layers.0.mixer.switch_mlp.fc1.weight", "model.layers.0.feed_forward.w1.weight",
    ] {
      #expect(EngineGGUFToMLXCommand.quantizes(quantized), "expected \(quantized) to quantize")
    }

    // Qwen 3.5 dense and MoE (including GGUF aliases qwen35 / qwen35moe).
    #expect(EngineGGUFToMLXCommand.mlxName("token_embd.weight", architecture: "qwen35")
      == "language_model.model.embed_tokens.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("output.weight", architecture: "qwen3_5")
      == "language_model.lm_head.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.0.attn_qkv.weight", architecture: "qwen3_5")
      == "language_model.model.layers.0.linear_attn.in_proj_qkv.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.0.attn_qkv_gate.weight", architecture: "qwen3_5")
      == "language_model.model.layers.0.linear_attn.in_proj_z.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ssm_conv1d.weight", architecture: "qwen3_5")
      == "language_model.model.layers.0.linear_attn.conv1d.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ssm_alpha.weight", architecture: "qwen3_5")
      == "language_model.model.layers.0.linear_attn.in_proj_a.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ssm_beta.weight", architecture: "qwen3_5")
      == "language_model.model.layers.0.linear_attn.in_proj_b.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ssm_norm.weight", architecture: "qwen3_5")
      == "language_model.model.layers.0.linear_attn.norm.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ssm_out.weight", architecture: "qwen3_5")
      == "language_model.model.layers.0.linear_attn.out_proj.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.1.ffn_gate_shexp.weight", architecture: "qwen35moe")
      == "language_model.model.layers.1.mlp.shared_expert.gate_proj.weight")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.1.ffn_gate_inp_shexp.weight", architecture: "qwen3_5_moe")
      == "language_model.model.layers.1.mlp.shared_expert_gate.weight")

    // DeepSeek V2/V4.1 & GLM-MoE-DSA (latent MLA experts).
    for mlaArch in ["deepseek2", "deepseek_v41_text", "glm_moe_dsa", "glm-dsa"] {
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.attn_q_a.weight", architecture: mlaArch)
        == "model.layers.0.self_attn.q_a_proj.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.attn_q_b.weight", architecture: mlaArch)
        == "model.layers.0.self_attn.q_b_proj.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.attn_q_a_norm.weight", architecture: mlaArch)
        == "model.layers.0.self_attn.q_a_layernorm.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.attn_kv_a_mqa.weight", architecture: mlaArch)
        == "model.layers.0.self_attn.kv_a_proj_with_mqa.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.attn_kv_a_norm.weight", architecture: mlaArch)
        == "model.layers.0.self_attn.kv_a_layernorm.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.attn_kv_b.weight", architecture: mlaArch)
        == "model.layers.0.self_attn.kv_b_proj.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.attn_k.weight", architecture: mlaArch) == nil)
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.attn_v.weight", architecture: mlaArch) == nil)
    }

    // GLM-4 and GLM-4-MoE attention bias admission + publication validation.
    #expect(EngineGGUFToMLXCommand.mlxName("blk.0.attn_q.bias", architecture: "glm4")
      == "model.layers.0.self_attn.q_proj.bias")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.0.attn_k.bias", architecture: "glm4moe")
      == "model.layers.0.self_attn.k_proj.bias")
    #expect(EngineGGUFToMLXCommand.mlxName("blk.0.attn_output.bias", architecture: "glm4") == nil)
    let glmProfile = try #require(EngineGGUFToMLXCommand.ArchitectureProfile.lookup("glm4"))
    let glmBiasedEntries: [(String, [Int])] = [
      ("token_embd.weight", [32, 64]), ("output_norm.weight", [64]), ("output.weight", [32, 64]),
      ("blk.0.attn_norm.weight", [64]), ("blk.0.ffn_norm.weight", [64]),
      ("blk.0.post_attention_norm.weight", [64]), ("blk.0.post_ffw_norm.weight", [64]),
      ("blk.0.attn_q.weight", [64, 64]), ("blk.0.attn_q.bias", [64]),
      ("blk.0.attn_k.weight", [32, 64]), ("blk.0.attn_k.bias", [32]),
      ("blk.0.attn_v.weight", [32, 64]), ("blk.0.attn_v.bias", [32]),
      ("blk.0.attn_output.weight", [64, 64]),
      ("blk.0.ffn_gate_up.weight", [256, 64]), ("blk.0.ffn_down.weight", [64, 128]),
    ]
    try glmProfile.validatePublication(publicationTensors("glm4", glmBiasedEntries), configuration: publicationConfig())

    // LFM2 / LFM3 short-convolution + feed-forward mappings.
    for lfmArch in ["lfm2", "lfm3"] {
      #expect(EngineGGUFToMLXCommand.mlxName("output_norm.weight", architecture: lfmArch) == "model.embedding_norm.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.attn_norm.weight", architecture: lfmArch) == "model.layers.0.operator_norm.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.attn_output.weight", architecture: lfmArch) == "model.layers.0.self_attn.out_proj.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.attn_q_norm.weight", architecture: lfmArch) == "model.layers.0.self_attn.q_layernorm.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.shortconv.in_proj.weight", architecture: lfmArch) == "model.layers.0.conv.in_proj.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.shortconv.conv.weight", architecture: lfmArch) == "model.layers.0.conv.conv.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ffn_gate.weight", architecture: lfmArch) == "model.layers.0.feed_forward.w1.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ffn_down.weight", architecture: lfmArch) == "model.layers.0.feed_forward.w2.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ffn_up.weight", architecture: lfmArch) == "model.layers.0.feed_forward.w3.weight")
    }

    // Nemotron-H Mamba SSM + MoE mixer mappings (including NemotronH_Nano_Omni_Reasoning_V3 alias).
    for nemArch in ["nemotron_h", "nemotron_h_nano_omni", "NemotronH_Nano_Omni_Reasoning_V3"] {
      #expect(EngineGGUFToMLXCommand.mlxName("token_embd.weight", architecture: nemArch) == "backbone.embeddings.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("output_norm.weight", architecture: nemArch) == "backbone.norm_f.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.attn_norm.weight", architecture: nemArch) == "backbone.layers.0.norm.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ssm_conv1d.weight", architecture: nemArch) == "backbone.layers.0.mixer.conv1d.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ssm_conv1d.bias", architecture: nemArch) == "backbone.layers.0.mixer.conv1d.bias")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ffn_gate_inp.weight", architecture: nemArch) == "backbone.layers.0.mixer.gate.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ffn_up_exps.weight", architecture: nemArch) == "backbone.layers.0.mixer.switch_mlp.fc1.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ffn_down_exps.weight", architecture: nemArch) == "backbone.layers.0.mixer.switch_mlp.fc2.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ffn_up_shexp.weight", architecture: nemArch) == "backbone.layers.0.mixer.shared_experts.up_proj.weight")
      #expect(EngineGGUFToMLXCommand.mlxName("blk.0.ffn_down_shexp.weight", architecture: nemArch) == "backbone.layers.0.mixer.shared_experts.down_proj.weight")
    }

    // Config output checks for Llama, Phi-3, GLM-4 (partial rotary), Qwen3.5 (nested text_config),
    // LFM2/LFM3, DeepSeek2, GLM-MoE-DSA, and Nemotron-H MoE.
    func baseMeta(_ arch: String) -> [String: Any] {
      [
        "\(arch).block_count": 2, "\(arch).context_length": 4096, "\(arch).embedding_length": 64,
        "\(arch).feed_forward_length": 128, "\(arch).attention.head_count": 4,
        "\(arch).attention.head_count_kv": 2, "\(arch).attention.key_length": 16,
        "\(arch).attention.layer_norm_rms_epsilon": 1e-5, "\(arch).rope.freq_base": 500_000.0,
      ]
    }
    let llamaCfg = try EngineGGUFToMLXCommand.configuration(metadata: baseMeta("llama"), architecture: "llama",
      vocabularySize: 64, tied: true, bits: 4, groupSize: 32)
    #expect(llamaCfg["model_type"] as? String == "llama" && llamaCfg["hidden_act"] as? String == "silu")

    let phiCfg = try EngineGGUFToMLXCommand.configuration(metadata: baseMeta("phi3"), architecture: "phi3",
      vocabularySize: 64, tied: false, bits: 4, groupSize: 32)
    #expect(phiCfg["model_type"] as? String == "phi3" && phiCfg["architectures"] as? [String] == ["Phi3ForCausalLM"])

    var glmMeta = baseMeta("glm4")
    glmMeta["glm4.rope.dimension_count"] = 8
    let glmCfg = try EngineGGUFToMLXCommand.configuration(metadata: glmMeta, architecture: "glm4",
      vocabularySize: 64, tied: false, bits: 4, groupSize: 32)
    #expect(glmCfg["partial_rotary_factor"] as? Double == 0.5)

    var q35Meta = baseMeta("qwen3_5_moe")
    q35Meta["qwen3_5_moe.expert_count"] = 8
    q35Meta["qwen3_5_moe.expert_used_count"] = 2
    q35Meta["qwen3_5_moe.expert_feed_forward_length"] = 32
    let q35Cfg = try EngineGGUFToMLXCommand.configuration(metadata: q35Meta, architecture: "qwen35moe",
      vocabularySize: 64, tied: false, bits: 4, groupSize: 32)
    #expect(q35Cfg["model_type"] as? String == "qwen3_5_moe")
    let q35Text = try #require(q35Cfg["text_config"] as? [String: Any])
    #expect(q35Text["model_type"] as? String == "qwen3_5_moe_text")
    #expect(q35Text["num_experts"] as? Int == 8)

    let lfmCfg = try EngineGGUFToMLXCommand.configuration(metadata: baseMeta("lfm3"), architecture: "lfm3",
      vocabularySize: 64, tied: true, bits: 4, groupSize: 32)
    #expect(lfmCfg["model_type"] as? String == "lfm3" && lfmCfg["architectures"] as? [String] == ["Lfm3ForCausalLM"])

    var nemMoeMeta = baseMeta("NemotronH_Nano_Omni_Reasoning_V3")
    nemMoeMeta["NemotronH_Nano_Omni_Reasoning_V3.expert_count"] = 16
    nemMoeMeta["NemotronH_Nano_Omni_Reasoning_V3.expert_used_count"] = 2
    nemMoeMeta["NemotronH_Nano_Omni_Reasoning_V3.expert_feed_forward_length"] = 32
    let nemMoeCfg = try EngineGGUFToMLXCommand.configuration(metadata: nemMoeMeta,
      architecture: "NemotronH_Nano_Omni_Reasoning_V3", vocabularySize: 64, tied: true, bits: 4, groupSize: 32)
    #expect(nemMoeCfg["model_type"] as? String == "nemotron_h_nano_omni")
    #expect(nemMoeCfg["n_routed_experts"] as? Int == 16)
    #expect(nemMoeCfg["moe_intermediate_size"] as? Int == 32)
  }

  @Test func row3353PureCPUSafetensorsAndConfigRoundTripAcrossFamilies() throws {
    try Device.withDefaultDevice(.cpu) {
      let root = FileManager.default.temporaryDirectory
        .appendingPathComponent("orvlet-row3353-roundtrip-\(UUID().uuidString)", isDirectory: true)
      defer { try? FileManager.default.removeItem(at: root) }

      struct FamilyCase {
        let architecture: String
        let expectedModelType: String
        let entries: [(String, [Int])]
        let experts: Bool
      }

      let glmEntries: [(String, [Int])] = [
        ("token_embd.weight", [32, 64]), ("output_norm.weight", [64]), ("output.weight", [32, 64]),
        ("blk.0.attn_norm.weight", [64]), ("blk.0.ffn_norm.weight", [64]),
        ("blk.0.post_attention_norm.weight", [64]), ("blk.0.post_ffw_norm.weight", [64]),
        ("blk.0.attn_q.weight", [64, 64]), ("blk.0.attn_q.bias", [64]),
        ("blk.0.attn_k.weight", [32, 64]), ("blk.0.attn_k.bias", [32]),
        ("blk.0.attn_v.weight", [32, 64]), ("blk.0.attn_v.bias", [32]),
        ("blk.0.attn_output.weight", [64, 64]),
        ("blk.0.ffn_gate_up.weight", [256, 64]), ("blk.0.ffn_down.weight", [64, 128]),
      ]
      let ocrEntries: [(String, [Int])] = [
        ("token_embd.weight", [32, 64]), ("output_norm.weight", [64]), ("output.weight", [32, 64]),
        ("blk.0.attn_norm.weight", [64]), ("blk.0.ffn_norm.weight", [64]),
        ("blk.0.attn_q.weight", [64, 64]), ("blk.0.attn_k.weight", [32, 64]),
        ("blk.0.attn_v.weight", [32, 64]), ("blk.0.attn_output.weight", [64, 64]),
        ("blk.0.ffn_gate_inp.weight", [4, 64]),
        ("blk.0.ffn_gate_exps.weight", [4, 32, 64]), ("blk.0.ffn_up_exps.weight", [4, 32, 64]),
        ("blk.0.ffn_down_exps.weight", [4, 64, 32]),
        ("blk.0.ffn_gate_shexp.weight", [32, 64]), ("blk.0.ffn_up_shexp.weight", [32, 64]),
        ("blk.0.ffn_down_shexp.weight", [64, 32]),
      ]

      let cases: [FamilyCase] = [
        .init(architecture: "llama", expectedModelType: "llama", entries: denseEntries(), experts: false),
        .init(architecture: "gemma4", expectedModelType: "gemma4_text",
          entries: denseEntries(norms: ["attn_norm", "ffn_norm", "post_attention_norm", "post_ffw_norm"]), experts: false),
        .init(architecture: "glm4", expectedModelType: "glm4", entries: glmEntries, experts: false),
        .init(architecture: "unlimited_ocr", expectedModelType: "unlimited-ocr", entries: ocrEntries, experts: true),
      ]

      for family in cases {
        var meta: [String: Any] = [
          "\(family.architecture).block_count": 1, "\(family.architecture).context_length": 2048,
          "\(family.architecture).embedding_length": 64, "\(family.architecture).feed_forward_length": 128,
          "\(family.architecture).attention.head_count": 4, "\(family.architecture).attention.head_count_kv": 2,
          "\(family.architecture).attention.key_length": 16,
          "\(family.architecture).attention.layer_norm_rms_epsilon": 1e-6, "\(family.architecture).rope.freq_base": 1e5,
        ]
        if family.experts {
          meta["\(family.architecture).expert_count"] = 4
          meta["\(family.architecture).expert_used_count"] = 2
          meta["\(family.architecture).expert_feed_forward_length"] = 32
        }
        let config = try EngineGGUFToMLXCommand.configuration(
          metadata: meta, architecture: family.architecture, vocabularySize: 32, tied: false, bits: 4, groupSize: 32)
        let profile = try #require(EngineGGUFToMLXCommand.ArchitectureProfile.lookup(family.architecture))
        let validated = try publicationTensors(family.architecture, family.entries)
        try profile.validatePublication(validated, configuration: config)

        let syntheticTensors: [(key: String, weight: MLXArray)] = validated.map { (_, mlxKey) in
          let shape = family.entries.first(where: { EngineGGUFToMLXCommand.mlxName($0.0, architecture: family.architecture) == mlxKey })!.1
          let count = shape.reduce(1, *)
          let values = (0..<count).map { Float(($0 % 17) - 8) * 0.0625 }
          return (mlxKey, MLXArray(values, shape).asType(.bfloat16))
        }

        let dir = root.appendingPathComponent(family.architecture, isDirectory: true)
        let result = try EngineGGUFToMLXCommand.writeMappedCheckpoint(
          tensors: syntheticTensors, configuration: config, bits: 4, groupSize: 32, to: dir, clearGPUCache: false)
        #expect(result.quantizedTensors > 0)
        #expect(result.totalBytes > 0)

        let configData = try Data(contentsOf: dir.appendingPathComponent("config.json"))
        let loadedConfig = try #require(try JSONSerialization.jsonObject(with: configData) as? [String: Any])
        #expect(loadedConfig["model_type"] as? String == family.expectedModelType)

        let indexData = try Data(contentsOf: dir.appendingPathComponent("model.safetensors.index.json"))
        let loadedIndex = try #require(try JSONSerialization.jsonObject(with: indexData) as? [String: Any])
        let weightMap = try #require(loadedIndex["weight_map"] as? [String: String])
        #expect(weightMap == result.weightMap)

        let reloaded = try MLX.loadArrays(url: dir.appendingPathComponent("model.safetensors"))
        #expect(Set(reloaded.keys) == Set(weightMap.keys))
        // Norms, biases and MoE routers remain bfloat16; linear projections & expert stacks are quantized.
        #expect(reloaded["model.norm.weight"]?.dtype == .bfloat16)
        #expect(reloaded["model.layers.0.self_attn.q_proj.scales"] != nil)
        #expect(reloaded["model.layers.0.self_attn.q_proj.weight"]?.dtype == .uint32)
        if family.architecture == "glm4" {
          #expect(reloaded["model.layers.0.self_attn.q_proj.bias"]?.dtype == .bfloat16)
          #expect(reloaded["model.layers.0.self_attn.q_proj.bias"]?.shape == [64])
        }
        if family.experts {
          #expect(reloaded["model.layers.0.mlp.gate.weight"]?.dtype == .bfloat16)
          #expect(reloaded["model.layers.0.mlp.switch_mlp.gate_proj.scales"] != nil)
        }
      }
    }
  }

  @Test func aRealGGUFConvertsLoadsAndAnswers() async throws {
    guard let source = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_GGUF_CONVERT"] else {
      print("skipped: set ORVLET_ENGINE_TEST_GGUF_CONVERT to a local qwen3 or qwen3moe GGUF")
      return
    }
    let root = URL(fileURLWithPath: ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_GGUF_CONVERT_ROOT"]
      ?? FileManager.default.temporaryDirectory.path).appendingPathComponent("orvlet-row584-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let models = root.appendingPathComponent("models", isDirectory: true)
    try FileManager.default.createDirectory(at: models, withIntermediateDirectories: true)
    let output = models.appendingPathComponent("converted")
    let lines = LockedBox([String]())
    let status = await EngineGGUFToMLXCommand.run(["--input", source, "--output", output.path]) { line in
      lines.value.append(line)
    }
    let receiptText = lines.value.joined(separator: "\n")
    print("[row584] receipt: \(receiptText)")
    if let path = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_GGUF_CONVERT_RECEIPT"] {
      try? Data(receiptText.utf8).write(to: URL(fileURLWithPath: path))
    }
    #expect(status == 0)
    let receipt = try #require(try JSONSerialization.jsonObject(with: Data(receiptText.utf8)) as? [String: Any])
    #expect(receipt["rejectedTensors"] as? Int == 0)
    #expect(receipt["tokenizerMismatches"] as? Int == 0)
    #expect(!FileManager.default.fileExists(atPath: output.path + ".partial"))
    // A second conversion into the same folder is refused and leaves it intact.
    let again = await EngineGGUFToMLXCommand.run(["--input", source, "--output", output.path]) { _ in }
    #expect(again == 1)

    var options = EngineOptions()
    options.home = root.path
    options.modelsDirectory = models.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let listed = await host.models(refresh: true)
    print("[row584] library: \(listed.map { "\($0.id) \($0.format) \($0.kind)" })")
    let entry = try #require(listed.first { $0.id == "orvlet/converted" }, "the converted model is in the library")
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    func ask(_ question: String) async throws -> String {
      var body: [String: Any] = ["model": entry.id, "temperature": 0, "max_tokens": 24,
        "messages": [["role": "user", "content": question]]]
      body["chat_template_kwargs"] = ["enable_thinking": false]
      let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.token,
        body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
      let json = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
      #expect(reply.status == 200, "\(json)")
      let text = (((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any])?["content"] as? String) ?? ""
      print("[row584] \(question) -> \(text)")
      return text
    }
    #expect(try await ask("What is the capital of France? Answer with one word.").contains("Paris"))
    #expect(try await ask("What is the largest planet in the Solar System? Answer with one word.").contains("Jupiter"))
    await host.shutdown()
  }
}
