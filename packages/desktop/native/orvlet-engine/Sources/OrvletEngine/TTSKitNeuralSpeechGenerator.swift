// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import TTSKit

/// Raw output of a neural speech model: mono float samples.
struct NeuralSpeechSamples: Sendable {
  let samples: [Float]
  let sampleRate: Int
}

/// A loaded neural speech model. The engine uses TTSKit; tests use a fake.
protocol NeuralSpeechGenerating: Sendable {
  func generate(text: String, voice: String, language: String, instruction: String?) async throws -> NeuralSpeechSamples
}

/// Loads one generator from installed folders. Called only after `NeuralSpeechModel.validate` passed.
typealias NeuralSpeechGeneratorLoader = @Sendable (_ model: URL, _ tokenizer: URL) async throws -> any NeuralSpeechGenerating

/// Qwen3-TTS 1.7B through Argmax's TTSKit (MIT), loaded from Orvlet's installed folders with
/// downloading disabled, so generation never contacts the network (specs/neural-voice-synthesis.md).
final class TTSKitNeuralSpeechGenerator: NeuralSpeechGenerating, @unchecked Sendable {
  private let kit: TTSKit

  private init(kit: TTSKit) { self.kit = kit }

  static func load(model: URL, tokenizer: URL) async throws -> TTSKitNeuralSpeechGenerator {
    let config = TTSKitConfig(
      model: .qwen3TTS_1_7b, modelFolder: model, tokenizerFolder: tokenizer, verbose: false, download: false, load: true)
    do {
      let kit = try await TTSKit(config)
      return TTSKitNeuralSpeechGenerator(kit: kit)
    } catch {
      throw CoreFailure(code: "neural_speech_load",
        message: "The neural speech model could not be loaded: \(String(describing: error).prefix(500)). Remove and download it again if this repeats.")
    }
  }

  func generate(text: String, voice: String, language: String, instruction: String?) async throws -> NeuralSpeechSamples {
    var options = GenerationOptions()
    options.instruction = instruction
    let result: SpeechResult
    do {
      result = try await kit.generate(text: text, voice: voice, language: language, options: options) { _ in
        Task.isCancelled ? false : nil
      }
    } catch {
      if Task.isCancelled { throw CancellationError() }
      throw CoreFailure(code: "neural_speech_generation",
        message: "The neural speech model could not render this text: \(String(describing: error).prefix(500))")
    }
    try Task.checkCancellation()
    return NeuralSpeechSamples(samples: result.audio, sampleRate: result.sampleRate)
  }
}
