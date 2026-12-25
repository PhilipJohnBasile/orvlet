// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Row 1450 with a real cached MLX model through the authenticated HTTP route
/// (specs/orvlet-engine-phase-admission-row-1450.md). Caps are the governor's approved wired limit,
/// set from the engine's own priced candidates; no constant is calibrated here.
@Suite(.serialized) struct MLXPhaseAdmissionRow1450ModelTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "7", count: 64)
  static let repository = "mlx-community/Qwen3-0.6B-4bit"
  /// Fixed text of roughly 3,600 tokens, so 2048, 1024 and 512 are distinct prefill chunks.
  static let document = (1...300).map { "Item \($0) is a quiet blue stone resting near the river bank." }
    .joined(separator: " ")
  static let question = "What color is item 7? Answer with one word."
  /// Two bf16 logit quanta at this model's logit scale. Chunked fp16/bf16 prefill is not
  /// bit-identical across chunk sizes; a flip is accepted only at a reference near tie.
  static let nearTieNats = 0.5

  private struct Run: @unchecked Sendable {  // immutable decoded reply
    let status: Int
    let text: String
    let cached: Int
    let json: [String: Any]
    let retryAfter: String?
    /// Per generated token: the chosen token, its log probability and the top alternatives.
    var tokens: [(token: String, logprob: Double, top: [(String, Double)])] {
      let choice = (json["choices"] as? [[String: Any]])?.first
      let content = ((choice?["logprobs"] as? [String: Any])?["content"] as? [[String: Any]]) ?? []
      return content.map { item in
        let top = ((item["top_logprobs"] as? [[String: Any]]) ?? []).map {
          ($0["token"] as? String ?? "", $0["logprob"] as? Double ?? -.infinity)
        }
        return (item["token"] as? String ?? "", item["logprob"] as? Double ?? -.infinity, top)
      }
    }
  }

  /// Where two greedy runs first choose different tokens, and the reference's top-two margin there.
  private func divergence(_ reference: Run, _ other: Run) -> (index: Int, margin: Double, drift: Double)? {
    let a = reference.tokens, b = other.tokens
    var drift = 0.0
    for index in 0..<min(a.count, b.count) {
      if a[index].token != b[index].token {
        let top = a[index].top.map(\.1).sorted(by: >)
        return (index, top.count > 1 ? top[0] - top[1] : .infinity, drift)
      }
      drift = max(drift, abs(a[index].logprob - b[index].logprob))
    }
    return nil
  }

  private func chat(_ port: UInt16, model: String, key: String, document: String = Self.document,
    question: String = Self.question, maxTokens: Int = 8) async throws -> Run {
    var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
    request.httpMethod = "POST"
    request.timeoutInterval = 300
    request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: [
      "model": model, "temperature": 0, "max_tokens": maxTokens, "prompt_cache_key": key,
      "logprobs": true, "top_logprobs": 3,
      "messages": [["role": "system", "content": document], ["role": "user", "content": question]],
    ])
    let session = URLSession(configuration: .ephemeral)
    defer { session.finishTasksAndInvalidate() }
    let (data, response) = try await session.data(for: request)
    let http = response as? HTTPURLResponse
    let json = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    let message = ((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
    let cached = ((json["usage"] as? [String: Any])?["prompt_tokens_details"] as? [String: Any])?["cached_tokens"] as? Int ?? -1
    // Qwen3 may answer inside its reasoning first; both parts are the temperature-0 target output.
    let text = (message["reasoning_content"] as? String ?? "") + "|" + (message["content"] as? String ?? "")
    return Run(status: http?.statusCode ?? 0, text: text, cached: cached, json: json,
      retryAfter: http?.value(forHTTPHeaderField: "Retry-After"))
  }

  private func stats(_ port: UInt16) async throws -> [String: Any] {
    let reply = try await http(port, "GET", path: "/v1/cache/stats", token: Self.token)
    return (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
  }

  private func waitIdle(_ engine: NativeMLXEngine) async throws {
    for _ in 0..<600 {
      if await !engine.status().busy { return }
      try await Task.sleep(nanoseconds: 50_000_000)
    }
    Issue.record("The engine did not become idle.")
  }

  @Test func realModelPricesPhasesChoosesChunksReclaimsIdleCacheAndRefusesBeforeWork() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: row 1450 real-model admission needs ORVLET_ENGINE_TEST_MODEL_HOME")
      return
    }
    let state = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-row1450-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: state) }
    var options = EngineOptions()
    options.home = home
    options.promptReuse = true
    options.stateDirectory = state.path
    options.idleUnloadSeconds = 0
    // Deterministic admission: only the configured cap and the governor's own reservations count.
    let governor = EngineGovernor(observeSystem: false, systemAvailable: { nil })
    let host = EngineModelHost(governor: governor, options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    do {
      let id = try #require(await host.models().first {
        $0.id == Self.repository || $0.id.hasPrefix(Self.repository + "/")
      }?.id, "\(Self.repository) must be in the supplied model home")
      // An explicit 2048 ceiling: memory pressure may lower it to 1024 and 512, never raise it.
      _ = try await host.load(id, profile: NativeLoadProfile(context: .tokens(8192), prefillChunk: 2048))
      let engine = try #require(await host.engineForModel(id))
      let port = UInt16(try #require(server.endpoint?.port))
      let resident = governor.reservedBytes
      print("[1450] model \(id); resident reservation \(resident) bytes")

      // 1. No memory cap: the explicit ceiling is admitted from three distinct priced phases.
      Memory.clearCache()
      var activeBefore = Memory.activeMemory
      Memory.peakMemory = 0
      let reference = try await chat(port, model: id, key: "chunk-2048")
      var measuredPeak = Memory.peakMemory - activeBefore
      try #require(reference.status == 200, "\(reference.json)")
      let first = try #require(await engine.lastPhaseAdmission, "Qwen3 full attention must use phase pricing")
      #expect(first.candidates.map(\.chunk) == [2048, 1024, 512])
      #expect(first.selectedChunk == 2048 && !first.reclaimAttempted)
      let prices = Dictionary(uniqueKeysWithValues: first.candidates.map { ($0.chunk, $0) })
      let p2048 = try #require(prices[2048]), p1024 = try #require(prices[1024]), p512 = try #require(prices[512])
      #expect(p2048.peakBytes > p1024.peakBytes && p1024.peakBytes > p512.peakBytes)
      #expect(prices.values.allSatisfy { $0.peakBytes >= max($0.prefillBytes, $0.decodeBytes) })
      #expect(measuredPeak > 0 && UInt64(measuredPeak) <= p2048.peakBytes,
        "measured MLX peak \(measuredPeak) must stay within the admitted 2048 phase price \(p2048.peakBytes)")
      print("[1450] prices 2048=\(p2048.peakBytes) 1024=\(p1024.peakBytes) 512=\(p512.peakBytes); 2048 measured peak +\(measuredPeak); answer \(reference.text.debugDescription)")
      var peaks: [Int: Int] = [2048: measuredPeak]

      // 2. A real approved cap that fits only the smaller phase chooses it, with unchanged output.
      for price in [p1024, p512] {
        let before = governor.reservedBytes
        governor.configureWiredLimit(bytes: before + price.peakBytes)
        Memory.clearCache()
        activeBefore = Memory.activeMemory
        Memory.peakMemory = 0
        let run = try await chat(port, model: id, key: "chunk-\(price.chunk)")
        measuredPeak = Memory.peakMemory - activeBefore
        try #require(run.status == 200, "\(run.json)")
        let receipt = try #require(await engine.lastPhaseAdmission)
        #expect(receipt.selectedChunk == price.chunk && !receipt.reclaimAttempted)
        #expect(receipt.candidates == first.candidates, "the same prompt prices the same phases")
        #expect(run.cached == 0)
        if run.text != reference.text {
          let split = try #require(divergence(reference, run), "differing text must differ in tokens")
          print("[1450] chunk \(price.chunk) diverges at token \(split.index): reference top-two margin \(split.margin) nats; shared-prefix logprob drift \(split.drift)")
          print("[1450]   reference \(reference.tokens.map { ($0.token, $0.logprob, $0.top) })")
          print("[1450]   chunk \(price.chunk) \(run.tokens.map { ($0.token, $0.logprob, $0.top) })")
          #expect(split.margin <= Self.nearTieNats && split.drift <= Self.nearTieNats,
            "chunk \(price.chunk) changed a greedy token that was not a near tie")
        }
        #expect(governor.reservedBytes <= governor.wiredBudgetBytes, "the kept cache stays inside the approved cap")
        #expect(measuredPeak > 0 && UInt64(measuredPeak) <= price.peakBytes,
          "measured MLX peak \(measuredPeak) must stay within the admitted \(price.chunk) price \(price.peakBytes)")
        peaks[price.chunk] = measuredPeak
        print("[1450] cap \(before + price.peakBytes): chunk \(price.chunk), measured peak +\(measuredPeak), answer \(run.text.debugDescription)")
      }
      #expect(try #require(peaks[512]) < (try #require(peaks[2048])), "the smaller chunk must lower the real MLX peak")
      governor.configureWiredLimit(bytes: nil)

      // 3. Idle reclamation: the incoming partition keeps its cache; the other completed entries go.
      let warm = try await chat(port, model: id, key: "incoming")
      try #require(warm.status == 200)
      #expect(try await stats(port)["entries"] as? Int == 4)
      let held = governor.reservedBytes
      governor.configureWiredLimit(bytes: held + p512.peakBytes - 1)
      let reclaimed = try await chat(port, model: id, key: "incoming")
      try #require(reclaimed.status == 200, "\(reclaimed.json)")
      let reclaimReceipt = try #require(await engine.lastPhaseAdmission)
      #expect(reclaimReceipt.reclaimAttempted && reclaimReceipt.reclaimedEntries == 3)
      #expect(reclaimReceipt.reclaimedTokens > 3 * 3_000)
      #expect(reclaimReceipt.selectedChunk != nil)
      #expect(reclaimed.cached > 3_000, "the incoming partition's own cache survives reclamation: \(reclaimed.cached)")
      #expect(reclaimed.text == reference.text)
      #expect(try await stats(port)["entries"] as? Int == 1)
      #expect(governor.reservedBytes <= governor.wiredBudgetBytes)
      print("[1450] reclaimed \(reclaimReceipt.reclaimedEntries) idle entries (\(reclaimReceipt.reclaimedTokens) tokens); chose \(reclaimReceipt.selectedChunk ?? 0); incoming reused \(reclaimed.cached)")

      // 4. Refusal before work: even after reclaiming every idle entry, the smallest phase is one byte short.
      governor.configureWiredLimit(bytes: resident + p512.peakBytes - 1)
      let responses = await engine.status().responses
      let statsBefore = try await stats(port)
      let refused = try await chat(port, model: id, key: "refused")
      #expect(refused.status == 503 && refused.retryAfter == "30", "\(refused.json)")
      #expect((refused.json["error"] as? [String: Any]) != nil && refused.json["choices"] == nil)
      let refusal = try #require(await engine.lastPhaseAdmission)
      #expect(refusal.selectedChunk == nil && refusal.reclaimAttempted && refusal.reclaimedEntries == 1)
      #expect(await engine.status().responses == responses, "a refused turn completes no generation")
      let statsAfter = try await stats(port)
      #expect(statsAfter["hits"] as? Int == statsBefore["hits"] as? Int
        && statsAfter["misses"] as? Int == statsBefore["misses"] as? Int, "a refused turn never reached the cache lookup")
      #expect(governor.reservedBytes == resident, "nothing of the refused turn stays reserved")
      print("[1450] refused at cap \(resident + p512.peakBytes - 1): 503 Retry-After \(refused.retryAfter ?? "nil"); reclaimed \(refusal.reclaimedEntries)")
      governor.configureWiredLimit(bytes: nil)

      // 5. Cancellation mid-decode releases the phase reservation and the next request is unchanged.
      var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/chat/completions")!)
      request.httpMethod = "POST"
      request.timeoutInterval = 300
      request.setValue("Bearer \(Self.token)", forHTTPHeaderField: "Authorization")
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONSerialization.data(withJSONObject: [
        "model": id, "temperature": 0, "max_tokens": 1500, "stream": true, "prompt_cache_key": "cancelled",
        "messages": [["role": "system", "content": Self.document],
          ["role": "user", "content": "Repeat every item sentence from the document, one per line, in order."]],
      ])
      let beforeCancel = governor.reservedBytes
      let session = URLSession(configuration: .ephemeral)
      let (bytes, streamResponse) = try await session.bytes(for: request)
      #expect((streamResponse as? HTTPURLResponse)?.statusCode == 200)
      var deltas = 0
      for try await line in bytes.lines where line.hasPrefix("data: ") && line.contains("content\":") {
        deltas += 1
        if deltas >= 3 { break }
      }
      #expect(await engine.status().busy, "the turn is still decoding when the client leaves")
      #expect(governor.reservedBytes > beforeCancel, "the live turn holds its phase reservation")
      bytes.task.cancel()
      session.invalidateAndCancel()
      try await waitIdle(engine)
      let cancelReceipt = try #require(await engine.lastPhaseAdmission)
      #expect(cancelReceipt.selectedChunk == 2048)
      #expect(governor.reservedBytes == beforeCancel, "cancellation released the turn and kept no partial cache")
      let after = try await chat(port, model: id, key: "after-cancel")
      #expect(after.status == 200 && after.text == reference.text)
      print("[1450] cancelled after \(deltas) deltas; reservation back to \(beforeCancel) before the follow-up; follow-up \(after.text.debugDescription)")
      await host.shutdown()
    } catch {
      await host.shutdown()
      throw error
    }
  }

  /// A request that must reclaim idle cache while another request is live never disturbs the
  /// live turn: it is admitted after that turn, reclaims only completed entries and both answers
  /// match their uncontested references.
  @Test func reclamationLeavesALiveRequestUntouched() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: row 1450 live-request isolation needs ORVLET_ENGINE_TEST_MODEL_HOME")
      return
    }
    var options = EngineOptions()
    options.home = home
    options.promptReuse = true
    options.idleUnloadSeconds = 0
    let governor = EngineGovernor(observeSystem: false, systemAvailable: { nil })
    let host = EngineModelHost(governor: governor, options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    do {
      let id = try #require(await host.models().first {
        $0.id == Self.repository || $0.id.hasPrefix(Self.repository + "/")
      }?.id)
      // An explicit 2048 ceiling: memory pressure may lower it to 1024 and 512, never raise it.
      _ = try await host.load(id, profile: NativeLoadProfile(context: .tokens(8192), prefillChunk: 2048))
      let engine = try #require(await host.engineForModel(id))
      let port = UInt16(try #require(server.endpoint?.port))
      let resident = governor.reservedBytes
      let liveQuestion = "List items 1 to 6 with their color, one per line."
      let reference = try await chat(port, model: id, key: "live-reference", question: liveQuestion, maxTokens: 64)
      try #require(reference.status == 200)
      let otherReference = try await chat(port, model: id, key: "idle")
      try #require(otherReference.status == 200)
      // The contender sends the same prompt as this entry, so these are its prices.
      let prices = try #require(await engine.lastPhaseAdmission)
      let p2048 = try #require(prices.candidates.first { $0.chunk == 2048 })
      #expect(try await stats(port)["entries"] as? Int == 2)

      let live = Task { try await chat(port, model: id, key: "live", question: liveQuestion, maxTokens: 64) }
      for _ in 0..<400 where await !engine.status().busy { try await Task.sleep(nanoseconds: 5_000_000) }
      #expect(await engine.status().busy, "the live request is running")
      // Only after every idle entry is reclaimed does the 2048 phase fit beside the resident model.
      governor.configureWiredLimit(bytes: resident + p2048.peakBytes)
      let contender = Task { try await chat(port, model: id, key: "contender") }
      let liveRun = try await live.value
      let contenderRun = try await contender.value
      let receipt = try #require(await engine.lastPhaseAdmission)
      governor.configureWiredLimit(bytes: nil)

      #expect(liveRun.status == 200 && liveRun.text == reference.text, "the live turn kept its own output")
      #expect(contenderRun.status == 200 && contenderRun.text == otherReference.text)
      #expect(receipt.reclaimAttempted && receipt.reclaimedEntries == 3 && receipt.selectedChunk == 2048,
        "the contender reclaimed the two older entries and the finished live entry: \(receipt)")
      #expect(try await stats(port)["entries"] as? Int == 1)
      print("[1450-live] live answer unchanged (\(liveRun.text.count) chars); contender reclaimed \(receipt.reclaimedEntries) entries and chose \(receipt.selectedChunk ?? 0)")
      await host.shutdown()
    } catch {
      await host.shutdown()
      throw error
    }
  }

  /// Uncapped requests keep the default 512 chunk and its exact output; only memory pressure lowers
  /// the chunk, and only then may a near-tied greedy token differ.
  @Test func uncappedRequestsKeepTheDefault512OutputAndOnlyPressureLowersTheChunk() async throws {
    guard let home = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] else {
      print("skipped: row 1450 real-model output comparison needs ORVLET_ENGINE_TEST_MODEL_HOME")
      return
    }
    var options = EngineOptions()
    options.home = home
    options.promptReuse = true
    options.idleUnloadSeconds = 0
    let governor = EngineGovernor(observeSystem: false, systemAvailable: { nil })
    let host = EngineModelHost(governor: governor, options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    do {
      let id = try #require(await host.models().first {
        $0.id == Self.repository || $0.id.hasPrefix(Self.repository + "/")
      }?.id)
      let port = UInt16(try #require(server.endpoint?.port))
      let documents: [(String, String)] = [
        ((1...260).map { "Station \($0) records a temperature of \($0 % 37) degrees at noon." }.joined(separator: " "),
          "Summarize what the stations record in two sentences."),
        ((1...240).map { "Rule \($0): every package numbered \($0) ships from warehouse \(($0 * 7) % 11)." }.joined(separator: " "),
          "Which warehouse ships package 42, and why?"),
        (Self.document, "Describe item 120 and item 121 in one sentence."),
      ]
      // Uncapped default load: no prefillChunk.
      _ = try await host.load(id, profile: NativeLoadProfile(context: .tokens(8192)))
      var engine = try #require(await host.engineForModel(id))
      var uncapped: [Run] = []
      for (number, item) in documents.enumerated() {
        let run = try await chat(port, model: id, key: "uncapped-\(number)", document: item.0, question: item.1, maxTokens: 24)
        try #require(run.status == 200, "\(run.json)")
        let receipt = try #require(await engine.lastPhaseAdmission)
        #expect(receipt.selectedChunk == 512 && receipt.candidates.map(\.chunk) == [512, 256, 128],
          "the uncapped default is 512 and pressure may only go down: \(receipt.candidates.map(\.chunk))")
        uncapped.append(run)
      }
      // Baseline: the same documents with an explicit 512-token prefill.
      _ = try await host.load(id, profile: NativeLoadProfile(context: .tokens(8192), prefillChunk: 512))
      engine = try #require(await host.engineForModel(id))
      var flips: [(document: Int, chunk: Int, index: Int, margin: Double, drift: Double)] = []
      for (number, item) in documents.enumerated() {
        governor.configureWiredLimit(bytes: nil)
        let baseline = try await chat(port, model: id, key: "baseline-\(number)", document: item.0, question: item.1, maxTokens: 24)
        try #require(baseline.status == 200, "\(baseline.json)")
        #expect(uncapped[number].text == baseline.text, "document \(number): uncapped output must equal the 512 baseline")
        #expect(uncapped[number].tokens.map(\.token) == baseline.tokens.map(\.token))
        #expect(zip(uncapped[number].tokens, baseline.tokens).allSatisfy { $0.logprob == $1.logprob },
          "document \(number): identical log probabilities, not merely bounded drift")
        // Under memory pressure only: a lowered chunk may flip a near-tied greedy token.
        let receipt = try #require(await engine.lastPhaseAdmission)
        for price in receipt.candidates.dropFirst() {
          governor.configureWiredLimit(bytes: governor.reservedBytes + price.peakBytes)
          let run = try await chat(port, model: id, key: "pressure-\(number)-\(price.chunk)", document: item.0,
            question: item.1, maxTokens: 24)
          try #require(run.status == 200, "\(run.json)")
          #expect(await engine.lastPhaseAdmission?.selectedChunk == price.chunk)
          if let split = divergence(baseline, run) {
            flips.append((number, price.chunk, split.index, split.margin, split.drift))
            #expect(split.margin <= Self.nearTieNats && split.drift <= Self.nearTieNats,
              "document \(number) chunk \(price.chunk) flipped a non-tied token at \(split.index)")
          }
        }
        print("[1450-equivalence] document \(number): 512 answer \(baseline.text.prefix(120).debugDescription)")
      }
      governor.configureWiredLimit(bytes: nil)
      print("[1450-equivalence] uncapped == 512 baseline for \(documents.count) documents; pressure-only flips \(flips)")
      await host.shutdown()
    } catch {
      await host.shutdown()
      throw error
    }
  }
}
