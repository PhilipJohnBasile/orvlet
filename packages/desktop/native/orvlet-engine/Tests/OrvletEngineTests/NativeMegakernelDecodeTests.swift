// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 1582: generated fused decode kernels against the unfused MLX expressions they replace, then
/// the fused step against the pinned Qwen3 graph on real checkpoints, with the GPU dispatches of both
/// measured at the Metal compute encoder.
///
/// Real-checkpoint tests read local folders and skip (with a printed line) when unset:
/// `ORVLET_ENGINE_TEST_QWEN3_DIR` (mlx-community Qwen3-0.6B-4bit), `ORVLET_ENGINE_TEST_QWEN3_SECOND_DIR`
/// (Qwen3-1.7B-4bit), `ORVLET_ENGINE_TEST_QWEN3_BF16_DIR` (unquantized Qwen3-0.6B-bf16) and
/// `ORVLET_ENGINE_TEST_OTHER_FAMILY_DIR` (any non-Qwen3 chat model).
@Suite(.serialized) struct NativeMegakernelDecodeTests {
  init() { MetalLibraryAnchor.register }

  static let geometries: [MegakernelDecode.Geometry] = [
    // Qwen3-0.6B shape.
    .init(layers: 28, hidden: 1024, heads: 16, kvHeads: 8, headDim: 128, intermediate: 3072, rmsEps: 1e-6,
      ropeBase: 1_000_000, groupSize: 64, bits: 4),
    // Small head dimension, group size 32, wide grouped-query ratio.
    .init(layers: 2, hidden: 512, heads: 8, kvHeads: 2, headDim: 64, intermediate: 768, rmsEps: 1e-5,
      ropeBase: 10_000, groupSize: 32, bits: 4),
    // Large head dimension and hidden size, group size 128.
    .init(layers: 2, hidden: 2048, heads: 16, kvHeads: 4, headDim: 256, intermediate: 1280, rmsEps: 1e-6,
      ropeBase: 1_000_000, groupSize: 128, bits: 4),
  ]
  static func directory(_ key: String) -> String? { ProcessInfo.processInfo.environment[key] }
  static var modelDirectory: String? { directory("ORVLET_ENGINE_TEST_QWEN3_DIR") }

  private func random(_ shape: [Int], dtype: DType, key: UInt64, scale: Float = 1) -> MLXArray {
    (MLXRandom.normal(shape, key: MLXRandom.key(key)) * scale).asType(dtype)
  }

  private func maxDifference(_ a: MLXArray, _ b: MLXArray) -> Float {
    abs(a.asType(.float32) - b.asType(.float32)).max().item(Float.self)
  }

  private func projection(_ out: Int, _ input: Int, group: Int, dtype: DType, key: UInt64)
    -> MegakernelDecode.QuantizedProjection
  {
    let dense = MLXRandom.normal([out, input], key: MLXRandom.key(key)) * 0.05
    let (w, s, b) = quantized(dense, groupSize: group, bits: 4)
    let scales = s.asType(dtype)
    let biases = (b ?? MLXArray.zeros(like: s)).asType(dtype)
    eval(w, scales, biases)
    return .init(weight: w, scales: scales, biases: biases, groupSize: group, bits: 4, inputWidth: input, outputWidth: out)
  }

  private func reference(_ x: MLXArray, _ p: MegakernelDecode.QuantizedProjection) -> MLXArray {
    quantizedMM(x, p.weight, scales: p.scales, biases: p.biases, transpose: true, groupSize: p.groupSize, bits: 4,
      mode: .affine)
  }

  private func tolerance(_ dtype: DType) -> Float { dtype == .float32 ? 2e-3 : dtype == .float16 ? 0.03 : 0.12 }

  // MARK: Kernels against the unfused expressions

  @Test(arguments: [DType.bfloat16, .float16, .float32], [0, 1, 37, 4096])
  func normQKVRopeMatchesUpstream(dtype: DType, offset: Int) {
    for g in Self.geometries { normQKVRopeCase(dtype: dtype, offset: offset, g: g) }
  }

