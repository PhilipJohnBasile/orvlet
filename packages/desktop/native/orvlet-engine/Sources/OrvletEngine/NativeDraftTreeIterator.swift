// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLMCommon

/// Greedy EAGLE-3 decoding with a dynamic draft tree per round
/// (specs/orvlet-engine-dynamic-draft-trees.md). Every emitted token is the target's own greedy
/// choice: the accepted path's tokens equal the target's choices, and the bonus is one.
struct NativeDraftTreeIterator: TokenIteratorProtocol, MTPStatsCollecting {
  /// One round's shape and result, kept for diagnostics and tests.
  struct Round: Sendable, Equatable {
    let context: Int
    let depth: Int
    let verified: Int
    let accepted: Int
    /// Whether the accepted path left the tree's first slots, so the cache was gathered.
    let gathered: Bool
    /// Children per expanded node chosen for the round.
    var branching = 0
    /// Whether the accepted path was re-verified as an ordinary chain forward (off-prefix or wide rounds).
    var reverified = false
  }

  let maxTokens: Int?
  private(set) var tokenCount = 0
  let promptPrefillTime: TimeInterval
  private(set) var proposedDraftTokens = 0
  private(set) var acceptedDraftTokens = 0
  private(set) var passthroughReason: String?
  private(set) var rounds: [Round] = []
  /// The widest verify block (root included) whose rows MLX computes exactly as plain decoding does.
  let exactRows: Int
  /// Row 2166: the widest verify block this iterator verifies in one forward with per-token
  /// attention (root included); 0 keeps the stock MLX-row-limit path.
  let wideRows: Int

  private enum TargetCache {
    case plain([KVCacheSimple])
    case hybrid(NativeDraftTreeTarget.HybridCaches)

    var layers: [KVCache] {
      switch self {
      case .plain(let caches): caches
      case .hybrid(let hybrid): hybrid.layers
      }
    }

    var attention: [KVCacheSimple] {
      switch self {
      case .plain(let caches): caches
      case .hybrid(let hybrid): hybrid.attention
      }
    }

    var context: Int { attention[0].offset }

    var isHybrid: Bool {
      if case .hybrid = self { return true }
      return false
    }
  }

  private let model: any LanguageModel
  private let drafter: any NativeDraftTreeHead
  private let target: TargetCache
  /// The target's full-attention caches, for diagnostics in tests.
  var targetCache: [KVCacheSimple] { target.attention }
  /// All target cache layers (attention + GDN recurrent on hybrid targets), for tests.
  var targetLayers: [KVCache] { target.layers }
  private var drafterState: MTPDrafterState
  private let costs: NativeDraftTreeCostTable
  private let acceptance: NativeDraftTreeAcceptance
  private let bounds: NativeDraftTreePlanner.Bounds
  /// Seeded exact acceptance (row 2138): nil for greedy runs (a greedy request never reads the
  /// sampler); otherwise the target's own keyed sample decides each walked row, byte-identical to
  /// plain decoding of the same seed.
  private let seeded: NativeSeededAcceptance?
  /// Target-probability evidence from earlier rounds (row 1994); nil keeps the draft-confidence tree.
  private let targetPrior: NativeDraftTreeTargetPrior?
  private let gatheredVerify: Bool
  private let sampler = ArgMaxSampler()
  /// The last emitted token, which the target cache does not hold yet.
  private var root: Int32
  private var pending: [Int32] = []
  private var targetCalls = 0
  private var draftCalls = 0
  private var verifiedPositions = 0
  private var emitted = 0

