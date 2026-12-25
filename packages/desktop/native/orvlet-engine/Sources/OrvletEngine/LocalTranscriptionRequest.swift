// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.
// Modified for the Orvlet Engine: Apple on-device recognition instead of the Qwen3-ASR adapter,
// an optional `language` field, a responder protocol without the earlier project's workspace types.

import Foundation

/// What `/v1/audio/transcriptions` returns for one upload.
struct LocalTranscript: Sendable, Equatable {
  let text: String
  /// Seconds of audio in the upload.
  let duration: Double
  /// The BCP-47 tag of the locale that recognized it.
  let language: String
}

protocol LocalTranscriptionResponding: Sendable {
  /// The model id a request must name, or nil when this endpoint cannot transcribe.
  func transcriptionModel() async -> String?
  func supportsTranscriptionModel(_ model: String) async -> Bool
  func transcribe(file: URL, language: String?) async throws -> LocalTranscript
  func transcribe(file: URL, model: String, language: String?) async throws -> LocalTranscript
  /// Transcription with word timings and cues (row 2647). A recognizer without timing support
  /// returns words with null ranges and no cues, so subtitle export fails closed instead of inventing.
  func transcribeTimed(file: URL, model: String, language: String?) async throws -> LocalTimedTranscript
  func align(file: URL, transcript: String, language: String?) async throws -> SpeechTranscriptAlignmentResult
}

extension LocalTranscriptionResponding {
  func supportsTranscriptionModel(_ model: String) async -> Bool {
    await transcriptionModel() == model
  }

  func transcribeTimed(file: URL, model: String, language: String?) async throws -> LocalTimedTranscript {
    let transcript = try await transcribe(file: file, model: model, language: language)
    let alignment = try await align(file: file, transcript: transcript.text, language: language)
    let words = alignment.words.map { LocalTranscriptWord(text: $0.text, start: $0.start, end: $0.end) }
    return LocalTimedTranscript(transcript: transcript, words: words, cues: TranscriptCues.from(words: words) ?? [])
  }

  func transcribe(file: URL, model: String, language: String?) async throws -> LocalTranscript {
    guard await supportsTranscriptionModel(model) else {
      throw CoreFailure(code: "model_not_found", message: "The requested transcription model is unavailable.")
    }
    return try await transcribe(file: file, language: language)
  }
}

/// Bounded multipart decoding keeps uploaded filenames as metadata. A client
/// never supplies a filesystem path to the speech decoder.
struct LocalTranscriptionRequest: Sendable {
  static let maximumFileBytes = LocalAudioUpload.maximumFileBytes
  static let maximumBodyBytes = LocalAudioUpload.defaultMaximumBodyBytes
  static let fileExtensions = LocalAudioUpload.fileExtensions
  let model: String
  let format: String
  let language: String?
  /// Speaker diarization opt-in (specs/speakerkit-voiceprint-diarization-v153-row-1190.md).
  let diarize: Bool
  /// `stream=true` (row 2633): the diarized result as Server-Sent Events. Only with `diarize`.
  let streaming: Bool
  let speakers: Int?
  /// `timestamp_granularities[]`: `word` and/or `segment` (row 2647). Verbose JSON only, as in OpenAI's API.
  let granularities: Set<String>
  private let upload: LocalAudioUpload
  var audio: Data { upload.audio }
  var fileExtension: String { upload.fileExtension }

  var needsTimings: Bool { format == "srt" || format == "vtt" || granularities.contains("word") || diarize }
  var wantsWords: Bool { format == "srt" || format == "vtt" || granularities.contains("word") || diarize }
  var wantsSegments: Bool { format == "verbose_json" || diarize }
  var isSubtitle: Bool { format == "srt" || format == "vtt" }

