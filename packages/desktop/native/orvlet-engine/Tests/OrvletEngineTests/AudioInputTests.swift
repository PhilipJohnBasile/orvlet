// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing

@testable import OrvletEngine

@Suite struct AudioInputTests {
  private func model(
    samplesPerToken: Int = 640, embedDimension: Int = 640,
    millisecondsPerToken: Int = 40,
    audioTokenID: Int = 258_881
  ) -> [String: Any] {
    [
      "model_type": "gemma4_unified", "audio_token_id": audioTokenID,
      "audio_ms_per_token": millisecondsPerToken,
      "boa_token_id": 256_000, "eoa_token_index": 258_883,
      "audio_config": [
        "audio_samples_per_token": samplesPerToken, "audio_embed_dim": embedDimension,
      ],
    ]
  }

  private func processor(
    sequenceLength: Int = 750, millisecondsPerToken: Int = 40,
    audioTokenID: Int = 258_881
  ) -> [String: Any] {
    [
      "audio_seq_length": sequenceLength, "audio_ms_per_token": millisecondsPerToken,
      "audio_token_id": audioTokenID,
    ]
  }

  private func refusal(_ body: () throws -> Any) -> String {
    do {
      _ = try body()
      return "accepted"
    } catch { return String(describing: error) }
  }

  private func chat(_ content: Any, role: String = "user") throws -> LocalInferenceRequest {
    let body = try JSONSerialization.data(withJSONObject: [
      "model": "m", "messages": [["role": role, "content": content]],
    ])
    return try LocalAPIRequest(body: body, anthropic: false).inference
  }

