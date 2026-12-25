// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing

@testable import OrvletEngine

/// Real-model acceptance of the paged key/value cache (specs/orvlet-engine-paged-kv-row-1121.md):
/// the same cached MLX model is served with the upstream contiguous cache and with pages, through
/// the engine's own HTTP API. Runs only with `ORVLET_ENGINE_TEST_MODEL_HOME`; never downloads a model.
/// It lives in the unit suite's extension so the process-wide page count is never shared with a
/// concurrently running test.
extension PagedKVCacheRow1121Tests {
  static let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"]
  static let receipt = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_RECEIPT"]
  static let modelPrefix = "mlx-community/Qwen3-0.6B-4bit"
  static let token = String(repeating: "7", count: 64)

  /// About 700 prompt tokens: dozens of 16-token pages per layer, with varied content.
  static let system: String = (1...30).map {
    "Harbor rule \($0): vessel \($0 * 7 % 31) docks at pier \($0 % 9 + 1) after \($0 * 13 % 60) minutes of inspection."
  }.joined(separator: " ")

  struct Reply {
    let status: Int
    let text: String
    let tokens: [String]
    let logprobs: [Double]
    let top: [[String: Double]]
    let prompt: Int
    let cached: Int
  }

  private func chat(_ port: UInt16, model: String, key: String, messages: [[String: String]], maxTokens: Int = 24)
    async throws -> Reply {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
    request.httpMethod = "POST"
    request.timeoutInterval = 300
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: [
      "model": model, "messages": messages, "max_tokens": maxTokens, "temperature": 0,
      "logprobs": true, "top_logprobs": 5, "prompt_cache_key": key,
      "chat_template_kwargs": ["enable_thinking": false],
    ] as [String: Any])
    let (data, response) = try await sessionData(for: request)
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    let object = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    let choice = (object["choices"] as? [[String: Any]])?.first
    let text = (choice?["message"] as? [String: Any])?["content"] as? String ?? ""
    let content = ((choice?["logprobs"] as? [String: Any])?["content"] as? [[String: Any]]) ?? []
    let usage = object["usage"] as? [String: Any]
    let cached = ((usage?["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int) ?? 0
    if status != 200 { print("row1121 chat \(status): \(String(decoding: data.prefix(400), as: UTF8.self))") }
    return Reply(
      status: status, text: text,
      tokens: content.map { $0["token"] as? String ?? "" },
      logprobs: content.map { ($0["logprob"] as? NSNumber)?.doubleValue ?? .nan },
      top: content.map { entry in
        Dictionary(
          ((entry["top_logprobs"] as? [[String: Any]]) ?? []).map {
            ($0["token"] as? String ?? "", ($0["logprob"] as? NSNumber)?.doubleValue ?? .nan)
          }, uniquingKeysWith: { first, _ in first })
      },
      prompt: usage?["prompt_tokens"] as? Int ?? 0, cached: cached)
  }

  /// Largest absolute difference between the two replies' chosen-token and shared top-5 logprobs,
  /// over the positions whose preceding generated tokens are equal (through the first divergence).
  private func logprobDistance(_ a: Reply, _ b: Reply) -> Double {
    var worst = 0.0
    for index in 0..<comparedPositions(a, b) {
      worst = max(worst, abs(a.logprobs[index] - b.logprobs[index]))
      for (token, value) in a.top[index] { if let other = b.top[index][token] { worst = max(worst, abs(value - other)) } }
    }
    return worst
  }

  /// Positions conditioned on the same text: every position up to and including the first one
  /// whose chosen token differs.
  private func comparedPositions(_ a: Reply, _ b: Reply) -> Int {
    let shared = min(a.tokens.count, b.tokens.count, a.logprobs.count, b.logprobs.count)
    return (0..<shared).first(where: { a.tokens[$0] != b.tokens[$0] }).map { $0 + 1 } ?? shared
  }

  private func firstDivergence(_ a: Reply, _ b: Reply) -> Int? {
    let shared = min(a.tokens.count, b.tokens.count)
    return (0..<shared).first(where: { a.tokens[$0] != b.tokens[$0] }) ?? (a.tokens.count == b.tokens.count ? nil : shared)
  }

  /// The reference's top-1 minus top-2 logprob at a position: how close greedy decoding was to a tie.
  private func margin(_ reply: Reply, at index: Int) -> Double? {
    guard index < reply.top.count else { return nil }
    let sorted = reply.top[index].values.sorted(by: >)
    return sorted.count >= 2 ? sorted[0] - sorted[1] : nil
  }

  /// Paged and dense must agree within the bound measured by the direct forwards; a greedy
  /// divergence is accepted only at a near-tie inside that same bound.
  private func withinNoise(_ reference: Reply, _ candidate: Reply, distance: Double, bound: Double) -> Bool {
    guard distance <= bound else { return false }
    guard let index = firstDivergence(reference, candidate) else { return true }
    return (margin(reference, at: index) ?? .infinity) <= bound
  }

  private func messages(turns: Int) -> [[String: String]] {
    var result = [["role": "system", "content": Self.system]]
    for turn in 1...turns {
      result.append(["role": "user", "content": "Question \(turn): which pier does vessel \(turn * 3 % 31) use?"])
      if turn < turns {
        result.append(["role": "assistant", "content": "Vessel \(turn * 3 % 31) uses pier \(turn % 9 + 1), per rule \(turn)."])
      }
    }
    return result
  }

  private func pages(_ host: EngineModelHost, _ key: String) async -> (tokens: Int, pages: Int?)? {
    let id = PromptCachePartition(key: key, salt: nil).id
    guard let partition = await host.promptCacheStats().partitions.first(where: { $0.id == id }), partition.retained
    else { return nil }
    return (partition.tokens, partition.pages)
  }

  private func retainedPages(_ host: EngineModelHost) async -> Int {
    await host.promptCacheStats().partitions.reduce(0) { $0 + ($1.pages ?? 0) }
  }

  /// Direct forwards of the real model over the same ~700-token prompt and a teacher-forced
  /// continuation, with the upstream `KVCacheSimple` (MLX's fused attention kernel) and with the
  /// paged cache (gathered prefill attention, the paged decode kernel). The decode kernel repeats
  /// MLX's arithmetic, so the logprobs must be bitwise equal.
  private func directNumerics(home: String) async throws -> (floor: Double, record: [String: Any])? {
    let folder = URL(fileURLWithPath: home).appendingPathComponent(
      ".cache/huggingface/hub/models--" + Self.modelPrefix.replacingOccurrences(of: "/", with: "--"))
    guard let snapshot = HubModelFiles.snapshot(in: folder), HubModelFiles.complete(snapshot) else { return nil }
    let selected = try await LocalMLXModel.inspect(snapshot)
    let context = try await LLMModelFactory.shared._load(
      configuration: selected.loadConfiguration.resolved, tokenizerLoader: NativeMLXTokenizerLoader())
    let model = context.model
    let prompt = context.tokenizer.encode(
      text: Self.system + " Question 1: which pier does vessel 3 use?", addSpecialTokens: true).map(Int32.init)
    let steps = 24

    func run(_ makeCache: () throws -> [KVCache], forced: [Int32]?) throws -> (logprobs: [MLXArray], greedy: [Int32]) {
      let cache = try makeCache()
      var logprobs: [MLXArray] = []
      var greedy: [Int32] = []
      var start = 0
      var last: MLXArray?
      while start < prompt.count {
        let end = min(prompt.count, start + 512)
        let output = model(LMInput.Text(tokens: MLXArray(Array(prompt[start..<end]))[.newAxis]), cache: cache, state: nil)
        last = output.logits[0, -1].asType(.float32)
        eval(last!, cache.flatMap { $0.state })
        start = end
      }
      for step in 0..<steps {
        let row = last! - logSumExp(last!, axis: -1, keepDims: true)
        eval(row)
        logprobs.append(row)
        let chosen = Int32(argMax(row).item(Int.self))
        greedy.append(chosen)
        let next = forced?[step] ?? chosen
        let output = model(LMInput.Text(tokens: MLXArray([next])[.newAxis]), cache: cache, state: nil)
        last = output.logits[0, -1].asType(.float32)
        eval(last!, cache.flatMap { $0.state })
      }
      return (logprobs, greedy)
    }
    func caches(paged: Bool) throws -> [KVCache] {
      try model.newCache(parameters: nil).map { layer in
        guard paged, type(of: layer) == KVCacheSimple.self else { return layer }
        return LabPagedKVCache()
      }
    }
    // Largest |Δ| over the reference's top-5 tokens at every teacher-forced position.
    func distance(_ a: [MLXArray], _ b: [MLXArray]) -> Double {
      zip(a, b).map { reference, other -> Double in
        let top = argSort(-reference)[0..<5]
        return Double(abs(reference[top] - other[top]).max().item(Float.self))
      }.max() ?? 0
    }

    let dense = try run({ try caches(paged: false) }, forced: nil)
    let paged = try run({ try caches(paged: true) }, forced: dense.greedy)
    let pagedVsDense = distance(dense.logprobs, paged.logprobs)
    print("row1121 direct: \(prompt.count) prompt tokens; paged vs fused max |Δlogprob| \(pagedVsDense); greedy equal \(dense.greedy == paged.greedy)")
    #expect(pagedVsDense == 0, "the paged cache's attention is bitwise MLX's")
    #expect(dense.greedy == paged.greedy)
    return (pagedVsDense, [
      "promptTokens": prompt.count, "teacherForcedSteps": steps,
      "pagedVsFusedMaxAbsLogprob": pagedVsDense, "greedyEqual": dense.greedy == paged.greedy,
    ])
  }

  @Test func realModelPagedCacheMatchesDenseReusesReleasesPerOwnerAndUnderPressure() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    var record: [String: Any] = ["model": Self.modelPrefix]
    guard let direct = try await directNumerics(home: home) else {
      print("skipped: \(Self.modelPrefix) must already exist in the local Hugging Face cache"); return
    }
    record["directNumerics"] = direct.record
    MLX.Memory.clearCache()
    let governor = EngineGovernor(observeSystem: false)
    var options = EngineOptions()
    options.home = home
    options.promptReuse = true
    let state = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row1121-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: state) }
    options.stateDirectory = state.path
    let host = EngineModelHost(governor: governor, options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    guard let model = await host.models().first(where: {
      $0.kind == "chat" && ($0.id == Self.modelPrefix || $0.id.hasPrefix(Self.modelPrefix + "/"))
    })?.id else { print("skipped: \(Self.modelPrefix) is not in the test home"); return }
    let basePages = LabPagedKVCache.livePages

    // 1. Dense baseline: the upstream contiguous cache, then a growing chat for the memory trace.
    _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096)))
    #expect(await host.status().model?.pagedKVCache == nil)
    Memory.peakMemory = 0
    var started = Date()
    let dense = try await chat(port, model: model, key: "row1121-dense", messages: messages(turns: 1))
    let denseSeconds = Date().timeIntervalSince(started)
    #expect(dense.status == 200 && dense.cached == 0)
    #expect(LabPagedKVCache.livePages == basePages, "the upstream cache allocates no pages")
    var denseTrace: [[String: Int]] = []
    for turns in 2...8 {
      let reply = try await chat(port, model: model, key: "row1121-dense-chat", messages: messages(turns: turns), maxTokens: 8)
      #expect(reply.status == 200)
      denseTrace.append(["turns": turns, "promptTokens": reply.prompt, "cachedTokens": reply.cached,
        "activeBytes": Memory.activeMemory, "cacheBytes": Memory.cacheMemory, "peakBytes": Memory.peakMemory])
    }
    let denseChat8 = try await chat(port, model: model, key: "row1121-dense-cold8", messages: messages(turns: 8))
    let densePeak = Memory.peakMemory

    // The direct forwards are bitwise equal, so the served replies must be too.
    let bound = direct.floor
    record["bound"] = bound

    // 2. Paged load of the same weights.
    var profile = NativeLoadProfile(context: .tokens(4096))
    profile.pagedKVCache = true
    _ = try await host.load(model, profile: profile)
    let loadedStatus = await host.status().model
    #expect(loadedStatus?.pagedKVCache == true)
    #expect(await host.promptCacheStats().cacheMode == NativePagedSpeculationQualification.cacheMode)
    Memory.peakMemory = 0
    started = Date()
    let paged = try await chat(port, model: model, key: "row1121-paged", messages: messages(turns: 1))
    let pagedSeconds = Date().timeIntervalSince(started)
    #expect(paged.status == 200 && paged.cached == 0)
    let denseDistance = logprobDistance(dense, paged)
    print("row1121 numerics: dense \(dense.tokens.count) tokens, paged \(paged.tokens.count); text equal \(dense.text == paged.text); max |Δlogprob| \(denseDistance)")
    #expect(dense.prompt == paged.prompt && dense.prompt > 600)
    let divergence = firstDivergence(dense, paged)
    #expect(withinNoise(dense, paged, distance: denseDistance, bound: bound),
      "paged logprobs stay within the measured attention-arithmetic bound; any greedy divergence is a near-tie")
    record["numerics"] = ["promptTokens": paged.prompt, "generatedTokens": paged.tokens.count,
      "textEqual": dense.text == paged.text, "tokensEqual": dense.tokens == paged.tokens,
      "maxAbsLogprobDifference": denseDistance, "comparedPositions": comparedPositions(dense, paged),
      "firstDivergence": divergence ?? -1, "referenceMarginAtDivergence": divergence.flatMap { margin(dense, at: $0) } ?? -1,
      "denseText": dense.text, "text": paged.text,
      "coldRequestSeconds": ["dense": denseSeconds, "paged": pagedSeconds]]

    // Pages are bounded: each layer holds ceil(tokens / 16) pages for its kept prompt.
    let kept = try #require(await pages(host, "row1121-paged"))
    let perLayer = (kept.tokens + LabPagedKVCache.pageSize - 1) / LabPagedKVCache.pageSize
    let keptPages = try #require(kept.pages)
    #expect(keptPages % perLayer == 0)
    let layers = keptPages / perLayer
    print("row1121 pages: \(kept.tokens) kept tokens, \(layers) layers x \(perLayer) pages = \(keptPages); live \(LabPagedKVCache.livePages - basePages)")
    #expect(layers == 28, "Qwen3-0.6B has 28 full-attention layers")
    #expect(LabPagedKVCache.livePages - basePages == keptPages, "between requests only the kept cache holds pages")
    record["pages"] = ["keptTokens": kept.tokens, "layers": layers, "pagesPerLayer": perLayer, "keptPages": keptPages,
      "livePagesBetweenRequests": LabPagedKVCache.livePages - basePages]

    // 3. Reuse: the next turn of the same partition reuses the kept pages and equals a cold run.
    var pagedTrace: [[String: Int]] = []
    for turns in 2...8 {
      let reply = try await chat(port, model: model, key: "row1121-paged-chat", messages: messages(turns: turns), maxTokens: 8)
      #expect(reply.status == 200)
      if turns > 2 { #expect(reply.cached > 0, "turn \(turns) reuses the kept prefix") }
      let chat = try #require(await pages(host, "row1121-paged-chat"))
      #expect(chat.pages == layers * ((chat.tokens + 15) / 16), "kept pages track the kept tokens exactly")
      pagedTrace.append(["turns": turns, "promptTokens": reply.prompt, "cachedTokens": reply.cached,
        "keptPages": chat.pages ?? 0, "livePages": LabPagedKVCache.livePages - basePages,
        "activeBytes": Memory.activeMemory, "cacheBytes": Memory.cacheMemory, "peakBytes": Memory.peakMemory])
    }
    let warm8 = try await chat(port, model: model, key: "row1121-paged-chat", messages: messages(turns: 8))
    let cold8 = try await chat(port, model: model, key: "row1121-paged-cold8", messages: messages(turns: 8))
    #expect(warm8.cached > 0 && cold8.cached == 0)
    let reuseDistance = logprobDistance(warm8, cold8)
    let denseLongDistance = logprobDistance(denseChat8, cold8)
    print("row1121 reuse: warm cached \(warm8.cached)/\(warm8.prompt); warm==cold tokens \(warm8.tokens == cold8.tokens) max |Δ| \(reuseDistance); paged vs dense long max |Δ| \(denseLongDistance)")
    #expect(warm8.tokens == cold8.tokens && reuseDistance < 0.05)
    #expect(withinNoise(denseChat8, cold8, distance: denseLongDistance, bound: bound))
    record["peakBytes"] = ["denseAfterBaseline": densePeak, "pagedAfterChat": Memory.peakMemory]
    record["reuse"] = ["promptTokens": warm8.prompt, "cachedTokens": warm8.cached, "warmEqualsColdTokens": warm8.tokens == cold8.tokens,
      "warmVsColdMaxAbsLogprobDifference": reuseDistance, "pagedVsDenseLongTokensEqual": denseChat8.tokens == cold8.tokens,
      "pagedVsDenseLongFirstDivergence": firstDivergence(denseChat8, cold8) ?? -1,
      "pagedVsDenseLongMaxAbsLogprobDifference": denseLongDistance]
    record["fragmentationTrace"] = ["dense": denseTrace, "paged": pagedTrace]

    // 4. Per-owner cleanup: clearing one partition releases exactly its pages.
    let owners = ["row1121-owner-a", "row1121-owner-b"]
    for owner in owners { #expect(try await chat(port, model: model, key: owner, messages: messages(turns: 2)).status == 200) }
    let a = try #require(await pages(host, owners[0])?.pages)
    let b = try #require(await pages(host, owners[1])?.pages)
    let liveBefore = LabPagedKVCache.livePages - basePages
    #expect(liveBefore == (await retainedPages(host)))
    _ = try await host.clearPromptCache(PromptCachePartition(key: owners[0], salt: nil))
    let liveAfter = LabPagedKVCache.livePages - basePages
    #expect(await pages(host, owners[0]) == nil)
    #expect(await pages(host, owners[1])?.pages == b, "another owner's pages are untouched")
    #expect(liveBefore - liveAfter == a, "clearing an owner releases exactly its pages")
    print("row1121 owners: A \(a) B \(b) pages; live \(liveBefore) -> \(liveAfter)")
    record["perOwnerCleanup"] = ["ownerAPages": a, "ownerBPages": b, "liveBefore": liveBefore, "liveAfterClearA": liveAfter]

    // 5. Saved slot round trip: flattened to the portable layout, restored into pages.
    let slot = "row1121-\(UUID().uuidString.prefix(8).lowercased())"
    let saved = try await host.saveCacheSlot(slot, partition: PromptCachePartition(key: owners[1], salt: nil))
    _ = try await host.clearPromptCache(PromptCachePartition(key: owners[1], salt: nil))
    #expect(await pages(host, owners[1]) == nil)
    let restoredTokens = try await host.restoreCacheSlot(slot, partition: PromptCachePartition(key: owners[1], salt: nil))
    #expect(await pages(host, owners[1])?.pages == b, "the restored slot is paged again")
    let afterRestore = try await chat(port, model: model, key: owners[1], messages: messages(turns: 2))
    let coldOwner = try await chat(port, model: model, key: "row1121-owner-b-cold", messages: messages(turns: 2))
    #expect(afterRestore.cached > 0 && afterRestore.tokens == coldOwner.tokens)
    try? await host.eraseCacheSlot(slot)
    record["slot"] = ["savedBytes": saved.bytes, "restoredTokens": restoredTokens, "restoredPages": b,
      "cachedAfterRestore": afterRestore.cached, "equalsCold": afterRestore.tokens == coldOwner.tokens,
      "maxAbsLogprobDifference": logprobDistance(afterRestore, coldOwner)]

    // 6. Pressure: the governor refuses the next turn; idle owners' pages are reclaimed, the refused
    // request keeps nothing, and the engine serves the same answer once memory returns.
    let retainedBeforePressure = LabPagedKVCache.livePages - basePages
    #expect(retainedBeforePressure > 0)
    governor.configureWiredLimit(bytes: governor.reservedBytes)
    let refused = try await chat(port, model: model, key: "row1121-pressure", messages: messages(turns: 3))
    let liveUnderPressure = LabPagedKVCache.livePages - basePages
    print("row1121 pressure: status \(refused.status); live pages \(retainedBeforePressure) -> \(liveUnderPressure)")
    #expect(refused.status == 503 || refused.status == 507 || refused.status == 429)
    #expect(liveUnderPressure == 0, "idle partitions were reclaimed and the refused request holds no pages")
    #expect(await pages(host, "row1121-pressure") == nil)
    governor.configureWiredLimit(bytes: nil)
    let recovered = try await chat(port, model: model, key: "row1121-pressure", messages: messages(turns: 1))
    #expect(recovered.status == 200 && recovered.tokens == paged.tokens)
    record["pressure"] = ["refusedStatus": refused.status, "livePagesBefore": retainedBeforePressure,
      "livePagesUnderPressure": liveUnderPressure, "recoveredTokensEqual": recovered.tokens == paged.tokens]

    // 7. Unload releases every page.
    _ = try await host.unload()
    #expect(LabPagedKVCache.livePages == basePages, "unload releases every page")
    record["livePagesAfterUnload"] = LabPagedKVCache.livePages - basePages
    await host.shutdown()

    if let receipt = Self.receipt {
      let data = try JSONSerialization.data(withJSONObject: record, options: [.prettyPrinted, .sortedKeys])
      try data.write(to: URL(fileURLWithPath: receipt))
    }
  }
}
