// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

/// The loaded model of a Prism Hadamard Qwen3.5 text pack (specs/orvlet-engine-prism-hadamard-qwen35.md,
/// "Decode step"). It holds the pinned stock `Qwen35TextModel` under `language_model`, the pack's own
/// tensor namespace, so loading, sanitizing, caches, prompt preparation and every multi-token forward
/// are the stock model's. Only a plain one-token decode step runs through the engine's own
/// `NativePrismHadamardDecoder`; anything it does not accept (quantized or rotating caches, batches,
/// masks, model state such as MTP emission) takes the stock path unchanged.
final class NativePrismHadamardQwen35Model: Module, LLMModel, KVCacheDimensionProvider,
  SpeculativeCacheRewindModel {
  let vocabularySize: Int
  let kvHeads: [Int]
  let geometry: NativePrismHadamardQwen35Geometry

  @ModuleInfo(key: "language_model") var languageModel: Qwen35TextModel

  /// Engine-owned decode state: not a module, so its derived arrays are never parameters, and
  /// `invalidateCompiledTraces()` on this model drops them with the stock traces.
  let decoder: NativePrismHadamardDecoder

  init(textConfiguration: Data, geometry: NativePrismHadamardQwen35Geometry,
    options: NativePrismHadamardDecodeOptions = .fromEnvironment()) throws {
    let text = try JSONDecoder().decode(Qwen35TextConfiguration.self, from: textConfiguration)
    self.geometry = geometry
    vocabularySize = geometry.vocabulary
    kvHeads = Array(repeating: geometry.kvHeads, count: geometry.layers)
    decoder = NativePrismHadamardDecoder(geometry: geometry, options: options)
    _languageModel.wrappedValue = Qwen35TextModel(text)
    super.init()
  }

  /// The `text_config` object of a pack's `config.json`, as the stock `Qwen35Configuration` decodes it.
  static func textConfiguration(_ configuration: Data) throws -> Data {
    guard let root = try JSONSerialization.jsonObject(with: configuration) as? [String: Any],
      let text = root["text_config"] as? [String: Any] else {
      throw NativePrismHadamardQwen35Contract.invalid("config.json has no text_config object.")
    }
    return try JSONSerialization.data(withJSONObject: text)
  }

  /// MLX core 0.32's `gated_delta_chunk_size(int T)` dispatches chunked NAX (hardware TF32) for
  /// `T > 8` on M5-class GPUs without checking `MLX_ENABLE_TF32`. Bind the Orvlet float32 GDN
  /// kernel on multi-token prefill when `MLX_ENABLE_TF32 == "0"` and no caller override is set,
  /// leaving single-token decode (`T == 1`) untouched.
  static func withStrictPrefillGatedDelta<Result>(sequenceLength: Int, _ body: () throws -> Result) rethrows -> Result {
    guard sequenceLength > 8, OrvletGatedDeltaKernel.useOrvletKernel == nil,
      getenv("MLX_ENABLE_TF32").map({ String(cString: $0) == "0" }) == true else {
      return try body()
    }
    return try OrvletGatedDeltaKernel.$useOrvletKernel.withValue(true, operation: body)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    if let logits = decoder.decode(model: self, tokens: inputs, cache: cache) { return logits }
    return Self.withStrictPrefillGatedDelta(sequenceLength: inputs.dim(-1)) {
      languageModel(inputs, cache: cache)
    }
  }

  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    if state == nil, input.mask == nil, let logits = decoder.decode(model: self, tokens: input.tokens, cache: cache) {
      return LMOutput(logits: logits)
    }
    return Self.withStrictPrefillGatedDelta(sequenceLength: input.tokens.dim(-1)) {
      languageModel(input, cache: cache, state: state)
    }
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] {
    try languageModel.newCache(parameters: parameters)
  }

  /// The stock preparation, then the decode step's derived weights. A failure leaves the model on
  /// the stock path (the loader logs it and keeps the model usable).
  func prepare() throws {
    try languageModel.prepare()
    try decoder.prepare(model: self)
  }

  /// The stock top-level model's sanitize: the vision tower is not loaded and every key lives under
  /// `language_model.`; then the text model's own sanitize.
  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var sanitized = [String: MLXArray]()
    for (key, value) in weights {
      if key.hasPrefix("vision_tower") || key.hasPrefix("model.visual") { continue }
      var key = key
      if key.hasPrefix("model.language_model") {
        key = key.replacingOccurrences(of: "model.language_model", with: "language_model.model")
      } else if !key.hasPrefix("language_model.") {
        key = "language_model." + key
      }
      sanitized[key] = value
    }
    return languageModel.sanitize(weights: sanitized)
  }

  var loraLayers: [Module] {
    let layers = languageModel.model.namedModules().compactMap { path, module -> (Int, Module)? in
      let parts = path.split(separator: ".")
      guard parts.count == 2, parts[0] == "layers", let index = Int(parts[1]) else { return nil }
      return (index, module)
    }
    return layers.sorted { $0.0 < $1.0 }.map(\.1)
  }

  var maximumNativeTargetCacheRewind: Int { 1 }
  var toolCallFormat: ToolCallFormat? { .qwen35 }
  var reasoningConfig: ReasoningConfig? { QwenReasoningProtocol.tagged }
}