  private func normQKVRopeCase(dtype: DType, offset: Int, g: MegakernelDecode.Geometry) {
    let kernels = MegakernelDecode.Kernels(geometry: g)
    let h = random([1, 1, g.hidden], dtype: dtype, key: 1)
    let nw = (random([g.hidden], dtype: dtype, key: 2) * 0.1 + 1).asType(dtype)
    let q = projection(g.qWidth, g.hidden, group: g.groupSize, dtype: dtype, key: 3)
    let k = projection(g.kvWidth, g.hidden, group: g.groupSize, dtype: dtype, key: 4)
    let v = projection(g.kvWidth, g.hidden, group: g.groupSize, dtype: dtype, key: 5)
    let qw = (random([g.headDim], dtype: dtype, key: 6) * 0.1 + 1).asType(dtype)
    let kw = (random([g.headDim], dtype: dtype, key: 7) * 0.1 + 1).asType(dtype)
    eval(h, nw, qw, kw)
    let offsetArray = MLXArray([Int32(offset)])
    eval(offsetArray)
    let counting = MetalDispatchCounter.shared.install()
    var fused: (q: MLXArray, k: MLXArray, v: MLXArray)?
    let reading = MetalDispatchCounter.shared.measure {
      let out = kernels.normQKVRope(
        h, norm: nw, q: q, k: k, v: v, qNorm: qw, kNorm: kw, offset: offsetArray)
      eval(out.q, out.k, out.v)
      fused = out
    }
    // Norm, three projections, QK norm and RoPE are one dispatch (the unfused expression is about twelve).
    if counting { #expect(reading.dispatches == 1, "\(reading)") }

    let normed = MLXFast.rmsNorm(h, weight: nw, eps: g.rmsEps)
    let rope = RoPE(dimensions: g.headDim, traditional: false, base: g.ropeBase, scale: 1)
    var rq = MLXFast.rmsNorm(reference(normed, q).reshaped(1, 1, g.heads, -1), weight: qw, eps: g.rmsEps)
      .transposed(0, 2, 1, 3)
    var rk = MLXFast.rmsNorm(reference(normed, k).reshaped(1, 1, g.kvHeads, -1), weight: kw, eps: g.rmsEps)
      .transposed(0, 2, 1, 3)
    let rv = reference(normed, v).reshaped(1, 1, g.kvHeads, -1).transposed(0, 2, 1, 3)
    rq = rope(rq, offset: offset)
    rk = rope(rk, offset: offset)
    guard let fused else { Issue.record("no output"); return }
    eval(rq, rk, rv)
    #expect(fused.q.shape == rq.shape && fused.k.shape == rk.shape && fused.v.shape == rv.shape)
    // The value projection has no norm after it, so its error is one rounding of the dtype.
    #expect(maxDifference(fused.v, rv) <= tolerance(dtype), "v \(maxDifference(fused.v, rv))")
    #expect(maxDifference(fused.q, rq) <= tolerance(dtype) * 4, "q \(maxDifference(fused.q, rq))")
    #expect(maxDifference(fused.k, rk) <= tolerance(dtype) * 4, "k \(maxDifference(fused.k, rk))")
  }

  @Test(arguments: [DType.bfloat16, .float16, .float32])
  func projectionAddMatchesUpstream(dtype: DType) {
    for g in Self.geometries { projectionAddCase(dtype: dtype, g: g) }
  }

  private func projectionAddCase(dtype: DType, g: MegakernelDecode.Geometry) {
    let kernels = MegakernelDecode.Kernels(geometry: g)
    let residual = random([1, 1, g.hidden], dtype: dtype, key: 11)
    let o = projection(g.hidden, g.qWidth, group: g.groupSize, dtype: dtype, key: 12)
    let down = projection(g.hidden, g.intermediate, group: g.groupSize, dtype: dtype, key: 13)
    let attended = random([1, g.heads, 1, g.headDim], dtype: dtype, key: 14)
    let activated = random([1, 1, g.intermediate], dtype: dtype, key: 15)
    let fusedO = kernels.oProjectionAdd(attended, residual: residual, o)
    let fusedDown = kernels.downProjectionAdd(activated, residual: residual, down)
    let expectedO = residual + reference(attended.reshaped(1, 1, -1), o)
    let expectedDown = residual + reference(activated, down)
    eval(fusedO, fusedDown, expectedO, expectedDown)
    #expect(fusedO.shape == expectedO.shape && fusedDown.shape == expectedDown.shape)
    #expect(maxDifference(fusedO, expectedO) <= tolerance(dtype), "o \(maxDifference(fusedO, expectedO))")
    #expect(maxDifference(fusedDown, expectedDown) <= tolerance(dtype), "down \(maxDifference(fusedDown, expectedDown))")
  }

  @Test(arguments: [DType.bfloat16, .float16, .float32])
  func normGateUpSwigluMatchesUpstream(dtype: DType) {
    for g in Self.geometries { normGateUpSwigluCase(dtype: dtype, g: g) }
  }

  private func normGateUpSwigluCase(dtype: DType, g: MegakernelDecode.Geometry) {
    let kernels = MegakernelDecode.Kernels(geometry: g)
    let h = random([1, 1, g.hidden], dtype: dtype, key: 21)
    let nw = (random([g.hidden], dtype: dtype, key: 22) * 0.1 + 1).asType(dtype)
    let gate = projection(g.intermediate, g.hidden, group: g.groupSize, dtype: dtype, key: 23)
    let up = projection(g.intermediate, g.hidden, group: g.groupSize, dtype: dtype, key: 24)
    let fused = kernels.normGateUpSwiglu(h, norm: nw, gate: gate, up: up)
    let normed = MLXFast.rmsNorm(h, weight: nw, eps: g.rmsEps)
    let expected = silu(reference(normed, gate)) * reference(normed, up)
    // The reference both paths approximate: the same rounded inputs (activations, norm weight,
    // packed weights, scales and biases) evaluated in float32 end to end.
    func reference32(_ x: MLXArray, _ p: MegakernelDecode.QuantizedProjection) -> MLXArray {
      quantizedMM(x, p.weight, scales: p.scales.asType(.float32), biases: p.biases.asType(.float32), transpose: true,
        groupSize: p.groupSize, bits: 4, mode: .affine)
    }
    let normed32 = MLXFast.rmsNorm(h.asType(.float32), weight: nw.asType(.float32), eps: g.rmsEps)
    let truth = silu(reference32(normed32, gate)) * reference32(normed32, up)
    eval(fused, expected, truth)
    #expect(fused.shape == expected.shape)
    let fusedError = maxDifference(fused, truth), graphError = maxDifference(expected, truth)
    let toGraph = maxDifference(fused, expected)
    // One unit in the last place of the output dtype at the output's largest magnitude: the output
    // is rounded to the dtype, so no path can be closer to the float32 reference than half of it.
    let largest = abs(truth).max().item(Float.self)
    let mantissaBits: Float = dtype == .float32 ? 23 : dtype == .float16 ? 10 : 7
    let ulp = pow(2, (log2(max(largest, Float.leastNormalMagnitude))).rounded(.down) - mantissaBits)
    print("[megakernel] normGateUpSwiglu \(dtype) hidden=\(g.hidden) intermediate=\(g.intermediate): fused-vs-float32=\(fusedError) "
      + "pinned-graph-vs-float32=\(graphError) fused-vs-pinned-graph=\(toGraph) largest=\(largest) ulp=\(ulp)")
    if dtype == .float32 {
      // In float32 the pinned graph is the float32 evaluation itself; the two differ only by the
      // summation order of the dot products.
      #expect(fusedError <= tolerance(dtype), "float32 summation-order difference \(fusedError)")
    } else {
      // Bounded by the reference rather than by a fixed absolute number: the fused kernel is no
      // further from the float32 evaluation than the pinned graph is, plus one output rounding.
      #expect(fusedError <= graphError + ulp, "fused \(fusedError) vs pinned graph \(graphError) from float32 (ulp \(ulp))")
    }
  }

  // MARK: Real checkpoints

  private func load(_ directory: String) async throws -> ModelContainer {
    try await LLMModelFactory.shared.loadContainer(
      from: URL(fileURLWithPath: directory, isDirectory: true), using: NativeMLXTokenizerLoader())
  }

  @Test func rejectsModelsItCannotProve() async throws {
    var checked = 0
    if let directory = Self.modelDirectory {
      let container = try await load(directory)
      let report = await container.perform { context -> String in
        switch MegakernelDecodeModel.make(wrapping: context.model) {
        case .success(let model): return "supported geometry=\(model.geometry)"
        case .failure(let reason): return "unsupported: \(reason)"
        }
      }
      print("[megakernel] qwen3-0.6B-4bit \(report)")
      #expect(report.hasPrefix("supported"), "\(report)")
      checked += 1
    }
    if let directory = Self.directory("ORVLET_ENGINE_TEST_QWEN3_BF16_DIR") {
      let container = try await load(directory)
      let reason = await container.perform { context -> String? in
        if case .failure(let reason) = MegakernelDecodeModel.make(wrapping: context.model) { return reason.reason }
        return nil
      }
      print("[megakernel] qwen3-0.6B-bf16 refused: \(reason ?? "supported")")
      #expect(reason?.contains("4-bit affine-quantized") == true, "an unquantized checkpoint stays on the base graph")
      checked += 1
    }
    if let directory = Self.directory("ORVLET_ENGINE_TEST_OTHER_FAMILY_DIR") {
      let container = try await load(directory)
      let reason = await container.perform { context -> String? in
        if case .failure(let reason) = MegakernelDecodeModel.make(wrapping: context.model) { return reason.reason }
        return nil
      }
      print("[megakernel] other family refused: \(reason ?? "supported")")
      #expect(reason == "not a dense Qwen3 text model")
      checked += 1
    }
    if checked == 0 { print("[megakernel] skipped: no model directory variables set") }
  }

  struct ParityReport {
    var steps = 0
    var agree = 0
    var nearTies = 0
    var disagreeOutsideTies = 0
    var worstLogit: Float = 0
    /// Worst per-step distance of each path's logits from a float32 evaluation of the same checkpoint.
    var pinnedToFloat32: Float = 0
    var fusedToFloat32: Float = 0
    var fusedSteps = 0
    var baseForwards = 0
  }

  /// Runs `steps` greedy decode steps on separate caches with the pinned graph and the fused step,
  /// feeding both the pinned graph's token (teacher forcing), so one near-tie cannot cascade.
  /// One teacher-forced run: the report, the prompt, the forced tokens and each path's logits per step.
  struct ParityTrace {
    var report: ParityReport
    var prompt: MLXArray
    var forced: [MLXArray]
    var pinned: [MLXArray]
    var fused: [MLXArray]
  }

  private func parity(context: ModelContext, fused: MegakernelDecodeModel, prompt: String, steps: Int) throws
    -> ParityTrace
  {
    let ids = try context.tokenizer.encode(text: prompt)
    let promptArray = MLXArray(ids.map(Int32.init)).reshaped(1, -1)
    func prefilled() throws -> [KVCache] {
      let caches = try context.model.newCache(parameters: nil)
      eval(context.model(promptArray, cache: caches))
      return caches
    }
    let baseCaches = try prefilled()
    let fusedCaches = try prefilled()
    let startFused = fused.fusedSteps
    var token = MLXArray([Int32(ids.last ?? 0)]).reshaped(1, 1)
    var report = ParityReport()
    var forced: [MLXArray] = [token]
    var pinnedLogits: [MLXArray] = []
    var fusedLogits: [MLXArray] = []
    for _ in 0..<steps {
      let expected = context.model(token, cache: baseCaches)[0, -1].asType(.float32)
      let actual = fused(token, cache: fusedCaches)[0, -1].asType(.float32)
      pinnedLogits.append(expected)
      fusedLogits.append(actual)
      let expectedToken = expected.argMax(axis: -1)
      let actualToken = actual.argMax(axis: -1)
      let top = expected.max()
      let runnerUp = which(MLXArray(0..<expected.dim(0)) .== expectedToken, MLXArray(-Float.infinity), expected).max()
      let margin = top - runnerUp
      eval(expected, actual, expectedToken, actualToken, margin)
      report.steps += 1
      report.worstLogit = max(report.worstLogit, abs(expected - actual).max().item(Float.self))
      if expectedToken.item(Int32.self) == actualToken.item(Int32.self) {
        report.agree += 1
      } else if margin.item(Float.self) < 0.25 {
        // Within the rounding noise of bf16/f16 logits; reported, not hidden.
        report.nearTies += 1
      } else {
        report.disagreeOutsideTies += 1
      }
      token = expectedToken.reshaped(1, 1).asType(.int32)
      forced.append(token)
    }
    report.fusedSteps = fused.fusedSteps - startFused
    report.baseForwards = fused.baseForwards
    return ParityTrace(report: report, prompt: promptArray, forced: forced, pinned: pinnedLogits, fused: fusedLogits)
  }

  /// The reference both paths approximate: a second load of the same checkpoint with every
  /// floating-point parameter (scales, biases, norms, embedding) and so every activation in float32,
  /// over the same forced tokens. It is a separate model instance: converting the parameters of the
  /// pinned model in place would also convert the arrays the fused step reads. Returns each path's
  /// largest logit distance from it.
  static func float32Distances(_ context: ModelContext, prompt: MLXArray, forced: [MLXArray], pinned: [MLXArray],
    fused: [MLXArray]) throws -> (pinned: Float, fused: Float) {
    let caches = try context.model.newCache(parameters: nil)
    eval(context.model(prompt, cache: caches))
    var worst: (pinned: Float, fused: Float) = (0, 0)
    for step in 0..<pinned.count {
      let reference = context.model(forced[step], cache: caches)[0, -1].asType(.float32)
      let pinnedDistance = abs(pinned[step] - reference).max()
      let fusedDistance = abs(fused[step] - reference).max()
      eval(pinnedDistance, fusedDistance)
      worst.pinned = max(worst.pinned, pinnedDistance.item(Float.self))
      worst.fused = max(worst.fused, fusedDistance.item(Float.self))
    }
    return worst
  }

  static let prompts: [String] = [
    "The three primary colors are red, blue and",
    "Write a Python function that returns the n-th Fibonacci number, then explain why memoization helps:\n\ndef fib(n):",
    "Q: What is the capital of Australia?\nA: Canberra.\nQ: What is the capital of Canada?\nA: Ottawa.\nQ: What is the capital of Japan?\nA:",
  ]
  /// About 120 prompt tokens, so 420 decode steps cross the key/value buffer growth at 256 and 512 positions.
  static let longPrompt = "Notes from the harbor town: " + String(repeating: "Boats leave at dawn and return at dusk. ", count: 14)

  private func runParity(_ directory: String, label: String, steps: Int) async throws {
    let container = try await load(directory)
    let reference = try await load(directory)
    let dtypes: [String] = await reference.perform { context in
      let before = Set(context.model.parameters().flattened().map { "\($0.1.dtype)" })
      _ = context.model.apply { $0.dtype == .bfloat16 || $0.dtype == .float16 ? $0.asType(.float32) : $0 }
      return before.sorted()
    }
    print("[megakernel] float32 reference converted from parameter dtypes \(dtypes)")
    let reports: [String] = try await container.perform { context in
      guard case .success(let fused) = MegakernelDecodeModel.make(wrapping: context.model) else {
        Issue.record("\(label) was not wrapped")
        return []
      }
      var lines: [String] = []
      for (index, prompt) in (Self.prompts + [Self.longPrompt]).enumerated() {
        let count = index == Self.prompts.count ? 420 : steps
        let trace = try parity(context: context, fused: fused, prompt: prompt, steps: count)
        var r = trace.report
        let distances = try await reference.perform(nonSendable: (trace.prompt, trace.forced, trace.pinned, trace.fused)) {
          referenceContext, values in
          try Self.float32Distances(referenceContext, prompt: values.0, forced: values.1, pinned: values.2, fused: values.3)
        }
        r.pinnedToFloat32 = distances.pinned
        r.fusedToFloat32 = distances.fused
        #expect(r.fusedSteps == count, "\(label) prompt \(index): every decode step ran fused")
        #expect(r.baseForwards == 0 || index > 0, "\(label): only prefill forwarded to the base")
        #expect(r.disagreeOutsideTies == 0, "\(label) prompt \(index) disagreed away from a near tie: \(r)")
        #expect(r.agree + r.nearTies == count)
        #expect(r.nearTies <= max(2, count / 50), "\(label) prompt \(index): too many near-tie flips: \(r)")
        // Not an absolute bound: the fused step may be no further from the float32 reference than
        // the pinned graph is, with one bfloat16 logit step (1/8 at magnitudes 16 to 32) of slack.
        #expect(r.fusedToFloat32 <= r.pinnedToFloat32 + 0.125,
          "\(label) prompt \(index): fused \(r.fusedToFloat32) vs pinned \(r.pinnedToFloat32) from float32")
        lines.append("\(label) prompt\(index) steps=\(r.steps) argmaxAgree=\(r.agree) nearTieFlips=\(r.nearTies) outsideTies=\(r.disagreeOutsideTies) maxLogitDifference=\(r.worstLogit) pinnedToFloat32=\(r.pinnedToFloat32) fusedToFloat32=\(r.fusedToFloat32) fusedSteps=\(r.fusedSteps)")
      }
      return lines
    }
    for line in reports { print("[megakernel] parity \(line)") }
  }

