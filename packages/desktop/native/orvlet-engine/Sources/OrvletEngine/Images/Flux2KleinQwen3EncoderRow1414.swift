// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Qwen3 prompt encoding for FLUX.2 Klein. The selected layer outputs feed the Flux2 context
// projection; this module does not generate text or expose prompt tokens outside the pipeline.

import Foundation
import MLX
import MLXNN
import Tokenizers

private let flux2KleinSelectedTextLayerOutputs = [9, 18, 27]

private final class Flux2KleinQwen3AttentionRow1414: Module {
  let heads: Int
  let keyValueHeads: Int
  let headDimension: Int
  let scale: Float
  let rope: RoPE

  @ModuleInfo(key: "q_proj") var query: Linear
  @ModuleInfo(key: "k_proj") var key: Linear
  @ModuleInfo(key: "v_proj") var value: Linear
  @ModuleInfo(key: "o_proj") var output: Linear
  @ModuleInfo(key: "q_norm") var queryNorm: RMSNorm
  @ModuleInfo(key: "k_norm") var keyNorm: RMSNorm

  init(configuration: Flux2KleinArchitectureRow1414) {
    heads = configuration.attentionHeads
    keyValueHeads = configuration.keyValueHeads
    headDimension = configuration.headDimension
    scale = 1 / Float(configuration.headDimension).squareRoot()
    rope = RoPE(dimensions: configuration.headDimension, traditional: false, base: 1_000_000)
    _query.wrappedValue = Linear(configuration.hiddenSize, heads * headDimension, bias: false)
    _key.wrappedValue = Linear(configuration.hiddenSize, keyValueHeads * headDimension, bias: false)
    _value.wrappedValue = Linear(configuration.hiddenSize, keyValueHeads * headDimension, bias: false)
    _output.wrappedValue = Linear(heads * headDimension, configuration.hiddenSize, bias: false)
    _queryNorm.wrappedValue = RMSNorm(dimensions: headDimension, eps: 1e-6)
    _keyNorm.wrappedValue = RMSNorm(dimensions: headDimension, eps: 1e-6)
  }

  func callAsFunction(_ hiddenStates: MLXArray, mask: MLXArray) -> MLXArray {
    let (batch, sequenceLength) = (hiddenStates.dim(0), hiddenStates.dim(1))
    let queries = queryNorm(query(hiddenStates).reshaped(batch, sequenceLength, heads, headDimension))
      .transposed(0, 2, 1, 3)
    let keys = keyNorm(key(hiddenStates).reshaped(batch, sequenceLength, keyValueHeads, headDimension))
      .transposed(0, 2, 1, 3)
    let values = value(hiddenStates).reshaped(batch, sequenceLength, keyValueHeads, headDimension)
      .transposed(0, 2, 1, 3)
    let rotatedQueries = rope(queries)
    let rotatedKeys = rope(keys)
    let attended = MLXFast.scaledDotProductAttention(
      queries: rotatedQueries,
      keys: rotatedKeys,
      values: values,
      scale: scale,
      mask: .array(mask.asType(hiddenStates.dtype)))
    return output(attended.transposed(0, 2, 1, 3).reshaped(batch, sequenceLength, heads * headDimension))
  }
}

private final class Flux2KleinQwen3MLPRow1414: Module, UnaryLayer {
  @ModuleInfo(key: "gate_proj") var gate: Linear
  @ModuleInfo(key: "down_proj") var down: Linear
  @ModuleInfo(key: "up_proj") var up: Linear

  init(configuration: Flux2KleinArchitectureRow1414) {
    _gate.wrappedValue = Linear(configuration.hiddenSize, configuration.intermediateSize, bias: false)
    _down.wrappedValue = Linear(configuration.intermediateSize, configuration.hiddenSize, bias: false)
    _up.wrappedValue = Linear(configuration.hiddenSize, configuration.intermediateSize, bias: false)
  }

  func callAsFunction(_ hiddenStates: MLXArray) -> MLXArray {
    down(silu(gate(hiddenStates)) * up(hiddenStates))
  }
}

private final class Flux2KleinQwen3BlockRow1414: Module {
  @ModuleInfo(key: "self_attn") var attention: Flux2KleinQwen3AttentionRow1414
  @ModuleInfo(key: "input_layernorm") var inputNorm: RMSNorm
  @ModuleInfo(key: "post_attention_layernorm") var postAttentionNorm: RMSNorm
  @ModuleInfo(key: "mlp") var mlp: Flux2KleinQwen3MLPRow1414

  init(configuration: Flux2KleinArchitectureRow1414) {
    _attention.wrappedValue = Flux2KleinQwen3AttentionRow1414(configuration: configuration)
    _inputNorm.wrappedValue = RMSNorm(dimensions: configuration.hiddenSize, eps: 1e-6)
    _postAttentionNorm.wrappedValue = RMSNorm(dimensions: configuration.hiddenSize, eps: 1e-6)
    _mlp.wrappedValue = Flux2KleinQwen3MLPRow1414(configuration: configuration)
  }

  func callAsFunction(_ hiddenStates: MLXArray, mask: MLXArray) -> MLXArray {
    let afterAttention = hiddenStates + attention(inputNorm(hiddenStates), mask: mask)
    return afterAttention + mlp(postAttentionNorm(afterAttention))
  }
}

