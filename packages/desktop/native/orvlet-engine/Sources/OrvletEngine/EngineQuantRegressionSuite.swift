// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation

/// Row 1965: the regression suites that qualify a quantized artifact against its BF16 or 8-bit
/// baseline before promotion (specs/orvlet-engine-quant-regression-suite-row-1965.md). Three
/// deterministic suites — reasoning (GPQA-style multiple choice), strict instruction following
/// (IFBench-style constraints) and a small agentic terminal suite (well-formed tool calls) —
/// scored by pure graders, reported per suite and overall with Wilson 95% intervals.
enum EngineQuantRegressionSuite {
  /// One reasoning item: a question, four choices and the index of the right one.
  struct ReasoningItem: Codable, Sendable, Equatable {
    let id: String
    let question: String
    let choices: [String]
    let answerIndex: Int

    var prompt: String {
      let letters = ["A", "B", "C", "D", "E", "F"]
      let listed = choices.enumerated().map { "(\(letters[safe: $0.offset] ?? "?")) \($0.element)" }.joined(separator: "\n")
      return "\(question)\n\n\(listed)\n\nReply with the letter of the correct choice and nothing else."
    }

    /// The grader accepts the choice letter alone, with light punctuation or an explicit prefix.
    /// A small model often elaborates after choosing, so a leading choice marker counts too;
    /// otherwise only a trailing letter would ever grade.
    func isPassed(by answer: String) -> Bool {
      let trimmed = answer.trimmingCharacters(in: .whitespacesAndNewlines)
      let letters = ["A", "B", "C", "D", "E", "F"]
      func letter(of match: NSTextCheckingResult, in text: String) -> String? {
        guard let range = Range(match.range(at: 1), in: text) else { return nil }
        return String(text[range]).uppercased()
      }
      guard answerIndex >= 0, answerIndex < letters.count, answerIndex < choices.count else { return false }
      let expected = letters[answerIndex]
      // A trailing letter, with an optional "answer is"-style prefix.
      let trailing = "(?i)(?:answer\\s*(?:is|:)?\\s*)?\\(?\\b([A-F])\\b\\)?[).:.\\s]*$"
      if let regex = try? NSRegularExpression(pattern: trailing),
        let match = regex.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
        let found = letter(of: match, in: trimmed) {
        return found == expected
      }
      // A leading choice marker: "(A) ...", "A. ..." or "A ..." at the very start.
      let leading = "(?i)^\\(?\\b([A-F])\\b\\)?[).:\\s]"
      if let regex = try? NSRegularExpression(pattern: leading),
        let match = regex.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
        let found = letter(of: match, in: trimmed) {
        return found == expected
      }
      return false
    }
  }

  /// One instruction-following item: a prompt plus the named constraints every answer must meet.
  struct InstructionItem: Codable, Sendable, Equatable {
    struct Constraint: Codable, Sendable, Equatable {
      enum Kind: String, Codable, Sendable {
        case containsWordCount, excludesPhrase, startsWith, endsWith, wordCountAtMost, wordCountAtLeast
        case sentenceCountExactly, validJSONWithKeys, noLineLongerThan
      }
      let kind: Kind
      let text: String
      let count: Int?

