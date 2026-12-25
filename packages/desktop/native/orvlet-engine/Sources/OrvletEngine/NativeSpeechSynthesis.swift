// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: a stateless renderer instead of the earlier project's observable controller;
// no file destination.

import AVFAudio
import Foundation

struct NativeSpeechVoice: Sendable, Equatable, Identifiable {
  let id: String
  let name: String
  let language: String
  let quality: Int
  let isPersonalVoice: Bool
  /// Installed Apple system voices. Personal voices require explicit user opt-in (`allowPersonalVoice`)
  /// and authorization; voices of other vendors are left out.
  static func installed(allowPersonalVoice: Bool = false) -> [AVSpeechSynthesisVoice] {
    AVSpeechSynthesisVoice.speechVoices().filter {
      let isPersonal = $0.voiceTraits.contains(.isPersonalVoice)
      let eligible = allowPersonalVoice
        ? (isPersonal || $0.identifier.hasPrefix("com.apple."))
        : (!isPersonal && $0.identifier.hasPrefix("com.apple."))
      return eligible && AVSpeechSynthesisVoice(identifier: $0.identifier) != nil
    }.sorted { ($0.language, $0.name, $0.identifier) < ($1.language, $1.name, $1.identifier) }
  }
  static func catalog(allowPersonalVoice: Bool = false) -> [Self] {
    installed(allowPersonalVoice: allowPersonalVoice).map {
      .init(
        id: $0.identifier,
        name: $0.name,
        language: $0.language,
        quality: $0.quality.rawValue,
        isPersonalVoice: $0.voiceTraits.contains(.isPersonalVoice)
      )
    }
  }
  var json: [String: Any] {
    ["id": id, "name": name, "language": language, "quality": quality, "isPersonalVoice": isPersonalVoice]
  }
}

struct NativeSpeechAudio: Sendable {
  static let sampleRate = 24_000
  static let maximumBytes = sampleRate * 2 * 600
  let pcm: Data
  var duration: Double { Double(pcm.count) / Double(Self.sampleRate * 2) }
  func data(format: String) -> Data {
    guard format == "wav" else { return pcm }
    var header = Data("RIFF".utf8)
    func word(_ value: UInt16) { var v = value.littleEndian; withUnsafeBytes(of: &v) { header.append(contentsOf: $0) } }
    func dword(_ value: UInt32) { var v = value.littleEndian; withUnsafeBytes(of: &v) { header.append(contentsOf: $0) } }
    dword(UInt32(pcm.count + 36)); header.append(Data("WAVEfmt ".utf8))
    dword(16); word(1); word(1); dword(UInt32(Self.sampleRate)); dword(UInt32(Self.sampleRate * 2)); word(2); word(16)
    header.append(Data("data".utf8)); dword(UInt32(pcm.count)); header.append(pcm)
    return header
  }
}

