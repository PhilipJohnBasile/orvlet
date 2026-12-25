// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Audio input over the real HTTP path into the real MLX Gemma 4 Unified forward pass
// (specs/orvlet-engine-audio-input.md), with a tiny randomly initialized checkpoint generated here
// and the Gemma 4 tokenizer already on this Mac (ORVLET_ENGINE_TEST_GEMMA4_TOKENIZER names a folder
// with its tokenizer.json and tokenizer_config.json). Speech is synthesized with macOS `say`.
// Random weights prove the plumbing only: that a request's audio is validated, planned, framed,
// expanded into audio-token positions, embedded and changes what the model computes. They do not
// and cannot show that a model understands speech; that needs a real Gemma 4 Unified checkpoint.

import Foundation
import MLX
import MLXNN
import MLXVLM
import Testing
@testable import OrvletEngine

@Suite(.serialized) struct Gemma4UnifiedAudioProtocolTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "5", count: 64)
  static let tokenizerFolder = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_GEMMA4_TOKENIZER"]
  static let modelName = "tiny-gemma4-unified-audio"

  /// A two-layer Gemma 4 Unified with audio and vision embedders and random float16 weights.
  private func writeCheckpoint(in models: URL) throws -> URL {
    let folder = models.appendingPathComponent(Self.modelName, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let config: [String: Any] = [
      "model_type": "gemma4_unified", "architectures": ["Gemma4UnifiedForConditionalGeneration"],
      "text_config": [
        "model_type": "gemma4_unified_text", "hidden_size": 64, "num_hidden_layers": 2, "intermediate_size": 128,
        "num_attention_heads": 2, "num_key_value_heads": 1, "num_global_key_value_heads": 1, "head_dim": 32,
        "global_head_dim": 32, "vocab_size": 262_144, "vocab_size_per_layer_input": 262_144, "num_kv_shared_layers": 0,
        "hidden_size_per_layer_input": 0, "sliding_window": 64, "max_position_embeddings": 4096,
        "layer_types": ["sliding_attention", "full_attention"], "use_double_wide_mlp": false, "enable_moe_block": false,
        "attention_k_eq_v": false, "tie_word_embeddings": true, "rms_norm_eps": 1e-6, "final_logit_softcapping": 30.0,
      ],
      "audio_config": [
        "model_type": "gemma4_unified_audio", "audio_samples_per_token": 640, "audio_embed_dim": 640,
        "hidden_size": 640, "output_proj_dims": 640, "rms_norm_eps": 1e-6,
      ],
      "vision_config": [
        "model_type": "gemma4_unified_vision", "patch_size": 16, "pooling_kernel_size": 3, "mm_embed_dim": 32,
        "mm_posemb_size": 64, "num_soft_tokens": 16, "output_proj_dims": 32, "rms_norm_eps": 1e-6,
      ],
      "audio_token_id": 258_881, "boa_token_id": 256_000, "eoa_token_id": 258_883, "image_token_id": 258_880,
      "boi_token_id": 255_999, "eoi_token_id": 258_882, "video_token_id": 258_884,
      "audio_soft_tokens_per_image": 750, "audio_ms_per_token": 40, "vision_soft_tokens_per_image": 16,
      "tie_word_embeddings": true, "eos_token_id": [1, 106],
    ]
    let configData = try JSONSerialization.data(withJSONObject: config, options: [.sortedKeys])
    try configData.write(to: folder.appendingPathComponent("config.json"))
    let processor: [String: Any] = [
      "processor_class": "Gemma4UnifiedProcessor", "audio_seq_length": 750, "audio_ms_per_token": 40,
      "audio_token_id": 258_881, "image_token_id": 258_880, "boi_token_id": 255_999, "eoi_token_id": 258_882,
      "image_seq_length": 16, "max_soft_tokens": 16, "patch_size": 16, "pooling_kernel_size": 3,
    ]
    try JSONSerialization.data(withJSONObject: processor).write(to: folder.appendingPathComponent("processor_config.json"))
    let source = URL(fileURLWithPath: try #require(Self.tokenizerFolder), isDirectory: true)
    // The Hugging Face cache stores files as symbolic links into its blobs; copy the bytes.
    try Data(contentsOf: source.appendingPathComponent("tokenizer.json")).write(to: folder.appendingPathComponent("tokenizer.json"))
    var tokenizerConfig = try #require(try JSONSerialization.jsonObject(
      with: Data(contentsOf: source.appendingPathComponent("tokenizer_config.json"))) as? [String: Any])
    // A plain Gemma turn template for the fixture; the checkpoint's own template is not on disk.
    tokenizerConfig["chat_template"] = """
      {{ bos_token }}{% for message in messages %}<|turn>{{ message['role'] }}
      {% if message['content'] is string %}{{ message['content'] }}{% else %}{% for item in message['content'] %}{% if item['type'] == 'text' %}{{ item['text'] }}{% endif %}{% endfor %}{% endif %}<turn|>
      {% endfor %}{% if add_generation_prompt %}<|turn>model
      {% endif %}
      """
    try JSONSerialization.data(withJSONObject: tokenizerConfig).write(to: folder.appendingPathComponent("tokenizer_config.json"))

    let model = Gemma4Unified(try JSONDecoder().decode(Gemma4UnifiedConfiguration.self, from: configData))
    var weights: [String: MLXArray] = [:]
    for (key, value) in model.parameters().flattened() { weights[key] = value.asType(.float16) }
    #expect(weights.keys.contains { $0.contains("embed_audio") }, "the audio embedder has weights")
    try MLX.save(arrays: weights, url: folder.appendingPathComponent("model.safetensors"))
    return folder
  }

  private func speech(_ text: String) throws -> Data {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-unified-audio-\(UUID().uuidString).wav")
    defer { try? FileManager.default.removeItem(at: url) }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/say")
    process.arguments = ["-o", url.path, "--file-format=WAVE", "--data-format=LEI16@16000", text]
    try process.run()
    process.waitUntilExit()
    return try Data(contentsOf: url)
  }

  private func post(_ port: UInt16, _ path: String, _ object: [String: Any]) async throws -> (status: Int, json: [String: Any]) {
    let reply = try await http(port, "POST", path: path, token: Self.token,
      body: try JSONSerialization.data(withJSONObject: object), contentType: "application/json")
    return (reply.status, (try? JSONSerialization.jsonObject(with: reply.body) as? [String: Any]) ?? [:])
  }

  private func messages(_ wav: Data) -> [[String: Any]] {
    [["role": "user", "content": [
      ["type": "input_audio", "input_audio": ["data": wav.base64EncodedString(), "format": "wav"]],
      ["type": "text", "text": "What was said?"],
    ]]]
  }

  @Test(.enabled(if: tokenizerFolder != nil)) func audioTravelsTheHTTPPathIntoTheUnifiedForwardPass() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-unified-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: root) }
    let models = root.appendingPathComponent("models", isDirectory: true)
    _ = try writeCheckpoint(in: models)
    var options = EngineOptions()
    options.home = root.path
    options.modelsDirectory = models.path
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    let id = "orvlet/\(Self.modelName)"
    let listed = await host.models(refresh: true)
    print("[unified-audio] fixture files: \((try? FileManager.default.contentsOfDirectory(atPath: models.appendingPathComponent(Self.modelName).path)) ?? [])")
    print("[unified-audio] library: \(listed.map { "\($0.id) \($0.kind) \($0.readiness)" })")
    let entry = try #require(listed.first { $0.id == id }, "the fixture is in the library")
    print("[unified-audio] library entry: kind \(entry.kind), capabilities \(entry.capabilities ?? []), readiness \(entry.readiness)")
    #expect(entry.capabilities?.contains("audio") == true, "the library reports audio input for the desktop")
    let server = LocalModelServer(responder: host, port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))

    let first = try speech("Turn on the kitchen lights.")
    let second = try speech("Please open the settings window and check the network.")
    var firstLogprobs: [[Double]] = []
    var promptTokens: [Int] = []
    for wav in [first, first, second] {
      let reply = try await post(port, "/v1/chat/completions", ["model": id, "temperature": 0, "max_tokens": 4,
        "logprobs": true, "top_logprobs": 5, "messages": messages(wav)])
      #expect(reply.status == 200, "\(reply.json)")
      if reply.status != 200 { print("[unified-audio] refused: \(reply.json)") }
      let choice = (reply.json["choices"] as? [[String: Any]])?.first
      let content = ((choice?["logprobs"] as? [String: Any])?["content"] as? [[String: Any]])?.first
      let top = (content?["top_logprobs"] as? [[String: Any]] ?? []).compactMap { ($0["logprob"] as? NSNumber)?.doubleValue }
      print("[unified-audio] usage \(reply.json["usage"] ?? "none"), first-token top logprobs \(top)")
      firstLogprobs.append(top)
      promptTokens.append((reply.json["usage"] as? [String: Any])?["prompt_tokens"] as? Int ?? 0)
    }
    // The audio occupies its planned positions: ceil(duration / 40 ms) audio tokens plus begin and end markers.
    let duration = try audioDuration(first)
    let planned = Int((duration * 1000 / 40).rounded(.up)) + 2
    let rendered = try await post(port, "/apply-template", ["model": id, "messages": messages(first)])
    print("[unified-audio] apply-template \(rendered.json["tokens"] ?? "none"); prompt tokens \(promptTokens); planned audio positions \(planned)")
    #expect(rendered.status == 200)
    #expect(rendered.json["tokens"] as? Int == promptTokens[0])
    let textOnly = try await post(port, "/apply-template", ["model": id, "messages": [["role": "user", "content": "What was said?"]]])
    let textTokens = try #require(textOnly.json["tokens"] as? Int)
    #expect(promptTokens[0] >= textTokens + planned - 4 && promptTokens[0] <= textTokens + planned + 4,
      "prompt \(promptTokens[0]) = text \(textTokens) + audio \(planned)")
    #expect(promptTokens[2] > promptTokens[0], "the longer clip occupies more audio positions")
    // Deterministic for the same audio, and the audio changes the computation: the first-token
    // distribution of the same clip repeats, and another clip's differs.
    #expect(!firstLogprobs[0].isEmpty)
    #expect(zip(firstLogprobs[0], firstLogprobs[1]).allSatisfy { abs($0 - $1) < 1e-3 })
    #expect(zip(firstLogprobs[0], firstLogprobs[2]).contains { abs($0 - $1) > 1e-3 },
      "different audio changes the model's output distribution")

    // Audio is refused, not dropped, by the Anthropic route.
    let anthropic = try await post(port, "/v1/messages", ["model": id, "max_tokens": 8, "messages": [["role": "user", "content": [
      ["type": "input_audio", "input_audio": ["data": first.base64EncodedString(), "format": "wav"]]]]]])
    #expect(anthropic.status == 400)
    await host.shutdown()
  }

  private func audioDuration(_ wav: Data) throws -> Double {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-unified-duration-\(UUID().uuidString).wav")
    try wav.write(to: url)
    defer { try? FileManager.default.removeItem(at: url) }
    return try AppleSpeechTranscriber.inspect(url).duration
  }
}
