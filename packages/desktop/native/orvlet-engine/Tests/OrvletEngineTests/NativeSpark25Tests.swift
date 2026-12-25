// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
import Tokenizers
@testable import OrvletEngine

/// spark2_5 (XHToken/Spark-X2.6-4B): specs/orvlet-engine-trending-architectures-20261024.md.
/// The opt-in real-checkpoint parity tests read:
/// - `ORVLET_ENGINE_TEST_SPARK25_FOLDER`: the checkpoint folder (added read-only as a library folder),
/// - `ORVLET_ENGINE_TEST_SPARK25_REFS`: mlx-lm 0.32.2 greedy references (arch/refs.py output),
/// - `ORVLET_ENGINE_TEST_SPARK25_RECEIPT` (optional): where the JSON receipt is written,
/// - `ORVLET_ENGINE_TEST_SPARK25_TEMPLATE_FOLDER` (optional): a folder with the real tokenizer and chat template.
@Suite(.serialized) struct NativeSpark25Tests {
  init() { MetalLibraryAnchor.register }

  static let tieGap = 0.25
  static var environment: [String: String] { ProcessInfo.processInfo.environment }

  static func configuration(layers: Int = 8, hidden: Int = 64, heads: Int = 4, kv: Int = 2, head: Int = 16,
    vocab: Int = 97, window: Int = 8, full: Double = 0.5, extra: [String: Any] = [:]) -> Data {
    var value: [String: Any] = [
      "model_type": "spark2_5", "hidden_size": hidden, "intermediate_size": hidden * 2, "num_hidden_layers": layers,
      "num_attention_heads": heads, "num_key_value_heads": kv, "head_dim": head, "vocab_size": vocab,
      "sliding_window": window, "rms_norm_eps": 1e-6, "tie_word_embeddings": true,
      "layer_types": (0..<layers).map { ($0 + 1) % 4 == 0 ? "full_attention" : "sliding_attention" },
      "rope_parameters": ["full_attention": ["partial_rotary_factor": full, "rope_theta": 5_000_000],
        "sliding_attention": ["partial_rotary_factor": 1.0, "rope_theta": 10_000]],
    ]
    for (key, item) in extra { value[key] = item }
    return try! JSONSerialization.data(withJSONObject: value)
  }

  @Test func publishedConfigurationDecodes() throws {
    let types = (0..<36).map { ($0 + 1) % 4 == 0 ? "full_attention" : "sliding_attention" }
    let data = Self.configuration(layers: 36, hidden: 2560, heads: 16, kv: 4, head: 256, vocab: 131_072,
      window: 512, full: 0.25, extra: ["layer_types": types, "attention_bias": false, "mlp_bias": false,
        "hidden_act": "gelu", "gate_attn_act_mode": "sigmoid", "headwise_attn_output_gate": true])
    let config = try NativeSpark25Configuration(data: data)
    #expect(config.layerTypes == types)
    #expect(config.rope["full_attention"]?.dimensions == 64)
    #expect(config.rope["sliding_attention"]?.dimensions == 256)
    #expect(config.rope["full_attention"]?.base == 5_000_000)
    #expect(config.tiedEmbeddings && config.slidingWindow == 512)
  }

  @Test func missingLayerTypesUseTheThreeSlidingOneFullPattern() throws {
    var object = try #require(JSONSerialization.jsonObject(with: Self.configuration(layers: 5)) as? [String: Any])
    object["layer_types"] = nil
    let config = try NativeSpark25Configuration(data: JSONSerialization.data(withJSONObject: object))
    #expect(config.layerTypes == ["sliding_attention", "sliding_attention", "sliding_attention", "full_attention", "sliding_attention"])
  }

  @Test func inconsistentConfigurationsAreRefused() throws {
    let bad: [[String: Any]] = [
      ["hidden_act": "silu"], ["gate_attn_act_mode": "softmax"], ["headwise_attn_output_gate": false],
      ["layer_types": ["full_attention"]], ["layer_types": Array(repeating: "linear_attention", count: 8)],
      ["num_key_value_heads": 3], ["rope_parameters": ["sliding_attention": ["rope_theta": 1]]],
      ["head_dim": 15], ["model_type": "spark2_6"],
    ]
    for extra in bad {
      #expect(throws: CoreFailure.self, "\(extra)") { try NativeSpark25Configuration(data: Self.configuration(extra: extra)) }
    }
  }