      func isSatisfied(by answer: String) -> Bool {
        switch kind {
        case .containsWordCount:
          let words = answer.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber })
            .map(String.init)
          return words.filter { $0 == text.lowercased() }.count == (count ?? 1)
        case .excludesPhrase:
          return !answer.localizedCaseInsensitiveContains(text)
        case .startsWith:
          return answer.hasPrefix(text)
        case .endsWith:
          return answer.hasSuffix(text)
        case .wordCountAtMost:
          return answer.split(whereSeparator: { $0.isWhitespace }).count <= (count ?? 0)
        case .wordCountAtLeast:
          return answer.split(whereSeparator: { $0.isWhitespace }).count >= (count ?? 0)
        case .sentenceCountExactly:
          let sentences = answer.split { $0 == "." || $0 == "!" || $0 == "?" }
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
          return sentences.count == (count ?? 0)
        case .validJSONWithKeys:
          guard let data = answer.data(using: .utf8),
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
          return text.split(separator: ",").allSatisfy { object[String($0).trimmingCharacters(in: .whitespaces)] != nil }
        case .noLineLongerThan:
          return answer.split(separator: "\n", omittingEmptySubsequences: false)
            .allSatisfy { $0.count <= (count ?? 0) }
        }
      }
    }

    let id: String
    let prompt: String
    let constraints: [Constraint]

    func isPassed(by answer: String) -> Bool {
      !constraints.isEmpty && constraints.allSatisfy { $0.isSatisfied(by: answer) }
    }
  }

  /// One terminal item: the answer must carry one well-formed tool call with the required
  /// arguments. Tools are offered in the request; the engine's own parser produces the call.
  struct TerminalItem: Codable, Sendable, Equatable {
    let id: String
    let instruction: String
    let tools: [LocalToolCallOffer]
    let expectedTool: String
    let expectedArguments: [String: String]

    func isPassed(call: LocalToolCall?) -> Bool {
      guard let call, call.name == expectedTool,
        let data = call.arguments.data(using: .utf8),
        let arguments = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
      return expectedArguments.allSatisfy { expected in
        guard let value = arguments[expected.key] else { return false }
        if let string = value as? String { return string == expected.value }
        return "\(value)" == expected.value
      }
    }
  }

  /// A tool offered to a terminal item, named and described with a JSON-schema parameters blob.
  struct LocalToolCallOffer: Codable, Sendable, Equatable {
    let name: String
    let description: String
    let parametersJSON: String

    var definition: LocalToolDefinition {
      LocalToolDefinition(name: name, description: description, parameters: Data(parametersJSON.utf8))
    }
  }

  /// The built-in suites. Reasoning items are original GPQA-style science questions authored for
  /// this repository; GPQA and IFBench themselves are not on this machine and are not fetched.
  static let reasoningItems: [ReasoningItem] = [
    .init(id: "r1", question: "A metal sphere is heated until it glows dull red, then bright orange. Which statement about the emitted radiation is correct?",
      choices: ["Peak wavelength increases with temperature", "Peak wavelength decreases with temperature", "Total emitted power is independent of temperature", "The sphere emits only visible light"], answerIndex: 1),
    .init(id: "r2", question: "Two pendulums swing in a closed room. One is twice as long as the other. Neglecting damping, how do their periods compare?",
      choices: ["The long one is twice as fast", "The long one is about 1.4 times slower", "They swing at the same rate", "The short one is about 1.4 times slower"], answerIndex: 1),
    .init(id: "r3", question: "A plant is grown under light that contains only green wavelengths. What happens to its rate of photosynthesis compared to white light?",
      choices: ["It rises, because green drives photosynthesis best", "It falls sharply, because chlorophyll reflects green light", "It is unchanged, because all visible light is equal", "It stops entirely, because plants need darkness to grow"], answerIndex: 1),
    .init(id: "r4", question: "A sealed flask holds water at 100 degrees Celsius at sea level. The flask is carried up a mountain where water boils at 95 degrees. What happens inside the flask?",
      choices: ["Water stops boiling and cools to 95 degrees", "Water keeps boiling at 100 degrees while sealed", "The flask ruptures from lowered pressure", "Water freezes at the summit"], answerIndex: 1),
    .init(id: "r5", question: "Which property of a neuron's membrane is responsible for the rapid upstroke of an action potential?",
      choices: ["Voltage-gated sodium channels opening", "Potassium leak channels closing", "The sodium-potassium pump reversing", "Myelin sheath thickening"], answerIndex: 0),
    .init(id: "r6", question: "An enzyme doubles the rate of a reaction. What does it change about the reaction?",
      choices: ["The equilibrium constant", "The activation energy", "The total energy released", "The temperature of the mixture"], answerIndex: 1),
  ]

  static let instructionItems: [InstructionItem] = [
    .init(id: "i1", prompt: "Write one sentence about rivers. It must contain the word 'delta' exactly twice, and no other repetition of it.",
      constraints: [.init(kind: .containsWordCount, text: "delta", count: 2)]),
    .init(id: "i2", prompt: "Describe a lighthouse in exactly three sentences. Never use the word 'tall'.",
      constraints: [.init(kind: .sentenceCountExactly, text: "", count: 3), .init(kind: .excludesPhrase, text: "tall", count: nil)]),
    .init(id: "i3", prompt: "List three metals as a JSON object with the keys copper, iron and gold, each holding the metal's chemical symbol.",
      constraints: [.init(kind: .validJSONWithKeys, text: "copper,iron,gold", count: nil)]),
    .init(id: "i4", prompt: "Write at most eight words about a storm.",
      constraints: [.init(kind: .wordCountAtMost, text: "", count: 8)]),
    .init(id: "i5", prompt: "Write a two-sentence note about tea that begins with the word 'Steep'.",
      constraints: [.init(kind: .startsWith, text: "Steep", count: nil), .init(kind: .sentenceCountExactly, text: "", count: 2)]),
    .init(id: "i6", prompt: "Write about clouds in at least four words, ending the reply with the word 'drift'.",
      constraints: [.init(kind: .wordCountAtLeast, text: "", count: 4), .init(kind: .endsWith, text: "drift", count: nil)]),
  ]

  static let terminalItems: [TerminalItem] = [
    .init(id: "t1", instruction: "Read the file notes.txt in full.",
      tools: [.init(name: "read_file", description: "Read one file from the workspace.",
        parametersJSON: #"{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}"#)],
      expectedTool: "read_file", expectedArguments: ["path": "notes.txt"]),
    .init(id: "t2", instruction: "List the files in the directory /workspace/src.",
      tools: [.init(name: "list_directory", description: "List one directory.",
        parametersJSON: #"{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}"#)],
      expectedTool: "list_directory", expectedArguments: ["path": "/workspace/src"]),
    .init(id: "t3", instruction: "Search the repository for the string 'EngineBenchmark'.",
      tools: [.init(name: "search", description: "Search the repository for a literal string.",
        parametersJSON: #"{"type":"object","properties":{"query":{"type":"string"}},"required":["query"]}"#)],
      expectedTool: "search", expectedArguments: ["query": "EngineBenchmark"]),
    .init(id: "t4", instruction: "Run the command 'git status' in the directory /workspace.",
      tools: [.init(name: "run_command", description: "Run one shell command in a directory.",
        parametersJSON: #"{"type":"object","properties":{"command":{"type":"string"},"cwd":{"type":"string"}},"required":["command","cwd"]}"#)],
      expectedTool: "run_command", expectedArguments: ["command": "git status", "cwd": "/workspace"]),
    .init(id: "t5", instruction: "Write the text 'hello' into the file greeting.txt.",
      tools: [.init(name: "write_file", description: "Write text into one file.",
        parametersJSON: #"{"type":"object","properties":{"path":{"type":"string"},"content":{"type":"string"}},"required":["path","content"]}"#)],
      expectedTool: "write_file", expectedArguments: ["path": "greeting.txt", "content": "hello"]),
    .init(id: "t6", instruction: "Delete the file /tmp/scratch.log.",
      tools: [.init(name: "delete_file", description: "Delete one file.",
        parametersJSON: #"{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}"#)],
      expectedTool: "delete_file", expectedArguments: ["path": "/tmp/scratch.log"]),
  ]

  /// Reasoning items from a local JSONL file of `{question, choices, answerKey}` records (an
  /// ai2_arc-shaped export); `answerKey` is the choice letter. The file stays local: nothing is
  /// committed and nothing is fetched.
  static func reasoningItems(jsonl: String) throws -> [ReasoningItem] {
    let letters = ["A", "B", "C", "D", "E", "F"]
    var items: [ReasoningItem] = []
    for (index, line) in jsonl.split(separator: "\n", omittingEmptySubsequences: true).enumerated() {
      guard let data = line.data(using: .utf8),
        let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let question = object["question"] as? String,
        let key = object["answerKey"] as? String else {
        throw CoreFailure(code: "invalid_input", message: "Reasoning JSONL line \(index + 1) is not a {question, choices, answerKey} record.")
      }
      // Choices arrive as ai2_arc records ({label, text}) or as plain strings.
      let rawChoices: [[String: Any]]
      if let records = object["choices"] as? [[String: Any]] {
        rawChoices = records
      } else if let strings = object["choices"] as? [String] {
        rawChoices = strings.map { ["text": $0] }
      } else {
        throw CoreFailure(code: "invalid_input", message: "Reasoning JSONL line \(index + 1) has no choices array.")
      }
      guard let answerIndex = letters.firstIndex(of: key.uppercased()), answerIndex < rawChoices.count else {
        throw CoreFailure(code: "invalid_input", message: "Reasoning JSONL line \(index + 1) has an answerKey outside its choices.")
      }
      let choices = rawChoices.compactMap { $0["text"] as? String }
      guard choices.count == rawChoices.count else {
        throw CoreFailure(code: "invalid_input", message: "Reasoning JSONL line \(index + 1) has a choice without text.")
      }
      items.append(ReasoningItem(id: "jsonl-\(index + 1)", question: question, choices: choices, answerIndex: answerIndex))
    }
    guard !items.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "The reasoning JSONL file holds no items.")
    }
    return items
  }
}

// MARK: - Frozen Reference Intersection, Candidate-Only Failure Diffing & Stability Gates

/// Computes and hashes the frozen intersection pass set (`Gold ∩ PriorAcceptedSlim ∩ ...`) over
/// repeated fresh processes, mechanically identifies candidate-only failures, and compares exact
/// failure identities across rescue rungs so non-monotonic behavioral churn is never hidden behind
/// a flat aggregate count (`specs/orvlet-engine-quant-regression-suite-row-1965.md`).
struct EngineFrozenReferencePanel: Codable, Equatable, Sendable {
  struct Adjudication: Codable, Equatable, Sendable {
    let panelDigest: String
    let requiredReferences: [String]
    let referenceIntersectionCount: Int
    let candidateBootCount: Int
    let candidateOnlyFailures: [String]
    let flakyAcrossBoots: [String]
    let newFailures: [String]
    let recoveredFailures: [String]
    let unchangedFailures: [String]
    let nonMonotonicChurnDetected: Bool
    let stabilityGatePassed: Bool
  }

  let requiredReferences: [String]
  let referenceIntersection: [String]
  let excludedNonIntersection: [String]
  let panelDigest: String

  /// Freezes the strict intersection of item IDs that passed on EVERY fresh boot of EVERY
  /// required reference model. Refuses empty references or references with zero boots.
  static func freeze(referenceRuns: [String: [[String: Bool]]]) throws -> EngineFrozenReferencePanel {
    let refs = referenceRuns.keys.sorted()
    guard !refs.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "Frozen reference panel requires at least one reference model.")
    }
    var allItemIDs = Set<String>()
    var perReferenceAllBootPass: [Set<String>] = []
    for ref in refs {
      let boots = referenceRuns[ref] ?? []
      guard !boots.isEmpty else {
        throw CoreFailure(code: "invalid_input", message: "Reference '\(ref)' must provide at least one boot result.")
      }
      var refPass: Set<String>? = nil
      for boot in boots {
        allItemIDs.formUnion(boot.keys)
        let passed = Set(boot.filter(\.value).map(\.key))
        refPass = refPass.map { $0.intersection(passed) } ?? passed
      }
      perReferenceAllBootPass.append(refPass ?? [])
    }
    let intersectionSet = perReferenceAllBootPass.dropFirst().reduce(perReferenceAllBootPass[0]) { $0.intersection($1) }
    let sortedIntersection = intersectionSet.sorted()
    let sortedExcluded = allItemIDs.subtracting(intersectionSet).sorted()
    let canonicalPayload = (refs + ["--"] + sortedIntersection).joined(separator: "\n")
    let digest = SHA256.hash(data: Data(canonicalPayload.utf8)).map { String(format: "%02x", $0) }.joined()
    return EngineFrozenReferencePanel(
      requiredReferences: refs,
      referenceIntersection: sortedIntersection,
      excludedNonIntersection: sortedExcluded,
      panelDigest: digest)
  }

  /// Adjudicates a candidate across `N` repeated fresh-process boots (`minimumBoots` defaults to 2)
  /// against this frozen reference intersection and diffs exact failure identities against an
  /// optional prior rescue rung.
  func adjudicate(
    candidateBoots: [[String: Bool]],
    priorCandidateFailures: Set<String>? = nil,
    minimumBoots: Int = 2
  ) throws -> Adjudication {
    guard !candidateBoots.isEmpty else {
      throw CoreFailure(code: "invalid_input", message: "Candidate adjudication requires at least one fresh boot.")
    }
    let intersection = Set(referenceIntersection)
    var everFailed = Set<String>()
    var everPassed = Set<String>()
    for boot in candidateBoots {
      for item in intersection {
        if boot[item] == true {
          everPassed.insert(item)
        } else {
          everFailed.insert(item)
        }
      }
    }
    let flaky = everFailed.intersection(everPassed).sorted()
    let failuresSorted = everFailed.sorted()
    let prior = priorCandidateFailures ?? []
    let newFailures = priorCandidateFailures == nil ? [] : everFailed.subtracting(prior).sorted()
    let recovered = priorCandidateFailures == nil ? [] : prior.subtracting(everFailed).sorted()
    let unchanged = priorCandidateFailures == nil ? [] : everFailed.intersection(prior).sorted()
    let churn = !newFailures.isEmpty
    let stabilityPassed = candidateBoots.count >= max(1, minimumBoots) && everFailed.isEmpty
    return Adjudication(
      panelDigest: panelDigest,
      requiredReferences: requiredReferences,
      referenceIntersectionCount: referenceIntersection.count,
      candidateBootCount: candidateBoots.count,
      candidateOnlyFailures: failuresSorted,
      flakyAcrossBoots: flaky,
      newFailures: newFailures,
      recoveredFailures: recovered,
      unchangedFailures: unchanged,
      nonMonotonicChurnDetected: churn,
      stabilityGatePassed: stabilityPassed)
  }
}

// MARK: - Late-Layer No-Repeat Termination Microgate

/// Deterministic behavioral microgate catching exact-string misses, refusal-boundary shifts,
/// EOS truncation (`finishReason == "length"`), and late-layer n-gram repetition loops.
enum EngineNoRepeatTerminationMicrogate {
  struct Evaluation: Equatable, Sendable {
    let passed: Bool
    let terminatedCleanly: Bool
    let exactOutputMatched: Bool
    let maxNGramRepeats: Int
    let repeatedNGram: String?
    let failureReasons: [String]
  }

  /// Evaluates a candidate response against termination, exact-output, and n-gram repetition limits.
  static func evaluate(
    text: String,
    finishReason: String,
    expectedExact: String? = nil,
    requireCleanStop: Bool = true,
    ngramWords: Int = 4,
    maxAllowedRepeats: Int = 3
  ) -> Evaluation {
    var failures: [String] = []
    let cleanStop = !requireCleanStop || finishReason.lowercased() == "stop"
    if !cleanStop {
      failures.append("unterminated generation (finishReason=\(finishReason))")
    }
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    let exactOK: Bool
    if let expectedExact {
      exactOK = trimmed == expectedExact.trimmingCharacters(in: .whitespacesAndNewlines)
      if !exactOK {
        failures.append("exact output mismatch")
      }
    } else {
      exactOK = true
    }

    let words = trimmed.lowercased()
      .split(whereSeparator: { $0.isWhitespace })
      .map(String.init)
    var counts: [String: Int] = [:]
    var maxCount = 0
    var worstGram: String? = nil
    let n = max(1, ngramWords)
    if words.count >= n {
      for i in 0 ... (words.count - n) {
        let gram = words[i ..< (i + n)].joined(separator: " ")
        let next = (counts[gram] ?? 0) + 1
        counts[gram] = next
        if next > maxCount {
          maxCount = next
          worstGram = gram
        }
      }
    }
    if maxCount >= max(2, maxAllowedRepeats) {
      failures.append("n-gram repetition loop (\(maxCount)x '\(worstGram ?? "")')")
    }
    return Evaluation(
      passed: failures.isEmpty,
      terminatedCleanly: cleanStop,
      exactOutputMatched: exactOK,
      maxNGramRepeats: maxCount,
      repeatedNGram: maxCount >= 2 ? worstGram : nil,
      failureReasons: failures)
  }
}

