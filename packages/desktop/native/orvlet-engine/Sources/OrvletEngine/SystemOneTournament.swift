// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Tournament narrowing of a large choice set (row 2402, specs/orvlet-system-one-tournament.md). System One scores 2 to 26 options per
/// question; this narrows up to 512 options by scoring balanced groups round after round and keeping each group's best, with a confidence
/// gate: a group the model is unsure about keeps more of its members instead of dropping the right answer on a coin flip.
enum SystemOneTournament {
  static let route = "/v1/systemone/tournament"
  static let maximumCandidates = 512
  static let maximumRounds = 32

  struct Config: Equatable, Sendable {
    var groupSize = 12
    var advance = 2
    var minConfidence = 0.5
  }

  struct Round: Equatable, Sendable {
    let number: Int
    let groups: Int
    let candidatesIn: Int
    let survivors: Int
    let lowConfidenceGroups: Int
  }

  struct Outcome: Equatable, Sendable {
    let winner: Int
    /// The last group's candidate indices and the model's probabilities over them.
    let finalists: [Int]
    let probabilities: [Double]
    let confidence: Double
    let rounds: [Round]
    /// Groups scored in all, the last one included.
    let scoredGroups: Int
  }

  /// Balanced groups of at most `size` over `0..<count`: sizes differ by at most one, and with size >= 3 none is a single candidate when count >= 2.
  static func partition(count: Int, size: Int) -> [Range<Int>] {
    guard count > 0 else { return [] }
    let groups = (count + size - 1) / size
    let base = count / groups, extra = count % groups
    var start = 0
    return (0..<groups).map { index in
      let length = base + (index < extra ? 1 : 0)
      defer { start += length }
      return start..<(start + length)
    }
  }

  /// Narrows `count` candidates. `score` receives one array of candidate indices per group and returns each group's probabilities
  /// in the same order (one round is one call, so a batched scorer shares its prefix).
  static func narrow(count: Int, config: Config, score: @Sendable ([[Int]]) async throws -> [[Double]]) async throws -> Outcome {
    guard count >= 2, config.groupSize >= 3, config.advance >= 1, config.advance < config.groupSize else {
      throw CoreFailure(code: "invalid_input", message: "A tournament needs at least 2 candidates, a group of at least 3 and an advance below the group size.")
    }
    var survivors = Array(0..<count)
    var rounds: [Round] = []
    var scored = 0
    var number = 0
    while survivors.count > config.groupSize {
      try Task.checkCancellation()
      number += 1
      guard number <= maximumRounds else { throw CoreFailure(code: "provider_failure", message: "The tournament did not narrow the candidates.") }
      let groups = partition(count: survivors.count, size: config.groupSize).map { Array(survivors[$0]) }
      let probabilities = try await score(groups)
      guard probabilities.count == groups.count else { throw CoreFailure(code: "provider_failure", message: "The scorer returned the wrong number of groups.") }
      scored += groups.count
      var next: [Int] = []
      var low = 0
      for (group, p) in zip(groups, probabilities) {
        guard p.count == group.count, p.allSatisfy({ $0.isFinite && $0 >= 0 }) else {
          throw CoreFailure(code: "provider_failure", message: "The scorer returned invalid probabilities.")
        }
        let confident = SystemOneAPI.confidence(p) >= config.minConfidence
        if !confident { low += 1 }
        // A group the model is unsure about keeps twice as many members, never all of them: every round still narrows.
        let keep = max(1, min(group.count - 1, confident ? config.advance : config.advance * 2))
        let order = group.indices.sorted { p[$0] == p[$1] ? group[$0] < group[$1] : p[$0] > p[$1] }
        next.append(contentsOf: order.prefix(keep).map { group[$0] })
      }
      survivors = next.sorted()
      rounds.append(Round(number: number, groups: groups.count, candidatesIn: groups.reduce(0) { $0 + $1.count },
        survivors: survivors.count, lowConfidenceGroups: low))
    }
    try Task.checkCancellation()
    let finalProbabilities = try await score([survivors])
    scored += 1
    guard finalProbabilities.count == 1, finalProbabilities[0].count == survivors.count, finalProbabilities[0].allSatisfy({ $0.isFinite && $0 >= 0 }) else {
      throw CoreFailure(code: "provider_failure", message: "The scorer returned invalid probabilities.")
    }
    let p = finalProbabilities[0]
    let best = survivors[TypedDecisionMath.choice(p)]
    return Outcome(winner: best, finalists: survivors, probabilities: p, confidence: SystemOneAPI.confidence(p), rounds: rounds, scoredGroups: scored)
  }
}

