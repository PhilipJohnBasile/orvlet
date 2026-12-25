// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXNN

/// How a loaded Prism Hadamard Qwen3.5 pack runs a one-token decode step
/// (specs/orvlet-engine-prism-hadamard-qwen35.md, "Decode step").
struct NativePrismHadamardDecodeOptions: Sendable, Equatable, CustomStringConvertible {
  /// `stock`: the pinned mlx-swift-lm compiled decode with the packed layers installed (the rollback).
  /// `engine`: the engine's own step (`NativePrismHadamardDecoder`).
  enum Mode: String, Sendable { case stock, engine }

  /// Pieces a profiling run replaces with shape-correct stand-ins, to time what remains. Never set
  /// outside profiling: a step with any of them skipped computes the wrong thing.
  enum Component: String, Sendable, CaseIterable, Comparable {
    case lmHead, gdnCore, attentionCore, mlp, rotations, projections
    static func < (a: Self, b: Self) -> Bool { a.rawValue < b.rawValue }
  }

  /// Chains of the pinned decode that run as one engine kernel (`NativePrismHadamardKernels`).
  enum Fusion: String, Sendable, CaseIterable, Comparable {
    /// Residual add + RMSNorm + rotation (both norms of every layer and the final norm).
    case normRotate
    /// SiLU(gate) · up + rotation (the down projection's input).
    case swiglu
    /// Attention output · sigmoid(gate) · signs + rotation (o_proj's input).
    case gate
    /// GDN gated RMSNorm · SiLU(z) · signs + rotation (out_proj's input).
    case gatedNorm
    /// GDN convolution, SiLU, q/k norms, gates and the delta-rule update.
    case gdnStep
    static func < (a: Self, b: Self) -> Bool { a.rawValue < b.rawValue }
  }

  var mode: Mode = .engine
  /// Trace each piece between two key/value writes with MLX `compile`.
  var compiled = true
  /// float32 copies of the packed scales and biases, made once at load: float32 activations
  /// otherwise widen them on every call. Bit-identical.
  var precast = true
  /// One quantized matmul per shared input (q|k|v, qkv|z, gate|up). Bit-identical.
  var concatenate = false
  var fusions: Set<Fusion> = []
  var skip: Set<Component> = []

  var description: String {
    guard mode == .engine else { return "stock" }
    var parts = ["engine"]
    if !compiled { parts.append("uncompiled") }
    if precast { parts.append("precast") }
    if concatenate { parts.append("concat") }
    if !fusions.isEmpty { parts.append("fused:" + fusions.sorted().map(\.rawValue).joined(separator: ",")) }
    if !skip.isEmpty { parts.append("skip:" + skip.sorted().map(\.rawValue).joined(separator: ",")) }
    return parts.joined(separator: "+")
  }

  /// `ORVLET_ENGINE_PRISM_DECODE=stock` keeps the pinned decode (rollback); unset or `engine` uses the
  /// engine's step. Only the mode is read from the environment.
  static func fromEnvironment(_ environment: [String: String] = ProcessInfo.processInfo.environment) -> Self {
    var options = Self()
    if environment["ORVLET_ENGINE_PRISM_DECODE"]?.lowercased() == "stock" { options.mode = .stock }
    return options
  }
}

/// The engine's one-token decode step for a Prism Hadamard Qwen3.5 pack. It computes what the pinned
/// compiled decode computes, from the same loaded arrays, with these exact (bit-identical) rewrites:
///
/// - Each packed input is rotated once and shared by the projections that read it (q/k/v, qkv/z,
///   gate/up); the stock layers rotate it once per projection.
/// - The sign vector of a rotation that follows an RMSNorm is folded into that norm's gamma (and into
///   the columns of the float GDN gates that read the same normed row); the down projection's signs
///   are folded into the up projection's rows (negated scales and biases). `(a·b)·(c·s) = ((a·b)·c)·s`
///   holds bitwise for `s = ±1`.
/// - With `precast`, the float16 scales and biases are widened to float32 once instead of per call.
///
/// It owns no cache, request or persisted state: the caller's caches are read and updated exactly as
/// the stock decode updates them.
final class NativePrismHadamardDecoder: CompiledTraceInvalidating, @unchecked Sendable {
  let geometry: NativePrismHadamardQwen35Geometry
  private let lock = NSLock()
  private var options: NativePrismHadamardDecodeOptions
  private var plan: Plan?
  private var planFailure: String?
  /// One-token steps the engine step ran, in this process (tests; never reported anywhere).
  private var engineSteps = 0

  init(geometry: NativePrismHadamardQwen35Geometry, options: NativePrismHadamardDecodeOptions) {
    self.geometry = geometry
    self.options = options
  }

  var currentOptions: NativePrismHadamardDecodeOptions { lock.withLock { options } }
  /// Why the engine step is not in use after preparation, or nil.
  var refusal: String? { lock.withLock { planFailure } }
  var isPrepared: Bool { lock.withLock { plan != nil } }
  var engineStepCount: Int { lock.withLock { engineSteps } }

