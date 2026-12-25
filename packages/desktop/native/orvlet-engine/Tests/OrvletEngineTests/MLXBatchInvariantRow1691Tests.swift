// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 1691 batch-invariant MLX inference and counter-based seeded sampling
/// (specs/orvlet-engine-deepinfer-rows-1691-1694.md).
///
/// Always-run: the counter-based sampler and the load qualification probe. Opt-in real model
/// (`ORVLET_ENGINE_TEST_MODEL_HOME`; nothing is downloaded): a cached Qwen3 MLX model loaded with
/// `parallel: 4` through the Local Model Server route, where 32 seeded sampled requests (temperature
/// 1.0, top-p 0.7) and 8 greedy requests are run alone and again all at once, and must give identical
/// tokens and log-probabilities; the same comparison with the setting off is recorded as a control.
@Suite(.serialized) struct MLXBatchInvariantRow1691Tests {
  init() { MetalLibraryAnchor.register }

  // MARK: Counter-based sampler

  static func draw(seed: UInt64, position: Int, logits: MLXArray, temperature: Float = 1, topP: Float = 1) -> Int {
    let perturbed = MLXCounterSampler.perturbed(logits, seed: seed, position: position, temperature: temperature,
      topP: topP, topK: 0, minP: 0)
    return perturbed.argMax(axis: -1).item(Int.self)
  }

  @Test func counterDrawsDependOnlyOnSeedAndPosition() {
    let logits = MLXRandom.normal([1, 64], key: MLXRandom.key(7))
    let positions = Array(0..<200)
    let forward = positions.map { Self.draw(seed: 42, position: $0, logits: logits) }
    // Any order of evaluation (as rows of a batch might be sampled) gives the same draw per position.
    var shuffled: [Int: Int] = [:]
    for position in positions.shuffled() { shuffled[position] = Self.draw(seed: 42, position: position, logits: logits) }
    #expect(positions.map { shuffled[$0]! } == forward)
    // Interleaving another request's draws does not change this request's draws.
    var interleaved: [Int] = []
    for position in positions {
      _ = Self.draw(seed: 7, position: position, logits: logits)
      interleaved.append(Self.draw(seed: 42, position: position, logits: logits))
    }
    #expect(interleaved == forward)
    // Another seed gives other draws.
    let other = positions.map { Self.draw(seed: 43, position: $0, logits: logits) }
    #expect(other != forward)
    #expect(zip(other, forward).filter { $0 != $1 }.count > 100)
  }

  @Test func counterSamplerFollowsTheFilteredDistribution() {
    // Four tokens with probabilities 0.5, 0.3, 0.15, 0.05; top-p 0.7 keeps the first two.
    let probabilities: [Float] = [0.5, 0.3, 0.15, 0.05]
    let logits = MLXArray(probabilities.map { log($0) }).reshaped(1, 4)
    let draws = 20_000
    var plain = [Int](repeating: 0, count: 4), nucleus = [Int](repeating: 0, count: 4)
    for position in 0..<draws {
      plain[Self.draw(seed: 1691, position: position, logits: logits)] += 1
      nucleus[Self.draw(seed: 1691, position: position, logits: logits, topP: 0.7)] += 1
    }
    // Chi-square, 3 degrees of freedom: 16.27 is the 0.001 critical value (pre-set threshold).
    let chi = zip(plain, probabilities).reduce(0.0) { sum, pair in
      let expected = Double(pair.1) * Double(draws)
      return sum + pow(Double(pair.0) - expected, 2) / expected
    }
    print("[row1691-sampler] counts=\(plain) chi2=\(chi) nucleus=\(nucleus)")
    #expect(chi < 16.27)
    #expect(nucleus[2] == 0 && nucleus[3] == 0, "top-p 0.7 removes the tail")
    let share = Double(nucleus[0]) / Double(draws)
    #expect(abs(share - 0.625) < 0.02, "renormalised 0.5 / 0.8")
  }

