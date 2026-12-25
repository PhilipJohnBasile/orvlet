// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Word timings, subtitle files and speaker labels on the transcription route
/// (specs/orvlet-engine.md, row 2647).
@Suite struct TranscriptionTimingRow2647Tests {
  private func request(_ fields: [(String, String)], format: String? = nil) throws -> LocalTranscriptionRequest {
    var form = MultipartBody()
    form.field("model", AppleSpeechTranscriber.modelID)
    if let format { form.field("response_format", format) }
    for (name, value) in fields { form.field(name, value) }
    form.file("clip.wav", Data([1]))
    return try LocalTranscriptionRequest(body: form.data, contentType: MultipartBody.contentType)
  }

  private func transcript() -> LocalTranscript {
    LocalTranscript(text: "Hello there. How are you?", duration: 4.2, language: "en-US")
  }

  private func timed() -> LocalTimedTranscript {
    let words = [
      LocalTranscriptWord(text: "Hello", start: 0.1, end: 0.4),
      LocalTranscriptWord(text: "there.", start: 0.45, end: 0.8),
      LocalTranscriptWord(text: "How", start: 1.4, end: 1.6, speaker: 1),
      LocalTranscriptWord(text: "are", start: 1.62, end: 1.8, speaker: 1),
      LocalTranscriptWord(text: "you?", start: 1.82, end: 2.1, speaker: 1),
    ]
    return LocalTimedTranscript(transcript: transcript(), words: words, cues: TranscriptCues.from(words: words) ?? [])
  }

  @Test func repeatedTimestampGranularitiesAreAccepted() throws {
    let request = try request([("timestamp_granularities[]", "word"), ("timestamp_granularities[]", "segment")],
      format: "verbose_json")
    #expect(request.granularities == ["word", "segment"])
    #expect(request.wantsWords && request.wantsSegments)
  }

  @Test func granularitiesNeedVerboseJSONAndKnownNames() {
    #expect(throws: LocalAPIInputError.self) { _ = try request([("timestamp_granularities[]", "word")]) }
    #expect(throws: LocalAPIInputError.self) {
      _ = try request([("timestamp_granularities[]", "sentence")], format: "verbose_json")
    }
  }

  @Test func subtitlesNeedAFormatThatCarriesCues() throws {
    #expect(try request([], format: "srt").isSubtitle)
    #expect(try request([("diarize", "true")], format: "vtt").diarize)
    #expect(throws: LocalAPIInputError.self) { _ = try request([("diarize", "true")]) }
    #expect(throws: LocalAPIInputError.self) {
      _ = try request([("diarize", "true"), ("stream", "true")], format: "srt")
    }
  }

  @Test func verboseJSONCarriesWordTimingsAndSegments() throws {
    let request = try request([("timestamp_granularities[]", "word")], format: "verbose_json")
    let body = try request.response(transcript(), timed: timed())
    let words = try #require(body["words"] as? [[String: Any]])
    #expect(words.count == 5)
    #expect(words[0]["word"] as? String == "Hello")
    #expect(words[0]["start"] as? Double == 0.1)
    let segments = try #require(body["segments"] as? [[String: Any]])
    #expect(segments.count == 2)
    #expect(segments[0]["id"] as? Int == 0)
    #expect(segments[1]["speaker"] as? String == "speaker_1")
    #expect(segments[1]["text"] as? String == "How are you?")
  }

  @Test func plainJSONKeepsOnlyTheText() throws {
    let request = try request([])
    let body = try request.response(transcript(), timed: timed())
    #expect(body["text"] as? String == "Hello there. How are you?")
    #expect(body["words"] == nil && body["segments"] == nil)
  }

  @Test func cuesBreakAtPausesSpeakersAndSentences() {
    let cues = TranscriptCues.from(words: timed().words)
    #expect(cues?.count == 2)
    #expect(cues?[0].start == 0.1 && cues?[0].end == 0.8)
    #expect(cues?[0].speaker == nil)
    #expect(cues?[1].speaker == 1)
  }

  @Test func subtitleFormatsUseMillisecondTimecodes() throws {
    let cues = try #require(TranscriptCues.from(words: timed().words))
    let srt = TranscriptCues.srt(cues)
    #expect(srt.contains("1\n00:00:00,100 --> 00:00:00,800\nHello there.\n"))
    #expect(srt.contains("[speaker_1] How are you?"))
    let vtt = TranscriptCues.vtt(cues)
    #expect(vtt.hasPrefix("WEBVTT\n\n"))
    #expect(vtt.contains("00:00:01.400 --> 00:00:02.100"))
    #expect(try request([], format: "vtt").subtitles(timed()) == vtt)
  }

  @Test func anUntimedWordFailsSubtitleExportClosed() {
    var incomplete = timed()
    incomplete = LocalTimedTranscript(transcript: incomplete.transcript,
      words: incomplete.words + [LocalTranscriptWord(text: "Unheard", start: nil, end: nil)],
      cues: incomplete.cues)
    #expect(throws: LocalAPIInputError.self) { _ = try request([], format: "srt").subtitles(incomplete) }
    #expect(TranscriptCues.from(words: incomplete.words) == nil)
  }

  @Test func noTimingAtAllHasNoSubtitle() {
    let empty = LocalTimedTranscript(transcript: transcript(), words: [], cues: [])
    #expect(throws: LocalAPIInputError.self) { _ = try request([], format: "srt").subtitles(empty) }
    #expect(TranscriptCues.from(words: []) == nil)
    let fallback = TranscriptCues.from(words: []) ?? TranscriptCues.from(segments: [
      SpeakerTranscriptSegment(start: 0.2, end: 1.5, speaker: 0, text: "Speaker turn fallback."),
    ])
    #expect(fallback?.count == 1)
    #expect(fallback?[0].speaker == 0)
  }
}
