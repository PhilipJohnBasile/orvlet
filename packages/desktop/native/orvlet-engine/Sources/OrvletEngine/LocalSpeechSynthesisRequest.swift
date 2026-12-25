// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: a responder protocol without the earlier project's workspace types, and the
// neural speech model's request fields (specs/neural-voice-synthesis.md).

import AVFAudio
import Foundation

struct LocalSpeechSynthesisRequest: Sendable {
  static let maximumBodyBytes = 65_536
  let model: String
  let input: String
  let voice: String
  let format: String
  let rate: Float
  /// `AVSpeechUtterance.pitchMultiplier` for the requested `pitch` in semitones
  /// (specs/neural-voice-synthesis.md); 1 when absent.
  let pitchMultiplier: Float
  /// Speed, pitch and emotion for the neural model (`qwen3-tts-1.7b`); nil for Apple speech.
  let neural: NeuralSpeechControls?
  /// The neural model's language (a TTSKit Qwen3 language); nil for Apple speech.
  let language: String?
  /// `stream_format: "audio"`: the caller reads 24 kHz PCM as it is generated (`response_format`
  /// must then be `pcm`). Apple Speech yields buffers incrementally; the neural model emits the
  /// finished audio in chunks.
  let streaming: Bool
  var isNeural: Bool { neural != nil }

  private static var emotionList: String { NeuralSpeechControls.Emotion.allCases.map(\.rawValue).joined(separator: ", ") }

  init(body: Data) throws {
    guard body.count <= Self.maximumBodyBytes,
      let value = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
      Set(value.keys).isSubset(of: ["model", "input", "voice", "response_format", "speed", "pitch", "emotion", "instructions",
        "stream_format", "stream", "language"]),
      let model = value["model"] as? String, !model.isEmpty, model.utf8.count <= 256,
      let input = value["input"] as? String, !input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      input.unicodeScalars.count <= 4096, input.utf8.count <= 32_768 else {
      throw LocalAPIInputError.invalid("Speech requires model, input (1–4096 characters), voice and response_format in a JSON body up to 64 KiB.")
    }
    self.model = model; self.input = input
    let neuralModel = model == NeuralSpeechModel.modelID
    let voiceHelp = neuralModel
      ? "Use a neural voice id from GET /v1/audio/neural-speech (\(NeuralSpeechModel.voices.map(\.id).joined(separator: ", ")))."
      : "Use an installed Apple voice identifier from GET /v1/audio/voices."
    if let id = value["voice"] as? String { voice = id }
    else if let object = value["voice"] as? [String: String], object.count == 1, let id = object["id"] { voice = id }
    else { throw LocalAPIInputError.invalid(voiceHelp) }
    guard !voice.isEmpty, voice.utf8.count <= 256,
      let format = value["response_format"] as? String, ["wav", "pcm"].contains(format) else {
      throw LocalAPIInputError.invalid("Explicitly choose response_format wav or pcm (24 kHz mono signed 16-bit little-endian). Compressed formats are unavailable.")
    }
    self.format = format
    if let stream = value["stream_format"], stream as? String != "audio" {
      throw LocalAPIInputError.invalid("Use stream_format audio. Speech event streaming is unavailable.")
    }
    self.streaming = value["stream_format"] as? String == "audio" || (value["stream"] as? Bool == true)
    if streaming, format != "pcm" {
      throw LocalAPIInputError.invalid("Streaming speech needs response_format pcm; a WAV header needs the finished length.")
    }
    var speed = 1.0
    if let raw = value["speed"] {
      guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        number.doubleValue.isFinite, (0.25...2).contains(number.doubleValue) else {
        throw LocalAPIInputError.invalid(neuralModel
          ? "Neural speech supports speed 0.25–2.0, relative to the model's normal pace."
          : "Apple speech supports speed 0.25–2.0, relative to its default speaking rate.")
      }
      speed = number.doubleValue
    }
    rate = min(AVSpeechUtteranceMaximumSpeechRate, max(AVSpeechUtteranceMinimumSpeechRate, AVSpeechUtteranceDefaultSpeechRate * Float(speed)))
    var semitones = 0.0
    if let raw = value["pitch"] {
      guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
        number.doubleValue.isFinite, (-12...12).contains(number.doubleValue) else {
        throw LocalAPIInputError.invalid("pitch must be a number of semitones from -12 to 12.")
      }
      semitones = number.doubleValue
    }
    // 2^(±12/12) is exactly Apple's documented 0.5–2.0 pitch multiplier range.
    pitchMultiplier = Float(pow(2, semitones / 12))
    let emotion: Any? = value["emotion"].flatMap { $0 is NSNull ? nil : $0 }
    let language: Any? = value["language"].flatMap { $0 is NSNull ? nil : $0 }
    let instructions: Any? = value["instructions"].flatMap { $0 is NSNull || ($0 as? String) == "" ? nil : $0 }
    if neuralModel {
      let voiceID = voice
      guard NeuralSpeechModel.voices.contains(where: { $0.id == voiceID }) else { throw LocalAPIInputError.invalid(voiceHelp) }
      if instructions != nil {
        throw LocalAPIInputError.invalid("Neural speech takes its style from emotion (\(Self.emotionList)), not free-form instructions.")
      }
      guard emotion == nil || emotion is String,
        let controls = try? NeuralSpeechControls(speed: speed, pitchSemitones: semitones, emotion: emotion as? String ?? "neutral") else {
        throw LocalAPIInputError.invalid("emotion must be one of \(Self.emotionList).")
      }
      neural = controls
      if let language {
        guard let name = language as? String, NeuralSpeechModel.languages.contains(name) else {
          throw LocalAPIInputError.invalid("language must be one of \(NeuralSpeechModel.languages.joined(separator: ", ")).")
        }
        self.language = name
      } else {
        self.language = "english"
      }
    } else {
      neural = nil
      self.language = nil
      if instructions != nil {
        throw LocalAPIInputError.invalid("Apple system speech does not support voice instructions.")
      }
      if let emotion, emotion as? String != "neutral" {
        throw LocalAPIInputError.invalid(
          "Apple system speech does not support emotion. Use the neural speech model (\(NeuralSpeechModel.modelID)) for emotion.")
      }
      if language != nil {
        throw LocalAPIInputError.invalid("Apple system speech takes its language from the voice; language applies to the neural speech model.")
      }
    }
  }
}

