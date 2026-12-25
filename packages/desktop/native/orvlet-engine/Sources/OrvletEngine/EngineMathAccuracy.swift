// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// The frozen MATH-subset accuracy check for speed features (row 2269,
/// specs/orvlet-engine-math-accuracy-row-2269.md).
///
/// The check grades a frozen problem set the engine answers with a load-time speed feature off and
/// on, measures how much the graded accuracy moves between runs of the same configuration, and
/// reports whether the feature's effect stays inside that measured spread. Nothing here loads a
/// model: the fixture, the grader and the verdict rule are pure, so they are tested without weights
/// and the real run only supplies responses.
enum EngineMathAccuracy {
  struct MissingDataset: Codable, Sendable {
    let dataset: String
    let reason: String
  }

  struct Problem: Codable, Sendable {
    let id: String
    let category: String
    let problem: String
    let answer: String
  }

  struct Fixture: Codable, Sendable {
    let name: String
    let row: Int
    let frozen: String
    let seed: Int
    let standInFor: MissingDataset
    let instruction: String
    let problems: [Problem]
  }

  static func fixture(path: String) throws -> Fixture {
    let data = try Data(contentsOf: URL(fileURLWithPath: path))
    let fixture = try JSONDecoder().decode(Fixture.self, from: data)
    guard fixture.problems.count == 100 else {
      throw CoreFailure(code: "invalid_input", message: "The frozen accuracy fixture has \(fixture.problems.count) problems; row 2269 grades 100.")
    }
    guard Set(fixture.problems.map(\.id)).count == fixture.problems.count else {
      throw CoreFailure(code: "invalid_input", message: "The frozen accuracy fixture repeats a problem id.")
    }
    return fixture
  }

  // MARK: - Grading

  /// The answer a response claims: the last `\\boxed{…}`, else the last `Answer: …` capture.
  /// A response that claims nothing is ungraded, and ungraded is wrong.
  static func claimedAnswer(_ text: String) -> String? {
    var boxed: String?
    var search = text.startIndex
    while let open = text[search...].range(of: "\\boxed{") {
      var depth = 0
      var index = open.upperBound
      while index < text.endIndex {
        let character = text[index]
        if character == "{" { depth += 1 }
        else if character == "}" {
          if depth == 0 { break }
          depth -= 1
        }
        index = text.index(after: index)
      }
      guard index < text.endIndex else { break }
      boxed = String(text[open.upperBound..<index])
      search = text.index(after: index)
    }
    if let boxed {
      let trimmed = boxed.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty { return trimmed }
    }
    let pattern = /(?i)answer\s*[:\-]\s*([^\n\r]+)/
    var claimed: String?
    for match in text.matches(of: pattern) {
      claimed = String(match.output.1)
    }
    return claimed?.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private static let fractionPattern = try! NSRegularExpression(pattern: #"\\frac\{([^{}]*)\}\{([^{}]*)\}"#)

  /// One canonical spelling of an answer: casing, currency and thousands separators, `\\text{…}`
  /// wrappers, single-level `\\frac{a}{b}`, spaces and a trailing percent sign are not a different
  /// answer. What is left must still say the same thing.
  static func normalise(_ answer: String) -> String {
    var value = answer.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    // The graded subset never nests a fraction, so one pass rewrites every fraction it has.
    value = fractionPattern.stringByReplacingMatches(in: value, range: NSRange(value.startIndex..., in: value),
      withTemplate: "$1/$2")
    for wrapper in ["\\text{", "\\texttt{", "\\mathrm{", "\\textrm{", "\\mathbf{", "\\displaystyle "] {
      value = value.replacingOccurrences(of: wrapper, with: "")
    }
    for symbol in ["$", ",", " ", "\u{00a0}", "%", "{", "}", "\\"] {
      value = value.replacingOccurrences(of: symbol, with: "")
    }
    while value.hasSuffix(".") { value.removeLast() }
    return value
  }

  /// Both spellings as a number when they are one, so `1/2`, `0.5` and `50%`-free forms agree only
  /// where they genuinely are the same value; nil keeps the comparison textual.
  private static func number(_ value: String) -> Double? {
    if let direct = Double(value) { return direct }
    let parts = value.split(separator: "/", omittingEmptySubsequences: false)
    guard parts.count == 2, let numerator = Double(parts[0]), let denominator = Double(parts[1]), denominator != 0 else { return nil }
    return numerator / denominator
  }

  /// Grades one response against one gold answer. A response that claims nothing scores zero.
  static func graded(response: String, gold: String) -> Bool {
    guard let claimed = claimedAnswer(response) else { return false }
    let left = normalise(claimed), right = normalise(gold)
    if left == right { return true }
    if let leftNumber = number(left), let rightNumber = number(right), leftNumber.isFinite, rightNumber.isFinite {
      return abs(leftNumber - rightNumber) <= 1e-6
    }
    return false
  }

  static func accuracy(responses: [(id: String, text: String, gold: String)], fixture: Fixture) -> Double {
    guard !responses.isEmpty else { return 0 }
    let correct = responses.filter { graded(response: $0.text, gold: $0.gold) }.count
    return Double(correct) / Double(responses.count)
  }

  // MARK: - Verdict

  struct Verdict: Sendable {
    /// The graded accuracy of every baseline run (the feature off).
    let baseline: [Double]
    /// The graded accuracy with the feature on.
    let feature: Double
    /// max − min over the baseline runs: how much this check's own accuracy moves run to run.
    let spread: Double
    let meanBaseline: Double
    let delta: Double
    /// The row's rule: fail only when the feature's effect exceeds the measured run-to-run spread.
    let withinSpread: Bool

    var summary: String {
      "baseline \(self.baseline.map { String(format: "%.0f%%", $0 * 100) }.joined(separator: ", ")) " +
      "(spread \(String(format: "%.1f", self.spread * 100)) points), feature on \(String(format: "%.0f%%", self.feature * 100)), " +
      "delta \(String(format: "%.1f", self.delta * 100)) points \(self.withinSpread ? "within" : "BEYOND") the spread"
    }
  }

  static func verdict(baseline: [Double], feature: Double) throws -> Verdict {
    guard baseline.count >= 2 else {
      throw CoreFailure(code: "invalid_input",
        message: "The accuracy check needs at least two baseline runs to measure a run-to-run spread.")
    }
    let mean = baseline.reduce(0, +) / Double(baseline.count)
    let spread = (baseline.max() ?? mean) - (baseline.min() ?? mean)
    let delta = abs(feature - mean)
    // Accuracies are shares of a fixed problem count, so an equal run differs only by the sum's
    // floating-point error; the epsilon absorbs that error and nothing else (1e-9 of 100 problems
    // is a ten-thousandth of one problem).
    let floatNoise = 1e-9
    return Verdict(baseline: baseline, feature: feature, spread: spread, meanBaseline: mean, delta: delta,
      withinSpread: delta <= spread + floatNoise)
  }
}
