// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Forced alignment of a supplied transcript to local audio with a user-chosen Whisper checkpoint
// (specs/local-transcript-alignment.md, "Whisper forced alignment"). The method follows OpenAI
// Whisper's `timing.py` (MIT): one teacher-forced decoder pass, cross-attention of the upper decoder
// half, per-token normalization, a width-7 median filter and dynamic time warping over 20 ms frames.

import Foundation
import Hub
import MLX
import Tokenizers

enum WhisperForcedAlignment {
  /// One Whisper segment; longer recordings are refused rather than split at a guessed boundary.
  static let maximumSeconds = 30.0
  /// One encoder frame.
  static let secondsPerFrame = 0.02
  static let medianWidth = 7
  /// Below this share of supplied words found in Whisper's own transcription the request is refused.
  static let minimumRecognizedShare = 0.5
  /// A supplied word that Whisper did not recognize and whose forced mean token probability is below
  /// this is reported unmatched, with null timing.
  static let minimumWordProbability = 0.05
  /// A frame counts as signal at this share of the loudest frame's level, and never below the floor.
  static let signalShare: Float = 0.02
  static let signalFloor: Float = 0.0005

  /// What the confidence checks saw, for diagnostics and calibration.
  struct Verification: Sendable {
    let recognized: String
    let recognizedShare: Double
    let wordProbabilities: [Double]
  }

  /// The supplied words as Whisper text tokens: `tokens[ranges[i]]` spells `" " + words[i]`.
  struct Tokens: Equatable {
    let tokens: [Int]
    let ranges: [Range<Int>]
  }

  static func tokenizer(directory: URL) throws -> any Tokenizer {
    let data = try Data(contentsOf: directory.appendingPathComponent("tokenizer.json"))
    guard let object = try JSONSerialization.jsonObject(with: data) as? [NSString: Any] else {
      throw speechModelRefusal("The Whisper checkpoint's tokenizer.json is not a JSON object.")
    }
    return try PreTrainedTokenizer(tokenizerConfig: Config(["tokenizer_class": "WhisperTokenizer"] as [NSString: Any]),
      tokenizerData: Config(object))
  }

  /// Each word is encoded on its own with Whisper's leading space, so word boundaries are exact, and
  /// must decode back to itself byte for byte.
  static func tokens(words: [String], encode: (String) -> [Int], vocabulary: WhisperVocabulary) throws -> Tokens {
    var tokens: [Int] = [], ranges: [Range<Int>] = []
    for word in words {
      let ids = encode(" " + word)
      guard !ids.isEmpty, ids.allSatisfy(vocabulary.isText), vocabulary.decode(ids) == " " + word else {
        throw LocalAPIInputError.invalid("This Whisper checkpoint cannot spell the supplied word \"\(word)\" exactly.")
      }
      ranges.append(tokens.count..<(tokens.count + ids.count))
      tokens += ids
    }
    return Tokens(tokens: tokens, ranges: ranges)
  }

  /// Median of each `width` window along a row, with reflect padding (SciPy/NumPy `reflect` mode).
  static func medianFilter(_ row: [Float], width: Int) -> [Float] {
    let pad = width / 2
    guard row.count > pad else { return row }
    var padded = [Float](); padded.reserveCapacity(row.count + 2 * pad)
    for index in stride(from: pad, to: 0, by: -1) { padded.append(row[index]) }
    padded += row
    for index in 0..<pad { padded.append(row[row.count - 2 - index]) }
    var window = [Float](repeating: 0, count: width)
    return (0..<row.count).map { start in
      for offset in 0..<width { window[offset] = padded[start + offset] }
      window.sort()
      return window[pad]
    }
  }