  /// Builds the derived arrays for the current options (load time, while the loader holds the model).
  func prepare(model: NativePrismHadamardQwen35Model) throws {
    let options = currentOptions
    guard options.mode == .engine else {
      lock.withLock { plan = nil; planFailure = "The engine decode step is turned off (ORVLET_ENGINE_PRISM_DECODE=stock)." }
      return
    }
    do {
      let built = try Plan(model: model, geometry: geometry, options: options)
      lock.withLock { plan = built; planFailure = nil }
    } catch {
      lock.withLock { plan = nil; planFailure = String(describing: error) }
      throw error
    }
  }

  /// Switches the step's options and rebuilds its arrays (tests and profiling).
  func use(_ newOptions: NativePrismHadamardDecodeOptions, model: NativePrismHadamardQwen35Model) throws {
    lock.withLock { options = newOptions; plan = nil }
    try prepare(model: model)
  }

  /// Module replacement (adapters, capture hooks) invalidates every compiled trace of the model;
  /// the engine step then stays off until the model is prepared again.
  func invalidate() {
    lock.withLock {
      if plan != nil { planFailure = "The model's modules changed after the decode step was prepared." }
      plan = nil
    }
  }

  /// Logits for one token, or nil when the stock path must run it. A model in training mode always
  /// takes the stock path (its Gated DeltaNet then runs the differentiable operations, not the kernel).
  func decode(model: NativePrismHadamardQwen35Model, tokens: MLXArray, cache: [KVCache]?) -> MLXArray? {
    guard !model.training, tokens.ndim == 2, tokens.dim(0) == 1, tokens.dim(1) == 1, let cache,
      let plan = lock.withLock({ options.mode == .engine ? plan : nil }),
      plan.accepts(tokens: tokens, cache: cache) else { return nil }
    lock.withLock { engineSteps += 1 }
    return plan.step(tokens: tokens, cache: cache)
  }

  /// Profiling and tests: a separately prepared step with other options on the same model.
  static func plan(model: NativePrismHadamardQwen35Model, options: NativePrismHadamardDecodeOptions) throws -> Plan {
    try Plan(model: model, geometry: model.geometry, options: options)
  }

  // MARK: - Prepared step

  /// One packed matmul with the constants it runs with.
  struct Projection {
    let weight: MLXArray
    let scales: MLXArray
    let biases: MLXArray
    let rows: Int

    func callAsFunction(_ x: MLXArray) -> MLXArray {
      quantizedMM(x, weight, scales: scales, biases: biases, transpose: true,
        groupSize: NativePrismHadamardLinear.packedGroupSize, bits: NativePrismHadamardLinear.packedBits, mode: .affine)
    }

    var arrays: [MLXArray] { [weight, scales, biases] }
  }

  /// Projections that read one rotated input: one concatenated matmul, or one matmul each.
  struct ProjectionGroup {
    let parts: [Projection]
    let widths: [Int]

    /// Each projection's output, and the concatenated output they are views of (if concatenated).
    func callAsFunction(_ x: MLXArray) -> (parts: [MLXArray], joined: MLXArray?) {
      if parts.count == widths.count { return (parts.map { $0(x) }, nil) }
      let joined = parts[0](x)
      var offsets: [Int] = []
      var total = 0
      for width in widths.dropLast() { total += width; offsets.append(total) }
      return (split(joined, indices: offsets, axis: -1), joined)
    }

    var arrays: [MLXArray] { parts.flatMap(\.arrays) }
  }

  struct GatedDeltaNet {
    let projection: ProjectionGroup        // qkv, z
    let aWeight: MLXArray                  // [Hv, hidden], columns × input signs
    let bWeight: MLXArray
    let convWeight: MLXArray               // [conv, kernel, 1]
    let aLog: MLXArray
    let dtBias: MLXArray
    let normWeight: MLXArray               // [Dv]
    let outProjection: Projection
    let outSigns: MLXArray                 // [Hv·Dv]

    var arrays: [MLXArray] {
      projection.arrays + [aWeight, bWeight, convWeight, aLog, dtBias, normWeight, outSigns] + outProjection.arrays
    }
  }

  struct Attention {
    let projection: ProjectionGroup        // q|gate, k, v
    let queryNorm: MLXArray
    let keyNorm: MLXArray
    let rope: any RoPELayer
    let outProjection: Projection
    let outSigns: MLXArray

    var arrays: [MLXArray] { projection.arrays + [queryNorm, keyNorm, outSigns] + outProjection.arrays }
  }

  enum Mixer {
    case gatedDeltaNet(GatedDeltaNet)
    case attention(Attention)
  }

  struct Layer {
    let inputNorm: MLXArray                // gamma × signs of the mixer's input rotation
    let postNorm: MLXArray                 // gamma × signs of the MLP's input rotation
    let mixer: Mixer
    let gateUp: ProjectionGroup            // up rows × down's signs
    let down: Projection

