// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The bounded controls shared by the Engine API and the local neural speech backend.
/// Emotion is an explicit caller choice; Orvlet never infers it from speech text.
struct NeuralSpeechControls: Sendable, Equatable {
  enum Emotion: String, CaseIterable, Sendable {
    case neutral
    case calm
    case friendly
    case excited
    case serious

    /// TTSKit's 1.7B model accepts a natural-language style instruction. Neutral deliberately
    /// omits one so the selected model's ordinary delivery remains the baseline.
    var instruction: String? {
      switch self {
      case .neutral: nil
      case .calm: "Speak calmly and evenly, with measured pauses."
      case .friendly: "Speak warmly and clearly, with a friendly conversational tone."
      case .excited: "Speak with upbeat energy while keeping the words easy to understand."
      case .serious: "Speak in a composed, matter-of-fact tone."
      }
    }
  }

  enum ValidationError: Error, Equatable {
    case invalidSpeed
    case invalidPitch
    case invalidEmotion
  }

  static let speedRange = 0.25...2.0
  static let pitchSemitonesRange = -12.0...12.0

  let speed: Double
  let pitchSemitones: Double
  let emotion: Emotion

  init(speed: Double = 1, pitchSemitones: Double = 0, emotion: String = Emotion.neutral.rawValue) throws {
    guard speed.isFinite, Self.speedRange.contains(speed) else { throw ValidationError.invalidSpeed }
    guard pitchSemitones.isFinite, Self.pitchSemitonesRange.contains(pitchSemitones) else {
      throw ValidationError.invalidPitch
    }
    guard let emotion = Emotion(rawValue: emotion) else { throw ValidationError.invalidEmotion }
    self.speed = speed
    self.pitchSemitones = pitchSemitones
    self.emotion = emotion
  }
}