  @Test func openAIInputAudioValidatesInlineDataAndFormat() throws {
    let wav = Data("RIFF".utf8).base64EncodedString()
    let audio = try EngineAudioInput.openAI(["data": wav, "format": "WAV"])
    #expect(audio.format == .wav)
    #expect(audio.encodedBytes == wav.utf8.count)
    #expect(!audio.placeholder.isEmpty)
    #expect(
      refusal { try EngineAudioInput.openAI(["data": "!!!", "format": "wav"]) }.contains("base64"))
    #expect(
      refusal { try EngineAudioInput.openAI(["data": wav, "format": "ogg"]) }.contains("format"))
    #expect(
      refusal {
        try EngineAudioInput.openAI(["data": wav, "format": "wav", "url": "file:///tmp/a.wav"])
      }.contains("only"))
  }

  @Test func openAIChatKeepsAudioAtItsContentPositionAndRefusesUnsupportedLocations() throws {
    let encoded = Data("RIFF".utf8).base64EncodedString()
    let content: [[String: Any]] = [
      ["type": "text", "text": "transcribe this: "],
      ["type": "input_audio", "input_audio": ["data": encoded, "format": "wav"]],
      ["type": "text", "text": " then answer."],
    ]
    let request = try chat(content)
    let message = try #require(request.messages.first)
    let audio = try #require(message.audios.first)
    #expect(message.audios.count == 1)
    #expect(message.content.contains("transcribe this:"))
    #expect(message.content.contains(audio.placeholder))
    #expect(message.content.contains("then answer."))
    #expect(!message.content.contains(encoded))
    #expect(EngineImageInput.hasAudio(request))
    #expect(
      EngineImageInput.admissionTokens(request) == EngineAudioInput.maximumAudioSequenceTokens + 2)

    let part: [String: Any] = [
      "type": "input_audio", "input_audio": ["data": "!!!", "format": "wav"],
    ]
    #expect(
      refusal { try chat([part, part]) }.contains("one audio input"),
      "duplicate audio must be refused before decoding")
    #expect(refusal { try chat([part], role: "assistant") }.contains("user messages only"))
    #expect(refusal { try chat([part], role: "system") }.contains("user messages only"))
    #expect(
      refusal {
        let body = try JSONSerialization.data(withJSONObject: [
          "model": "m",
          "messages": [
            ["role": "user", "content": "question"],
            ["role": "assistant", "content": "done"],
          ], "system": [part],
        ])
        return try LocalAPIRequest(body: body, anthropic: true)
      }.contains("user messages only"))
  }

  @Test func modelContractUsesReferenceAudioGeometryAndRefusesMismatch() throws {
    let plan = try EngineAudioInput.plan(
      modelConfiguration: model(), processorConfiguration: processor(), duration: 0.040_062_5)
    #expect(plan.sampleRate == 16_000)
    #expect(plan.samplesPerToken == 640)
    #expect(plan.plannedAudioTokens == 2)
    #expect(plan.admissionTokens == 4, "admission includes BOA and EOA positions")
    #expect(
      refusal {
        try EngineAudioInput.plan(
          modelConfiguration: model(embedDimension: 320), processorConfiguration: processor(),
          duration: 0.04)
      }.contains("inconsistent"))
    #expect(
      refusal {
        try EngineAudioInput.plan(
          modelConfiguration: model(), processorConfiguration: processor(millisecondsPerToken: 20),
          duration: 0.04)
      }.contains("inconsistent"))
    #expect(
      refusal {
        try EngineAudioInput.plan(
          modelConfiguration: model(millisecondsPerToken: 20), processorConfiguration: processor(),
          duration: 0.04)
      }.contains("inconsistent"))
    #expect(
      refusal {
        try EngineAudioInput.plan(
          modelConfiguration: model(), processorConfiguration: processor(audioTokenID: 999),
          duration: 0.04)
      }.contains("inconsistent"))
    #expect(
      refusal {
        try EngineAudioInput.plan(
          modelConfiguration: ["model_type": "gemma4", "audio_config": [:]],
          processorConfiguration: processor(), duration: 0.04)
      }.contains("does not support audio"))
    #expect(
      refusal {
        try EngineAudioInput.plan(
          modelConfiguration: model(), processorConfiguration: processor(sequenceLength: 1),
          duration: 0.040_062_5)
      }.contains("limit"))
    #expect(
      refusal {
        try EngineAudioInput.plan(
          modelConfiguration: model(samplesPerToken: Int.max, embedDimension: Int.max),
          processorConfiguration: processor(), duration: 0.04)
      }.contains("inconsistent"))
    #expect(
      refusal {
        try EngineAudioInput.plan(
          modelConfiguration: model(), processorConfiguration: processor(sequenceLength: Int.max),
          duration: 0.04)
      }.contains("inconsistent"))
    #expect(
      refusal {
        try EngineAudioInput.plan(
          modelConfiguration: model(),
          processorConfiguration: processor(millisecondsPerToken: Int.max), duration: 0.04)
      }.contains("inconsistent"))
    #expect(
      try EngineAudioInput.maximumSampleCount(audioTokens: 750, samplesPerToken: 640) == 480_000)
    #expect(
      refusal {
        try EngineAudioInput.maximumSampleCount(audioTokens: Int.max, samplesPerToken: Int.max)
      }.contains("outside the supported range"))
  }

  @Test func featureFramesMatchUnifiedWaveformPaddingAndTokenExpansion() throws {
    let samples = (0..<641).map { Float($0) / 1000 }
    let frames = try EngineAudioInput.framedSamples(samples, samplesPerToken: 640)
    #expect(frames.count == 2)
    #expect(frames[0] == Array(samples[..<640]))
    #expect(frames[1].count == 640)
    #expect(frames[1][0] == samples[640])
    #expect(frames[1].dropFirst().allSatisfy { $0 == 0 })

    let plan = try EngineAudioInput.plan(
      modelConfiguration: model(), processorConfiguration: processor(), duration: 0.040_062_5)
    #expect(
      try EngineAudioInput.expandPromptTokens(
        [1, 20, 21, 30], markerTokens: [20, 21], audioTokenCount: 2, plan: plan)
        == [1, 256_000, 258_881, 258_881, 258_883, 30])
    #expect(
      try EngineAudioInput.expandPromptTokens(
        [1, 20, 21, 30], markerTokens: [20, 21], audioTokenCount: 1, plan: plan)
        == [1, 256_000, 258_881, 258_883, 30])
    #expect(
      refusal {
        try EngineAudioInput.expandPromptTokens(
          [1, 20, 21, 30, 20, 21], markerTokens: [20, 21], audioTokenCount: 2, plan: plan)
      }.contains("marker"))
  }

  @Test func localPCMValidationAndDecodeRemoveTemporaryUploads() throws {
    let pcm = (0..<641).map { Int16(($0 % 128) * 128) }
    let wav = waveFile(samples: pcm)
    let audio = try EngineAudioInput.openAI(["data": wav.base64EncodedString(), "format": "wav"])
    let temp = FileManager.default.temporaryDirectory.appendingPathComponent(
      "orvlet-audio-test-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: temp, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: temp) }

    let plan = try audio.validateAndPlan(
      modelConfiguration: model(), processorConfiguration: processor(), temporaryDirectory: temp)
    #expect(plan.plannedAudioTokens == 2)
    #expect(
      try FileManager.default.contentsOfDirectory(atPath: temp.path).isEmpty,
      "inspection removes its private temporary file")
    let decoded = try audio.decodeMono16k(plan: plan, temporaryDirectory: temp)
    #expect(decoded.count == pcm.count)
    #expect(abs(decoded[0] - Float(pcm[0]) / 32768) < 0.0001)
    #expect(abs(decoded[640] - Float(pcm[640]) / 32768) < 0.0001)
    #expect(
      try FileManager.default.contentsOfDirectory(atPath: temp.path).isEmpty,
      "decode removes its private temporary file")
  }

  private func waveFile(samples: [Int16], sampleRate: UInt32 = 16_000) -> Data {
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
