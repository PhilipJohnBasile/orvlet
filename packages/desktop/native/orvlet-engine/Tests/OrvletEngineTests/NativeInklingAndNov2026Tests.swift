// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

@Suite("Native Inkling Family & Latest Nov 2026 Models")
struct NativeInklingAndNov2026Tests {
  private static func jsonData(_ object: [String: Any]) throws -> Data {
    try JSONSerialization.data(withJSONObject: object)
  }

  private static func assertClose(_ a: MLXArray, _ b: MLXArray, tol: Float = 1e-2, _ label: String) {
    let diff = abs(a.asType(.float32) - b.asType(.float32))
    let maxDiff = diff.max().item(Float.self)
    #expect(maxDiff.isFinite && maxDiff <= tol, "\(label): maxDiff=\(maxDiff) > tol=\(tol)")
  }

  // MARK: - 1. Registry, Readiness & Model Patches

  @Test func registersAllInklingAndNov2026ModelTypesInLLMRegistryAndModelFamilies() async {
    await NativePopularModelFamiliesRegistration.registerAll()
    let expected: [String] = [
      "inkling_mm_model", "inkling2", "inkling2_loop", "inkling2_loop_text",
      "aion_instruct", "sensenova_loop", "maxwell_moe", "olala", "kimi_k3", "kimi_k31",
      "hy4_flash", "hy4", "hy_v4", "hy_v4_vl", "hunyuan_v4_flash", "hunyuan_v4",
    ]
    for modelType in expected {
      let inRegistry = await LLMTypeRegistry.shared.contains(modelType)
      #expect(inRegistry, "Expected LLMTypeRegistry to contain \(modelType)")
      #expect(NativeModelFamilies.language.contains(modelType), "Expected NativeModelFamilies.language to contain \(modelType)")
      #expect(NativeModelFamilies.registered(modelType), "Expected NativeModelFamilies.registered(\(modelType)) == true")
    }
    for ggufArch in [
      "inkling2", "inkling2_loop", "deepseek41", "minimax-m3", "kimi-k3", "kimi-k31",
      "sensenova_u1", "domynedge", "ricursive", "k2-horizon", "beam", "kolibri1",
    ] {
      #expect(GGUFModelMetadata.chatArchitectures.contains(ggufArch), "Expected GGUF chatArchitectures to contain \(ggufArch)")
    }
  }

  @Test func architecturePatchesCoverInklingAndNov2026StopMarkers() {
    var inklingCfg = ResolvedModelConfiguration(directory: URL(fileURLWithPath: "/tmp/inkling2-loop-test"))
    let inklingPatch = ArchitectureModelPatches.apply(
      to: &inklingCfg, modelType: "inkling2_loop",
      singleTokens: ["<|content_model_end_sampling|>", "<|endoftext|>", "<|end_message|>"])
    #expect(inklingPatch != nil)
    #expect(inklingCfg.extraEOSTokens.contains("<|content_model_end_sampling|>"))
    #expect(inklingCfg.stopStrings.contains("<|content_model_end_sampling|>"))
    // `<|end_message|>` (id 200010) ends the thinking block, NOT the turn, so it must never be an EOS stop marker.
    #expect(!inklingCfg.extraEOSTokens.contains("<|end_message|>"))
    #expect(!inklingCfg.stopStrings.contains("<|end_message|>"))

    var aionCfg = ResolvedModelConfiguration(directory: URL(fileURLWithPath: "/tmp/aion-test"))
    let aionPatch = ArchitectureModelPatches.apply(
      to: &aionCfg, modelType: "aion_instruct",
      singleTokens: ["<|endoftext|>", "<|im_end|>"])
    #expect(aionPatch?.endTokens.contains("<|im_end|>") == true)

    var hy4Cfg = ResolvedModelConfiguration(directory: URL(fileURLWithPath: "/tmp/hy4-test"))
    let hy4Patch = ArchitectureModelPatches.apply(
      to: &hy4Cfg, modelType: "hy_v4",
      singleTokens: ["<|eos|>"])
    #expect(hy4Patch?.endTokens == ["<|eos|>"])

    // Olala channel wrapper stripping across per-token chunk boundaries
    var olalaFilter = CohereTextMarkerFilter(markers: CohereTextMarkerFilter.olalaMarkers)
    let clean = olalaFilter.append("<|channel_start|>")
      + olalaFilter.append("final")
      + olalaFilter.append("<|content|>")
      + olalaFilter.append("Hello Olala!")
      + olalaFilter.append("<|channel_end|>")
      + olalaFilter.finish()
    #expect(clean == "Hello Olala!")
  }

  // MARK: - 2. Full Thinking Machines Inkling Family Configs, Geometry & Forward Parity

