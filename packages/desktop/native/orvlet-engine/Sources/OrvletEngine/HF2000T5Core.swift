// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Modified by Orvlet: Swift/MLX original T5 decoder, trained projection and cancellation.
// Copyright 2018 Mesh TensorFlow authors, T5 Authors and HuggingFace Inc. team.
// See third-party/t5-adapter-NOTICE.md for source and full license notices.
// Internal original-graph component baseline. Data admission, leases and execution belong
// to the existing owner; this class does not create a queue, endpoint or cache.
import Foundation
import MLX
import MLXNN

final class HF2000T5Attention: Module {
  let heads: Int
  let width: Int
  @ModuleInfo(key: "q") var q: Linear
  @ModuleInfo(key: "k") var k: Linear
  @ModuleInfo(key: "v") var v: Linear
  @ModuleInfo(key: "o") var o: Linear
  @ModuleInfo(key: "relative_attention_bias") var relative: Embedding?

  init(_ g: HF2000T5Geometry, relativeBias: Bool) {
    heads=g.heads; width=g.keyValue
    _q.wrappedValue=Linear(g.channels,g.heads*g.keyValue,bias:false)
    _k.wrappedValue=Linear(g.channels,g.heads*g.keyValue,bias:false)
    _v.wrappedValue=Linear(g.channels,g.heads*g.keyValue,bias:false)
    _o.wrappedValue=Linear(g.heads*g.keyValue,g.channels,bias:false)
    _relative.wrappedValue=relativeBias ? Embedding(embeddingCount:g.buckets,dimensions:g.heads) : nil
  }
  func callAsFunction(_ query: MLXArray, context: MLXArray, bias: MLXArray) -> MLXArray {
    func split(_ x: MLXArray) -> MLXArray {
      x.reshaped(x.dim(0),x.dim(1),heads,width).transposed(0,2,1,3)
    }
    let result=MLXFast.scaledDotProductAttention(queries:split(q(query)),keys:split(k(context)),values:split(v(context)),scale:1,mask:.array(bias))
    return o(result.transposed(0,2,1,3).reshaped(query.dim(0),query.dim(1),heads*width))
  }
}

final class HF2000T5AttentionLayer: Module {
  @ModuleInfo(key: "SelfAttention") var selfAttention: HF2000T5Attention?
  @ModuleInfo(key: "EncDecAttention") var crossAttention: HF2000T5Attention?
  @ModuleInfo(key: "layer_norm") var norm: T5LayerNorm
  init(_ g: HF2000T5Geometry, cross: Bool, relative: Bool) {
    _selfAttention.wrappedValue = cross ? nil : HF2000T5Attention(g,relativeBias:relative)
    _crossAttention.wrappedValue = cross ? HF2000T5Attention(g,relativeBias:false) : nil
    _norm.wrappedValue = T5LayerNorm(g.channels,eps:g.epsilon)
  }
}

final class HF2000T5DecoderBlock: Module {
  @ModuleInfo(key: "self_attention") var selfAttention: HF2000T5AttentionLayer
  @ModuleInfo(key: "cross_attention") var crossAttention: HF2000T5AttentionLayer
  @ModuleInfo(key: "feed_forward") var feedForward: T5FeedForwardLayer
  init(_ g: HF2000T5Geometry, _ c: T5Configuration, first: Bool) {
    _selfAttention.wrappedValue=HF2000T5AttentionLayer(g,cross:false,relative:first)
    _crossAttention.wrappedValue=HF2000T5AttentionLayer(g,cross:true,relative:false)
    _feedForward.wrappedValue=T5FeedForwardLayer(c)
  }
  func callAsFunction(_ x: MLXArray, encoder: MLXArray, causalBias: MLXArray, sourceBias: MLXArray) -> MLXArray {
    let a=selfAttention.norm(x)
    var h=x+selfAttention.selfAttention!(a,context:a,bias:causalBias)
    h=h+crossAttention.crossAttention!(crossAttention.norm(h),context:encoder,bias:sourceBias)
    return h+feedForward.dense(feedForward.layerNorm(h))
  }
}

