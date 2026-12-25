// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN

// Native MLX Swift decoder for Mamba-1 (`mamba`) and Falcon-Mamba (`falcon_mamba`),
// grounded in `state-spaces/mamba-130m-hf` and
// `mlx_lm/models/mamba.py` (`specs/orvlet-engine-row3339-recurrent-hybrid-decoders.md`).

struct NativeMambaConfiguration: Codable, Sendable {
  let modelType: String
  let vocabularySize: Int
  let hiddenSize: Int
  let intermediateSize: Int
  let stateSize: Int
  let numHiddenLayers: Int
  let convKernel: Int
  let useBias: Bool
  let useConvBias: Bool
  let timeStepRank: Int
  let layerNormEpsilon: Float
  let tieWordEmbeddings: Bool
  let useBcdtRms: Bool
  let mixerRmsEps: Float

  init(from decoder: Decoder) throws {
    let top = try decoder.container(keyedBy: AnyCodingKey.self)
    let c: KeyedDecodingContainer<AnyCodingKey> = top.contains(AnyCodingKey("text_config"))
      ? try top.nestedContainer(keyedBy: AnyCodingKey.self, forKey: AnyCodingKey("text_config"))
      : top

    let decodedType = (try c.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type"))
      ?? (try top.decodeIfPresent(String.self, forKey: AnyCodingKey("model_type")))
      ?? "mamba").lowercased()
    modelType = decodedType

    let vocab = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("vocab_size"))
      ?? (try top.decode(Int.self, forKey: AnyCodingKey("vocab_size")))
    let hidden = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("hidden_size"))
      ?? (try c.decode(Int.self, forKey: AnyCodingKey("d_model")))
    let expand = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("expand")) ?? 2
    let intermediate = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("intermediate_size"))
      ?? (try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("d_inner")))
      ?? (hidden * expand)
    let state = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("state_size"))
      ?? (try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("d_state")))
      ?? 16
    let layers = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("num_hidden_layers"))
      ?? (try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("n_layer")))
      ?? (try c.decode(Int.self, forKey: AnyCodingKey("n_layers")))
    let conv = try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("conv_kernel"))
      ?? (try c.decodeIfPresent(Int.self, forKey: AnyCodingKey("d_conv")))
      ?? 4
    let bias = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("use_bias"))
      ?? (try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("bias")))
      ?? false
    let convBias = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("use_conv_bias"))
      ?? (try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("conv_bias")))
      ?? true

    let dtRank: Int
    if let intRank = try? c.decodeIfPresent(Int.self, forKey: AnyCodingKey("time_step_rank")) {
      dtRank = intRank
    } else if let strRank = try? c.decodeIfPresent(String.self, forKey: AnyCodingKey("time_step_rank")),
      strRank.lowercased() == "auto" {
      dtRank = (hidden + 15) / 16
    } else {
      dtRank = (hidden + 15) / 16
    }

    let normEps = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("layer_norm_epsilon"))
      ?? (try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("rms_norm_eps")))
      ?? 1e-5
    let tie = try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("tie_word_embeddings")) ?? true
    let bcdtRms = decodedType == "falcon_mamba"
      ? true
      : (try c.decodeIfPresent(Bool.self, forKey: AnyCodingKey("use_bcdt_rms")) ?? false)
    let mixerEps = try c.decodeIfPresent(Float.self, forKey: AnyCodingKey("mixer_rms_eps")) ?? 1e-6

    guard vocab > 0, hidden > 0, intermediate > 0, state > 0, layers > 0, conv > 0, dtRank > 0 else {
      throw DecodingError.dataCorrupted(
        DecodingError.Context(
          codingPath: c.codingPath,
          debugDescription: "Invalid Mamba configuration dimensions"))
    }

    vocabularySize = vocab
    hiddenSize = hidden
    intermediateSize = intermediate
    stateSize = state
    numHiddenLayers = layers
    convKernel = conv
    useBias = bias
    useConvBias = convBias
    timeStepRank = dtRank
    layerNormEpsilon = normEps
    tieWordEmbeddings = tie
    useBcdtRms = bcdtRms
    mixerRmsEps = mixerEps
  }
}

private final class NativeMambaBlock: Module {
  let args: NativeMambaConfiguration
  let hiddenSize: Int
  let ssmStateSize: Int
  let convKernelSize: Int
  let intermediateSize: Int
  let timeStepRank: Int
  let useBcdtRms: Bool