  /// Refuses (before any output) a cache that is neither fresh plain KV nor fresh hybrid
  /// (plain attention + Gated-DeltaNet `MambaCache`), or a target that does not emit the head's
  /// features; the caller then keeps the chain.
  init(input: LMInput, model: any LanguageModel, drafter: any NativeDraftTreeHead, cache: [KVCache], maxTokens: Int?,
    costs: NativeDraftTreeCostTable, acceptance: NativeDraftTreeAcceptance,
    bounds: NativeDraftTreePlanner.Bounds = .init(), exactWidth: Bool = true,
    parameters: GenerateParameters? = nil, targetProbabilities: Bool = true,
    targetPriorCandidates: Int = 2, wideRows requestedWideRows: Int = 0,
    prefillBoundary: NativePromptBoundary? = nil, gatheredVerify: Bool = false) throws {
    let initialTarget: TargetCache
    if let plain = NativeDraftTreeTarget.plainCaches(cache), plain.allSatisfy({ $0.offset == 0 }) {
      initialTarget = .plain(plain)
    } else if let hybrid = NativeDraftTreeTarget.freshHybridCaches(cache) {
      initialTarget = .hybrid(hybrid)
    } else {
      throw CoreFailure(code: "unavailable_capability",
        message: "Draft trees need a fresh plain or hybrid (attention + Gated-DeltaNet) cache.")
    }
    let tokens = input.text.tokens
    let prompt = tokens.ndim == 1 ? tokens[.newAxis, 0...] : tokens
    guard prompt.dim(0) == 1, prompt.dim(1) > 0 else {
      throw CoreFailure(code: "invalid_input", message: "Draft trees decode one non-empty prompt.")
    }
    self.model = model
    self.drafter = drafter
    self.maxTokens = maxTokens
    self.costs = costs
    self.acceptance = acceptance
    // Row 2138: only a seeded, sampled request draws; a seeded greedy run (row 2137) and an
    // unseeded run keep the argmax walk.
    self.seeded = parameters.flatMap {
      $0.temperature > 0 && $0.seed != nil ? NativeSeededAcceptance(parameters: $0) : nil
    }
    self.targetPrior = targetProbabilities
      ? NativeDraftTreeTargetPrior(candidates: targetPriorCandidates) : nil
    self.gatheredVerify = gatheredVerify
    exactRows = NativeDraftTreeExactness.exactRows()
    // Row 2166: a wide block computes every row through per-token attention and the row-exact
    // quantized matvec, so it is not bound by MLX's vector-attention / qmv row limits. The caller
    // names the width; nothing wider than `NativeDraftTreeExactness.maximumWideRows` is admitted.
    // The wide block is admitted only on plain targets whose weights pass the row-exact projection
    // probe: without that kernel a row above MLX's qmv limit is a different arithmetic, and the
    // block would silently stop being exact. A refused probe keeps the stock exact-width path.
    let requestedWide = !initialTarget.isHybrid && requestedWideRows > 0
      ? Swift.min(Swift.max(2, requestedWideRows), NativeDraftTreeExactness.maximumWideRows) : 0
    let installed: MLXRowExactQuantizedMatvec.InstallReceipt?
    if requestedWide > 1 {
      if MLXRowExactQuantizedMatvec.qualifiedMaximumRows(on: model) >= requestedWide {
        installed = MLXRowExactQuantizedMatvec.InstallReceipt(layers: 0, probedShapes: 0)
      } else {
        installed = (try? MLXRowExactQuantizedMatvec.install(on: model, rows: requestedWide,
          maximumRows: requestedWide, requireAll: true)) ?? nil
      }
    } else {
      installed = nil
    }
    wideRows = installed == nil ? 0 : requestedWide
    var bounded = bounds
    if wideRows > 0 {
      // Row 2166: the wide block drafts and verifies one chain. The block needs one head step per
      // depth, so its depth bound follows the requested width rather than the branching bound.
      bounded.maximumNodes = Swift.max(1, Swift.min(bounds.maximumNodes, wideRows - 1))
      bounded.fixedNodes = wideRows - 1
      bounded.chainBlock = true
      bounded.maximumDepth = Swift.max(bounds.maximumDepth, wideRows)
    } else if exactWidth {
      // Wider trees would need a second, exact forward every round; keep them inside the exact width.
      bounded.maximumNodes = Swift.max(1, Swift.min(bounds.maximumNodes, exactRows - 1))
    }
    self.bounds = bounded
    let started = Date.timeIntervalSinceReferenceDate
    // Served turns forward the prompt on plain decoding's fixed chunk schedule (row 2311/2766) so
    // long prompts produce the exact KV state and hidden rows plain and chain MTP hold. Hybrid
    // targets capturing multi-layer auxiliary residuals run a single prompt forward so every prompt
    // position's auxiliary layers are recorded together.
    var emit = LMOutput.State()
    emit[mtpEmitFlagKey] = true
    let auxiliaryLayers = initialTarget.isHybrid ? drafter.treeAuxiliaryLayers : nil
    let output: LMOutput
    let features: MLXArray
    do {
      if let prefillBoundary, !(initialTarget.isHybrid && auxiliaryLayers != nil) {
        let boundaryInput = tokens.ndim == 1 ? input : LMInput(tokens: tokens.squeezed(axis: 0))
        let prepared = try prefillBoundary.prepare(boundaryInput, cache: initialTarget.layers, state: emit,
          prefill: parameters?.prefill ?? NativePromptBoundary.prefill)
        switch prepared {
        case .logits(let logitsOutput):
          output = logitsOutput
          guard let emitted = output.state?[mtpLastHiddenStatesKey], emitted.dim(1) == prompt.dim(1) else {
            throw CoreFailure(code: "unavailable_capability", message: "The target did not emit EAGLE-3 features.")
          }
          features = emitted
        case .tokens(let remaining):
          (output, features) = try NativeDraftTreeTarget.captureFeatures(model: model,
            auxiliaryLayers: auxiliaryLayers, expectedSlots: prompt.dim(1)) {
            model(remaining[text: .newAxis], cache: initialTarget.layers, state: emit)
          }
        }
      } else {
        (output, features) = try NativeDraftTreeTarget.captureFeatures(model: model,
          auxiliaryLayers: auxiliaryLayers, expectedSlots: prompt.dim(1)) {
          model(LMInput.Text(tokens: prompt), cache: initialTarget.layers, state: emit)
        }
      }
    } catch {
      switch initialTarget {
      case .plain(let plain): for layer in plain { layer.trim(layer.offset) }
      case .hybrid(let hybrid): NativeDraftTreeTarget.resetHybridCaches(hybrid)
      }
      throw error
    }
    switch initialTarget {
    case .plain(let plain):
      self.target = .plain(plain)
    case .hybrid(let hybrid):
      guard let populated = NativeDraftTreeTarget.hybridCaches(hybrid.layers) else {
        NativeDraftTreeTarget.resetHybridCaches(hybrid)
        throw CoreFailure(code: "unavailable_capability",
          message: "The hybrid target did not populate Gated-DeltaNet state during prompt prefill.")
      }
      self.target = .hybrid(populated)
    }
    // The first token: the keyed sample for a seeded sampled run (row 2138 — the very draw plain
    // decoding makes at emission index 0), otherwise the greedy argmax (row 2137 and unseeded runs).
    let lastLogits = output.logits[0..., -1, 0...]
    let token: Int32
    if let seeded {
      token = Int32(seeded.sample(lastLogits, at: 0))
    } else {
      let first = argMax(lastLogits, axis: -1).asType(.int32)
      eval(first)
      token = first.item(Int32.self)
    }
    eval(features)
    var state = drafter.makeState(parameters: nil)
    drafter.prepareDrafterState(target: model, promptTokens: prompt, targetHidden: features,
      firstBonus: MLXArray([token]), positionDeltas: nil, state: &state, sampler: sampler)
    drafterState = state
    root = token
    pending = [token]
    promptPrefillTime = Date.timeIntervalSinceReferenceDate - started
  }

