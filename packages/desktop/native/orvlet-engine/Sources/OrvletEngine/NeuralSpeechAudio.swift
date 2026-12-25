// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import AVFAudio
import Foundation

/// Turns a neural model's float samples into the engine's speech format (24 kHz mono signed 16-bit),
/// applying speed (pitch-preserving) and pitch offline with `AVAudioUnitTimePitch`
/// (specs/neural-voice-synthesis.md, "Speech request").
enum NeuralSpeechAudio {
  static func failure(_ message: String) -> CoreFailure { CoreFailure(code: "neural_speech_output", message: message) }

  /// - Parameters:
  ///   - samples: mono samples in -1…1 at `sampleRate`.
  static func render(samples: [Float], sampleRate: Int, speed: Double, pitchSemitones: Double) throws -> NativeSpeechAudio {
    guard !samples.isEmpty else { throw failure("The neural speech model returned no audio.") }
    guard (8_000...192_000).contains(sampleRate) else { throw failure("The neural speech model returned audio at an unsupported sample rate.") }
    guard samples.allSatisfy(\.isFinite) else { throw failure("The neural speech model returned corrupt audio.") }
    guard Double(samples.count) / Double(sampleRate) / speed <= 600 else {
      throw failure("The neural speech result would be longer than 10 minutes.")
    }
    guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: Double(sampleRate), channels: 1, interleaved: false),
      let input = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)) else {
      throw failure("Could not allocate the speech buffer.")
    }
    input.frameLength = AVAudioFrameCount(samples.count)
    samples.withUnsafeBufferPointer { source in
      input.floatChannelData![0].update(from: source.baseAddress!, count: samples.count)
    }
    let shaped = (speed == 1 && pitchSemitones == 0) ? input : try timePitch(input, speed: speed, pitchSemitones: pitchSemitones)
    let pcm = try int16(shaped, outputRate: Double(NativeSpeechAudio.sampleRate))
    guard pcm.count <= NativeSpeechAudio.maximumBytes else { throw failure("The neural speech result is too long.") }
    return NativeSpeechAudio(pcm: pcm)
  }

  /// Offline `AVAudioUnitTimePitch`: duration ÷ speed, pitch + semitones, the unit's latency removed.
  static func timePitch(_ input: AVAudioPCMBuffer, speed: Double, pitchSemitones: Double) throws -> AVAudioPCMBuffer {
    let format = input.format
    let engine = AVAudioEngine()
    let player = AVAudioPlayerNode()
    let unit = AVAudioUnitTimePitch()
    unit.rate = Float(speed)
    unit.pitch = Float(pitchSemitones * 100)
    engine.attach(player)
    engine.attach(unit)
    engine.connect(player, to: unit, format: format)
    engine.connect(unit, to: engine.mainMixerNode, format: format)
    let chunk: AVAudioFrameCount = 4096
    do {
      try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: chunk)
      try engine.start()
    } catch {
      throw failure("Could not prepare speed and pitch processing: \(error.localizedDescription)")
    }
    defer { player.stop(); engine.stop() }
    player.scheduleBuffer(input, completionHandler: nil)
    player.play()
    let latency = Int((unit.auAudioUnit.latency + engine.mainMixerNode.auAudioUnit.latency) * format.sampleRate)
    let expected = Int((Double(input.frameLength) / speed).rounded())
    let wanted = expected + max(0, latency)
    guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(wanted + Int(chunk))),
      let block = AVAudioPCMBuffer(pcmFormat: engine.manualRenderingFormat, frameCapacity: chunk) else {
      throw failure("Could not allocate the speed and pitch buffer.")
    }
    var rendered = 0
    while rendered < wanted {
      let frames = min(chunk, AVAudioFrameCount(wanted - rendered))
      let status: AVAudioEngineManualRenderingStatus
      do { status = try engine.renderOffline(frames, to: block) } catch {
        throw failure("Speed and pitch processing failed: \(error.localizedDescription)")
      }
      guard status == .success, block.frameLength > 0 else { throw failure("Speed and pitch processing stopped early.") }
      let count = Int(block.frameLength)
      output.floatChannelData![0].advanced(by: rendered).update(from: block.floatChannelData![0], count: count)
      rendered += count
    }
    // Drop the processing latency at the start so the result lines up with the request.
    let skip = min(max(0, latency), rendered)
    let length = min(expected, rendered - skip)
    guard length > 0, let trimmed = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(length)) else {
      throw failure("Speed and pitch processing returned no audio.")
    }
    trimmed.frameLength = AVAudioFrameCount(length)
    trimmed.floatChannelData![0].update(from: output.floatChannelData![0].advanced(by: skip), count: length)
    return trimmed
  }

  /// Resamples when needed and converts to little-endian signed 16-bit, clipping to ±1.
  static func int16(_ buffer: AVAudioPCMBuffer, outputRate: Double) throws -> Data {
    var source = buffer
    if buffer.format.sampleRate != outputRate {
      guard let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: outputRate, channels: 1, interleaved: false),
        let converter = AVAudioConverter(from: buffer.format, to: target),
        let converted = AVAudioPCMBuffer(pcmFormat: target, frameCapacity:
          AVAudioFrameCount((Double(buffer.frameLength) * outputRate / buffer.format.sampleRate).rounded(.up)) + 1024) else {
        throw failure("Could not convert the neural speech audio to 24 kHz.")
      }
      nonisolated(unsafe) var supplied = false
      var conversionError: NSError?
      let status = converter.convert(to: converted, error: &conversionError) { _, outStatus in
        if supplied { outStatus.pointee = .endOfStream; return nil }
        supplied = true
        outStatus.pointee = .haveData
        return buffer
      }
      guard status != .error, conversionError == nil else { throw failure("Could not convert the neural speech audio to 24 kHz.") }
      source = converted
    }
    let count = Int(source.frameLength)
    var data = Data(count: count * 2)
    let samples = source.floatChannelData![0]
    data.withUnsafeMutableBytes { raw in
      let out = raw.bindMemory(to: Int16.self)
      for index in 0..<count {
        let value = max(-1, min(1, samples[index]))
        out[index] = Int16(value * Float(Int16.max)).littleEndian
      }
    }
    return data
  }
}
