// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

extension NativeInklingAndNov2026Tests {
  @Test func maxwellOriginalConfigAndCacheGeometry() async throws {
    let data = Data(MaxwellFixture.originalConfig.utf8)
    let config = try MaxwellMoeConfiguration.decode(from: data)
    #expect(config.hiddenLayers == 45 && config.mlpOnlyLayers == [0, 1, 2])
    #expect(config.attentionHeads == 32 && config.kvHeads == 4 && config.headDim == 128)
    #expect(config.maxPositionEmbeddings == 524_288 && config.ropeTheta == 20_000_000)
    #expect(config.blockSize == 128 && config.prefixBlocks == 8 && config.localBlocks == 8 && config.remoteBlocks == 16)
    #expect(config.queryChunkSize == 64 && config.residualStreams == 4 && config.sinkhornIterations == 20)
    #expect(config.qkLayernorm && config.sigmoidRouter && config.expertBias && config.mtpLayers == 1)
    #expect(config.numExperts == 256 && config.expertsPerToken == 12 && config.sharedExpertIntermediateSize == 1024)
    #expect(config.checkpointDType == .bfloat16)
    #expect((await NativeModelReadiness.assess(data, hasProcessor: false)).loader == .language)

    let root = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
    let geometry = try KVCacheGeometry(config: root)
    #expect(geometry.fullAttentionLayers == 45 && geometry.stateLayers == 0)
    #expect(geometry.layerBytesPerToken == 2_304 && geometry.kvBytesPerToken == 103_680)
    #expect(geometry.cost(.float16).bytesPerToken == 103_680)
    #expect(geometry.quantizationGroup(requested: nil) == nil)

    for (key, value) in [
      ("block_sparse_gqa_indexer_n_heads", 2), ("block_sparse_gqa_indexer_head_dim", 64),
      ("mlp_only_layers", [45]), ("mhc_sinkhorn_iterations", 0), ("use_sliding_window", true),
      ("block_sparse_gqa_compression_ratio", 2), ("rope_scaling", ["rope_type": "linear", "factor": 2]),
    ] as [(String, Any)] {
      var malformed = root
      malformed[key] = value
      #expect(throws: CoreFailure.self) {
        try MaxwellMoeConfiguration.decode(from: JSONSerialization.data(withJSONObject: malformed))
      }
    }
  }

  @Test(.enabled(if: ProcessInfo.processInfo.environment["ORVLET_MAXWELL_CHECKPOINT"] != nil))
  func maxwellRealCheckpointHeadersWithoutLoadingPayload() throws {
    let path = try #require(ProcessInfo.processInfo.environment["ORVLET_MAXWELL_CHECKPOINT"])
    let directory = URL(fileURLWithPath: path, isDirectory: true)
    let data = try Data(contentsOf: directory.appendingPathComponent("config.json"))
    let config = try MaxwellMoeConfiguration.decode(from: data)
    #expect(config == (try MaxwellMoeConfiguration.decode(from: Data(MaxwellFixture.originalConfig.utf8))))
    let model = MaxwellMoeModel(config)
    let plan = MaxwellWeightPlan(model)
    let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
      .filter { $0.pathExtension == "safetensors" }.sorted { $0.lastPathComponent < $1.lastPathComponent }
    #expect(plan.base.count == 33_471)
    #expect(files.count == 35)
    #expect(try plan.inspect(files).count == 34)
    #expect(try NativeSafetensorsIndex.inspect(directory: directory)?.tensors == 34_270)
  }

  @Test(arguments: ["float32", "bfloat16"])
  func maxwellPythonLogitsAndCachedPrefill(label: String) throws {
    let config = try MaxwellFixture.config(label)
    let dtype = try #require(config.checkpointDType)
    let model = MaxwellMoeModel(config)
    let plan = MaxwellWeightPlan(model)
    let weights = MaxwellFixture.weights(plan: plan, dtype: dtype)
    let sanitized = model.sanitize(weights: weights)
    try model.update(parameters: ModuleParameters.unflattened(sanitized), verify: [.all])
    eval(model)

    let length = MaxwellFixture.tokens.count
    let tokens = MLXArray(MaxwellFixture.tokens).reshaped([1, length])
    let reference = MLXArray(label == "bfloat16" ? MaxwellFixture.bf16 : MaxwellFixture.fp32)
      .reshaped([1, length, config.vocabSize])
    let full = model(tokens, cache: nil)
    let cache = try model.newCache(parameters: nil)
    var stepOutputs: [MLXArray] = []
    for token in 0..<length {
      let output = model(tokens[0..., token..<(token + 1)], cache: cache)
      eval(output)
      stepOutputs.append(output)
    }
    let step = concatenated(stepOutputs, axis: 1)
    let chunkCache = try model.newCache(parameters: nil)
    let chunked = [0..<5, 5..<10, 10..<length].map { range in
      let output = model(tokens[0..., range], cache: chunkCache)
      eval(output)
      return output
    }
    let chunk = concatenated(chunked, axis: 1)
    let copied = chunkCache.map { $0.copy() }
    for layer in copied { #expect(layer.trim(4) == 4) }
    let replayed = model(tokens[0..., (length - 4)...], cache: copied)
    #expect(cache.allSatisfy { $0.offset == length && $0.state.map(\.shape) == [[1, 1, length, 12], [1, 1, length, 8]] })
    #expect(throws: CoreFailure.self) { try model.newCache(parameters: GenerateParameters(kvBits: 8)) }

    Self.maxwellCompare(full, reference, "\(label) Swift full vs Python")
    Self.maxwellCompare(step, reference, "\(label) Swift decode vs Python")
    Self.maxwellCompare(chunk, reference, "\(label) Swift resumed prefill vs Python")
    Self.maxwellCompare(step, full, "\(label) Swift decode vs Swift full")
    Self.maxwellCompare(chunk, full, "\(label) Swift resumed prefill vs Swift full")
    Self.maxwellCompare(replayed, full[0..., (length - 4)..., 0...], "\(label) Swift cache copy and rewind")
  }

  @Test func maxwellStrictShardedLoadingAndExpertOrder() throws {
    let model = MaxwellMoeModel(try MaxwellFixture.config("bfloat16", mtpLayers: 1))
    let plan = MaxwellWeightPlan(model)
    var original = MaxwellFixture.weights(plan: plan, dtype: .bfloat16)
    let auxiliary = "mtp_layers.0.decoder_layer.self_attn.q_proj.weight"
    original[auxiliary] = MLXArray.ones([4, 4], dtype: .bfloat16)
    let canonical = try plan.sanitize(original)
    #expect(canonical[auxiliary] == nil)
    let prefix = "model.layers.0.block_sparse_moe.experts"
    let source = "\(prefix).2.w1.weight"
    let bank = try #require(canonical["\(prefix).gate_proj.weight"])
    let expert = try #require(original[source])
    #expect(bank.shape == [4, 12, 16])
    #expect(arrayEqual(bank[2], expert).item(Bool.self))

    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let first = directory.appendingPathComponent("model-00001.safetensors")
    let second = directory.appendingPathComponent("model-00002.safetensors")
    let last = directory.appendingPathComponent("model-00003.safetensors")
    let late = original.filter { $0.key.contains(".experts.2.") }
    let early = original.filter { late[$0.key] == nil && !plan.isAuxiliary($0.key) }
    try save(arrays: early, url: first)
    try save(arrays: late, url: second)
    try save(arrays: [auxiliary: MLXArray.ones([4, 4])], url: last)
    #expect(try plan.inspect([first, second, last]) == [first, second])
    try plan.load([first, second, last], into: model)
    let loaded = Dictionary(uniqueKeysWithValues: model.parameters().flattened())
    #expect(Set(loaded.keys) == Set(canonical.keys))
    for (name, value) in canonical {
      let actual = try #require(loaded[name])
      #expect(actual.dtype == value.dtype && arrayEqual(actual, value).item(Bool.self), "\(name)")
    }
    #expect(throws: CoreFailure.self) { try plan.inspect([first, first, second]) }
    #expect(throws: CoreFailure.self) { try plan.inspect([first, last]) }

    original[source] = MLXArray.zeros([16, 12], dtype: .bfloat16)
    #expect(throws: CoreFailure.self) { try plan.sanitize(original) }
    original[source] = expert.asType(.float32)
    #expect(throws: CoreFailure.self) { try plan.sanitize(original) }
    original[source] = expert
    original["mtp_layers.1.extra.weight"] = expert
    #expect(throws: CoreFailure.self) { try plan.sanitize(original) }
  }

  private static func maxwellCompare(_ lhs: MLXArray, _ rhs: MLXArray, _ name: String) {
    let difference = abs(lhs.asType(.float32) - rhs.asType(.float32)).max().item(Float.self)
    print("Maxwell \(name): max abs diff=\(difference)")
    #expect(difference.isFinite && difference < 1e-3, "\(name): \(difference)")
  }
}