  @ModuleInfo(key: "in_proj") var inProj: Linear
  @ModuleInfo(key: "conv1d") var conv1d: Conv1d
  @ModuleInfo(key: "x_proj") var xProj: Linear
  @ModuleInfo(key: "dt_proj") var dtProj: Linear
  @ParameterInfo(key: "A_log") var aLog: MLXArray
  @ParameterInfo(key: "D") var D: MLXArray
  @ModuleInfo(key: "out_proj") var outProj: Linear

  init(_ args: NativeMambaConfiguration) {
    self.args = args
    self.hiddenSize = args.hiddenSize
    self.ssmStateSize = args.stateSize
    self.convKernelSize = args.convKernel
    self.intermediateSize = args.intermediateSize
    self.timeStepRank = args.timeStepRank
    self.useBcdtRms = args.useBcdtRms

    self._inProj.wrappedValue = Linear(hiddenSize, intermediateSize * 2, bias: args.useBias)
    self._conv1d.wrappedValue = Conv1d(
      inputChannels: intermediateSize,
      outputChannels: intermediateSize,
      kernelSize: convKernelSize,
      padding: 0,
      groups: intermediateSize,
      bias: args.useConvBias
    )
    self._xProj.wrappedValue = Linear(
      intermediateSize, timeStepRank + 2 * ssmStateSize, bias: false)
    self._dtProj.wrappedValue = Linear(timeStepRank, intermediateSize, bias: true)

    let row = MLXArray(1...ssmStateSize).asType(.float32).reshaped(1, ssmStateSize)
    let aInit = MLX.repeated(row, count: intermediateSize, axis: 0)
    self._aLog.wrappedValue = log(aInit)
    self._D.wrappedValue = MLXArray.ones([intermediateSize])

    self._outProj.wrappedValue = Linear(intermediateSize, hiddenSize, bias: args.useBias)
  }

  private func ssmStep(
    _ x: MLXArray, A: MLXArray, state: MLXArray?
  ) -> (MLXArray, MLXArray) {
    let deltaBC = xProj(x)
    let parts = deltaBC.split(
      indices: [timeStepRank, timeStepRank + ssmStateSize], axis: -1)
    var delta = parts[0]
    var bParam = parts[1]
    var cParam = parts[2]
    if useBcdtRms {
      let eps = args.mixerRmsEps
      let wDelta = MLXArray.ones([timeStepRank], dtype: delta.dtype)
      let wState = MLXArray.ones([ssmStateSize], dtype: bParam.dtype)
      delta = MLXFast.rmsNorm(delta, weight: wDelta, eps: eps)
      bParam = MLXFast.rmsNorm(bParam, weight: wState, eps: eps)
      cParam = MLXFast.rmsNorm(cParam, weight: wState, eps: eps)
    }
    delta = softplus(dtProj(delta))
    var newState = (delta * x)[.ellipsis, .newAxis] * bParam[0..., .newAxis, 0...]
    if let state {
      newState = newState + state * exp(delta[.ellipsis, .newAxis] * A)
    }
    let y = matmul(newState, cParam[.ellipsis, .newAxis]).squeezed(axis: 2) + D * x
    return (y, newState)
  }

  func callAsFunction(_ x: MLXArray, cache: KVCache?) -> MLXArray {
    let B = x.dim(0)
    let T = x.dim(1)
    let arrayCache = cache as? ArraysCache
    let convCache = arrayCache?[0]
    let stateCache = arrayCache?[1]

    let xz = inProj(x)
    let (xBranch, z) = xz.split(axis: -1)

    let k = convKernelSize
    let xFull: MLXArray
    if let convCache {
      xFull = concatenated([convCache, xBranch], axis: 1)
    } else if k > 1 {
      let pad = MLXArray.zeros([B, k - 1, intermediateSize], dtype: xBranch.dtype)
      xFull = concatenated([pad, xBranch], axis: 1)
    } else {
      xFull = xBranch
    }

    let convOut = conv1d(xFull)
    let newConvCache: MLXArray
    if k > 1 {
      let start = xFull.dim(1) - (k - 1)
      newConvCache = MLX.contiguous(xFull[0..., start..., 0...])
    } else {
      newConvCache = MLXArray.zeros([B, 0, intermediateSize], dtype: xBranch.dtype)
    }

    let xAct = silu(convOut)
    let A = -exp(aLog)

    var currentState = stateCache
    var ys: [MLXArray] = []
    ys.reserveCapacity(T)
    for t in 0..<T {
      let (yt, nextState) = ssmStep(xAct[0..., t, 0...], A: A, state: currentState)
      currentState = nextState
      ys.append(yt)
    }
    let y = stacked(ys, axis: 1)
    let output = outProj(silu(z) * y)

    if let arrayCache {
      arrayCache[0] = newConvCache
      arrayCache[1] = currentState
      arrayCache.offset += T
    }
    return output
  }
}

