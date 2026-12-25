// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreMedia
import Foundation
import Speech

struct SpeechTranscriptAlignmentWord: Sendable, Equatable {
  let text: String
  let start: Double?
  let end: Double?
}

struct SpeechTranscriptAlignmentMismatch: Sendable, Equatable {
  let unmatchedTranscriptWords: [String]
  let extraRecognizedWords: [String]

  var isEmpty: Bool { unmatchedTranscriptWords.isEmpty && extraRecognizedWords.isEmpty }
}

struct SpeechTranscriptAlignmentResult: Sendable, Equatable {
  let transcript: String
  let duration: Double
  let language: String
  let words: [SpeechTranscriptAlignmentWord]
  let mismatches: SpeechTranscriptAlignmentMismatch

  var isComplete: Bool { mismatches.isEmpty && words.allSatisfy { $0.start != nil && $0.end != nil } }

  func json(model: String) -> [String: Any] {
    let encodedWords: [[String: Any]] = words.map { word in
      ["text": word.text, "start": word.start as Any? ?? NSNull(), "end": word.end as Any? ?? NSNull()]
    }
    return [
      "text": transcript,
      "duration": duration,
      "language": language,
      "model": model,
      "words": encodedWords,
      "mismatches": [
        "unmatched_transcript_words": mismatches.unmatchedTranscriptWords,
        "extra_recognized_words": mismatches.extraRecognizedWords,
      ],
    ]
  }

  func exported(_ format: LocalTranscriptAlignmentRequest.Format, model: String = AppleSpeechTranscriber.modelID) throws -> String {
    guard isComplete else {
      throw LocalAPIInputError.invalid("Timestamp export needs a complete word match. Request json to inspect unmatched words.")
    }
    switch format {
    case .json:
      let data: Data
      do { data = try JSONSerialization.data(withJSONObject: json(model: model), options: [.sortedKeys]) }
      catch { throw LocalAPIInputError.invalid("The aligned transcript could not be encoded as JSON.") }
      guard let value = String(data: data, encoding: .utf8) else {
        throw LocalAPIInputError.invalid("The aligned transcript could not be encoded as UTF-8.")
      }
      return value
    case .srt:
      return try subtitle(format: .srt)
    case .vtt:
      return try subtitle(format: .vtt)
    case .tsv:
      return tsv()
    }
  }

  private enum SubtitleFormat { case srt, vtt }

  private func subtitle(format: SubtitleFormat) throws -> String {
    var cues: [String] = []
    for (index, word) in words.enumerated() {
      guard let start = word.start, let end = word.end else {
        throw LocalAPIInputError.invalid("Timestamp export needs a complete word match.")
      }
      let startMs = Int64((start * 1_000).rounded())
      let endMs = Int64((end * 1_000).rounded())
      guard endMs > startMs else {
        throw LocalAPIInputError.invalid("Timestamp export needs word intervals of at least one millisecond.")
      }
      let separator = format == .srt ? "," : "."
      let cue = (format == .srt ? "\(index + 1)\n" : "")
        + "\(Self.timestamp(startMs, separator: separator)) --> \(Self.timestamp(endMs, separator: separator))\n"
        + word.text
      cues.append(cue)
    }
    let body = cues.joined(separator: "\n\n")
    return format == .vtt ? "WEBVTT\n\n" + body + "\n" : body + "\n"
  }

  private func tsv() -> String {
    (["index\tword\tstart_seconds\tend_seconds"] + words.enumerated().map { index, word in
      "\(index + 1)\t\(Self.tsvCell(word.text))\t\(String(word.start!))\t\(String(word.end!))"
    }).joined(separator: "\n") + "\n"
  }

  private static func tsvCell(_ value: String) -> String {
    guard value.contains(where: { $0 == "\t" || $0 == "\n" || $0 == "\r" || $0 == "\"" }) else { return value }
    return "\"" + value.replacingOccurrences(of: "\"", with: "\"\"") + "\""
  }

  private static func timestamp(_ milliseconds: Int64, separator: String) -> String {
    let hours = milliseconds / 3_600_000
    let minutes = (milliseconds / 60_000) % 60
    let seconds = (milliseconds / 1_000) % 60
    let remainder = milliseconds % 1_000
    return String(format: "%02lld:%02lld:%02lld%@%03lld", hours, minutes, seconds, separator, remainder)
  }
}

