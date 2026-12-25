// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Testing
@testable import OrvletEngine

@Suite("Neural speech controls, row 1189")
struct NeuralSpeechControlsRow1189Tests {
  @Test("defaults are neutral at normal speed and pitch")
  func defaults() throws {
    let controls = try NeuralSpeechControls()

    #expect(controls.speed == 1)
    #expect(controls.pitchSemitones == 0)
    #expect(controls.emotion == .neutral)
    #expect(controls.emotion.instruction == nil)
  }

  @Test("accepts inclusive supported speed and pitch bounds")
  func bounds() throws {
    #expect(try NeuralSpeechControls(speed: 0.25, pitchSemitones: -12).speed == 0.25)
    #expect(try NeuralSpeechControls(speed: 2, pitchSemitones: 12).pitchSemitones == 12)
  }

  @Test("rejects nonfinite and out-of-range speed and pitch")
  func invalidNumericControls() {
    #expect(throws: NeuralSpeechControls.ValidationError.invalidSpeed) {
      try NeuralSpeechControls(speed: .infinity)
    }
    #expect(throws: NeuralSpeechControls.ValidationError.invalidSpeed) {
      try NeuralSpeechControls(speed: 2.01)
    }
    #expect(throws: NeuralSpeechControls.ValidationError.invalidPitch) {
      try NeuralSpeechControls(pitchSemitones: .nan)
    }
    #expect(throws: NeuralSpeechControls.ValidationError.invalidPitch) {
      try NeuralSpeechControls(pitchSemitones: -12.01)
    }
  }

  @Test("maps only explicit emotion choices to deterministic style instructions")
  func emotionMapping() throws {
    for emotion in NeuralSpeechControls.Emotion.allCases {
      let controls = try NeuralSpeechControls(emotion: emotion.rawValue)
      if emotion == .neutral {
        #expect(controls.emotion.instruction == nil)
      } else {
        #expect(controls.emotion.instruction?.isEmpty == false)
      }
    }

    #expect(throws: NeuralSpeechControls.ValidationError.invalidEmotion) {
      try NeuralSpeechControls(emotion: "infer-from-text")
    }
  }
}
