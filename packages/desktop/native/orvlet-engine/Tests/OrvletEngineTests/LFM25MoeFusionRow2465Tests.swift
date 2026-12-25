// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 2465: a real LFM2.5-24B-A2B decode with the fused single-token MoE route and combine, and the
/// same decode with `ORVLET_LFM2_MOE_FUSION=0`. Greedy text must match token for token, peak memory
/// must not grow, and the fused decode must be measurably faster. Names the folder in
/// `ORVLET_ROW2015_LFM25_FOLDER` and skips without it.
///
/// The exactness tests need no model files: they run the real `Lfm2MoeSparseMoeBlock` with random weights
/// through the block's audit, which evaluates the stock and the fused stages on the same input and reports
/// where they differ (specs/orvlet-engine-lfm2-moe-fusion-row-2465.md, "Exactness"). The audit and the
/// `ORVLET_LFM2_MOE_FUSION` setting are process-wide, so every row 2465 test lives in this serialized suite.
@Suite(.serialized) struct LFM25MoeFusionRow2465Tests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "4", count: 64)
  static let folder = ProcessInfo.processInfo.environment["ORVLET_ROW2015_LFM25_FOLDER"]

  private struct Decode {
    let text: String
    let firstMilliseconds: Double
    let decodeMilliseconds: Double
    let tokens: Int
    let peakBytes: Int
    var tokensPerSecond: Double { tokens > 1 && decodeMilliseconds > 0 ? Double(tokens - 1) / (decodeMilliseconds / 1000) : 0 }
  }

  private static func withHost(_ body: (UInt16, String, EngineModelHost) async throws -> Void) async throws {
    guard let folder else { print("skipped: set ORVLET_ROW2015_LFM25_FOLDER to the LFM2.5 MLX folder"); return }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [.init(id: "lfm25-fusion", path: folder)]
    options.promptReuse = false
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let models = await host.models().filter { $0.kind == "chat" && $0.libraryFolderId == "lfm25-fusion" }
    guard let id = models.first?.id else { Issue.record("the LFM2.5 fixture was not admitted: \(folder)"); return }
    let server = LocalModelServer(responder: host, port: 0, accessToken: token)
    try server.start()
    defer { try? server.stop() }
    do {
      _ = try await host.load(id)
      try await body(UInt16(try #require(server.endpoint?.port)), id, host)
    } catch { await host.shutdown(); throw error }
    await host.shutdown()
  }

  /// One streamed greedy reply, timing its first token and its decode span.
  private static func decode(port: UInt16, model: String, prompt: String, maxTokens: Int) async throws -> Decode {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
    request.httpMethod = "POST"
    request.timeoutInterval = 300
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: [
      "model": model, "temperature": 0, "max_tokens": maxTokens, "stream": true,
      "stream_options": ["include_usage": true],
      "messages": [["role": "user", "content": prompt]],
    ])
    Memory.peakMemory = 0
    let clock = ContinuousClock()
    let start = clock.now
    var first: ContinuousClock.Instant?
    var last = start
    var text = ""
    var tokens = 0
    let (bytes, response) = try await URLSession.shared.bytes(for: request)
    #expect((response as? HTTPURLResponse)?.statusCode == 200)
    for try await line in bytes.lines {
      guard line.hasPrefix("data: ") else { continue }
      let payload = String(line.dropFirst(6))
      if payload == "[DONE]" { break }
      guard let data = payload.data(using: .utf8),
        let event = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
      if let usage = event["usage"] as? [String: Any], let count = usage["completion_tokens"] as? Int { tokens = count }
      let delta = ((event["choices"] as? [[String: Any]])?.first?["delta"] as? [String: Any])?["content"] as? String
      if let delta, !delta.isEmpty {
        if first == nil { first = clock.now }
        last = clock.now
        text += delta
      }
    }
    let end = clock.now
    let firstMs = first.map { Double(($0 - start).components.seconds) * 1000 + Double(($0 - start).components.attoseconds) / 1e15 } ?? 0
    let decodeMs = first.map { Double((end - $0).components.seconds) * 1000 + Double((end - $0).components.attoseconds) / 1e15 } ?? 0
    return Decode(text: text, firstMilliseconds: firstMs, decodeMilliseconds: decodeMs,
      tokens: tokens > 0 ? tokens : text.split(separator: " ").count, peakBytes: Memory.peakMemory)
  }

  @Test func fusedRouteMatchesTheStockDecodeAndIsFaster() async throws {
    guard Self.folder != nil else { print("skipped: set ORVLET_ROW2015_LFM25_FOLDER to the LFM2.5 MLX folder"); return }
    try await Self.withHost { port, model, _ in
      let prompt = "Explain in two short sentences why the sky looks blue during the day."
      // Alternate the order so neither run inherits a warm page cache advantage.
      setenv("ORVLET_LFM2_MOE_FUSION", "0", 1)
      let stockA = try await Self.decode(port: port, model: model, prompt: prompt, maxTokens: 64)
      setenv("ORVLET_LFM2_MOE_FUSION", "1", 1)
      let fusedA = try await Self.decode(port: port, model: model, prompt: prompt, maxTokens: 64)
      let fusedB = try await Self.decode(port: port, model: model, prompt: prompt, maxTokens: 64)
      setenv("ORVLET_LFM2_MOE_FUSION", "0", 1)
      let stockB = try await Self.decode(port: port, model: model, prompt: prompt, maxTokens: 64)
      unsetenv("ORVLET_LFM2_MOE_FUSION")
      for (name, run) in [("stock-a", stockA), ("fused-a", fusedA), ("fused-b", fusedB), ("stock-b", stockB)] {
        print("ROW2465 \(name): \(run.tokens) tok, first \(run.firstMilliseconds) ms, decode \(run.decodeMilliseconds) ms, \(run.tokensPerSecond) tok/s, peak \(run.peakBytes)")
      }
      let stockRate = (stockA.tokensPerSecond + stockB.tokensPerSecond) / 2
      let fusedRate = (fusedA.tokensPerSecond + fusedB.tokensPerSecond) / 2
      print("ROW2465 median stock \(stockRate) tok/s, fused \(fusedRate) tok/s")
      #expect(!stockA.text.isEmpty)
      #expect(fusedA.text == stockA.text && fusedB.text == stockA.text && stockB.text == stockA.text,
        "greedy output is token for token identical in both orders")
      #expect(fusedRate > stockRate, "fused routing improves decode rate")
      #expect(max(fusedA.peakBytes, fusedB.peakBytes) <= max(stockA.peakBytes, stockB.peakBytes) + 8 * 1024 * 1024,
        "peak memory does not grow")
    }
  }

  // MARK: - Exactness without a model

  /// The real MoE block with random weights in `dtype`. `gateScale` stretches the gate logits (large values
  /// saturate the sigmoid, so several experts tie at exactly 1); `tied` gives the first experts one gate row.
  private static func block(hidden: Int = 2048, experts: Int = 64, topK: Int = 4, bias: Bool = true,
    normalize: Bool = true, scale: Float = 1, dtype: DType, seed: UInt64, gateScale: Float = 1, tied: Int = 0) throws -> Module & UnaryLayer {
    let json: [String: Any] = [
      "model_type": "lfm2_moe", "vocab_size": 64, "hidden_size": hidden, "intermediate_size": 64,
      "moe_intermediate_size": 32, "num_hidden_layers": 2, "num_experts": experts, "num_experts_per_tok": topK,
      "norm_topk_prob": normalize, "num_attention_heads": 4, "num_key_value_heads": 2, "max_position_embeddings": 128,
      "use_expert_bias": bias, "num_dense_layers": 0, "norm_eps": 1e-5, "conv_bias": false, "conv_L_cache": 3,
      "rope_theta": 1_000_000.0, "routed_scaling_factor": scale, "layer_types": ["conv", "full_attention"],
    ]
    let configuration = try JSONDecoder().decode(LFM2MoEConfiguration.self, from: JSONSerialization.data(withJSONObject: json))
    let block = OrvletLFM2MoEFusion.probeBlock(configuration)
    // Keyed draws: the same weights on every run, whatever else the process draws.
    let parameters = block.parameters().flattened().enumerated().map { index, entry -> (String, MLXArray) in
      let (key, value) = entry
      let draw = MLXRandom.normal(value.shape, key: MLXRandom.key(seed &* 1000 &+ UInt64(index)))
      var next = value
      if key == "expert_bias" { next = draw * 0.05 }
      if key == "gate.weight" {
        next = draw * (gateScale / Float(hidden).squareRoot())
        if tied > 1 { next = concatenated([repeated(next[0..<1], count: tied, axis: 0), next[tied...]], axis: 0) }
      }
      if key.hasPrefix("switch_mlp.") { next = draw * 0.05 }
      return (key, next.asType(dtype))
    }
    if tied > 1, bias {
      // Equal gate rows only tie when their selection bias is equal too.
      let index = try #require(parameters.firstIndex { $0.0 == "expert_bias" })
      var tiedParameters = parameters
      let values = parameters[index].1
      tiedParameters[index].1 = concatenated([repeated(values[0..<1], count: tied, axis: 0), values[tied...]], axis: 0)
      block.update(parameters: ModuleParameters.unflattened(tiedParameters))
    } else {
      block.update(parameters: ModuleParameters.unflattened(parameters))
    }
    eval(block)
    return block
  }

  private static func bits(_ array: MLXArray) -> [UInt32] { array.asType(.float32).asArray(Float.self).map(\.bitPattern) }

  /// Runs `count` random single-row inputs through the block's audit and through both modes of the block itself.
  private static func audit(_ block: Module & UnaryLayer, hidden: Int, dtype: DType, count: Int, seed: UInt64) -> (calls: [OrvletLFM2MoEFusion.AuditCall], modeMismatches: Int) {
    let inputs = (0..<count).map { MLXRandom.normal([1, 1, hidden], key: MLXRandom.key(seed &* 1000 &+ UInt64($0))).asType(dtype) }
    eval(inputs)
    OrvletLFM2MoEFusion.audit.begin()
    for input in inputs { eval(OrvletLFM2MoEFusion.$disabled.withValue(false) { block(input) }) }
    let calls = OrvletLFM2MoEFusion.audit.end()
    // On an expert-order difference, the selection values (sigmoid + bias) the route sorts, recomputed here.
    if let index = calls.firstIndex(where: { $0.stockIndices != $0.fusedIndices }), index < inputs.count {
      let parameters = Dictionary(uniqueKeysWithValues: block.parameters().flattened())
      if let weight = parameters["gate.weight"] {
        let sigmoid = MLX.sigmoid(matmul(inputs[index], weight.T).asType(.float32)).reshaped([-1])
        let selection = parameters["expert_bias"].map { sigmoid + $0.asType(.float32) } ?? sigmoid
        let values = selection.asArray(Float.self), plain = sigmoid.asArray(Float.self)
        let call = calls[index]
        func show(_ ids: [Int32]) -> String { ids.map { "#\($0) selection \(values[Int($0)]) sigmoid \(plain[Int($0)])" }.joined(separator: ", ") }
        print("ROW2465 order detail (input \(index)): stock \(show(call.stockIndices)); fused \(show(call.fusedIndices)); largest selection #\(values.indices.max { values[$0] < values[$1] } ?? -1), largest sigmoid #\(plain.indices.max { plain[$0] < plain[$1] } ?? -1)")
      }
    }
    var modeMismatches = 0
    for input in inputs {
      let stock = OrvletLFM2MoEFusion.$disabled.withValue(true) { block(input) }
      let fused = OrvletLFM2MoEFusion.$disabled.withValue(false) { block(input) }
      if bits(stock) != bits(fused) { modeMismatches += 1 }
    }
    return (calls, modeMismatches)
  }

  private static func allIdentical(_ calls: [OrvletLFM2MoEFusion.AuditCall]) -> Bool { calls.allSatisfy { $0.identical } }

  private static func describe(_ calls: [OrvletLFM2MoEFusion.AuditCall]) -> String {
    let order = calls.filter { $0.stockIndices != $0.fusedIndices }.count
    let weights = calls.filter { $0.stockWeightBits != $0.fusedWeightBits }.count
    let combine = calls.filter { $0.combineDiffering > 0 }.count
    let output = calls.filter { $0.outputDiffering > 0 }.count
    let elements = calls.map(\.combineDiffering).reduce(0, +)
    let total = calls.map(\.hidden).reduce(0, +)
    let delta = calls.map(\.maxAbsoluteDelta).max() ?? 0
    let firstOrder = calls.first { $0.stockIndices != $0.fusedIndices }.map { "; first order difference: stock \($0.stockIndices) fused \($0.fusedIndices), weight bits \($0.stockWeightBits) vs \($0.fusedWeightBits)" } ?? ""
    return "\(calls.count) calls: expert order differs in \(order), weights in \(weights), combine in \(combine) (\(elements) of \(total) elements), block output in \(output); largest difference \(delta)\(firstOrder)"
  }

  /// The LFM2.5-24B-A2B block shape (2048 wide, 64 experts, top 4, selection bias, normalized weights) in the
  /// three activation types. The stock combine rounds to the activation type after every addition; a float32
  /// running sum rounded once differs in the last bit on a large share of elements.
  @Test func theFusedBlockIsBitIdenticalToTheStockBlockInEveryActivationType() throws {
    for (dtype, seed) in [(DType.bfloat16, UInt64(11)), (.float16, 12), (.float32, 13)] {
      let block = try Self.block(dtype: dtype, seed: seed)
      let result = Self.audit(block, hidden: 2048, dtype: dtype, count: 48, seed: seed + 100)
      print("ROW2465 exactness \(dtype): \(Self.describe(result.calls)); \(result.modeMismatches) of 48 inputs differ between the two modes")
      #expect(result.calls.count == 48, "every single-row call takes the fused path")
      #expect(Self.allIdentical(result.calls), "\(dtype): \(Self.describe(result.calls))")
      #expect(result.modeMismatches == 0, "\(dtype): the block with fusion on equals the block with fusion off")
    }
  }

  /// Saturated gates (several experts at a sigmoid of exactly 1) and experts with one gate row tie at the top-k
  /// boundary. The stock route takes ties in expert order (MLX sorts stably); so does the kernel.
  @Test func tiedAndSaturatedGatesKeepTheStockExpertOrder() throws {
    for (name, gateScale, tied) in [("saturated", Float(400), 0), ("tied rows", Float(1), 12), ("saturated and tied", Float(400), 12)] {
      let block = try Self.block(dtype: .bfloat16, seed: 21, gateScale: gateScale, tied: tied)
      let result = Self.audit(block, hidden: 2048, dtype: .bfloat16, count: 24, seed: 121)
      let ties = result.calls.filter { Set($0.stockWeightBits).count < $0.stockWeightBits.count }.count
      print("ROW2465 ties (\(name)): \(Self.describe(result.calls)); \(ties) calls with equal weights among the chosen experts")
      #expect(result.calls.count == 24)
      #expect(Self.allIdentical(result.calls), "\(name): \(Self.describe(result.calls))")
      #expect(result.modeMismatches == 0, "\(name)")
      if tied > 0 || gateScale > 1 { #expect(ties > 0, "\(name): the case really produces ties") }
    }
  }

  /// Every admitted top-k (1...8) over other shapes: one expert (the stock sum is then a copy), a width that is
  /// not a multiple of the kernel's thread group, no selection bias, unnormalized weights and a scaling factor.
  /// Top-k 1 is here because the first route kernel returned a stale expert for it.
  @Test func otherAdmittedShapesAreExactToo() throws {
    let cases: [(hidden: Int, experts: Int, topK: Int, bias: Bool, normalize: Bool, scale: Float, dtype: DType)] = [
      (2048, 64, 1, true, true, 1, .bfloat16), (2048, 32, 1, false, true, 1, .float16), (2048, 64, 2, false, true, 1, .float16),
      (384, 64, 3, true, true, 1, .bfloat16), (96, 128, 4, true, false, 0.75, .float16), (2048, 64, 5, true, true, 1, .bfloat16),
      (512, 48, 6, false, true, 1, .float32), (2048, 64, 7, true, false, 1, .float16), (1000, 32, 8, true, true, 2.5, .bfloat16),
      (2048, 256, 8, false, false, 1, .float32),
    ]
    for (index, shape) in cases.enumerated() {
      let block = try Self.block(hidden: shape.hidden, experts: shape.experts, topK: shape.topK, bias: shape.bias,
        normalize: shape.normalize, scale: shape.scale, dtype: shape.dtype, seed: UInt64(31 + index))
      let result = Self.audit(block, hidden: shape.hidden, dtype: shape.dtype, count: 16, seed: UInt64(131 + index))
      print("ROW2465 shape \(shape): \(Self.describe(result.calls))")
      #expect(result.calls.count == 16, "\(shape)")
      #expect(Self.allIdentical(result.calls), "\(shape): \(Self.describe(result.calls))")
      #expect(result.modeMismatches == 0, "\(shape)")
    }
  }

  /// Prefill and batched decode keep the stock block; the setting turns the fused path off for one row too.
  @Test func onlyOneDecodeRowWithTheSettingOnTakesTheFusedPath() throws {
    let block = try Self.block(dtype: .bfloat16, seed: 41)
    let row = MLXRandom.normal([1, 1, 2048], key: MLXRandom.key(141)).asType(.bfloat16)
    let sequence = MLXRandom.normal([1, 3, 2048], key: MLXRandom.key(142)).asType(.bfloat16)
    let batch = MLXRandom.normal([2, 1, 2048], key: MLXRandom.key(143)).asType(.bfloat16)
    OrvletLFM2MoEFusion.audit.begin()
    eval(OrvletLFM2MoEFusion.$disabled.withValue(false) { [block(sequence), block(batch)] })
    eval(OrvletLFM2MoEFusion.$disabled.withValue(true) { block(row) })
    setenv("ORVLET_LFM2_MOE_FUSION", "0", 1)
    eval(block(row))
    #expect(OrvletLFM2MoEFusion.enabled == false)
    setenv("ORVLET_LFM2_MOE_FUSION", "1", 1)
    #expect(OrvletLFM2MoEFusion.enabled)
    unsetenv("ORVLET_LFM2_MOE_FUSION")
    #expect(OrvletLFM2MoEFusion.enabled, "on by default")
    #expect(OrvletLFM2MoEFusion.audit.end().isEmpty, "none of these calls was eligible")
    OrvletLFM2MoEFusion.audit.begin()
    eval(block(row))
    #expect(OrvletLFM2MoEFusion.audit.end().count == 1)
  }

  // MARK: - Exactness on the real model

  /// Every MoE block of a real greedy decode, stock and fused stages on the same input (the audit returns the
  /// stock result, so each block is compared on the stock trajectory). `ORVLET_ROW2465_AUDIT_OUT` names a JSON
  /// file for the per-block table of the receipt.
  @Test func everyMoEBlockOfARealDecodeIsBitIdentical() async throws {
    guard let folder = Self.folder else { print("skipped: set ORVLET_ROW2015_LFM25_FOLDER to the LFM2.5 MLX folder"); return }
    let config = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: folder).appendingPathComponent("config.json"))) as? [String: Any])
    let blocksPerToken = try #require(config["num_hidden_layers"] as? Int) - (config["num_dense_layers"] as? Int ?? 0)
    try await Self.withHost { port, model, _ in
      setenv("ORVLET_LFM2_MOE_FUSION", "1", 1)
      defer { unsetenv("ORVLET_LFM2_MOE_FUSION") }
      OrvletLFM2MoEFusion.audit.begin()
      let run = try await Self.decode(port: port, model: model, prompt: "Explain in two short sentences why the sky looks blue during the day.", maxTokens: 24)
      let calls = OrvletLFM2MoEFusion.audit.end()
      let first = calls.firstIndex { !$0.identical }
      print("ROW2465 real audit: \(run.tokens) tokens, \(blocksPerToken) MoE blocks per token, \(calls.first.map { "\($0.dtype)" } ?? "-"); \(Self.describe(calls))")
      if let first {
        let call = calls[first]
        print("ROW2465 real audit first difference: decode step \(first / blocksPerToken), MoE block \(first % blocksPerToken): experts \(call.stockIndices) vs \(call.fusedIndices), weights equal \(call.stockWeightBits == call.fusedWeightBits), combine differs in \(call.combineDiffering) of \(call.hidden), block output in \(call.outputDiffering), largest difference \(call.maxAbsoluteDelta)")
      }
      if let out = ProcessInfo.processInfo.environment["ORVLET_ROW2465_AUDIT_OUT"] {
        let rows: [[String: Any]] = calls.enumerated().map { index, call in
          ["step": index / blocksPerToken, "block": index % blocksPerToken, "expertsEqual": call.stockIndices == call.fusedIndices,
           "stockExperts": call.stockIndices.map(Int.init), "fusedExperts": call.fusedIndices.map(Int.init),
           "weightsEqual": call.stockWeightBits == call.fusedWeightBits, "combineDiffering": call.combineDiffering,
           "outputDiffering": call.outputDiffering, "hidden": call.hidden, "maxAbsoluteDelta": Double(call.maxAbsoluteDelta)]
        }
        let summary: [String: Any] = ["tokens": run.tokens, "blocksPerToken": blocksPerToken, "calls": calls.count,
          "dtype": calls.first.map { "\($0.dtype)" } ?? "", "identicalCalls": calls.filter(\.identical).count,
          "firstDifference": first.map { ["step": $0 / blocksPerToken, "block": $0 % blocksPerToken] as [String: Any] } ?? NSNull(),
          "text": run.text, "rows": rows]
        try JSONSerialization.data(withJSONObject: summary, options: [.prettyPrinted, .sortedKeys]).write(to: URL(fileURLWithPath: out))
      }
      #expect(calls.count >= blocksPerToken * 16, "the decode steps went through the audit")
      #expect(calls.count % blocksPerToken == 0)
      #expect(first == nil, "\(Self.describe(calls))")
    }
  }
}