private enum MaxwellFixture {
  static func config(_ dtype: String, mtpLayers: Int = 0) throws -> MaxwellMoeConfiguration {
    var config = try #require(JSONSerialization.jsonObject(with: Data(miniConfig.utf8)) as? [String: Any])
    config["torch_dtype"] = dtype
    config["mtp_num_layers"] = mtpLayers
    return try MaxwellMoeConfiguration.decode(from: JSONSerialization.data(withJSONObject: config))
  }

  static func weights(plan: MaxwellWeightPlan, dtype: DType) -> [String: MLXArray] {
    var weights: [String: MLXArray] = [:]
    for (name, tensor) in plan.base {
      let values: [Float]
      switch name.split(separator: ".").last {
      case "alpha_pre", "alpha_post": values = [0.25]
      case "alpha_res": values = [0.75]
      case "hc_head_scale": values = [1.25]
      case "expert_bias": values = [-0.2, 0.125, 0.25, -0.125]
      default:
        var state = name.utf8.reduce(UInt32(3286)) { $0 &* 31 &+ UInt32($1) }
        let divisor: Float = name == "lm_head.weight" ? 16_384 : (name.hasSuffix(".bias") ? 2048 : 4096)
        let offset: Float = name.contains("norm.weight") ? 1 : 0
        values = (0..<tensor.shape.reduce(1, *)).map { _ in
          state = 1_664_525 &* state &+ 1_013_904_223
          return offset + Float(Int(state >> 22) - 512) / divisor
        }
      }
      weights[name] = MLXArray(values).reshaped(tensor.shape).asType(tensor.dtype ?? dtype)
    }
    return weights
  }

