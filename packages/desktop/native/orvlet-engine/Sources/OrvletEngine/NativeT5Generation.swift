// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Modified by Orvlet: bounded Swift greedy/four-beam generation and strict policy admission.
// Copyright 2020 The Google AI Language Team Authors, Facebook AI Research authors and The HuggingFace Inc. team.
// Copyright (c) 2020, NVIDIA CORPORATION.  All rights reserved.
// See third-party/t5-adapter-NOTICE.md for source and full license notices.

import CoreFoundation
import Foundation

/// The admitted subset of the original conditional-generation policy, not chat defaults.
struct NativeT5GenerationPolicy: Equatable {
  let maximumLength: Int
  let minimumLength: Int
  let beams: Int
  let earlyStopping: Bool
  let lengthPenalty: Float
  let noRepeatNGram: Int
  let start: Int
  let eos: Int
  let pad: Int

  init(json: [String: Any], geometry: HF2000T5Geometry) throws {
    func integer(_ key: String, _ fallback: Int, _ range: ClosedRange<Int>) throws -> Int {
      guard let value = json[key] else { return fallback }
      guard let n = Self.number(value), let result = Int(exactly: n.doubleValue), range.contains(result) else {
        throw HF2000T5Failure.invalid("The original T5 generation field \(key) must be a bounded integer.")
      }
      return result
    }
    func boolean(_ key: String, _ fallback: Bool) throws -> Bool {
      guard let value = json[key] else { return fallback }
      guard let n = value as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else {
        throw HF2000T5Failure.invalid("The original T5 generation field \(key) must be a boolean.")
      }
      return n.boolValue
    }
    maximumLength = try integer("max_length", 20, 2...512)
    minimumLength = try integer("min_length", 0, 0...maximumLength)
    beams = try integer("num_beams", 1, 1...4)
    guard beams == 1 || beams == 4 else {
      throw HF2000T5Failure.invalid("This original T5 generation path admits greedy or four-beam policies.")
    }
    earlyStopping = try boolean("early_stopping", false)
    guard let penalty = Self.number(json["length_penalty"] ?? 1), (0...4).contains(penalty.floatValue) else {
      throw HF2000T5Failure.invalid("The original T5 length penalty is invalid.")
    }
    lengthPenalty = penalty.floatValue
    noRepeatNGram = try integer("no_repeat_ngram_size", 0, 0...16)
    start = try integer("decoder_start_token_id", geometry.start, geometry.start...geometry.start)
    eos = try integer("eos_token_id", geometry.eos, geometry.eos...geometry.eos)
    pad = try integer("pad_token_id", geometry.pad, geometry.pad...geometry.pad)
    let neutralNumbers: [String: Double] = [
      "num_beam_groups": 1, "num_return_sequences": 1, "temperature": 1, "top_k": 50,
      "top_p": 1, "typical_p": 1, "epsilon_cutoff": 0, "eta_cutoff": 0,
      "diversity_penalty": 0, "repetition_penalty": 1, "encoder_repetition_penalty": 1,
      "encoder_no_repeat_ngram_size": 0, "num_assistant_tokens": 20,
      "assistant_confidence_threshold": 0.4, "assistant_lookbehind": 10, "target_lookbehind": 10,
    ]
    for (key, expected) in neutralNumbers where json[key] != nil {
      guard let value = Self.number(json[key]!), value.doubleValue == expected else {
        throw HF2000T5Failure.invalid("This T5 path does not implement the requested \(key) policy.")
      }
    }
    let falseFlags = ["do_sample", "renormalize_logits", "remove_invalid_values", "token_healing",
      "is_assistant", "output_attentions", "output_hidden_states", "output_scores", "return_dict_in_generate", "disable_compile"]
    for key in falseFlags where try boolean(key, false) {
      throw HF2000T5Failure.invalid("This T5 path does not implement the requested \(key) policy.")
    }
    if let value = json["use_cache"] {
      guard let n = value as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else {
        throw HF2000T5Failure.invalid("The original T5 use_cache policy must be a boolean.")
      }
      // Full-prefix recomputation preserves the graph. No cache implementation is claimed.
    }
    let absentFields = ["max_new_tokens", "min_new_tokens", "max_time", "stop_strings", "penalty_alpha",
      "dola_layers", "cache_implementation", "cache_config", "return_legacy_cache", "prefill_chunk_size",
      "min_p", "bad_words_ids", "force_words_ids", "constraints", "forced_bos_token_id", "forced_eos_token_id",
      "exponential_decay_length_penalty", "suppress_tokens", "begin_suppress_tokens", "sequence_bias",
      "guidance_scale", "low_memory", "watermarking_config", "bos_token_id", "prompt_lookup_num_tokens",
      "max_matching_ngram_size", "assistant_early_exit", "output_logits"]
    for key in absentFields where json[key] != nil && !(json[key] is NSNull) {
      throw HF2000T5Failure.invalid("This T5 path does not implement the requested \(key) policy.")
    }
    if let value = json["num_assistant_tokens_schedule"] {
      guard let schedule = value as? String, schedule == "constant" else {
        throw HF2000T5Failure.invalid("This T5 path does not implement assisted generation.")
      }
    }
    let handled = Set(["max_length", "min_length", "num_beams", "early_stopping", "length_penalty",
      "no_repeat_ngram_size", "decoder_start_token_id", "eos_token_id", "pad_token_id", "use_cache",
      "_from_model_config", "transformers_version", "num_assistant_tokens_schedule"])
      .union(neutralNumbers.keys).union(falseFlags).union(absentFields)
    guard Set(json.keys).isSubset(of: handled) else {
      throw HF2000T5Failure.invalid("The original T5 generation configuration contains an unreviewed policy.")
    }
  }