  @Test func fusedStepMatchesPinnedGraphOnQwen3Small() async throws {
    guard let directory = Self.modelDirectory else { print("[megakernel] skipped: ORVLET_ENGINE_TEST_QWEN3_DIR is not set"); return }
    try await runParity(directory, label: "qwen3-0.6B-4bit", steps: 200)
  }

  @Test func fusedStepMatchesPinnedGraphOnSecondModel() async throws {
    guard let directory = Self.directory("ORVLET_ENGINE_TEST_QWEN3_SECOND_DIR") else {
      print("[megakernel] skipped: ORVLET_ENGINE_TEST_QWEN3_SECOND_DIR is not set"); return
    }
    try await runParity(directory, label: "qwen3-1.7B-4bit", steps: 200)
  }

  /// The served A/B's prompt (docs/.../row1582/engine-binary-bench.mjs): free-running greedy decode on
  /// the pinned graph and on the fused step. Where the two first choose different tokens, the pinned
  /// graph's own top-two margin is required to be a near tie, and the float32 reference of the same
  /// checkpoint (over the shared prefix) says which of the two tokens it prefers. Reported, not hidden.
  static let benchPrompt = "Write a detailed, factual description of how a lighthouse works, covering the lens, the lamp, the keeper's routine and the history of the design."