private final class NativeMambaResidualBlock: Module {
  @ModuleInfo(key: "mixer") var mixer: NativeMambaBlock
  @ModuleInfo(key: "norm") var norm: RMSNorm

  init(_ args: NativeMambaConfiguration) {
    self._mixer.wrappedValue = NativeMambaBlock(args)
    self._norm.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.layerNormEpsilon)
  }

  func callAsFunction(_ x: MLXArray, cache: KVCache?) -> MLXArray {
    x + mixer(norm(x), cache: cache)
  }
}

final class NativeMambaBackbone: Module {
  @ModuleInfo(key: "embeddings") var embeddings: Embedding
  fileprivate let layers: [NativeMambaResidualBlock]
  @ModuleInfo(key: "norm_f") var normF: RMSNorm

  init(_ args: NativeMambaConfiguration) {
    self._embeddings.wrappedValue = Embedding(
      embeddingCount: args.vocabularySize, dimensions: args.hiddenSize)
    self.layers = (0..<args.numHiddenLayers).map { _ in NativeMambaResidualBlock(args) }
    self._normF.wrappedValue = RMSNorm(dimensions: args.hiddenSize, eps: args.layerNormEpsilon)
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    var x = embeddings(inputs)
    for (idx, layer) in layers.enumerated() {
      x = layer(x, cache: cache?[idx])
    }
    return normF(x)
  }
}

final class NativeMambaModel: Module, LLMModel, KVCacheDimensionProvider, LoRAModel {
  let vocabularySize: Int
  let kvHeads: [Int]
  let args: NativeMambaConfiguration
  @ModuleInfo(key: "backbone") var backbone: NativeMambaBackbone
  @ModuleInfo(key: "lm_head") var lmHead: Linear?

  var loraLayers: [Module] { backbone.layers }

  init(_ args: NativeMambaConfiguration) {
    self.args = args
    self.vocabularySize = args.vocabularySize
    self.kvHeads = Array(repeating: 0, count: args.numHiddenLayers)
    self._backbone.wrappedValue = NativeMambaBackbone(args)
    if !args.tieWordEmbeddings {
      self._lmHead.wrappedValue = Linear(args.hiddenSize, args.vocabularySize, bias: false)
    }
  }

  func callAsFunction(_ inputs: MLXArray, cache: [KVCache]?) -> MLXArray {
    let x = backbone(inputs, cache: cache)
    if let lmHead {
      return lmHead(x)
    }
    return backbone.embeddings.asLinear(x)
  }

  func sanitize(weights: [String: MLXArray]) -> [String: MLXArray] {
    var result: [String: MLXArray] = [:]
    result.reserveCapacity(weights.count)
    for (key, value) in weights {
      if args.tieWordEmbeddings && key == "lm_head.weight" { continue }
      if key.contains("conv1d.weight"), value.ndim == 3, value.dim(2) != 1 {
        result[key] = value.swappedAxes(1, 2)
      } else {
        result[key] = value
      }
    }
    return result
  }

  func newCache(parameters: GenerateParameters?) -> [KVCache] {
    (0..<args.numHiddenLayers).map { _ in MambaCache() }
  }
}

enum NativeMambaArchitectureRegistration {
  static func register() async {
    for modelType in ["mamba", "falcon_mamba"] {
      if await !LLMTypeRegistry.shared.contains(modelType) {
        await LLMTypeRegistry.shared.registerModelType(modelType) { data in
          let config = try JSONDecoder.json5().decode(NativeMambaConfiguration.self, from: data)
          return NativeMambaModel(config)
        }
      }
    }
  }
}
