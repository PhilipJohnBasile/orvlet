// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// A word of a transcription with its source-audio time range, and the speaker it was attributed to
/// when speaker diarization ran (specs/orvlet-engine.md, "Timed transcription and subtitles (row 2647)").
struct LocalTranscriptWord: Sendable, Equatable {
  let text: String
  let start: Double?
  let end: Double?
  var speaker: Int? = nil

  var isTimed: Bool {
    guard let start, let end else { return false }
    return start.isFinite && end.isFinite && start >= 0 && end > start
  }

  var json: [String: Any] {
    var value: [String: Any] = ["word": text, "start": start.map { $0 as Any } ?? NSNull(),
      "end": end.map { $0 as Any } ?? NSNull()]
    if let speaker { value["speaker"] = "speaker_\(speaker)" }
    return value
  }
}

/// One subtitle cue: a finite, positive-width range and its text.
struct LocalTranscriptCue: Sendable, Equatable {
  let start: Double
  let end: Double
  let text: String
  var speaker: Int? = nil

  var json: [String: Any] {
    var value: [String: Any] = ["start": start, "end": end, "text": text]
    if let speaker { value["speaker"] = "speaker_\(speaker)" }
    return value
  }
}

/// A transcription with word timings and the cues derived from them. `cues` comes from timed words
/// when there are any, else from speaker runs that carry their own range.
struct LocalTimedTranscript: Sendable, Equatable {
  let transcript: LocalTranscript
  let words: [LocalTranscriptWord]
  let cues: [LocalTranscriptCue]
}

enum TranscriptCues {
  /// Longest cue and the pause that ends one. These shape subtitles; they never invent a time.
  static let maximumSeconds = 7.0
  static let maximumCharacters = 96
  static let pauseSeconds = 1.0

  /// Groups timed words into cues. Returns nil when any word has no valid timing: a subtitle is
  /// never written with a guessed range.
  static func from(words: [LocalTranscriptWord]) -> [LocalTranscriptCue]? {
    guard !words.isEmpty, words.allSatisfy(\.isTimed) else { return nil }
    var cues: [LocalTranscriptCue] = []
    var open: (start: Double, end: Double, speaker: Int?, text: String)?
    func close() {
      if let open { cues.append(LocalTranscriptCue(start: open.start, end: open.end, text: open.text, speaker: open.speaker)) }
      open = nil
    }
    for word in words {
      guard let start = word.start, let end = word.end else { return nil }
      if let current = open {
        let pause = start - current.end
        let tooLong = end - current.start > maximumSeconds
        let tooWide = current.text.count + word.text.count + 1 > maximumCharacters
        let speakerChanged = current.speaker != word.speaker
        let sentenceEnd = current.text.hasSuffix(".") || current.text.hasSuffix("!") || current.text.hasSuffix("?")
        if speakerChanged || pause >= pauseSeconds || tooLong || tooWide || (sentenceEnd && pause >= 0.25) {
          close()
        }
      }
      if open == nil {
        open = (start, end, word.speaker, word.text)
      } else {
        open = (open!.start, end, open!.speaker, open!.text + " " + word.text)
      }
    }
    close()
    return cues
  }

  /// Cues from speaker runs that already have a range (the Whisper speaker-run path has no words).
  static func from(segments: [SpeakerTranscriptSegment]) -> [LocalTranscriptCue]? {
    var cues: [LocalTranscriptCue] = []
    for segment in segments {
      guard let start = segment.start, let end = segment.end, start.isFinite, end.isFinite, end > start else { return nil }
      cues.append(LocalTranscriptCue(start: start, end: end, text: segment.text, speaker: segment.speaker))
    }
    return cues
  }

  /// SRT, with a speaker prefix when the cue is attributed.
  static func srt(_ cues: [LocalTranscriptCue]) -> String {
    cues.enumerated().map { index, cue in
      "\(index + 1)\n\(stamp(cue.start, separator: ",")) --> \(stamp(cue.end, separator: ","))\n\(line(cue))\n"
    }.joined(separator: "\n")
  }

  /// WebVTT, one voice span per attributed cue.
  static func vtt(_ cues: [LocalTranscriptCue]) -> String {
    "WEBVTT\n\n" + cues.map { cue in
      "\(stamp(cue.start, separator: ".")) --> \(stamp(cue.end, separator: "."))\n\(line(cue))\n"
    }.joined(separator: "\n")
  }

  private static func line(_ cue: LocalTranscriptCue) -> String {
    if let speaker = cue.speaker { return "[speaker_\(speaker)] \(cue.text)" }
    return cue.text
  }

  static func stamp(_ seconds: Double, separator: String) -> String {
    let milliseconds = max(0, Int((seconds * 1000).rounded()))
    let hours = milliseconds / 3_600_000
    let minutes = (milliseconds / 60_000) % 60
    let whole = (milliseconds / 1000) % 60
    let fraction = milliseconds % 1000
    return String(format: "%02d:%02d:%02d%@%03d", hours, minutes, whole, separator, fraction)
  }
}
