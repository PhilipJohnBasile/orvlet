// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The Gemma 4 conformer audio front end and plan (specs/orvlet-engine-audio-input.md, "Gemma 4
// conformer audio"). The reference values come from transformers 5.15.0
// `Gemma4AudioFeatureExtractor()` on the same synthetic signal (receipt row586.md); no model or
// GPU tower runs here.

import Foundation
import MLX
import Testing

@testable import OrvletEngine

@Suite struct Gemma4ConformerAudioRow586Tests {
  init() { MetalLibraryAnchor.register }

  private func model(_ audio: [String: Any]? = ["model_type": "gemma4_audio", "subsampling_conv_channels": [128, 32]])
    -> [String: Any] {
    var value: [String: Any] = ["model_type": "gemma4", "audio_token_id": 258_881, "boa_token_id": 256_000,
      "eoa_token_id": 258_883]
    if let audio { value["audio_config"] = audio }
    return value
  }

  private func processor(fft: Int = 512, mels: Int = 128) -> [String: Any] {
    ["processor_class": "Gemma4Processor", "audio_seq_length": 750,
     "feature_extractor": ["feature_extractor_type": "Gemma4AudioFeatureExtractor", "sampling_rate": 16_000,
       "num_mel_filters": mels, "fft_length": fft, "hop_length": 160]]
  }

  private func refusal(_ body: () throws -> Any) -> String {
    do { _ = try body(); return "accepted" } catch { return String(describing: error) }
  }

  @Test func frameAndTokenArithmeticMatchesTheReferenceProcessor() {
    #expect(Gemma4AudioFeatures.melFrameCount(samples: 16_777) == 104)
    #expect(Gemma4AudioFeatures.tokenCount(melFrames: 104) == 26)
    #expect(Gemma4AudioFeatures.melFrameCount(samples: 160) == 0)
    #expect(Gemma4AudioFeatures.melFrameCount(samples: 161) == 1)
    #expect(Gemma4AudioFeatures.tokenCount(melFrames: 1) == 1)
    // 30 s, the reference extractor's maximum, stays inside the 750-token sequence.
    #expect(Gemma4AudioFeatures.tokenCount(melFrames: Gemma4AudioFeatures.melFrameCount(samples: 480_000)) == 750)
  }

  @Test func logMelMatchesTransformersOnASyntheticSignal() throws {
    let samples = (0..<16_777).map { index -> Float in
      let time = Double(index) / 16_000
      return Float(Float(0.5 * sin(2 * Double.pi * 440 * time))
        + Float(0.25 * sin(2 * Double.pi * 1234.5 * time) * exp(-time)))
    }
    let mel = try Gemma4AudioFeatures.logMel(samples)
    #expect(mel.shape == [104, 128])
    let values = mel.asArray(Float.self)
    let reference: [(Int, Int, Float)] = [(0, 0, -6.90776), (0, 5, 0.69846), (3, 17, -1.82033), (10, 64, -5.55386),
      (50, 100, -6.84805), (99, 127, -6.90383), (103, 30, -1.35182), (103, 0, -6.90776)]
    for (frame, bin, expected) in reference {
      let actual = values[frame * 128 + bin]
      #expect(abs(actual - expected) < 2e-3, "frame \(frame) bin \(bin): \(actual) vs \(expected)")
    }
    let mean = values.reduce(0, +) / Float(values.count)
    #expect(abs(mean - -4.38729) < 1e-3)
  }

  @Test func conformerPlanUsesTheTowerLengthAndRefusesMismatchedFrontEnds() throws {
    #expect(EngineAudioInput.hasConformerAudio(model()))
    #expect(!EngineAudioInput.hasConformerAudio(model(nil)))
    #expect(!EngineAudioInput.hasConformerAudio(model(["model_type": "gemma4_unified_audio"])))
    #expect(!EngineAudioInput.hasConformerAudio(model(["model_type": "gemma4_audio", "subsampling_conv_channels": [128]])))
    let plan = try EngineAudioInput.plan(modelConfiguration: model(), processorConfiguration: processor(),
      duration: 16_777.0 / 16_000)
    #expect(plan.frontend == .logMel)
    #expect(plan.plannedAudioTokens >= 26 && plan.plannedAudioTokens <= 27, "\(plan.plannedAudioTokens)")
    #expect(plan.admissionTokens == plan.plannedAudioTokens + 2)
    #expect(plan.audioTokenID == 258_881 && plan.beginAudioTokenID == 256_000 && plan.endAudioTokenID == 258_883)
    #expect(refusal { try EngineAudioInput.plan(modelConfiguration: model(), processorConfiguration: processor(fft: 400),
      duration: 1) }.contains("inconsistent"))
    #expect(refusal { try EngineAudioInput.plan(modelConfiguration: model(), processorConfiguration: processor(mels: 80),
      duration: 1) }.contains("inconsistent"))
    #expect(refusal { try EngineAudioInput.plan(modelConfiguration: model(), processorConfiguration: processor(),
      duration: 31) }.contains("limit"))
    #expect(refusal { try EngineAudioInput.plan(modelConfiguration: model(nil), processorConfiguration: processor(),
      duration: 1) }.contains("does not support audio"))
  }
}