final class HF2000T5Decoder: Module {
  @ModuleInfo(key: "block") var blocks: [HF2000T5DecoderBlock]
  @ModuleInfo(key: "final_layer_norm") var norm: T5LayerNorm
  init(_ g: HF2000T5Geometry, _ c: T5Configuration) {
    _blocks.wrappedValue=(0..<g.decoderLayers).map { HF2000T5DecoderBlock(g,c,first:$0==0) }
    _norm.wrappedValue=T5LayerNorm(g.channels,eps:g.epsilon)
  }
}

/// Batch-one, unpadded full-prefix teacher-forcing baseline. The owner admits
/// complete original tensors before constructing it; no random weight is evaluated.
final class HF2000T5Core {
  let geometry: HF2000T5Geometry
  let encoder: T5Encoder
  let decoder: HF2000T5Decoder
  let lmWeight: MLXArray
  // The original rank9 header retains this legacy parameter. Current official
  // T5 reference code has no cross-relative term; preserve bytes and residency,
  // and require exact reference reconciliation before original task qualification.
  let retainedLegacyCrossRelativeBias: MLXArray?
  /// Per-block compute devices (row 1194). Nil runs every block on the caller's default device.
  var layerDevices: NativeT5LayerDevices?

  init(configuration: [String:Any], admittedIndependentTensors: [String:MLXArray]) throws {
    let g=try HF2000T5Geometry(json:configuration)
    let legacyKey="decoder.block.0.layer.1.EncDecAttention.relative_attention_bias.weight"
    let expected = try NativeT5Checkpoint.expectedShapes(
      g, includesLegacy: admittedIndependentTensors[legacyKey] != nil)
    guard Set(admittedIndependentTensors.keys)==Set(expected.keys),
      admittedIndependentTensors.allSatisfy({ $0.value.shape==expected[$0.key] && $0.value.dtype == .float32 }) else {
      throw HF2000T5Failure.invalid("The complete original T5 trained tensor set is required in float32.")
    }
    var normalized=configuration
    normalized["feed_forward_proj"]=g.gatedGELU ? "gated-gelu" : "relu"
    let c=try T5Configuration(json:normalized)
    geometry=g; encoder=T5Encoder(c); decoder=HF2000T5Decoder(g,c)
    let ew=admittedIndependentTensors.filter { T5Encoder.keep($0.key) }
    try encoder.update(parameters:ModuleParameters.unflattened(ew.map { (T5Encoder.rename($0.key),$0.value) }),verify:[.all])
    let dw=admittedIndependentTensors.filter { $0.key.hasPrefix("decoder.") && $0.key != legacyKey }.map { key,value in
      (String(key.dropFirst("decoder.".count)).replacingOccurrences(of:".layer.0.",with:".self_attention.")
        .replacingOccurrences(of:".layer.1.",with:".cross_attention.")
        .replacingOccurrences(of:".layer.2.",with:".feed_forward."),value)
    }
    try decoder.update(parameters:ModuleParameters.unflattened(dw),verify:[.all])
    lmWeight = admittedIndependentTensors[g.tiedHead ? "shared.weight" : "lm_head.weight"]!
    retainedLegacyCrossRelativeBias=admittedIndependentTensors[legacyKey]
  }

  func encoderHidden(_ source: [Int32], checkCancellation: () throws -> Void = {}) throws -> MLXArray {
    try validate(source)
    try checkCancellation()
    let length = source.count
    guard let table = encoder.encoder.blocks.first?.selfAttention.attention.relativeBias else {
      throw HF2000T5Failure.invalid("The original T5 encoder relative table is missing.")
    }
    let buckets = MLXArray(T5Encoder.relativeBuckets(length: length, buckets: geometry.buckets,
      maxDistance: geometry.maxDistance)).reshaped(length, length)
    let bias = table(buckets).transposed(2, 0, 1).expandedDimensions(axis: 0)
    var hidden = encoder.shared(MLXArray(source).reshaped(1, length))
    for (index, block) in encoder.encoder.blocks.enumerated() {
      try checkCancellation()
      hidden = onBlockDevice(layerDevices?.encoder[index]) {
        let output = block(hidden, bias: bias)
        eval(output)
        return output
      }
      try checkCancellation()
    }
    hidden = encoder.encoder.finalLayerNorm(hidden)
    eval(hidden)
    try checkCancellation()
    return hidden
  }