  @Test func servedPromptDivergenceIsANearTie() async throws {
    guard let directory = Self.modelDirectory else { print("[megakernel] skipped: ORVLET_ENGINE_TEST_QWEN3_DIR is not set"); return }
    let container = try await load(directory)
    let reference = try await load(directory)
    _ = await reference.perform { context -> Int in
      _ = context.model.apply { $0.dtype == .bfloat16 || $0.dtype == .float16 ? $0.asType(.float32) : $0 }
      return 0
    }
    let line: String = try await container.perform { context in
      guard case .success(let fused) = MegakernelDecodeModel.make(wrapping: context.model) else {
        Issue.record("not wrapped"); return ""
      }
      let ids = try context.tokenizer.applyChatTemplate(messages: [["role": "user", "content": Self.benchPrompt]],
        tools: nil, additionalContext: ["enable_thinking": false])
      let prompt = MLXArray(ids.map(Int32.init)).reshaped(1, -1)
      func greedy(_ step: (MLXArray, [KVCache]) -> MLXArray, steps: Int) throws -> (tokens: [Int32], logits: [MLXArray]) {
        let caches = try context.model.newCache(parameters: nil)
        var logits = context.model(prompt, cache: caches)[0, -1].asType(.float32)
        var tokens: [Int32] = [], all: [MLXArray] = []
        for _ in 0..<steps {
          eval(logits)
          all.append(logits)
          let token = logits.argMax().item(Int32.self)
          tokens.append(token)
          logits = step(MLXArray([token]).reshaped(1, 1), caches)[0, -1].asType(.float32)
        }
        return (tokens, all)
      }
      let pinned = try greedy({ context.model($0, cache: $1) }, steps: 256)
      let fusedRun = try greedy({ fused($0, cache: $1) }, steps: 256)
      guard let d = pinned.tokens.indices.first(where: { pinned.tokens[$0] != fusedRun.tokens[$0] }) else {
        return "pinned and fused greedy tokens identical for 256 steps"
      }
      let a = Int(pinned.tokens[d]), b = Int(fusedRun.tokens[d])
      let pinnedLogits = pinned.logits[d], fusedLogits = fusedRun.logits[d]
      let pinnedGap = (pinnedLogits[a] - pinnedLogits[b]).item(Float.self)
      let fusedGap = (fusedLogits[b] - fusedLogits[a]).item(Float.self)
      let prefix = Array(pinned.tokens[0..<d])
      let referenceScores = try await reference.perform(nonSendable: (prompt, prefix)) { referenceContext, values in
        let caches = try referenceContext.model.newCache(parameters: nil)
        var logits = referenceContext.model(values.0, cache: caches)[0, -1]
        for token in values.1 { logits = referenceContext.model(MLXArray([token]).reshaped(1, 1), cache: caches)[0, -1] }
        let scores = logits.asType(.float32)
        eval(scores)
        return (scores[a].item(Float.self), scores[b].item(Float.self), scores.argMax().item(Int.self))
      }
      #expect(pinnedGap < 0.25, "the first divergence is a near tie of the pinned graph (gap \(pinnedGap))")
      let prefers = referenceScores.0 > referenceScores.1 ? "pinned" : referenceScores.0 < referenceScores.1 ? "fused" : "neither (tie)"
      return "first divergence at generated token \(d) of 256: pinned \(a) (leads by \(pinnedGap) on the pinned graph), "
        + "fused \(b) (leads by \(fusedGap) on the fused step); float32 reference logits \(referenceScores.0) vs "
        + "\(referenceScores.1), argmax \(referenceScores.2): the float32 reference prefers the \(prefers) token"
    }
    print("[megakernel] served-prompt \(line)")
  }