  @Test func decodesAndPricesAllPublishedInklingFamilyConfigs() async throws {
    // 1. Inkling 1T (`inkling_mm_model`)
    let inkling1T: [String: Any] = [
      "model_type": "inkling_mm_model",
      "text_config": [
        "model_type": "inkling2",
        "hidden_size": 7168, "num_hidden_layers": 66, "vocab_size": 201024, "unpadded_vocab_size": 200058,
        "num_attention_heads": 64, "num_key_value_heads": 8, "head_dim": 128,
        "swa_num_attention_heads": 64, "swa_num_key_value_heads": 16, "swa_head_dim": 128,
        "sliding_window_size": 1024, "local_layer_ids": (0..<66).filter { ($0 + 1) % 6 != 0 },
        "sconv_kernel_size": 4, "max_position_embeddings": 262144,
        "num_routed_experts": 256, "experts_per_token": 6, "num_shared_experts": 2,
        "intermediate_size": 2048, "dense_intermediate_size": 16384, "dense_mlp_idx": 1,
      ],
    ]
    let d1T = try Self.jsonData(inkling1T)
    let c1T = try InklingConfiguration.decode(from: d1T)
    #expect(c1T.hiddenLayers == 66)
    #expect(c1T.swaKvHeads == 16)
    let g1T = try KVCacheGeometry(config: inkling1T)
    #expect(g1T.fullAttentionLayers == 11)
    #expect(g1T.slidingLayers == 55)
    #expect(g1T.stateLayers == 66)
    #expect(g1T.slidingKVHeads == 16)
    #expect(g1T.refusesQuantizedKV == true)
    let r1T = await NativeModelReadiness.assess(d1T, hasProcessor: false)
    #expect(r1T.loader == .language)

    // 2. Inkling-2-Mini (`inkling2_loop`, 24 physical -> 48 logical: 40 sliding + 8 full)
    let mini: [String: Any] = [
      "model_type": "inkling2_loop",
      "text_config": [
        "model_type": "inkling2_loop_text",
        "hidden_size": 2304, "num_hidden_layers": 24, "vocab_size": 201024, "unpadded_vocab_size": 200058,
        "num_attention_heads": 24, "num_key_value_heads": 8, "head_dim": 128,
        "swa_num_attention_heads": 24, "swa_num_key_value_heads": 8, "swa_head_dim": 128,
        "sliding_window_size": 1024, "local_layer_ids": (0..<24).filter { ($0 + 1) % 6 != 0 },
        "sconv_kernel_size": 4, "max_position_embeddings": 1048576,
        "num_routed_experts": 128, "experts_per_token": 8, "num_shared_experts": 0,
        "intermediate_size": 1152, "dense_intermediate_size": 1152, "dense_mlp_idx": 0,
        "loop_config": ["core_start": 6, "core_end": 18, "num_passes": 3, "gate_rank": 64, "is_varloop": false],
      ],
    ]
    let dMini = try Self.jsonData(mini)
    let cMini = try InklingConfiguration.decode(from: dMini)
    #expect(cMini.loopConfig?.coreStart == 6 && cMini.loopConfig?.coreEnd == 18 && cMini.loopConfig?.numPasses == 3)
    let gMini = try KVCacheGeometry(config: mini)
    #expect(gMini.fullAttentionLayers == 8)
    #expect(gMini.slidingLayers == 40)
    #expect(gMini.stateLayers == 48)
    #expect(gMini.slidingWindow == 1024)
    #expect(gMini.refusesQuantizedKV == true)
    let rMini = await NativeModelReadiness.assess(dMini, hasProcessor: false)
    #expect(rMini.loader == .language)
    #expect(NativeModelLoadConfiguration.requiresReasoning(label: "thinkingmachines/Inkling-2-Mini", family: "inkling2_loop") == false)

    // 3. TML-d24-varloop-research (`is_varloop: true`)
    var varloop = mini
    var varText = (varloop["text_config"] as! [String: Any])
    varText["loop_config"] = ["core_start": 6, "core_end": 18, "num_passes": 3, "gate_rank": 64, "is_varloop": true]
    varloop["text_config"] = varText
    let cVar = try InklingConfiguration.decode(from: try Self.jsonData(varloop))
    #expect(cVar.loopConfig?.isVarloop == true)
  }