  /// Minimum-cost monotonic path through a `rows × columns` cost matrix (OpenAI Whisper's `dtw_cpu`).
  static func dtw(_ cost: [Float], rows: Int, columns: Int, cancelled: () -> Bool = { false }) throws -> (rows: [Int], columns: [Int]) {
    let width = columns + 1
    var total = [Float](repeating: .infinity, count: (rows + 1) * width)
    var trace = [Int8](repeating: -1, count: (rows + 1) * width)
    total[0] = 0
    for column in 1...columns {
      if column % 64 == 0, cancelled() { throw CancellationError() }
      for row in 1...rows {
        let diagonal = total[(row - 1) * width + column - 1], up = total[(row - 1) * width + column]
        let left = total[row * width + column - 1]
        let (best, step): (Float, Int8) = diagonal < up && diagonal < left ? (diagonal, 0) : up < diagonal && up < left ? (up, 1) : (left, 2)
        total[row * width + column] = cost[(row - 1) * columns + column - 1] + best
        trace[row * width + column] = step
      }
    }
    for column in 0...columns { trace[column] = 2 }
    for row in 0...rows { trace[row * width] = 1 }
    var row = rows, column = columns
    var pathRows: [Int] = [], pathColumns: [Int] = []
    while row > 0 || column > 0 {
      pathRows.append(row - 1); pathColumns.append(column - 1)
      switch trace[row * width + column] {
      case 0: row -= 1; column -= 1
      case 1: row -= 1
      default: column -= 1
      }
    }
    return (pathRows.reversed(), pathColumns.reversed())
  }

  /// Word intervals from `[heads, tokenRows, frames]` cross-attention probabilities. Row `r` is the
  /// decoder position that predicts text token `r` (row 0 is `<|notimestamps|>`, the last row predicts
  /// the end), so where the path enters row `r` is where token `r` starts.
  static func wordIntervals(probabilities: [Float], heads: Int, tokenRows: Int, frames: Int, ranges: [Range<Int>],
    cancelled: () -> Bool = { false }) throws -> [(start: Double, end: Double)] {
    var matrix = [Float](repeating: 0, count: tokenRows * frames)
    for head in 0..<heads {
      if cancelled() { throw CancellationError() }
      let base = head * tokenRows * frames
      var normalized = [Float](repeating: 0, count: tokenRows * frames)
      for frame in 0..<frames {
        var mean: Float = 0
        for row in 0..<tokenRows { mean += probabilities[base + row * frames + frame] }
        mean /= Float(tokenRows)
        var variance: Float = 0
        for row in 0..<tokenRows { let d = probabilities[base + row * frames + frame] - mean; variance += d * d }
        let deviation = max((variance / Float(tokenRows)).squareRoot(), 1e-10)
        for row in 0..<tokenRows {
          normalized[row * frames + frame] = (probabilities[base + row * frames + frame] - mean) / deviation
        }
      }
      for row in 0..<tokenRows {
        let filtered = medianFilter(Array(normalized[(row * frames)..<((row + 1) * frames)]), width: medianWidth)
        for frame in 0..<frames { matrix[row * frames + frame] += filtered[frame] / Float(heads) }
      }
    }
    let path = try dtw(matrix.map { -$0 }, rows: tokenRows, columns: frames, cancelled: cancelled)
    var jumpTimes: [Double] = []
    var previous = -1
    for (row, frame) in zip(path.rows, path.columns) where row != previous {
      jumpTimes.append(Double(frame) * secondsPerFrame)
      previous = row
    }
    guard jumpTimes.count == tokenRows, let last = ranges.last, last.upperBound < tokenRows else {
      throw LocalAPIInputError.invalid("Whisper alignment produced an incomplete token path.")
    }
    return ranges.map { (jumpTimes[$0.lowerBound], jumpTimes[$0.upperBound]) }
  }

  /// Root-mean-square level of each 20 ms frame.
  static func frameLevels(_ samples: [Float], frames: Int) -> [Float] {
    let width = 2 * WhisperFeatures.hop
    return (0..<frames).map { frame in
      let start = frame * width, end = min(samples.count, start + width)
      guard end > start else { return 0 }
      var sum: Float = 0
      for index in start..<end { sum += samples[index] * samples[index] }
      return (sum / Float(end - start)).squareRoot()
    }
  }