  var speculativeDecodingTelemetry: SpeculativeDecodingTelemetry? {
    SpeculativeDecodingTelemetry(roundCount: rounds.count, draftTokenCount: proposedDraftTokens,
      acceptedDraftTokenCount: acceptedDraftTokens, targetModelCallCount: targetCalls,
      draftModelCallCount: draftCalls, targetVerifiedTokenCount: verifiedPositions, emittedTokenCount: emitted)
  }

  /// Keyed draws the seeded acceptance consumed (diagnostics for row 2138's identity tests).
  var seededDraws: Int { seeded?.draws ?? 0 }

  mutating func next() -> Int? {
    if let maxTokens, tokenCount >= maxTokens { return nil }
    if pending.isEmpty {
      if passthroughReason == nil { round() } else { plainStep() }
    }
    guard !pending.isEmpty else { return nil }
    tokenCount += 1
    return Int(pending.removeFirst())
  }

  /// Ordinary greedy decoding of the root, used only after the tree path failed mid-stream.
  private mutating func plainStep() {
    let output = model(LMInput.Text(tokens: MLXArray([root])[.newAxis, 0...]), cache: target.layers, state: nil)
    let token = argMax(output.logits[0..., -1, 0...], axis: -1).asType(.int32).item(Int32.self)
    root = token
    pending = [token]
  }