  @Test func inklingLoopedAndVarloopForwardMatchesIncrementalCachedDecode() throws {
    let tinyCfg: [String: Any] = [
      "model_type": "inkling2_loop",
      "text_config": [
        "model_type": "inkling2_loop_text",
        "hidden_size": 64, "num_hidden_layers": 4, "vocab_size": 128, "unpadded_vocab_size": 120,
        "num_attention_heads": 4, "num_key_value_heads": 2, "head_dim": 16,
        "swa_num_attention_heads": 4, "swa_num_key_value_heads": 2, "swa_head_dim": 16,
        "sliding_window_size": 16, "local_layer_ids": [0, 1, 2],
        "d_rel": 8, "rel_extent": 16, "sconv_kernel_size": 4,
        "layers_per_attn_res_block": 2, "max_position_embeddings": 256,
        "num_routed_experts": 4, "experts_per_token": 2, "num_shared_experts": 1,
        "intermediate_size": 32, "dense_intermediate_size": 48, "dense_mlp_idx": 1,
        "final_logit_softcapping": 30.0,
        "loop_config": ["core_start": 1, "core_end": 3, "num_passes": 2, "gate_rank": 16, "is_varloop": true],
      ],
    ]
    let config = try InklingConfiguration.decode(from: try Self.jsonData(tinyCfg))
    let model = InklingModel(config)
    eval(model)

    // Default 2-pass loop cache length: layers 0 (1x), 1 (2x), 2 (2x), 3 (1x) = 6 logical slots.
    let cache = model.newCache(parameters: nil)
    #expect(cache.count == 6)

    let tokens = MLXArray([Int32(3), 11, 27, 42, 7]).reshaped(1, 5)
    let fullLogits = model(tokens, cache: nil)
    eval(fullLogits)
    #expect(fullLogits.shape == [1, 5, 120])

    let prefillLogits = model(tokens[0..., 0..<4], cache: cache)
    let stepLogits = model(tokens[0..., 4..<5], cache: cache)
    eval(prefillLogits, stepLogits)
    Self.assertClose(fullLogits[0..., 4..<5, 0...], stepLogits, tol: 2e-2, "Inkling looped incremental decode parity")

    // Varloop override passes = 3 -> 1 + 2*3 + 1 = 8 logical cache slots.
    let varCache = model.newCache(overridePasses: 3)
    #expect(varCache.count == 8)
    let varOut = model(tokens, cache: varCache, overridePasses: 3)
    eval(varOut)
    #expect(varOut.shape == [1, 5, 120])

    // Weight sanitizer strips model.visual.*, translates model.llm.* -> model.language_model.*,
    // remaps w13_weight/w2_weight, and merges cross_pass_queries + cross_pass_kv_queries.
    let dummy = MLXArray.zeros([4, 4])
    let crossQ = MLXArray.zeros([2, 2, 64])
    let crossKV = MLXArray.zeros([2, 2, 64])
    let sanitized = model.sanitize(weights: [
      "model.visual.patch_embed.weight": dummy,
      "model.llm.unembed.weight": dummy,
      "model.llm.layers.1.mlp.experts.w13_weight": dummy,
      "model.llm.layers.1.mlp.experts.w2_weight": dummy,
      "model.llm.cross_pass_queries": crossQ,
      "model.llm.cross_pass_kv_queries": crossKV,
    ])
    #expect(sanitized["model.visual.patch_embed.weight"] == nil)
    #expect(sanitized["lm_head.weight"] != nil)
    #expect(sanitized["model.language_model.layers.1.mlp.experts.gate_up_proj.weight"] != nil)
    #expect(sanitized["model.language_model.layers.1.mlp.experts.down_proj.weight"] != nil)
    #expect(sanitized["model.language_model.message_input.query"]?.shape == [2, 4, 64])
  }

  // MARK: - 3. Microsoft Aion-1.0-Instruct (`aion_instruct`)

  @Test func aionInstructForwardMatchesIncrementalCachedDecodeWithDualRoPE() async throws {
    let cfgObj: [String: Any] = [
      "model_type": "aion_instruct",
      "hidden_size": 64, "intermediate_size": 128, "num_hidden_layers": 4,
      "num_attention_heads": 4, "num_key_value_heads": 2, "head_dim": 16,
      "vocab_size": 128, "max_position_embeddings": 32768,
      "rms_norm_eps": 1e-6, "tie_word_embeddings": true, "attention_bias": false,
      "sliding_window": 16,
      "layer_types": ["sliding_attention", "sliding_attention", "sliding_attention", "full_attention"],
      "rope_parameters": [
        "full_attention": [
          "rope_type": "yarn", "rope_theta": 32000.0, "factor": 16.0,
          "original_max_position_embeddings": 2048, "beta_fast": 32.0, "beta_slow": 1.0,
        ],
        "sliding_attention": ["rope_type": "default", "rope_theta": 32000.0],
      ],
    ]
    let data = try Self.jsonData(cfgObj)
    let readiness = await NativeModelReadiness.assess(data, hasProcessor: false)
    #expect(readiness.loader == .language)
    let geom = try KVCacheGeometry(config: cfgObj)
    #expect(geom.fullAttentionLayers == 1 && geom.slidingLayers == 3 && geom.slidingWindow == 16)

    let model = AionInstructModel(try AionInstructConfiguration.decode(from: data))
    eval(model)
    let tokens = MLXArray([Int32(2), 9, 14, 21, 33]).reshaped(1, 5)
    let full = model(tokens, cache: nil)
    let cache = model.newCache(parameters: nil)
    _ = model(tokens[0..., 0..<4], cache: cache)
    let step = model(tokens[0..., 4..<5], cache: cache)
    eval(full, step)
    Self.assertClose(full[0..., 4..<5, 0...], step, tol: 1e-2, "AionInstruct incremental decode parity")
  }

  // MARK: - 4. SenseNova-Loop-9B (`sensenova_loop`), Maxwell (`maxwell_moe`), Olala (`olala`), Hy4 (`hy_v4`)