/// `POST /v1/systemone/tournament`: `{model, state, instructions, criteria: {key: description|null, ...} (2-512), group_size?, advance?, min_confidence?, scoring?}`.
struct SystemOneTournamentAPI {
  let responder: any LocalModelResponding
  static func matches(_ path: String) -> Bool { path == SystemOneTournament.route || path == SystemOneTournament.route + "/" }

  struct Request {
    let model: String
    let state: String
    let instructions: String
    let keys: [String]
    let descriptions: [String]
    let config: SystemOneTournament.Config
    let batched: Bool

    init(body: Data) throws {
      guard body.count <= SystemOneRequest.maximumTextBodyBytes else { throw SystemOneRequest.BodyTooLarge() }
      guard let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { throw SystemOneRequest.invalid("A tournament needs a JSON object.") }
      try SystemOneRequest.only(object, ["model", "state", "instructions", "criteria", "group_size", "advance", "min_confidence", "scoring"])
      guard let model = object["model"] as? String, !model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, model.utf8.count <= 2048 else {
        throw SystemOneRequest.invalid("A tournament needs a nonblank local model id.")
      }
      self.model = model
      state = try SystemOneRequest.content(object["state"])
      instructions = try SystemOneRequest.content(object["instructions"])
      guard let criteria = object["criteria"] as? [String: Any], (2...SystemOneTournament.maximumCandidates).contains(criteria.count) else {
        throw SystemOneRequest.invalid("Tournament criteria must hold 2 to \(SystemOneTournament.maximumCandidates) named options.")
      }
      let order = try SystemOneKeyOrder(body)
      keys = order.objects[["criteria"]] ?? []
      guard keys.count == criteria.count else { throw SystemOneRequest.invalid("Tournament option names must be distinct.") }
      descriptions = try keys.map { key in
        guard SystemOneRequest.name(key), let raw = criteria[key], raw is String || raw is NSNull else {
          throw SystemOneRequest.invalid("Tournament options need nonblank names and text or null descriptions.")
        }
        return raw as? String ?? key
      }
      var config = SystemOneTournament.Config()
      func whole(_ key: String, _ range: ClosedRange<Int>) throws -> Int? {
        guard let raw = object[key] else { return nil }
        guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue == number.doubleValue.rounded(),
          range.contains(number.intValue) else { throw SystemOneRequest.invalid("\(key) must be a whole number from \(range.lowerBound) to \(range.upperBound).") }
        return number.intValue
      }
      config.groupSize = try whole("group_size", 3...26) ?? config.groupSize
      config.advance = try whole("advance", 1...25) ?? config.advance
      guard config.advance < config.groupSize else { throw SystemOneRequest.invalid("advance must be below group_size.") }
      if let raw = object["min_confidence"] {
        guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), (0...1).contains(number.doubleValue) else {
          throw SystemOneRequest.invalid("min_confidence must be a number from 0 to 1.")
        }
        config.minConfidence = number.doubleValue
      }
      // One System One request carries at most 64 questions, one per group of a round.
      let groups = (keys.count + config.groupSize - 1) / config.groupSize
      guard groups <= 64 else { throw SystemOneRequest.invalid("\(keys.count) options need a group_size of at least \((keys.count + 63) / 64) to fit 64 groups per round.") }
      self.config = config
      if let scoring = object["scoring"] {
        guard scoring as? String == "batched_candidate_logits" else { throw SystemOneRequest.invalid("Unknown System One scoring method.") }
      }
      batched = object["scoring"] != nil
    }
  }

  private static func json(_ value: Any) -> String {
    (try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .withoutEscapingSlashes])).map { String(decoding: $0, as: UTF8.self) } ?? "null"
  }

  /// The System One body that scores `groups` of candidates as one choice question each, options in original order.
  static func roundBody(_ request: Request, groups: [[Int]]) -> Data {
    let questions = groups.enumerated().map { index, group -> String in
      let criteria = group.map { "\(json(request.keys[$0])):\(json(request.descriptions[$0]))" }.joined(separator: ",")
      return "\(json("g\(index)")):{\"type\":\"choice\",\"instructions\":\(json(request.instructions)),\"criteria\":{\(criteria)}}"
    }.joined(separator: ",")
    let scoring = request.batched ? ",\"scoring\":\"batched_candidate_logits\"" : ""
    return Data("{\"model\":\(json(request.model)),\"state\":\(json(request.state))\(scoring),\"questions\":{\(questions)}}".utf8)
  }

  func answer(_ request: Request, allowsModelLoad: Bool = true) async throws -> TypedDecisionAPI.Result {
    let system = SystemOneAPI(responder: responder)
    let usage = UsageTotals()
    let outcome = try await SystemOneTournament.narrow(count: request.keys.count, config: request.config) { groups in
      let body = Self.roundBody(request, groups: groups)
      guard body.count <= SystemOneRequest.maximumTextBodyBytes else { throw SystemOneRequest.BodyTooLarge() }
      let result = try await system.answer(try SystemOneRequest(body: body), allowsModelLoad: allowsModelLoad)
      usage.add(result.usage)
      guard let answers = result.json["answers"] as? [String: Any] else { throw CoreFailure(code: "provider_failure", message: "System One returned no answers.") }
      return try groups.enumerated().map { index, group in
        guard let answer = answers["g\(index)"] as? [String: Any], let keyed = answer["probabilities"] as? [String: Double] else {
          throw CoreFailure(code: "provider_failure", message: "System One returned no probabilities for a group.")
        }
        return try group.map { candidate in
          guard let probability = keyed[request.keys[candidate]] else { throw CoreFailure(code: "provider_failure", message: "System One omitted an option.") }
          return probability
        }
      }
    }
    let final = Dictionary(uniqueKeysWithValues: zip(outcome.finalists.map { request.keys[$0] }, outcome.probabilities))
    let totals = usage.value
    return TypedDecisionAPI.Result(json: [
      "model": request.model, "winner": request.keys[outcome.winner], "probabilities": final, "confidence": outcome.confidence,
      "confident": outcome.confidence >= request.config.minConfidence,
      "tournament": [
        "candidates": request.keys.count, "group_size": request.config.groupSize, "advance": request.config.advance,
        "min_confidence": request.config.minConfidence, "scored_groups": outcome.scoredGroups, "finalists": outcome.finalists.count,
        "rounds": outcome.rounds.map { ["round": $0.number, "groups": $0.groups, "candidates": $0.candidatesIn, "survivors": $0.survivors,
          "low_confidence_groups": $0.lowConfidenceGroups] },
      ],
      "usage": ["input_tokens": totals.promptTokens, "output_tokens": totals.outputTokens],
      "orvlet": ["method": request.batched ? "batched_candidate_logits" : "exhaustive_constrained_sequence", "calibration": "uncalibrated"],
    ], usage: totals)
  }

  final class UsageTotals: @unchecked Sendable {
    private let lock = NSLock()
    private var input = 0, output = 0, cached = 0
    func add(_ usage: LocalChatCompletion) { lock.withLock { input += usage.promptTokens; output += usage.outputTokens; cached += usage.cachedPromptTokens } }
    var value: LocalChatCompletion { lock.withLock { LocalChatCompletion(text: "", promptTokens: input, outputTokens: output, cachedPromptTokens: cached) } }
  }

  func serve(_ client: Int32, method: String, body: Data, allowsModelLoad: Bool) async -> OllamaCompatibleAPI.Outcome {
    guard method == "POST" else { return OllamaWire.json(client, status: 405, ["error": ["message": "The tournament accepts POST only."]]) }
    do {
      let request = try Request(body: body)
      let result = try await answer(request, allowsModelLoad: allowsModelLoad)
      var outcome = OllamaWire.json(client, status: 200, result.json)
      outcome.model = request.model; outcome.completion = result.usage
      return outcome
    } catch {
      let oversized = error is SystemOneRequest.BodyTooLarge
      let status = oversized ? 413 : LocalModelServer.status(for: error)
      var details: [String: Any] = ["message": oversized ? "A tournament request allows 64 KiB of text." : LocalModelServer.message(for: error),
        "type": status == 400 || status == 404 || status == 413 ? "invalid_request_error" : status == 403 ? "permission_error" : "server_error"]
      if status == 404 { details["code"] = "model_not_found" }
      if let code = LocalModelServer.wireCode(for: error) { details["code"] = code }
      return OllamaWire.json(client, status: status, ["error": details],
        headers: status == 503 ? ["Retry-After": String(LocalModelServer.retryAfterSeconds(for: error))] : [:])
    }
  }
}
