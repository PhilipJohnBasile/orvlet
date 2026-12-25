// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Modified by Orvlet: bounded Swift Unigram search, direct IDs and explicit errors.
// See third-party/t5-adapter-NOTICE.md for source and full license notices.
// Swift adaptation of Hugging Face tokenizers' Apache-2.0 Unigram optimized Viterbi path.
// Modified: bounded original T5 vocabulary, direct token IDs, and explicit errors.
// Preserves original Float64 lexical scores; transformer inference remains Float32 on MLX.

import Foundation

struct NativeT5Unigram {
  private struct Node {
    var children: [UInt8: Int] = [:]
    var token: Int?
  }
  private let nodes: [Node]
  private let scores: [Double]
  private let unknownScore: Double

  init(vocabulary: [[Any]]) throws {
    var nodes = [Node()]
    var scores: [Double] = []
    for (id, item) in vocabulary.enumerated() {
      guard item.count == 2, let token = item[0] as? String, !token.isEmpty,
        let number = item[1] as? NSNumber, number.doubleValue.isFinite else {
        throw HF2000T5Failure.invalid("The original T5 Unigram vocabulary is invalid.")
      }
      scores.append(number.doubleValue)
      var index = 0
      for byte in token.utf8 {
        if let next = nodes[index].children[byte] { index = next }
        else {
          let next = nodes.count
          nodes.append(Node())
          nodes[index].children[byte] = next
          index = next
        }
      }
      guard nodes[index].token == nil else { throw HF2000T5Failure.invalid("The original T5 vocabulary repeats a token.") }
      nodes[index].token = id
    }
    self.nodes = nodes
    self.scores = scores
    unknownScore = (scores.min() ?? 0) - 10
  }

  func encode(_ piece: String) throws -> [Int] {
    let bytes = Array(piece.utf8)
    guard bytes.count <= 131_072 else { throw HF2000T5Failure.invalid("The normalized T5 input exceeds its local limit.") }
    if bytes.isEmpty { return [] }
    var score = Array(repeating: 0.0, count: bytes.count + 1)
    var previous = Array(repeating: -1, count: bytes.count + 1)
    var token = Array(repeating: 0, count: bytes.count + 1)
    var start = 0
    for scalar in piece.unicodeScalars {
      let scalarBytes = scalar.utf8.count
      var node = 0
      var cursor = start
      var single = false
      while cursor < bytes.count, let next = nodes[node].children[bytes[cursor]] {
        node = next
        cursor += 1
        if let id = nodes[node].token {
          let candidate = score[start] + scores[id]
          if previous[cursor] == -1 || candidate > score[cursor] {
            score[cursor] = candidate
            previous[cursor] = start
            token[cursor] = id
          }
          if cursor - start == scalarBytes { single = true }
        }
      }
      if !single {
        let end = start + scalarBytes
        let candidate = score[start] + unknownScore
        if previous[end] == -1 || candidate > score[end] {
          score[end] = candidate
          previous[end] = start
          token[end] = 2
        }
      }
      start += scalarBytes
    }
    var reverse: [Int] = []
    var cursor = bytes.count
    while cursor > 0 {
      guard previous[cursor] >= 0, previous[cursor] < cursor else {
        throw HF2000T5Failure.invalid("The original T5 tokenizer could not segment the normalized input.")
      }
      if token[cursor] != 2 || reverse.last != 2 { reverse.append(token[cursor]) }
      cursor = previous[cursor]
    }
    return reverse.reversed()
  }
}
