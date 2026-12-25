// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Whisper forced alignment of a supplied transcript (specs/local-transcript-alignment.md, "Whisper
// forced alignment"). The model-backed tests run only when ORVLET_ENGINE_TEST_WHISPER_CT2 names a
// CTranslate2 Whisper folder already on this Mac. Each word is synthesized separately with macOS
// `say` and placed at a known offset, so the true word intervals are known; nothing is downloaded.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

private struct NoChat: LocalModelResponding {
  func modelIdentifiers() async -> [String] { [] }
  func complete(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalChatCompletion {
    throw CoreFailure(code: "unavailable_capability", message: "no chat")
  }
  func stream(model: String, messages: [LocalChatMessage], maxTokens: Int?, temperature: Double?) async throws -> LocalModelStream {
    throw CoreFailure(code: "unavailable_capability", message: "no chat")
  }
}

private func say(_ text: String) throws -> [Float] {
  let url = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-align-test-\(UUID().uuidString).wav")
  defer { try? FileManager.default.removeItem(at: url) }
  let process = Process()
  process.executableURL = URL(fileURLWithPath: "/usr/bin/say")
  process.arguments = ["-o", url.path, "--file-format=WAVE", "--data-format=LEI16@16000", text]
  try process.run()
  process.waitUntilExit()
  guard process.terminationStatus == 0 else { throw CoreFailure(code: "test", message: "say failed") }
  return try WhisperAudio.decodeMono16k(file: url).samples
}

/// Trims leading and trailing near-silence so a word's placed interval is its audible interval.
private func trimmed(_ samples: [Float]) -> [Float] {
  let threshold: Float = 0.01
  guard let first = samples.firstIndex(where: { abs($0) > threshold }),
    let last = samples.lastIndex(where: { abs($0) > threshold }) else { return samples }
  return Array(samples[first...last])
}

/// Speech whose word intervals are known: each word synthesized alone, separated by `gap` seconds.
private func knownSpeech(_ words: [String], lead: Double = 0.6, gap: Double = 0.45)
  throws -> (samples: [Float], truth: [(start: Double, end: Double)]) {
  var samples = [Float](repeating: 0, count: Int(lead * 16_000))
  var truth: [(Double, Double)] = []
  for word in words {
    let audio = trimmed(try say(word))
    let start = Double(samples.count) / 16_000
    samples += audio
    truth.append((start, Double(samples.count) / 16_000))
    samples += [Float](repeating: 0, count: Int(gap * 16_000))
  }
  return (samples, truth)
}

private func wav(_ samples: [Float]) -> Data {
  var pcm = Data(capacity: samples.count * 2)
  for sample in samples {
    let value = Int16(max(-1, min(1, sample)) * 32_767)
    withUnsafeBytes(of: value.littleEndian) { pcm.append(contentsOf: $0) }
  }
  var header = Data("RIFF".utf8)
  func word(_ value: UInt16) { withUnsafeBytes(of: value.littleEndian) { header.append(contentsOf: $0) } }
  func dword(_ value: UInt32) { withUnsafeBytes(of: value.littleEndian) { header.append(contentsOf: $0) } }
  dword(UInt32(pcm.count + 36)); header.append(Data("WAVEfmt ".utf8))
  dword(16); word(1); word(1); dword(16_000); dword(32_000); word(2); word(16)
  header.append(Data("data".utf8)); dword(UInt32(pcm.count))
  return header + pcm
}

@Suite(.serialized) struct WhisperForcedAlignmentTests {
  init() { MetalLibraryAnchor.register }

  static let token = String(repeating: "a", count: 64)
  static let whisperPath = ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_WHISPER_CT2"]

  // MARK: Pure steps

  @Test func medianFilterReflectsAtTheEdges() {
    #expect(WhisperForcedAlignment.medianFilter([1, 9, 2, 8, 3], width: 3) == [9, 2, 8, 3, 8])
    #expect(WhisperForcedAlignment.medianFilter([5, 1, 4], width: 7) == [5, 1, 4], "too short to pad: unchanged")
  }