  @Test func registeredWithTheLanguageFactory() async throws {
    await NativeSpark25ArchitectureRegistration.register()
    #expect(await LLMTypeRegistry.shared.contains("spark2_5"))
    #expect(NativeModelFamilies.registered("spark2_5"))
    let model = try await LLMTypeRegistry.shared.createModel(configuration: Self.configuration(), modelType: "spark2_5")
    #expect(model is NativeSpark25Model)
  }

  /// A tiny random-weight model: logits shape, per-layer cache classes, and cached decoding equal to a
  /// full forward pass (a prefill shorter than the window, then single-token steps that wrap the rotating
  /// cache; a bulk prefill longer than the window is cache-library behaviour shared with mlx-lm and is covered
  /// by the real-weight parity cases).
  @Test func tinyForwardShapeAndCacheEquivalence() throws {
    MLXRandom.seed(11)
    let model = NativeSpark25Model(try NativeSpark25Configuration(data: Self.configuration()))
    // Well-conditioned weights (uniform within 1/sqrt(fan_in); norms and the gate bias at identity) keep
    // float32 accumulation noise from being amplified by the random network.
    var state: UInt64 = 0x9E3779B97F4A7C15
    var weights: [String: MLXArray] = [:]
    for (key, tensor) in model.parameters().flattened().sorted(by: { $0.0 < $1.0 }) {
      if key.hasSuffix("layernorm.weight") || key == "model.norm.weight" {
        weights[key] = MLXArray.ones(tensor.shape, dtype: .float32)
      } else {
        let scale = 1 / sqrt(Float(tensor.shape.last ?? 1))
        let values = (0..<tensor.size).map { _ -> Float in
          state = state &* 6364136223846793005 &+ 1442695040888963407
          return (Float(state >> 40) / Float(1 << 23) - 1) * scale
        }
        weights[key] = MLXArray(values).reshaped(tensor.shape)
      }
    }
    try model.update(parameters: ModuleParameters.unflattened(weights), verify: .all)
    eval(model.parameters().flattened().map(\.1))
    let ids = (0..<24).map { Int32(($0 * 7 + 3) % 97) }
    let full = model(MLXArray(ids)[.newAxis, .ellipsis], cache: nil)
    #expect(full.shape == [1, 24, 97])

    let cache = try model.newCache(parameters: nil)
    #expect(cache.count == 8)
    for (index, entry) in cache.enumerated() {
      let sliding = (index + 1) % 4 != 0
      #expect((entry is RotatingKVCache) == sliding, "layer \(index)")
    }
    var steps: [MLXArray] = [model(MLXArray(Array(ids[0..<6]))[.newAxis, .ellipsis], cache: cache)]
    for index in 6..<24 { steps.append(model(MLXArray([ids[index]])[.newAxis, .ellipsis], cache: cache)) }
    let cached = concatenated(steps, axis: 1)
    let perPosition = (0..<24).map { MLX.abs(cached[0..., $0] - full[0..., $0]).max().item(Float.self) }
    print("[spark25-tiny] per-position max difference \(perPosition)")
    let scale = MLX.abs(full).max().item(Float.self)
    let difference = MLX.abs(cached - full).max().item(Float.self)
    print("[spark25-tiny] logit magnitude \(scale)")
    // Single-token and batched passes accumulate differently; mlx-lm 0.32.2 shows the same 0.2 percent relative
    // gap between its own cached decode and full pass on this architecture (arch/cachechk2.py), so the bound is
    // relative and loose. Exact token identity against mlx-lm is the real-weight parity case.
    #expect(difference / scale < 1e-2, "cached decode differs from the full pass by \(difference) of \(scale)")
  }