  private mutating func round() {
    guard let seed = drafter.takeSeedHidden(&drafterState) else {
      passthroughReason = "the EAGLE-3 head has no seed; continuing without speculation"
      return plainStep()
    }
    let context = target.context
    let planner = NativeDraftTreePlanner(costs: costs, bounds: bounds, scale: acceptance.scale, context: context)
    var tree = NativeDraftTree()
    // Row 2166: a wide block is a chain, one child per node, until it fills the requested block.
    let chain = bounds.chainBlock
    let branching = chain ? 1 : planner.childrenPerNode
    let rootCandidates = drafter.topCandidates(after: seed, k: branching)[0]
    var frontier: [Int] = []
    for (token, logProbability) in zip(rootCandidates.tokens, rootCandidates.logProbabilities) {
      if let index = tree.add(token: token, parent: nil, logProbability: logProbability) { frontier.append(index) }
    }
    // Row 1994: the target's most probable tokens from earlier verifications become root children
    // too, so the first layer is not limited to the head's own top-k. A wide chain keeps one child:
    // extra root siblings would make the accepted path leave the contiguous slots.
    if let targetPrior, !chain {
      for child in targetPrior.extraChildren(existing: Set(rootCandidates.tokens)) {
        if let index = tree.add(token: child.token, parent: nil, logProbability: child.logProbability) {
          frontier.append(index)
        }
      }
    }
    let committed = drafterState.cache[0].offset
    var entryNodes: [Int] = []  // tree node of each tentative head entry, in cache order
    var outputs = [Int: MLXArray]()
    var draftMilliseconds = 0.0
    var depth = 1
    while depth < bounds.maximumDepth, !frontier.isEmpty {
      if let fixed = bounds.fixedNodes, tree.nodes.count >= fixed { break }
      let ordered = frontier.sorted { tree.nodes[$0].logScore > tree.nodes[$1].logScore }
      let expand: [Int]
      if chain {
        expand = Array(ordered.prefix(1))
      } else {
        let probabilities = rankedProbabilities(tree)
        let best = planner.bestWidth(probabilities: probabilities, draftMilliseconds: draftMilliseconds)
        expand = Array(ordered.prefix(planner.expansionCount(frontier: ordered.map { scaledProbability(tree, $0) },
          best: best)))
        guard !expand.isEmpty else { break }
        guard planner.shouldDeepen(currentMass: planner.mass(probabilities, count: best.count), best: best,
          expanded: expand.map { scaledProbability(tree, $0) }, draftMilliseconds: draftMilliseconds) else { break }
      }
      guard !expand.isEmpty else { break }
      let hidden = concatenated(expand.map { node in tree.nodes[node].parent.map { outputs[$0]! } ?? seed }, axis: 1)
      let positions = expand.map { Int32(committed + tree.nodes[$0].depth - 1) }
      let mask = headMask(tree: tree, expand: expand, entryNodes: entryNodes, committed: committed)
      let output = drafter.treeStep(tokens: expand.map { tree.nodes[$0].token }, hidden: hidden, positions: positions,
        mask: mask, state: &drafterState)
      draftCalls += 1
      draftMilliseconds += costs.draft(expand.count, context: context)
      for (row, node) in expand.enumerated() {
        entryNodes.append(node)
        outputs[node] = output[0..., row ..< (row + 1), 0...]
      }
      var next: [Int] = []
      for (row, candidates) in drafter.topCandidates(after: output, k: branching).enumerated() {
        for (token, logProbability) in zip(candidates.tokens, candidates.logProbabilities) {
          if let child = tree.add(token: token, parent: expand[row], logProbability: logProbability) { next.append(child) }
        }
        // Row 1994: one or two target-preferred children join each expanded node. They are leaves
        // (the head is not run on them), so they add no head step and are verified with the rest.
        if let targetPrior, !chain {
          for child in targetPrior.extraChildren(existing: Set(candidates.tokens)) {
            _ = tree.add(token: child.token, parent: expand[row], logProbability: child.logProbability)
          }
        }
      }
      frontier = next
      depth += 1
    }
    let probabilities = rankedProbabilities(tree)
    let best = planner.bestWidth(probabilities: probabilities, draftMilliseconds: draftMilliseconds)
    // A fixed-width round (row 2166's 16-row drafting block A/B) verifies exactly this many nodes,
    // or every node the round drafted when it has fewer.
    let count = bounds.fixedNodes.map { Swift.min($0, tree.nodes.count) } ?? best.count
    let layout = tree.layout(count: count)
    // Row 2766: on short/medium served contexts (<2,048 cached tokens) within MLX's exact qmv window,
    // `gathered: true` attends each verify slot on its own visible path with `mask: .none` — the
    // exact single-query-row kernel plain decoding runs, on-prefix or off-prefix — avoiding a second
    // target forward while keeping greedy output bit-identical. Hybrid targets always gather
    // visible paths and run ancestor-only tree GDN conv/recurrence.
    let gatheredExact = !target.isHybrid && gatheredVerify && seeded == nil && wideRows == 0
      && layout.count + 1 <= exactRows && context < 2048
    let hybridExact = target.isHybrid && seeded == nil && layout.count + 1 <= exactRows && context < 1024
    let verification: NativeDraftTreeTarget.Verification
    do {
      switch target {
      case .plain(let plain):
        verification = try NativeDraftTreeTarget.verify(model: model, cache: plain, root: root, layout: layout,
          perTokenAttention: wideRows > 0, gathered: gatheredExact ? true : nil)
      case .hybrid(let hybrid):
        verification = try NativeDraftTreeTarget.verify(model: model, cache: hybrid, root: root, layout: layout,
          auxiliaryLayers: drafter.treeAuxiliaryLayers)
      }
    } catch {
      // Nothing was emitted from this round: drop its entries and continue without the head.
      for layer in target.attention { layer.trim(Swift.max(0, layer.offset - context)) }
      if case .hybrid(let hybrid) = target {
        for layer in hybrid.recurrent { layer.orvletSaveSpeculativeCheckpoints([], advancedBy: nil) }
      }
      passthroughReason = "the target stopped emitting EAGLE-3 features; continuing without speculation"
      return plainStep()
    }
    targetCalls += 1
    // Row 1994: this verification's target probabilities shape the next round's node allocation.
    targetPrior?.record(logits: verification.logits, layout: layout, tree: tree)
    // The walk: the target's own keyed sample per visited row (path order = emission order, one
    // key split per row, exactly plain decoding's stream); the greedy argmax walk is unchanged for
    // every other request. A seeded run on the stock path re-verifies the path as a chain below —
    // the tree-masked forward and plain's single-row forward are not bitwise equal there, so the
    // seeded draws are re-derived from exact chain logits with their cached keys (row 2138). A wide
    // chain's rows are exact (row 2166), so it walks the verify logits directly.
    var (slots, bonus) = seeded.map { seeded in
      let base = emitted + 1
      var visit = 0
      return layout.accept { slot -> Int in
        let index = base + visit
        visit += 1
        return seeded.sample(verification.logits[slot], at: index)
      }
    } ?? layout.accept(greedy: verification.greedy)
    var keep = [0] + slots
    var acceptedTokens = slots.map { layout.tokens[$0 - 1] }
    var features: MLXArray
    let offPrefix = keep != Array(0 ..< keep.count)
    // Row 2166: a wide block is a chain, so every row attends the same keys at the same indices as
    // plain one-token decoding — per-token attention keeps the kernel shape and the row-exact
    // projections keep the arithmetic, so its logits (and a seeded run's keyed draws) are exact.
    // No second chain forward is needed. A non-chain layout keeps the stock re-verify rule unless
    // `gatheredExact` (plain) or `hybridExact` (hybrid) already ran row-exact visible-path
    // attention and ancestor-only GDN in the first forward.
    let exactWideChain = wideRows > 0 && layout.isChain
    let reverified = !exactWideChain && !gatheredExact && !hybridExact
      && (seeded != nil || offPrefix || layout.count + 1 > exactRows || context >= 1024)
    if reverified {
      // An off-prefix path's rows attended past masked siblings, and a wide block or 2-pass SDPA
      // (>=1024 keys) runs other MLX kernels, so their sums are ordered differently from plain decoding's
      // (a few ULPs that compound through the cache). Re-verify the path as a row-exact chain forward:
      // its logits decide, and its rows become the cache, exactly as plain greedy decoding computes them.
      let hybridSnapshot: [NativeDraftTreeTarget.RecurrentLayerSnapshot]?
      switch target {
      case .plain(let plain):
        for layer in plain { layer.trim(layout.count + 1) }
        hybridSnapshot = nil
      case .hybrid(let hybrid):
        try? NativeDraftTreeTarget.compact(hybrid, layout: layout, keep: [])
        hybridSnapshot = NativeDraftTreeTarget.snapshotRecurrent(hybrid)
      }
      let path = [root] + acceptedTokens
      var emit = LMOutput.State()
      emit[mtpEmitFlagKey] = true
      if target.isHybrid && path.count > 1 {
        emit[mtpCacheCheckpointIndexKey] = path.count - 1
      }
      let output: LMOutput
      let chainFeatures: MLXArray
      do {
        (output, chainFeatures) = try OrvletGatedDeltaKernel.$sequentialSteps.withValue(target.isHybrid ? true : nil) {
          try NativeDraftTreeTarget.captureFeatures(model: model,
            auxiliaryLayers: target.isHybrid ? drafter.treeAuxiliaryLayers : nil,
            expectedSlots: path.count) {
            model(LMInput.Text(tokens: MLXArray(path)[.newAxis, 0...]),
              cache: path.count > 1 ? NativeRowExactAttentionCache.wrapping(target.layers) : target.layers,
              state: emit)
          }
        }
      } catch {
        for layer in target.attention { layer.trim(Swift.max(0, layer.offset - context)) }
        if case .hybrid(let hybrid) = target, let saved = hybridSnapshot {
          NativeDraftTreeTarget.restoreRecurrent(hybrid, to: saved, rewindAdvance: path.count)
        }
        passthroughReason = "the target stopped emitting draft features; continuing without speculation"
        return plainStep()
      }
      let greedy = argMax(output.logits[0], axis: -1).asType(.int32)
      eval(greedy, chainFeatures)
      let choices = greedy.asArray(Int32.self)
      var accepted = 0
      if let seeded {
        // Row 2138: the chain rows are exact, so re-derive each walked row's sample from its
        // cached (seed, position) key — no new split — and recompute the accepted prefix and the
        // bonus exactly as the greedy re-verify does. Emission indices mirror the walk's.
        let base = emitted + 1
        while accepted < acceptedTokens.count,
          seeded.resample(base + accepted, from: output.logits[0, accepted]) == acceptedTokens[accepted] {
          accepted += 1
        }
        bonus = Int32(seeded.resample(base + accepted, from: output.logits[0, accepted]))
      } else {
        while accepted < acceptedTokens.count, choices[accepted] == acceptedTokens[accepted] { accepted += 1 }
        bonus = choices[accepted]
      }
      let dropCount = path.count - (accepted + 1)
      for layer in target.attention { layer.trim(dropCount) }
      if case .hybrid(let hybrid) = target {
        for layer in hybrid.recurrent {
          defer { layer.orvletSaveSpeculativeCheckpoints([], advancedBy: nil) }
          guard dropCount > 0 else { continue }
          if let checkpoint = layer.orvletSpeculativeCheckpoints().first(where: { $0.prefix == accepted + 1 }) {
            layer[0] = checkpoint.conv
            layer[1] = checkpoint.recurrent
            layer.advance(-dropCount)
          }
        }
      }
      acceptedTokens = Array(acceptedTokens.prefix(accepted))
      slots = Array(slots.prefix(accepted))
      keep = [0] + slots
      features = chainFeatures[0..., ..<(accepted + 1), 0...]
      targetCalls += 1
    } else {
      switch target {
      case .plain(let plain):
        NativeDraftTreeTarget.compact(plain, appended: layout.count + 1, keep: keep)
      case .hybrid(let hybrid):
        do {
          try NativeDraftTreeTarget.compact(hybrid, layout: layout, keep: keep)
        } catch {
          try? NativeDraftTreeTarget.compact(hybrid, layout: layout, keep: [])
          passthroughReason = "the hybrid target did not record state for the accepted tree slot; continuing without speculation"
          return plainStep()
        }
      }
      features = verification.features[0..., MLXArray(keep.map { Int32($0) }), 0...]
    }
    drafter.commitDrafterState(target: model, targetHidden: features,
      draftTokens: acceptedTokens.isEmpty ? MLXArray.zeros([1, 1], dtype: .int32) : MLXArray(acceptedTokens)[.newAxis, 0...],
      acceptedCount: slots.count, finalToken: MLXArray([bonus]), positionDeltas: nil, state: &drafterState,
      sampler: sampler)
    draftCalls += 1
    acceptance.record(accepted: slots.count, predicted: layout.predictedAcceptance)
    proposedDraftTokens += layout.count
    acceptedDraftTokens += slots.count
    verifiedPositions += layout.count + 1
    emitted += slots.count + 1
    rounds.append(Round(context: context, depth: layout.depths.max() ?? 0, verified: layout.count,
      accepted: slots.count, gathered: offPrefix, branching: branching, reverified: reverified))
    pending = acceptedTokens + [bonus]
    root = bonus
  }

