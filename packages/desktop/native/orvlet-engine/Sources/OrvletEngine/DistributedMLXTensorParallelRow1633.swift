// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// Row 1633: tensor-parallel (Megatron-style) Qwen3 decoding over row 1187's authenticated MLX
/// ring (specs/orvlet-engine-distributed-tensor-parallel-row-1633.md). Every rank holds a slice of
/// every block: its query and key/value heads (column-parallel q/k/v, row-parallel o_proj) and its
/// intermediate columns (column-parallel gate/up, row-parallel down). Each block combines the
/// partials with two `all_sum` collectives. Rank 0 alone holds the embedding, final norm and head.
enum DistributedMLXTensorParallelRow1633 {
  static func planPreview(configuration: DistributedMLXRingConfiguration,
    plans: [DistributedQwen3TensorPlanRow1633], rank: Int) -> String {
    let interfaces = DistributedPlanLink.localInterfaces()
    let warnings = configuration.ranks.enumerated().flatMap { index, endpoint in
      DistributedPlanLink(label: "Rank \(index)", address: endpoint.host,
        interface: interfaces[endpoint.host]).warnings
    }
    return DistributedMLXTensorParallelGenerationRow1633.event(["event": "plan", "rank": rank,
      "strategy": plans[0].strategy, "mtpEnabled": false, "linkWarnings": warnings])
  }
  static let strategy = "row1633-megatron-tp-v1"
  /// Row-parallel partials are computed and summed in float32; the sum is cast back to the
  /// activation dtype once.
  static let reductionDType = DType.float32
}

/// One rank's slice of every block. Ranges are in heads, key/value heads and intermediate columns.
struct DistributedQwen3TensorPlanRow1633: Sendable, Equatable {
  let rank: Int
  let size: Int
  let heads: Range<Int>
  let kvHeads: Range<Int>
  let intermediate: Range<Int>

  var layerRange: Range<Int>? = nil
  var strategy: String { layerRange == nil ? DistributedMLXTensorParallelRow1633.strategy : "glm-dsa-layer-pipeline-v1" }

  /// The whole group's plan, or `unsupported_model` before any weight is read.
  static func make(configuration: DistributedQwen3StageConfiguration, size: Int) throws -> [Self] {
    guard size >= 2 else { throw CoreFailure(code: "invalid_input", message: "Tensor parallelism needs at least 2 ranks.") }
    if let data = configuration.dsaConfiguration {
      let c = try NativeGlmDSAConfiguration(data: data)
      guard size == 2, let cut = c.indexers.indices.dropFirst().filter({ c.indexers[$0] == "full" })
        .min(by: { abs(2 * $0 - c.indexers.count) < abs(2 * $1 - c.indexers.count) }) else {
        throw CoreFailure(code: "unsupported_model", message: "GLM DSA needs two ranks and an independent indexer at the split.")
      }
      return [0..<cut, cut..<c.indexers.count].enumerated().map { rank, layers in
        Self(rank: rank, size: size, heads: 0..<configuration.attentionHeads, kvHeads: 0..<configuration.kvHeads,
          intermediate: 0..<configuration.intermediateSize, layerRange: layers)
      }
    }
    func check(_ value: Int, _ what: String) throws {
      guard value % size == 0 else {
        throw CoreFailure(code: "unsupported_model", message: "The model's \(what) (\(value)) does not divide across \(size) ranks.")
      }
    }
    try check(configuration.attentionHeads, "attention heads")
    try check(configuration.kvHeads, "key/value heads")
    try check(configuration.intermediateSize, "intermediate size")
    guard configuration.attentionHeads % configuration.kvHeads == 0 else {
      throw CoreFailure(code: "unsupported_model", message: "The attention heads are not a multiple of the key/value heads.")
    }
    if let quantization = configuration.quantization {
      // Row-parallel modules are sliced along their quantized input axis: every slice must hold
      // whole quantization groups and whole packed words.
      for (inputs, what) in [(configuration.attentionHeads * configuration.headDim / size, "o_proj"),
                             (configuration.intermediateSize / size, "down_proj")] {
        guard inputs % quantization.groupSize == 0, (inputs * quantization.bits) % 32 == 0 else {
          throw CoreFailure(code: "unsupported_model",
            message: "The \(what) input slice (\(inputs)) is not a whole number of \(quantization.groupSize)-wide quantization groups.")
        }
      }
    }
    let h = configuration.attentionHeads / size
    let k = configuration.kvHeads / size
    let i = configuration.intermediateSize / size
    return (0..<size).map { rank in
      Self(rank: rank, size: size, heads: (rank * h)..<((rank + 1) * h), kvHeads: (rank * k)..<((rank + 1) * k),
        intermediate: (rank * i)..<((rank + 1) * i))
    }
  }