    var arrays: [MLXArray] {
      let mixerArrays: [MLXArray]
      switch mixer {
      case .gatedDeltaNet(let gdn): mixerArrays = gdn.arrays
      case .attention(let attention): mixerArrays = attention.arrays
      }
      return [inputNorm, postNorm] + mixerArrays + gateUp.arrays + down.arrays
    }
  }

  /// The decode schedule: one piece per run of Gated DeltaNet layers between two key/value writes,
  /// as the pinned `CompiledDecodeSegment.schedule` splits it.
  struct Segment {
    var attentionPost: Int?
    var linear: [Int] = []
    var attentionPre: Int?

    static func schedule(fullAttention: [Bool]) -> [Segment] {
      var segments: [Segment] = []
      var current = Segment()
      for (index, full) in fullAttention.enumerated() {
        if full {
          current.attentionPre = index
          segments.append(current)
          current = Segment(attentionPost: index)
        } else {
          current.linear.append(index)
        }
      }
      segments.append(current)
      return segments
    }
  }

  /// The fused kernels for this pack's geometry (built once per plan; compiled on first use).
  struct Kernels {
    let normPlain: NativePrismHadamardKernels.NormRotate
    let normAdd: NativePrismHadamardKernels.NormRotate
    let normOut: NativePrismHadamardKernels.NormRotate
    let normAddOut: NativePrismHadamardKernels.NormRotate
    let swigluRotate: NativePrismHadamardKernels.SwiGLURotate
    let gateRotate: NativePrismHadamardKernels.GateRotate
    let gatedNormRotate: NativePrismHadamardKernels.GatedNormRotate
    let gdn: NativePrismHadamardKernels.GatedDeltaStep

    init(geometry g: NativePrismHadamardQwen35Geometry, queryScale: Float, keyScale: Float) {
      normPlain = .init(width: g.hidden, add: false, normOut: false, eps: g.rmsNormEps)
      normAdd = .init(width: g.hidden, add: true, normOut: false, eps: g.rmsNormEps)
      normOut = .init(width: g.hidden, add: false, normOut: true, eps: g.rmsNormEps)
      normAddOut = .init(width: g.hidden, add: true, normOut: true, eps: g.rmsNormEps)
      swigluRotate = .init(width: g.intermediate)
      gateRotate = .init(heads: g.heads, headDim: g.headDim)
      gatedNormRotate = .init(heads: g.valueHeads, headDim: g.valueDim, eps: g.rmsNormEps)
      gdn = .init(keyHeads: g.keyHeads, valueHeads: g.valueHeads, keyDim: g.keyDim, valueDim: g.valueDim,
        kernelSize: g.convKernel, queryScale: queryScale, keyScale: keyScale)
    }

    /// Whether the geometry is one the kernels are written for (1024-blocks, 128-wide GDN heads).
    static func support(_ g: NativePrismHadamardQwen35Geometry) -> Bool {
      g.block == NativePrismHadamardKernels.block && g.hidden % 1024 == 0 && g.intermediate % 1024 == 0
        && g.attentionWidth % 1024 == 0 && g.valueWidth % 1024 == 0 && g.keyDim == 128 && g.valueDim == 128
        && g.convKernel >= 2
    }

    func norm(add: Bool, normOut wantNormed: Bool) -> NativePrismHadamardKernels.NormRotate {
      switch (add, wantNormed) {
      case (false, false): return normPlain
      case (true, false): return normAdd
      case (false, true): return normOut
      case (true, true): return normAddOut
      }
    }

    func swiglu(gate: MLXArray, gateOffset: Int, up: MLXArray, upOffset: Int) -> MLXArray {
      swigluRotate(gate: gate, gateOffset: gateOffset, up: up, upOffset: upOffset)
    }

    func gate(_ output: MLXArray, q: MLXArray, signs: MLXArray) -> MLXArray {
      gateRotate(output, q: q, signs: signs)
    }

    func gatedNorm(_ y: MLXArray, z: MLXArray, zOffset: Int, weight: MLXArray, signs: MLXArray) -> MLXArray {
      gatedNormRotate(y, z: z, zOffset: zOffset, weight: weight, signs: signs)
    }

    func gdnStep(qkv: MLXArray, convState: MLXArray, convWeight: MLXArray, a: MLXArray, b: MLXArray,
      aLog: MLXArray, dtBias: MLXArray, state: MLXArray) -> (MLXArray, MLXArray, MLXArray) {
      gdn(qkv: qkv, convState: convState, convWeight: convWeight, a: a, b: b, aLog: aLog, dtBias: dtBias, state: state)
    }
  }

