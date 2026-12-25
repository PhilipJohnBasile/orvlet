// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CoreMedia
import Foundation
import Speech
import Testing
@testable import OrvletEngine

@Suite struct SpeechTranscriptAlignmentTests {
  private func word(_ text: String, _ start: Double, _ end: Double) -> SpeechTranscriptAlignment.RecognizedWord {
    SpeechTranscriptAlignment.RecognizedWord(text: text, start: start, end: end)
  }

  private func timedPhrase(_ text: String, _ start: Double, _ end: Double) -> AttributedString {
    var value = AttributedString(text)
    if #available(macOS 26.0, *) {
      value[AttributeScopes.SpeechAttributes.TimeRangeAttribute.self] = CMTimeRange(
        start: CMTime(seconds: start, preferredTimescale: 1_000),
        end: CMTime(seconds: end, preferredTimescale: 1_000))
    }
    return value
  }

  private func timedWords(_ values: [(String, Double, Double)]) -> AttributedString {
    var result = AttributedString()
    for (index, item) in values.enumerated() {
      result.append(timedPhrase(item.0, item.1, item.2))
      if index < values.count - 1 { result.append(AttributedString(" ")) }
    }
    return result
  }

  @Test func extractsSourceAudioRangesForIndividualWords() throws {
    let result = try SpeechTranscriptAlignment.recognizedWords(
      from: [timedWords([("Hello,", 0.1, 0.3), ("world!", 0.4, 0.8)])],
      duration: 1,
      language: "en-US")
    #expect(result == [word("Hello,", 0.1, 0.3), word("world!", 0.4, 0.8)])
  }

  @Test func refusesPhraseLevelOrMissingAudioTimeRanges() throws {
    #expect(throws: LocalAPIInputError.self) {
      try SpeechTranscriptAlignment.recognizedWords(from: [timedPhrase("hello world", 0, 0.5)], duration: 1, language: "en")
    }
    #expect(throws: LocalAPIInputError.self) {
      try SpeechTranscriptAlignment.recognizedWords(from: [AttributedString("hello")], duration: 1, language: "en")
    }
  }

  @Test func preservesSuppliedPunctuationAndAlignsNormalizedWordsInOrder() throws {
    let result = try SpeechTranscriptAlignment.align(
      transcript: "  Café, brave New WORLD!  ",
      recognized: [word("cafe", 0.1, 0.25), word("new", 0.5, 0.7), word("world.", 0.75, 0.95)],
      duration: 1,
      language: "en-US")

    #expect(result.transcript == "  Café, brave New WORLD!  ")
    #expect(result.words == [
      SpeechTranscriptAlignmentWord(text: "Café,", start: 0.1, end: 0.25),
      SpeechTranscriptAlignmentWord(text: "brave", start: nil, end: nil),
      SpeechTranscriptAlignmentWord(text: "New", start: 0.5, end: 0.7),
      SpeechTranscriptAlignmentWord(text: "WORLD!", start: 0.75, end: 0.95),
    ])
    #expect(result.mismatches.unmatchedTranscriptWords == ["brave"])
    #expect(result.mismatches.extraRecognizedWords.isEmpty)
    #expect(throws: LocalAPIInputError.self) { try result.exported(.srt) }
    #expect(throws: LocalAPIInputError.self) { try result.exported(.vtt) }
    #expect(throws: LocalAPIInputError.self) { try result.exported(.tsv) }

    let json = result.json(model: "apple-speech-recognition")
    let words = try #require(json["words"] as? [[String: Any]])
    #expect(words[1]["start"] is NSNull)
    #expect((json["text"] as? String) == result.transcript)
  }

  @Test func reportsBothMissingAndExtraRecognitionWords() throws {
    let result = try SpeechTranscriptAlignment.align(
      transcript: "start desired end",
      recognized: [word("start", 0.1, 0.2), word("unexpected", 0.3, 0.4), word("end", 0.5, 0.6)],
      duration: 1,
      language: "en")

    #expect(result.mismatches.unmatchedTranscriptWords == ["desired"])
    #expect(result.mismatches.extraRecognizedWords == ["unexpected"])
    #expect(result.words.first?.start == 0.1)
    #expect(result.words.last?.end == 0.6)
  }

  @Test func repeatedWordsUseTheFirstMonotonicMatches() throws {
    let result = try SpeechTranscriptAlignment.align(
      transcript: "go go now",
      recognized: [word("go", 0.1, 0.2), word("now", 0.3, 0.4)],
      duration: 1,
      language: "en")

    #expect(result.words.map(\.start) == [0.1, nil, 0.3])
    #expect(result.mismatches.unmatchedTranscriptWords == ["go"])
  }

  @Test func validatesTimingOrderBoundsAndFiniteValues() throws {
    #expect(throws: LocalAPIInputError.self) {
      try SpeechTranscriptAlignment.align(
        transcript: "backwards",
        recognized: [word("backwards", 0.5, 0.4)], duration: 1, language: "en")
    }
    #expect(throws: LocalAPIInputError.self) {
      try SpeechTranscriptAlignment.align(
        transcript: "outside",
        recognized: [word("outside", 0.8, 1.2)], duration: 1, language: "en")
    }
    #expect(throws: LocalAPIInputError.self) {
      try SpeechTranscriptAlignment.align(
        transcript: "nonfinite",
        recognized: [word("nonfinite", .nan, 0.5)], duration: 1, language: "en")
    }
    #expect(throws: LocalAPIInputError.self) {
      try SpeechTranscriptAlignment.recognizedWords(
        from: [timedPhrase("outside", 0.8, 1.2)], duration: 1, language: "en")
    }
  }

  @Test func clampsARecognizerEndThatRoundsFractionallyPastTheDuration() throws {
    let result = try SpeechTranscriptAlignment.align(
      transcript: "last",
      recognized: [word("last", 0.8, 1.05)], duration: 1, language: "en")
    #expect(result.words.first?.end == 1)
    let words = try SpeechTranscriptAlignment.recognizedWords(
      from: [timedPhrase("last", 0.8, 1.05)], duration: 1, language: "en")
    #expect(words.first?.end == 1)
  }

  @Test func exportsWordTimingAsJSONSubRipWebVTTAndTSV() throws {
    let result = try SpeechTranscriptAlignment.align(
      transcript: "Hello, world!",
      recognized: [word("hello", 0.123, 0.456), word("WORLD", 0.6, 0.95)],
      duration: 1,
      language: "en-US")

    let json = try result.exported(.json)
    #expect(json.contains("Hello, world!"))
    #expect(json.contains("\"start\":0.123"))
    let srt = try result.exported(.srt)
    #expect(srt.contains("00:00:00,123 --> 00:00:00,456"))
    #expect(srt.contains("Hello,"))
    let vtt = try result.exported(.vtt)
    #expect(vtt.hasPrefix("WEBVTT\n\n"))
    #expect(vtt.contains("00:00:00.600 --> 00:00:00.950"))
    let tsv = try result.exported(.tsv)
    #expect(tsv.hasPrefix("index\tword\tstart_seconds\tend_seconds\n"))
    #expect(tsv.contains("2\tworld!\t0.6\t0.95"))
  }

  @Test func subtitleExportRefusesSubMillisecondIntervals() throws {
    let result = try SpeechTranscriptAlignment.align(
      transcript: "tiny",
      recognized: [word("tiny", 0.0011, 0.0014)],
      duration: 1,
      language: "en")
    #expect(throws: LocalAPIInputError.self) { try result.exported(.srt) }
  }
}