  private static func number(_ value: Any) -> NSNumber? {
    guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite else { return nil }
    return n
  }

  /// Resolves only an explicitly selected original task. FLAN instructions normally use nil.
  static func resolve(configuration: [String: Any], generation: [String: Any], task: String?,
    geometry: HF2000T5Geometry) throws -> (policy: Self, prefix: String) {
    var selected = generation
    var prefix = ""
    if let task {
      guard let tasks = configuration["task_specific_params"] as? [String: Any],
        var settings = tasks[task] as? [String: Any], let originalPrefix = settings.removeValue(forKey: "prefix") as? String,
        originalPrefix.utf8.count <= 512 else {
        throw HF2000T5Failure.invalid("The selected task has no original T5 generation policy and prefix.")
      }
      prefix = originalPrefix
      selected.merge(settings) { _, taskValue in taskValue }
    }
    let configured = try Self(json: selected, geometry: geometry)
    // Pinned Transformers 4.53.3 _prepare_generated_length adds the one decoder
    // start token to its default 20 when no max_length call override is supplied.
    // Original task maxima remain total lengths; preserve the original JSON.
    if configured.maximumLength == 20 {
      var effectiveMaximum = 21
      if let raw = configuration["max_position_embeddings"], !(raw is NSNull) {
        guard let number = Self.number(raw), let limit = Int(exactly: number.doubleValue),
          (2...65_536).contains(limit) else {
          throw HF2000T5Failure.invalid("The original T5 position limit must be a bounded integer.")
        }
        effectiveMaximum = min(effectiveMaximum, limit)
      }
      selected["max_length"] = effectiveMaximum
    }
    return (try Self(json: selected, geometry: geometry), prefix)
  }
}

struct NativeT5GenerationResult: Equatable {
  let tokens: [Int32]
  let score: Float
  let stoppedByEOS: Bool
}

/// Pure sequence bookkeeping around GPU-produced log probabilities. Batch one only.
/// The current original reference is Transformers 4.53.3 generation/utils.py beam search.
/// Equal scores have a stable token/beam order; cross-library tie parity remains a fixture gate.
enum NativeT5Generation {
  private struct Beam {
    var tokens: [Int32]
    var score: Float
    var order: Int
    var finished: Bool
  }