  final class Plan: @unchecked Sendable {
    let options: NativePrismHadamardDecodeOptions
    let geometry: NativePrismHadamardQwen35Geometry
    let embedding: NativePrismHadamardEmbedding
    let layers: [Layer]
    let finalNorm: MLXArray
    let lmHead: Projection
    let segments: [Segment]
    private let lock = NSLock()
    // MLX v0.32.4's stateful compile returns a plain closure (0.32.3 returned @Sendable), so the
    // traced storage follows it, exactly as upstream mlx-swift-lm did in 3d066d3: CompiledFunction
    // is internally synchronized (@unchecked Sendable), and this dictionary stays behind `lock`.
    private var traced: [(([MLXArray]) -> [MLXArray])?]
    /// The modules whose weights the step read, by identity: a replaced module (an adapter, a
    /// capture hook) means these arrays are no longer the model's, and the step declines.
    private let sources: [(path: String, module: ObjectIdentifier)]

    /// Nil when the geometry is not one the fused kernels are written for; fusions are then off.
    let kernels: Kernels?

    // Constants of the stock arithmetic.
    let rotationScale: Float
    let queryScale: Float
    let keyScale: Float
    let attentionScale: Float

    var arrays: [MLXArray] { layers.flatMap(\.arrays) + [finalNorm] + lmHead.arrays }