  /// Canonical text of a whole-group plan; every rank must agree on it before weights are read.
  static func placementText(_ plans: [Self], manifestDigest: String) -> String {
    var text = "\(DistributedMLXTensorParallelRow1633.strategy)|\(manifestDigest)|\(plans.count)|reduce=\(DistributedMLXTensorParallelRow1633.reductionDType)"
    for plan in plans {
      if let range = plan.layerRange { text += "|\(plan.strategy):layers=\(range.lowerBound)-\(range.upperBound)" }
      text += "|\(plan.rank):h\(plan.heads.lowerBound)-\(plan.heads.upperBound):kv\(plan.kvHeads.lowerBound)-\(plan.kvHeads.upperBound)"
        + ":i\(plan.intermediate.lowerBound)-\(plan.intermediate.upperBound)"
    }
    return text
  }

  enum Split: Equatable { case outputs, inputs, replicated }

  /// How a block tensor is divided: by output rows (column-parallel), by input columns
  /// (row-parallel) or not at all. Quantized `scales`/`biases` follow their module's weight.
  static func split(forLocalName name: String) -> Split {
    for module in ["q_proj", "k_proj", "v_proj", "gate_proj", "up_proj"] where name.contains(".\(module).") { return .outputs }
    for module in ["o_proj", "down_proj"] where name.contains(".\(module).") { return .inputs }
    return .replicated
  }

  /// This rank's slice of a checkpoint tensor, copied out of the mapped file so the full tensor is
  /// not retained. Packed quantized words and group scales divide exactly (checked in `make`).
  func shard(_ array: MLXArray, split: Split) throws -> MLXArray {
    let axis: Int
    switch split {
    case .replicated: return Self.materialize(array)
    case .outputs: axis = 0
    case .inputs: axis = array.ndim - 1
    }
    let dimension = array.dim(axis)
    guard dimension % size == 0 else {
      throw CoreFailure(code: "unsupported_model", message: "A checkpoint tensor of width \(dimension) does not divide across \(size) ranks.")
    }
    let part = dimension / size
    let range = (rank * part)..<((rank + 1) * part)
    let slice = axis == 0 ? array[range] : array[.ellipsis, range]
    return Self.materialize(slice)
  }

  static func materialize(_ array: MLXArray) -> MLXArray {
    eval(array)
    return MLXArray(data: array.asData(access: .copy))
  }
}

final class DistributedQwen3TensorAttentionRow1633: Module {
  let heads: Int
  let kvHeads: Int
  let scale: Float
  @ModuleInfo(key: "q_proj") var wq: Linear
  @ModuleInfo(key: "k_proj") var wk: Linear
  @ModuleInfo(key: "v_proj") var wv: Linear
  @ModuleInfo(key: "o_proj") var wo: Linear
  @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
  @ModuleInfo(key: "k_norm") var kNorm: RMSNorm
  let rope: RoPELayer

  init(_ args: DistributedQwen3StageConfiguration, plan: DistributedQwen3TensorPlanRow1633) {
    heads = plan.heads.count
    kvHeads = plan.kvHeads.count
    scale = pow(Float(args.headDim), -0.5)
    _wq.wrappedValue = Linear(args.hiddenSize, heads * args.headDim, bias: false)
    _wk.wrappedValue = Linear(args.hiddenSize, kvHeads * args.headDim, bias: false)
    _wv.wrappedValue = Linear(args.hiddenSize, kvHeads * args.headDim, bias: false)
    _wo.wrappedValue = Linear(heads * args.headDim, args.hiddenSize, bias: false)
    _qNorm.wrappedValue = RMSNorm(dimensions: args.headDim, eps: args.rmsNormEps)
    _kNorm.wrappedValue = RMSNorm(dimensions: args.headDim, eps: args.rmsNormEps)
    rope = initializeRope(dims: args.headDim, base: args.ropeTheta, traditional: false,
      scalingConfig: args.ropeScaling, maxPositionEmbeddings: args.maxPositionEmbeddings)
  }

  /// This rank's partial `o_proj` output over its own heads, in float32; the sum over ranks is the
  /// full output. The row-parallel input is widened so no partial is rounded to the activation
  /// dtype before the sum (the single-process kernel rounds the whole dot product once).
  func partial(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?) -> MLXArray {
    let (batch, length) = (x.dim(0), x.dim(1))
    var queries = qNorm(wq(x).reshaped(batch, length, heads, -1)).transposed(0, 2, 1, 3)
    var keys = kNorm(wk(x).reshaped(batch, length, kvHeads, -1)).transposed(0, 2, 1, 3)
    let values = wv(x).reshaped(batch, length, kvHeads, -1).transposed(0, 2, 1, 3)
    let offset = cache?.ropeOffset
    queries = applyRotaryPosition(rope, to: queries, offset: offset)
    keys = applyRotaryPosition(rope, to: keys, offset: offset)
    let output = attentionWithCacheUpdate(queries: queries, keys: keys, values: values, cache: cache, scale: scale, mask: mask)
      .transposed(0, 2, 1, 3).reshaped(batch, length, -1)
    return wo(output.asType(DistributedMLXTensorParallelRow1633.reductionDType))
  }
}