/// The framework calls buffers/delegates on its own queue. Only this lock owns
/// the converter and bytes; no AVAudioBuffer crosses into an actor or escapes
/// its callback lifetime. Completion means the producer acknowledged its end.
private final class SpeechAudioJob: NSObject, AVSpeechSynthesizerDelegate, @unchecked Sendable {
  private let lock = NSLock()
  private var ended = false
  private var stopRequested = false
  private var failure: Error?
  private var pcm = Data()
  private var converter: AVAudioConverter?
  private var inputFormat: AVAudioFormat?
  private let outputFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 24_000, channels: 1, interleaved: true)!
  /// Receives each converted PCM chunk as Apple Speech produces it (streaming requests). Called
  /// outside the lock, on the framework's callback queue.
  private let onChunk: (@Sendable (Data) -> Void)?

  var terminal: Bool { lock.withLock { ended } }
  var needsStop: Bool { lock.withLock { stopRequested } }
  init(onChunk: (@Sendable (Data) -> Void)? = nil) {
    self.onChunk = onChunk
    super.init()
  }
  func cancel(_ error: Error = CancellationError()) {
    lock.withLock { if !ended { stopRequested = true; if failure == nil { failure = error }; pcm.removeAll(keepingCapacity: false) } }
  }
  func cancelledBeforeStart() { lock.withLock { ended = true } }
  /// The synthesizer never acknowledged a stop: give up on it rather than wait forever.
  func abandon() {
    lock.withLock {
      if failure == nil { failure = CoreFailure(code: "provider_failure", message: "Apple Speech did not stop.") }
      ended = true; pcm.removeAll(keepingCapacity: false)
    }
  }
  func append(_ buffer: AVAudioBuffer) {
    var delta: Data?
    lock.lock()
    do {
      guard !ended else { lock.unlock(); return }
      guard let input = buffer as? AVAudioPCMBuffer else {
        fail("Apple Speech returned a non-PCM audio buffer.")
        lock.unlock()
        return
      }
      if input.frameLength == 0 {
        delta = try finishLocked()
      } else if !stopRequested {
        guard input.frameLength <= 65_536, input.format.channelCount == 1,
          (8_000...192_000).contains(input.format.sampleRate) else { throw Self.invalid("Unsupported Apple Speech audio geometry.") }
        if converter == nil {
          inputFormat = input.format
          converter = AVAudioConverter(from: input.format, to: outputFormat)
          converter?.sampleRateConverterQuality = AVAudioQuality.max.rawValue
        }
        guard inputFormat == input.format, let converter else { throw Self.invalid("Apple Speech changed its audio format during synthesis.") }
        var supplied = false
        delta = try convert(converter) { _, status in
          if supplied { status.pointee = .noDataNow; return nil }
          supplied = true; status.pointee = .haveData; return input
        }
      }
    } catch {
      failure = error; stopRequested = true; pcm.removeAll(keepingCapacity: false)
    }
    lock.unlock()
    if let delta, !delta.isEmpty { onChunk?(delta) }
  }
  private func convert(_ converter: AVAudioConverter, input: AVAudioConverterInputBlock) throws -> Data {
    guard let output = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: 4096) else { throw Self.invalid("Could not allocate speech conversion buffer.") }
    var converted = Data()
    for _ in 0..<512 {
      var error: NSError?
      output.frameLength = 0
      let state = converter.convert(to: output, error: &error, withInputFrom: input)
      if let error { throw error }
      guard state != .error, let samples = output.int16ChannelData else { throw Self.invalid("Speech audio conversion failed.") }
      let count = Int(output.frameLength) * 2
      guard pcm.count + count <= NativeSpeechAudio.maximumBytes else { throw Self.invalid("Generated speech exceeds ten minutes.") }
      if count > 0 {
        let bytes = UnsafeRawPointer(samples[0]).assumingMemoryBound(to: UInt8.self)
        pcm.append(bytes, count: count)
        converted.append(bytes, count: count)
      }
      if state == .inputRanDry || state == .endOfStream { return converted }
    }
    throw Self.invalid("Speech audio conversion stopped making progress.")
  }
  private func fail(_ message: String) { failure = Self.invalid(message); stopRequested = true }
  private static func invalid(_ message: String) -> CoreFailure { .init(code: "provider_failure", message: message) }
  /// Ends the render and returns the last converted bytes, if any. Called with the lock held.
  private func finishLocked() throws -> Data? {
    guard !ended else { return nil }
    var delta: Data?
    if !stopRequested, let converter {
      delta = try convert(converter) { _, status in status.pointee = .endOfStream; return nil }
    }
    ended = true
    return delta
  }
  private func finish() {
    var delta: Data?
    lock.lock()
    do { delta = try finishLocked() } catch { failure = error }
    lock.unlock()
    if let delta, !delta.isEmpty { onChunk?(delta) }
  }
  func result() throws -> NativeSpeechAudio {
    try lock.withLock {
      if let failure { throw failure }
      guard ended, pcm.count >= 4800, pcm.count % 2 == 0 else { throw Self.invalid("Apple Speech produced no usable audio.") }
      return NativeSpeechAudio(pcm: pcm)
    }
  }
  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) { finish() }
  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
    lock.withLock { if failure == nil { failure = CancellationError() }; ended = true; pcm.removeAll(keepingCapacity: false) }
  }
}

