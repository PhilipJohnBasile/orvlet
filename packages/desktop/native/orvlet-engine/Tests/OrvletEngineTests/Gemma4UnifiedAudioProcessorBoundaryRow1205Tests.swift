// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon
import MLXVLM
import Testing

@testable import OrvletEngine

/// Keeps the locked mlx-swift-lm processor limitation explicit: Gemma4's message generator omits
/// `Chat.Message.audios`, and Gemma4UnifiedProcessor does not create `LMInput.audio`. Orvlet's own
/// adapter must prepare both audio features and token positions before calling the model.
@Suite struct Gemma4UnifiedAudioProcessorBoundaryRow1205Tests {
  /// Locates MLX's Metal library when this suite runs in its own test process.
  init() { MetalLibraryAnchor.register }

  @Test func openAIRequestKeepsAudioAtItsOriginalTextPositionWithoutInliningTheUpload() throws {
    let encodedAudio = row1205WaveFile(samples: [Int16](repeating: 8192, count: 640))
      .base64EncodedString()
    let audioPart: [String: Any] = [
      "type": "input_audio",
      "input_audio": ["data": encodedAudio, "format": "wav"],
    ]
    let body = try JSONSerialization.data(withJSONObject: [
      "model": "local",
      "messages": [
        [
          "role": "user",
          "content": [
            ["type": "text", "text": "before"], audioPart, ["type": "text", "text": "after"],
          ],
        ]
      ],
    ])

    let request = try LocalAPIRequest(body: body, anthropic: false)
    let message = try #require(request.inference.messages.first)
    let audio = try #require(message.audios.first)

    #expect(message.content == "before\(audio.placeholder)after")
    #expect(!message.content.contains(encodedAudio))
    #expect(EngineImageInput.hasAudio(request.inference))
    #expect(
      EngineImageInput.admissionTokens(request.inference) == EngineAudioInput
        .maximumAudioSequenceTokens + 2)
  }

  @Test func duplicateAudioPartsAreRejectedBeforePayloadDecoding() throws {
    let invalidAudioPart: [String: Any] = [
      "type": "input_audio",
      "input_audio": ["data": "not base64", "format": "wav"],
    ]
    let body = try JSONSerialization.data(withJSONObject: [
      "messages": [["role": "user", "content": [invalidAudioPart, invalidAudioPart]]]
    ])

    #expect(
      refusal { try LocalAPIRequest(body: body, anthropic: false) }.contains(
        "one audio input per request"))
  }

  @Test func validatedAudioBecomesMatchingTensorTokensAndMask() throws {
    let samples = Array(repeating: Int16(8192), count: 640)
    let encoded = row1205WaveFile(samples: samples).base64EncodedString()
    let audio = try EngineAudioInput.openAI(["data": encoded, "format": "wav"])
    let modelConfiguration: [String: Any] = [
      "model_type": "gemma4_unified", "audio_token_id": 258_881,
      "boa_token_id": 256_000, "eoa_token_index": 258_883,
      "audio_config": ["audio_samples_per_token": 640, "audio_embed_dim": 640],
    ]
    let processorConfiguration: [String: Any] = [
      "audio_token_id": 258_881, "audio_seq_length": 16, "audio_ms_per_token": 40,
    ]
    let temporaryDirectory = FileManager.default.temporaryDirectory
      .appendingPathComponent("orvlet-row-1205-audio-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(
      at: temporaryDirectory, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: temporaryDirectory) }

    let plan = try audio.validateAndPlan(
      modelConfiguration: modelConfiguration,
      processorConfiguration: processorConfiguration, temporaryDirectory: temporaryDirectory)
    let tokens = MLXArray([1, 11, 12, 30]).expandedDimensions(axis: 0)
    let mask = MLXArray([Int8](repeating: 1, count: 4), [1, 4])
    let input = LMInput(text: .init(tokens: tokens, mask: mask))
    let prepared = try EngineAudioInput.preparedInput(
      input, audio: audio,
      tokenizer: FixedAudioBoundaryTokenizer(), temporaryDirectory: temporaryDirectory)

    #expect(
      prepared.text.tokens.asArray(Int.self) == [
        1, plan.beginAudioTokenID,
        plan.audioTokenID, plan.endAudioTokenID, 30,
      ])
    #expect(prepared.text.mask?.shape == [1, 5])
    #expect(prepared.audio?.features.shape == [1, 1, 640])
    #expect(prepared.audio?.mask?.asArray(Bool.self) == [true])
    #expect(prepared.audio?.features.asArray(Float.self).count == 640)
    #expect(abs((prepared.audio?.features.asArray(Float.self).first ?? 0) - 0.25) < 0.001)
    #expect(try FileManager.default.contentsOfDirectory(atPath: temporaryDirectory.path).isEmpty)
  }

  @Test func preparedInputRefusesAnUploadWithoutModelAdmissionPlan() throws {
    let audio = try EngineAudioInput.openAI([
      "data": Data("RIFF".utf8).base64EncodedString(), "format": "wav",
    ])
    let input = LMInput(tokens: MLXArray([1, 11, 12, 30]))
    #expect(
      refusal {
        try EngineAudioInput.preparedInput(
          input, audio: audio, tokenizer: FixedAudioBoundaryTokenizer())
      }.contains("validated audio plan"))
  }

  @Test func modelPlanRefusesOverflowingAudioDimensionsBeforeAdmissionMath() throws {
    let ordinaryProcessor: [String: Any] = [
      "audio_token_id": 258_881, "audio_seq_length": 16, "audio_ms_per_token": 40,
    ]
    let oversizedSampleModel: [String: Any] = [
      "model_type": "gemma4_unified", "audio_token_id": 258_881,
      "audio_config": ["audio_samples_per_token": Int.max, "audio_embed_dim": Int.max],
    ]
    #expect(
      refusal {
        try EngineAudioInput.plan(
          modelConfiguration: oversizedSampleModel,
          processorConfiguration: ordinaryProcessor, duration: 0.04)
      }.contains("inconsistent"))

    let ordinaryModel: [String: Any] = [
      "model_type": "gemma4_unified", "audio_token_id": 258_881,
      "audio_config": ["audio_samples_per_token": 640, "audio_embed_dim": 640],
    ]
    let oversizedProcessor: [String: Any] = [
      "audio_token_id": 258_881, "audio_seq_length": Int.max, "audio_ms_per_token": Int.max,
    ]
    #expect(
      refusal {
        try EngineAudioInput.plan(
          modelConfiguration: ordinaryModel,
          processorConfiguration: oversizedProcessor, duration: 0.04)
      }.contains("inconsistent"))
  }

  @Test func pinnedGeneratorAndProcessorDoNotPrepareAttachedAudio() async throws {
    let samples = MLXArray.zeros([640])
    let audio: UserInput.Audio = .array(samples)
    let generated = Gemma4MessageGenerator().generate(
      message: .user("Describe this recording.", audios: [audio]))
    let content = try #require(generated["content"] as? [[String: String]])
    #expect(!content.contains { $0["type"] == "audio" })

    let data = Data(#"{"processor_class":"Gemma4UnifiedProcessor"}"#.utf8)
    let configuration = try JSONDecoder().decode(
      Gemma4UnifiedProcessorConfiguration.self, from: data)
    let processor = Gemma4UnifiedProcessor(configuration, tokenizer: FixedAudioBoundaryTokenizer())
    let input = UserInput(
      prompt: "Describe this recording.",
      audios: [audio])

    let prepared = try await processor.prepare(input: input)

    #expect(prepared.audio.map { _ in true } == nil)
    let tokens = prepared.text.tokens.asArray(Int.self)
    #expect(tokens == [11, 12])
    #expect(!tokens.contains(configuration.audioTokenId))
  }

  private func refusal(_ body: () throws -> Any) -> String {
    do {
      _ = try body()
      return "accepted"
    } catch { return String(describing: error) }
  }

  private func row1205WaveFile(samples: [Int16], sampleRate: UInt32 = 16_000) -> Data {
    var output = Data()
    func word(_ value: UInt16) {
      var value = value.littleEndian
      withUnsafeBytes(of: &value) { output.append(contentsOf: $0) }
    }
    func dword(_ value: UInt32) {
      var value = value.littleEndian
      withUnsafeBytes(of: &value) { output.append(contentsOf: $0) }
    }
    let pcmBytes = samples.count * MemoryLayout<Int16>.size
    output.append(Data("RIFF".utf8))
    dword(UInt32(36 + pcmBytes))
    output.append(Data("WAVEfmt ".utf8))
    dword(16)
    word(1)
    word(1)
    dword(sampleRate)
    dword(sampleRate * 2)
    word(2)
    word(16)
    output.append(Data("data".utf8))
    dword(UInt32(pcmBytes))
    for sample in samples { word(UInt16(bitPattern: sample)) }
    return output
  }
}

private struct FixedAudioBoundaryTokenizer: Tokenizer {
  var bosToken: String? { nil }
  var eosToken: String? { nil }
  var unknownToken: String? { nil }

  func encode(text: String, addSpecialTokens: Bool) -> [Int] { [11, 12] }
  func decode(tokenIds: [Int], skipSpecialTokens: Bool) -> String { "" }
  func convertTokenToId(_ token: String) -> Int? { nil }
  func convertIdToToken(_ id: Int) -> String? { nil }

  func applyChatTemplate(
    messages: [[String: any Sendable]],
    tools: [[String: any Sendable]]?,
    additionalContext: [String: any Sendable]?
  ) throws -> [Int] {
    [11, 12]
  }
}