    init(model: NativePrismHadamardQwen35Model, geometry: NativePrismHadamardQwen35Geometry,
      options: NativePrismHadamardDecodeOptions) throws {
      self.options = options
      self.geometry = geometry
      let modules = Dictionary(model.namedModules(), uniquingKeysWith: { first, _ in first })
      var used: [(String, ObjectIdentifier)] = []
      func module<T>(_ path: String, as type: T.Type) throws -> T {
        guard let found = modules["language_model." + path], let typed = found as? T else {
          throw Self.refused("the module \(path) is not the expected \(T.self)")
        }
        used.append((path, ObjectIdentifier(found)))
        return typed
      }
      /// Every norm of the text network uses the configuration's epsilon, which the step reuses.
      func norm(_ path: String) throws -> RMSNorm {
        let layer = try module(path, as: RMSNorm.self)
        guard type(of: layer) == RMSNorm.self, layer.eps == geometry.rmsNormEps else {
          throw Self.refused("\(path) is not a plain RMSNorm with the configured epsilon")
        }
        return layer
      }
      func linear(_ path: String) throws -> NativePrismHadamardLinear {
        let layer = try module(path, as: NativePrismHadamardLinear.self)
        guard layer.block == geometry.block, layer.groupSize == NativePrismHadamardLinear.packedGroupSize,
          layer.bits == NativePrismHadamardLinear.packedBits, layer.mode == .affine else {
          throw Self.refused("\(path) is not a 2-bit group-128 packed projection")
        }
        return layer
      }
      func project(_ layer: NativePrismHadamardLinear, rowSigns: MLXArray? = nil) -> Projection {
        var scales = layer.scales, biases = layer.biases!
        if let rowSigns {
          // Negating a row's scale and bias negates that row's output exactly.
          let flip = rowSigns.reshaped(-1, 1).asType(scales.dtype)
          scales = scales * flip
          biases = biases * flip
        }
        if options.precast {
          scales = scales.asType(.float32)
          biases = biases.asType(.float32)
        }
        return Projection(weight: layer.weight, scales: scales, biases: biases, rows: layer.weight.dim(0))
      }
      func group(_ projections: [Projection]) -> ProjectionGroup {
        let widths = projections.map(\.rows)
        guard options.concatenate, projections.count > 1 else { return ProjectionGroup(parts: projections, widths: widths) }
        let joined = Projection(
          weight: concatenated(projections.map(\.weight), axis: 0),
          scales: concatenated(projections.map(\.scales), axis: 0),
          biases: concatenated(projections.map(\.biases), axis: 0),
          rows: widths.reduce(0, +))
        return ProjectionGroup(parts: [joined], widths: widths)
      }
      /// The one sign vector the given projections share (they read one input).
      func sharedSigns(_ layers: [NativePrismHadamardLinear], _ label: String) throws -> MLXArray {
        let first = layers[0].signs
        for other in layers.dropFirst() where !arrayEqual(first, other.signs).item(Bool.self) {
          throw Self.refused("\(label) projections disagree on their input signs")
        }
        return first.asType(.float32)
      }

      embedding = try module("model.embed_tokens", as: NativePrismHadamardEmbedding.self)
      let parameters = Dictionary(model.languageModel.model.parameters().flattened(), uniquingKeysWith: { first, _ in first })
      var built: [Layer] = []
      for index in 0..<geometry.layers {
        let prefix = "model.layers.\(index)."
        let inputNorm = try norm(prefix + "input_layernorm")
        let postNorm = try norm(prefix + "post_attention_layernorm")
        let gate = try linear(prefix + "mlp.gate_proj"), up = try linear(prefix + "mlp.up_proj")
        let down = try linear(prefix + "mlp.down_proj")
        let mlpSigns = try sharedSigns([gate, up], "MLP")
        let downSigns = down.signs.asType(.float32)
        let gateUp = group([project(gate), project(up, rowSigns: downSigns)])
        let downProjection = project(down)
        let mixer: Mixer
        let mixerSigns: MLXArray
        if geometry.fullAttention[index] {
          let q = try linear(prefix + "self_attn.q_proj"), k = try linear(prefix + "self_attn.k_proj")
          let v = try linear(prefix + "self_attn.v_proj"), o = try linear(prefix + "self_attn.o_proj")
          mixerSigns = try sharedSigns([q, k, v], "attention")
          let qNorm = try norm(prefix + "self_attn.q_norm")
          let kNorm = try norm(prefix + "self_attn.k_norm")
          guard let rope = modules["language_model." + prefix + "self_attn.rope"] as? any RoPELayer else {
            throw Self.refused("layer \(index) has no rotary position layer")
          }
          mixer = .attention(Attention(
            projection: group([project(q), project(k), project(v)]),
            queryNorm: qNorm.weight, keyNorm: kNorm.weight, rope: rope,
            outProjection: project(o), outSigns: o.signs.asType(.float32)))
        } else {
          let qkv = try linear(prefix + "linear_attn.in_proj_qkv"), z = try linear(prefix + "linear_attn.in_proj_z")
          let out = try linear(prefix + "linear_attn.out_proj")
          mixerSigns = try sharedSigns([qkv, z], "Gated DeltaNet")
          let a = try module(prefix + "linear_attn.in_proj_a", as: Linear.self)
          let b = try module(prefix + "linear_attn.in_proj_b", as: Linear.self)
          guard type(of: a) == Linear.self, type(of: b) == Linear.self, a.bias == nil, b.bias == nil else {
            throw Self.refused("layer \(index) gates are not plain float projections")
          }
          let conv = try module(prefix + "linear_attn.conv1d", as: Conv1d.self)
          let norm = try module(prefix + "linear_attn.norm", as: Module.self)
          let layerPrefix = "layers.\(index).linear_attn."
          guard let aLog = parameters[layerPrefix + "A_log"], let dtBias = parameters[layerPrefix + "dt_bias"],
            let normWeight = norm.parameters().flattened().first(where: { $0.0 == "weight" })?.1 else {
            throw Self.refused("layer \(index) is missing its Gated DeltaNet parameters")
          }
          // The gates read the unrotated normed row; with the signs folded into the norm they read
          // `row ⊙ s`, so their columns take the same signs.
          let columns = mixerSigns.reshaped(1, -1)
          mixer = .gatedDeltaNet(GatedDeltaNet(
            projection: group([project(qkv), project(z)]),
            aWeight: a.weight * columns.asType(a.weight.dtype), bWeight: b.weight * columns.asType(b.weight.dtype),
            convWeight: conv.weight, aLog: aLog, dtBias: dtBias, normWeight: normWeight,
            outProjection: project(out), outSigns: out.signs.asType(.float32)))
        }
        built.append(Layer(
          inputNorm: inputNorm.weight * mixerSigns.asType(inputNorm.weight.dtype),
          postNorm: postNorm.weight * mlpSigns.asType(postNorm.weight.dtype),
          mixer: mixer, gateUp: gateUp, down: downProjection))
      }
      layers = built
      let final = try norm("model.norm")
      let head = try linear("lm_head")
      finalNorm = final.weight * head.signs.asType(final.weight.dtype)
      lmHead = project(head)
      segments = Segment.schedule(fullAttention: geometry.fullAttention)
      traced = Array(repeating: nil, count: segments.count)
      sources = used
      rotationScale = NativePrismHadamardTransform.scale(block: geometry.block)
      let inverse = pow(Float(geometry.keyDim), -0.5)
      queryScale = pow(inverse, 2)
      keyScale = inverse
      attentionScale = pow(Float(geometry.headDim), -0.5)
      kernels = Kernels.support(geometry) ? Kernels(geometry: geometry, queryScale: queryScale, keyScale: keyScale) : nil
      // Materialize every derived array now, so the first token pays nothing extra.
      // Batch per layer so a 64-layer concatenated plan never queues one multi-second Metal buffer.
      for layer in layers { eval(layer.arrays) }
      eval([finalNorm] + lmHead.arrays)
    }

    private init(copying other: Plan, options: NativePrismHadamardDecodeOptions) {
      self.options = options
      geometry = other.geometry
      embedding = other.embedding
      layers = other.layers
      finalNorm = other.finalNorm
      lmHead = other.lmHead
      segments = other.segments
      traced = Array(repeating: nil, count: other.segments.count)
      sources = other.sources
      rotationScale = other.rotationScale
      queryScale = other.queryScale
      keyScale = other.keyScale
      attentionScale = other.attentionScale
      kernels = other.kernels
    }

    /// The same prepared arrays run with other step options (profiling: tracing and stand-ins).
    func with(_ options: NativePrismHadamardDecodeOptions) -> Plan {
      precondition(options.precast == self.options.precast && options.concatenate == self.options.concatenate,
        "a plan's arrays are prepared for one precast and concatenation setting")
      return Plan(copying: self, options: options)
    }