  @Test func dtwFollowsTheCheapestMonotonicPath() throws {
    // Row 0 is cheap in columns 0–1, row 1 in column 2, row 2 in columns 3–4.
    let cost: [Float] = [0, 0, 9, 9, 9,
                         9, 9, 0, 9, 9,
                         9, 9, 9, 0, 0]
    let path = try WhisperForcedAlignment.dtw(cost, rows: 3, columns: 5)
    #expect(path.rows == [0, 0, 1, 2, 2])
    #expect(path.columns == [0, 1, 2, 3, 4])
    #expect(throws: CancellationError.self) { _ = try WhisperForcedAlignment.dtw(
      [Float](repeating: 0, count: 3 * 128), rows: 3, columns: 128, cancelled: { true }) }
  }

  @Test func wordIntervalsComeFromWhereEachTokenAttends() throws {
    // Row r is the decoder position that predicts text token r: token 0 is heard in frames 0–9,
    // token 1 in 10–29, token 2 in 30–39, and the last row (predicting the end) attends 40–49.
    let rows = 4, frames = 50
    var probabilities = [Float](repeating: 0.001, count: rows * frames)
    func attend(_ row: Int, _ range: Range<Int>) { for frame in range { probabilities[row * frames + frame] = 1 } }
    attend(0, 0..<10); attend(1, 10..<30); attend(2, 30..<40); attend(3, 40..<50)
    let intervals = try WhisperForcedAlignment.wordIntervals(probabilities: probabilities, heads: 1, tokenRows: rows,
      frames: frames, ranges: [0..<1, 1..<3])
    #expect(intervals.count == 2)
    #expect(abs(intervals[0].start - 0.0) < 0.041 && abs(intervals[0].end - 0.2) < 0.041, "\(intervals)")
    #expect(abs(intervals[1].start - 0.2) < 0.041 && abs(intervals[1].end - 0.8) < 0.041, "\(intervals)")
  }

  @Test func wordIntervalsShrinkToTheirSignal() {
    let levels: [Float] = [0, 0, 0.5, 0.6, 0, 0, 0.4, 0]
    func trim(_ start: Int, _ end: Int) -> [Int] {
      let span = WhisperForcedAlignment.trimmedToSignal(start: start, end: end, levels: levels, threshold: 0.1)
      return [span.start, span.end]
    }
    #expect(trim(0, 4) == [2, 4])
    #expect(trim(4, 8) == [6, 7])
    #expect(trim(4, 6) == [4, 6], "no signal: unchanged")
    // A previous word's tail, a long pause, then the word: the louder run after the pause is kept.
    let tail: [Float] = [0.2] + [Float](repeating: 0, count: 10) + [0.5, 0.6, 0, 0.5]
    let span = WhisperForcedAlignment.trimmedToSignal(start: 0, end: tail.count, levels: tail, threshold: 0.1)
    #expect(span.start == 11 && span.end == 15, "a short gap stays inside the word")
    let samples = [Float](repeating: 0, count: 320) + [Float](repeating: 0.5, count: 320)
    #expect(WhisperForcedAlignment.frameLevels(samples, frames: 2) == [0, 0.5])
  }

  @Test func wordsMustSpellBackExactly() throws {
    let vocabulary = try WhisperVocabulary(tokenizerJSON: [
      "model": ["type": "BPE", "vocab": ["Ġhi": 0, "Ġthere": 1, "<|endoftext|>": 2, "<|startoftranscript|>": 3,
        "<|transcribe|>": 4, "<|notimestamps|>": 5, "<|nospeech|>": 6]]], config: [:], vocabularySize: 7)
    let table = [" hi": [0], " there": [1]]
    let tokens = try WhisperForcedAlignment.tokens(words: ["hi", "there"], encode: { table[$0] ?? [] }, vocabulary: vocabulary)
    #expect(tokens == .init(tokens: [0, 1], ranges: [0..<1, 1..<2]))
    #expect(throws: LocalAPIInputError.self) {
      _ = try WhisperForcedAlignment.tokens(words: ["hi", "you"], encode: { table[$0] ?? [] }, vocabulary: vocabulary)
    }
    #expect(throws: LocalAPIInputError.self, "a special token is not text") {
      _ = try WhisperForcedAlignment.tokens(words: ["hi"], encode: { _ in [2] }, vocabulary: vocabulary)
    }
  }

  @Test func theRouteRefusesAWhisperFolderWhenWhisperIsUnavailable() async throws {
    let server = LocalModelServer(responder: NoChat(), port: 0, accessToken: Self.token)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    var form = MultipartBody()
    form.field("model", "/tmp/no-such-whisper")
    form.field("transcript", "hello")
    form.file("clip.wav", wav([Float](repeating: 0, count: 16_000)))
    let reply = try await http(port, "POST", path: "/v1/audio/alignments", token: Self.token, body: form.data,
      contentType: MultipartBody.contentType)
    #expect(reply.status >= 400 && reply.status < 600)
    #expect(String(decoding: reply.body, as: UTF8.self).contains("cannot run Whisper"))
  }

  // MARK: Real model (opt-in)

  @Test(.enabled(if: whisperPath != nil)) func alignsKnownSpeechToItsTrueWordIntervals() async throws {
    let path = try #require(Self.whisperPath)
    let words = ["Orange", "river", "seven", "window", "quietly", "tomorrow"]
    let speech = try knownSpeech(words)
    let host = EngineWhisperHost()
    let file = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-align-\(UUID().uuidString).wav")
    try wav(speech.samples).write(to: file)
    defer { try? FileManager.default.removeItem(at: file) }
    let started = Date()
    let result = try await host.align(file: file, model: path, transcript: words.joined(separator: " "), language: "en")
    let elapsed = Date().timeIntervalSince(started)
    var report: [[String: Any]] = []
    for (index, word) in result.words.enumerated() {
      let truth = speech.truth[index]
      let start = try #require(word.start, "\(word.text) is timed"), end = try #require(word.end)
      report.append(["word": word.text, "start": start, "end": end, "true_start": truth.start, "true_end": truth.end])
      // Within 0.25 s of each true edge (12 frames), and inside the word's own gap-bounded slot.
      #expect(abs(start - truth.start) <= 0.25, "\(word.text) start \(start) vs \(truth.start)")
      #expect(abs(end - truth.end) <= 0.25, "\(word.text) end \(end) vs \(truth.end)")
      #expect(end > start)
    }
    let midpointsInside = zip(result.words, speech.truth).filter { word, truth in
      let mid = ((word.start ?? 0) + (word.end ?? 0)) / 2
      return mid >= truth.start && mid <= truth.end
    }.count
    #expect(midpointsInside == words.count, "every aligned word's midpoint lies inside its true interval")
    #expect(result.isComplete)
    #expect(result.language == "en")
    print("[align] known speech \(String(format: "%.2f", result.duration)) s in \(String(format: "%.2f", elapsed)) s: \(report)")
  }

  @Test(.enabled(if: whisperPath != nil)) func theRouteExportsRefusesMismatchesAndHonoursLimits() async throws {
    let path = try #require(Self.whisperPath)
    let host = EngineWhisperHost()
    let server = LocalModelServer(responder: NoChat(), port: 0, accessToken: Self.token, whisperResponder: host)
    try server.start()
    defer { try? server.stop() }
    let port = UInt16(try #require(server.endpoint?.port))
    let sentence = "The quick brown fox jumps over the lazy dog."
    let audio = wav(try say(sentence))
    func align(_ transcript: String, format: String = "json", language: String? = "en", audio: Data = audio)
      async throws -> (status: Int, body: String, type: String?) {
      var form = MultipartBody()
      form.field("model", path)
      form.field("transcript", transcript)
      form.field("response_format", format)
      if let language { form.field("language", language) }
      form.file("speech.wav", audio)
      let reply = try await http(port, "POST", path: "/v1/audio/alignments", token: Self.token, body: form.data,
        contentType: MultipartBody.contentType)
      return (reply.status, String(decoding: reply.body, as: UTF8.self), reply.type)
    }

    let json = try await align(sentence)
    #expect(json.status == 200, "\(json.body)")
    let object = try #require(try JSONSerialization.jsonObject(with: Data(json.body.utf8)) as? [String: Any])
    let timed = try #require(object["words"] as? [[String: Any]])
    print("[align] route json: \(json.body)")
    #expect(timed.map { $0["text"] as? String } == ["The", "quick", "brown", "fox", "jumps", "over", "the", "lazy", "dog."])
    #expect(timed.allSatisfy { $0["start"] is Double && $0["end"] is Double })
    #expect(object["model"] as? String == path)
    let starts = timed.compactMap { $0["start"] as? Double }
    #expect(starts == starts.sorted(), "monotonic")

    let srt = try await align(sentence, format: "srt")
    #expect(srt.status == 200 && srt.type?.contains("application/x-subrip") == true)
    #expect(srt.body.hasPrefix("1\n00:00:0") && srt.body.contains("\nfox\n"), "\(srt.body)")
    let vtt = try await align(sentence, format: "vtt")
    #expect(vtt.status == 200 && vtt.body.hasPrefix("WEBVTT\n\n"))
    let tsv = try await align(sentence, format: "tsv")
    #expect(tsv.status == 200 && tsv.body.hasPrefix("index\tword\tstart_seconds\tend_seconds\n1\tThe\t"))

    // A transcript of different speech is refused instead of being stretched over the audio.
    let wrong = try await align("Invoices are due on the first Monday of every fiscal quarter.")
    print("[align] mismatch: \(wrong.status) \(wrong.body)")
    #expect(wrong.status == 400 && wrong.body.contains("does not match the speech"))
    // One substituted word is listed unmatched with null timing, and its subtitle export is refused.
    let partial = try await align("The quick brown fox jumps over the lazy elephant.")
    print("[align] one substituted word: \(partial.status) \(partial.body)")
    #expect(partial.status == 200 && partial.body.contains(#""unmatched_transcript_words":["elephant."]"#))
    let partialExport = try await align("The quick brown fox jumps over the lazy elephant.", format: "srt")
    #expect(partialExport.status == 400 && partialExport.body.contains("complete word match"))

    // Limits: an unknown language, audio longer than one segment, silence.
    #expect(try await align(sentence, language: "xx").status == 400)
    let long = try await align("hello", audio: wav([Float](repeating: 0, count: 31 * 16_000)))
    #expect(long.status == 400 && long.body.contains("30 seconds"), "\(long.body)")
    var generator = SystemRandomNumberGenerator()
    let noise = (0..<(3 * 16_000)).map { _ in Float.random(in: -0.002...0.002, using: &generator) }
    let silent = try await align(sentence, audio: wav(noise))
    print("[align] noise: \(silent.status) \(silent.body)")
    #expect(silent.status == 400, "a transcript over silence is refused")
  }

  @Test(.enabled(if: whisperPath != nil)) func confidenceChecksSeparateMatchingFromOtherSpeech() async throws {
    let path = try #require(Self.whisperPath)
    let host = EngineWhisperHost()
    let model = try await host.whisperModel(path: path)
    let tokenizer = NativeUncheckedBox(value: try WhisperForcedAlignment.tokenizer(directory: model.directory))
    let fox = try say("The quick brown fox jumps over the lazy dog.")
    let known = try knownSpeech(["Orange", "river", "seven", "window", "quietly", "tomorrow"]).samples
    var generator = SystemRandomNumberGenerator()
    let noise = (0..<(3 * 16_000)).map { _ in Float.random(in: -0.002...0.002, using: &generator) }
    let cases: [(String, [Float], String, String)] = [
      ("exact", fox, "The quick brown fox jumps over the lazy dog.", "complete"),
      ("known words", known, "Orange river seven window quietly tomorrow", "complete"),
      ("lowercase, no punctuation", fox, "the quick brown fox jumps over the lazy dog", "complete"),
      ("one substituted word", fox, "The quick brown fox jumps over the lazy elephant.", "unmatched:elephant."),
      ("one omitted word", fox, "The quick fox jumps over the lazy dog.", "complete"),
      ("other speech", fox, "Invoices are due on the first Monday of every fiscal quarter.", "refused"),
      ("noise", noise, "The quick brown fox jumps over the lazy dog.", "refused"),
    ]
    for (name, samples, transcript, expected) in cases {
      let box = NativeUncheckedBox(value: samples)
      let outcome: String = try await host.run {
        var seen: WhisperForcedAlignment.Verification?
        do {
          let result = try model.align(samples: box.value, duration: Double(box.value.count) / 16_000, transcript: transcript,
            language: "en", tokenizer: tokenizer.value, report: { seen = $0 })
          let unmatched = result.mismatches.unmatchedTranscriptWords
          let summary = unmatched.isEmpty ? "complete" : "unmatched:" + unmatched.joined(separator: ",")
          print("[align] calibration \(name): \(summary) heard=\(seen?.recognized.debugDescription ?? "-") share=\(seen?.recognizedShare ?? -1) p=\(seen?.wordProbabilities.map { String(format: "%.3f", $0) } ?? [])")
          return summary
        } catch let error as LocalAPIInputError {
          print("[align] calibration \(name): refused \(error) heard=\(seen?.recognized.debugDescription ?? "-") share=\(seen?.recognizedShare ?? -1)")
          return "refused"
        }
      }
      #expect(outcome == expected, "\(name)")
    }
  }

  @Test(.enabled(if: whisperPath != nil)) func alignmentStopsWhenCancelled() async throws {
    let path = try #require(Self.whisperPath)
    let host = EngineWhisperHost()
    let model = try await host.whisperModel(path: path)
    let samples = try say("The quick brown fox jumps over the lazy dog.")
    let tokenizer = NativeUncheckedBox(value: try WhisperForcedAlignment.tokenizer(directory: model.directory))
    await #expect(throws: CancellationError.self) {
      _ = try await host.run {
        try model.align(samples: samples, duration: Double(samples.count) / 16_000,
          transcript: "The quick brown fox jumps over the lazy dog.", language: "en",
          tokenizer: tokenizer.value, cancelled: { true })
      }
    }
    let file = FileManager.default.temporaryDirectory.appendingPathComponent("orvlet-align-cancel-\(UUID().uuidString).wav")
    try wav(samples).write(to: file)
    defer { try? FileManager.default.removeItem(at: file) }
    let task = Task { try await host.align(file: file, model: path, transcript: "The quick brown fox.", language: "en") }
    task.cancel()
    await #expect(throws: CancellationError.self) { _ = try await task.value }
    // The host still serves the next request after a cancellation.
    let after = try await host.align(file: file, model: path,
      transcript: "The quick brown fox jumps over the lazy dog.", language: "en")
    #expect(after.isComplete)
  }
}