final class DistributedQwen3TensorMLPRow1633: Module {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "down_proj") var down: Linear
  @ModuleInfo(key: "up_proj") var up: Linear

  init(dimensions: Int, localHiddenDimensions: Int) {
    _gate.wrappedValue = Linear(dimensions, localHiddenDimensions, bias: false)
    _down.wrappedValue = Linear(localHiddenDimensions, dimensions, bias: false)
    _up.wrappedValue = Linear(dimensions, localHiddenDimensions, bias: false)
  }

  /// This rank's partial `down_proj` output over its own intermediate columns, in float32.
  func partial(_ x: MLXArray) -> MLXArray { down((silu(gate(x)) * up(x)).asType(DistributedMLXTensorParallelRow1633.reductionDType)) }
}

final class DistributedQwen3TensorBlockRow1633: Module {
  @ModuleInfo(key: "self_attn") var attention: DistributedQwen3TensorAttentionRow1633
  @ModuleInfo(key: "mlp") var mlp: DistributedQwen3TensorMLPRow1633
  @ModuleInfo(key: "input_layernorm") var inputLayerNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayerNorm: RMSNorm

  init(_ args: DistributedQwen3StageConfiguration, plan: DistributedQwen3TensorPlanRow1633) {
    _attention.wrappedValue = DistributedQwen3TensorAttentionRow1633(args, plan: plan)
    _mlp.wrappedValue = DistributedQwen3TensorMLPRow1633(dimensions: args.hiddenSize, localHiddenDimensions: plan.intermediate.count)
    _inputLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
    _postAttentionLayerNorm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.rmsNormEps)
  }

  /// The block with an injected reduction: `reduce` sums a float32 partial over every rank; the sum
  /// is rounded to the activation dtype once, before the residual add.
  func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: KVCache?,
    reduce: (MLXArray) throws -> MLXArray) rethrows -> MLXArray {
    let h = x + (try reduce(attention.partial(inputLayerNorm(x), mask: mask, cache: cache))).asType(x.dtype)
    return h + (try reduce(mlp.partial(postAttentionLayerNorm(h)))).asType(h.dtype)
  }
}

/// One rank's tensor-parallel share of a whole Qwen3 model.
final class DistributedQwen3TensorShardRow1633: Module, DistributedDecoderShard {
  let configuration: DistributedQwen3StageConfiguration
  let plan: DistributedQwen3TensorPlanRow1633
  @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding?
  @ModuleInfo(key: "layers") var layers: [DistributedQwen3TensorBlockRow1633]
  @ModuleInfo(key: "norm") var norm: RMSNorm?
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  var coordinator: Bool { plan.rank == 0 }

  init(configuration: DistributedQwen3StageConfiguration, plan: DistributedQwen3TensorPlanRow1633) {
    self.configuration = configuration
    self.plan = plan
    _layers.wrappedValue = (0..<configuration.hiddenLayers).map { _ in DistributedQwen3TensorBlockRow1633(configuration, plan: plan) }
    if plan.rank == 0 {
      _embedTokens.wrappedValue = Embedding(embeddingCount: configuration.vocabularySize, dimensions: configuration.hiddenSize)
      _norm.wrappedValue = RMSNorm(dimensions: configuration.hiddenSize, eps: configuration.rmsNormEps)
      if !configuration.tieWordEmbeddings {
        _lmHead.wrappedValue = Linear(configuration.hiddenSize, configuration.vocabularySize, bias: false)
      }
    }
  }

  func forward(_ hidden: MLXArray, caches: [KVCache], reduce: (MLXArray) throws -> MLXArray) throws -> MLXArray {
    let mask = createAttentionMask(h: hidden, cache: caches.first)
    var x = hidden
    for (i, layer) in layers.enumerated() { x = try layer(x, mask: mask, cache: caches[i], reduce: reduce) }
    return x
  }

  func newCaches() -> [KVCache] { layers.map { _ in KVCacheSimple() } }

  func embed(_ tokens: MLXArray) -> MLXArray {
    guard let embedTokens else { preconditionFailure("only rank 0 embeds tokens") }
    return embedTokens(tokens)
  }