  // MARK: Fallback paths

  @Test func everythingButOneTokenDecodeForwardsToTheBaseGraph() async throws {
    guard let directory = Self.modelDirectory else { print("[megakernel] skipped: ORVLET_ENGINE_TEST_QWEN3_DIR is not set"); return }
    let container = try await load(directory)
    try await container.perform { context in
      guard case .success(let fused) = MegakernelDecodeModel.make(wrapping: context.model) else {
        Issue.record("not wrapped"); return
      }
      let ids = try context.tokenizer.encode(text: "The quick brown fox jumps over the lazy dog.")
      let prompt = MLXArray(ids.map(Int32.init)).reshaped(1, -1)
      let one = MLXArray([Int32(ids.last ?? 0)]).reshaped(1, 1)

      func equal(_ a: MLXArray, _ b: MLXArray) -> Bool {
        a.shape == b.shape && (a.asType(.float32) .== b.asType(.float32)).all().item(Bool.self)
      }
      var expectedForwards = 0

      // Prefill (several tokens, one row).
      do {
        let a = try context.model.newCache(parameters: nil)
        let b = try context.model.newCache(parameters: nil)
        let base = context.model(prompt, cache: a)
        let out = fused(prompt, cache: b)
        eval(base, out)
        expectedForwards += 1
        #expect(equal(base, out), "prefill is the base graph's output")
        #expect(fused.baseForwards == expectedForwards && fused.fusedSteps == 0)
      }
      // Several rows of one token each (batched decode).
      do {
        let rows = concatenated([one, one], axis: 0)
        let a = try context.model.newCache(parameters: nil)
        let b = try context.model.newCache(parameters: nil)
        let base = context.model(rows, cache: a)
        let out = fused(rows, cache: b)
        eval(base, out)
        expectedForwards += 1
        #expect(equal(base, out), "a two-row decode is the base graph's output")
        #expect(fused.baseForwards == expectedForwards && fused.fusedSteps == 0)
      }
      // A chunk of two tokens after a prefill (speculative verification shape).
      do {
        let a = try context.model.newCache(parameters: nil)
        let b = try context.model.newCache(parameters: nil)
        eval(context.model(prompt, cache: a), fused(prompt, cache: b))
        expectedForwards += 1
        let pair = concatenated([one, one], axis: 1)
        let base = context.model(pair, cache: a)
        let out = fused(pair, cache: b)
        eval(base, out)
        expectedForwards += 1
        #expect(equal(base, out))
        #expect(fused.baseForwards == expectedForwards && fused.fusedSteps == 0)
      }
      // Rotating and quantized key/value caches.
      let layers = try context.model.newCache(parameters: nil).count
      let alternatives: [(String, () -> [KVCache])] = [
        ("rotating", { (0..<layers).map { _ in RotatingKVCache(maxSize: 96) } }),
        ("quantized", { (0..<layers).map { _ in QuantizedKVCache(groupSize: 64, bits: 8) } }),
      ]
      for (name, make) in alternatives {
        let a = make()
        let b = make()
        eval(context.model(prompt, cache: a), fused(prompt, cache: b))
        expectedForwards += 1
        let base = context.model(one, cache: a)
        let out = fused(one, cache: b)
        eval(base, out)
        expectedForwards += 1
        #expect(equal(base, out), "\(name) cache decode is the base graph's output")
        #expect(fused.baseForwards == expectedForwards && fused.fusedSteps == 0, "\(name) cache never runs fused")
      }
      // No cache and a cache list of the wrong length.
      do {
        let base = context.model(prompt, cache: nil)
        let out = fused(prompt, cache: nil)
        eval(base, out)
        expectedForwards += 1
        #expect(equal(base, out))
        let single = context.model(one, cache: nil)
        let singleOut = fused(one, cache: nil)
        eval(single, singleOut)
        expectedForwards += 1
        #expect(equal(single, singleOut), "a cache-less single token is the base graph's output")
        // A cache list shorter than the layers is not exercised: the pinned graph itself indexes
        // one cache per layer and traps on it; the fused step's count guard forwards it there.
      }
      // A one-token decode over plain caches does run fused, and the counters separate the paths.
      do {
        let a = try context.model.newCache(parameters: nil)
        let b = try context.model.newCache(parameters: nil)
        eval(context.model(prompt, cache: a), fused(prompt, cache: b))
        expectedForwards += 1
        let before = fused.fusedSteps
        let out = fused(one, cache: b)
        eval(out)
        #expect(fused.fusedSteps == before + 1)
        #expect(fused.baseForwards == expectedForwards)
        // Switching back to base mid-sequence continues from the same cache position.
        fused.forcesBase = true
        let next = fused(one, cache: b)
        let nextBase = context.model(one, cache: a)
        eval(next)
        fused.forcesBase = false
        eval(nextBase)
        #expect(fused.fusedSteps == before + 1, "forcesBase never counts as fused")
      }
    }
  }