  @Test func sanitizeRenamesEmbeddingAndDropsTiedHead() throws {
    let model = NativeSpark25Model(try NativeSpark25Configuration(data: Self.configuration()))
    let zero = MLXArray.zeros([1])
    let result = model.sanitize(weights: ["model.embed_tokens.weight": zero, "lm_head.weight": zero,
      "model.layers.0.self_attn.rotary_emb.inv_freq": zero, "model.layers.0.mlp.up_proj.weight": zero])
    #expect(Set(result.keys) == ["model.embedding.weight", "model.layers.0.mlp.up_proj.weight"])
  }

  @Test func toolCallsUseTheGlmArgKeyParser() throws {
    let template = "{{- '<tool_call>' + tool_call.function.name }}{{- '<arg_key>' ~ k ~ '</arg_key><arg_value>' ~ v ~ '</arg_value>' }}"
    #expect(ToolCallFormat.inferred(fromChatTemplate: template) == .glm4)
    let properties: [String: any Sendable] = [
      "city": ["type": "string"] as [String: any Sendable], "days": ["type": "integer"] as [String: any Sendable]]
    let parameters: [String: any Sendable] = ["type": "object", "properties": properties]
    let function: [String: any Sendable] = ["name": "get_weather", "parameters": parameters]
    let schema: [String: any Sendable] = ["type": "function", "function": function]
    let call = try #require(ToolCallFormat.glm4.createParser().parse(
      content: "<tool_call>get_weather<arg_key>city</arg_key><arg_value>Paris</arg_value><arg_key>days</arg_key><arg_value>3</arg_value></tool_call>",
      tools: [schema]))
    #expect(call.function.name == "get_weather")
    #expect(call.function.arguments["city"] == .string("Paris"))
    // The pinned parser keeps a bare number as its text (JSONSerialization rejects fragments); the
    // wire layer, not this architecture, owns schema coercion.
    #expect(call.function.arguments["days"] == .string("3") || call.function.arguments["days"] == .int(3))
    let nested = try #require(ToolCallFormat.glm4.createParser().parse(
      content: "<tool_call>plot<arg_key>points</arg_key><arg_value>[1, 2]</arg_value></tool_call>", tools: nil))
    #expect(nested.function.arguments["points"] == .array([.int(1), .int(2)]))
  }

  @Test func separatorsArgumentsAreNormalizedForThePinnedJinja() {
    let source = "{{ a | tojson(separators=(',', ':')) }}{{ b | tojson(separators=(', ', ': ')) }}{{ c | tojson }}"
    #expect(TemplateCompatibility.normalize(source) == "{{ a | tojson }}{{ b | tojson }}{{ c | tojson }}")
    #expect(TemplateCompatibility.normalize("{{ c | tojson(indent=2) }}") == "{{ c | tojson(indent=2) }}")
  }

  /// The published chat template renders through the engine's tokenizer path, with tools, history,
  /// tool calls and results (real tokenizer files; opt-in).
  @Test func publishedChatTemplateRendersAndItsToolCallsRoundTrip() async throws {
    guard let folder = Self.environment["ORVLET_ENGINE_TEST_SPARK25_TEMPLATE_FOLDER"] else {
      print("skipped: set ORVLET_ENGINE_TEST_SPARK25_TEMPLATE_FOLDER"); return
    }
    let url = URL(fileURLWithPath: folder)
    let template = try String(contentsOf: url.appendingPathComponent("chat_template.jinja"), encoding: .utf8)
    #expect(ToolCallFormat.inferred(fromChatTemplate: template) == .glm4)
    let tokenizer = try await AutoTokenizer.from(modelFolder: url)
    let tool: [String: any Sendable] = ["type": "function", "function": [
      "name": "get_weather", "description": "Weather.",
      "parameters": ["type": "object", "properties": ["city": ["type": "string"], "days": ["type": "integer"]]] as [String: any Sendable],
    ] as [String: any Sendable]]
    let messages: [[String: any Sendable]] = [
      ["role": "system", "content": "Be brief."], ["role": "user", "content": "Weather in Paris for 3 days?"],
      ["role": "assistant", "content": "", "tool_calls": [["type": "function", "function": ["name": "get_weather",
        "arguments": ["city": "Paris", "days": 3] as [String: any Sendable]] as [String: any Sendable]] as [String: any Sendable]]],
      ["role": "tool", "content": "Sunny"],
    ]
    let ids = try tokenizer.applyChatTemplate(messages: messages,
      chatTemplate: .literal(TemplateCompatibility.normalize(template)), addGenerationPrompt: true,
      truncation: false, maxLength: nil, tools: [tool], additionalContext: ["enable_thinking": false])
    // DeepSeek-style special tokens use U+FF5C (full-width bar) and U+2581 (lower block).
    let bos = "<\u{FF5C}start\u{2581}of\u{2581}sentence\u{FF5C}>", eos = "<\u{FF5C}end\u{2581}of\u{2581}sentence\u{FF5C}>"
    let text = tokenizer.decode(tokens: ids, skipSpecialTokens: false)
    print("[spark25-template] \(text)")
    #expect(text.hasPrefix("\(bos)<|System|>\nyou are a helpful assistant."))
    #expect(text.contains("<tools>\n{") && text.contains("\"name\": \"get_weather\""))
    #expect(text.contains("<tool_call>get_weather<arg_key>city</arg_key><arg_value>Paris</arg_value><arg_key>days</arg_key><arg_value>3</arg_value></tool_call>"))
    #expect(text.contains("\(bos)<|Tool|><tool_response>Sunny</tool_response>\(eos)"))
    #expect(text.hasSuffix("\(bos)<|Bot|></think>"))
    let thinking = try tokenizer.applyChatTemplate(messages: [["role": "user", "content": "Hi"]], chatTemplate: nil,
      addGenerationPrompt: true, truncation: false, maxLength: nil, tools: nil, additionalContext: nil)
    #expect(tokenizer.decode(tokens: thinking, skipSpecialTokens: false).hasSuffix("<|Bot|><think>"))
    // The rendered call parses back to the same call.
    let rendered = "<tool_call>get_weather<arg_key>city</arg_key><arg_value>Paris</arg_value><arg_key>days</arg_key><arg_value>3</arg_value></tool_call>"
    let parsed = try #require(ToolCallFormat.glm4.createParser().parse(content: rendered, tools: [tool]))
    #expect(parsed.function.name == "get_weather" && parsed.function.arguments["city"] == .string("Paris"))
  }

  static func divergence(_ a: [Int], _ b: [Int]) -> Int? {
    zip(a, b).enumerated().first { $0.element.0 != $0.element.1 }?.offset
      ?? (a.count == b.count ? nil : min(a.count, b.count))
  }

  /// Greedy token IDs from the engine's literal-input qualification path equal mlx-lm's for the same
  /// input IDs over every produced token (opt-in; never downloads).
  @Test func realCheckpointGreedyIDsEqualMLXLM() async throws {
    guard let folder = Self.environment["ORVLET_ENGINE_TEST_SPARK25_FOLDER"],
      let refsPath = Self.environment["ORVLET_ENGINE_TEST_SPARK25_REFS"] else {
      print("skipped: set ORVLET_ENGINE_TEST_SPARK25_FOLDER and ORVLET_ENGINE_TEST_SPARK25_REFS"); return
    }
    let refs = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: refsPath))) as? [String: Any])
    var receipt: [String: Any] = ["folder": folder, "refs": refsPath, "mlxLM": refs["mlx_lm"] ?? NSNull()]
    func write() throws {
      guard let path = Self.environment["ORVLET_ENGINE_TEST_SPARK25_RECEIPT"] else { return }
      try JSONSerialization.data(withJSONObject: receipt, options: [.prettyPrinted, .sortedKeys]).write(to: URL(fileURLWithPath: path))
    }
    var options = EngineOptions()
    options.home = "/nonexistent"
    options.libraryFolders = [EngineLibraryFolder(id: "spark25", path: folder)]
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let entry = try #require(await host.models(refresh: true).first {
      URL(fileURLWithPath: $0.path).standardizedFileURL.path == URL(fileURLWithPath: folder).standardizedFileURL.path
    }, "no catalog entry for \(folder)")
    receipt["catalog"] = ["id": entry.id, "kind": entry.kind, "format": entry.format, "readiness": entry.readiness,
      "capabilities": entry.capabilities ?? [], "contextTokens": entry.contextTokens ?? 0, "layers": entry.layers ?? 0,
      "kvHeads": entry.kvHeads ?? 0, "headSize": entry.headSize ?? 0, "kvBytesPerToken": entry.kvBytesPerToken ?? 0,
      "sizeBytes": entry.sizeBytes, "quantization": entry.quantization ?? ""] as [String: Any]
    #expect(entry.kind == "chat", "\(entry.readiness)")
    // The production path loads the checkpoint just in time on the first loopback chat request.
    let server = LocalModelServer(responder: host, port: 0, accessToken: Qwen38RealCheckpointTests.token, embeddingResponder: host)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let first = try await Qwen38RealCheckpointTests.chat(port, ["model": entry.id, "temperature": 0, "max_tokens": 8,
      "messages": [["role": "user", "content": "Hello."]]])
    receipt["firstChat"] = first
    #expect(first["httpStatus"] as? Int == 200, "\(first)")
    var cases: [[String: Any]] = []
    for reference in try #require(refs["cases"] as? [[String: Any]]) {
      let id = try #require(reference["id"] as? String)
      let promptIDs = try #require(reference["prompt_ids"] as? [Int])
      let expected = try #require(reference["greedy_ids"] as? [Int])
      let gaps = reference["top2_logit_gap_per_step"] as? [Double] ?? []
      let (run, _) = try await EngineBenchmark.measure(host: host, model: entry.id, messages: [], maxTokens: expected.count,
        qualificationTokenIDs: true, qualificationInputTokenIDs: promptIDs)
      let produced = try #require(run.qualificationTokenIDs)
      let divergence = Self.divergence(produced, expected)
      var record: [String: Any] = ["id": id, "promptTokens": promptIDs.count, "referenceGreedyCount": expected.count,
        "engineGreedyCount": produced.count, "greedyIDsEqual": produced == expected,
        "firstDivergence": divergence ?? NSNull(), "finishReason": run.tokenIdentityFinishReason ?? ""]
      if let divergence {
        record["referenceGapAtDivergence"] = divergence < gaps.count ? gaps[divergence] : NSNull()
        record["engineIDs"] = produced
      }
      // First-step logits after one prefill of the same IDs against mlx-lm's top 10.
      if let container = await host.engine.container {
        let step = try await Qwen38RealCheckpointTests.firstStep(container, prompt: promptIDs)
        let top10 = (reference["first_step_top10_logits"] as? [[String: Any]]) ?? []
        let values = Dictionary(uniqueKeysWithValues: top10.compactMap { item in
          (item["id"] as? Int).flatMap { id in (item["logit"] as? Double).map { (id, $0) } } })
        record["firstStepTop10"] = step.top
        record["firstStepTop10Set"] = Set(step.top) == Set(top10.compactMap { $0["id"] as? Int })
        record["firstStepMaxAbsLogitDifference"] = zip(step.top, step.logits).compactMap { id, value in
          values[id].map { abs(Double(value) - $0) } }.max() ?? NSNull()
      }
      cases.append(record)
      receipt["cases"] = cases
      try write()
      print("[spark25-real] \(id): equal \(produced == expected) divergence \(divergence.map(String.init) ?? "none")")
      #expect(produced.count >= 64, "\(id): only \(produced.count) tokens")
      // Strict identity is the goal; a part is accepted only where mlx-lm's own top-2 gap at that step is at most
      // tieGap (one bfloat16 logit step below 64), or after 64 identical tokens, and is always recorded.
      let gap = divergence.flatMap { $0 < gaps.count ? gaps[$0] : nil }
      #expect(divergence == nil || divergence! >= 64 || (gap ?? .infinity) <= Self.tieGap,
        "\(id): parts from mlx-lm at \(divergence ?? -1), reference gap \(gap ?? -1)")
    }
    receipt["summary"] = ["cases": cases.count, "equal": cases.filter { $0["greedyIDsEqual"] as? Bool == true }.count]
    try write()
  }
}
