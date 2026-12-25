// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift port of the row 3382/3393 speculative-verification
// contracts in
// `packages/shared/src/wave-a3/spec-arbitrator-copyro-and-qwg.ts`:
// batch verification with greedy and sampled acceptance, CoPyro
// suffix drafting, and the priority arbitrator. Randomness comes
// from the row 3372 Philox stream. No networking or I/O.

import Foundation

struct Proposal3382: Equatable, Sendable {
  let token: Int
  let distribution: [Double]?
}

struct VerifyBatchResult3382: Equatable, Sendable {
  let tokens: [Int]
  let examined: Int
  let accepted: Int
  let bonus: Bool
}

private func check3382(_ condition: Bool, _ message: String) throws {
  guard condition else {
    throw CoreFailure(code: "invalid_speculative_input", message: message)
  }
}

private func validateRow3382(_ row: [Double], width: Int) throws {
  try check3382(row.count == width && width > 0, "Inconsistent vocabulary")
  var total = 0.0
  for value in row {
    try check3382(value.isFinite && value >= 0, "Invalid probability")
    total += value
  }
  try check3382(abs(total - 1) < 1e-10, "Unnormalized probabilities")
}

private func draw3382(_ weights: [Double], random: () throws -> Double) throws -> Int {
  var sum = 0.0
  for weight in weights { sum += weight }
  try check3382(sum > 0, "Empty residual")
  let threshold = try random() * sum
  var cumulative = 0.0
  var last = -1
  for (index, weight) in weights.enumerated() {
    cumulative += weight
    if weight > 0 { last = index }
    if threshold < cumulative { return index }
  }
  return last
}

private func best3382(_ row: [Double]) -> Int {
  var index = 0
  for i in 1..<row.count where row[i] > row[index] { index = i }
  return index
}

func verifyBatch3382(
  draft: [Proposal3382],
  target: [[Double]],
  greedy: Bool,
  random: () throws -> Double
) throws -> VerifyBatchResult3382 {
  try check3382(target.count == draft.count + 1, "Expected one bonus row")
  let width = target[0].count
  for row in target { try validateRow3382(row, width: width) }
  for proposal in draft {
    try check3382(proposal.token >= 0 && proposal.token < width, "Invalid proposed token")
    if let distribution = proposal.distribution {
      try validateRow3382(distribution, width: width)
      try check3382(distribution[proposal.token] > 0, "Impossible proposal")
    }
  }
  var tokens: [Int] = []
  for (index, proposal) in draft.enumerated() {
    let p = target[index]
    let q = proposal.distribution?[proposal.token] ?? 1
    if greedy ? proposal.token == best3382(p) : try random() < min(1, p[proposal.token] / q) {
      tokens.append(proposal.token)
      continue
    }
    let residual = greedy
      ? best3382(p)
      : try draw3382(p.enumerated().map { (j, value) in
          max(0.0, value - (proposal.distribution?[j] ?? (j == proposal.token ? 1.0 : 0.0)))
        }, random: random)
    tokens.append(residual)
    return VerifyBatchResult3382(tokens: tokens, examined: index + 1, accepted: index, bonus: false)
  }
  let bonus = target[draft.count]
  tokens.append(greedy ? best3382(bonus) : try draw3382(bonus, random: random))
  return VerifyBatchResult3382(tokens: tokens, examined: draft.count, accepted: draft.count, bonus: true)
}

func copySuffix3382(history: [Int], ngram: Int = 4, limit: Int = 24) throws -> [Proposal3382] {
  try check3382(ngram > 0 && limit >= 15 && limit <= 24, "Invalid suffix settings")
  let suffix = history.count - ngram
  guard suffix >= ngram + 15 else { return [] }
  let base: UInt32 = 257
  var highest: UInt32 = 1
  var needle: UInt32 = 0
  var window: UInt32 = 0
  let first = suffix - 15 - ngram
  for i in stride(from: ngram - 1, through: 0, by: -1) {
    needle = needle &* base &+ UInt32(history[suffix + i])
    window = window &* base &+ UInt32(history[first + i])
    if i > 0 { highest = highest &* base }
  }
  for pos in stride(from: first, through: 0, by: -1) {
    if needle == window {
      var matched = 0
      while matched < ngram && history[pos + matched] == history[suffix + matched] { matched += 1 }
      if matched == ngram {
        return history[pos + ngram..<min(pos + ngram + limit, suffix)].map { Proposal3382(token: $0, distribution: nil) }
      }
    }
    if pos > 0 {
      let outgoing = UInt32(history[pos + ngram - 1]) &* highest
      window = (window &- outgoing) &* base &+ UInt32(history[pos - 1])
    }
  }
  return []
}

enum SpecSource3382: String, CaseIterable, Sendable {
  case grammar, CoPyro, DFlash2, DSpark, MTP
}

struct SpecCounts3382: Equatable, Sendable {
  var rounds: Int
  var proposed: Int
  var examined: Int
  var accepted: Int
  var resume: Int
}

struct SpecStepResult3382: Equatable, Sendable {
  let tokens: [Int]
  let examined: Int
  let accepted: Int
  let bonus: Bool
  let source: String
  let cursor: Int
}

final class SpecArbitrator3382 {
  private var counts: [SpecSource3382: SpecCounts3382] = [:]
  private var round = 0
  private var cursor: Int
  private var rng: PhiloxRandomStream

  init(seed: [UInt32], cursor: Int = 0) {
    precondition(cursor >= 0, "Invalid cursor")
    self.cursor = cursor
    self.rng = PhiloxRandomStream(seed: seed)
  }

  func step(
    cursor expectedCursor: Int,
    candidates: [SpecSource3382: [Proposal3382]],
    targetRows: ([Proposal3382]) -> [[Double]],
    greedy: Bool = false
  ) throws -> SpecStepResult3382 {
    try check3382(expectedCursor == cursor, "Stale verification cursor")
    let source = SpecSource3382.allCases.first { source in
      guard let proposals = candidates[source], !proposals.isEmpty else { return false }
      return round >= (counts[source]?.resume ?? 0)
    }
    let draft = source.flatMap { candidates[$0] } ?? []
    if source == .CoPyro {
      try check3382(draft.count >= 15 && draft.count <= 24, "Invalid copy span")
    }
    if source == .grammar || source == .CoPyro {
      try check3382(draft.allSatisfy { $0.distribution == nil }, "Expected verbatim proposal")
    }
    if let source, source != .grammar, source != .CoPyro, !greedy {
      try check3382(draft.allSatisfy { $0.distribution != nil }, "Missing sampled neural distribution")
    }
    let result = try verifyBatch3382(draft: draft, target: targetRows(draft), greedy: greedy) {
      try self.rng.next()
    }
    if let source {
      let old = counts[source] ?? SpecCounts3382(rounds: 0, proposed: 0, examined: 0, accepted: 0, resume: 0)
      counts[source] = SpecCounts3382(
        rounds: old.rounds + 1,
        proposed: old.proposed + draft.count,
        examined: old.examined + result.examined,
        accepted: old.accepted + result.accepted,
        resume: round + (result.accepted * 2 < result.examined ? 3 : 1))
    }
    round += 1
    cursor += result.tokens.count
    return SpecStepResult3382(
      tokens: result.tokens, examined: result.examined, accepted: result.accepted,
      bonus: result.bonus, source: source?.rawValue ?? "target", cursor: cursor)
  }

  func telemetry() -> [String: SpecCounts3382] {
    Dictionary(uniqueKeysWithValues: counts.map { ($0.key.rawValue, $0.value) })
  }
}