  static func generate(policy p: NativeT5GenerationPolicy, vocabulary: Int,
    checkCancellation: () throws -> Void,
    nextLogProbabilities: ([Int32]) throws -> [Float]) throws -> NativeT5GenerationResult {
    guard vocabulary >= 2, p.eos < vocabulary, p.start < vocabulary else {
      throw HF2000T5Failure.invalid("The original T5 generation vocabulary is invalid.")
    }
    var running = (0..<p.beams).map { Beam(tokens: [Int32(p.start)], score: $0 == 0 ? 0 : -1e9, order: $0, finished: false) }
    var completed: [Beam] = []
    for length in 1..<p.maximumLength {
      try checkCancellation()
      var candidates: [Beam] = []
      for (beamIndex, beam) in running.enumerated() {
        try checkCancellation()
        var scores = try nextLogProbabilities(beam.tokens)
        try checkCancellation()
        guard scores.count == vocabulary, scores.allSatisfy({ $0.isFinite }) else {
          throw HF2000T5Failure.invalid("The original T5 generation scores are invalid.")
        }
        if length < p.minimumLength { scores[p.eos] = -.infinity }
        for banned in bannedTokens(prefix: beam.tokens, size: p.noRepeatNGram) { scores[Int(banned)] = -.infinity }
        // Keep only the per-beam top 2B before the global merge; the global top 2B cannot contain others.
        let best = scores.indices.sorted {
          scores[$0] == scores[$1] ? $0 < $1 : scores[$0] > scores[$1]
        }.prefix(p.beams * 2)
        for token in best where scores[token].isFinite {
          let next = beam.tokens + [Int32(token)]
          candidates.append(Beam(tokens: next, score: beam.score + scores[token],
            order: beamIndex * vocabulary + token,
            finished: token == p.eos || next.count == p.maximumLength))
        }
      }
      candidates.sort(by: descending)
      if p.beams == 1 {
        guard let best = candidates.first else { throw noContinuation() }
        if best.finished {
          try checkCancellation()
          return .init(tokens: best.tokens, score: best.score, stoppedByEOS: best.tokens.last == Int32(p.eos))
        }
        running = [best]
        continue
      }
      guard candidates.count >= p.beams else { throw noContinuation() }
      let top = Array(candidates.prefix(2 * p.beams))
      let divisor = Float(pow(Double(length), Double(p.lengthPenalty)))
      for candidate in top.prefix(p.beams) where candidate.finished {
        var done = candidate
        done.score /= divisor
        completed.append(done)
      }
      completed.sort(by: descending)
      completed = Array(completed.prefix(p.beams))
      running = top.map { candidate in
        var next = candidate
        if next.finished { next.score += -1e9 }
        return next
      }.sorted(by: descending).prefix(p.beams).map { $0 }
      let worstFinished: Float = completed.count == p.beams ? completed.last!.score : -1e9
      let improvementPossible = running[0].score / divisor > worstFinished
      let finished = !improvementPossible || (p.earlyStopping && completed.count == p.beams) || top.allSatisfy(\.finished)
      if finished {
        guard let best = completed.first else { throw noContinuation() }
        try checkCancellation()
        return .init(tokens: best.tokens, score: best.score, stoppedByEOS: best.tokens.last == Int32(p.eos))
      }
    }
    throw noContinuation()
  }

  static func bannedTokens(prefix: [Int32], size: Int) -> Set<Int32> {
    guard size > 0, prefix.count + 1 >= size else { return [] }
    let suffix = Array(prefix.suffix(size - 1))
    var result = Set<Int32>()
    for start in 0...(prefix.count - size + 1) where start + size <= prefix.count {
      if Array(prefix[start..<(start + size - 1)]) == suffix { result.insert(prefix[start + size - 1]) }
    }
    return result
  }

  private static func descending(_ a: Beam, _ b: Beam) -> Bool {
    a.score == b.score ? a.order < b.order : a.score > b.score
  }
  private static func noContinuation() -> HF2000T5Failure {
    .invalid("The original T5 generation policy left no valid completed sequence.")
  }
}
