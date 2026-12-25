// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// Greedy Flint decoding with draft trees verified in one forward (row 2125,
/// specs/orvlet-engine-flint-draft-tree-row-2125.md), and the plain greedy loops it is measured against.
///
/// A round looks up continuations of the request history's suffix (prompt-copy branches), merges them into a
/// tree, and runs ONE forward over `[root] + nodes` through `NativeFlintTreeCacheView`s. The longest path whose
/// tokens equal the model's own greedy choices is accepted; the choice after it is the bonus token and the
/// next round's root. Only the model's own choices are emitted, and a round with no continuation takes an
/// ordinary one-token step, so a history that never repeats pays nothing for the tree.
enum NativeFlintTreeGeneration {
  struct Options: Sendable {
    var maximumBranches = 4
    var maximumDepth = 4
    var maximumNodes = 12
    /// Tokens per prefill forward.
    var prefillChunk = 2048
    /// Puts the round's rows on the batch axis (`[rows, 1]` tokens) so every projection and expert product sees one
    /// row at a time, the shape plain decoding gives it, instead of a block of `rows` tokens.
    var rowsOnBatchAxis = true
    /// After a round that accepts no node, take this many ordinary steps (doubling after each further failure, up to
    /// `maximumCooldown`) before trying a tree again, so text that only looks repetitive costs little. 0 turns it off.
    var cooldownAfterMiss = 2
    var maximumCooldown = 16
  }

  struct Statistics: Sendable, Equatable {
    var treeRounds = 0
    var plainSteps = 0
    var nodesVerified = 0
    var nodesAccepted = 0
    var emitted = 0
    /// Seconds spent after the prefill.
    var decodeSeconds = 0.0
    var prefillSeconds = 0.0
    var tokensPerSecond: Double { decodeSeconds > 0 ? Double(emitted) / decodeSeconds : 0 }
    /// Tokens emitted per forward (a plain step emits one).
    var tokensPerForward: Double { treeRounds + plainSteps > 0 ? Double(emitted) / Double(treeRounds + plainSteps) : 0 }
  }

  struct Result: Sendable {
    let tokens: [Int32]
    let statistics: Statistics
  }

  /// Runs the prompt through `cache` in chunks and returns the logits after its last token.
  static func prefill(model: NativeFlintModel, prompt: [Int32], cache: [KVCache], chunk: Int) -> MLXArray {
    precondition(!prompt.isEmpty && chunk > 0, "a prompt to prefill")
    var logits = MLXArray.zeros([1])
    var fed = 0
    while fed < prompt.count {
      let end = min(prompt.count, fed + chunk)
      logits = model(MLXArray(Array(prompt[fed..<end]))[.newAxis, .ellipsis], cache: cache)[0, -1]
      eval(logits)
      fed = end
    }
    return logits
  }

  /// One forward over a tree round: the rows' logits (`[width, vocabulary]`) and the per-layer views to commit.
  /// The caches are read, not written, until `commit` is called on the views.
  static func verify(model: NativeFlintModel, cache: [KVCache], round: NativeFlintTreeRound, root: Int32,
    rowsOnBatchAxis: Bool) -> (logits: MLXArray, views: [NativeFlintTreeCacheView]) {
    let context = NativeFlintTreeContext(round: round)
    let views = cache.map { NativeFlintTreeCacheView($0, context: context) }
    let tokens = round.tokens(root: root)
    let input = rowsOnBatchAxis ? MLXArray(tokens, [tokens.count, 1]) : MLXArray(tokens)[.newAxis, .ellipsis]
    let output = model(input, cache: views)
    return (output.reshaped(tokens.count, -1), views)
  }

  /// Ordinary greedy decoding: one forward per token. `pipelined` queues the next step before reading the previous
  /// token, the way the engine's token iterator does.
  static func decodePlain(model: NativeFlintModel, prompt: [Int32], maximumTokens: Int, stop: Set<Int32>,
    pipelined: Bool, options: Options = Options()) throws -> Result {
    let cache = try model.newCache(parameters: nil)
    var statistics = Statistics()
    let prefillStart = Date()
    let logits = prefill(model: model, prompt: prompt, cache: cache, chunk: options.prefillChunk)
    var token = argMax(logits, axis: -1).reshaped(1).asType(.int32)
    eval(token)
    statistics.prefillSeconds = Date().timeIntervalSince(prefillStart)
    var tokens: [Int32] = []
    let start = Date()
    if pipelined { asyncEval(token) }
    while tokens.count < maximumTokens {
      var next: MLXArray?
      if tokens.count + 1 < maximumTokens {
        let step = argMax(model(token[.newAxis, .ellipsis], cache: cache)[0, -1], axis: -1).reshaped(1).asType(.int32)
        if pipelined { asyncEval(step) } else { eval(step) }
        next = step
        statistics.plainSteps += 1
      }
      let value = token.item(Int32.self)
      tokens.append(value)
      if stop.contains(value) { break }
      guard let next else { break }
      token = next
    }
    statistics.emitted = tokens.count
    statistics.decodeSeconds = Date().timeIntervalSince(start)
    return Result(tokens: tokens, statistics: statistics)
  }