    /// Whether every module the step read its arrays from is still in the model (tests).
    func isCurrent(model: NativePrismHadamardQwen35Model) -> Bool {
      let modules = Dictionary(model.namedModules(), uniquingKeysWith: { first, _ in first })
      return sources.allSatisfy { path, identity in
        modules["language_model." + path].map { ObjectIdentifier($0) == identity } ?? false
      }
    }

    static func refused(_ reason: String) -> CoreFailure {
      CoreFailure(code: "provider_failure", message: "The engine decode step for this Prism Hadamard pack was not prepared: \(reason).")
    }

    /// The plain single-sequence case the schedule assumes, exactly as the pinned decode checks it,
    /// with the cache classes this step drives itself.
    func accepts(tokens: MLXArray, cache: [KVCache]) -> Bool {
      guard cache.count == layers.count else { return false }
      for (index, full) in geometry.fullAttention.enumerated() {
        if full {
          guard type(of: cache[index]) == KVCacheSimple.self else { return false }
          guard case .none = createAttentionMask(h: tokens, cache: cache[index]) else { return false }
        } else {
          guard type(of: cache[index]) == MambaCache.self, let mamba = cache[index] as? MambaCache,
            mamba[0] != nil, mamba[1] != nil, mamba.makeMask(N: 1) == nil else { return false }
        }
      }
      return true
    }

    // MARK: Arithmetic, operation for operation as the pinned decode

    func rotate(_ x: MLXArray, signs: MLXArray?) -> MLXArray {
      if options.skip.contains(.rotations) { return signs.map { x * $0 } ?? x }
      let shape = x.shape
      let signed = signs.map { x * $0 } ?? x
      return hadamardTransform(signed.reshaped(-1, geometry.block), scale: rotationScale).reshaped(shape)
    }

    func project(_ group: ProjectionGroup, _ x: MLXArray) -> (parts: [MLXArray], joined: MLXArray?) {
      guard options.skip.contains(.projections) else { return group(x) }
      let column = x[.ellipsis, 0..<1]
      return (group.widths.map { column * MLXArray.ones([$0], dtype: x.dtype) }, nil)
    }

    func project(_ projection: Projection, _ x: MLXArray) -> MLXArray {
      guard options.skip.contains(.projections) else { return projection(x) }
      return x[.ellipsis, 0..<1] * MLXArray.ones([projection.rows], dtype: x.dtype)
    }

    func fused(_ fusion: NativePrismHadamardDecodeOptions.Fusion) -> Bool {
      kernels != nil && options.fusions.contains(fusion) && !options.skip.contains(.rotations)
    }

    /// The residual stream `h`, plus the pending output of the previous block (added first, as the
    /// pinned decode's `h + r`), normed with a sign-folded gamma and rotated. Returns the rotated row,
    /// the new residual and, when asked, the unrotated normed row.
    func normRotate(_ h: MLXArray, pending: MLXArray?, gamma: MLXArray, normed wantNormed: Bool)
      -> (rotated: MLXArray, residual: MLXArray, normed: MLXArray?) {
      if fused(.normRotate), h.size == geometry.hidden {
        let kernel = kernels!.norm(add: pending != nil, normOut: wantNormed)
        let (rotated, sum, normed) = kernel(h, residual: pending, gamma: gamma)
        return (rotated, sum ?? h, normed)
      }
      let residual = pending.map { h + $0 } ?? h
      let normed = MLXFast.rmsNorm(residual, weight: gamma, eps: geometry.rmsNormEps)
      return (rotate(normed, signs: nil), residual, normed)
    }

    /// The MLP of a layer over the residual `h` and the mixer output `r`: returns the new residual
    /// and the MLP output still to be added (the next norm adds it).
    func mlp(_ layer: Layer, _ h: MLXArray, _ r: MLXArray) -> (residual: MLXArray, pending: MLXArray?) {
      if options.skip.contains(.mlp) { return (h + r, nil) }
      let (rotated, residual, _) = normRotate(h, pending: r, gamma: layer.postNorm, normed: false)
      let (parts, joined) = project(layer.gateUp, rotated)
      let input: MLXArray
      if fused(.swiglu) {
        input = kernels!.swiglu(gate: joined ?? parts[0], gateOffset: 0,
          up: joined ?? parts[1], upOffset: joined == nil ? 0 : geometry.intermediate)
      } else {
        input = rotate(silu(parts[0]) * parts[1], signs: nil)
      }
      return (residual, project(layer.down, input))
    }