  /// Exposes the original unscaled final decoder state for component comparison.
  func decoderHidden(_ prefix: [Int32], encoderHidden: MLXArray,
    checkCancellation: () throws -> Void = {}) throws -> MLXArray {
    try validate(prefix)
    try checkCancellation()
    guard encoderHidden.ndim == 3, encoderHidden.dim(0) == 1,
      (1...512).contains(encoderHidden.dim(1)), encoderHidden.dim(2) == geometry.channels,
      encoderHidden.dtype == .float32 else {
      throw HF2000T5Failure.invalid("The original T5 encoder output shape is invalid.")
    }
    let length = prefix.count
    guard let table = decoder.blocks.first?.selfAttention.selfAttention?.relative else {
      throw HF2000T5Failure.invalid("The original T5 decoder relative table is missing.")
    }
    var indices: [Int32] = []
    var mask: [Float] = []
    indices.reserveCapacity(length * length)
    mask.reserveCapacity(length * length)
    for query in 0..<length { for key in 0..<length {
      indices.append(try geometry.bucket(query: query, key: key, decoder: true))
      mask.append(key > query ? -.infinity : 0)
    } }
    let buckets = MLXArray(indices).reshaped(length, length)
    let position = table(buckets).transposed(2, 0, 1).expandedDimensions(axis: 0)
    let bias = position + MLXArray(mask).reshaped(1, 1, length, length)
    let sourceBias = MLXArray.zeros([1, 1, length, encoderHidden.dim(1)])
    var hidden = encoder.shared(MLXArray(prefix).reshaped(1, length))
    for (index, block) in decoder.blocks.enumerated() {
      try checkCancellation()
      hidden = onBlockDevice(layerDevices?.decoder[index]) {
        let output = block(hidden, encoder: encoderHidden, causalBias: bias, sourceBias: sourceBias)
        eval(output)
        return output
      }
      try checkCancellation()
    }
    hidden = decoder.norm(hidden)
    eval(hidden)
    try checkCancellation()
    return hidden
  }

  func project(_ decoderHidden: MLXArray) -> MLXArray {
    let hidden = geometry.tiedHead
      ? decoderHidden * Float(pow(Double(geometry.channels), -0.5)) : decoderHidden
    return matmul(hidden, lmWeight.transposed())
  }

  func logits(_ prefix: [Int32], encoderHidden: MLXArray,
    checkCancellation: () throws -> Void = {}) throws -> MLXArray {
    let hidden = try decoderHidden(prefix, encoderHidden: encoderHidden, checkCancellation: checkCancellation)
    let result = project(hidden)
    eval(result)
    try checkCancellation()
    return result
  }

  /// Generation projects only the final position; the full component route remains available above.
  func nextLogProbabilities(_ prefix: [Int32], encoderHidden: MLXArray,
    checkCancellation: () throws -> Void) throws -> [Float] {
    let hidden = try decoderHidden(prefix, encoderHidden: encoderHidden, checkCancellation: checkCancellation)
    let logits = project(hidden[0, prefix.count - 1]).asType(.float32)
    let probabilities = logSoftmax(logits, axis: -1)
    eval(probabilities)
    try checkCancellation()
    let values = probabilities.asArray(Float.self)
    guard values.count == geometry.vocabulary, values.allSatisfy({ $0.isFinite }) else {
      throw HF2000T5Failure.invalid("The original T5 graph produced invalid token scores.")
    }
    return values
  }
  /// Builds and evaluates one block on its planned stream. Inputs computed on the other
  /// device are already evaluated, so the switch reads them from shared memory.
  private func onBlockDevice(_ placement: NativeT5LayerDevices.Placement?, _ body: () -> MLXArray) -> MLXArray {
    guard let placement else { return body() }
    return Device.withDefaultDevice(NativeT5LayerDevices.device(placement), body)
  }
  private func validate(_ tokens:[Int32]) throws {
    guard (1...512).contains(tokens.count),tokens.allSatisfy({$0>=0 && Int($0)<geometry.vocabulary}) else {
      throw HF2000T5Failure.invalid("The original T5 token input must be nonempty and within the admitted vocabulary and core length.")
    }
  }
}
