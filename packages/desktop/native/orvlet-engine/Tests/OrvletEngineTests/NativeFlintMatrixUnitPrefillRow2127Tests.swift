// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2127 (specs/orvlet-engine-matrix-unit-prefill-row-2127.md): the fused Metal 4 matrix-unit
// attention at the real Flint prefill shapes against the unfused operation chain it replaces, and
// the real checkpoint's 4K prefill with the engine's explicit `matrixUnitPrefill` on and off.
import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct NativeFlintMatrixUnitPrefillRow2127Tests {
  init() { MetalLibraryAnchor.register }

  /// The unfused operation chain the fused kernel replaces, with Flint's softmax-offset sinks
  /// prepended as a score column (the same semantics the MLX unfused path uses).
  private func chain(_ q: MLXArray, _ k: MLXArray, _ v: MLXArray, scale: Float,
    mask: MLXFast.ScaledDotProductAttentionMaskMode, sinks: MLXArray) -> MLXArray {
    // GQA: each KV head covers q.heads / k.heads query heads (MLX's fused kernel does this internally).
    let (b, kv, heads) = (k.shape[0], k.shape[1], q.shape[1])
    let repeats = heads / kv
    let kGqa = broadcast(k.reshaped(b, kv, 1, k.shape[2], k.shape[3]),
      to: [b, kv, repeats, k.shape[2], k.shape[3]]).reshaped(b, heads, k.shape[2], k.shape[3])
    let vGqa = broadcast(v.reshaped(b, kv, 1, v.shape[2], v.shape[3]),
      to: [b, kv, repeats, v.shape[2], v.shape[3]]).reshaped(b, heads, v.shape[2], v.shape[3])
    var scores = matmul(q, kGqa.transposed(0, 1, 3, 2)) * scale
    switch mask {
    case .causal:
      let qL = scores.shape[2], kL = scores.shape[3]
      let rows = MLXArray(Int32(0) ..< Int32(qL)).reshaped(1, 1, qL, 1)
      let columns = MLXArray(Int32(0) ..< Int32(kL)).reshaped(1, 1, 1, kL)
      scores = MLX.where(columns .<= rows + Int32(kL - qL), scores, MLXArray(Float(-Float.infinity)))
    case .array(let m):
      scores = MLX.where(m, scores, MLXArray(Float(-Float.infinity)))
    default:
      break
    }
    // sinks: [heads] logits, prepended as an extra score column (MLX's unfused path does exactly this).
    let sinkColumn = broadcast(sinks.reshaped(1, sinks.dim(0), 1, 1),
      to: [scores.shape[0], scores.shape[1], scores.shape[2], 1])
    scores = concatenated([sinkColumn, scores], axis: -1)
    let weights = softmax(scores, axis: -1)
    return matmul(weights[0..., 0..., 0..., 1...], vGqa)
  }

  private func timeIters(_ label: String, _ body: () -> MLXArray) -> (Double, MLXArray) {
    _ = body(); eval(); Stream.gpu.synchronize()  // warm
    var times: [Double] = []
    var out = MLXArray(0)
    for _ in 0 ..< 5 {
      let start = Date()
      out = body()
      eval(out)
      Stream.gpu.synchronize()
      times.append(Date().timeIntervalSince(start))
    }
    times.sort()
    print("[prefill-probe] \(label): median \(String(format: "%.3f", times[2])) s (min \(String(format: "%.3f", times[0])))")
    return (times[2], out)
  }

  private func relative(_ a: MLXArray, _ b: MLXArray) -> Float {
    (abs(a.asType(.float32) - b.asType(.float32)).max() / (abs(b.asType(.float32)).max() + 1e-6)).item(Float.self)
  }

  @Test func flintShapesFusedVersusChain() throws {
    // Real Flint prefill shapes: 32 query heads, 4 KV heads (GQA 8), head dim 128, bf16,
    // a 1,024-token chunk over 2,048 tokens of context, softmax-offset sinks, window and causal masks.
    let (heads, kvHeads, headDim, qL, kL, batch) = (32, 4, 128, 1024, 2048, 1)
    let scale = 1 / Float(headDim).squareRoot()
    MLXRandom.seed(2127)
    let q = (MLXRandom.normal([batch, heads, qL, headDim], key: MLXRandom.key(1)) * 0.4).asType(.bfloat16)
    let k = (MLXRandom.normal([batch, kvHeads, kL, headDim], key: MLXRandom.key(2)) * 0.4).asType(.bfloat16)
    let v = (MLXRandom.normal([batch, kvHeads, kL, headDim], key: MLXRandom.key(3)) * 0.4).asType(.bfloat16)
    let sinks = (MLXRandom.normal([heads], key: MLXRandom.key(4)) * 0.1).asType(.bfloat16)
    eval(q, k, v, sinks)

    // Sliding-window array mask (window 513) as the sliding layers prefill with.
    let rows = MLXArray(Int32(0) ..< Int32(qL)).reshaped(1, 1, qL, 1)
    let columns = MLXArray(Int32(0) ..< Int32(kL)).reshaped(1, 1, 1, kL)
    let offset = rows + Int32(kL - qL)
    let windowMask = (columns .<= offset) .&& (columns .> offset - Int32(513))
    eval(windowMask)

    for (name, mask): (String, MLXFast.ScaledDotProductAttentionMaskMode) in
      [("causal", .causal), ("window", .array(windowMask))] {
      let (chainTime, chainOut) = timeIters("\(name) chain") { chain(q, k, v, scale: scale, mask: mask, sinks: sinks) }
      let (heurTime, heurOut) = timeIters("\(name) heuristic") {
        MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: mask, sinks: sinks)
      }
      let (forceTime, forceOut) = timeIters("\(name) forceFused") {
        MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: mask, sinks: sinks, forceFused: true)
      }
      let chainRatio = chainTime / forceTime
      let forceVsChain = relative(forceOut, chainOut)
      let heuristicVsForce = relative(heurOut, forceOut)
      let sameKernel = arrayEqual(heurOut.asType(.float32), forceOut.asType(.float32)).item(Bool.self)
      print("[prefill-probe] \(name): chain/forceFused \(String(format: "%.2f", chainRatio))x, force vs chain relative \(forceVsChain), heuristic==force bits \(sameKernel)")
      #expect(chainRatio >= 1.3, "\(name): matrix-unit path must be at least 1.3x the unfused chain, got \(chainRatio)")
      #expect(forceVsChain <= 0.01, "\(name): fused output relative difference \(forceVsChain)")
      #expect(sameKernel && heuristicVsForce == 0, "\(name): forceFused must select the same kernel the heuristic selects")
    }
  }

  /// The same 4,096-token prompt through the production Flint attention with the engine's explicit
  /// matrix-unit request on (the default) and off (the heuristic route): identical logits within
  /// tolerance and both times recorded for the receipt.
  @Test(.enabled(if: NativeFlintLongContextRow2037Tests.folder != nil), .flintCheckpoint)
  func realFlintFourKPrefillKeepsLogitsWithMatrixUnitPrefillOnAndOff() async throws {
    let directory = URL(fileURLWithPath: try #require(NativeFlintLongContextRow2037Tests.folder))
    await NativeQwenArchitectureRegistration.register()
    let container = try await LLMModelFactory.shared.loadContainer(from: directory, using: NativeMLXTokenizerLoader())
    let (onSeconds, offSeconds, difference, sameTop): (Double, Double, Float, Bool) = try await container.perform { context in
      let model = try #require(context.model as? NativeFlintModel)
      let prompt = NativeFlintPrefillRows2176And2179Tests.prompt(context, tokens: 4096)
      func prefill(matrixUnit: Bool) throws -> (seconds: Double, logits: MLXArray) {
        model.options.matrixUnitPrefill = matrixUnit
        let cache = try model.newCache(parameters: nil)
        var last = MLXArray(0)
        let start = Date()
        var position = 0
        while position < prompt.count {
          let end = min(prompt.count, position + 2048)
          last = model(MLXArray(Array(prompt[position..<end]))[.newAxis, .ellipsis], cache: cache)[0, -1].asType(.float32)
          eval(last)
          eval(cache.flatMap { $0.innerState() })
          position = end
        }
        return (Date().timeIntervalSince(start), last)
      }
      _ = try prefill(matrixUnit: false)  // warm the kernels
      model.options.matrixUnitPrefill = true
      let on = try prefill(matrixUnit: true)
      let off = try prefill(matrixUnit: false)
      model.options.matrixUnitPrefill = true
      let difference = abs(on.logits - off.logits).max().item(Float.self)
      let sameTop = argMax(on.logits, axis: -1).item(Int.self) == argMax(off.logits, axis: -1).item(Int.self)
      return (on.seconds, off.seconds, difference, sameTop)
    }
    print("[row2127] real Flint 4K prefill: matrixUnitPrefill on \(String(format: "%.2f", onSeconds)) s, off (heuristic) \(String(format: "%.2f", offSeconds)) s, max logit difference \(difference), same top token \(sameTop)")
    #expect(sameTop && difference <= 0.01, "4K logits differ by \(difference)")
    #expect(onSeconds > 0 && offSeconds > 0, "both paths must have run")
  }
}