  func logits(_ hidden: MLXArray) -> MLXArray {
    guard let norm, let embedTokens else { preconditionFailure("only rank 0 produces logits") }
    let normalized = norm(hidden)
    if let lmHead { return lmHead(normalized) }
    return embedTokens.asLinear(normalized)
  }

  /// Maps a checkpoint name into this shard's module tree; nil for a name the shard does not hold.
  func localName(forCheckpointName name: String) -> String? {
    if name.hasPrefix("model.layers.") { return String(name.dropFirst("model.".count)) }
    guard coordinator else { return nil }
    if name.hasPrefix("model.embed_tokens.") || name.hasPrefix("model.norm.") { return String(name.dropFirst("model.".count)) }
    if !configuration.tieWordEmbeddings, name.hasPrefix("lm_head.") { return name }
    return nil
  }

  /// Reads one layer at a time, keeps only this rank's slice of each block tensor (copied out of
  /// the mapping), quantizes the modules the checkpoint quantized and binds the parameters.
  /// Returns the bytes this rank holds.
  @discardableResult
  func loadWeights(manifest: DistributedPipelineModelManifest) throws -> Int {
    var weights: [String: MLXArray] = [:]
    for file in manifest.files {
      let url = manifest.directory.appendingPathComponent(file.name)
      let header = try NativeSafetensorsSlice.header(url)
      var prefixes = Set<String>()
      for tensor in header.tensors where localName(forCheckpointName: tensor.name) != nil {
        if tensor.name.hasPrefix("model.layers.") {
          let rest = tensor.name.dropFirst("model.layers.".count)
          if let dot = rest.firstIndex(of: ".") { prefixes.insert("model.layers.\(rest[..<dot]).") }
        } else {
          prefixes.insert(tensor.name)
        }
      }
      for prefix in prefixes.sorted() {
        let selection = try NativeSafetensorsSlice.load(url: url, names: [], prefixes: [prefix], device: .gpu)
        for (name, array) in selection.arrays {
          guard let local = localName(forCheckpointName: name) else { continue }
          if local.hasPrefix("layers.") {
            weights[local] = try plan.shard(array, split: DistributedQwen3TensorPlanRow1633.split(forLocalName: local))
          } else {
            weights[local] = array
          }
        }
      }
    }
    if configuration.tieWordEmbeddings { weights = weights.filter { !$0.key.hasPrefix("lm_head.") } }
    if let quantization = configuration.quantization {
      try EnginePartialQuantization.quantize(model: self) { path, _ in
        weights["\(path).scales"] != nil ? (quantization.groupSize, quantization.bits, quantization.mode) : nil
      }
    }
    try update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
    eval(self)
    return weights.values.reduce(0) { $0 + $1.nbytes }
  }
}

/// Tensor-parallel generation through the authenticated ring. Every rank enters the same
/// collectives in the same order: control word, embedding broadcast, then two `all_sum` per block.
struct DistributedMLXTensorParallelGenerationRow1633 {
  struct Options: Sendable {
    let modelDirectory: URL
    var prompt: String?
    var maxTokens = 32
    var chat = false
    var reference = false
    var profileCommunication = false
    var stepTimeoutSeconds: Double = 120
  }

  struct RankEvidence: Codable, Sendable {
    let rank: Int
    let heads: [Int]
    let kvHeads: [Int]
    let intermediate: [Int]
    let holdsEmbeddingAndHead: Bool
    let heldWeightBytes: Int
    var layers: [Int]? = nil
    let peakMemoryBytes: Int
    let stepsServed: Int
  }

  struct Reference: Codable, Sendable {
    /// A step where the single-process model would have chosen another token, with that model's
    /// logit margin between its own choice and the distributed run's token.
    struct Mismatch: Codable, Sendable {
      let step: Int
      let referenceToken: Int
      let distributedToken: Int
      let referenceMargin: Double
    }

    let tokensCompared: Int
    let tokensMatched: Int
    let maximumLogitDifference: Double
    let maximumLogitDifferenceByStep: [Double]
    let mismatches: [Mismatch]
    /// Single-process mlx-swift-lm Qwen3 on the same tokens: prefill and per-token decode.
    let singleProcessPrefillSeconds: Double
    let singleProcessDecodeTokensPerSecond: Double
  }

