// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Strict multipart contract for `POST /v1/audio/alignments`.
struct LocalTranscriptAlignmentRequest: Sendable {
  static let maximumTranscriptBytes = 65_536
  static let maximumTranscriptWords = 2_048
  static let maximumBodyBytes = LocalAudioUpload.maximumFileBytes + maximumTranscriptBytes + 65_536

  enum Format: String, Sendable {
    case json, srt, vtt, tsv
  }

  let model: String
  let transcript: String
  let language: String?
  let format: Format
  let upload: LocalAudioUpload

  init(body: Data, contentType: String?) throws {
    let parsed = try LocalAudioUpload.parse(
      body: body,
      contentType: contentType,
      fieldByteLimits: ["model": 4096, "transcript": Self.maximumTranscriptBytes, "language": 35, "response_format": 16],
      maximumBodyBytes: Self.maximumBodyBytes)
    let upload = parsed.upload

    func text(_ key: String) throws -> String? { try upload.textField(key, in: parsed.fields) }

    guard let model = try text("model"), !model.isEmpty, model.utf8.count <= 256,
      let transcript = try text("transcript"), !transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      transcript.utf8.count <= Self.maximumTranscriptBytes else {
      throw Self.invalid("An alignment request needs a model, nonempty supplied transcript and audio file.")
    }
    self.model = model
    self.transcript = transcript

    let requestedLanguage: String?
    if let value = try text("language")?.trimmingCharacters(in: .whitespaces), !value.isEmpty {
      guard value.utf8.count <= 35,
        value.range(of: #"^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$"#, options: .regularExpression) != nil else {
        throw Self.invalid("language must be a BCP-47 tag such as en or en-US.")
      }
      requestedLanguage = value
    } else {
      requestedLanguage = nil
    }
    language = requestedLanguage

    let formatText = try text("response_format") ?? Format.json.rawValue
    guard let format = Format(rawValue: formatText) else {
      throw Self.invalid("Use json, srt, vtt or tsv for response_format.")
    }
    self.format = format
    self.upload = upload

    let wordLanguage = requestedLanguage ?? Locale.current.identifier(.bcp47)
    guard SpeechTranscriptAlignment.words(in: transcript, language: wordLanguage).count <= Self.maximumTranscriptWords else {
      throw Self.invalid("The supplied transcript may contain at most \(Self.maximumTranscriptWords) words.")
    }
  }

  func withUploadedAudio<T: Sendable>(_ operation: @Sendable (URL) async throws -> T) async throws -> T {
    try await upload.withUploadedAudio(operation)
  }

  private static func invalid(_ text: String) -> LocalAPIInputError { .invalid(text) }
}
