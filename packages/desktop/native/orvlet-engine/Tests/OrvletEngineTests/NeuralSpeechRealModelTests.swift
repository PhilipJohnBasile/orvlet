// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// The real-model check of specs/neural-voice-synthesis.md, "Verification". Skipped unless
/// `ORVLET_NEURAL_TTS_MODEL_DIR` names an installed folder (`<engine state>/neural-speech/qwen3-tts-1.7b`,
/// the folder holding `installed/`). It never downloads: the folder must already validate. WAV files go
/// to `ORVLET_NEURAL_TTS_OUTPUT_DIR` (default: a temporary folder), never to the speakers.
@Suite("Neural speech real model")
struct NeuralSpeechRealModelTests {
  @Test func rendersEachEmotionAndThePitchAndSpeedControls() async throws {
    guard let root = ProcessInfo.processInfo.environment["ORVLET_NEURAL_TTS_MODEL_DIR"], !root.isEmpty else {
      print("skipped: set ORVLET_NEURAL_TTS_MODEL_DIR to an installed neural speech folder")
      return
    }
    let rootURL = URL(fileURLWithPath: root, isDirectory: true)
    // The layout's root is `<state>/neural-speech/qwen3-tts-1.7b`; pass its state directory.
    let state = rootURL.deletingLastPathComponent().deletingLastPathComponent()
    let installer = NeuralSpeechInstaller(stateDirectory: state, source: nil)
    let status = await installer.status()
    try #require(status.phase == .installed, "the folder does not validate: \(status.error ?? "")")
    let neural = EngineNeuralSpeech(installer: installer)
    let output = ProcessInfo.processInfo.environment["ORVLET_NEURAL_TTS_OUTPUT_DIR"].map { URL(fileURLWithPath: $0, isDirectory: true) }
      ?? FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-neural-tts-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)
    let text = "Orvlet is reading this sentence on this Mac, without the network."
    for emotion in NeuralSpeechControls.Emotion.allCases {
      let started = Date()
      let audio = try await neural.synthesize(text: text, voice: "ryan", language: "english",
        controls: try NeuralSpeechControls(emotion: emotion.rawValue))
      let file = output.appendingPathComponent("ryan-\(emotion.rawValue).wav")
      try audio.data(format: "wav").write(to: file)
      print("[neural-tts] \(emotion.rawValue): \(String(format: "%.2f", audio.duration)) s audio in \(String(format: "%.1f", Date().timeIntervalSince(started))) s -> \(file.path)")
      #expect(audio.duration > 1 && audio.duration < 30)
      let peak = audio.pcm.withUnsafeBytes { $0.bindMemory(to: Int16.self).map { abs(Int($0)) }.max() ?? 0 }
      #expect(peak > 1_000, "the rendering is not silent")
    }
    let base = try await neural.synthesize(text: text, voice: "serena", language: "english", controls: try NeuralSpeechControls())
    let shaped = try await neural.synthesize(text: text, voice: "serena", language: "english",
      controls: try NeuralSpeechControls(speed: 1.5, pitchSemitones: 4))
    try base.data(format: "wav").write(to: output.appendingPathComponent("serena-base.wav"))
    try shaped.data(format: "wav").write(to: output.appendingPathComponent("serena-fast-high.wav"))
    print("[neural-tts] serena base \(String(format: "%.2f", base.duration)) s, speed 1.5 pitch +4 \(String(format: "%.2f", shaped.duration)) s")
    #expect(shaped.duration < base.duration, "speed 1.5 shortens the rendering")
  }
}