    /// One Gated DeltaNet layer over the residual `h` and the previous block's pending output.
    /// Returns the new residual, this layer's pending MLP output, and the new conv and recurrent states.
    func gatedDeltaNetLayer(_ gdn: GatedDeltaNet, _ layer: Layer, _ h: MLXArray, pending: MLXArray?,
      conv: MLXArray, recurrent: MLXArray) -> (MLXArray, MLXArray?, MLXArray, MLXArray) {
      let g = geometry
      let (rotated, residual, normedRow) = normRotate(h, pending: pending, gamma: layer.inputNorm, normed: true)
      let normed = normedRow!
      let (parts, joined) = project(gdn.projection, rotated)
      let qkv = parts[0]
      let out: MLXArray, newConv: MLXArray, newRecurrent: MLXArray
      if options.skip.contains(.gdnCore) {
        let y = qkv[.ellipsis, (2 * g.keyWidth)...]
        out = rotate(y, signs: gdn.outSigns)
        newConv = conv
        newRecurrent = recurrent
      } else {
        let b = matmul(normed, gdn.bWeight.T)
        let a = matmul(normed, gdn.aWeight.T)
        let y: MLXArray
        if fused(.gdnStep), g.valueDim == 128,
          [(16, 16), (16, 32), (16, 48), (16, 64), (24, 24), (32, 32)].contains(where: { $0 == (g.keyHeads, g.valueHeads) }),
          OrvletGatedDeltaKernel.useOrvletKernel != true, getenv("ORVLET_GDN_ORVLET_KERNEL").map({ String(cString: $0) }) != "1" {
          let stepped = kernels!.gdnStep(qkv: joined ?? qkv, convState: conv,
            convWeight: gdn.convWeight, a: a, b: b, aLog: gdn.aLog, dtBias: gdn.dtBias, state: recurrent)
          y = stepped.0
          newRecurrent = stepped.1
          newConv = stepped.2
        } else {
          let convInput = concatenated([conv, qkv], axis: 1)
          let convolved = silu(conv1d(convInput, gdn.convWeight, stride: 1, padding: 0, dilation: 1, groups: g.convWidth))
          newConv = contiguous(convInput[0..., (-(g.convKernel - 1))..., 0...])
          let pieces = split(convolved, indices: [g.keyWidth, 2 * g.keyWidth], axis: -1)
          let q = pieces[0].reshaped(1, 1, g.keyHeads, g.keyDim)
          let k = pieces[1].reshaped(1, 1, g.keyHeads, g.keyDim)
          let v = pieces[2].reshaped(1, 1, g.valueHeads, g.valueDim)
          let qNormed = MLXArray(queryScale).asType(q.dtype) * MLXFast.rmsNorm(q, weight: MLXArray.mlxNone, eps: 1e-6)
          let kNormed = MLXArray(keyScale).asType(k.dtype) * MLXFast.rmsNorm(k, weight: MLXArray.mlxNone, eps: 1e-6)
          let updated = gatedDeltaUpdate(q: qNormed, k: kNormed, v: v, a: a, b: b, aLog: gdn.aLog,
            dtBias: gdn.dtBias, state: recurrent, mask: nil, useKernel: true)
          y = updated.0
          newRecurrent = updated.1
        }
        if fused(.gatedNorm) {
          out = kernels!.gatedNorm(y, z: joined ?? parts[1], zOffset: joined == nil ? 0 : g.convWidth,
            weight: gdn.normWeight, signs: gdn.outSigns)
        } else {
          // Qwen3NextRMSNormGated with its gate: float32 SwiGLU of the gate over the normed output.
          let z = parts[1].reshaped(1, 1, g.valueHeads, g.valueDim)
          let gatedNorm = MLXFast.rmsNorm(y, weight: gdn.normWeight, eps: g.rmsNormEps)
          let gated = (silu(z.asType(.float32)) * gatedNorm.asType(.float32)).asType(y.dtype)
          out = rotate(gated.reshaped(1, 1, -1), signs: gdn.outSigns)
        }
      }
      let r = project(gdn.outProjection, out)
      let (next, mlpOut) = mlp(layer, residual, r)
      return (next, mlpOut, newConv, newRecurrent)
    }

    /// Attention head of a full-attention layer: the layer input (residual), queries, keys and values
    /// before RoPE (normed, `[B, heads, L, D]`), and the output gate (or, fused, the whole q_proj row).
    func attentionPre(_ attention: Attention, _ layer: Layer, _ h: MLXArray, pending: MLXArray?) -> [MLXArray] {
      let g = geometry
      let (rotated, residual, _) = normRotate(h, pending: pending, gamma: layer.inputNorm, normed: false)
      let (parts, joined) = project(attention.projection, rotated)
      let halves = parts[0].reshaped(1, 1, g.heads, -1).split(parts: 2, axis: -1)
      let queries = MLXFast.rmsNorm(halves[0], weight: attention.queryNorm, eps: g.rmsNormEps).transposed(0, 2, 1, 3)
      let gate = fused(.gate) ? (joined ?? parts[0]) : halves[1].reshaped(1, 1, -1)
      let keys = MLXFast.rmsNorm(parts[1].reshaped(1, 1, g.kvHeads, -1), weight: attention.keyNorm, eps: g.rmsNormEps)
        .transposed(0, 2, 1, 3)
      let values = parts[2].reshaped(1, 1, g.kvHeads, -1).transposed(0, 2, 1, 3)
      return [residual, queries, gate, keys, values]
    }