extension NativePrismHadamardQwen35Model: OrvletMTPQwenTargetSource {
  func orvletMTPEmbeddingAndHead() -> (Embedding, Linear?)? {
    languageModel.orvletMTPEmbeddingAndHead()
  }
}

/// The text network's shape, from the admitted `config.json` (the decode step needs more of it than
/// the packed-module contract does).
struct NativePrismHadamardQwen35Geometry: Sendable, Equatable {
  let hidden: Int
  let intermediate: Int
  let vocabulary: Int
  let layers: Int
  let heads: Int
  let kvHeads: Int
  let headDim: Int
  let keyHeads: Int
  let valueHeads: Int
  let keyDim: Int
  let valueDim: Int
  let convKernel: Int
  let rmsNormEps: Float
  let fullAttention: [Bool]
  let block: Int

  var keyWidth: Int { keyHeads * keyDim }
  var valueWidth: Int { valueHeads * valueDim }
  var convWidth: Int { 2 * keyWidth + valueWidth }
  var attentionWidth: Int { heads * headDim }

  init(contract: NativePrismHadamardQwen35Contract, configuration: Data) throws {
    guard let root = try JSONSerialization.jsonObject(with: configuration) as? [String: Any],
      let text = root["text_config"] as? [String: Any] else {
      throw NativePrismHadamardQwen35Contract.invalid("config.json has no text_config object.")
    }
    func integer(_ key: String) throws -> Int {
      guard let value = NativePrismHadamardManifest.integer(text[key]), value > 0 else {
        throw NativePrismHadamardQwen35Contract.invalid("text_config needs a positive \(key).")
      }
      return value
    }
    hidden = try integer("hidden_size")
    intermediate = try integer("intermediate_size")
    vocabulary = try integer("vocab_size")
    layers = try integer("num_hidden_layers")
    heads = try integer("num_attention_heads")
    kvHeads = try integer("num_key_value_heads")
    headDim = try integer("head_dim")
    keyHeads = try integer("linear_num_key_heads")
    valueHeads = try integer("linear_num_value_heads")
    keyDim = try integer("linear_key_head_dim")
    valueDim = try integer("linear_value_head_dim")
    convKernel = try integer("linear_conv_kernel_dim")
    let eps = (text["rms_norm_eps"] as? NSNumber)?.floatValue ?? 1e-6
    guard eps.isFinite, eps > 0 else { throw NativePrismHadamardQwen35Contract.invalid("text_config.rms_norm_eps must be positive.") }
    rmsNormEps = eps
    fullAttention = contract.fullAttention
    block = contract.block
    guard layers == contract.layers, hidden == contract.hiddenSize, vocabulary == contract.vocabularySize else {
      throw NativePrismHadamardQwen35Contract.invalid("config.json disagrees with its packed-module contract.")
    }
  }
}