  // Exact checkpoint config, with the layer-frequency array compacted for readability.
  static let originalConfig = """
  {
    "architectures": ["MaxwellMoeForCausalLM"],
    "auto_map": {"AutoConfig": "configuration_maxwell_moe.MaxwellMoeConfig", "AutoModelForCausalLM": "modeling_maxwell_moe.MaxwellMoeForCausalLM"},
    "attention_variant": "block_sparse_gqa",
    "attention_dropout": 0.0,
    "bos_token_id": 1,
    "eos_token_id": 2,
    "pad_token_id": 3,
    "hidden_act": "silu",
    "hidden_size": 2048,
    "initializer_range": 0.008,
    "intermediate_size": 6144,
    "max_position_embeddings": 524288,
    "model_type": "maxwell_moe",
    "moe_intermediate_size": 512,
    "shared_expert_intermediate_size": 1024,
    "num_attention_heads": 32,
    "num_experts": 256,
    "num_experts_per_tok": 12,
    "num_hidden_layers": 45,
    "num_key_value_heads": 4,
    "attention_head_size": 128,
    "output_router_logits": false,
    "rms_norm_eps": 1e-06,
    "rope_theta": 20000000,
    "router_aux_loss_coef": 0.0,
    "tie_word_embeddings": false,
    "torch_dtype": "bfloat16",
    "transformers_version": "4.46.0",
    "use_cache": true,
    "block_sparse_gqa_indexer_n_heads": 4,
    "block_sparse_gqa_indexer_head_dim": 128,
    "block_sparse_gqa_block_size": 128,
    "block_sparse_gqa_topk_blocks": 16,
    "block_sparse_gqa_total_support_blocks": 32,
    "block_sparse_gqa_group_reduction": "per_group_max",
    "block_sparse_gqa_prefix_window_size": 1024,
    "block_sparse_gqa_local_window_size": 1024,
    "block_sparse_gqa_num_remote_blocks": 16,
    "block_sparse_gqa_layer_freq": [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
    "block_sparse_gqa_query_chunk_size": 64,
    "vocab_size": 200704,
    "mlp_only_layers": [0, 1, 2],
    "qk_layernorm": true,
    "enable_hyper_connections": true,
    "num_residual_streams": 4,
    "mhc_sinkhorn_iterations": 20,
    "mhc_init_gating_factor": 0.01,
    "moe_router_enable_expert_bias": true,
    "router_score_function": "sigmoid",
    "mtp_num_layers": 1
  }
  """
  static let miniConfig = """
  {
    "model_type": "maxwell_moe",
    "hidden_size": 16,
    "intermediate_size": 24,
    "moe_intermediate_size": 12,
    "shared_expert_intermediate_size": 10,
    "num_hidden_layers": 3,
    "num_attention_heads": 4,
    "num_key_value_heads": 2,
    "attention_head_size": 4,
    "vocab_size": 17,
    "max_position_embeddings": 64,
    "num_experts": 4,
    "num_experts_per_tok": 2,
    "mlp_only_layers": [1],
    "block_sparse_gqa_indexer_n_heads": 2,
    "block_sparse_gqa_indexer_head_dim": 4,
    "block_sparse_gqa_block_size": 2,
    "block_sparse_gqa_prefix_window_size": 2,
    "block_sparse_gqa_local_window_size": 2,
    "block_sparse_gqa_num_remote_blocks": 2,
    "block_sparse_gqa_query_chunk_size": 3,
    "use_shared_expert_gate": true
  }
  """