  /// Pauses at least this long (in frames, 160 ms) separate signal runs inside one word interval.
  static let pauseFrames = 8

  /// The attention path gives a pause, and sometimes the last frames of the previous word, to a
  /// neighbouring word. Splits `[start, end)` (in frames) into runs of frames whose level reaches
  /// `threshold`, joined across gaps shorter than `pauseFrames`, and keeps the run with the most
  /// energy. An interval with no such frame is kept as it is.
  static func trimmedToSignal(start: Int, end: Int, levels: [Float], threshold: Float) -> (start: Int, end: Int) {
    let lower = max(0, start), upper = min(levels.count, end)
    var best: (start: Int, end: Int, energy: Float)?
    var run: (start: Int, end: Int, energy: Float)?
    var frame = lower
    while frame < upper {
      if levels[frame] >= threshold {
        if let current = run, frame - current.end < pauseFrames {
          run = (current.start, frame + 1, current.energy + levels[frame])
        } else {
          if let current = run, current.energy > best?.energy ?? -1 { best = current }
          run = (frame, frame + 1, levels[frame])
        }
      }
      frame += 1
    }
    if let current = run, current.energy > best?.energy ?? -1 { best = current }
    return best.map { ($0.start, $0.end) } ?? (start, end)
  }
}

extension WhisperModel {
  /// Aligns `transcript` to at most 30 s of 16 kHz mono `samples`. A supplied word that Whisper's own
  /// transcription did not contain and that the forced pass finds unlikely keeps null timing; a
  /// transcript of which less than half is heard is refused.
  func align(samples: [Float], duration: Double, transcript: String, language requested: String?,
    tokenizer: any Tokenizer, cancelled: () -> Bool = { false },
    report: ((WhisperForcedAlignment.Verification) -> Void)? = nil) throws -> SpeechTranscriptAlignmentResult {
    guard duration.isFinite, duration > 0, duration <= WhisperForcedAlignment.maximumSeconds else {
      throw LocalAPIInputError.invalid("Whisper alignment handles 30 seconds of audio or less. Split the recording, or align it with the Apple speech recognizer.")
    }
    let words = SpeechTranscriptAlignment.words(in: transcript, language: requested ?? "en")
    guard !words.isEmpty else { throw LocalAPIInputError.invalid("The supplied transcript has no words to align.") }
    let text = try WhisperForcedAlignment.tokens(words: words,
      encode: { tokenizer.encode(text: $0, addSpecialTokens: false) }, vocabulary: vocabulary)

    let mel = WhisperFeatures.segment(samples, start: 0, mels: geometry.mels)
    let encoded = encode(mel)
    var language = "en"
    var prefix = [vocabulary.startOfTranscript]
    if !vocabulary.languages.isEmpty {
      if let requested {
        guard vocabulary.languages[requested] != nil else {
          throw LocalAPIInputError.invalid("This Whisper checkpoint does not know the language code \(requested).")
        }
        language = requested
      } else {
        language = detectLanguage(encoded: encoded) ?? "en"
      }
      prefix += [vocabulary.languages[language]!, vocabulary.transcribe]
    } else if let requested, requested != "en" {
      throw LocalAPIInputError.invalid("This Whisper checkpoint aligns English only.")
    }
    let sequence = prefix + [vocabulary.noTimestamps] + text.tokens + [vocabulary.endOfText]
    guard sequence.count <= geometry.textContext else {
      throw LocalAPIInputError.invalid("The supplied transcript is too long for one Whisper segment.")
    }
    if cancelled() { throw CancellationError() }

    let frames = max(1, min(geometry.audioContext, samples.count / (2 * WhisperFeatures.hop)))
    let pass = forcedPass(sequence, encoded: encoded)
    // Rows from <|notimestamps|> through the last text token; columns limited to the real audio.
    let rows = prefix.count..<(sequence.count - 1)
    let probabilities = softmax(pass.crossScores[0..., rows.lowerBound..<rows.upperBound, 0..<frames], axis: -1)
    let textLogits = pass.logits[rows.lowerBound..<rows.upperBound, 0..<vocabulary.endOfText]
    let logProbabilities = textLogits - textLogits.logSumExp(axis: -1, keepDims: true)
    eval(probabilities, logProbabilities)
    if cancelled() { throw CancellationError() }

    let vocabularyWidth = vocabulary.endOfText
    let flatLog = logProbabilities.asArray(Float.self)
    let tokenLog = text.tokens.enumerated().map { index, token in Double(flatLog[index * vocabularyWidth + token]) }
    let wordProbabilities = text.ranges.map { range in range.map { exp(tokenLog[$0]) }.reduce(0, +) / Double(range.count) }
    // Verification is independent of the forced pass: Whisper's own greedy transcription of the same
    // audio must contain the supplied words (normalized, in order).
    let heard = try transcribe(mel: mel, language: language, cancelled: cancelled)
    let recognized = heard.isSilence ? [] : SpeechTranscriptAlignment.words(in: heard.text, language: language)
    let matches = try SpeechTranscriptAlignment.matches(words, recognized, language: language)
    let share = Double(matches.compactMap { $0 }.count) / Double(words.count)
    report?(WhisperForcedAlignment.Verification(recognized: heard.text, recognizedShare: share,
      wordProbabilities: wordProbabilities))
    guard share >= WhisperForcedAlignment.minimumRecognizedShare else {
      throw LocalAPIInputError.invalid(String(format:
        "The supplied transcript does not match the speech in this audio (%d of %d words heard).",
        matches.compactMap { $0 }.count, words.count))
    }
    let intervals = try WhisperForcedAlignment.wordIntervals(probabilities: probabilities.asArray(Float.self),
      heads: probabilities.dim(0), tokenRows: rows.count, frames: frames, ranges: text.ranges, cancelled: cancelled)

    let levels = WhisperForcedAlignment.frameLevels(samples, frames: frames)
    let threshold = max((levels.max() ?? 0) * WhisperForcedAlignment.signalShare, WhisperForcedAlignment.signalFloor)
    var aligned: [SpeechTranscriptAlignmentWord] = []
    for (index, word) in words.enumerated() {
      guard matches[index] != nil || wordProbabilities[index] >= WhisperForcedAlignment.minimumWordProbability else {
        aligned.append(SpeechTranscriptAlignmentWord(text: word, start: nil, end: nil)); continue
      }
      let frame = WhisperForcedAlignment.secondsPerFrame
      let span = WhisperForcedAlignment.trimmedToSignal(start: Int((intervals[index].start / frame).rounded()),
        end: Int((intervals[index].end / frame).rounded()), levels: levels, threshold: threshold)
      let start = max(0, min(Double(span.start) * frame, duration - frame))
      // A word that shares one frame with its neighbour gets that frame's 20 ms, inside the audio.
      let end = min(max(Double(span.end) * frame, start + frame), duration)
      aligned.append(SpeechTranscriptAlignmentWord(text: word, start: start, end: end))
    }
    var previousEnd = 0.0
    for index in aligned.indices {
      guard let start = aligned[index].start, let end = aligned[index].end else { continue }
      let monotonicEnd = max(end, previousEnd)
      aligned[index] = SpeechTranscriptAlignmentWord(text: aligned[index].text, start: start, end: monotonicEnd)
      previousEnd = monotonicEnd
    }
    let unmatched = aligned.filter { $0.start == nil }.map(\.text)
    return SpeechTranscriptAlignmentResult(transcript: transcript, duration: duration, language: language, words: aligned,
      mismatches: SpeechTranscriptAlignmentMismatch(unmatchedTranscriptWords: unmatched, extraRecognizedWords: []))
  }
}