  struct Receipt: Codable, Sendable {
    var ok: Bool
    var code: String?
    let role: String
    let strategy: String
    let groupID: String
    let configurationDigest: String
    let backend: String
    let channel: String
    let rank: Int
    let size: Int
    let formationSeconds: Double
    let bindingVerified: Bool
    let modelDigest: String
    let placementDigest: String
    let architecture: String
    let reductionDType: String
    let profileCommunication: Bool
    var promptTokens: Int?
    var generatedTokens: [Int]?
    var text: String?
    var finishReason: String?
    var timeToFirstTokenSeconds: Double?
    var decodeTokensPerSecond: Double?
    /// Rank 0, per step: [wall, compute, collective, collectives] in milliseconds (compute and
    /// collective split only with --profile-communication; otherwise [wall, control]).
    var stepMilliseconds: [[Double]]?
    var steps: Int
    var collectives: Int
    var collectiveBytes: Int
    var hiddenStateDigest: String
    var ranksAgreeOnHiddenStates: Bool
    var ranks: [RankEvidence]?
    var reference: Reference?
  }

  enum Control {
    static let stop: Int32 = 0
    static let forward: Int32 = 1
  }

  let ring: DistributedMLXRingGroupRow1187
  let options: Options
  let watchdog: DistributedMLXRingWatchdog
  let write: @Sendable (String) -> Void