  @Test func samplerPositionAdvancesPerSampledToken() {
    let sampler = MLXCounterSampler(seed: 9, temperature: 1, topP: 1, topK: 0, minP: 0, position: 10)
    let logits = MLXRandom.normal([1, 32], key: MLXRandom.key(3))
    let first = sampler.process(logits: logits).argMax(axis: -1).item(Int.self)
    sampler.didSample(token: MLXArray([Int32(first)]))
    let second = sampler.process(logits: logits).argMax(axis: -1).item(Int.self)
    #expect(first == Self.draw(seed: 9, position: 10, logits: logits))
    #expect(second == Self.draw(seed: 9, position: 11, logits: logits))
  }

  // MARK: Load qualification

  @Test func qualificationAcceptsRowIndependentLayersAndRefusesBatchDependentOnes() {
    let quantized = QuantizedLinear(512, 1024, bias: false, groupSize: 64, bits: 4)
    let probe = MLXBatchInvariance.Probe(quantized)
    #expect(probe != nil)
    let verdict = probe?.mismatch(width: 8)
    print("[row1691-probe] \(probe?.signature ?? "") width 8: \(verdict ?? "bitwise identical")")
    #expect(verdict == nil, "4-bit qmv gives a row the same bits at widths 1-8")
    // A layer whose result depends on the batch (a reduction across rows) is refused.
    let dependent = MLXBatchInvariance.Probe(signature: "cross-row", input: 16, dtype: .float32) { x in
      x + x.mean(axis: 0, keepDims: true) * 1e-3
    }
    #expect(dependent.mismatch(width: 4) != nil)
  }

