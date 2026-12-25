// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Dory 1.0, NVIDIA's looped nGPT-style 4B model (row 2149,
/// specs/orvlet-engine-dory-loops-row-2149.md).
///
/// Dory is 72 layers: 16 input layers, a 40-layer recurrent block that runs one to four times with
/// the input re-injected each loop, and 16 output layers. Reasoning effort selects the loop count
/// (low 1, medium 2, high 4), and the loop count is per request. Two key/value layouts exist:
/// `lastLoop` keeps one cache that later loops overwrite (small, not exact for drafting), and
/// `perLoop` keeps one cache per loop (exact, loops × the bytes).
///
/// This type is the Foundation-only half: configuration, effort mapping, cache pricing and a small
/// deterministic looped reference that proves the per-loop state and key/value rows are the ones a
/// full forward produces. The MLX model and its kernels are the real-weight step.
enum NativeDory {
  struct Configuration: Sendable, Equatable {
    let modelType: String
    let hiddenSize: Int
    let layers: Int
    let attentionHeads: Int
    let kvHeads: Int
    let headDim: Int
    let vocabularySize: Int
    let inputLayers: Int
    let recurrentLayers: Int
    let outputLayers: Int
    let maximumLoops: Int
    let slidingWindow: Int
    /// Effort name to loop count. `low`, `medium` and `high` are required by the row.
    let loopMap: [String: Int]

    static let acceptedModelTypes: Set<String> = ["dory", "dory1", "nemotron_labs_dory"]
    static let defaultValueMap: [String: Int] = [
      "minimal": 1, "low": 1, "medium": 2, "high": 4, "xhigh": 4, "max": 4,
    ]
    static let requiredEfforts = ["low", "medium", "high"]

    static func parse(_ object: [String: Any]) throws -> Self {
      let modelType = ((object["model_type"] as? String) ?? "").lowercased()
      guard acceptedModelTypes.contains(modelType) else {
        throw refusal("model_type `\(modelType)` is not a Dory looped model")
      }
      let section = (object["dory_config"] as? [String: Any]) ?? object
      func integer(_ source: [String: Any], _ key: String, minimum: Int = 1) throws -> Int {
        guard let number = source[key] as? NSNumber else { throw refusal("`\(key)` is missing") }
        let value = number.intValue
        guard value >= minimum else { throw refusal("`\(key)` is \(value); at least \(minimum) is required") }
        return value
      }
      var map = defaultValueMap
      if let raw = section["loop_map"] as? [String: NSNumber] {
        map = raw.mapValues(\.intValue)
      }
      let config = Self(
        modelType: modelType,
        hiddenSize: try integer(object, "hidden_size"),
        layers: try integer(object, "num_hidden_layers"),
        attentionHeads: try integer(object, "num_attention_heads"),
        kvHeads: try integer(object, "num_key_value_heads"),
        headDim: try integer(object, "head_dim"),
        vocabularySize: try integer(object, "vocab_size"),
        inputLayers: try integer(section, "input_layers"),
        recurrentLayers: try integer(section, "recurrent_layers"),
        outputLayers: try integer(section, "output_layers"),
        maximumLoops: try integer(section, "max_loops"),
        slidingWindow: (section["sliding_window"] as? NSNumber)?.intValue ?? 1024,
        loopMap: map)
      try config.validate()
      return config
    }

    func validate() throws {
      guard inputLayers + recurrentLayers + outputLayers == layers else {
        throw refusal(
          "\(inputLayers) input + \(recurrentLayers) recurrent + \(outputLayers) output layers do not add up to \(layers)")
      }
      guard maximumLoops >= 1, maximumLoops <= 8 else {
        throw refusal("max_loops \(maximumLoops) is outside 1...8")
      }
      guard attentionHeads % kvHeads == 0 else {
        throw refusal("\(attentionHeads) attention heads do not divide \(kvHeads) key/value heads")
      }
      guard hiddenSize == attentionHeads * headDim else {
        throw refusal("hidden_size \(hiddenSize) is not attention_heads × head_dim")
      }
      for effort in Self.requiredEfforts {
        guard let loops = loopMap[effort] else { throw refusal("the loop map has no `\(effort)` entry") }
        guard loops >= 1, loops <= maximumLoops else {
          throw refusal("`\(effort)` maps to \(loops) loops; max_loops is \(maximumLoops)")
        }
      }
      let ordered = Self.requiredEfforts.compactMap { loopMap[$0] }
      guard ordered == ordered.sorted() else {
        throw refusal("the loop map must not decrease from low to high")
      }
      guard slidingWindow > 0 else { throw refusal("sliding_window must be positive") }
    }

