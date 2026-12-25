// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Whisper's log-mel front end (specs/voice-silero-whisper-v153-row1124.md, "Engine processing"),
// matching OpenAI Whisper's `log_mel_spectrogram` (MIT): a 400-sample periodic Hann window, hop 160,
// centered reflect padding, the power spectrum, Slaney mel filters (librosa's defaults) and the
// `max - 8` clamp with `(x + 4) / 4` scaling.

import Foundation
import MLX

enum WhisperFeatures {
  static let sampleRate = 16_000
  static let fftSize = 400
  static let hop = 160
  /// One decoding window: 30 s of audio, 3,000 frames.
  static let segmentSamples = 480_000
  static let segmentFrames = 3000
  static let frequencyBins = fftSize / 2 + 1

  /// Slaney-scale mel filters, `[mels, 201]`, as `librosa.filters.mel(sr: 16000, n_fft: 400)`.
  static func melFilters(mels: Int) -> [Float] {
    func hertzToMel(_ frequency: Double) -> Double {
      let minimumLogHertz = 1000.0, linearStep = 200.0 / 3, logStep = log(6.4) / 27
      return frequency < minimumLogHertz ? frequency / linearStep
        : minimumLogHertz / linearStep + log(frequency / minimumLogHertz) / logStep
    }
    func melToHertz(_ mel: Double) -> Double {
      let minimumLogHertz = 1000.0, linearStep = 200.0 / 3, logStep = log(6.4) / 27
      let minimumLogMel = minimumLogHertz / linearStep
      return mel < minimumLogMel ? mel * linearStep : minimumLogHertz * exp(logStep * (mel - minimumLogMel))
    }
    let bins = frequencyBins
    let fftFrequencies = (0..<bins).map { Double($0) * Double(sampleRate) / Double(fftSize) }
    let lowest = hertzToMel(0), highest = hertzToMel(Double(sampleRate) / 2)
    let melFrequencies = (0..<(mels + 2)).map { melToHertz(lowest + (highest - lowest) * Double($0) / Double(mels + 1)) }
    var weights = [Float](repeating: 0, count: mels * bins)
    for mel in 0..<mels {
      let lower = melFrequencies[mel], center = melFrequencies[mel + 1], upper = melFrequencies[mel + 2]
      let normalization = 2 / (upper - lower)
      for bin in 0..<bins {
        let rising = (fftFrequencies[bin] - lower) / (center - lower)
        let falling = (upper - fftFrequencies[bin]) / (upper - center)
        weights[mel * bins + bin] = Float(max(0, min(rising, falling)) * normalization)
      }
    }
    return weights
  }

  /// The original 400-sample periodic Hann window, before the real FFT.
  static let periodicHann: [Float] = (0..<fftSize).map { sample in
    Float(0.5 - 0.5 * cos(2 * Double.pi * Double(sample) / Double(fftSize)))
  }

  /// Frames of the centered, reflect-padded signal: `[frames, 400]` for `frames = samples / 160`
  /// (Whisper drops the final STFT frame).
  static func frames(_ samples: [Float]) -> (values: [Float], count: Int) {
    let padding = fftSize / 2
    let count = samples.count / hop
    var padded = [Float](repeating: 0, count: samples.count + 2 * padding)
    for index in 0..<padded.count {
      var source = index - padding
      if samples.count > 1 {
        if source < 0 { source = -source }
        let last = samples.count - 1
        if source > last { source = 2 * last - source }
        source = min(max(source, 0), last)
        padded[index] = samples[source]
      } else if samples.count == 1 {
        padded[index] = samples[0]
      }
    }
    var values = [Float](repeating: 0, count: count * fftSize)
    for frame in 0..<count {
      let start = frame * hop
      for sample in 0..<fftSize { values[frame * fftSize + sample] = padded[start + sample] }
    }
    return (values, count)
  }

  /// The log-mel spectrogram, `[frames, mels]`, of `samples` (16 kHz mono). The caller pads to a
  /// segment boundary; the clamp is relative to the maximum of what it is given, as in Whisper.
  static func logMel(_ samples: [Float], mels: Int) -> MLXArray {
    let (frameValues, count) = frames(samples)
    let bins = frequencyBins
    let frames = MLXArray(frameValues, [count, fftSize])
    let spectrum = MLX.rfft(frames * MLXArray(periodicHann), n: fftSize, axis: -1)
    let real = spectrum.realPart(), imaginary = spectrum.imaginaryPart()
    let power = real * real + imaginary * imaginary
    let filters = MLXArray(melFilters(mels: mels), [mels, bins])
    let mel = matmul(power, filters.transposed())
    var logSpectrum = log10(maximum(mel, MLXArray(Float(1e-10))))
    logSpectrum = maximum(logSpectrum, logSpectrum.max() - 8)
    return (logSpectrum + 4) / 4
  }

  /// One 30 s window starting at `start`: audio followed by zeros, as Whisper's
  /// `log_mel_spectrogram(audio, padding: N_SAMPLES)` followed by `pad_or_trim`. The extra 400 zero
  /// samples keep the centered padding of the last frames on zeros rather than reflected audio. The
  /// clamp uses this window's maximum (Whisper uses the whole file's; identical for one segment).
  static func segment(_ samples: [Float], start: Int, mels: Int) -> MLXArray {
    let end = min(samples.count, start + segmentSamples)
    var window = Array(samples[start..<end])
    window.append(contentsOf: repeatElement(0, count: segmentSamples + fftSize - window.count))
    let mel = logMel(window, mels: mels)
    return mel[0..<segmentFrames]
  }
}
