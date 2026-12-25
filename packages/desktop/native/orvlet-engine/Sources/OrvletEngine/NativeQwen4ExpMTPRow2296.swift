// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Rows 2013, 2296, 2616: the native MTP head for Qwen3.8-Flash-Next (`qwen4_exp`).
//
// Matches the shipped `Qwen4ExpMultiTokenPredictor` (`residual_linear_shared`) layout
// (specs/qwen4-exp-architecture.md, "Native MTP head"):
//   1. `e = fc_embedding(pre_fc_norm_embedding(embed))` (`[B, T, 1, H]`);
//   2. `h = pre_fc_norm_hidden(hidden).reshaped(B, T, hc_count, H)`;
//   3. `hyper_in = (fc_hidden(h) + e).reshaped(B, T, hc_count * H)` (shared `fc_hidden` per stream);
//   4. `hyper_out = mtp.layers(hyper_in, caches: ...)` (full-attention QSA + MoE, no PLE);
//   5. Output mixdown through `mtp.hyper_connection_mixer` (`outputMixer.mix(hyper_out).mixed`),
//      then projected by the target's shared `lm_head`.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

final class NativeQwen4ExpMTPHead: Module {
  let streams: Int
  let hidden: Int
  let computeType: DType?
  @ModuleInfo(key: "pre_fc_norm_embedding") var embedNorm: NativeQwen4ExpRMSNorm
  @ModuleInfo(key: "pre_fc_norm_hidden") var hiddenNorm: NativeQwen4ExpRMSNorm
  @ModuleInfo(key: "fc_embedding") var embeddingProjector: Linear
  @ModuleInfo(key: "fc_hidden") var hiddenProjector: Linear
  /// The head's own output stream mixdown before `lm_head` (`mtp.hyper_connection_mixer`).
  @ModuleInfo(key: "hyper_connection_mixer") var outputMixer: NativeQwen4ExpHyperConnection
  @ModuleInfo(key: "layers") var layers: [NativeQwen4ExpDecoderLayer]

  init(_ c: NativeQwen4ExpContract, routed: Module? = nil) {
    precondition(c.mtpLayers >= 1, "an MTP head needs mtp_num_hidden_layers >= 1")
    streams = c.hyperConnections
    hidden = c.hiddenDimensions
    computeType = c.computeType?.dtype
    let eps = Float(c.normEpsilon)
    _embedNorm.wrappedValue = NativeQwen4ExpRMSNorm(
      dimensions: c.hiddenDimensions, eps: eps, shift: c.normShift)
    // Zero-centred RMSNorm over the flattened hyper-connection state `[hc_count * hidden]`.
    _hiddenNorm.wrappedValue = NativeQwen4ExpRMSNorm(
      dimensions: c.hyperWidth, eps: eps, shift: c.normShift)
    _embeddingProjector.wrappedValue = Linear(c.hiddenDimensions, c.hiddenDimensions, bias: false)
    _hiddenProjector.wrappedValue = Linear(c.hiddenDimensions, c.hiddenDimensions, bias: false)
    _outputMixer.wrappedValue = NativeQwen4ExpHyperConnection(c, combines: false)
    // Full-attention QSA + MoE layer(s) built outside the trunk schedule, with `mtpRotary`.
    _layers.wrappedValue = (0..<c.mtpLayers).map { _ in
      NativeQwen4ExpDecoderLayer(c, kind: .sparse, routed: routed, ple: nil, rotary: c.mtpRotary)
    }
    super.init()
  }

  /// The MTP layer stack's pre-mixdown hyper-connection state `[..., streams * hidden]`.
  ///
  /// `embedding` is the current token's embedding `[tokens, hidden]` (or `[batch, tokens, hidden]`);
  /// `hidden` is the previous hyper-connection state `[tokens, streams * hidden]` (or the batched
  /// form). One private QSA cache per MTP layer; a chained draft step feeds this call's return
  /// value directly back as the next `hidden`.
  func forward(
    embedding: MLXArray, hidden: MLXArray, tokens: MLXArray? = nil, caches: [KVCache]
  ) -> MLXArray {
    precondition(embedding.dim(-1) == self.hidden, "MTP embedding width does not match the contract")
    precondition(hidden.dim(-1) == streams * self.hidden, "MTP hidden state is not hyper-width")
    precondition(caches.isEmpty || caches.count == layers.count, "MTP cache/layer count mismatch")
    // The decoder layer expects `[batch, length, …]`; wrap a 2-D test input and squeeze back out.
    let unbatched = embedding.ndim == 2
    var embed = unbatched ? embedding.expandedDimensions(axis: 0) : embedding
    var state = unbatched ? hidden.expandedDimensions(axis: 0) : hidden
    if let computeType {
      if embed.dtype != computeType { embed = embed.asType(computeType) }
      if state.dtype != computeType { state = state.asType(computeType) }
    }
    let batch = embed.dim(0), length = embed.dim(1)
    let projectedEmbed = embeddingProjector(embedNorm(embed))
      .reshaped(batch, length, 1, self.hidden)
    let normedHidden = hiddenNorm(state)
      .reshaped(batch, length, streams, self.hidden)
    var hyper = (hiddenProjector(normedHidden) + projectedEmbed)
      .reshaped(batch, length, streams * self.hidden)
    let tokenIds = tokens ?? MLXArray.zeros([batch, length], dtype: .int32)
    for (index, layer) in layers.enumerated() {
      hyper = layer(
        hyper, tokens: tokenIds,
        cache: caches.isEmpty ? nil : caches[index], rotary: nil)
    }
    return unbatched ? hyper.squeezed(axis: 0) : hyper
  }

  /// Mixes the head's hyper-connection state down to `[..., hidden]` via `mtp.hyper_connection_mixer`.
  func mixOutput(_ hyper: MLXArray) -> MLXArray {
    outputMixer.mix(hyper).mixed
  }

  /// Projects a pre-mixdown hyper state `[..., streams * hidden]` to vocabulary logits using
  /// `mtp.hyper_connection_mixer` and the target's shared `lm_head`.
  func projectLogits(_ hyper: MLXArray, head: Linear) -> MLXArray {
    var values = head(mixOutput(hyper))
    if let computeType, values.dtype != computeType { values = values.asType(computeType) }
    return values
  }

  /// The MTP layer stack's logits for the next token.
  func logits(
    embedding: MLXArray, hidden: MLXArray, tokens: MLXArray? = nil,
    caches: [KVCache], head: Linear
  ) -> MLXArray {
    let hyper = forward(embedding: embedding, hidden: hidden, tokens: tokens, caches: caches)
    return projectLogits(hyper, head: head)
  }

  /// Single-cache convenience for a one-layer head (the shipped checkpoint's shape).
  func logits(
    embedding: MLXArray, hidden: MLXArray, tokens: MLXArray? = nil,
    cache: KVCache?, head: Linear
  ) -> MLXArray {
    logits(
      embedding: embedding, hidden: hidden, tokens: tokens,
      caches: cache.map { [$0] } ?? [], head: head)
  }

  /// The next token id by greedy choice.
  func propose(
    embedding: MLXArray, hidden: MLXArray, tokens: MLXArray? = nil,
    cache: KVCache?, head: Linear
  ) -> MLXArray {
    let hyper = forward(
      embedding: embedding, hidden: hidden, tokens: tokens,
      caches: cache.map { [$0] } ?? [])
    let last = hyper.ndim == 2
      ? hyper[(hyper.dim(0) - 1)..., 0...]
      : hyper[0..., (hyper.dim(1) - 1)..., 0...]
    return argMax(projectLogits(last, head: head), axis: -1)
  }
}