  private static func tinyQuantizedQwen3() throws -> Qwen3Model {
    MLXRandom.seed(1691)
    let config = try JSONDecoder().decode(Qwen3Configuration.self, from: Data(#"{"hidden_size":128,"num_hidden_layers":2,"intermediate_size":256,"num_attention_heads":2,"num_key_value_heads":1,"head_dim":64,"rms_norm_eps":0.000001,"vocab_size":128,"max_position_embeddings":2048,"tie_word_embeddings":true}"#.utf8))
    let model = Qwen3Model(config)
    quantize(model: model, groupSize: 64, bits: 4)
    eval(model.parameters())
    return model
  }

  private static func tinyQuantizedLlama() throws -> LlamaModel {
    MLXRandom.seed(1692)
    let config = try JSONDecoder().decode(LlamaConfiguration.self, from: Data(#"{"hidden_size":128,"num_hidden_layers":2,"intermediate_size":256,"num_attention_heads":2,"num_key_value_heads":1,"rms_norm_eps":0.000001,"vocab_size":128,"max_position_embeddings":2048,"tie_word_embeddings":true}"#.utf8))
    let model = LlamaModel(config)
    quantize(model: model, groupSize: 64, bits: 4)
    eval(model.parameters())
    return model
  }

  private static func runConcurrentBatch(model: MLXDecodeBatchModel, caches: [[KVCache]], tokens: [Int32]) -> [MLXArray] {
    let lock = NSLock()
    var results = [MLXArray?](repeating: nil, count: tokens.count)
    let ready = NSCondition()
    var arrived = 0
    let group = DispatchGroup()
    for index in tokens.indices {
      group.enter()
      Thread.detachNewThread {
        let input = LMInput.Text(tokens: MLXArray([tokens[index]]).reshaped(1, 1))
        ready.lock()
        arrived += 1
        ready.broadcast()
        while arrived < tokens.count { ready.wait() }
        ready.unlock()
        let logits = model(input, cache: caches[index], state: nil).logits
        lock.lock()
        results[index] = logits
        lock.unlock()
        group.leave()
      }
    }
    group.wait()
    return results.map { $0! }
  }

  @Test func tinyQwen3AndLlamaFixturesAreBitwiseEqualAcrossWidths1To8AndPermutedRowOrders() throws {
    let prefixes: [[Int32]] = [
      [1, 2],
      [3, 4, 5],
      [6, 7, 8, 9],
      [10, 11, 12, 13, 14],
      [15, 16, 17, 18, 19, 20],
      [21, 22, 23, 24, 25, 26, 27],
      [28, 29, 30, 31, 32, 33, 34, 35],
      [36, 37, 38, 39, 40, 41, 42, 43, 44],
    ]
    let decodeTokens: [Int32] = [50, 51, 52, 53, 54, 55, 56, 57]

    func verifyFixture(_ name: String, base: any LanguageModel) throws {
      try MLXDecodeBatchModel.qualify(base)
      let report = try MLXBatchInvariance.qualify(base, slots: 8)
      #expect(report.width == 8 && report.probedShapes > 0)

      func makePrefilledCaches(indices: [Int]) throws -> [[KVCache]] {
        try indices.map { rowIndex in
          let cache = try base.newCache(parameters: nil)
          let prefix = prefixes[rowIndex]
          let out = base(MLXArray(prefix).reshaped(1, prefix.count), cache: cache)
          eval([out] + cache.flatMap { $0.state })
          return cache
        }
      }

      let batchModel = MLXDecodeBatchModel(base, maximumRows: 8, coalescingSeconds: 0.04, batchInvariant: true)
      // Reference: each of the 8 rows decoded alone (width 1) through the batch-invariant driver.
      var references: [MLXArray] = []
      for rowIndex in 0..<8 {
        let caches = try makePrefilledCaches(indices: [rowIndex])
        let solo = Self.runConcurrentBatch(model: batchModel, caches: caches, tokens: [decodeTokens[rowIndex]])[0]
        eval(solo)
        references.append(solo)
      }

      // Check widths 1, 2, 3, 5, and 8 in canonical order, plus permuted row orders at widths 5 and 8.
      let configurations: [(label: String, indices: [Int])] = [
        ("width-1", [0]),
        ("width-2", [0, 1]),
        ("width-3", [0, 1, 2]),
        ("width-5", [0, 1, 2, 3, 4]),
        ("width-5-permuted", [3, 0, 4, 1, 2]),
        ("width-8", [0, 1, 2, 3, 4, 5, 6, 7]),
        ("width-8-reversed", [7, 6, 5, 4, 3, 2, 1, 0]),
        ("width-8-permuted", [7, 2, 5, 0, 6, 1, 4, 3]),
      ]
      for config in configurations {
        let runModel = MLXDecodeBatchModel(base, maximumRows: 8, coalescingSeconds: 0.04, batchInvariant: true)
        let caches = try makePrefilledCaches(indices: config.indices)
        let tokens = config.indices.map { decodeTokens[$0] }
        let outputs = Self.runConcurrentBatch(model: runModel, caches: caches, tokens: tokens)
        if config.indices.count > 1 {
          #expect(runModel.metrics.sharedSteps == 1 && runModel.metrics.peakRows == config.indices.count,
            "\(name) \(config.label) shared one \(config.indices.count)-row forward")
        }
        for (slot, rowIndex) in config.indices.enumerated() {
          let equal = (outputs[slot] .== references[rowIndex]).all()
          eval(equal)
          #expect(equal.item(Bool.self), "\(name) \(config.label) row \(rowIndex) bitwise equal to width-1 reference")
        }
      }
      print("[row1691-fixture] \(name) verified bitwise equal across widths 1, 2, 3, 5, 8 and permutations (probedShapes=\(report.probedShapes))")
    }

    try verifyFixture("qwen3-4bit", base: try Self.tinyQuantizedQwen3())
    try verifyFixture("llama-4bit", base: try Self.tinyQuantizedLlama())
  }

  @Test func seededSpeculativeCandidateVerificationMatchesSequentialCounterDraws() {
    // Under row 504's seeded-sequential verification rule, MTP/DFlash candidate positions p..p+k
    // draw from MLXCounterSampler at their absolute positions p..p+k. Verify that candidate acceptance
    // and the first resampled token are identical to sequential single-token counter-sampled decoding.
    let logitsSeq = (0..<6).map { step in MLXRandom.normal([1, 32], key: MLXRandom.key(UInt64(100 + step))) }
    let startPos = 24
    let seed: UInt64 = 1691_504

    // Sequential single-token counter-sampled decoding:
    let sequentialSampler = MLXCounterSampler(seed: seed, temperature: 0.8, topP: 0.9, topK: 0, minP: 0, position: startPos)
    var sequentialTokens: [Int] = []
    for stepLogits in logitsSeq {
      let tok = sequentialSampler.process(logits: stepLogits).argMax(axis: -1).item(Int.self)
      sequentialSampler.didSample(token: MLXArray([Int32(tok)]))
      sequentialTokens.append(tok)
    }

    // Suppose MTP/DFlash proposed the first 3 tokens correctly and the 4th token wrong:
    var candidates = Array(sequentialTokens.prefix(4))
    candidates[3] = (candidates[3] + 1) % 32
    var verified: [Int] = []
    for (offset, candidate) in candidates.enumerated() {
      let targetDraw = MLXCounterSampler.perturbed(
        logitsSeq[offset], seed: seed, position: startPos + offset,
        temperature: 0.8, topP: 0.9, topK: 0, minP: 0
      ).argMax(axis: -1).item(Int.self)
      if candidate == targetDraw {
        verified.append(candidate)
      } else {
        verified.append(targetDraw)
        break
      }
    }
    #expect(verified == Array(sequentialTokens.prefix(4)))
  }

  // MARK: Real model through the Local Model Server (opt-in)

  static let token = String(repeating: "9", count: 64)
  static let repositories = ["mlx-community/Qwen3-4B-Instruct-2507-4bit", "mlx-community/Qwen3-0.6B-4bit"]

  struct Result: Equatable {
    let text: String
    let tokens: [String]
    let logprobs: [Double]
    let alternatives: [[Double]]
    let batchInvariant: Bool
  }

  static func request(_ port: UInt16, model: String, prompt: String, seed: Int?, temperature: Double, maxTokens: Int) throws -> URLRequest {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
    request.httpMethod = "POST"
    request.timeoutInterval = 600
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    var body: [String: Any] = ["model": model, "messages": [["role": "user", "content": prompt]],
      "temperature": temperature, "max_tokens": maxTokens, "logprobs": true, "top_logprobs": 3]
    if temperature > 0 { body["top_p"] = 0.7 }
    if let seed { body["seed"] = seed }
    request.httpBody = try JSONSerialization.data(withJSONObject: body)
    return request
  }

  static func result(_ data: Data) throws -> Result {
    let object = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any], "\(String(decoding: data, as: UTF8.self).prefix(300))")
    let choice = try #require((object["choices"] as? [[String: Any]])?.first)
    let text = (choice["message"] as? [String: Any])?["content"] as? String ?? ""
    let entries = ((choice["logprobs"] as? [String: Any])?["content"] as? [[String: Any]]) ?? []
    let usage = object["usage"] as? [String: Any]
    return Result(text: text, tokens: entries.map { $0["token"] as? String ?? "" },
      logprobs: entries.map { $0["logprob"] as? Double ?? .nan },
      alternatives: entries.map { (($0["top_logprobs"] as? [[String: Any]]) ?? []).map { $0["logprob"] as? Double ?? .nan } },
      batchInvariant: usage?["batch_invariant"] as? Bool == true)
  }

  static func prompts() -> [String] {
    let topics = ["a lighthouse", "a desert caravan", "a robot gardener", "a winter market", "an old violin", "a coral reef",
      "a mountain train", "a lost map"]
    return (0..<32).map { index in
      let topic = topics[index % topics.count]
      let padding = String(repeating: "Add vivid but short details. ", count: index % 5 * 3)
      return "Request \(index): write two sentences about \(topic). \(padding)"
    }
  }

  struct Phase { var alone: [Result] = []; var together: [Result] = []; var togetherSeconds = 0.0; var tokens = 0 }

  /// Runs every request alone, then all at once (shuffled), on a loaded host.
  static func run(port: UInt16, model: String, seeded: Bool, host: EngineModelHost) async throws -> Phase {
    let prompts = seeded ? prompts() : Array(prompts().prefix(8))
    func call(_ index: Int) async throws -> Result {
      let (data, response) = try await sessionData(for: try request(port, model: model, prompt: prompts[index],
        seed: seeded ? 1000 + index : nil, temperature: seeded ? 1.0 : 0, maxTokens: 24))
      #expect((response as? HTTPURLResponse)?.statusCode == 200, "\(String(decoding: data, as: UTF8.self).prefix(300))")
      return try result(data)
    }
    var phase = Phase()
    for index in prompts.indices { phase.alone.append(try await call(index)) }
    let started = ContinuousClock.now
    let order = prompts.indices.shuffled()
    var together = [Result?](repeating: nil, count: prompts.count)
    // At most 8 in flight: the local server admits 16 connections, and 8 keep 4 slots full.
    try await withThrowingTaskGroup(of: (Int, Result).self) { group in
      var next = 0
      for _ in 0..<min(8, order.count) { let index = order[next]; next += 1; group.addTask { (index, try await call(index)) } }
      for try await (index, value) in group {
        together[index] = value
        if next < order.count { let index = order[next]; next += 1; group.addTask { (index, try await call(index)) } }
      }
    }
    let elapsed = started.duration(to: .now).components
    phase.togetherSeconds = Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
    phase.together = together.map { $0! }
    phase.tokens = phase.together.reduce(0) { $0 + $1.tokens.count }
    return phase
  }

  @Test func seededAndGreedyRequestsAreIdenticalAloneAndBatched() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      TestModelHomeFiles.missing("set ORVLET_ENGINE_TEST_MODEL_HOME"); return
    }
    var options = EngineOptions()
    options.home = home
    options.idleUnloadSeconds = 0
    var summary: [String: Any] = [:]
    for invariant in [true, false] {
      let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
      let models = await host.models()
      guard let model = Self.repositories.lazy.compactMap({ repository in
        models.first { $0.kind == "chat" && $0.format == "mlx" && ($0.id == repository || $0.id.hasPrefix(repository + "/")) }?.id
      }).first else {
        TestModelHomeFiles.missing("no Qwen3 MLX model in ORVLET_ENGINE_TEST_MODEL_HOME"); await host.shutdown(); return
      }
      do {
        var profile = NativeLoadProfile(context: .tokens(2048), parallel: 4)
        profile.batchInvariant = invariant ? true : nil
        let loaded = try await host.load(model, profile: profile)
        #expect(loaded.batching?.slots == 4)
        let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
        try server.start()
        defer { try? server.stop() }
        let port = UInt16(try #require(server.endpoint?.port))
        let before = try #require(await host.status().batching)
        let seeded = try await Self.run(port: port, model: model, seeded: true, host: host)
        let greedy = try await Self.run(port: port, model: model, seeded: false, host: host)
        let after = try #require(await host.status().batching)
        let seededMatches = zip(seeded.alone, seeded.together).filter { $0 == $1 }.count
        let greedyMatches = zip(greedy.alone, greedy.together).filter { $0 == $1 }.count
        let label = invariant ? "on" : "off"
        summary[label] = ["model": model, "seededIdentical": seededMatches, "seeded": seeded.alone.count,
          "greedyIdentical": greedyMatches, "greedy": greedy.alone.count,
          "sharedStepsAdded": after.sharedSteps - before.sharedSteps, "peakRows": after.peak,
          "batchedTokensPerSecond": Double(seeded.tokens) / seeded.togetherSeconds,
          "tokensChecked": seeded.together.reduce(0) { $0 + $1.tokens.count } + greedy.together.reduce(0) { $0 + $1.tokens.count }]
        #expect(after.sharedSteps > before.sharedSteps, "requests shared real multi-row forwards (\(label))")
        if invariant {
          #expect(seededMatches == seeded.alone.count, "every seeded sampled request is identical alone and batched")
          #expect(greedyMatches == greedy.alone.count, "every greedy request is identical alone and batched")
          #expect(seeded.together.allSatisfy { $0.batchInvariant }, "responses state that they were produced batch-invariant")
          #expect(seeded.together.allSatisfy { !$0.tokens.isEmpty && $0.logprobs.count == $0.tokens.count })
        } else {
          #expect(!seeded.together.contains { $0.batchInvariant })
        }
        await host.shutdown()
      } catch {
        await host.shutdown()
        throw error
      }
    }
    let data = try JSONSerialization.data(withJSONObject: summary, options: [.sortedKeys])
    print("[row1691-real] \(String(decoding: data, as: UTF8.self))")
  }
}
