// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.

import Darwin
import Foundation

/// Incremental streaming stop-sequence holdback state.
///
/// Retains at most `maxStopUTF8Bytes - 1` trailing UTF-8 bytes between token chunks so streaming
/// generation runs in O(1) amortized time per token instead of rescanning the entire transcript.
struct StreamingStopHoldback: Sendable {
  let stops: LocalStopSequences
  private(set) var held: String = ""
  private(set) var matchedSequence: String?

  init(_ stops: LocalStopSequences) {
    self.stops = stops
  }

  var isStopped: Bool { matchedSequence != nil }

  /// Appends a newly decoded chunk, returning the prefix that is safe to emit now and the matched
  /// stop sequence if generation has reached one.
  mutating func append(_ chunk: String) -> (emitted: String, stopSequence: String?) {
    if let matchedSequence {
      return ("", matchedSequence)
    }
    guard !chunk.isEmpty else {
      return ("", nil)
    }
    if stops.isEmpty {
      return (chunk, nil)
    }
    var window = held.isEmpty ? chunk : (held + chunk)
    return window.withUTF8 { bytes in
      if let match = stops.findEarliestMatch(in: bytes) {
        let emitted =
          match.offset > 0
          ? String(
            decoding: UnsafeBufferPointer(start: bytes.baseAddress, count: match.offset),
            as: UTF8.self)
          : ""
        let sequence = stops.sequences[match.sequenceIndex]
        held = ""
        matchedSequence = sequence
        return (emitted, sequence)
      }
      let holdBytes = stops.holdbackByteCount(in: bytes)
      let emitBytes = bytes.count - holdBytes
      let emitted =
        emitBytes > 0
        ? String(
          decoding: UnsafeBufferPointer(start: bytes.baseAddress, count: emitBytes),
          as: UTF8.self)
        : ""
      held =
        holdBytes > 0
        ? String(
          decoding: UnsafeBufferPointer(
            start: bytes.baseAddress?.advanced(by: emitBytes), count: holdBytes),
          as: UTF8.self)
        : ""
      return (emitted, nil)
    }
  }

  /// Releases any held trailing prefix when generation finishes without matching a stop sequence.
  mutating func flush() -> String {
    guard matchedSequence == nil, !held.isEmpty else {
      held = ""
      return ""
    }
    defer { held = "" }
    return held
  }
}

/// The stop sequences a client asked for: OpenAI's `stop`, Anthropic's
/// `stop_sequences`.
///
/// Generation ends at the first occurrence of any of them. As both APIs define
/// it, the answer is the text before that occurrence, and the sequence is
/// reported rather than included. While an answer streams, text that could
/// still turn out to begin a stop sequence is held back, so a client never
/// receives part of one. A ReAct client, for example, stops the model at
/// "Observation:" so that the model cannot invent the tool's result.
struct LocalStopSequences: Sendable, Equatable {
  let sequences: [String]
  private let utf8Sequences: [[UInt8]]
  let maxStopUTF8Bytes: Int

  init(_ sequences: [String]) {
    let filtered = sequences.filter { !$0.isEmpty }
    self.sequences = filtered
    let encoded = filtered.map { Array($0.utf8) }
    self.utf8Sequences = encoded
    self.maxStopUTF8Bytes = encoded.map(\.count).max() ?? 0
  }

  static func == (lhs: LocalStopSequences, rhs: LocalStopSequences) -> Bool {
    lhs.sequences == rhs.sequences
  }

  var isEmpty: Bool { sequences.isEmpty }

  func makeHoldback() -> StreamingStopHoldback {
    StreamingStopHoldback(self)
  }

  /// The earliest stop sequence in `text`, with the text before it. When two
  /// begin at the same place, the one listed first wins.
  func firstMatch(in text: String) -> (prefix: String, sequence: String)? {
    guard !isEmpty, !text.isEmpty else { return nil }
    var copy = text
    return copy.withUTF8 { bytes in
      guard let match = findEarliestMatch(in: bytes) else { return nil }
      let prefix =
        match.offset > 0
        ? String(
          decoding: UnsafeBufferPointer(start: bytes.baseAddress, count: match.offset),
          as: UTF8.self)
        : ""
      return (prefix, sequences[match.sequenceIndex])
    }
  }

  /// What may be shown of `text` while generation continues: the text before
  /// a stop sequence once one has appeared, and otherwise the text without its
  /// longest ending that begins a stop sequence.
  func publishable(_ text: String) -> String {
    guard !isEmpty, !text.isEmpty else { return text }
    var copy = text
    let slice: (emitBytes: Int, totalBytes: Int) = copy.withUTF8 { bytes in
      if let match = findEarliestMatch(in: bytes) {
        return (match.offset, bytes.count)
      }
      let held = holdbackByteCount(in: bytes)
      return (bytes.count - held, bytes.count)
    }
    if slice.emitBytes == slice.totalBytes { return text }
    if slice.emitBytes == 0 { return "" }
    return copy.withUTF8 { bytes in
      String(
        decoding: UnsafeBufferPointer(start: bytes.baseAddress, count: slice.emitBytes),
        as: UTF8.self)
    }
  }

  fileprivate func findEarliestMatch(in bytes: UnsafeBufferPointer<UInt8>) -> (
    offset: Int, sequenceIndex: Int
  )? {
    guard let base = bytes.baseAddress, bytes.count > 0 else { return nil }
    var bestOffset = Int.max
    var bestIndex = -1
    for (seqIndex, seqBytes) in utf8Sequences.enumerated() {
      let seqLen = seqBytes.count
      guard seqLen > 0, bytes.count >= seqLen else { continue }
      let maxStart = min(bytes.count - seqLen, bestOffset - 1)
      if maxStart < 0 { continue }
      let firstByte = Int32(seqBytes[0])
      seqBytes.withUnsafeBufferPointer { needleBuf in
        guard let needleBase = needleBuf.baseAddress else { return }
        var searchStart = 0
        while searchStart <= maxStart {
          let remaining = maxStart - searchStart + 1
          guard let foundPtr = Darwin.memchr(base.advanced(by: searchStart), firstByte, remaining)
          else {
            break
          }
          let candidate = base.distance(to: foundPtr.assumingMemoryBound(to: UInt8.self))
          if seqLen == 1
            || Darwin.memcmp(base.advanced(by: candidate + 1), needleBase.advanced(by: 1), seqLen - 1)
              == 0
          {
            bestOffset = candidate
            bestIndex = seqIndex
            break
          }
          searchStart = candidate + 1
        }
      }
      if bestOffset == 0 { break }
    }
    return bestIndex >= 0 ? (bestOffset, bestIndex) : nil
  }

  fileprivate func holdbackByteCount(in bytes: UnsafeBufferPointer<UInt8>) -> Int {
    guard let base = bytes.baseAddress, bytes.count > 0, maxStopUTF8Bytes > 1 else { return 0 }
    var held = 0
    for seqBytes in utf8Sequences {
      var length = min(seqBytes.count - 1, bytes.count)
      if length <= held { continue }
      seqBytes.withUnsafeBufferPointer { needleBuf in
        guard let needleBase = needleBuf.baseAddress else { return }
        while length > held {
          if Darwin.memcmp(base.advanced(by: bytes.count - length), needleBase, length) == 0 {
            held = length
            break
          }
          length -= 1
        }
      }
    }
    return held
  }
}
