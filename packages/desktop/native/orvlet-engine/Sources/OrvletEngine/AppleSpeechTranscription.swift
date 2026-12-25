// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import AVFoundation
import Foundation
import Speech

/// The speech-recognition authorization as macOS reports it. The engine only ever **reads** it
/// (`SFSpeechRecognizer.authorizationStatus()` never shows a prompt); it never requests it.
enum SpeechRecognitionAuthorization: String, Sendable {
  case authorized, notDetermined, denied, restricted

  static func current() -> Self {
    switch SFSpeechRecognizer.authorizationStatus() {
    case .authorized: .authorized
    case .denied: .denied
    case .restricted: .restricted
    default: .notDetermined
    }
  }
}

/// Transcribes or returns source-audio time ranges from Apple's `SpeechAnalyzer` on this Mac. A
/// `SpeechTranscriber` is used when the locale's transcription model is installed, else a
/// `DictationTranscriber`; the engine never asks macOS to download a model.
struct AppleSpeechTranscriber: Sendable {
  static let modelID = "apple-speech-recognition"
  static let maximumSeconds = 600.0

  /// Injected by tests; production reads the real status.
  var authorization: @Sendable () -> SpeechRecognitionAuthorization = { SpeechRecognitionAuthorization.current() }

  /// Opens and checks the audio before any recognizer is created.
  static func inspect(_ file: URL) throws -> (audio: AVAudioFile, duration: Double) {
    let audio: AVAudioFile
    do { audio = try AVAudioFile(forReading: file) } catch {
      throw LocalAPIInputError.invalid("macOS could not decode this audio file. Use a valid WAV, MP3, M4A, AIFF, FLAC or CAF file.")
    }
    let format = audio.processingFormat
    let duration = Double(audio.length) / format.sampleRate
    guard format.sampleRate.isFinite, (8_000...192_000).contains(format.sampleRate),
      (1...8).contains(format.channelCount), duration.isFinite, duration >= 0.1, duration <= maximumSeconds else {
      throw LocalAPIInputError.invalid("Transcription accepts 0.1 seconds to 10 minutes of audio, at 8–192 kHz with up to 8 channels.")
    }
    return (audio, duration)
  }

  func transcribe(file: URL, language: String?) async throws -> LocalTranscript {
    let recognition = try await recognize(file: file, language: language, timeIndexed: false)
    let text = recognition.results.map { String($0.characters).trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
      .joined(separator: " ")
    return LocalTranscript(text: text, duration: recognition.duration, language: recognition.locale.identifier(.bcp47))
  }

  func align(file: URL, transcript: String, language: String?) async throws -> SpeechTranscriptAlignmentResult {
    let recognition = try await recognize(file: file, language: language, timeIndexed: true)
    let resolvedLanguage = recognition.locale.identifier(.bcp47)
    let recognized = try SpeechTranscriptAlignment.recognizedWords(
      from: recognition.results,
      duration: recognition.duration,
      language: resolvedLanguage)
    return try SpeechTranscriptAlignment.align(
      transcript: transcript,
      recognized: recognized,
      duration: recognition.duration,
      language: resolvedLanguage)
  }

  /// Recognized words with source-audio time ranges where the recognizer reports them.
  func timedWords(file: URL, language: String?) async throws
    -> (words: [SpeechTranscriptAlignment.RecognizedWord], duration: Double, language: String) {
    let recognition = try await recognize(file: file, language: language, timeIndexed: true)
    let resolvedLanguage = recognition.locale.identifier(.bcp47)
    let words = try SpeechTranscriptAlignment.recognizedWords(from: recognition.results, duration: recognition.duration,
      language: resolvedLanguage)
    return (words, recognition.duration, resolvedLanguage)
  }

  private struct Recognition: Sendable {
    let results: [AttributedString]
    let duration: Double
    let locale: Locale
  }

  private func recognize(file: URL, language: String?, timeIndexed: Bool) async throws -> Recognition {
    guard #available(macOS 26.0, *) else {
      throw CoreFailure(code: "unsupported", message: "On-device speech recognition requires macOS 26 or later.")
    }
    switch authorization() {
    case .denied, .restricted:
      throw CoreFailure(code: "permission_denied", message: "Speech recognition is turned off for Orvlet. Allow it in System Settings → Privacy & Security → Speech Recognition.")
    case .authorized, .notDetermined:
      break
    }
    let (audio, duration) = try Self.inspect(file)
    let requested = language.map { Locale(identifier: $0) } ?? Locale.current
    let module = try await Self.module(for: requested, tag: language, timeIndexed: timeIndexed)
    let analyzer = SpeechAnalyzer(modules: [module.module])
    let collect = module.collect
    let collector = Task { try await collect() }
    do {
      let finished = try await withTaskCancellationHandler {
        try await analyzer.analyzeSequence(from: audio)
      } onCancel: {
        Task { await analyzer.cancelAndFinishNow() }
      }
      if let finished {
        try await analyzer.finalizeAndFinish(through: finished)
      } else {
        await analyzer.cancelAndFinishNow()
      }
      let results = try await collector.value
      try Task.checkCancellation()
      return Recognition(results: results, duration: duration, locale: module.locale)
    } catch {
      collector.cancel()
      await analyzer.cancelAndFinishNow()
      if error is CancellationError || Task.isCancelled { throw CancellationError() }
      if error is LocalAPIInputError || error is CoreFailure { throw error }
      throw CoreFailure(code: "provider_failure", message: "Speech recognition failed: \(error.localizedDescription)")
    }
  }