  /// Greedy decoding with tree verification. Token-identical to `decodePlain` up to the numerical difference between a
  /// batched and a single-row forward.
  static func decodeTree(model: NativeFlintModel, prompt: [Int32], maximumTokens: Int, stop: Set<Int32>,
    options: Options = Options()) throws -> Result {
    guard model.megakernel == nil else {
      throw CoreFailure(code: "unavailable_capability",
        message: "Flint tree verification runs on the native path; the resident decode kernel holds its own cache.")
    }
    let cache = try model.newCache(parameters: nil)
    guard cache.allSatisfy(NativeFlintTreeCacheView.supports) else {
      throw CoreFailure(code: "unavailable_capability", message: "This Flint cache layout cannot be verified as a tree.")
    }
    var statistics = Statistics()
    let prefillStart = Date()
    let logits = prefill(model: model, prompt: prompt, cache: cache, chunk: options.prefillChunk)
    var root = argMax(logits, axis: -1).item(Int32.self)
    statistics.prefillSeconds = Date().timeIntervalSince(prefillStart)
    var index = NativeFlintDraftTree.Index(history: prompt + [root])
    var tokens: [Int32] = [root]
    var cooldown = 0, cooldownLength = 0
    let start = Date()
    while tokens.count < maximumTokens, !stop.contains(root) {
      var emitted: [Int32] = []
      let branches = cooldown > 0 ? [] : index.candidates(maximumBranches: options.maximumBranches, maximumDepth: options.maximumDepth)
      let tree = NativeFlintDraftTree.build(continuations: branches, maximumDepth: options.maximumDepth,
        maximumNodes: options.maximumNodes)
      if tree.nodes.isEmpty {
        // Ordinary steps, queued back to back like the plain loop's; a cooldown takes all of its steps in one burst.
        let count = max(1, min(cooldown, maximumTokens - tokens.count))
        cooldown = max(0, cooldown - count)
        var input = MLXArray([root])
        var queued: [MLXArray] = []
        for _ in 0..<count {
          let next = argMax(model(input[.newAxis, .ellipsis], cache: cache)[0, -1], axis: -1).reshaped(1).asType(.int32)
          asyncEval(next)
          queued.append(next)
          input = next
        }
        emitted = queued.map { $0.item(Int32.self) }
        statistics.plainSteps += count
      } else {
        let round = NativeFlintTreeRound(base: cache[0].offset, tree: tree)
        try round.validate(cacheOffset: cache[0].offset)
        let (output, views) = verify(model: model, cache: cache, round: round, root: root,
          rowsOnBatchAxis: options.rowsOnBatchAxis)
        let greedy = argMax(output, axis: -1).asType(.int32)
        eval(greedy)
        let choices = greedy.asArray(Int32.self)
        let accepted = round.accept { choices[$0] }
        let slots = round.commitSlots(path: accepted.path)
        for view in views { view.commit(slots: slots) }
        statistics.treeRounds += 1
        statistics.nodesVerified += tree.nodes.count
        statistics.nodesAccepted += accepted.path.count
        emitted = accepted.path.map { tree.nodes[$0 - 1].token }
        emitted.append(accepted.bonus)
        if accepted.path.isEmpty, options.cooldownAfterMiss > 0 {
          cooldownLength = cooldownLength == 0 ? options.cooldownAfterMiss : min(cooldownLength * 2, options.maximumCooldown)
          cooldown = cooldownLength
        } else if !accepted.path.isEmpty {
          cooldownLength = 0
        }
      }
      for token in emitted {
        guard tokens.count < maximumTokens else { break }
        tokens.append(token)
        index.append(token)
        root = token
        if stop.contains(token) { break }
      }
    }
    statistics.emitted = tokens.count
    statistics.decodeSeconds = Date().timeIntervalSince(start)
    return Result(tokens: tokens, statistics: statistics)
  }
}