  /// A node's probability, calibrated by the target's measured confidence at its depth (row 1994).
  private func scaledProbability(_ tree: NativeDraftTree, _ index: Int) -> Double {
    let node = tree.nodes[index]
    return node.probability * (targetPrior?.scale(depth: node.depth) ?? 1)
  }

  private func rankedProbabilities(_ tree: NativeDraftTree) -> [Double] {
    tree.ranked.map { scaledProbability(tree, $0) }
  }

  /// `[W, committed + entries + W]`: the committed head cache, then each node's ancestors among the
  /// tentative entries, then itself.
  private func headMask(tree: NativeDraftTree, expand: [Int], entryNodes: [Int], committed: Int) -> MLXArray {
    let columns = entryNodes.count + expand.count
    var values = [Bool](repeating: false, count: expand.count * columns)
    for (row, node) in expand.enumerated() {
      var ancestors = Set<Int>()
      var parent = tree.nodes[node].parent
      while let current = parent { ancestors.insert(current); parent = tree.nodes[current].parent }
      for (column, entry) in entryNodes.enumerated() where ancestors.contains(entry) { values[row * columns + column] = true }
      values[row * columns + entryNodes.count + row] = true
    }
    let tentative = MLXArray(values, [expand.count, columns])
    guard committed > 0 else { return tentative }
    return concatenated([MLXArray.ones([expand.count, committed], dtype: .bool), tentative], axis: 1)
  }
}