  // MARK: Measured dispatches and speed

  struct StepMeasure {
    var dispatches: Double
    var gpuMilliseconds: Double
    var byKernel: [String: Double]
  }

  /// Dispatches and GPU busy time per decode step, measured over `steps` evaluated steps after warm-up.
  private func measureSteps(
    context: ModelContext, fused: MegakernelDecodeModel, fusedPath: Bool, prompt: [Int32], steps: Int
  ) throws -> StepMeasure {
    fused.forcesBase = !fusedPath
    defer { fused.forcesBase = false }
    let caches = try context.model.newCache(parameters: nil)
    eval(context.model(MLXArray(prompt).reshaped(1, -1), cache: caches))
    var token = MLXArray([prompt.last ?? 0]).reshaped(1, 1)
    for _ in 0..<4 {
      token = fused(token, cache: caches)[0..., -1].argMax(axis: -1).reshaped(1, 1).asType(.int32)
      eval(token)
    }
    let reading = MetalDispatchCounter.shared.measure {
      for _ in 0..<steps {
        token = fused(token, cache: caches)[0..., -1].argMax(axis: -1).reshaped(1, 1).asType(.int32)
        eval(token)
      }
    }
    return StepMeasure(
      dispatches: Double(reading.dispatches) / Double(steps), gpuMilliseconds: reading.gpuSeconds * 1000 / Double(steps),
      byKernel: reading.byKernel.mapValues { Double($0) / Double(steps) })
  }

