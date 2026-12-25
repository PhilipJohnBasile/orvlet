// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The bounded multipart audio transport shared by Engine audio endpoints. Filenames are metadata
/// only; clients never provide a filesystem path to a decoder.
struct LocalAudioUpload: Sendable {
  static let maximumFileBytes = 25 * 1024 * 1024
  static let defaultMaximumBodyBytes = maximumFileBytes + 65_536
  static let fileExtensions = ["wav", "mp3", "m4a", "aiff", "aif", "flac", "caf"]

  let audio: Data
  let fileExtension: String

  private init(audio: Data, fileExtension: String) {
    self.audio = audio
    self.fileExtension = fileExtension
  }

  /// Parses exactly one file plus the caller's allow-listed text fields. The caller sets each field
  /// limit so a long transcript never widens limits for model IDs, locale tags, or format options.
  static func parse(
    body: Data,
    contentType: String?,
    fieldByteLimits: [String: Int],
    maximumBodyBytes: Int = defaultMaximumBodyBytes,
    sizeMessage: String = "Send a multipart audio upload within this endpoint's size limit.",
    unsupportedFieldMessage: String = "Unsupported, duplicate or unnamed audio field."
  ) throws -> (upload: LocalAudioUpload, fields: [String: Data]) {
    guard body.count <= maximumBodyBytes, let contentType else {
      throw invalid(sizeMessage)
    }
    let type = try parameters(contentType)
    guard type.kind == "multipart/form-data", type.values.count == 1,
      let boundary = type.values["boundary"], (1...70).contains(boundary.utf8.count),
      boundary.utf8.allSatisfy({ (33...126).contains($0) && $0 != 34 && $0 != 92 }) else {
      throw invalid("A valid multipart/form-data boundary is required.")
    }

    let delimiter = Data(("\r\n--" + boundary).utf8)
    let opening = Data(("--" + boundary + "\r\n").utf8)
    guard body.starts(with: opening) else { throw invalid("Malformed multipart opening.") }
    var cursor = body.startIndex + opening.count
    var fields: [String: Data] = [:]
    var audio: Data?
    var extensionName: String?

    while true {
      guard fields.count + (audio == nil ? 0 : 1) < 12, cursor < body.endIndex,
        let headerEnd = body.range(of: Data("\r\n\r\n".utf8), in: cursor..<min(cursor + 4096, body.endIndex)),
        let headerText = String(data: body[cursor..<headerEnd.lowerBound], encoding: .utf8) else {
        throw invalid("Malformed or oversized multipart headers.")
      }

      var headers: [String: String] = [:]
      for line in headerText.components(separatedBy: "\r\n") {
        guard let colon = line.firstIndex(of: ":") else { throw invalid("Malformed multipart header.") }
        let name = line[..<colon].lowercased()
        guard ["content-disposition", "content-type"].contains(name), headers[name] == nil else {
          throw invalid("Unsupported or repeated multipart header.")
        }
        headers[name] = String(line[line.index(after: colon)...]).trimmingCharacters(in: .whitespaces)
      }

      let disposition = try parameters(headers["content-disposition"] ?? "")
      guard disposition.kind == "form-data", let name = disposition.values["name"],
        Set(disposition.values.keys).isSubset(of: ["name", "filename"]) else {
        throw invalid("Unsupported multipart field.")
      }
      let isFile = disposition.values["filename"] != nil
      // A bracketed field (`timestamp_granularities[]`) may repeat, as OpenAI's multipart clients send
      // one part per value; its parts are joined with commas. Every other field appears once.
      let repeated = name.hasSuffix("[]")
      guard isFile ? name == "file" && audio == nil
        : fieldByteLimits[name] != nil && (fields[name] == nil || repeated) else {
        throw invalid(unsupportedFieldMessage)
      }

      let start = headerEnd.upperBound
      var search = start
      var ending: Range<Data.Index>?
      while let candidate = body.range(of: delimiter, in: search..<body.endIndex) {
        let tail = candidate.upperBound
        if tail + 2 <= body.endIndex,
          body[tail..<tail + 2] == Data("\r\n".utf8) || body[tail..<tail + 2] == Data("--".utf8) {
          ending = candidate
          break
        }
        search = candidate.upperBound
      }
      guard let ending else { throw invalid("Incomplete multipart upload.") }
      let count = ending.lowerBound - start
      let limit = isFile ? maximumFileBytes : fieldByteLimits[name]!
      guard count <= limit else { throw invalid("The audio file or a form field is too large.") }
      let value = Data(body[start..<ending.lowerBound])

      if isFile {
        let filename = disposition.values["filename"]!
        let ext = (filename as NSString).pathExtension.lowercased()
        guard fileExtensions.contains(ext) else {
          throw invalid("Upload WAV, MP3, M4A, AIFF, FLAC or CAF audio that macOS can decode.")
        }
        audio = value
        extensionName = ext
      } else if repeated, let existing = fields[name] {
        guard existing.count + value.count + 1 <= limit else {
          throw invalid("The audio file or a form field is too large.")
        }
        fields[name] = existing + Data(",".utf8) + value
      } else {
        fields[name] = value
      }

      cursor = ending.upperBound + 2
      if body[ending.upperBound..<cursor] == Data("--".utf8) {
        guard cursor == body.endIndex || body[cursor...] == Data("\r\n".utf8) else {
          throw invalid("Unexpected data after the multipart upload.")
        }
        break
      }
    }

    guard let audio, !audio.isEmpty, let extensionName else {
      throw invalid("One nonempty audio file is required.")
    }
    return (LocalAudioUpload(audio: audio, fileExtension: extensionName), fields)
  }