  @Test func senseNovaLoopOlalaAndHy4DecodeAndForwardCleanly() async throws {
    // SenseNova-Loop with real hybrid linear_attention (GatedDeltaNet) + full_attention + Sinkhorn mHC + loop_settings
    let snObj: [String: Any] = [
      "model_type": "sensenova_loop",
      "text_config": [
        "hidden_size": 64, "intermediate_size": 128, "num_hidden_layers": 4,
        "num_attention_heads": 4, "num_key_value_heads": 2, "head_dim": 16,
        "linear_num_key_heads": 2, "linear_num_value_heads": 4,
        "linear_key_head_dim": 16, "linear_value_head_dim": 16, "linear_conv_kernel_dim": 4,
        "vocab_size": 128, "max_position_embeddings": 4096,
        "rms_norm_eps": 1e-6, "rope_parameters": ["rope_theta": 1000000.0, "partial_rotary_factor": 0.25],
        "layer_types": ["linear_attention", "linear_attention", "full_attention", "linear_attention"],
      ],
      "loop_settings": ["start": 1, "end": 3, "eval_count": 2, "counts": [2]],
      "mhc": ["start": 1, "end": 3, "streams": 2, "iterations": 5, "fixed_identity": false, "pre_scale": 1.0],
    ]
    let snData = try Self.jsonData(snObj)
    #expect((await NativeModelReadiness.assess(snData, hasProcessor: false)).loader == .language)
    let snGeom = try KVCacheGeometry(config: snObj)
    // Execution plan [0(lin), 1(lin), 2(full), 1(lin), 2(full), 3(lin)] => 2 full + 4 linear
    #expect(snGeom.fullAttentionLayers == 2 && snGeom.stateLayers == 4 && snGeom.refusesQuantizedKV == true)
    let snModel = SenseNovaLoopModel(try SenseNovaLoopConfiguration.decode(from: snData))
    eval(snModel)
    let tokens = MLXArray([Int32(1), 5, 10, 15, 22]).reshaped(1, 5)
    let snCache = snModel.newCache(parameters: nil)
    #expect(snCache.count == 6)
    #expect(snCache[0] is MambaCache && snCache[2] is KVCacheSimple && snCache[4] is KVCacheSimple)
    let snFull = snModel(tokens, cache: nil)
    _ = snModel(tokens[0..., 0..<4], cache: snCache)
    let snStep = snModel(tokens[0..., 4..<5], cache: snCache)
    eval(snFull, snStep)
    Self.assertClose(snFull[0..., 4..<5, 0...], snStep, tol: 2e-2, "SenseNovaLoop hybrid GDN+full incremental decode parity")

    // Verify SenseNova-Loop checkpoint sanitizer: strips visual/mtp, rewrites prefix, transposes conv1d, shifts zero-centered norms (not linear_attn.norm)
    let convRaw = MLXArray.zeros([96, 1, 4])
    let zeroNorm = MLXArray.zeros([64])
    let gdnNorm = MLXArray.ones([16])
    let snSanitized = snModel.sanitize(weights: [
      "model.visual.patch_embed.weight": MLXArray.zeros([4, 4]),
      "mtp.fc.weight": MLXArray.zeros([4, 4]),
      "model.language_model.layers.0.linear_attn.conv1d.weight": convRaw,
      "model.language_model.layers.0.input_layernorm.weight": zeroNorm,
      "model.language_model.layers.0.linear_attn.norm.weight": gdnNorm,
      "model.language_model.norm.weight": zeroNorm,
    ])
    #expect(snSanitized["model.visual.patch_embed.weight"] == nil)
    #expect(snSanitized["mtp.fc.weight"] == nil)
    #expect(snSanitized["model.layers.0.linear_attn.conv1d.weight"]?.shape == [96, 4, 1])
    Self.assertClose(snSanitized["model.layers.0.input_layernorm.weight"]!, MLXArray.ones([64]), tol: 1e-5, "SenseNova input_layernorm +1 shift")
    Self.assertClose(snSanitized["model.norm.weight"]!, MLXArray.ones([64]), tol: 1e-5, "SenseNova model.norm +1 shift")
    Self.assertClose(snSanitized["model.layers.0.linear_attn.norm.weight"]!, MLXArray.ones([16]), tol: 1e-5, "SenseNova linear_attn.norm unshifted")

    // OVHaiLLM Olala (`num_key_value_heads: 0`, `layers_config: "MMVM"`, Mamba-3 MIMO + Differential TPA V2 + GeodesicNorm + Latent ReLU² MoE)
    let olObj: [String: Any] = [
      "model_type": "olala",
      "hidden_size": 64, "intermediate_size": 64,
      "num_hidden_layers": 4, "num_attention_heads": 8, "num_signal_heads_diff": 6, "num_key_value_heads": 0,
      "head_dim": 16, "tpa_rank": 2, "slw_wsize": 32, "softcap_attn": 150.0,
      "scalable_softmax": true, "qk_norm": true, "token_shift_attn": true, "use_completed_p": true,
      "gate_attn": true, "zero_centered_gate": true, "zero_centered_gamma": true,
      "geodesic_update": true, "normalize_embeddings_ngpt": true, "final_norm": false,
      "vocab_size": 128, "max_position_embeddings": 100000,
      "layers_config": "MMVM",
      "mamba_d_state": 16, "mamba_headdim": 16, "mamba_mimo_dim": 2, "mamba_ngroups": 1,
      "moe": true, "moe_num_routed_experts": 4, "moe_num_active_experts": 2,
      "moe_routed_input_dim": 32, "moe_routed_intermediate_size": 32,
      "moe_shared_intermediate_size": 32, "moe_routed_scaling_factor": 2.45,
    ]
    let olData = try Self.jsonData(olObj)
    #expect((await NativeModelReadiness.assess(olData, hasProcessor: false)).loader == .language)
    let olGeom = try KVCacheGeometry(config: olObj)
    #expect(olGeom.stateLayers == 3 && olGeom.slidingLayers == 1 && olGeom.kvHeads == 2 && olGeom.slidingWindow == 32 && olGeom.refusesQuantizedKV == true)
    let olModel = OlalaModel(try OlalaConfiguration.decode(from: olData))
    eval(olModel)
    let olFull = olModel(tokens, cache: nil)
    let olCache = olModel.newCache(parameters: nil)
    _ = olModel(tokens[0..., 0..<4], cache: olCache)
    let olStep = olModel(tokens[0..., 4..<5], cache: olCache)
    eval(olFull, olStep)
    Self.assertClose(olFull[0..., 4..<5, 0...], olStep, tol: 2e-2, "Olala chunked Mamba-3 MIMO + Diff TPA V2 incremental decode parity")

    // Also verify multi-step sequential token-by-token decode matches chunked prefill across > 1 token
    let olSeqCache = olModel.newCache(parameters: nil)
    var lastSeq = MLXArray.zeros([1, 1, 128])
    for i in 0 ..< 5 {
      lastSeq = olModel(tokens[0..., i ..< (i + 1)], cache: olSeqCache)
    }
    eval(lastSeq)
    Self.assertClose(olFull[0..., 4..<5, 0...], lastSeq, tol: 2e-2, "Olala token-by-token vs chunked prefill parity")

    // Tencent Hy4 (`hy_v4`)
    let hy4Obj: [String: Any] = [
      "model_type": "hy_v4",
      "hidden_size": 64, "intermediate_size": 128, "num_hidden_layers": 2,
      "num_attention_heads": 4, "num_key_value_heads": 2, "head_dim": 16,
      "vocab_size": 128, "max_position_embeddings": 262144,
      "num_experts": 4, "moe_topk": 2, "moe_intermediate_size": 32,
    ]
    let hy4Data = try Self.jsonData(hy4Obj)
    #expect(NativeHy4FlashContract.isHy4FlashModelType("hy_v4"))
    #expect(NativeHy4FlashContract.isHy4FlashModelType("hy_v4_vl"))
    #expect((await NativeModelReadiness.assess(hy4Data, hasProcessor: false)).loader == .language)
  }