  @Test func dispatchesPerTokenAreMeasuredAndFarFewer() async throws {
    guard let directory = Self.modelDirectory else { print("[megakernel] skipped: ORVLET_ENGINE_TEST_QWEN3_DIR is not set"); return }
    guard MetalDispatchCounter.shared.install() else {
      Issue.record("dispatch counter could not install: \(MetalDispatchCounter.shared.failure ?? "?")"); return
    }
    let container = try await load(directory)
    try await container.perform { context in
      guard case .success(let fused) = MegakernelDecodeModel.make(wrapping: context.model) else {
        Issue.record("not wrapped"); return
      }
      let ids = try context.tokenizer.encode(text: "Write a short note about the sea. " + String(repeating: "Waves. ", count: 20))
        .map(Int32.init)
      let base = try measureSteps(context: context, fused: fused, fusedPath: false, prompt: ids, steps: 16)
      let mine = try measureSteps(context: context, fused: fused, fusedPath: true, prompt: ids, steps: 16)
      let layers = Double(fused.geometry.layers)
      func summary(_ name: String, _ m: StepMeasure) -> String {
        let top = m.byKernel.sorted { $0.value > $1.value }.prefix(8)
          .map { "\($0.key)=\(String(format: "%.1f", $0.value))" }.joined(separator: " ")
        return "\(name) dispatchesPerToken=\(String(format: "%.1f", m.dispatches)) perLayer=\(String(format: "%.2f", m.dispatches / layers)) gpuMsPerToken=\(String(format: "%.3f", m.gpuMilliseconds)) [\(top)]"
      }
      print("[megakernel] dispatches base \(summary("base", base))")
      print("[megakernel] dispatches fused \(summary("fused", mine))")
      #expect(base.dispatches > 0, "the counter observed MLX's dispatches")
      #expect(mine.dispatches > 0)
      // Seven dispatches per layer plus embedding, final norm, head and sampling, against about
      // twenty-five per layer for the pinned graph.
      #expect(mine.dispatches <= base.dispatches * 0.45, "fused \(mine.dispatches) vs base \(base.dispatches)")
      #expect(mine.dispatches / layers <= 8.5, "fused per layer \(mine.dispatches / layers)")
      #expect(mine.gpuMilliseconds <= base.gpuMilliseconds, "GPU busy time per token did not rise")
    }
  }