  func textField(_ name: String, in fields: [String: Data]) throws -> String? {
    guard let data = fields[name] else { return nil }
    guard let value = String(data: data, encoding: .utf8) else { throw Self.invalid("Form fields must be UTF-8 text.") }
    return value
  }

  /// Stages audio with private permissions and removes it on success, failure, or cancellation.
  func withUploadedAudio<T: Sendable>(_ operation: @Sendable (URL) async throws -> T) async throws -> T {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-engine-audio-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
    let result: Result<T, Error>
    do {
      try Task.checkCancellation()
      let file = directory.appendingPathComponent("upload." + fileExtension)
      guard FileManager.default.createFile(atPath: file.path, contents: audio, attributes: [.posixPermissions: 0o600]) else {
        throw CoreFailure(code: "provider_failure", message: "The upload could not be staged for decoding.")
      }
      result = .success(try await operation(file))
    } catch {
      result = .failure(error)
    }
    do {
      try FileManager.default.removeItem(at: directory)
    } catch {
      throw CoreFailure(code: "audio_cleanup", message: "Temporary audio cleanup failed: \(error.localizedDescription)")
    }
    return try result.get()
  }

  private static func invalid(_ text: String) -> LocalAPIInputError { .invalid(text) }

  private static func parameters(_ text: String) throws -> (kind: String, values: [String: String]) {
    guard text.utf8.count <= 4096, !text.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else {
      throw invalid("Invalid multipart parameters.")
    }
    var parts: [String] = [], part = "", quoted = false, escaped = false
    for character in text {
      if escaped { part.append(character); escaped = false; continue }
      if character == "\\", quoted { escaped = true; continue }
      if character == "\"" { quoted.toggle(); continue }
      if character == ";", !quoted { parts.append(part); part = "" } else { part.append(character) }
    }
    guard !quoted, !escaped else { throw invalid("Unterminated multipart parameter.") }
    parts.append(part)
    var values: [String: String] = [:]
    for item in parts.dropFirst() {
      guard let equal = item.firstIndex(of: "=") else { throw invalid("Malformed multipart parameter.") }
      let key = item[..<equal].trimmingCharacters(in: .whitespaces).lowercased()
      guard !key.isEmpty, values[key] == nil else { throw invalid("Repeated multipart parameter.") }
      values[key] = item[item.index(after: equal)...].trimmingCharacters(in: .whitespaces)
    }
    return (parts[0].trimmingCharacters(in: .whitespaces).lowercased(), values)
  }
}