/// When a tree verify block computes its rows exactly as plain one-token decoding does on this GPU
/// (specs/orvlet-engine-dynamic-draft-trees.md, "Exact verification"). MLX runs its vector attention
/// kernel for at most 8 query rows and its row-independent quantized matrix-vector kernel below a
/// per-architecture row limit (`get_qmv_batch_limit` in the pinned MLX); outside both, rows are summed
/// in another order. The limit used is the smallest the pinned MLX uses for the architecture.
enum NativeDraftTreeExactness {
  /// Row 2166: the widest verify block the per-token-attention path admits. The engine's own choice,
  /// not an MLX kernel limit: every row is one vector-attention launch and the projections use the
  /// row-exact kernel, so the block may exceed MLX's 8-row vector and 13-row matvec limits.
  static let maximumWideRows = 16

  static func exactRows(architecture: String = GPU.deviceInfo().architecture) -> Int {
    let digits = architecture.reversed().drop(while: { !$0.isNumber }).prefix(while: { $0.isNumber })
    let generation = Int(String(digits.reversed())) ?? 0
    let size = architecture.last ?? "?"
    let qmvLimit: Int
    if generation >= 15, size != "d" { qmvLimit = 13 }
    else if generation >= 13 { qmvLimit = size == "d" ? 12 : 6 }
    else { qmvLimit = size == "d" ? 12 : 10 }
    return Swift.max(2, Swift.min(8, qmvLimit - 1))
  }
}