  @Test func fusedStepIsNotSlowerOnRealCheckpoint() async throws {
    guard let directory = Self.modelDirectory else { print("[megakernel] skipped: ORVLET_ENGINE_TEST_QWEN3_DIR is not set"); return }
    let container = try await load(directory)
    let lines: (base: [Double], fused: [Double]) = try await container.perform { context in
      guard case .success(let fused) = MegakernelDecodeModel.make(wrapping: context.model) else { return ([], []) }
      let promptIDs = try context.tokenizer.encode(text: "Write a short note about the sea. " + String(repeating: "Waves. ", count: 40))
      let prompt = MLXArray(promptIDs.map(Int32.init)).reshaped(1, -1)
      func run(fusedPath: Bool, steps: Int) throws -> Double {
        fused.forcesBase = !fusedPath
        defer { fused.forcesBase = false }
        let caches = try context.model.newCache(parameters: nil)
        eval(context.model(prompt, cache: caches))
        var token = MLXArray([Int32(promptIDs.last ?? 0)]).reshaped(1, 1)
        let start = Date()
        for _ in 0..<steps {
          let logits = fused(token, cache: caches)
          token = logits[0..., -1].argMax(axis: -1).reshaped(1, 1).asType(.int32)
          eval(token)
        }
        return Double(steps) / Date().timeIntervalSince(start)
      }
      _ = try run(fusedPath: true, steps: 16)
      _ = try run(fusedPath: false, steps: 16)
      var baseRates: [Double] = [], fusedRates: [Double] = []
      for repetition in 0..<9 {
        // Alternate the order so drift on a shared machine does not favor one path.
        if repetition % 2 == 0 {
          baseRates.append(try run(fusedPath: false, steps: 160)); fusedRates.append(try run(fusedPath: true, steps: 160))
        } else {
          fusedRates.append(try run(fusedPath: true, steps: 160)); baseRates.append(try run(fusedPath: false, steps: 160))
        }
      }
      return (baseRates, fusedRates)
    }
    func median(_ values: [Double]) -> Double { values.sorted()[values.count / 2] }
    let baseMedian = median(lines.base), fusedMedian = median(lines.fused)
    print("[megakernel] speed base=\(lines.base.map { String(format: "%.1f", $0) }) fused=\(lines.fused.map { String(format: "%.1f", $0) }) tok/s")
    print("[megakernel] speed medians base=\(String(format: "%.1f", baseMedian)) fused=\(String(format: "%.1f", fusedMedian)) ratio=\(String(format: "%.2f", fusedMedian / baseMedian))")
    #expect(!lines.base.isEmpty)
    #expect(fusedMedian >= baseMedian * 0.98, "fused median \(fusedMedian) tok/s vs base \(baseMedian) tok/s")
    // The speedup claim is a release-build property: a debug Swift build adds host overhead to both paths.
    if ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_REQUIRE_SPEEDUP"] == "1" {
      #expect(fusedMedian >= baseMedian * 1.15, "release speedup required: fused \(fusedMedian) vs base \(baseMedian)")
    }
  }
}