/// Deterministic, non-forced alignment of supplied words to actual time-indexed local ASR output.
/// It never estimates a word interval from a phrase interval or interpolates across missing words.
enum SpeechTranscriptAlignment {
  static let maximumDurationSeconds = 600.0
  /// Apple's CMTime ranges can round the final word's end this far past the decoded duration
  /// (specs/local-transcript-alignment.md); within the bound the end clamps to the duration.
  private static let durationOvershootToleranceSeconds = 0.1
  private static let maximumRecognizedWords = 4_096
  private static let maximumLCSCells = 8_400_000

  private struct Word {
    let text: String
    let key: String
  }

  struct RecognizedWord: Sendable, Equatable {
    let text: String
    let start: Double?
    let end: Double?
  }

  private struct TimedPiece: Equatable {
    let start: Double
    let end: Double
  }

  static func recognizedWords(from results: [AttributedString], duration: Double, language: String) throws -> [RecognizedWord] {
    guard #available(macOS 26.0, *) else {
      throw CoreFailure(code: "unsupported", message: "On-device speech timing requires macOS 26 or later.")
    }
    guard duration.isFinite, duration > 0, duration <= maximumDurationSeconds else {
      throw LocalAPIInputError.invalid("Alignment needs a decoded audio duration from 0 to 10 minutes.")
    }

    var recognized: [RecognizedWord] = []
    var currentText = ""
    var currentPieces: [TimedPiece] = []
    var previousStart = -Double.infinity
    var previousEnd = -Double.infinity
    var sawTimeAttribute = false

    func finishWord() throws {
      guard !currentText.isEmpty else { return }
      let key = normalized(currentText, language: language)
      if !key.isEmpty {
        let start = currentPieces.map(\.start).min()
        let end = currentPieces.map(\.end).max()
        recognized.append(RecognizedWord(text: currentText, start: start, end: end))
        guard recognized.count <= maximumRecognizedWords else {
          throw LocalAPIInputError.invalid("The recognized transcript contains too many words to align safely.")
        }
      }
      currentText = ""
      currentPieces.removeAll(keepingCapacity: true)
    }

