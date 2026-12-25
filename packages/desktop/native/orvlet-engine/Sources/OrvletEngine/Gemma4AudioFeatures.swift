// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// The Gemma 4 conformer audio front end (specs/orvlet-engine-audio-input.md, "Gemma 4 conformer
// audio"), matching transformers' `Gemma4AudioFeatureExtractor` (Apache-2.0) with its defaults:
// 16 kHz mono, a 320-sample (20 ms) periodic Hann window, hop 160 (10 ms), semicausal left padding
// of 160 zeros, frames of 321 samples whose last sample is dropped (no pre-emphasis), a 512-point
// real FFT magnitude, 128 HTK mel filters from 0 to 8 kHz without normalization, and
// `log(mel + 0.001)`. No dither, input scaling or per-bin normalization.

import Foundation
import MLX

enum Gemma4AudioFeatures {
  static let sampleRate = 16_000
  static let frameLength = 320
  static let hopLength = 160
  static let fftLength = 512
  static let melBins = 128
  static let melFloor: Float = 1e-3
  static let frequencyBins = fftLength / 2 + 1
  /// The reference extractor's `max_length`: 30 s of samples.
  static let maximumSamples = 480_000

  /// Mel frames for `samples` input samples (0 when too short for one frame).
  static func melFrameCount(samples: Int) -> Int {
    let padded = samples + frameLength / 2
    guard padded >= frameLength + 1 else { return 0 }
    return (padded - (frameLength + 1)) / hopLength + 1
  }

  /// Audio soft tokens the conformer's two stride-2 convolutions (kernel 3, padding 1) produce for
  /// `melFrames` frames, as transformers' `Gemma4Processor._compute_audio_num_tokens`.
  static func tokenCount(melFrames: Int) -> Int {
    guard melFrames > 0 else { return 0 }
    var length = melFrames
    for _ in 0..<2 { length = (length + 2 - 3) / 2 + 1 }
    return length
  }

  /// HTK mel filters without normalization, `[257, 128]`, as transformers' `mel_filter_bank`.
  static let melFilters: [Float] = {
    func hertzToMel(_ frequency: Double) -> Double { 2595 * log10(1 + frequency / 700) }
    func melToHertz(_ mel: Double) -> Double { 700 * (pow(10, mel / 2595) - 1) }
    let maximumFrequency = Double(sampleRate) / 2
    let lowest = hertzToMel(0), highest = hertzToMel(maximumFrequency)
    let points = (0..<(melBins + 2)).map {
      melToHertz(lowest + (highest - lowest) * Double($0) / Double(melBins + 1))
    }
    var weights = [Float](repeating: 0, count: frequencyBins * melBins)
    for bin in 0..<frequencyBins {
      let frequency = maximumFrequency * Double(bin) / Double(frequencyBins - 1)
      for mel in 0..<melBins {
        let lower = points[mel], center = points[mel + 1], upper = points[mel + 2]
        let rising = (frequency - lower) / max(center - lower, 1e-10)
        let falling = (upper - frequency) / max(upper - center, 1e-10)
        weights[bin * melBins + mel] = Float(max(0, min(rising, falling)))
      }
    }
    return weights
  }()

  static let periodicHann: [Float] = (0..<frameLength).map {
    Float(0.5 - 0.5 * cos(2 * Double.pi * Double($0) / Double(frameLength)))
  }

  /// The log-mel features `[frames, 128]` (Float32) of 16 kHz mono `samples`.
  static func logMel(_ samples: [Float]) throws -> MLXArray {
    guard !samples.isEmpty, samples.count <= maximumSamples, samples.allSatisfy(\.isFinite) else {
      throw LocalAPIInputError.invalid("Decoded audio samples are empty, too long or invalid.")
    }
    let count = melFrameCount(samples: samples.count)
    guard count > 0 else {
      throw LocalAPIInputError.invalid("The audio is too short for the model's audio front end.")
    }
    let padding = frameLength / 2
    var values = [Float](repeating: 0, count: count * frameLength)
    for frame in 0..<count {
      let start = frame * hopLength - padding
      for offset in 0..<frameLength {
        let source = start + offset
        if source >= 0 && source < samples.count {
          values[frame * frameLength + offset] = samples[source] * periodicHann[offset]
        }
      }
    }
    let frames = MLXArray(values, [count, frameLength])
    let spectrum = MLX.rfft(frames, n: fftLength, axis: -1)
    let real = spectrum.realPart(), imaginary = spectrum.imaginaryPart()
    let magnitude = sqrt(real * real + imaginary * imaginary)
    let mel = matmul(magnitude, MLXArray(melFilters, [frequencyBins, melBins]))
    return log(mel + MLXArray(melFloor))
  }
}