/// Renders text to 24 kHz mono PCM with an installed Apple voice (`AVSpeechSynthesizer.write`,
/// no playback). One render at a time is the caller's responsibility (`EngineSpeechHost`).
enum NativeSpeechSynthesis {
  static let modelID = "apple-speech"
  static let renderDeadlineSeconds = 60

  enum PersonalVoiceAuthorizationState: String, Sendable {
    case notDetermined
    case denied
    case unsupported
    case authorized

    init(status: AVSpeechSynthesizer.PersonalVoiceAuthorizationStatus) {
      switch status {
      case .notDetermined: self = .notDetermined
      case .denied: self = .denied
      case .unsupported: self = .unsupported
      case .authorized: self = .authorized
      @unknown default: self = .denied
      }
    }
  }

  /// Reads Personal Voice authorization without prompting.
  static func personalVoiceAuthorizationState() -> PersonalVoiceAuthorizationState {
    PersonalVoiceAuthorizationState(status: AVSpeechSynthesizer.personalVoiceAuthorizationStatus)
  }

  /// Prompts the user for Apple Personal Voice authorization; call only on explicit user opt-in.
  static func requestPersonalVoiceAuthorization() async -> PersonalVoiceAuthorizationState {
    let current = personalVoiceAuthorizationState()
    if current == .authorized || current == .unsupported { return current }
    let status = await withCheckedContinuation { continuation in
      AVSpeechSynthesizer.requestPersonalVoiceAuthorization { next in
        continuation.resume(returning: next)
      }
    }
    return PersonalVoiceAuthorizationState(status: status)
  }

  @MainActor
  static func render(text: String, voiceID: String, rate: Float = AVSpeechUtteranceDefaultSpeechRate,
    pitchMultiplier: Float = 1, allowPersonalVoice: Bool = false, onChunk: (@Sendable (Data) -> Void)? = nil) async throws -> NativeSpeechAudio {
    try Task.checkCancellation()
    guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.unicodeScalars.count <= 4096,
      text.utf8.count <= 32_768, rate.isFinite, (0.0...1).contains(rate), pitchMultiplier.isFinite,
      (0.5...2).contains(pitchMultiplier) else {
      throw LocalAPIInputError.invalid("Use 1–4096 characters and a supported speech rate.")
    }
    guard let voice = NativeSpeechVoice.installed(allowPersonalVoice: allowPersonalVoice).first(where: { $0.identifier == voiceID }) else {
      throw LocalAPIInputError.invalid("That installed Apple voice is unavailable. Refresh the voice list (GET /v1/audio/voices) and choose its exact identifier.")
    }
    let job = SpeechAudioJob(onChunk: onChunk)
    // The worker is never cancelled itself: the caller cancels the producer through the locked job
    // and waits for its actual terminal callback, so no buffer outlives the synthesizer.
    let worker = Task { @MainActor in
      if job.needsStop { job.cancelledBeforeStart(); return try job.result() }
      let synthesizer = AVSpeechSynthesizer()
      synthesizer.delegate = job
      let utterance = AVSpeechUtterance(string: text)
      utterance.voice = voice; utterance.rate = rate; utterance.pitchMultiplier = pitchMultiplier
      synthesizer.write(utterance, toBufferCallback: job.append)
      let deadline = ContinuousClock.now.advanced(by: .seconds(renderDeadlineSeconds))
      var stopAsked: ContinuousClock.Instant?
      while !job.terminal {
        if let stopAsked, ContinuousClock.now >= stopAsked.advanced(by: .seconds(5)) { job.abandon(); break }
        if ContinuousClock.now >= deadline {
          job.cancel(CoreFailure(code: "provider_failure", message: "Apple Speech exceeded the rendering deadline."))
        }
        if job.needsStop {
          if stopAsked == nil { stopAsked = ContinuousClock.now }
          _ = synthesizer.stopSpeaking(at: .immediate)
        }
        try await Task.sleep(for: .milliseconds(10))
      }
      return try job.result()
    }
    return try await withTaskCancellationHandler { try await worker.value } onCancel: { job.cancel() }
  }
}