  // MARK: - 5. GGUF Admission & Hybrid Loop Pricing for `inkling2_loop`

  @Test func ggufMetadataAdmitsAndPricesInkling2LoopWithHybridSWAAndShortConv() throws {
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("inkling2-gguf-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }
    let ggufURL = tempDir.appendingPathComponent("Inkling-2-Mini-test.gguf")
    try writeSyntheticInkling2LoopGGUF(at: ggufURL)

    let meta = try GGUFModelMetadata.inspect(ggufURL)
    #expect(meta.architecture == "inkling2_loop")
    #expect(meta.blockCount == 24)
    #expect(meta.slidingWindowSize == 1024)
    // 8 logical full layers x 8 KV heads x (128 + 128) x 2 bytes = 32,768 B/tok
    #expect(meta.kvBytesPerToken == 8 * 8 * 256 * 2)
    // 40 logical SWA layers x 8 KV heads x (128 + 128) x 2 bytes = 163,840 B/cell
    #expect(meta.slidingWindowBytesPerToken == 40 * 8 * 256 * 2)
    // 48 logical layers x (4 - 1) x (8*256 + 2304) x 4 bytes = 2,506,752 B shortconv state
    #expect(meta.recurrentStateBytes == 48 * 3 * (8 * 256 + 2304) * 4)
  }

  private func writeSyntheticInkling2LoopGGUF(at url: URL) throws {
    var data = Data("GGUF".utf8)
    func u32(_ v: UInt32) { var x = v.littleEndian; data.append(Data(bytes: &x, count: 4)) }
    func u64(_ v: UInt64) { var x = v.littleEndian; data.append(Data(bytes: &x, count: 8)) }
    func f32(_ v: Float) { u32(v.bitPattern) }
    func str(_ s: String) { let b = Data(s.utf8); u64(UInt64(b.count)); data.append(b) }
    func kvStr(_ k: String, _ v: String) { str(k); u32(8); str(v) }
    func kvU32(_ k: String, _ v: UInt32) { str(k); u32(4); u32(v) }
    func kvF32(_ k: String, _ v: Float) { str(k); u32(6); f32(v) }
    func kvU32Arr(_ k: String, _ arr: [UInt32]) { str(k); u32(9); u32(4); u64(UInt64(arr.count)); arr.forEach(u32) }
    func kvBoolArr(_ k: String, _ arr: [Bool]) { str(k); u32(9); u32(7); u64(UInt64(arr.count)); for b in arr { data.append(b ? 1 : 0) } }

    u32(3) // version
    u64(1) // 1 dummy tensor
    u64(19) // 19 kv entries
    kvStr("general.architecture", "inkling2_loop")
    kvStr("general.type", "model")
    kvStr("tokenizer.chat_template", "{% for m in messages %}{{ m.content }}{% endfor %}")
    kvU32("inkling2_loop.block_count", 24)
    kvU32("inkling2_loop.context_length", 1_048_576)
    kvU32("inkling2_loop.embedding_length", 2304)
    kvU32("inkling2_loop.feed_forward_length", 1152)
    kvU32Arr("inkling2_loop.attention.head_count", Array(repeating: 24, count: 24))
    kvU32Arr("inkling2_loop.attention.head_count_kv", Array(repeating: 8, count: 24))
    kvU32("inkling2_loop.attention.key_length", 128)
    kvU32("inkling2_loop.attention.value_length", 128)
    kvU32("inkling2_loop.attention.key_length_swa", 128)
    kvU32("inkling2_loop.attention.value_length_swa", 128)
    kvU32("inkling2_loop.attention.sliding_window", 1024)
    kvBoolArr("inkling2_loop.attention.sliding_window_pattern", (0..<24).map { ($0 + 1) % 6 != 0 })
    kvU32("inkling2_loop.shortconv.l_cache", 4)
    kvU32("inkling2_loop.loop.start", 6)
    kvU32("inkling2_loop.loop.end", 18)
    kvU32("inkling2_loop.loop.count", 3)

    // Tensor info: token_embd.weight [4] F32 at offset 0
    str("token_embd.weight"); u32(1); u64(4); u32(0); u64(0)
    // Pad to 32-byte alignment + 16 bytes tensor payload
    let pad = (32 - (data.count % 32)) % 32
    data.append(Data(count: pad + 16))
    try data.write(to: url)
  }

  // MARK: - 6. Native MLX LFM3 (`lfm3`) & Legacy Falcon-H1 Multiplier Folding

  @Test func lfm3DecodesConfigPricesMemorySanitizesAndMatchesIncrementalDecode() async throws {
    await NativePopularModelFamiliesRegistration.registerAll()
    #expect(await LLMTypeRegistry.shared.contains("lfm3"))
    #expect(NativeModelFamilies.language.contains("lfm3"))
    #expect(NativeModelFamilies.registered("lfm3"))
    #expect(ChatConventionsRegistry.shared.toolCallFormat(modelId: "LiquidAI/LFM3-1.7B", modelType: "lfm3") == .qwen35)
    #expect(ChatConventionsRegistry.shared.reasoningConfig(modelId: "LiquidAI/LFM3-1.7B", modelType: "lfm3") == .thinkTagsWithEnableThinking)

    let cfgObj: [String: Any] = [
      "model_type": "lfm3",
      "vocab_size": 128,
      "hidden_size": 64,
      "intermediate_size": 128,
      "num_hidden_layers": 4,
      "num_attention_heads": 4,
      "num_key_value_heads": 2,
      "head_dim": 16,
      "norm_eps": 1e-5,
      "conv_L_cache": 7,
      "conv_bias": false,
      "sliding_window": 16,
      "use_sandwich_norm": true,
      "tie_word_embeddings": true,
      "max_position_embeddings": 262_144,
      "layer_types": ["conv", "full_attention", "conv", "sliding_attention"],
      "rope_parameters": [
        "full_attention": ["partial_rotary_factor": 0.5, "rope_theta": 1_000_000.0, "rope_type": "default"],
        "sliding_attention": ["rope_theta": 10_000.0, "rope_type": "default"],
      ],
      "vision_config": [:] as [String: Any],
    ]
    let data = try Self.jsonData(cfgObj)
    let readiness = await NativeModelReadiness.assess(data, hasProcessor: false)
    #expect(readiness.loader == .language)

    let geom = try KVCacheGeometry(config: cfgObj)
    #expect(geom.fullAttentionLayers == 1 && geom.slidingLayers == 1 && geom.stateLayers == 2 && geom.slidingWindow == 16)

    let model = Lfm3Model(try Lfm3Configuration.decode(from: data))
    eval(model)
    let cache = try model.newCache(parameters: nil)
    #expect(cache.count == 4)
    #expect(cache[0] is MambaCache)
    #expect(cache[2] is MambaCache)

    let tokens = MLXArray([Int32(3), 7, 15, 29, 41]).reshaped(1, 5)
    let full = model(tokens, cache: nil)
    _ = model(tokens[0..., 0..<4], cache: cache)
    let step = model(tokens[0..., 4..<5], cache: cache)
    eval(full, step)
    Self.assertClose(full[0..., 4..<5, 0...], step, tol: 1e-2, "LFM3 incremental cached decode parity")

    // Verify `language_model.` unwrapping, tied lm_head drop, and conv1d transpose.
    let sanitized = model.sanitize(weights: [
      "language_model.model.embed_tokens.weight": MLXArray.zeros([128, 64]),
      "language_model.lm_head.weight": MLXArray.zeros([128, 64]),
      "language_model.model.layers.0.conv.conv.weight": MLXArray.zeros([64, 1, 7]),
      "vision_tower.patch.weight": MLXArray.zeros([4, 4]),
    ])
    #expect(sanitized["model.embed_tokens.weight"] != nil)
    #expect(sanitized["lm_head.weight"] == nil)
    #expect(sanitized["vision_tower.patch.weight"] == nil)
    #expect(sanitized["model.layers.0.conv.conv.weight"]?.shape == [64, 7, 1])
  }

  @Test func falconH1LegacyMultiplierFixFoldsUnfoldedAndSkipsAlreadyFolded() throws {
    let cfg: [String: Any] = [
      "model_type": "falcon_h1",
      "tie_word_embeddings": false,
      "embedding_multiplier": 5.656854,
      "lm_head_multiplier": 0.015625,
      "attention_in_multiplier": 1.0,
      "attention_out_multiplier": 0.15,
      "ssm_in_multiplier": 0.5,
      "ssm_out_multiplier": 0.08838835,
      "mlp_multipliers": [0.35355339, 0.078125],
      "mamba_d_ssm": 4,
      "mamba_n_groups": 1,
      "mamba_d_state": 2,
      "mamba_n_heads": 2,
      "ssm_multipliers": [0.35, 0.25, 0.35, 0.5, 0.35],
    ]
    let m = try #require(NativeFalconH1LegacyMultiplierFix.Multipliers.decode(from: cfg))

    // Unfolded checkpoint (embed/lm_head ratio ~1.25 < 10) must be folded.
    let unfolded: [String: MLXArray] = [
      "model.embed_tokens.scales": MLXArray([Float(0.12), 0.12]).reshaped(1, 2),
      "model.embed_tokens.biases": MLXArray([Float(0.01), 0.01]).reshaped(1, 2),
      "lm_head.scales": MLXArray([Float(0.10), 0.10]).reshaped(1, 2),
      "lm_head.biases": MLXArray([Float(0.02), 0.02]).reshaped(1, 2),
      "model.layers.0.mamba.in_proj.scales": MLXArray.ones([14, 2]),
      "model.layers.0.mamba.out_proj.scales": MLXArray.ones([4, 2]),
    ]
    let fixed = NativeFalconH1LegacyMultiplierFix.foldUnfoldedMultipliers(unfolded, multipliers: m, metadata: [:])
    Self.assertClose(fixed["model.embed_tokens.scales"]!, MLXArray([Float(0.12 * 5.656854), Float(0.12 * 5.656854)]).reshaped(1, 2), tol: 1e-4, "folded embed_tokens")
    Self.assertClose(fixed["lm_head.scales"]!, MLXArray([Float(0.10 * 0.015625), Float(0.10 * 0.015625)]).reshaped(1, 2), tol: 1e-5, "folded lm_head")
    Self.assertClose(fixed["model.layers.0.mamba.out_proj.scales"]!, MLXArray.ones([4, 2]) * Float(0.08838835), tol: 1e-5, "folded out_proj")

    // Already-folded checkpoint (embed/lm_head ratio ~400) must be left untouched.
    let alreadyFolded: [String: MLXArray] = [
      "model.embed_tokens.scales": MLXArray([Float(0.70), 0.70]).reshaped(1, 2),
      "lm_head.scales": MLXArray([Float(0.0017), 0.0017]).reshaped(1, 2),
    ]
    let untouched = NativeFalconH1LegacyMultiplierFix.foldUnfoldedMultipliers(alreadyFolded, multipliers: m, metadata: [:])
    Self.assertClose(untouched["model.embed_tokens.scales"]!, alreadyFolded["model.embed_tokens.scales"]!, tol: 1e-6, "already-folded untouched")
  }

  @Test func nemotronHAndGPTOSSPreserveBFloat16AndMatchCompiledDecode() throws {
    // 1. NemotronHModel: BF16 weights must stay BF16 end-to-end (no FP32 promotion in RMSNormGated or relu2)
    // and single-token compiled decode must match multi-token forward.
    MLXRandom.seed(20261121)
    let nemCfgData = try Self.jsonData([
      "model_type": "nemotron_h",
      "vocab_size": 64,
      "hidden_size": 32,
      "num_hidden_layers": 4,
      "num_attention_heads": 4,
      "num_key_value_heads": 2,
      "head_dim": 8,
      "intermediate_size": 16,
      "moe_intermediate_size": 16,
      "moe_shared_expert_intermediate_size": 16,
      "n_routed_experts": 4,
      "n_shared_experts": 1,
      "num_experts_per_tok": 2,
      "n_group": 1,
      "topk_group": 1,
      "n_groups": 2,
      "norm_topk_prob": true,
      "routed_scaling_factor": 1.0,
      "mamba_num_heads": 2,
      "mamba_head_dim": 16,
      "ssm_state_size": 32,
      "conv_kernel": 4,
      "layer_norm_epsilon": 1e-5,
      "use_conv_bias": true,
      "mlp_bias": false,
      "attention_bias": false,
      "mamba_proj_bias": false,
      "tie_word_embeddings": false,
      "layers_block_type": ["mamba", "moe", "attention", "mlp"],
    ])
    let nemCfg = try JSONDecoder().decode(NemotronHConfiguration.self, from: nemCfgData)
    let nemModel = NemotronHModel(nemCfg)
    let nemParams = Dictionary(uniqueKeysWithValues: nemModel.parameters().flattened().map { key, value in
      let keepF32 = !(nemModel.castPredicate?(key) ?? true)
      return (key, keepF32 ? value : value.asType(.bfloat16))
    })
    try nemModel.update(parameters: ModuleParameters.unflattened(nemParams), verify: [.all])
    eval(nemModel)

    let tokens = MLXArray([Int32(1), 5, 9, 13]).reshaped(1, 4)
    let nemFull = nemModel(tokens, cache: nil)
    let nemCache = try nemModel.newCache(parameters: nil)
    _ = nemModel(tokens[0..., 0..<3], cache: nemCache)
    let nemStep = nemModel(tokens[0..., 3..<4], cache: nemCache)
    eval(nemFull, nemStep)
    #expect(nemFull.dtype == .bfloat16, "NemotronH prefill logits promoted to \(nemFull.dtype)")
    #expect(nemStep.dtype == .bfloat16, "NemotronH compiled decode logits promoted to \(nemStep.dtype)")
    Self.assertClose(nemFull[0..., 3..<4, 0...], nemStep, tol: 1e-1, "NemotronH compiled decode parity")

    // 2. GPTOSSModel: BF16 weights must stay BF16 end-to-end (no FP32 promotion in swiglu)
    // and single-token compiled decode must match probed (uncompiled) decode.
    let gptCfgData = try Self.jsonData([
      "model_type": "gpt_oss",
      "num_hidden_layers": 2,
      "num_local_experts": 4,
      "num_experts_per_tok": 2,
      "vocab_size": 64,
      "rms_norm_eps": 1e-5,
      "hidden_size": 32,
      "intermediate_size": 32,
      "head_dim": 8,
      "num_attention_heads": 4,
      "num_key_value_heads": 2,
      "sliding_window": 8,
      "rope_theta": 150000.0,
      "layer_types": ["sliding_attention", "full_attention"],
    ])
    let gptCfg = try JSONDecoder().decode(GPTOSSConfiguration.self, from: gptCfgData)
    let gptModel = GPTOSSModel(gptCfg)
    let gptParams = Dictionary(uniqueKeysWithValues: gptModel.parameters().flattened().map { key, value in
      (key, value.asType(.bfloat16))
    })
    try gptModel.update(parameters: ModuleParameters.unflattened(gptParams), verify: [.all])
    eval(gptModel)

    let gptFull = gptModel(tokens, cache: nil)
    let gptCacheCompiled = try gptModel.newCache(parameters: nil)
    _ = gptModel(tokens[0..., 0..<3], cache: gptCacheCompiled)
    let gptStepCompiled = gptModel(tokens[0..., 3..<4], cache: gptCacheCompiled)

    let gptCacheProbed = try gptModel.newCache(parameters: nil)
    _ = gptModel(tokens[0..., 0..<3], cache: gptCacheProbed)
    final class ProbeBox: @unchecked Sendable { var boundaryCount = 0 }
    let box = ProbeBox()
    let probe = OrvletForwardStageProbe(target: ObjectIdentifier(gptModel), admit: { _ in true }) { pass in
      box.boundaryCount += pass.boundaries.count
    }
    OrvletForwardStageProbe.arm(probe)
    defer { OrvletForwardStageProbe.disarm(probe) }
    let gptStepProbed = gptModel(tokens[0..., 3..<4], cache: gptCacheProbed)
    eval(gptFull, gptStepCompiled, gptStepProbed)

    #expect(gptFull.dtype == .bfloat16, "GPTOSS prefill logits promoted to \(gptFull.dtype)")
    #expect(gptStepCompiled.dtype == .bfloat16, "GPTOSS compiled decode logits promoted to \(gptStepCompiled.dtype)")
    #expect(gptStepProbed.dtype == .bfloat16, "GPTOSS probed decode logits promoted to \(gptStepProbed.dtype)")
    Self.assertClose(gptStepCompiled, gptStepProbed, tol: 5e-2, "GPTOSS compiled vs probed decode parity")
    Self.assertClose(gptFull[0..., 3..<4, 0...], gptStepCompiled, tol: 1e-1, "GPTOSS full vs compiled decode parity")
    _ = box.boundaryCount
  }
}
