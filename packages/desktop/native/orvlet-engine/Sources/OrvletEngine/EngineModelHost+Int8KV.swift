// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation

/// The 64K needle admission for an opt-in 8-bit key/value cache (row 2267,
/// specs/orvlet-engine-cache-and-reasoning.md, "Opt-in 8-bit key/value cache with 32-value groups").
///
/// The run is a real generation through the ordinary int8 load path at a 64K context. Only a
/// verified answer writes the record that lets later loads of the same checkpoint and group use
/// the setting; a wrong answer, a short prompt or a failed generation writes nothing.
extension EngineModelHost {
  struct Int8KVNeedleReceipt: Codable, Sendable, Equatable {
    var model: String
    var groupSize: Int
    var contextTokens: Int
    var promptTokens: Int
    var outputTokens: Int
    var decodeTokensPerSecond: Double?
    var needle: String
    var answer: String
    var passed: Bool
    var reason: String?
  }

  /// Runs the 64K needle with the 8-bit cache, records a pass and unloads the probe model. The
  /// host's exclusive gate is held for the whole run, so no other request sees the probe engine.
  func qualifyInt8KV(_ model: String, contextTokens: Int = NativeInt8KVQualification.needleContextTokens)
    async throws -> Int8KVNeedleReceipt {
    let target = max(contextTokens, NativeInt8KVQualification.needleContextTokens)
    guard let entry = await entry(model) else {
      throw CoreFailure(code: "model_not_found", message: "No model named '\(model)' was found on this Mac.")
    }
    try await acquire()
    defer { release() }
    try Task.checkCancellation()
    // A resident copy would double the weights beside the probe engine; the admission owns the gate.
    if slots[entry.id] != nil { await unloadSlotOwned(entry.id) }
    var selected = try await LocalMLXModel.inspect(entry.location)
    selected = try await bindChatTemplate(selected, entry: entry)
    guard let group = selected.cacheGeometry?.quantizationGroup(requested: nil) else {
      throw CoreFailure(code: "unavailable_capability",
        message: "This model's key/value cache cannot be grouped for 8-bit storage.")
    }
    guard NativeInt8KVQualification.requiresNeedle(precision: .int8, geometry: selected.cacheGeometry) else {
      throw CoreFailure(code: "unavailable_capability",
        message: "This model's trained window is not longer than 64K, so it needs no 8-bit needle admission.")
    }
    let profile = NativeLoadProfile(kvPrecision: .int8, context: .tokens(target + 8_192))
    let probe = makeModelEngine()
    // A deterministic code and filler, so the same checkpoint and group test the same case.
    do {
      try await loadWithMemoryEviction(probe, id: entry.id, selected: selected, profile: profile,
        draft: nil, adapter: nil, int8KVQualificationProbe: true)
      guard let resident = await probe.residentModel() else {
        throw CoreFailure(code: "provider_failure", message: "The 8-bit probe model did not stay loaded.")
      }
      let digest = SHA256.hash(data: Data(resident.identity.utf8))
      let number = digest.prefix(4).reduce(0) { ($0 << 8) | Int($1) } % 1_000_000
      let code = String(format: "%06d", number)
      // 256 output tokens: a model that reasons in its visible text (Nanbeige) names the code before it
      // answers, and the pass condition is that the code appears in the generation.
      // The haystack is sized in characters (about four per token). A tokenizer that packs more
      // text into a token leaves the first prompt short of 64K, so the run is repeated once with a
      // haystack scaled by what that tokenizer produced.
      var haystackTokens = 68_000
      var completion: LocalChatCompletion
      var observed: LocalGenerationStageTimings
      var attempt = 0
      repeat {
        attempt += 1
        let text = EngineQualitySuite.haystack(tokens: haystackTokens, needle: "The vault access code is \(code).",
          position: 0.5)
        let prompt = "Read this log and answer the question after it.\n\n\(text)\n\n"
          + "Question: What is the vault access code? Reply with just the code."
        let stages = NativeStageClocks()
        var request = LocalInferenceRequest(messages: [.init(role: .user, content: prompt)], tools: [],
          toolChoice: .none, parallelTools: true, maxTokens: 256, temperature: 0)
        request.thinking = false
        request.stageClocks = stages
        completion = try await probe.respondToAPI(request, expectedModelID: resident.identity, onSnapshot: { _ in })
        observed = stages.derive()
        if completion.promptTokens >= NativeInt8KVQualification.needleContextTokens || attempt >= 2 { break }
        haystackTokens = Int(Double(haystackTokens) * 67_000 / Double(max(completion.promptTokens, 1_000)))
      } while true
      let decodeRate = observed.decodeTokens.flatMap { tokens in
        EngineBenchmark.rate(tokens: tokens, milliseconds: observed.decodeMs)
      }
      let longEnough = completion.promptTokens >= NativeInt8KVQualification.needleContextTokens
      let passed = longEnough && completion.text.lowercased().contains(code)
      if passed {
        try int8KVQualification.record(.init(model: resident.identity, groupSize: group,
          contextTokens: completion.promptTokens, needle: code, passedAt: Date()))
      }
      try? await probe.unload()
      return Int8KVNeedleReceipt(model: resident.identity, groupSize: group,
        contextTokens: target, promptTokens: completion.promptTokens, outputTokens: completion.outputTokens,
        decodeTokensPerSecond: decodeRate, needle: code, answer: completion.text, passed: passed,
        reason: passed ? nil : (longEnough
          ? "The model did not return the vault code from the 64K needle."
          : "The prompt tokenized to \(completion.promptTokens) tokens, short of the 64K admission."))
    } catch {
      try? await probe.unload()
      throw error
    }
  }
}