  init(body: Data, contentType: String?) throws {
    let parsed = try LocalAudioUpload.parse(
      body: body,
      contentType: contentType,
      fieldByteLimits: ["model": 4096, "response_format": 4096, "temperature": 4096,
        "stream": 4096, "prompt": 4096, "language": 4096, "diarize": 16, "speakers": 16,
        "timestamp_granularities[]": 128],
      maximumBodyBytes: Self.maximumBodyBytes,
      sizeMessage: "Send a multipart audio upload up to 25 MiB.",
      unsupportedFieldMessage: "Unsupported, duplicate or unnamed transcription field.")
    func string(_ key: String) throws -> String? { try parsed.upload.textField(key, in: parsed.fields) }
    // Local Whisper and explicit Qwen3-ASR selectors contain a bounded absolute folder path.
    guard let id = try string("model"), !id.isEmpty,
      id.utf8.count <= (id.hasPrefix("/") || id.hasPrefix(EngineQwenASR.prefix) ? 1024 : 256) else {
      throw Self.invalid("A model ID and one nonempty audio file are required.")
    }
    model = id
    format = try string("response_format") ?? "json"
    guard ["json", "text", "verbose_json", "srt", "vtt"].contains(format) else {
      throw Self.invalid("Use json, text, verbose_json, srt or vtt.")
    }
    if let value = try string("temperature"), Double(value) != 0 { throw Self.invalid("This transcription endpoint supports only temperature 0.") }
    let streamValue = try string("stream")?.trimmingCharacters(in: .whitespaces) ?? "false"
    guard ["true", "false", ""].contains(streamValue) else { throw Self.invalid("stream must be true or false.") }
    if let value = try string("prompt"), !value.isEmpty { throw Self.invalid("This transcription endpoint does not accept prompt hints.") }
    if let value = try string("language")?.trimmingCharacters(in: .whitespaces), !value.isEmpty {
      guard value.utf8.count <= 35, value.range(of: #"^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$"#, options: .regularExpression) != nil else {
        throw Self.invalid("language must be a BCP-47 tag such as en or en-US.")
      }
      language = value
    } else {
      language = nil
    }
    var requested = Set<String>()
    if let value = try string("timestamp_granularities[]") {
      for part in value.split(separator: ",") {
        let name = part.trimmingCharacters(in: .whitespaces)
        guard ["word", "segment"].contains(name) else {
          throw Self.invalid("timestamp_granularities[] accepts word and segment.")
        }
        requested.insert(name)
      }
    }
    if !requested.isEmpty, format != "verbose_json" {
      throw Self.invalid("Timestamp granularities need response_format verbose_json; srt and vtt already carry their cues.")
    }
    granularities = requested
    switch try string("diarize")?.trimmingCharacters(in: .whitespaces) ?? "false" {
    case "true": diarize = true
    case "false", "": diarize = false
    default: throw Self.invalid("diarize must be true or false.")
    }
    if diarize, !["verbose_json", "srt", "vtt"].contains(format) {
      throw Self.invalid("Speaker diarization needs response_format verbose_json, srt or vtt.")
    }
    streaming = streamValue == "true"
    if streaming, !diarize { throw Self.invalid("Streaming transcription is available with diarize true: the speakers arrive first, then each speaker's text.") }
    if streaming, format == "srt" || format == "vtt" { throw Self.invalid("Streaming transcription returns verbose_json events, not subtitle files.") }
    if let value = try string("speakers")?.trimmingCharacters(in: .whitespaces), !value.isEmpty {
      guard diarize, let count = Int(value), (1...20).contains(count) else {
        throw Self.invalid("speakers needs diarize true and a whole number from 1 to 20.")
      }
      speakers = count
    } else {
      speakers = nil
    }
    upload = parsed.upload
  }

  /// The JSON body of a transcribed reply. `timed` carries word timings and cues when the request
  /// asked for them; the caller adds `diarization` for a diarized reply.
  func response(_ value: LocalTranscript, timed: LocalTimedTranscript? = nil) throws -> [String: Any] {
    guard value.duration.isFinite, value.duration >= 0 else {
      throw CoreFailure(code: "provider_failure", message: "The speech recognizer returned an invalid duration.")
    }
    var response: [String: Any] = ["text": value.text]
    if format == "verbose_json" {
      response["task"] = "transcribe"
      response["duration"] = value.duration
      response["language"] = value.language
      if wantsWords, let timed { response["words"] = timed.words.map(\.json) }
      if wantsSegments, let timed { response["segments"] = Self.segments(timed.cues) }
    }
    return response
  }

  /// Subtitle text (SRT or WebVTT). Fails closed when a word has no timing: never a guessed range.
  func subtitles(_ timed: LocalTimedTranscript) throws -> String {
    guard !timed.cues.isEmpty else {
      throw Self.invalid("This audio produced no timed words, so there is no subtitle to write.")
    }
    guard timed.words.isEmpty || timed.words.allSatisfy(\.isTimed) else {
      throw Self.invalid("Subtitle export needs a timing for every word. Request verbose_json to see which words do not have one.")
    }
    return format == "vtt" ? TranscriptCues.vtt(timed.cues) : TranscriptCues.srt(timed.cues)
  }

  /// OpenAI's verbose_json segment rows, numbered from zero in time order.
  static func segments(_ cues: [LocalTranscriptCue]) -> [[String: Any]] {
    cues.enumerated().map { index, cue in
      var value: [String: Any] = ["id": index, "start": cue.start, "end": cue.end, "text": cue.text]
      if let speaker = cue.speaker { value["speaker"] = "speaker_\(speaker)" }
      return value
    }
  }

  /// Writes the upload to a private temporary folder for `AVAudioFile`, runs `operation` and removes
  /// the folder before returning, whatever the outcome.
  func withUploadedAudio<T: Sendable>(_ operation: @Sendable (URL) async throws -> T) async throws -> T {
    try await upload.withUploadedAudio(operation)
  }

  private static func invalid(_ text: String) -> LocalAPIInputError { .invalid(text) }
}
