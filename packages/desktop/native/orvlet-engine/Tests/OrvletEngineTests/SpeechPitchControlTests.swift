// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pitch control for Apple system speech (specs/neural-voice-synthesis.md, "Speech request"): request
// bounds, the explicit emotion refusal, and the rendered audio's fundamental frequency moving with the
// requested semitones on a real installed voice. No neural model is involved or claimed.

import Foundation
import Testing
@testable import OrvletEngine

/// A regular installed English voice (not a novelty voice), else any English voice.
private func plainEnglishVoice() throws -> String {
  let voices = NativeSpeechVoice.catalog().filter { $0.language.hasPrefix("en") }
  let plain = voices.first { $0.id.contains("Samantha") } ?? voices.first { $0.id.hasPrefix("com.apple.voice.") }
  return try #require(plain ?? voices.first).id
}

/// Median fundamental frequency (Hz) of voiced 40 ms frames of 24 kHz PCM16, by autocorrelation.
private func medianPitch(_ audio: NativeSpeechAudio) -> Double? {
  let samples: [Double] = audio.pcm.withUnsafeBytes { raw in
    stride(from: 0, to: raw.count - 1, by: 2).map { Double(Int16(bitPattern: UInt16(raw[$0]) | UInt16(raw[$0 + 1]) << 8)) / 32_768 }
  }
  let rate = Double(NativeSpeechAudio.sampleRate), frame = 960
  let shortestLag = Int(rate / 500), longestLag = Int(rate / 60)
  var pitches: [Double] = []
  for start in stride(from: 0, to: samples.count - frame - longestLag, by: frame) {
    let window = samples[start..<(start + frame + longestLag)]
    let base = window.startIndex
    let energy = (0..<frame).reduce(0.0) { $0 + window[base + $1] * window[base + $1] }
    guard energy / Double(frame) > 1e-4 else { continue }
    var bestLag = 0, best = 0.0
    for lag in shortestLag...longestLag {
      var sum = 0.0
      for index in 0..<frame { sum += window[base + index] * window[base + index + lag] }
      let normalized = sum / energy
      if normalized > best { best = normalized; bestLag = lag }
    }
    if best > 0.5, bestLag > 0 { pitches.append(rate / Double(bestLag)) }
  }
  guard pitches.count >= 5 else { return nil }
  return pitches.sorted()[pitches.count / 2]
}

@Suite(.serialized) struct SpeechPitchControlTests {
  private func request(_ extra: String) throws -> LocalSpeechSynthesisRequest {
    try LocalSpeechSynthesisRequest(body: Data(
      #"{"model":"apple-speech","input":"Hello there.","voice":"v","response_format":"wav"\#(extra)}"#.utf8))
  }

  @Test func pitchIsBoundedAndEmotionIsRefusedExplicitly() throws {
    #expect(try request("").pitchMultiplier == 1)
    #expect(abs(try request(#","pitch":12"#).pitchMultiplier - 2) < 1e-6)
    #expect(abs(try request(#","pitch":-12"#).pitchMultiplier - 0.5) < 1e-6)
    #expect(abs(try request(#","pitch":7"#).pitchMultiplier - Float(pow(2, 7.0 / 12))) < 1e-6)
    #expect(try request(#","emotion":"neutral""#).pitchMultiplier == 1)
    for bad in [#","pitch":13"#, #","pitch":-12.5"#, #","pitch":true"#, #","pitch":"high""#, #","emotion":"excited""#,
      #","emotion":"calm""#, #","emotion":1"#] {
      #expect(throws: LocalAPIInputError.self, "\(bad)") { try request(bad) }
    }
  }

  @Test func renderedPitchRisesAboutAnOctaveButFallsLessOnAppleVoices() async throws {
    let voice = try plainEnglishVoice()
    let text = "The weather today is calm and clear, with a light breeze over the water."
    var measured: [Double: Double] = [:]
    for semitones in [-12.0, 0, 6, 12] {
      let multiplier = Float(pow(2, semitones / 12))
      let audio = try await NativeSpeechSynthesis.render(text: text, voiceID: voice, pitchMultiplier: multiplier)
      measured[semitones] = try #require(medianPitch(audio), "voiced frames at \(semitones) semitones")
    }
    let low = try #require(measured[-12]), normal = try #require(measured[0])
    let raised = try #require(measured[6]), high = try #require(measured[12])
    print("[pitch] \(voice): -12 st \(Int(low)) Hz, 0 st \(Int(normal)) Hz, +6 st \(Int(raised)) Hz, +12 st \(Int(high)) Hz")
    // An octave up doubles the fundamental. Apple's voices lower less than they raise: the same
    // multiplier of 0.5 measured about 13% lower on the compact Samantha voice, so only the direction
    // is required downward.
    #expect(high / normal > 1.6, "+12 semitones raises the voice about an octave")
    #expect(raised > normal * 1.15 && raised < high, "+6 semitones lies between")
    #expect(low < normal * 0.95, "lowering the pitch lowers the voice")
  }

  @Test func theSpeechRouteAcceptsPitchAndRefusesEmotion() async throws {
    let token = String(repeating: "d", count: 64)
    let server = LocalModelServer(responder: PitchNoChat(), port: 0, accessToken: token,
      speechResponder: EngineSpeechHost())
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let voice = try plainEnglishVoice()
    let body = Data(#"{"model":"apple-speech","input":"Pitch check.","voice":"\#(voice)","response_format":"wav","pitch":5}"#.utf8)
    let spoken = try await http(port, "POST", path: "/v1/audio/speech", token: token, body: body, contentType: "application/json")
    #expect(spoken.status == 200)
    #expect(String(decoding: spoken.body.prefix(4), as: UTF8.self) == "RIFF")
    let emotional = Data(#"{"model":"apple-speech","input":"Hi.","voice":"\#(voice)","response_format":"wav","emotion":"excited"}"#.utf8)
    let refused = try await http(port, "POST", path: "/v1/audio/speech", token: token, body: emotional, contentType: "application/json")
    #expect(refused.status == 400)
    #expect(String(decoding: refused.body, as: UTF8.self).contains("does not support emotion"))
  }
}

private struct PitchNoChat: LocalModelResponding {
  func modelIdentifiers() async -> [String] { [] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "no chat")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "no chat")
  }
}