private final class Flux2KleinQwen3DecoderRow1414: Module {
  @ModuleInfo(key: "embed_tokens") var embeddings: Embedding
  @ModuleInfo(key: "layers") var layers: [Flux2KleinQwen3BlockRow1414]
  @ModuleInfo(key: "norm") var finalNorm: RMSNorm

  init(configuration: Flux2KleinArchitectureRow1414) {
    _embeddings.wrappedValue = Embedding(
      embeddingCount: configuration.vocabularySize,
      dimensions: configuration.hiddenSize)
    _layers.wrappedValue = (0 ..< configuration.hiddenLayers).map { _ in
      Flux2KleinQwen3BlockRow1414(configuration: configuration)
    }
    _finalNorm.wrappedValue = RMSNorm(dimensions: configuration.hiddenSize, eps: 1e-6)
  }

  func selectedStates(_ tokenIDs: MLXArray, mask: MLXArray) throws -> MLXArray {
    var hiddenStates = embeddings(tokenIDs)
    var selected: [Int: MLXArray] = [:]
    for (index, layer) in layers.enumerated() {
      try Task.checkCancellation()
      hiddenStates = layer(hiddenStates, mask: mask)
      let outputIndex = index + 1
      if flux2KleinSelectedTextLayerOutputs.contains(outputIndex) {
        selected[outputIndex] = hiddenStates
      }
    }
    guard let layer9 = selected[9], let layer18 = selected[18], let layer27 = selected[27] else {
      preconditionFailure("The validated Klein Qwen3 encoder must expose all selected hidden layers.")
    }
    return concatenated([layer9, layer18, layer27], axis: -1)
  }
}

private final class Flux2KleinQwen3ModelRow1414: Module {
  @ModuleInfo(key: "model") var decoder: Flux2KleinQwen3DecoderRow1414

  init(configuration: Flux2KleinArchitectureRow1414) {
    _decoder.wrappedValue = Flux2KleinQwen3DecoderRow1414(configuration: configuration)
  }

  func selectedStates(_ tokenIDs: MLXArray, mask: MLXArray) throws -> MLXArray {
    try decoder.selectedStates(tokenIDs, mask: mask)
  }
}

final class Flux2KleinQwen3EncoderRow1414 {
  static let maximumSequenceLength = 512
  let configuration: Flux2KleinArchitectureRow1414
  private let model: Flux2KleinQwen3ModelRow1414
  let tokenizer: any Tokenizer
  let padTokenID: Int
  let dtype: DType

  init(folder: URL, configuration: Flux2KleinArchitectureRow1414, dtype: DType = .bfloat16) async throws {
    self.configuration = configuration
    self.dtype = dtype
    model = Flux2KleinQwen3ModelRow1414(configuration: configuration)
    let loadedTokenizer: any Tokenizer
    do {
      loadedTokenizer = try await AutoTokenizer.from(modelFolder: folder.appendingPathComponent("tokenizer"))
    } catch {
      throw ImageModelFailure.invalidModel("The Qwen3 tokenizer could not be read or parsed.")
    }
    guard let pad = loadedTokenizer.convertTokenToId("<|endoftext|>"), pad >= 0, pad < configuration.vocabularySize else {
      throw ImageModelFailure.invalidModel("The Qwen3 tokenizer has no valid <|endoftext|> padding token.")
    }
    tokenizer = loadedTokenizer
    padTokenID = pad
    try ImagePipelineLoader.loadWeights(model, directory: folder.appendingPathComponent("text_encoder"), dtype: dtype,
      keep: { $0.hasPrefix("model.") })
  }

  func encode(_ prompt: String) throws -> MLXArray {
    let formatted: [Int]
    do {
      formatted = try tokenizer.applyChatTemplate(
        messages: [["role": "user", "content": prompt]],
        chatTemplate: nil,
        addGenerationPrompt: true,
        truncation: false,
        maxLength: nil,
        tools: nil,
        additionalContext: ["enable_thinking": false])
    } catch {
      throw ImageModelFailure.invalidModel("The Qwen3 chat template could not format the prompt.")
    }
    let ids = Array(formatted.prefix(Self.maximumSequenceLength))
    guard !ids.isEmpty, ids.allSatisfy({ (0 ..< configuration.vocabularySize).contains($0) }) else {
      throw ImageModelFailure.invalidModel("The Qwen3 chat template returned no valid token IDs.")
    }
    let tokenIDs = ids.map(Int32.init) + [Int32](repeating: Int32(padTokenID), count: Self.maximumSequenceLength - ids.count)
    let input = MLXArray(tokenIDs).reshaped(1, Self.maximumSequenceLength)
    let mask = Self.causalPaddingMask(validTokenCount: ids.count)
    let embeddings = try model.selectedStates(input, mask: mask).asType(dtype)
    eval(embeddings)
    try Task.checkCancellation()
    return embeddings
  }

  private static func causalPaddingMask(validTokenCount: Int) -> MLXArray {
    let length = maximumSequenceLength
    var values = [Float](repeating: -Float.greatestFiniteMagnitude, count: length * length)
    for query in 0 ..< length {
      for key in 0 ..< min(query + 1, validTokenCount) {
        values[query * length + key] = 0
      }
    }
    return MLXArray(values).reshaped(1, 1, length, length)
  }
}