protocol LocalSpeechSynthesisResponding: Sendable {
  func voices() async -> [NativeSpeechVoice]
  func synthesize(_ request: LocalSpeechSynthesisRequest) async throws -> NativeSpeechAudio
  /// Streams the same audio; the extension above provides the chunked fallback.
  func synthesizeStream(_ request: LocalSpeechSynthesisRequest,
    onChunk: @escaping @Sendable (Data) -> Void) async throws -> NativeSpeechAudio
  /// The neural speech model's manager, when this engine has one (specs/neural-voice-synthesis.md).
  func neuralSpeech() async -> EngineNeuralSpeech?
  func personalVoiceAuthorization() async -> String
  func requestPersonalVoiceAuthorization() async -> String
}

extension LocalSpeechSynthesisResponding {
  func neuralSpeech() async -> EngineNeuralSpeech? { nil }
  func personalVoiceAuthorization() async -> String { NativeSpeechSynthesis.personalVoiceAuthorizationState().rawValue }
  func requestPersonalVoiceAuthorization() async -> String { await NativeSpeechSynthesis.requestPersonalVoiceAuthorization().rawValue }
  /// A streaming request: Apple Speech hands over each converted PCM chunk while it renders; the
  /// neural model emits its finished audio once, in chunks (specs/neural-voice-synthesis.md).
  func synthesizeStream(_ request: LocalSpeechSynthesisRequest,
    onChunk: @escaping @Sendable (Data) -> Void) async throws -> NativeSpeechAudio {
    let audio = try await synthesize(request)
    onChunk(audio.pcm)
    return audio
  }
}
