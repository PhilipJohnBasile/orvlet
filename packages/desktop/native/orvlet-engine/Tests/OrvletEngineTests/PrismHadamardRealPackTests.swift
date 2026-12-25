// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Opt-in real-pack acceptance for a Prism Hadamard pack (specs/orvlet-engine-prism-hadamard-qwen35.md,
/// "Verification"). Never downloads anything; skips without its variables.
///
/// - `ORVLET_PRISM_HADAMARD_PACK`: the pack folder, added read-only as a library folder (the engine
///   refuses symbolic links in a model's path, so the real folder is named). The engine host
///   discovers and loads it from there; its home is an empty `ORVLET_PRISM_HADAMARD_HOME` if set.
/// - `ORVLET_PRISM_HADAMARD_REFS`: the bundled runtime's greedy references (`make_refs.py` output).
/// - `ORVLET_PRISM_HADAMARD_SORTED_TOOL_REFS` (optional): the same prompts rendered with sorted tool
///   schema keys (plain Jinja2), which is what the engine's template path renders.
/// - `ORVLET_PRISM_HADAMARD_GSM8K` and `ORVLET_PRISM_HADAMARD_GSM8K_DATA` (optional): the bundled
///   runtime's GSM8K answers and the GSM8K JSON-lines file they came from.
/// - `ORVLET_PRISM_HADAMARD_RECEIPT`: where the JSON receipt is written.
///
/// Run with `MLX_ENABLE_TF32=0`, the engine process's own setting.
@Suite(.serialized) struct PrismHadamardRealPackTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "7", count: 64)
  static var environment: [String: String] { ProcessInfo.processInfo.environment }
  /// The acceptance bound: a greedy sequence may part from the reference only at or after this token.
  static let minimumDivergence = 64

  static func json(_ path: String) throws -> [String: Any] {
    try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: Any])
  }

  static func request(messages: [[String: Any]], tools: [[String: Any]]?, thinking: Bool, maxTokens: Int) throws
    -> LocalInferenceRequest {
    let chat = try messages.map { message -> LocalChatMessage in
      let name = try #require(message["role"] as? String)
      let role = try #require(LocalChatMessage.Role(rawValue: name))
      return LocalChatMessage(role: role, content: try #require(message["content"] as? String))
    }
    let definitions = try (tools ?? []).map { tool -> LocalToolDefinition in
      let function = try #require(tool["function"] as? [String: Any])
      return LocalToolDefinition(name: try #require(function["name"] as? String),
        description: function["description"] as? String ?? "",
        parameters: try JSONSerialization.data(withJSONObject: function["parameters"] ?? [:]))
    }
    var request = LocalInferenceRequest(messages: chat, tools: definitions, toolChoice: definitions.isEmpty ? .none : .auto,
      parallelTools: true, maxTokens: maxTokens, temperature: 0)
    request.thinking = thinking
    return request
  }

  /// The prompt ids the engine's chat template path produces for a request.
  static func templateIDs(_ container: ModelContainer, _ request: LocalInferenceRequest) async throws -> [Int] {
    try await container.perform { context in
      let (input, _) = try NativeChatInput.userInput(configuration: context.configuration, request: request)
      return try await context.processor.prepare(input: input).text.tokens.asArray(Int.self)
    }
  }

  struct Step: Sendable { let top: [Int]; let logits: [Float] }

  /// One full-prompt prefill, then one token per step, argmax in float32: the reference loop.
  static func manualGreedy(_ container: ModelContainer, prompt: [Int], steps: Int, eos: Set<Int>) async throws
    -> (ids: [Int], steps: [Step]) {
    try await container.perform { context in
      let cache = try context.model.newCache(parameters: nil)
      var x = MLXArray(prompt.map(Int32.init))[.newAxis, .ellipsis]
      var state: LMOutput.State? = nil
      var ids: [Int] = [], record: [Step] = []
      for _ in 0..<steps {
        let output = NativePrismHadamardQwen35Model.withStrictPrefillGatedDelta(sequenceLength: x.dim(-1)) {
          context.model(LMInput.Text(tokens: x), cache: cache, state: state)
        }
        state = output.state
        let logits = output.logits[0, -1].asType(.float32)
        let values = logits.asArray(Float.self)
        // The ten largest, the lower id first on a tie (argmax's order), in one pass.
        var top: [Int] = []
        for index in values.indices where top.count < 10 || values[index] > values[top[top.count - 1]] {
          let position = top.firstIndex { values[index] > values[$0] } ?? top.count
          top.insert(index, at: position)
          if top.count > 10 { top.removeLast() }
        }
        record.append(Step(top: top, logits: top.map { values[$0] }))
        let next = top[0]
        if eos.contains(next) { break }
        ids.append(next)
        x = MLXArray([Int32(next)])[.newAxis, .ellipsis]
      }
      return (ids, record)
    }
  }

  /// Prompt ids without loading weights: the engine's tokenizer loader, its chat-input conversion and
  /// the pinned language processor's steps (default message generator, then the tokenizer's chat
  /// template), with the configuration the factory gives this model (tagged Qwen reasoning, Qwen 3.5
  /// tools). CPU only. The full test repeats the comparison on the loaded model's own context.
  @Test func chatTemplateRendersTheReferencePromptIDs() async throws {
    guard let pack = Self.environment["ORVLET_PRISM_HADAMARD_PACK"],
      let refsPath = Self.environment["ORVLET_PRISM_HADAMARD_REFS"] else {
      print("skipped: set ORVLET_PRISM_HADAMARD_PACK and ORVLET_PRISM_HADAMARD_REFS")
      return
    }
    let directory = URL(fileURLWithPath: pack)
    let tokenizer = try await NativeMLXTokenizerLoader().load(from: directory)
    let configuration = ModelConfiguration(directory: directory, eosTokenIds: [248_046, 248_044],
      toolCallFormat: .qwen35, reasoningConfig: QwenReasoningProtocol.tagged)
    let sorted = try Self.environment["ORVLET_PRISM_HADAMARD_SORTED_TOOL_REFS"].map(Self.json)
    let sortedCases = Dictionary(((sorted?["cases"] as? [[String: Any]]) ?? []).compactMap { c in
      (c["id"] as? String).map { ($0, c) } }, uniquingKeysWith: { a, _ in a })
    var report: [[String: Any]] = []
    for reference in try #require(try Self.json(refsPath)["cases"] as? [[String: Any]]) {
      let id = try #require(reference["id"] as? String)
      let promptIDs = try #require(reference["prompt_ids"] as? [Int])
      let tools = reference["tools"] as? [[String: Any]]
      let request = try Self.request(messages: try #require(reference["messages"] as? [[String: Any]]), tools: tools,
        thinking: try #require(reference["enable_thinking"] as? Bool), maxTokens: 128)
      let (input, _) = try NativeChatInput.userInput(configuration: configuration, request: request)
      let rendered = try tokenizer.applyChatTemplate(messages: DefaultMessageGenerator().generate(from: input),
        tools: input.tools, additionalContext: input.additionalContext)
      var record: [String: Any] = ["id": id, "equalReference": rendered == promptIDs, "tokens": rendered.count,
        "referenceTokens": promptIDs.count]
      if rendered != promptIDs {
        record["firstDifference"] = zip(rendered, promptIDs).enumerated().first { $0.element.0 != $0.element.1 }?.offset
          ?? min(rendered.count, promptIDs.count)
      }
      if tools != nil, let sortedPrompt = sortedCases[id]?["prompt_ids"] as? [Int] {
        record["equalSortedToolRender"] = rendered == sortedPrompt
      }
      report.append(record)
      print("[prism-hadamard-template] \(String(decoding: try JSONSerialization.data(withJSONObject: record, options: [.sortedKeys]), as: UTF8.self))")
      if tools == nil || sorted == nil {
        #expect(rendered == promptIDs, "\(id): \(record)")
      } else {
        #expect(rendered == promptIDs || record["equalSortedToolRender"] as? Bool == true, "\(id): \(record)")
      }
    }
    #expect(report.count == 16)
  }

  /// Diagnostic wrappers that keep the input of a packed linear (last position) or the embedding
  /// output, for a layer-by-layer comparison with the bundled runtime's `dump_taps.py`. Prefill only:
  /// the compiled single-token path is never run with them installed.
  final class TapSink: @unchecked Sendable {
    var arrays: [String: MLXArray] = [:]
  }
  final class TapLinear: Linear {
    let inner: NativePrismHadamardLinear
    let label: String
    let sink: TapSink
    init(_ inner: NativePrismHadamardLinear, label: String, sink: TapSink) {
      self.inner = inner
      self.label = label
      self.sink = sink
      super.init(weight: inner.weight, bias: nil)
    }
    override func callAsFunction(_ x: MLXArray) -> MLXArray {
      sink.arrays["s0/" + label] = x[0..., (x.dim(1) - 1)..., 0...]
      return inner(x)
    }
  }
  final class TapEmbedding: Embedding {
    let inner: NativePrismHadamardEmbedding
    let sink: TapSink
    init(_ inner: NativePrismHadamardEmbedding, sink: TapSink) {
      self.inner = inner
      self.sink = sink
      super.init(weight: inner.weight)
    }
    override func callAsFunction(_ x: MLXArray) -> MLXArray {
      let y = inner(x)
      sink.arrays["s0/embed_out"] = y
      return y
    }
  }

  /// `ORVLET_PRISM_HADAMARD_TAPS=<folder>`: loads the pack with the engine's loader and saves, per case
  /// in `ORVLET_PRISM_HADAMARD_TAP_CASES` (comma-separated ids), the prefill taps and the last logits row.
  @Test func prefillTapsForALayerByLayerComparison() async throws {
    guard let pack = Self.environment["ORVLET_PRISM_HADAMARD_PACK"],
      let refsPath = Self.environment["ORVLET_PRISM_HADAMARD_REFS"],
      let folder = Self.environment["ORVLET_PRISM_HADAMARD_TAPS"] else {
      print("skipped: set ORVLET_PRISM_HADAMARD_PACK, ORVLET_PRISM_HADAMARD_REFS and ORVLET_PRISM_HADAMARD_TAPS")
      return
    }
    let wanted = Set((Self.environment["ORVLET_PRISM_HADAMARD_TAP_CASES"] ?? "p1-arith-nothink")
      .split(separator: ",").map(String.init))
    let selection = try await LocalMLXModel.inspect(URL(fileURLWithPath: pack))
    let container = try await EngineVisionLoader.load(selection, loader: .language)
    let sink = TapSink()
    try await container.perform { context in
      let model: MLXNN.Module = context.model
      // Inputs shared with an earlier module of the same layer are not stored twice (as dump_taps.py).
      let skipped = ["in_proj_z", "up_proj", "k_proj", "v_proj"]
      var updates: [(String, MLXNN.Module)] = []
      for (path, module) in model.leafModules().flattened() {
        let label = path.hasPrefix("language_model.") ? String(path.dropFirst("language_model.".count)) : path
        if let linear = module as? NativePrismHadamardLinear, !skipped.contains(where: { label.hasSuffix($0) }) {
          updates.append((path, TapLinear(linear, label: label, sink: sink)))
        } else if let embedding = module as? NativePrismHadamardEmbedding {
          updates.append((path, TapEmbedding(embedding, sink: sink)))
        }
      }
      try model.update(modules: ModuleChildren.unflattened(updates), verify: [.noUnusedKeys])
    }
    try FileManager.default.createDirectory(at: URL(fileURLWithPath: folder), withIntermediateDirectories: true)
    for reference in try #require(try Self.json(refsPath)["cases"] as? [[String: Any]]) {
      let id = try #require(reference["id"] as? String)
      guard wanted.contains(id) else { continue }
      let promptIDs = try #require(reference["prompt_ids"] as? [Int])
      let url = URL(fileURLWithPath: folder).appendingPathComponent(id + ".safetensors")
      let count = try await container.perform { context in
        sink.arrays = [:]
        let cache = try context.model.newCache(parameters: nil)
        let logits = context.model(LMInput.Text(tokens: MLXArray(promptIDs.map(Int32.init))[.newAxis, .ellipsis]),
          cache: cache, state: nil).logits[0..., -1, 0...].asType(.float32)
        var arrays = sink.arrays
        arrays["s0/logits"] = logits
        eval(Array(arrays.values))
        try MLX.save(arrays: arrays, metadata: ["case": id], url: url)
        return arrays.count
      }
      print("[prism-hadamard-taps] \(id): \(count) arrays")
    }
  }

  static func finalNumber(_ text: String) -> Double? {
    func captures(_ pattern: String) -> [String] {
      guard let regex = try? NSRegularExpression(pattern: pattern) else { return [] }
      let range = NSRange(text.startIndex..., in: text)
      return regex.matches(in: text, range: range).compactMap {
        Range($0.range(at: $0.numberOfRanges > 1 ? 1 : 0), in: text).map { String(text[$0]) }
      }
    }
    var found = captures(#"Answer:\s*\$?\s*(-?[\d,]*\.?\d+)"#)
    if found.isEmpty { found = captures(#"(-?[\d,]*\.?\d+)"#) }
    return found.last.flatMap { Double($0.replacingOccurrences(of: ",", with: "")) }
  }

  static func chat(_ port: UInt16, model: String, content: String, thinking: Bool, maxTokens: Int) async throws -> [String: Any] {
    var body: [String: Any] = ["model": model, "messages": [["role": "user", "content": content]], "temperature": 0,
      "max_tokens": maxTokens]
    if thinking { body["chat_template_kwargs"] = ["enable_thinking": true] }
    let reply = try await http(port, "POST", path: "/v1/chat/completions", token: token,
      body: try JSONSerialization.data(withJSONObject: body), contentType: "application/json")
    var result = (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:]
    result["httpStatus"] = reply.status
    return result
  }

  @Test func realPackLoadsThroughTheEngineAndMatchesTheBundledRuntime() async throws {
    guard let pack = Self.environment["ORVLET_PRISM_HADAMARD_PACK"],
      let refsPath = Self.environment["ORVLET_PRISM_HADAMARD_REFS"] else {
      print("skipped: set ORVLET_PRISM_HADAMARD_PACK and ORVLET_PRISM_HADAMARD_REFS")
      return
    }
    var receipt: [String: Any] = ["mlxEnableTF32": Self.environment["MLX_ENABLE_TF32"] ?? NSNull(), "refs": refsPath]
    func write() throws {
      guard let path = Self.environment["ORVLET_PRISM_HADAMARD_RECEIPT"] else { return }
      try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys])
        .write(to: URL(fileURLWithPath: path))
    }
    var options = EngineOptions()
    options.home = Self.environment["ORVLET_PRISM_HADAMARD_HOME"] ?? "/nonexistent"
    options.libraryFolders = [EngineLibraryFolder(id: "prism-pack", path: pack)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    // Discovery: the pack is a chat model the engine can load, from its metadata alone.
    let entry = try #require(await host.models().first { entry in
      HubModelFiles.json(entry.location.appendingPathComponent("config.json"))?["model_type"] as? String == "prism_hadamard_qwen35"
    }, "no prism_hadamard_qwen35 folder at \(pack)")
    receipt["catalog"] = ["id": entry.id, "kind": entry.kind, "readiness": entry.readiness,
      "capabilities": entry.capabilities ?? [], "kvBytesPerToken": entry.kvBytesPerToken ?? 0,
      "contextTokens": entry.contextTokens ?? 0, "path": entry.path] as [String: Any]
    #expect(entry.kind == "chat", "\(entry.readiness)")

    // The production path: loopback chat requests load the pack just in time and answer, thinking off and on.
    var chats: [[String: Any]] = []
    chats.append(["thinking": false, "reply": try await Self.chat(port, model: entry.id,
      content: "What is 2 plus 2? Answer with the number only.", thinking: false, maxTokens: 32)])
    chats.append(["thinking": true, "reply": try await Self.chat(port, model: entry.id,
      content: "What is 2 plus 2? Answer with the number only.", thinking: true, maxTokens: 512)])
    chats.append(["thinking": false, "reply": try await Self.chat(port, model: entry.id,
      content: "In two sentences, explain why ice floats on water.", thinking: false, maxTokens: 160)])
    chats.append(["thinking": true, "reply": try await Self.chat(port, model: entry.id,
      content: "What is the capital of France? Answer in one word.", thinking: true, maxTokens: 1024)])
    receipt["chat"] = chats
    try write()
    for chat in chats {
      let reply = try #require(chat["reply"] as? [String: Any])
      #expect(reply["httpStatus"] as? Int == 200, "\(reply)")
      let choice = (reply["choices"] as? [[String: Any]])?.first
      #expect(choice?["finish_reason"] as? String == "stop", "\(reply)")
      let message = choice?["message"] as? [String: Any]
      // Plain values first: the expectation macro mis-evaluates a cast and `??` inside optional chaining.
      let content = message?["content"] as? String ?? ""
      let reasoning = message?["reasoning_content"] as? String ?? ""
      #expect(!content.isEmpty, "\(reply)")
      if chat["thinking"] as? Bool == true {
        #expect(!reasoning.isEmpty, "thinking on returned no reasoning: \(reply)")
      }
    }
    for index in [0, 1] {
      let reply = chats[index]["reply"] as? [String: Any]
      let content = (((reply?["choices"] as? [[String: Any]])?.first)?["message"] as? [String: Any])?["content"] as? String
      #expect(content?.trimmingCharacters(in: .whitespacesAndNewlines) == "4", "\(reply ?? [:])")
    }

    let engine = await host.engine
    let container = try #require(await engine.container, "the chat request loads the model")
    let selection = try #require(await engine.selection)
    receipt["loaded"] = ["loader": selection.loader.rawValue, "contextTokens": selection.contextTokens,
      "weightsBytes": selection.weightsBytes, "kvBytesPerToken": selection.kvBytesPerToken,
      "label": selection.label,
      "eosTokenIds": await container.perform { $0.configuration.eosTokenIds.sorted() },
      "toolCallFormat": await container.perform { $0.configuration.toolCallFormat.map { "\($0)" } ?? "" },
      "rotatedProjections": await container.perform { NativePrismHadamard.containsRotatedProjections($0.model) }] as [String: Any]
    let hasProcessor = ["preprocessor_config.json", "processor_config.json"].contains {
      FileManager.default.fileExists(atPath: entry.location.appendingPathComponent($0).path)
    }
    let configData = try Data(contentsOf: entry.location.appendingPathComponent("config.json"))
    let expectsVision = hasProcessor && (try? NativePrismHadamardBonsai25VLM.admit(configuration: configData)) != nil
    #expect(selection.loader == (expectsVision ? .vision : .language))
    if expectsVision {
      #expect(entry.capabilities?.contains("vision") == true)
    }
    #expect(await container.perform { NativePrismHadamard.containsRotatedProjections($0.model) })

    let refs = try Self.json(refsPath)
    let eos = Set(try #require(refs["eos_ids"] as? [Int]))
    let sorted = try Self.environment["ORVLET_PRISM_HADAMARD_SORTED_TOOL_REFS"].map(Self.json)
    let sortedCases = Dictionary(((sorted?["cases"] as? [[String: Any]]) ?? []).compactMap { c in
      (c["id"] as? String).map { ($0, c) } }, uniquingKeysWith: { a, _ in a })
    var cases: [[String: Any]] = []
    for reference in try #require(refs["cases"] as? [[String: Any]]) {
      let id = try #require(reference["id"] as? String)
      let promptIDs = try #require(reference["prompt_ids"] as? [Int])
      let expected = try #require(reference["greedy_ids"] as? [Int])
      let gaps = reference["top2_logit_gap_per_step"] as? [Double] ?? []
      let thinking = try #require(reference["enable_thinking"] as? Bool)
      let tools = reference["tools"] as? [[String: Any]]
      var record: [String: Any] = ["id": id, "promptTokens": promptIDs.count, "referenceGreedyCount": expected.count]

      // The engine's own rendering of the same conversation.
      let rendered = try await Self.templateIDs(container, try Self.request(
        messages: try #require(reference["messages"] as? [[String: Any]]), tools: tools, thinking: thinking, maxTokens: 128))
      record["templateIDsEqualReference"] = rendered == promptIDs
      if tools != nil, let sortedPrompt = sortedCases[id]?["prompt_ids"] as? [Int] {
        record["templateIDsEqualSortedToolRender"] = rendered == sortedPrompt
      }
      if rendered != promptIDs {
        let first = zip(rendered, promptIDs).enumerated().first { $0.element.0 != $0.element.1 }?.offset ?? min(rendered.count, promptIDs.count)
        record["templateFirstDifference"] = first
        record["templateEngineTokens"] = rendered.count
      }

      // Greedy decoding through the host's normal request path on the reference's literal prompt ids.
      let (run, _) = try await EngineBenchmark.measure(host: host, model: entry.id, messages: [], maxTokens: 128,
        qualificationTokenIDs: true, qualificationInputTokenIDs: promptIDs)
      let produced = try #require(run.qualificationTokenIDs)
      let divergence = zip(produced, expected).enumerated().first { $0.element.0 != $0.element.1 }?.offset
        ?? (produced.count == expected.count ? nil : min(produced.count, expected.count))
      record["engineGreedyCount"] = produced.count
      record["engineFinishReason"] = run.tokenIdentityFinishReason ?? ""
      record["greedyIDsEqual"] = produced == expected
      record["firstDivergence"] = divergence ?? NSNull()
      if let divergence {
        record["referenceGapAtDivergence"] = divergence < gaps.count ? gaps[divergence] : NSNull()
        record["engineIDs"] = produced
      }
      record["referenceMinimumGap"] = gaps.min() ?? NSNull()
      // A tool prompt renders with sorted schema keys here; its own greedy answer is compared too.
      if tools != nil, rendered != promptIDs {
        let (own, _) = try await EngineBenchmark.measure(host: host, model: entry.id, messages: [], maxTokens: 128,
          qualificationTokenIDs: true, qualificationInputTokenIDs: rendered)
        let ownIDs = try #require(own.qualificationTokenIDs)
        record["engineRenderGreedyIDsEqualReference"] = ownIDs == expected
        record["engineRenderGreedyIDsEqualSortedReference"] = ownIDs == (sortedCases[id]?["greedy_ids"] as? [Int])
        let ownDivergence = zip(ownIDs, expected).enumerated().first { $0.element.0 != $0.element.1 }?.offset
          ?? (ownIDs.count == expected.count ? nil : min(ownIDs.count, expected.count))
        record["engineRenderFirstDivergence"] = ownDivergence ?? NSNull()
      }

      // First-step logits against the reference's top 10 (one prefill of the same ids).
      let reference10 = (reference["first_step_top10_logits"] as? [[String: Any]]) ?? []
      let first = try await Self.manualGreedy(container, prompt: promptIDs, steps: 1, eos: eos)
      if let step = first.steps.first {
        record["firstStepTop10"] = step.top
        record["firstStepTop10EqualsReference"] = step.top == reference10.compactMap { $0["id"] as? Int }
        let referenceValues = Dictionary(uniqueKeysWithValues: reference10.compactMap { item in
          (item["id"] as? Int).flatMap { id in (item["logit"] as? Double).map { (id, $0) } } })
        let differences = zip(step.top, step.logits).compactMap { id, value in referenceValues[id].map { abs(Double(value) - $0) } }
        record["firstStepMaxAbsLogitDifference"] = differences.max() ?? NSNull()
      }
      // Where a sequence parts, the reference loop on the engine's model shows the logits at that step.
      if let divergence, divergence < Self.minimumDivergence + 64 {
        let manual = try await Self.manualGreedy(container, prompt: promptIDs, steps: divergence + 1, eos: eos)
        record["manualLoopIDsEqualReferencePrefix"] = Array(manual.ids.prefix(divergence)) == Array(expected.prefix(divergence))
        if divergence < manual.steps.count {
          let step = manual.steps[divergence]
          record["engineTop2AtDivergence"] = Array(step.top.prefix(2))
          record["engineGapAtDivergence"] = Double(step.logits[0] - step.logits[1])
        }
      }
      cases.append(record)
      receipt["cases"] = cases
      try write()
      print("[prism-hadamard-real] \(id): template \(rendered == promptIDs) greedy \(produced == expected) divergence \(divergence.map(String.init) ?? "none")")
    }

    // GSM8K: the same final answers as the bundled runtime.
    if let gsmPath = Self.environment["ORVLET_PRISM_HADAMARD_GSM8K"],
      let dataPath = Self.environment["ORVLET_PRISM_HADAMARD_GSM8K_DATA"] {
      let gsm = try Self.json(gsmPath)
      let instruction = try #require(gsm["instruction"] as? String)
      let maxTokens = try #require(gsm["max_new_tokens"] as? Int)
      let lines = String(decoding: try Data(contentsOf: URL(fileURLWithPath: dataPath)), as: UTF8.self)
        .split(separator: "\n").map(String.init)
      var items: [[String: Any]] = []
      for result in try #require(gsm["results"] as? [[String: Any]]) {
        let index = try #require(result["index"] as? Int)
        let row = try #require(try JSONSerialization.jsonObject(with: Data(lines[index].utf8)) as? [String: Any])
        let question = try #require(row["question"] as? String)
        let questionHash = SHA256.hash(data: Data(question.utf8)).map { String(format: "%02x", $0) }.joined()
        #expect(questionHash == result["question_sha256"] as? String)
        let promptIDs = try #require(result["prompt_ids"] as? [Int])
        let rendered = try await Self.templateIDs(container, try Self.request(
          messages: [["role": "user", "content": question + "\n\n" + instruction]], tools: nil, thinking: false, maxTokens: maxTokens))
        let (run, text) = try await EngineBenchmark.measure(host: host, model: entry.id, messages: [], maxTokens: maxTokens,
          qualificationTokenIDs: true, qualificationInputTokenIDs: promptIDs)
        let produced = try #require(run.qualificationTokenIDs)
        let expected = try #require(result["greedy_ids"] as? [Int])
        let decoded = await container.perform { $0.tokenizer.decode(tokenIds: produced, skipSpecialTokens: false) }
        let answer = Self.finalNumber(decoded)
        let referenceAnswer = (result["answer"] as? NSNumber)?.doubleValue
        let gold = (result["gold"] as? NSNumber)?.doubleValue
        let divergence = zip(produced, expected).enumerated().first { $0.element.0 != $0.element.1 }?.offset
          ?? (produced.count == expected.count ? nil : min(produced.count, expected.count))
        items.append(["index": index, "templateIDsEqualReference": rendered == promptIDs, "answer": answer ?? NSNull(),
          "referenceAnswer": referenceAnswer ?? NSNull(), "gold": gold ?? NSNull(), "answersEqual": answer == referenceAnswer,
          "greedyIDsEqual": produced == expected, "firstDivergence": divergence ?? NSNull(),
          "engineTokens": produced.count, "referenceTokens": expected.count, "apiTextMatchesDecoded": text == decoded])
        receipt["gsm8k"] = items
        try write()
        print("[prism-hadamard-real] gsm8k \(index): answer \(answer.map { "\($0)" } ?? "none") reference \(referenceAnswer.map { "\($0)" } ?? "none") ids equal \(produced == expected)")
      }
      receipt["gsm8kAnswersEqual"] = items.filter { $0["answersEqual"] as? Bool == true }.count
      receipt["gsm8kEngineCorrect"] = items.filter { ($0["answer"] as? Double) == ($0["gold"] as? Double) && $0["gold"] is Double }.count
      try write()
      #expect(items.allSatisfy { $0["answersEqual"] as? Bool == true && $0["templateIDsEqualReference"] as? Bool == true })
    }

    // Acceptance (written to the receipt first).
    for record in cases {
      let id = record["id"] as? String ?? ""
      let tools = id.hasPrefix("p7-")
      if tools {
        #expect(record["templateIDsEqualReference"] as? Bool == true
          || record["templateIDsEqualSortedToolRender"] as? Bool == true, "\(id): \(record)")
      } else {
        #expect(record["templateIDsEqualReference"] as? Bool == true, "\(id): \(record)")
      }
      if let divergence = record["firstDivergence"] as? Int {
        #expect(divergence >= Self.minimumDivergence, "\(id) parts from the reference at token \(divergence): \(record)")
      }
    }
    _ = try await host.unload()
    await host.shutdown()
  }
}