  func run() async throws -> Receipt {
    let rank = ring.rank
    let size = ring.size
    let configuration = try DistributedQwen3StageConfiguration.load(directory: options.modelDirectory, allowDSA: true)
    let manifest = try DistributedPipelineModelManifest.load(directory: options.modelDirectory, configuration: configuration)
    let plans = try DistributedQwen3TensorPlanRow1633.make(configuration: configuration, size: size)
    let placementText = DistributedQwen3TensorPlanRow1633.placementText(plans, manifestDigest: manifest.digest)
    let placementDigest = DistributedMLXRingRow1187.hex(SHA256.hash(data: Data(placementText.utf8)))
    watchdog.arm("agreement", seconds: options.stepTimeoutSeconds)
    try ring.agree(Array(SHA256.hash(data: Data((ring.configuration.digest + "|" + placementText).utf8))),
      what: "model checkpoint or tensor-parallel plan")
    watchdog.disarm()

    let plan = plans[rank]
    let shard = try makeDistributedDecoderShard(configuration: configuration, plan: plan)
    let heldBytes = try shard.loadWeights(manifest: manifest)
    write(Self.event(["event": "loaded", "rank": rank, "heads": [plan.heads.lowerBound, plan.heads.upperBound],
      "intermediate": [plan.intermediate.lowerBound, plan.intermediate.upperBound], "heldWeightBytes": heldBytes]))
    MLX.Memory.peakMemory = 0

    var receipt = Receipt(ok: true, role: rank == 0 ? "coordinator" : "shard", strategy: plan.strategy,
      groupID: ring.configuration.groupID, configurationDigest: ring.configuration.digest,
      backend: ring.backend, channel: ring.channel, rank: rank, size: size,
      formationSeconds: ring.formationSeconds, bindingVerified: true, modelDigest: manifest.digest,
      placementDigest: placementDigest, architecture: configuration.dsaConfiguration == nil ? "qwen3" : "glm_moe_dsa",
      reductionDType: String(describing: DistributedMLXTensorParallelRow1633.reductionDType),
      profileCommunication: options.profileCommunication, steps: 0, collectives: 0, collectiveBytes: 0,
      hiddenStateDigest: "", ranksAgreeOnHiddenStates: false)

    var tokenizer: (any MLXLMCommon.Tokenizer)?
    var promptTokens: [Int] = []
    var eos = Set<Int>()
    if rank == 0 {
      guard let prompt = options.prompt else { throw CoreFailure(code: "invalid_input", message: "Rank 0 needs --prompt.") }
      let loaded = try await NativeMLXTokenizerLoader().load(from: options.modelDirectory)
      promptTokens = options.chat ? try loaded.applyChatTemplate(messages: [["role": "user", "content": prompt]])
        : loaded.encode(text: prompt)
      guard !promptTokens.isEmpty else { throw CoreFailure(code: "invalid_input", message: "The prompt tokenized to nothing.") }
      eos = Set([loaded.eosTokenId, loaded.unknownTokenId].compactMap { $0 })
      tokenizer = loaded
    } else if options.prompt != nil {
      throw CoreFailure(code: "invalid_input", message: "Only rank 0 takes a prompt.")
    }

    let caches = shard.newCaches()
    var steps = 0
    var collectives = 0
    var collectiveBytes = 0
    var timings: [[Double]] = []
    var hiddenDigest = SHA256()
    let profile = options.profileCommunication

    func control(_ forward: Bool, length: Int, dtype: Int32) throws -> (Bool, Int, Int32) {
      let word: [Int32] = rank == 0 ? [forward ? Control.forward : Control.stop, Int32(length), dtype] : [0, 0, 0]
      let summed = MLXDistributed.allSum(MLXArray(word), group: ring.group)
      try ring.evaluate(summed)
      let values = summed.asArray(Int32.self)
      return (values[0] == Control.forward, Int(values[1]), values[2])
    }

    /// One tensor-parallel forward over every block. Rank 0 passes tokens; every rank returns the
    /// full final hidden state (identical on every rank after each all_sum).
    func forward(tokens: [Int]?) throws -> MLXArray? {
      watchdog.arm("step \(steps + 1)", seconds: options.stepTimeoutSeconds)
      defer { watchdog.disarm() }
      let started = Date()
      let embedded = rank == 0 ? shard.embed(MLXArray(tokens!.map { Int32($0) })[.newAxis, .ellipsis]) : nil
      if let embedded { eval(embedded) }
      let (go, length, code) = try control(rank == 0, length: tokens?.count ?? 0,
        dtype: rank == 0 ? try DistributedMLXRingGenerationRow1187.dtypeCode(embedded!.dtype) : 0)
      let controlled = Date()
      guard go else { return nil }
      guard (1...65_536).contains(length) else { throw CoreFailure(code: "config_mismatch", message: "Rank 0 sent an invalid length.") }
      let dtype = try DistributedMLXRingGenerationRow1187.dtype(code: code)
      var compute = 0.0
      var communication = 0.0
      var count = 0
      func reduce(_ partial: MLXArray) throws -> MLXArray {
        count += 1
        let wide = partial.asType(DistributedMLXTensorParallelRow1633.reductionDType)
        collectiveBytes += wide.nbytes
        if profile {
          let before = Date()
          try ring.evaluate(wide)
          let computed = Date()
          compute += computed.timeIntervalSince(before)
          let summed = MLXDistributed.allSum(wide, group: ring.group)
          try ring.evaluate(summed)
          communication += Date().timeIntervalSince(computed)
          return summed
        }
        return MLXDistributed.allSum(wide, group: ring.group)
      }
      // Embedding broadcast: rank 0 contributes the embedding, the others zeros (exact in any dtype).
      let source = embedded ?? MLXArray.zeros([1, length, configuration.hiddenSize], dtype: dtype)
      guard source.dtype == dtype, source.shape == [1, length, configuration.hiddenSize] else {
        throw CoreFailure(code: "config_mismatch", message: "The embedding broadcast shape or dtype differs from rank 0's.")
      }
      let broadcastStarted = Date()
      var x = MLXDistributed.allSum(source, group: ring.group)
      try ring.evaluate(x)
      communication += Date().timeIntervalSince(broadcastStarted)
      count += 1
      collectiveBytes += source.nbytes
      x = try shard.forward(x, caches: caches, reduce: reduce)
      let finalStarted = Date()
      try ring.evaluate(x)
      if profile { compute += Date().timeIntervalSince(finalStarted) }
      hiddenDigest.update(data: x.asData(access: .copy).data)
      steps += 1
      collectives += count + 1
      let wall = Date().timeIntervalSince(started) * 1000
      if rank == 0 {
        timings.append(profile ? [wall, compute * 1000, communication * 1000, Double(count + 1)]
          : [wall, controlled.timeIntervalSince(started) * 1000])
      }
      return x
    }

    func finishEvidence() throws -> ([RankEvidence], String, Bool) {
      let digest = Array(hiddenDigest.finalize())
      let gathered = MLXDistributed.allGather(MLXArray(digest), group: ring.group)
      try ring.evaluate(gathered)
      let all = gathered.asArray(UInt8.self)
      let agree = (0..<size).allSatisfy { Array(all[($0 * 32)..<($0 * 32 + 32)]) == digest }
      let own: [Int64] = [Int64(rank), Int64(plan.heads.lowerBound), Int64(plan.heads.upperBound),
        Int64(plan.kvHeads.lowerBound), Int64(plan.kvHeads.upperBound), Int64(plan.intermediate.lowerBound),
        Int64(plan.intermediate.upperBound), Int64(heldBytes), Int64(MLX.Memory.peakMemory), Int64(steps)]
      let rows = MLXDistributed.allGather(MLXArray(own), group: ring.group)
      try ring.evaluate(rows)
      let values = rows.asArray(Int64.self)
      let width = own.count
      let evidence = (0..<size).map { index -> RankEvidence in
        let row = values[(index * width)..<(index * width + width)].map { Int($0) }
        return RankEvidence(rank: row[0], heads: [row[1], row[2]], kvHeads: [row[3], row[4]], intermediate: [row[5], row[6]],
          holdsEmbeddingAndHead: row[0] == 0, heldWeightBytes: row[7], layers: plans[index].layerRange.map { [$0.lowerBound, $0.upperBound] }, peakMemoryBytes: row[8], stepsServed: row[9])
      }
      return (evidence, DistributedMLXRingRow1187.hex(digest), agree)
    }

    if rank == 0 {
      let started = Date()
      var logitsByStep: [[Float]] = []
      func sample(_ hidden: MLXArray) -> Int {
        let logits = shard.logits(hidden[0..., (-1)..., 0...])[0, -1, 0...]
        if options.reference { logitsByStep.append(logits.asType(.float32).asArray(Float.self)) }
        return argMax(logits).item(Int.self)
      }
      var next = sample(try forward(tokens: promptTokens)!)
      let firstToken = Date().timeIntervalSince(started)
      var generated = [next]
      let decodeStarted = Date()
      while generated.count < options.maxTokens, !eos.contains(next) {
        next = sample(try forward(tokens: [next])!)
        generated.append(next)
      }
      let decodeSeconds = Date().timeIntervalSince(decodeStarted)
      watchdog.arm("stop", seconds: options.stepTimeoutSeconds)
      _ = try control(false, length: 0, dtype: 0)
      let (evidence, digest, agree) = try finishEvidence()
      watchdog.disarm()
      receipt.promptTokens = promptTokens.count
      receipt.generatedTokens = generated
      receipt.text = tokenizer?.decode(tokenIds: generated.filter { !eos.contains($0) })
      receipt.finishReason = eos.contains(next) ? "stop" : "length"
      receipt.timeToFirstTokenSeconds = firstToken
      receipt.decodeTokensPerSecond = generated.count > 1 ? Double(generated.count - 1) / max(decodeSeconds, 1e-9) : 0
      receipt.stepMilliseconds = timings
      receipt.ranks = evidence
      receipt.steps = steps
      receipt.collectives = collectives
      receipt.collectiveBytes = collectiveBytes
      receipt.hiddenStateDigest = digest
      receipt.ranksAgreeOnHiddenStates = agree
      if !agree { receipt.ok = false; receipt.code = "rank_divergence" }
      if options.reference {
        let reference = try await Self.singleProcessReference(directory: options.modelDirectory, promptTokens: promptTokens,
          generated: generated, distributedLogits: logitsByStep)
        receipt.reference = reference
        if reference.tokensMatched != reference.tokensCompared, receipt.ok { receipt.ok = false; receipt.code = "reference_mismatch" }
      }
      return receipt
    }

    while try forward(tokens: nil) != nil {
      write(Self.event(["event": "step", "rank": rank, "step": steps]))
    }
    watchdog.arm("stop", seconds: options.stepTimeoutSeconds)
    let (evidence, digest, agree) = try finishEvidence()
    watchdog.disarm()
    receipt.ranks = evidence
    receipt.steps = steps
    receipt.collectives = collectives
    receipt.collectiveBytes = collectiveBytes
    receipt.hiddenStateDigest = digest
    receipt.ranksAgreeOnHiddenStates = agree
    if !agree { receipt.ok = false; receipt.code = "rank_divergence" }
    return receipt
  }

