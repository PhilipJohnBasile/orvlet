// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

protocol DistributedDecoderShard {
  func embed(_ tokens: MLXArray) -> MLXArray
  func logits(_ hidden: MLXArray) -> MLXArray
  func newCaches() -> [KVCache]
  func forward(_ hidden: MLXArray, caches: [KVCache], reduce: (MLXArray) throws -> MLXArray) throws -> MLXArray
  func loadWeights(manifest: DistributedPipelineModelManifest) throws -> Int
}

func makeDistributedDecoderShard(configuration: DistributedQwen3StageConfiguration,
  plan: DistributedQwen3TensorPlanRow1633) throws -> any DistributedDecoderShard {
  if let data = configuration.dsaConfiguration, let range = plan.layerRange {
    return try DistributedGlmDSAShard(data: data, range: range, rank: plan.rank)
  }
  return DistributedQwen3TensorShardRow1633(configuration: configuration, plan: plan)
}

final class DistributedGlmDSAShard: Module, DistributedDecoderShard {
  let range: Range<Int>
  let rank: Int
  let config: NativeGlmDSAConfiguration
  let quantization: BaseConfiguration.PerLayerQuantization?
  let layers: [NativeGlmDSABlock]
  @ModuleInfo(key: "embed_tokens") var embedding: Embedding?
  let norm: RMSNorm?
  @ModuleInfo(key: "lm_head") var head: Linear?

  init(data: Data, range: Range<Int>, rank: Int) throws {
    self.range = range
    self.rank = rank
    let c = try NativeGlmDSAConfiguration(data: data)
    config = c
    quantization = try JSONDecoder().decode(BaseConfiguration.self, from: data).perLayerQuantization
    layers = range.map { NativeGlmDSABlock(c, layer: $0) }
    norm = rank == 0 ? RMSNorm(dimensions: c.base.hiddenSize, eps: c.base.rmsNormEps) : nil
    if rank == 0 {
      _embedding.wrappedValue = Embedding(embeddingCount: c.base.vocabularySize, dimensions: c.base.hiddenSize)
      _head.wrappedValue = Linear(c.base.hiddenSize, c.base.vocabularySize, bias: false)
    }
    super.init()
    train(false)
  }

  func newCaches() -> [KVCache] { layers.map { _ in KVCacheSimple() } }
  func embed(_ tokens: MLXArray) -> MLXArray { embedding!(tokens) }
  func logits(_ hidden: MLXArray) -> MLXArray { head!(norm!(hidden)) }

  func localForward(_ hidden: MLXArray, caches: [KVCache]) -> MLXArray {
    var x = hidden
    var selection: MLXArray?
    for (i, layer) in layers.enumerated() { x = layer(x, cache: caches[i], selection: &selection) }
    return x
  }

  func forward(_ hidden: MLXArray, caches: [KVCache], reduce: (MLXArray) throws -> MLXArray) throws -> MLXArray {
    let zero = MLXArray.zeros(hidden.shape, dtype: hidden.dtype)
    let first = try reduce(rank == 0 ? localForward(hidden, caches: caches) : zero).asType(hidden.dtype)
    return try reduce(rank == 1 ? localForward(first, caches: caches) : zero).asType(hidden.dtype)
  }

  private func localName(_ name: String) -> String? {
    let parts = name.split(separator: ".", maxSplits: 3)
    if parts.count == 4, parts[0] == "model", parts[1] == "layers", let i = Int(parts[2]), range.contains(i) {
      return "layers.\(i - range.lowerBound)." + parts[3]
    }
    guard rank == 0 else { return nil }
    if name.hasPrefix("model.embed_tokens.") || name == "model.norm.weight" { return String(name.dropFirst(6)) }
    return name.hasPrefix("lm_head.") ? name : nil
  }

  func loadWeights(manifest: DistributedPipelineModelManifest) throws -> Int {
    var weights: [String: MLXArray] = [:]
    for file in manifest.files {
      let url = manifest.directory.appendingPathComponent(file.name)
      let header = try NativeSafetensorsSlice.header(url)
      let names = Set(header.tensors.map(\.name).filter { localName($0) != nil })
      guard !names.isEmpty else { continue }
      let selected = try NativeSafetensorsSlice.load(url: url, names: names, prefixes: [], device: .gpu)
      for (name, value) in selected.arrays {
        let key = localName(name)!
        guard weights[key] == nil else { throw NativeGlm5NextContract.invalid("Duplicate DSA shard tensor " + name) }
        weights[key] = value
      }
    }
    for i in layers.indices {
      NativeGlmExpertWeights.stack(&weights, stem: "layers.\(i).mlp", count: config.base.nRoutedExperts!)
    }
    if config.blockFP8 { try NativeGlmDSAFP8.install(weights: weights, model: self) }
    if let quantization {
      try EnginePartialQuantization.quantize(model: self) { path, _ in
        guard weights[path + ".scales"] != nil else { return nil }
        let components = path.split(separator: ".", maxSplits: 2)
        var source = path.hasPrefix("lm_head") ? path : "model." + path
        if components.count == 3, components[0] == "layers", let i = Int(components[1]) {
          source = "model.layers.\(range.lowerBound + i)." + components[2]
        }
        return quantization.quantization(layer: source)?.asTuple
      }
    }
    try update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
    eval(self)
    return weights.values.reduce(0) { $0 + $1.nbytes }
  }
}