  // PyTorch 2.13.0 CPU, Transformers 4.46.0, original Maxwell source.
  // See scripts/qualification/generate-maxwell-reference.py. Last layer-0 remote routes are [[1, 5], [3, 2]].
  static let tokens: [Int32] = [1, 5, 9, 2, 11, 7, 4, 12, 3, 8, 13, 6, 15]
  static let fp32: [Float] = [
    0.154008448, 0.0813711733, 0.0456703752, 0.0459412113, -0.034559451, -0.0446738228, 0.00126315095, -0.0396589004, 0.215482235, 0.0650715902, -0.004711207, 0.0950196907, -0.0466652066, -0.0906843841, -0.0256301984, -0.0611122921, -0.00492134644,
    0.00917251408, -0.0861536488, 0.0576424748, 0.0582285747, 0.0343610346, 0.0601280481, -0.074515678, 0.00633597746, 0.0375836715, -0.0309989676, -0.0452176072, 0.0690017194, -0.10509754, -0.0332275257, 0.0649685189, 0.138324484, 0.0951201394,
    -0.0439474881, -0.0106656402, -0.0811082274, 0.109716251, -0.000337176025, 0.0584835298, 0.00755207613, 0.12693502, -0.0514724515, -0.0222124904, -0.104837567, 0.0403786451, -0.0782546178, 0.0669776052, -0.0171351433, 0.12758483, 0.0788655058,
    0.0470194668, 0.106920719, 0.108072475, 0.148940429, -0.144648224, 0.0164562315, -0.09916839, -0.0459173843, 0.160159528, 0.14618586, -0.132404298, 0.150685385, 0.0485174246, -0.0684154034, -0.0898297131, -0.0822210908, -0.0262664482,
    -0.00138945319, -0.140038326, -0.0111738294, 0.0921825096, 0.0101039764, 0.185591757, -0.0440248922, 0.0512615144, 0.086261414, -0.0200589858, -0.146033317, 0.0911760852, -0.0946715325, 0.0867163762, 0.000146226026, 0.0727600753, -0.02998822,
    0.000699043274, -0.0720865503, -0.00674427301, 0.0913503468, -0.00137120672, -0.0455787666, 0.0316751413, 0.117144197, 0.0239579584, 0.00989274867, -0.135823369, 0.143439829, -0.10406509, 0.0136253461, 0.0206967816, 0.160190642, 0.0622013509,
    -0.0468478203, -0.128549561, 0.0373850912, 0.108134605, -6.65709376e-05, 0.066312924, -0.16945219, 0.0759902969, 0.0120810866, -0.0308526307, -0.198327601, 0.0525930822, -0.052278243, 0.063217178, -0.0149329528, 0.170492738, 0.0588644445,
    0.000367604196, -0.0984354392, 0.0626543164, 0.0107906722, -0.0512326956, 0.0550487041, -0.0753083378, -0.0141968876, 0.114903487, 0.0585798211, -0.148417875, 0.0667564496, -0.0646329969, -0.014239341, -0.0185705945, 0.0253260694, 0.0711478293,
    0.0983930454, -0.0330081582, 0.00757987425, -0.04883416, 0.0399649739, -0.0355273113, -0.0559314974, 0.0327508524, 0.0381122939, -0.104899347, -0.0173882917, 0.0281681996, -0.0570418201, -0.0198593736, 0.0378418155, 0.0888076425, 0.18908307,
    0.0942405909, -0.0399009511, -0.0950192213, 0.0796066225, 0.0376824103, 0.0183598734, 0.0307557769, 0.110704958, -0.00279864669, -0.00690740999, -0.0576183498, 0.173958167, -0.0748244077, -0.000432156026, -0.0377168655, 0.135207519, 0.0459956452,
    0.00559188426, -0.04344666, 0.00431460887, 0.0187639128, 0.0358931124, -0.0515365303, -0.000940078869, 0.0670065135, 0.0625431836, 0.0260087363, -0.0794015676, 0.0829260051, -0.126609296, -0.00504051149, 0.0427063964, 0.161404938, 0.108176544,
    0.00880491734, 0.0819392502, 0.0704323277, 0.134497046, -0.0669315234, 0.052862674, -0.121834293, 0.0040289443, 0.0211449061, 0.0865701586, -0.0920693204, 0.158760101, -0.0114125498, -0.045416452, -0.043056149, 0.0820853412, 0.0440616719,
    0.0728413686, 0.0321146622, 0.0398252644, 0.0599339232, -0.145604044, 0.0215565711, -0.0541036464, -0.0312316567, 0.10200882, 0.147588193, -0.151871577, 0.114339672, -0.0246309321, -0.0845311582, -0.0527949855, 0.0268355235, 0.0160607379,
  ]
  static let bf16: [Float] = [
    0.152344823, 0.083841607, 0.0456427187, 0.0451533645, -0.033960171, -0.0464362614, 0.00326962769, -0.0390749015, 0.215141371, 0.065241769, -0.00355858915, 0.0942310467, -0.0474538691, -0.0901443809, -0.0248969458, -0.0609381907, -0.00338056032,
    0.00830316544, -0.0845834017, 0.0581258535, 0.0581562519, 0.0341334343, 0.059450388, -0.0736534595, 0.00613284111, 0.0375720263, -0.0299950838, -0.0441527367, 0.0688316822, -0.105848432, -0.0334336758, 0.065536499, 0.137942791, 0.0952876806,
    -0.0463278592, -0.0101383775, -0.0799514651, 0.109517761, -0.0011446774, 0.0577930659, 0.00735853612, 0.127343357, -0.051297769, -0.0204332173, -0.107248023, 0.0404816568, -0.0782294273, 0.0676389337, -0.0175907612, 0.12795113, 0.0786665827,
    0.0459146649, 0.108197898, 0.108986676, 0.149061024, -0.145199597, 0.0157445818, -0.0982768536, -0.0459120572, 0.158692658, 0.146076471, -0.131712824, 0.150509983, 0.0497061759, -0.0686312616, -0.0900377706, -0.0827861056, -0.0261267796,
    -0.00281637907, -0.139975786, -0.0111404657, 0.0918355882, 0.0105593801, 0.186409056, -0.0436304808, 0.0510950089, 0.086286664, -0.0200556219, -0.145140886, 0.0901412666, -0.0954796672, 0.0873194337, 0.000602930784, 0.0725113451, -0.0300007761,
    0.000882744789, -0.0720483959, -0.00693416595, 0.0916947722, -0.000467091799, -0.045225203, 0.0316854715, 0.116865516, 0.0241395235, 0.00990021229, -0.134561062, 0.143366158, -0.104235172, 0.0135781765, 0.0208730102, 0.160180122, 0.0617936552,
    -0.0486267209, -0.128812388, 0.0378491282, 0.108222723, 0.000410690904, 0.0667210817, -0.169701785, 0.0764558911, 0.0110199451, -0.0316126645, -0.198284268, 0.0514742136, -0.0525794327, 0.0640183687, -0.014518708, 0.170821235, 0.0591391176,
    -0.000878334045, -0.0982519388, 0.0624893308, 0.0105308294, -0.0507235527, 0.0544487238, -0.0746114254, -0.0134028196, 0.114425123, 0.0584924221, -0.147915602, 0.0664274096, -0.0650628805, -0.0132063627, -0.0187342167, 0.0251877308, 0.070784688,
    0.097861588, -0.0324871689, 0.00793281198, -0.0485950708, 0.0398382545, -0.0355582535, -0.05624336, 0.033184424, 0.0381545722, -0.104189992, -0.0178931653, 0.028737694, -0.0569772869, -0.0191098452, 0.037509799, 0.0886412561, 0.188736603,
    0.0936383009, -0.040217638, -0.0954730511, 0.0793269873, 0.0385706425, 0.0178986192, 0.0316479802, 0.111225128, -0.00327205658, -0.00700324774, -0.0569069386, 0.173523188, -0.0752070546, 0.000168085098, -0.0376719832, 0.134962499, 0.0457525849,
    0.00501441956, -0.0441638231, 0.00430750847, 0.0184602737, 0.0359064341, -0.0522587299, -0.00089097023, 0.0671179295, 0.0619313717, 0.02622962, -0.0800309181, 0.0821884871, -0.12659657, -0.00491023064, 0.0428683758, 0.161574364, 0.108037829,
    0.0075173378, 0.0818349719, 0.0715782642, 0.134945869, -0.0667752028, 0.0525943041, -0.121715665, 0.00395470858, 0.0203151703, 0.0865741968, -0.0913295746, 0.158295393, -0.0105563402, -0.0451906919, -0.0429320335, 0.0817832947, 0.0435966253,
    0.0728752613, 0.0325478315, 0.0400583744, 0.0593636036, -0.14520824, 0.0216823816, -0.0548862219, -0.0318516493, 0.102747798, 0.148259997, -0.151040316, 0.113833904, -0.0239371061, -0.0842536688, -0.0530680418, 0.0265129805, 0.0158160925,
  ]
}