  /// Teacher-forced single-process replay through mlx-swift-lm's own Qwen3 on the same tokens,
  /// timed per step so the same run yields the single-Mac throughput baseline.
  static func singleProcessReference(directory: URL, promptTokens: [Int], generated: [Int], distributedLogits: [[Float]])
    async throws -> Reference {
    await NativePopularModelFamiliesRegistration.registerAll()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let (matched, differences, mismatches, prefill, decode) = try await container.perform { context in
      let model = context.model
      let caches = try model.newCache(parameters: nil)
      var differences: [Double] = []
      var mismatches: [Reference.Mismatch] = []
      var matched = 0
      var prefill = 0.0
      var decode = 0.0
      var input = promptTokens
      for step in 0..<generated.count {
        let started = Date()
        let logits = model(MLXArray(input.map { Int32($0) })[.newAxis, .ellipsis], cache: caches)[0, -1, 0...].asType(.float32)
        let predicted = argMax(logits).item(Int.self)
        let seconds = Date().timeIntervalSince(started)
        if step == 0 { prefill = seconds } else { decode += seconds }
        if predicted == generated[step] {
          matched += 1
        } else {
          let margin = logits[predicted].item(Float.self) - logits[generated[step]].item(Float.self)
          mismatches.append(.init(step: step, referenceToken: predicted, distributedToken: generated[step], referenceMargin: Double(margin)))
        }
        if step < distributedLogits.count {
          differences.append(Double(abs(logits - MLXArray(distributedLogits[step])).max().item(Float.self)))
        }
        input = [generated[step]]
      }
      return (matched, differences, mismatches, prefill, decode)
    }
    return .init(tokensCompared: generated.count, tokensMatched: matched, maximumLogitDifference: differences.max() ?? 0,
      maximumLogitDifferenceByStep: differences, mismatches: mismatches, singleProcessPrefillSeconds: prefill,
      singleProcessDecodeTokensPerSecond: generated.count > 1 ? Double(generated.count - 1) / max(decode, 1e-9) : 0)
  }