    /// Attention tail: head merge, output gate, output projection; then the MLP. Returns the new
    /// residual and the pending MLP output.
    func attentionPost(_ attention: Attention, _ layer: Layer, _ h: MLXArray, output: MLXArray, gate: MLXArray)
      -> (MLXArray, MLXArray?) {
      let input: MLXArray
      if fused(.gate) {
        input = kernels!.gate(output, q: gate, signs: attention.outSigns)
      } else {
        let merged = output.transposed(0, 2, 1, 3).reshaped(output.dim(0), output.dim(2), -1)
        input = rotate(merged * sigmoid(gate), signs: attention.outSigns)
      }
      return mlp(layer, h, project(attention.outProjection, input))
    }

    /// The key/value write and attention, between two segments (never traced: the cache grows).
    func attentionStep(_ attention: Attention, queries: MLXArray, keys: MLXArray, values: MLXArray, cache: KVCache) -> MLXArray {
      if options.skip.contains(.attentionCore) { return queries }
      let offset = cache.ropeOffset
      return attentionWithCacheUpdate(
        queries: applyRotaryPosition(attention.rope, to: queries, offset: offset),
        keys: applyRotaryPosition(attention.rope, to: keys, offset: offset),
        values: values, cache: cache, scale: attentionScale, mask: .none)
    }

    func gdn(_ index: Int) -> GatedDeltaNet {
      guard case .gatedDeltaNet(let gdn) = layers[index].mixer else { preconditionFailure("layer \(index) is not linear") }
      return gdn
    }

    func attention(_ index: Int) -> Attention {
      guard case .attention(let attention) = layers[index].mixer else { preconditionFailure("layer \(index) is not attention") }
      return attention
    }

    /// One segment over flat arguments: `[x]` (token ids for the first), `[attention, gate]` when it
    /// opens with an attention tail, `[conv, recurrent]` per linear layer. Returns `[x]` (the next
    /// layer's input, or the rotated final norm for the head), the new states, and
    /// `[queries, gate, keys, values]` when it closes with an attention head.
    func segmentBody(_ index: Int, _ arguments: [MLXArray]) -> [MLXArray] {
      let segment = segments[index]
      var h = index == 0 ? embedding(arguments[0]) : arguments[0]
      var pending: MLXArray?
      var next = 1
      if let post = segment.attentionPost {
        (h, pending) = attentionPost(attention(post), layers[post], h, output: arguments[1], gate: arguments[2])
        next = 3
      }
      var states: [MLXArray] = []
      for layerIndex in segment.linear {
        let (residual, out, conv, recurrent) = gatedDeltaNetLayer(gdn(layerIndex), layers[layerIndex], h,
          pending: pending, conv: arguments[next], recurrent: arguments[next + 1])
        h = residual
        pending = out
        states += [conv, recurrent]
        next += 2
      }
      if let pre = segment.attentionPre {
        let head = attentionPre(attention(pre), layers[pre], h, pending: pending)
        return [head[0]] + states + Array(head[1...])
      }
      let (rotated, _, _) = normRotate(h, pending: pending, gamma: finalNorm, normed: false)
      return [rotated] + states
    }

    func run(_ index: Int, _ arguments: [MLXArray]) -> [MLXArray] {
      guard options.compiled else { return segmentBody(index, arguments) }
      let function = lock.withLock { () -> ([MLXArray]) -> [MLXArray] in
        if let existing = traced[index] { return existing }
        let compiled = MLX.compile(inputs: [], outputs: [], shapeless: false) { [unowned self] arguments in
          self.segmentBody(index, arguments)
        }
        traced[index] = compiled
        return compiled
      }
      return function(arguments)
    }

    /// The step: segments in order, each attention layer's RoPE, key/value write and attention between.
    func step(tokens: MLXArray, cache: [KVCache]) -> MLXArray {
      var carry = tokens
      var pending: [MLXArray] = []
      for (index, segment) in segments.enumerated() {
        var arguments = [carry] + pending
        for layerIndex in segment.linear {
          let mamba = cache[layerIndex] as! MambaCache
          arguments += [mamba[0]!, mamba[1]!]
        }
        let outputs = run(index, arguments)
        carry = outputs[0]
        for (i, layerIndex) in segment.linear.enumerated() {
          let mamba = cache[layerIndex] as! MambaCache
          mamba[0] = outputs[1 + 2 * i]
          mamba[1] = outputs[2 + 2 * i]
          mamba.advance(1)
        }
        pending = []
        if let pre = segment.attentionPre {
          let head = 1 + 2 * segment.linear.count
          let output = attentionStep(attention(pre), queries: outputs[head], keys: outputs[head + 2],
            values: outputs[head + 3], cache: cache[pre])
          pending = [output, outputs[head + 1]]
        }
      }
      if options.skip.contains(.lmHead) { return carry }
      return project(lmHead, carry)
    }
  }
}