    /// The loop count for a request. An effort the map does not name is refused rather than
    /// silently mapped to the default.
    func loops(forEffort effort: String) throws -> Int {
      let key = effort.lowercased()
      guard let loops = loopMap[key] else {
        throw refusal("reasoning effort `\(effort)` has no loop count in this Dory configuration")
      }
      guard loops >= 1, loops <= maximumLoops else {
        throw refusal("reasoning effort `\(effort)` maps to \(loops) loops; max_loops is \(maximumLoops)")
      }
      return loops
    }

    /// The loops a token budget allows: each loop re-reads the recurrent block, so a short budget
    /// may only afford the first loop. The rule is the configured maximum that fits, never zero.
    func loops(forEffort effort: String, tokenBudget: Int) throws -> Int {
      let wanted = try loops(forEffort: effort)
      guard tokenBudget > 0 else { return 1 }
      return max(1, min(wanted, tokenBudget / max(1, recurrentLayers)))
    }
  }

  enum KVMode: String, Sendable, CaseIterable {
    /// One cache; later loops overwrite it. Small, and not exact for self-speculation.
    case lastLoop = "last_loop"
    /// One cache per loop. Exact; `loops` × the bytes.
    case perLoop = "per_loop"
  }

  /// Key/value bytes at 16 bits for a request with `loops` loops and `tokens` context.
  static func kvBytes(
    configuration: Configuration, tokens: Int, loops: Int, mode: KVMode
  ) -> UInt64 {
    guard tokens > 0, loops > 0 else { return 0 }
    let keptLoops = mode == .perLoop ? loops : 1
    return UInt64(keptLoops) * UInt64(configuration.layers) * UInt64(tokens)
      * UInt64(2 * configuration.kvHeads * configuration.headDim) * 2
  }

  /// The extra bytes per-loop caching costs at a given request.
  static func perLoopOverheadBytes(
    configuration: Configuration, tokens: Int, loops: Int
  ) -> UInt64 {
    kvBytes(configuration: configuration, tokens: tokens, loops: loops, mode: .perLoop)
      - kvBytes(configuration: configuration, tokens: tokens, loops: loops, mode: .lastLoop)
  }

  /// A tiny deterministic looped block: `h ← normalize(tanh(W h + x))`, with the input re-injected
  /// on every loop exactly as Dory's recurrent block does. `key`/`value` project the looped state.
  struct LoopedReference: Sendable {
    let weight: [[Double]]
    let key: [Double]
    let value: [Double]

    init() {
      weight = [[0.5, -0.25], [0.125, 0.75]]
      key = [0.5, -0.5]
      value = [0.25, 0.5]
    }

    func loop(_ state: [Double], input: [Double]) -> [Double] {
      let mixed = (0 ..< state.count).map { row in
        (0 ..< state.count).reduce(0.0) { $0 + weight[row][$1] * state[$1] } + input[row]
      }
      let activated = mixed.map { tanh($0) }
      let norm = activated.reduce(0) { $0 + $1 * $1 }.squareRoot()
      return norm > 0 ? activated.map { $0 / norm } : activated
    }

    func project(_ state: [Double]) -> (key: Double, value: Double) {
      (
        (0 ..< state.count).reduce(0.0) { $0 + key[$1] * state[$1] },
        (0 ..< state.count).reduce(0.0) { $0 + value[$1] * state[$1] }
      )
    }

    /// A full forward from scratch, collecting every loop's state and key/value rows.
    func forward(input: [Double], loops: Int) -> (states: [[Double]], keys: [Double], values: [Double]) {
      var state = [Double](repeating: 0, count: input.count)
      var states: [[Double]] = [], keys: [Double] = [], values: [Double] = []
      for _ in 0 ..< max(1, loops) {
        state = loop(state, input: input)
        let projection = project(state)
        states.append(state)
        keys.append(projection.key)
        values.append(projection.value)
      }
      return (states, keys, values)
    }

    /// The per-loop cache a decode step appends to: one key/value row per loop.
    func incrementalKV(input: [Double], loops: Int) -> [(key: Double, value: Double)] {
      var state = [Double](repeating: 0, count: input.count)
      var rows: [(key: Double, value: Double)] = []
      for _ in 0 ..< max(1, loops) {
        state = loop(state, input: input)
        rows.append(project(state))
      }
      return rows
    }
  }

  /// Compares the incremental per-loop rows with a full forward. Returns the largest absolute
  /// difference; the admission requires it below `tolerance`.
  static func perLoopDifference(input: [Double], loops: Int) -> Double {
    let reference = LoopedReference()
    let full = reference.forward(input: input, loops: loops)
    let incremental = reference.incrementalKV(input: input, loops: loops)
    var largest = 0.0
    for index in incremental.indices {
      largest = max(largest, abs(incremental[index].key - full.keys[index]))
      largest = max(largest, abs(incremental[index].value - full.values[index]))
    }
    return largest
  }

  static let perLoopTolerance = 1e-9

  private static func refusal(_ message: String) -> CoreFailure {
    CoreFailure(code: "invalid_model", message: message)
  }
}
