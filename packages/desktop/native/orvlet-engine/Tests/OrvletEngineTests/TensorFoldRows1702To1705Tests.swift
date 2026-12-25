// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct TensorFoldRows1702To1705Tests {
  init() { MetalLibraryAnchor.register }

  @Test func row1702RecallStoreDeduplicatesPersistsAndProposesVerifiedContinuations() throws {
    let id1 = NativeRecallTokenizerIdentity.compute(vocabulary: ["<a>", "<b>", "<c>"], modelID: "qwen3")
    let id2 = NativeRecallTokenizerIdentity.compute(vocabulary: ["<x>", "<y>"], modelID: "other")
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("recall-1702-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let store = try NativeRecallStoreRow1702(identity: id1, directory: tempDir, recallGib: 1, chunkTokens: 128)
    let mode = { (url: URL) in ((try? FileManager.default.attributesOfItem(atPath: url.path))?[.posixPermissions] as? Int) ?? -1 }
    #expect(mode(tempDir) == 0o700)
    #expect(mode(tempDir.appendingPathComponent("identity.json")) == 0o600)
    // A directory recorded for another tokenizer is refused.
    #expect(throws: CoreFailure.self) { _ = try NativeRecallStoreRow1702(identity: id2, directory: tempDir) }

    // Free-disk floor (< 4 GiB) pauses writes
    let seq = (0 ..< 160).map { Int32(($0 * 5 + 1) % 53) }
    #expect(store.recordTurn(prompt: Array(seq.prefix(32)), reply: Array(seq.dropFirst(32)), freeDiskBytes: 2 << 30) == 0)
    #expect(store.recordTurn(prompt: Array(seq.prefix(32)), reply: Array(seq.dropFirst(32)), freeDiskBytes: 8 << 30) == 160)
    // A repeated run of 128 or more ids is not stored again; a new tail is.
    #expect(store.recordTurn(prompt: Array(seq.prefix(32)), reply: Array(seq.dropFirst(32))) == 0)
    #expect(store.recordTurn(prompt: Array(seq.prefix(140)), reply: [900, 901, 902]) == 3)
    #expect(store.tokenCount == 163)
    // Append-only 128-id chunks with owner-only modes.
    let chunk0 = tempDir.appendingPathComponent("chunk-00000000.bin"), chunk1 = tempDir.appendingPathComponent("chunk-00000001.bin")
    #expect(mode(chunk0) == 0o600 && mode(chunk1) == 0o600)
    #expect((try? Data(contentsOf: chunk0).count) == 128 * 4)

    let prop = try #require(store.propose(streamID: "s1", round: 1, context: Array(seq.prefix(32)), maxDraft: 6))
    #expect(prop.draft == Array(seq[32 ..< 38]))
    #expect(prop.matchLength >= 16)
    store.observe(streamID: "s1", round: 1, band: prop.band, proposed: 6, accepted: 6, probing: prop.probing)
    // Zero accepted tokens triggers the 4-round quiet window on that stream
    store.observe(streamID: "s1", round: 2, band: prop.band, proposed: 6, accepted: 0, probing: true)
    #expect(store.probeEvery == 64)
    #expect(store.propose(streamID: "s1", round: 3, context: Array(seq.prefix(32)), maxDraft: 6) == nil)
    #expect(store.propose(streamID: "s1", round: 5, context: Array(seq.prefix(32)), maxDraft: 6) == nil)
    #expect(store.propose(streamID: "s1", round: 6, context: Array(seq.prefix(32)), maxDraft: 6) != nil)
    store.observe(streamID: "s1", round: 6, band: prop.band, proposed: 6, accepted: 4, probing: true)
    #expect(store.probeEvery == 32)

    // Restart: a new store over the same directory reads the persisted ids back.
    let reopened = try NativeRecallStoreRow1702(identity: id1, directory: tempDir, recallGib: 1, chunkTokens: 128)
    #expect(reopened.tokenCount == 163)
    #expect(reopened.propose(streamID: "s2", round: 1, context: Array(seq.prefix(32)), maxDraft: 4)?.draft == Array(seq[32 ..< 36]))

    // The GiB cap evicts the oldest chunk file.
    let capped = try NativeRecallStoreRow1702(identity: id1, directory: tempDir.appendingPathComponent("capped"),
      recallGib: Double(256 * 4) / Double(1 << 30), chunkTokens: 128)
    capped.recordTurn(prompt: (0 ..< 300).map { Int32($0) }, reply: [])
    #expect(capped.chunkCount == 2)
    #expect(capped.tokenCount == 172)
    #expect(!FileManager.default.fileExists(atPath: tempDir.appendingPathComponent("capped/chunk-00000000.bin").path))

    // Read-only store refuses DELETE / clear with conflict
    let roStore = try NativeRecallStoreRow1702(identity: id1, readOnly: true, directory: tempDir)
    #expect(roStore.recordTurn(prompt: [1, 2], reply: [3, 4]) == 0)
    #expect(throws: CoreFailure.self) { try roStore.clear() }

    try store.clear()
    #expect(store.tokenCount == 0)
    #expect(!FileManager.default.fileExists(atPath: chunk0.path))
  }

  @Test func row1702RecallServiceIsOptInAndPartitionsByTokenizer() throws {
    var options = EngineOptions()
    #expect(try NativeRecallConfigurationRow1702.parse(arguments: ["orvlet-engine"], options: options) == nil)
    #expect(throws: CoreFailure.self) { _ = try NativeRecallConfigurationRow1702.parse(arguments: ["e", "--recall-gib", "1"], options: options) }
    #expect(throws: CoreFailure.self) { _ = try NativeRecallConfigurationRow1702.parse(arguments: ["e", "--recall", "--recall-gib", "0"], options: options) }
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("recall-svc-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let parsed = try #require(try NativeRecallConfigurationRow1702.parse(
      arguments: ["e", "--recall", "--recall-dir", root.path, "--recall-gib", "0.5"], options: options))
    #expect(parsed.directory?.path == root.standardizedFileURL.path && parsed.gib == 0.5 && !parsed.readOnly)
    options.stateDirectory = root.path
    #expect(try NativeRecallConfigurationRow1702.parse(arguments: ["e", "--recall-read-only"], options: options)?.readOnly == true)
    options.recall = true
    #expect(try NativeRecallConfigurationRow1702.parse(arguments: ["e"], options: options)?.directory?.lastPathComponent == "recall")

    let service = try NativeRecallServiceRow1702(parsed, chunkTokens: 64)
    let qwen = NativeRecallTokenizerIdentity.compute(vocabulary: ["a", "b"], modelID: "qwen3")
    let gemma = NativeRecallTokenizerIdentity.compute(vocabulary: ["x", "y", "z"], modelID: "gemma")
    let first = try #require(service.store(for: qwen))
    service.record(first, prompt: (0 ..< 40).map(Int32.init), resumedPrefix: 0, reply: [1, 2, 3])
    // A second model with a different tokenizer gets its own partition and never fails.
    let second = try #require(service.store(for: gemma))
    #expect(second !== first)
    #expect(second.tokenCount == 0)
    #expect(service.store(for: qwen) === first)
    let status = service.statusJSON()
    #expect(status["enabled"] as? Bool == true)
    #expect(status["tokenCount"] as? Int == 43)
    #expect((status["partitions"] as? [[String: Any]])?.count == 2)
    // A partition directory recorded for another tokenizer is refused for that partition only.
    let bad = root.appendingPathComponent("tokenizer-" + String(gemma.vocabDigest.prefix(16)))
    try JSONEncoder().encode(qwen).write(to: bad.appendingPathComponent("identity.json"))
    let restarted = try NativeRecallServiceRow1702(parsed)
    // Persisted partitions are attached at start, before any request.
    #expect(restarted.statusJSON()["tokenCount"] as? Int == 43)
    #expect(restarted.store(for: gemma) == nil)
    #expect(restarted.store(for: qwen)?.tokenCount == 43)
    #expect(((restarted.statusJSON()["refusedPartitions"] as? [[String: Any]])?.count ?? 0) >= 1)
    try service.clear()
    #expect(service.statusJSON()["tokenCount"] as? Int == 0)
    let readOnly = try NativeRecallServiceRow1702(NativeRecallConfigurationRow1702(directory: root, readOnly: true))
    #expect(throws: CoreFailure.self) { try readOnly.clear() }
  }

  @Test func row1703LongReasoningLoopIndexFiresAtExact1024Repeat() {
    let index = NativeReasoningLongLoopIndexRow1703()
    let prefix = (0..<20).map { 1000 + $0 }
    let passage = (0..<36).map { 2000 + $0 }
    var tokens = prefix
    var firedAt: Int?
    var firedPeriod: Int?
    while tokens.count < 1200 {
      tokens.append(passage[(tokens.count - prefix.count) % passage.count])
      if let p = index.observeAndCheck(tokens, endExclusive: tokens.count) {
        firedAt = tokens.count
        firedPeriod = p
        break
      }
    }
    #expect(firedPeriod == 36)
    #expect(firedAt == 20 + 1024 + 36)

    // Short periodic cycle (period 1..8 repeating >= 4x) also triggers loopGuard inside thinking
    let shortProc = NativeReasoningBudgetLoopProcessorRow1703(
      thinkingBudget: nil, loopGuard: true, forcedCloseTokens: [99], startsInsideThinking: true)
    for tok in [10, 20, 10, 20, 10, 20, 10, 20] { shortProc.observe(tok) }
    #expect(shortProc.closedBy == "loop_guard")

    // Outside thinking, loopGuard never triggers
    let outsideProc = NativeReasoningBudgetLoopProcessorRow1703(
      thinkingBudget: nil, loopGuard: true, forcedCloseTokens: [99], startsInsideThinking: false)
    for tok in [10, 20, 10, 20, 10, 20, 10, 20] { outsideProc.observe(tok) }
    #expect(outsideProc.closedBy == nil)

    // Verify MLX LogitProcessor forces closing tokens when thinkingBudget is reached
    let processor = NativeReasoningBudgetLoopProcessorRow1703(
      thinkingBudget: 3, loopGuard: true, forcedCloseTokens: [7, 8], startsInsideThinking: true)
    processor.observe(1); processor.observe(2); processor.observe(3)
    #expect(processor.closedBy == "thinking_budget")
    let masked = processor.process(logits: MLXArray([Float](repeating: 0, count: 16), [1, 16]))
    #expect(argMax(masked, axis: -1).item(Int.self) == 7)
  }

  @Test func row3085DefaultThinkingBudgetAppliesOnlyWhenRequestStatesNone() throws {
    typealias Proc = NativeReasoningBudgetLoopProcessorRow1703
    // A per-request budget always wins; the default fills in only for a thinking start with none.
    #expect(Proc.effectiveBudget(requestBudget: nil, reserveBudget: nil, startsInsideThinking: true, defaultBudget: 8) == 8)
    #expect(Proc.effectiveBudget(requestBudget: 3, reserveBudget: nil, startsInsideThinking: true, defaultBudget: 8) == 3)
    #expect(Proc.effectiveBudget(requestBudget: nil, reserveBudget: nil, startsInsideThinking: false, defaultBudget: 8) == nil)
    #expect(Proc.effectiveBudget(requestBudget: nil, reserveBudget: nil, startsInsideThinking: true, defaultBudget: nil) == nil)
    #expect(Proc.effectiveBudget(requestBudget: 10, reserveBudget: 4, startsInsideThinking: true, defaultBudget: 8) == 4)
    #expect(Proc.effectiveBudget(requestBudget: nil, reserveBudget: 20, startsInsideThinking: true, defaultBudget: 8) == 8)

    // The default-derived budget closes thinking and forced tokens are not counted.
    let defaulted = Proc(
      thinkingBudget: Proc.effectiveBudget(requestBudget: nil, reserveBudget: nil, startsInsideThinking: true, defaultBudget: 3),
      loopGuard: false, forcedCloseTokens: [7, 8], startsInsideThinking: true)
    defaulted.observe(1); defaulted.observe(2); defaulted.observe(3)
    #expect(defaulted.closedBy == "thinking_budget")
    #expect(defaulted.modelThinkingTokens == 3)
    defaulted.observe(7); defaulted.observe(8)
    #expect(defaulted.modelThinkingTokens == 3)

    // Counting is always on: no budget at all, closing delimiter excluded.
    let counted = Proc(thinkingBudget: nil, loopGuard: false, forcedCloseTokens: [9],
      startTokens: [50], endTokens: [9], startsInsideThinking: true)
    counted.observe(11); counted.observe(12); counted.observe(9)
    #expect(counted.closedBy == nil)
    #expect(counted.modelThinkingTokens == 2)

    // Outside thinking nothing is counted or capped.
    let outside = Proc(thinkingBudget: nil, loopGuard: false, forcedCloseTokens: [9], startsInsideThinking: false)
    outside.observe(11); outside.observe(12)
    #expect(outside.modelThinkingTokens == 0)

    // The hello option must be a positive integer in range.
    var options = EngineOptions()
    #expect(options.defaultThinkingBudgetProblem == nil)
    options.defaultThinkingBudget = 512
    #expect(options.defaultThinkingBudgetProblem == nil)
    options.defaultThinkingBudget = 0
    #expect(options.defaultThinkingBudgetProblem != nil)
    options.defaultThinkingBudget = LocalAPIRequest.maximumOutputTokens + 1
    #expect(options.defaultThinkingBudgetProblem != nil)
    let hello: [String: Any] = ["type": "hello", "protocol": EngineControl.protocolVersion, "token": Self.apiToken,
      "options": ["idleUnloadSeconds": 900, "promptReuse": true, "defaultThinkingBudget": 0]]
    #expect(throws: CoreFailure.self) {
      _ = try EngineControl.parseHello(try JSONSerialization.data(withJSONObject: hello))
    }
    var goodHello = hello
    goodHello["options"] = ["idleUnloadSeconds": 900, "promptReuse": true, "defaultThinkingBudget": 256]
    #expect(try EngineControl.parseHello(try JSONSerialization.data(withJSONObject: goodHello)).options?.defaultThinkingBudget == 256)

    // OpenAI usage always carries the count for a thinking completion (row 3085).
    var completion = LocalChatCompletion(text: "4", promptTokens: 3, outputTokens: 6)
    completion.reasoningTokens = 5
    let usage = completion.openAIUsage()
    #expect(usage["model_thinking_tokens"] as? Int == 5)
    #expect((usage["completion_tokens_details"] as? [String: Any])?["reasoning_tokens"] as? Int == 5)
  }

  static let apiToken = String(repeating: "7", count: 64)
  static var modelHome: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] }

  @Test func row1702AndRow1703HTTPAndRealMLXModelVerification() async throws {
    guard let home = Self.modelHome else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME for real MLX model verification of rows 1702 & 1703")
      return
    }
    var options = EngineOptions()
    options.home = home
    // Row 3085: the engine-wide default a no-budget thinking request below must stop at.
    options.defaultThinkingBudget = 6
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    guard let model = await host.models().first(where: { $0.id.contains("Qwen3-0.6B-4bit") })?.id else {
      print("skipped: mlx-community/Qwen3-0.6B-4bit not found in \(home)")
      return
    }
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("recall-http-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.apiToken, embeddingResponder: host)
    let configuration = NativeRecallConfigurationRow1702(directory: tempDir)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    func postChat(_ body: [String: Any]) async throws -> (text: String, reasoning: String, usage: [String: Any], status: Int) {
      let reply = try await http(port, "POST", path: "/v1/chat/completions", token: Self.apiToken,
        body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
      let json = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
      let msg = ((json["choices"] as? [[String: Any]])?.first?["message"] as? [String: Any]) ?? [:]
      return (
        msg["content"] as? String ?? "",
        msg["reasoning_content"] as? String ?? "",
        json["usage"] as? [String: Any] ?? [:],
        reply.status
      )
    }

    // 1. Baseline chat completion with Recall disabled vs enabled (token-for-token equality across repeated turns)
    let promptMessages: [[String: Any]] = [
      ["role": "system", "content": "You are a deterministic coding assistant. Reply concisely with exact facts."],
      ["role": "user", "content": "Write the first five prime numbers separated by commas and nothing else."],
    ]
    server.recall = nil
    let withoutRecall = try await postChat([
      "model": model, "messages": promptMessages, "max_tokens": 16, "temperature": 0, "enable_thinking": false,
    ])
    #expect(withoutRecall.status == 200)
    #expect(!withoutRecall.text.isEmpty)

    server.recall = try NativeRecallServiceRow1702(configuration)
    let turn1 = try await postChat([
      "model": model, "messages": promptMessages, "max_tokens": 16, "temperature": 0, "enable_thinking": false,
    ])
    let recallAfterTurn1 = try await http(port, "GET", path: "/v1/recall", token: Self.apiToken)
    let recallJSON1 = try #require(try JSONSerialization.jsonObject(with: recallAfterTurn1.body) as? [String: Any])
    #expect(recallJSON1["enabled"] as? Bool == true)
    #expect((recallJSON1["tokenCount"] as? Int ?? 0) > 16)

    let turn2 = try await postChat([
      "model": model, "messages": promptMessages, "max_tokens": 16, "temperature": 0, "enable_thinking": false,
    ])
    #expect(turn1.text == withoutRecall.text)
    #expect(turn2.text == withoutRecall.text)
    let recallAfterTurn2 = try await http(port, "GET", path: "/v1/recall", token: Self.apiToken)
    let recallJSON2 = try #require(try JSONSerialization.jsonObject(with: recallAfterTurn2.body) as? [String: Any])
    #expect((recallJSON2["proposals"] as? Int ?? 0) >= 1)
    #expect((recallJSON2["proposedTokens"] as? Int ?? 0) >= 1)
    #expect((recallJSON2["acceptedTokens"] as? Int ?? 0) >= 1)
    print("[row1702-mlx] model=\(model) tokenCount=\(recallJSON2["tokenCount"] ?? 0) proposals=\(recallJSON2["proposals"] ?? 0) accepted=\(recallJSON2["acceptedTokens"] ?? 0) text=\(turn2.text)")

    let delReply = try await http(port, "DELETE", path: "/v1/recall", token: Self.apiToken)
    #expect(delReply.status == 200)
    server.recall = try NativeRecallServiceRow1702(NativeRecallConfigurationRow1702(directory: tempDir, readOnly: true))
    let roDelReply = try await http(port, "DELETE", path: "/v1/recall", token: Self.apiToken)
    #expect(roDelReply.status == 409)
    server.recall = nil

    // 2. Row 1703: thinking_budget closes <think> early and emits visible answer; thinking_reserve adds reasoning headroom
    let budgeted = try await postChat([
      "model": model,
      "messages": [["role": "user", "content": "What is 2 + 2? Answer with the number."]],
      "max_tokens": 24,
      "temperature": 0,
      "enable_thinking": true,
      "thinking_budget": 6,
      "loop_guard": true,
    ])
    #expect(budgeted.status == 200)
    #expect(budgeted.usage["thinking_closed_by"] as? String == "thinking_budget")
    #expect(!budgeted.reasoning.isEmpty)
    #expect(!budgeted.text.isEmpty)

    // 3. Row 3085: a thinking request stating NO budget stops thinking at the engine default (6),
    // and reports its model-origin thinking tokens in usage.
    let defaulted = try await postChat([
      "model": model,
      "messages": [["role": "user", "content": "What is 5 + 5? Answer with the number."]],
      "max_tokens": 24,
      "temperature": 0,
      "enable_thinking": true,
    ])
    #expect(defaulted.status == 200)
    #expect(defaulted.usage["thinking_closed_by"] as? String == "thinking_budget")
    #expect(defaulted.usage["model_thinking_tokens"] as? Int == 6)
    #expect(!defaulted.text.isEmpty)
    // A non-thinking request is not capped and reports no thinking-token count.
    #expect(withoutRecall.usage["model_thinking_tokens"] == nil)
    print("[row3085-mlx] default_closed_by=\(defaulted.usage["thinking_closed_by"] ?? "nil") model_thinking_tokens=\(defaulted.usage["model_thinking_tokens"] ?? "nil") answer=\(defaulted.text)")

    let reserved = try await postChat([
      "model": model,
      "messages": [["role": "user", "content": "What is 3 + 3? Answer with the number."]],
      "max_tokens": 16,
      "temperature": 0,
      "enable_thinking": true,
      "thinking_reserve": 8,
      "loop_guard": true,
    ])
    #expect(reserved.status == 200)
    #expect(reserved.usage["thinking_closed_by"] as? String == "thinking_budget")
    #expect(!reserved.text.isEmpty)
    print("[row1703-mlx] budgeted_closed_by=\(budgeted.usage["thinking_closed_by"] ?? "nil") answer=\(budgeted.text) reserved_answer=\(reserved.text)")
  }

  @Test func row1704KernelContractChecksRegisteredMetalKernelsAndPlantedControls() throws {
    let runner = try NativeKernelContractRow1704.MetalRunner()
    let report = NativeKernelContractRow1704.run(NativeKernelContractRow1704.defaultSpecs(), runner: runner)
    #expect(report.results.count == 9)
    for result in report.results {
      #expect(result.passedContract, "\(result.name): \(result.gates.map { "\($0.gate.rawValue)=\($0.passed) \($0.detail)" })")
    }
    #expect(report.passed)
    let registered = report.results.filter { !$0.isControl }.map(\.name)
    #expect(registered == [NativeNaiveN05Math.addRMSNormRegistration.name, NativeNaiveN05Math.rotaryRegistration.name,
      NativeNaiveN05Math.routerRegistration.name, NativeJANGHRowRotation.registration.name])
    // Every planted control fails exactly the gate it was planted for.
    for control in report.results where control.isControl {
      #expect(control.failedGates == [control.expectedFailureGate!])
    }
    // A control that passes its gate fails the contract closed.
    let tampered = NativeKernelContractRow1704.run(NativeKernelContractRow1704.defaultSpecs(tamperedControl: true), runner: runner)
    #expect(!tampered.passed)
    #expect(tampered.results.contains { $0.isControl && !$0.passedContract })
  }

  @Test func row1704GeneratedSignatureMatchesMLXConventions() {
    let launch = NativeKernelContractRow1704.rmsNormLaunch(.float16, rows: 1, depth: 128, a: [Double](repeating: 1, count: 128),
      b: [Double](repeating: 0, count: 128), weight: [Double](repeating: 1, count: 128), eps: 1e-6)
    let (source, function) = NativeKernelContractRow1704.MetalRunner.source(NativeNaiveN05Math.addRMSNormRegistration, launch)
    #expect(source.contains("template <typename T, int D>"))
    #expect(source.contains("const constant float* eps [[buffer(3)]]"))
    #expect(source.contains("device float16_t* normed [[buffer(5)]]"))
    #expect(source.contains("uint3 threadgroup_position_in_grid [[threadgroup_position_in_grid]]"))
    #expect(source.contains("[[host_name(\"\(function)\")]]"))
    #expect(source.contains(NativeNaiveN05Math.addRMSNormRegistration.source))
  }

  @Test func row1705CholeskyInverseFactorMatchesLAPACKAndGPTQBeatsNearestRounding() throws {
    let n = 48
    var h = [Double](repeating: 0, count: n * n)
    for i in 0 ..< n { for j in 0 ..< n { h[i * n + j] = i == j ? 2 : 0.6 * pow(0.8, Double(abs(i - j))) } }
    let lapack = try NativeLoRAAffineFoldRow1705.inverseCholeskyUpper(h, n: n, add: 0.05)
    let swift = try NativeLoRAAffineFoldRow1705.choleskyInverseFactor(hessian: h.map(Float.init), n: n, add: 0.05)
    for i in 0 ..< n * n { #expect(abs(lapack[i] - Double(swift[i])) < 1e-4) }
    // UᵀU = (H + add I)⁻¹: (H + add I) UᵀU = I.
    var a = h
    for i in 0 ..< n { a[i * n + i] += 0.05 }
    for i in 0 ..< n {
      for j in 0 ..< n {
        var value = 0.0
        for k in 0 ..< n {
          var utu = 0.0
          for m in 0 ... min(k, j) { utu += lapack[m * n + k] * lapack[m * n + j] }
          value += a[i * n + k] * utu
        }
        #expect(abs(value - (i == j ? 1 : 0)) < 1e-9)
      }
    }

    // pack/unpack and dequantize match MLX's own 4-bit affine layout.
    let rows = 8, cols = 128, group = 64
    let dense = MLXArray((0 ..< rows * cols).map { Float(sin(Double($0) * 0.37)) }, [rows, cols])
    let (wq, scales, biases) = MLX.quantized(dense, groupSize: group, bits: 4, mode: .affine)
    let codes = NativeLoRAAffineFoldRow1705.unpack(wq)
    #expect(NativeLoRAAffineFoldRow1705.pack(codes).asArray(UInt32.self) == wq.asArray(UInt32.self))
    let mine = NativeLoRAAffineFoldRow1705.dequantize(codes: codes, scales: scales, biases: biases!, group: group)
    let mlx = MLX.dequantized(wq, scales: scales, biases: biases, groupSize: group, bits: 4, mode: .affine).asType(.float32)
    #expect(abs(mine - mlx).max().item(Float.self) < 1e-6)

    // With an identity Hessian the fold is nearest rounding; with a correlated one GPTQ's
    // Hessian-weighted error is no larger than nearest rounding's.
    let delta = MLXArray((0 ..< rows * cols).map { Float(cos(Double($0) * 0.11)) * 0.02 }, [rows, cols])
    let identity = MLXArray.eye(cols, dtype: .float32)
    let plain = NativeLoRAAffineFoldRow1705.foldOnGrid(words: wq, scales: scales, biases: biases!, group: group, delta: delta,
      hessian: identity, inverseFactor: identity)
    #expect(plain.statistics.changedCodes == plain.statistics.naiveChangedCodes)
    var hc = [Double](repeating: 0, count: cols * cols)
    for i in 0 ..< cols { for j in 0 ..< cols { hc[i * cols + j] = pow(0.9, Double(abs(i - j))) } }
    let u = try NativeLoRAAffineFoldRow1705.inverseCholeskyUpper(hc, n: cols, add: 0.01)
    let gptq = NativeLoRAAffineFoldRow1705.foldOnGrid(words: wq, scales: scales, biases: biases!, group: group, delta: delta,
      hessian: MLXArray(hc.map(Float.init), [cols, cols]), inverseFactor: MLXArray(u.map(Float.init), [cols, cols]))
    #expect(gptq.statistics.weightedError < gptq.statistics.naiveWeightedError)
    #expect(gptq.statistics.changedCodes > 0)

    // The small row-major reference fold still changes codes.
    var words = [UInt32](repeating: 0x7777_7777, count: 2 * 8)
    let changed = try NativeLoRAAffineFoldRow1705.foldAddRounded(words: &words, scales: [0.1, 0.1], biases: [-0.7, -0.7], rows: 2,
      cols: 64, group: 64, delta: (0 ..< 128).map { Float(($0 % 9) - 4) * 0.08 }, hessian: (0 ..< 64 * 64).map { $0 % 65 == 0 ? 1 : 0 })
    #expect(changed > 0)
  }

  /// A one-projection 4-bit checkpoint and a PEFT adapter for it, on disk.
  static func writeFoldFixture(_ root: URL, rank: Int = 4, adapterRank: Int? = nil, duplicate: Bool = false) throws -> (URL, URL, URL) {
    let fm = FileManager.default
    let model = root.appendingPathComponent("model"), dense = root.appendingPathComponent("dense"), adapter = root.appendingPathComponent("adapter")
    for folder in [model, dense, adapter] { try fm.createDirectory(at: folder, withIntermediateDirectories: true) }
    let rows = 16, cols = 128
    let weight = MLXArray((0 ..< rows * cols).map { Float(sin(Double($0) * 0.21)) * 0.5 }, [rows, cols]).asType(.float16)
    let (wq, scales, biases) = MLX.quantized(weight, groupSize: 64, bits: 4, mode: .affine)
    let other = MLXArray((0 ..< 32).map { Float($0) }, [32]).asType(.float16)
    try MLX.save(arrays: ["model.layers.0.self_attn.q_proj.weight": wq, "model.layers.0.self_attn.q_proj.scales": scales,
      "model.layers.0.self_attn.q_proj.biases": biases!, "model.norm.weight": other], metadata: ["format": "mlx"],
      url: model.appendingPathComponent("model.safetensors"))
    try Data(#"{"model_type":"qwen3","quantization":{"group_size":64,"bits":4}}"#.utf8).write(to: model.appendingPathComponent("config.json"))
    try Data("{}".utf8).write(to: model.appendingPathComponent("tokenizer.json"))
    try MLX.save(arrays: ["model.layers.0.self_attn.q_proj.weight": weight, "model.norm.weight": other], metadata: ["format": "mlx"],
      url: dense.appendingPathComponent("model.safetensors"))
    try Data(#"{"model_type":"qwen3"}"#.utf8).write(to: dense.appendingPathComponent("config.json"))
    let r = adapterRank ?? rank
    let a = MLXArray((0 ..< r * cols).map { Float(cos(Double($0) * 0.13)) * 0.2 }, [r, cols])
    let b = MLXArray((0 ..< rows * r).map { Float(sin(Double($0) * 0.29)) * 0.2 }, [rows, r])
    var tensors = ["base_model.model.model.layers.0.self_attn.q_proj.lora_A.weight": a,
      "base_model.model.model.layers.0.self_attn.q_proj.lora_B.weight": b]
    if duplicate { tensors["base_model.model.model.layers.0.self_attn.q_proj.lora_A.default.weight"] = a }
    try MLX.save(arrays: tensors, url: adapter.appendingPathComponent("adapter_model.safetensors"))
    try Data(#"{"peft_type":"LORA","r":\#(rank),"lora_alpha":\#(2 * rank),"target_modules":["q_proj"],"bias":"none","fan_in_fan_out":false}"#.utf8)
      .write(to: adapter.appendingPathComponent("adapter_config.json"))
    return (model, dense, adapter)
  }

  @Test func row1705LoRAMergeFoldsPEFTFolderIntoCheckpointAndRefusesBadInputs() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("lora-merge-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: root) }
    let (model, dense, adapter) = try Self.writeFoldFixture(root)
    let out = root.appendingPathComponent("out")
    let record = try await NativeLoRAAffineFoldRow1705.runMerge([model.path, adapter.path, out.path, "--no-calibration"]) { _ in }
    #expect(record["foldedModules"] as? Int == 1)
    #expect((record["changedCodes"] as? Int ?? 0) > 0)
    #expect(FileManager.default.fileExists(atPath: out.appendingPathComponent("tokenizer.json").path))
    #expect(FileManager.default.fileExists(atPath: out.appendingPathComponent("orvlet-lora-merge.json").path))
    #expect(!FileManager.default.fileExists(atPath: out.path + ".tmp"))
    let merged = try MLX.loadArrays(url: out.appendingPathComponent("model.safetensors"))
    let original = try MLX.loadArrays(url: model.appendingPathComponent("model.safetensors"))
    #expect(merged["model.layers.0.self_attn.q_proj.scales"]!.asArray(Float16.self) == original["model.layers.0.self_attn.q_proj.scales"]!.asArray(Float16.self))
    #expect(merged["model.norm.weight"]!.asArray(Float16.self) == original["model.norm.weight"]!.asArray(Float16.self))
    let check = try await NativeLoRAAffineFoldRow1705.runCheck([model.path, adapter.path, out.path, "--no-calibration"])
    #expect(check["passed"] as? Bool == true)
    #expect((check["deltaRetentionMedian"] as? Double ?? 0) > 0.5)
    #expect((check["pooledRmsError"] as? Double ?? 1) < (check["pooledRmsErrorOfUnmergedBase"] as? Double ?? 0))

    // --quantize merges into the dense base and quantizes fresh.
    let fresh = root.appendingPathComponent("fresh")
    let freshRecord = try await NativeLoRAAffineFoldRow1705.runMerge([model.path, adapter.path, fresh.path, "--quantize", "--base", dense.path]) { _ in }
    #expect(freshRecord["mode"] as? String == "quantize-fresh")
    let freshCheck = try await NativeLoRAAffineFoldRow1705.runCheck([model.path, adapter.path, fresh.path, "--base", dense.path, "--no-calibration"])
    #expect(freshCheck["passed"] as? Bool == true)

    // Refusals: existing output, symlinked output, duplicate modules, rank mismatch, --quantize without a base.
    await #expect(throws: CoreFailure.self) { _ = try await NativeLoRAAffineFoldRow1705.runMerge([model.path, adapter.path, out.path, "--no-calibration"]) { _ in } }
    let link = root.appendingPathComponent("link")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: root.appendingPathComponent("elsewhere"))
    await #expect(throws: CoreFailure.self) { _ = try await NativeLoRAAffineFoldRow1705.runMerge([model.path, adapter.path, link.path, "--no-calibration"]) { _ in } }
    #expect(throws: CoreFailure.self) { _ = try NativeLoRAAffineFoldRow1705.parseMerge([model.path, adapter.path, root.appendingPathComponent("x").path, "--quantize"]) }
    let dupRoot = root.appendingPathComponent("dup")
    let (_, _, dupAdapter) = try Self.writeFoldFixture(dupRoot, duplicate: true)
    #expect(throws: CoreFailure.self) { _ = try NativeLoRAAffineFoldRow1705.loadAdapter(dupAdapter) }
    let rankRoot = root.appendingPathComponent("rank")
    let (_, _, rankAdapter) = try Self.writeFoldFixture(rankRoot, rank: 4, adapterRank: 3)
    #expect(throws: CoreFailure.self) { _ = try NativeLoRAAffineFoldRow1705.loadAdapter(rankAdapter) }
  }
}