  static func event(_ fields: [String: Any]) -> String { DistributedMLXRingGenerationRow1187.event(fields) }
}

/// `orvlet-engine mlx-tp-generate …`: row 1187's group, tunnel and binding, then tensor-parallel
/// generation. Status lines and the receipt go to the real stdout.
enum EngineMLXTensorParallelCommandRow1633 {
  static let usage = "Usage: orvlet-engine mlx-tp-generate --group <file> --rank <n> --psk-file <file> --model-dir <dir> [--prompt <text> (rank 0 only)] [--backend ring|jaccl] [--jaccl-devices <file>] [--jaccl-coordinator <ipv4:port>] [--max-tokens <n>] [--chat] [--reference] [--profile-communication] [--join-timeout <s>] [--step-timeout <s>]"

  static func run(_ arguments: [String], write: @escaping @Sendable (String) -> Void) async -> Int32 {
    let watchdog = DistributedMLXRingWatchdog(write: write)
    let cancel = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
    signal(SIGTERM, SIG_IGN)
    cancel.setEventHandler {
      write(EngineMLXRingCommandRow1187.failureJSON(CoreFailure(code: "cancelled", message: "The tensor-parallel run was cancelled on this rank.")))
      _exit(143)
    }
    cancel.resume()
    var ring: DistributedMLXRingGroupRow1187?
    defer { ring?.close() }
    do {
      let values = try EnginePipelineCommandRow1113.parse(arguments, usage: usage)
      guard let groupPath = values["group"], let rank = values["rank"].flatMap(Int.init), let pskFile = values["psk-file"],
        let modelDir = values["model-dir"] else { throw CoreFailure(code: "invalid_input", message: usage) }
      var options = DistributedMLXTensorParallelGenerationRow1633.Options(modelDirectory: URL(fileURLWithPath: modelDir))
      options.prompt = values["prompt"]
      options.maxTokens = values["max-tokens"].flatMap(Int.init) ?? 32
      guard (1...4096).contains(options.maxTokens) else { throw CoreFailure(code: "invalid_input", message: "--max-tokens must be 1 to 4096.") }
      options.chat = values["chat"] != nil
      options.reference = values["reference"] != nil
      options.profileCommunication = values["profile-communication"] != nil
      options.stepTimeoutSeconds = values["step-timeout"].flatMap(Double.init) ?? 120
      guard (1...3600).contains(options.stepTimeoutSeconds) else {
        throw CoreFailure(code: "invalid_input", message: "--step-timeout must be 1 to 3600 seconds.")
      }
      // The plan is checked before any network listener opens.
      let configuration = try DistributedMLXRingConfiguration.load(path: groupPath, backend: values["backend"],
        jacclDevices: values["jaccl-devices"], jacclCoordinator: values["jaccl-coordinator"])
      let groupPlan = try DistributedQwen3TensorPlanRow1633.make(configuration: try DistributedQwen3StageConfiguration.load(directory: options.modelDirectory, allowDSA: true),
        size: configuration.ranks.count)
      write(DistributedMLXTensorParallelRow1633.planPreview(configuration: configuration, plans: groupPlan, rank: rank))
      let pairing = try DistributedPipelineCredentialFile.read(path: pskFile, identity: configuration.groupID)
      let joinTimeout = values["join-timeout"].flatMap(Double.init) ?? 30
      guard (1...600).contains(joinTimeout) else { throw CoreFailure(code: "invalid_input", message: "--join-timeout must be 1 to 600 seconds.") }
      let formed = try DistributedMLXRingGroupRow1187.form(configuration: configuration, rank: rank, pairing: pairing,
        timeoutSeconds: joinTimeout, watchdog: watchdog)
      ring = formed
      write(DistributedMLXTensorParallelGenerationRow1633.event(["event": "joined", "rank": rank, "size": formed.size,
        "backend": formed.backend, "channel": formed.channel, "bindingVerified": true,
        "strategy": groupPlan[0].strategy]))
      let receipt = try await DistributedMLXTensorParallelGenerationRow1633(ring: formed, options: options, watchdog: watchdog,
        write: write).run()
      watchdog.arm("finish", seconds: options.stepTimeoutSeconds + 300)
      try formed.finish()
      watchdog.disarm()
      let encoder = JSONEncoder()
      encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
      write(String(decoding: try encoder.encode(receipt), as: UTF8.self))
      return receipt.ok ? 0 : 1
    } catch {
      write(EngineMLXRingCommandRow1187.failureJSON(error))
      return 1
    }
  }
}