    for result in results {
      for run in result.runs {
        let text = String(result[run.range].characters)
        let range = run[AttributeScopes.SpeechAttributes.TimeRangeAttribute.self]
        var piece: TimedPiece?
        if let range {
          sawTimeAttribute = true
          let start = range.start.seconds
          let rawEnd = CMTimeRangeGetEnd(range).seconds
          let end = min(rawEnd, duration)
          guard range.isValid, range.start.isNumeric, range.duration.isNumeric,
            start.isFinite, rawEnd.isFinite, start >= 0, end > start,
            rawEnd <= duration + durationOvershootToleranceSeconds,
            start >= previousStart, rawEnd >= previousEnd else {
            throw LocalAPIInputError.invalid("The local speech recognizer returned a non-monotonic or out-of-bounds audio time range.")
          }
          previousStart = start
          previousEnd = end
          piece = TimedPiece(start: start, end: end)
          guard words(in: text, language: language).count <= 1 else {
            throw LocalAPIInputError.invalid("The local speech recognizer returned phrase-level timing; word timing is unavailable.")
          }
        }

        for character in text {
          if character.isWhitespace {
            try finishWord()
          } else {
            currentText.append(character)
            if let piece { currentPieces.append(piece) }
          }
        }
      }
    }
    try finishWord()
    guard sawTimeAttribute else {
      throw LocalAPIInputError.invalid("The local speech recognizer returned no source-audio time ranges.")
    }
    guard recognized.count <= maximumRecognizedWords else {
      throw LocalAPIInputError.invalid("The recognized transcript contains too many words to align safely.")
    }
    return recognized
  }

  static func words(in text: String, language: String) -> [String] {
    let rawWords = text.split(whereSeparator: \.isWhitespace).map(String.init)
    var result: [String] = []
    var prefix = ""
    for rawWord in rawWords {
      if normalized(rawWord, language: language).isEmpty {
        if !result.isEmpty { result[result.count - 1] += rawWord }
        else { prefix += rawWord }
      } else {
        result.append(prefix + rawWord)
        prefix = ""
      }
    }
    if !prefix.isEmpty, !result.isEmpty { result[result.count - 1] += prefix }
    return result
  }

  static func align(
    transcript: String,
    recognized: [RecognizedWord],
    duration: Double,
    language: String
  ) throws -> SpeechTranscriptAlignmentResult {
    guard duration.isFinite, duration > 0, duration <= maximumDurationSeconds else {
      throw LocalAPIInputError.invalid("Alignment needs a decoded audio duration from 0 to 10 minutes.")
    }
    let targets = words(in: transcript, language: language).map { Word(text: $0, key: normalized($0, language: language)) }
    guard !targets.isEmpty, targets.count <= LocalTranscriptAlignmentRequest.maximumTranscriptWords,
      recognized.count <= maximumRecognizedWords else {
      throw LocalAPIInputError.invalid("The transcript or recognized word count is outside the alignment limit.")
    }

    var timed: [RecognizedWord] = []
    var untimedRecognized: [String] = []
    var previousStart = -Double.infinity
    var previousEnd = -Double.infinity
    for word in recognized {
      guard let start = word.start, let rawEnd = word.end else {
        untimedRecognized.append(word.text)
        continue
      }
      let end = min(rawEnd, duration)
      guard start.isFinite, rawEnd.isFinite, start >= 0, end > start,
        rawEnd <= duration + durationOvershootToleranceSeconds,
        start >= previousStart, rawEnd >= previousEnd else {
        throw LocalAPIInputError.invalid("The local speech recognizer returned a non-monotonic or out-of-bounds word timing.")
      }
      previousStart = start
      previousEnd = end
      timed.append(RecognizedWord(text: word.text, start: start, end: end))
    }
    let source = timed.map { Word(text: $0.text, key: normalized($0.text, language: language)) }
    let matches = try longestMatches(targets, source)
    var used = Set<Int>()
    let words = targets.enumerated().map { index, target -> SpeechTranscriptAlignmentWord in
      guard let sourceIndex = matches[index] else {
        return SpeechTranscriptAlignmentWord(text: target.text, start: nil, end: nil)
      }
      used.insert(sourceIndex)
      let timing = timed[sourceIndex]
      return SpeechTranscriptAlignmentWord(text: target.text, start: timing.start, end: timing.end)
    }
    let unmatchedTarget = words.filter { $0.start == nil }.map(\.text)
    let extraSource = untimedRecognized + timed.enumerated().compactMap { index, word in used.contains(index) ? nil : word.text }
    let mismatch = SpeechTranscriptAlignmentMismatch(
      unmatchedTranscriptWords: unmatchedTarget,
      extraRecognizedWords: extraSource)
    return SpeechTranscriptAlignmentResult(
      transcript: transcript,
      duration: duration,
      language: language,
      words: words,
      mismatches: mismatch)
  }

  /// For each supplied word, the index of its match in `recognized` (longest common subsequence of
  /// normalized words), or nil.
  static func matches(_ supplied: [String], _ recognized: [String], language: String) throws -> [Int?] {
    try longestMatches(supplied.map { Word(text: $0, key: normalized($0, language: language)) },
      recognized.map { Word(text: $0, key: normalized($0, language: language)) })
  }

  private static func longestMatches(_ target: [Word], _ source: [Word]) throws -> [Int?] {
    let rows = target.count + 1, columns = source.count + 1
    guard rows <= Int.max / columns, rows * columns <= maximumLCSCells else {
      throw LocalAPIInputError.invalid("The transcript and recognition output are too large to align safely.")
    }
    var table = [UInt16](repeating: 0, count: rows * columns)
    if !target.isEmpty, !source.isEmpty {
      for row in stride(from: target.count - 1, through: 0, by: -1) {
        for column in stride(from: source.count - 1, through: 0, by: -1) {
          let index = row * columns + column
          if target[row].key == source[column].key {
            table[index] = table[(row + 1) * columns + column + 1] + 1
          } else {
            table[index] = max(table[(row + 1) * columns + column], table[row * columns + column + 1])
          }
        }
      }
    }

    var matches = [Int?](repeating: nil, count: target.count)
    var row = 0, column = 0
    while row < target.count && column < source.count {
      if target[row].key == source[column].key {
        matches[row] = column
        row += 1
        column += 1
      } else if table[(row + 1) * columns + column] >= table[row * columns + column + 1] {
        row += 1
      } else {
        column += 1
      }
    }
    return matches
  }

  private static func normalized(_ text: String, language: String) -> String {
    let folded = text.folding(
      options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive],
      locale: Locale(identifier: language))
    return String(String.UnicodeScalarView(folded.unicodeScalars.filter(CharacterSet.alphanumerics.contains)))
  }
}