  @available(macOS 26.0, *)
  private struct Module {
    let module: any SpeechModule
    let locale: Locale
    let collect: @Sendable () async throws -> [AttributedString]
  }

  /// The installed on-device module for `locale`: transcription first, then dictation.
  @available(macOS 26.0, *)
  private static func module(for locale: Locale, tag: String?, timeIndexed: Bool) async throws -> Module {
    let name = tag ?? locale.identifier(.bcp47)
    let transcriberLocale = await SpeechTranscriber.supportedLocale(equivalentTo: locale)
    if let resolved = transcriberLocale, await installed(resolved, in: SpeechTranscriber.installedLocales) {
      let preset: SpeechTranscriber.Preset = timeIndexed ? .timeIndexedTranscriptionWithAlternatives : .transcription
      let transcriber = SpeechTranscriber(locale: resolved, preset: preset)
      return Module(module: transcriber, locale: resolved) {
        var parts: [AttributedString] = []
        for try await result in transcriber.results where result.isFinal { parts.append(result.text) }
        return parts
      }
    }
    let dictationLocale = await DictationTranscriber.supportedLocale(equivalentTo: locale)
    if let resolved = dictationLocale, await installed(resolved, in: DictationTranscriber.installedLocales) {
      let transcriber = DictationTranscriber(
        locale: resolved,
        contentHints: [],
        transcriptionOptions: [.punctuation],
        reportingOptions: [],
        attributeOptions: timeIndexed ? [.audioTimeRange] : [])
      return Module(module: transcriber, locale: resolved) {
        var parts: [AttributedString] = []
        for try await result in transcriber.results where result.isFinal { parts.append(result.text) }
        return parts
      }
    }
    if transcriberLocale != nil || dictationLocale != nil {
      throw LocalAPIInputError.invalid("The on-device speech model for \(name) is not installed on this Mac. Download it in Settings → Voice.")
    }
    throw LocalAPIInputError.invalid("On-device speech recognition is not available for \(name) on this Mac.")
  }

  private static func installed(_ locale: Locale, in list: [Locale]) -> Bool {
    let tag = locale.identifier(.bcp47)
    return list.contains { $0.identifier(.bcp47) == tag }
  }
}
