// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import Testing
@testable import OrvletEngine

/// Row 2766 engine wiring (specs/orvlet-engine-strategy-bandit.md, "Engine wiring").
@Suite(.serialized) struct NativeStrategyRoutingRow2766Tests {
  typealias Routing = NativeStrategyRouting

  @Test func settingsDefaultOnWithStoreAndHonorEnvironmentOverrides() {
    #expect(!Routing.Settings(environment: [:], hasStore: false).active)
    let withStore = Routing.Settings(environment: [:], hasStore: true)
    #expect(withStore.learns && withStore.active && withStore.fixed == nil)
    #expect(!Routing.Settings(environment: ["ORVLET_STRATEGY_BANDIT": "0"], hasStore: true).active)
    let learn = Routing.Settings(environment: ["ORVLET_STRATEGY_BANDIT": "1", "ORVLET_STRATEGY_EXPLORATION": "0.1",
      "ORVLET_STRATEGY_TRACE": "/tmp/x.jsonl"])
    #expect(learn.learns && learn.active && learn.explorationWeight == 0.1 && learn.tracePath == "/tmp/x.jsonl")
    let fixed = Routing.Settings(environment: ["ORVLET_STRATEGY_FIXED": " plain "], hasStore: true)
    #expect(fixed.fixed == "plain" && fixed.active && !fixed.learns)
    #expect(Routing.Settings(environment: ["ORVLET_STRATEGY_TRACE": "relative.jsonl"]).tracePath == nil)
    #expect(Routing.Settings(environment: ["ORVLET_STRATEGY_BANDIT": "0"]).learns == false)
  }

  @Test func offeredStrategiesCoverTreeWidthsBatchingAndLongContextPrior() {
    #expect(Routing.available(.init()) == ["plain"])
    #expect(Routing.available(.init(promptLookupServes: true)) == ["plain", "promptLookup"])
    let full = Routing.Facts(mtpServes: true, mtpDepth: 3, mtpSupportedDepths: [1, 2, 3], treeServes: true,
      dflashServes: true, draftServes: true, draftBatchServes: true, promptLookupServes: true)
    #expect(Routing.available(full, length: .upTo1K) == [
      "tree-w7", "tree-w3", "mtp", "dflash", "draft-batch", "draft", "plain", "promptLookup", "mtp-d1"
    ])
    // Contexts over 8K lead with plain and promptLookup so the first pull avoids full-prompt drafter prefill.
    #expect(Array(Routing.available(full, length: .over8K).prefix(3)) == ["plain", "promptLookup", "tree-w7"])
    // Parallel MLX loads (batchSlotsServe) restrict choices to shared decode driver arms even before a second stream arrives.
    let parallelSolo = Routing.Facts(mtpServes: true, treeServes: true, promptLookupServes: true,
      batchSlotsServe: true, concurrentBatchActive: false)
    #expect(Routing.available(parallelSolo, length: .upTo1K) == ["batched-mtp", "batched"])
    #expect(Routing.available(parallelSolo, length: .over8K) == ["batched", "batched-mtp"])
    let shared = Routing.Facts(mtpServes: true, treeServes: true, promptLookupServes: true,
      batchSlotsServe: true, concurrentBatchActive: true)
    #expect(Routing.available(shared, length: .upTo1K) == ["batched-mtp", "batched"])
    #expect(Routing.available(shared, length: .over8K) == ["batched", "batched-mtp"])
    // Depth one is not a separate arm when it is already the loaded depth or unsupported.
    #expect(!Routing.available(.init(mtpServes: true, mtpDepth: 1, mtpSupportedDepths: [1])).contains("mtp-d1"))
    #expect(!Routing.available(.init(mtpServes: true, mtpDepth: 3, mtpSupportedDepths: [2, 3])).contains("mtp-d1"))
    #expect(Routing.mtpDepth(for: "mtp-d1") == (1, false))
    #expect(Routing.mtpDepth(for: "mtp") == (nil, true))
    #expect(Routing.mtpRoute(for: nil).tree == .automatic)
    #expect(Routing.mtpRoute(for: "tree-w7").tree == .maxNodes(7))
    #expect(Routing.mtpRoute(for: "tree-w3").tree == .maxNodes(3))
    #expect(Routing.mtpRoute(for: "mtp").tree == .chainOnly)
    #expect(Routing.usesBatchDriver(strategy: nil, mlxBatched: true))
    #expect(Routing.usesBatchDriver(strategy: "batched", mlxBatched: true))
    #expect(Routing.usesBatchDriver(strategy: "batched-mtp", mlxBatched: true))
    #expect(!Routing.usesBatchDriver(strategy: "tree-w7", mlxBatched: true))
    #expect(!Routing.usesBatchDriver(strategy: "plain", mlxBatched: true))
  }

  @Test func fixedWinsOtherwiseLearnsOtherwiseStaysOut() {
    var bandit = NativeStrategyBandit()
    let context = NativeStrategyBandit.Context(promptClass: .code, length: .upTo1K)
    let names = ["mtp", "plain"]
    #expect(Routing.choose(settings: .init(environment: [:]), context: context, available: names, bandit: &bandit) == nil)
    #expect(Routing.choose(settings: .init(environment: ["ORVLET_STRATEGY_FIXED": "plain"]), context: context,
      available: names, bandit: &bandit) == "plain")
    // A fixed strategy the model cannot run leaves the request on the static chain.
    #expect(Routing.choose(settings: .init(environment: ["ORVLET_STRATEGY_FIXED": "dflash"]), context: context,
      available: names, bandit: &bandit) == nil)
    #expect(bandit.stats.isEmpty)
    let first = Routing.choose(settings: .init(environment: [:], hasStore: true), context: context,
      available: names, bandit: &bandit)
    #expect(first == "mtp")
  }

  @Test func rewardIsEndToEndRateAndRejectsDegenerateRuns() {
    #expect(Routing.reward(outputTokens: 200, seconds: 2) == 100)
    #expect(Routing.reward(outputTokens: 0, seconds: 2) == nil)
    // A one-word reply measures start-up cost, not the strategy.
    #expect(Routing.reward(outputTokens: Routing.minimumRewardTokens - 1, seconds: 0.5) == nil)
    #expect(Routing.reward(outputTokens: Routing.minimumRewardTokens, seconds: 0.5) == 32)
    #expect(Routing.reward(outputTokens: 10, seconds: 0) == nil)
    #expect(Routing.reward(outputTokens: 10, seconds: .nan) == nil)
  }

  @Test func traceLineHasNoPromptText() throws {
    let context = NativeStrategyBandit.Context(promptClass: .data, length: .upTo4K)
    let line = Routing.traceLine(context: context, strategy: "mtp", outputTokens: 120, promptTokens: 900, seconds: 1.2)
    let object = try #require(JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
    #expect(object["context"] as? String == "data/upTo4K")
    #expect(object["strategy"] as? String == "mtp")
    #expect(object["tokens_per_second"] as? Double == 100)
    #expect(Set(object.keys) == ["context", "strategy", "output_tokens", "prompt_tokens", "seconds", "tokens_per_second"])
  }

  @Test func storePersistsAndRestoresLearnedState() async throws {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("strategy-store-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: directory) }
    let store = Routing.Store(stateDirectory: directory)
    #expect(await store.load(identity: "model/a b") == nil)
    var bandit = NativeStrategyBandit()
    let context = NativeStrategyBandit.Context(promptClass: .prose, length: .upTo1K)
    bandit.record(context: context, strategy: "plain", tokensPerSecond: 40)
    bandit.record(context: context, strategy: "plain", tokensPerSecond: 60)
    await store.save(try bandit.snapshot(), identity: "model/a b")
    let url = await store.url(for: "model/a b")
    #expect(url.lastPathComponent == "model_a_b.json" && url.deletingLastPathComponent().lastPathComponent == "strategy-bandit")
    var restored = NativeStrategyBandit()
    try restored.restore(try #require(await store.load(identity: "model/a b")))
    #expect(restored.stats[context.key]?["plain"]?.count == 2)
    #expect(restored.stats[context.key]?["plain"]?.mean == 50)
    // Another model identity does not see it.
    #expect(await store.load(identity: "other") == nil)
  }

  @Test func parallelCandidateRowOffsetCacheViewMatchesPlainOneRowAttentionPast1024Tokens() {
    let key = MLXRandom.key(2766)
    let prefix = 1280, seq = 4, qHeads = 16, kvHeads = 4, headDim = 64
    let scale: Float = 1.0 / Float(headDim).squareRoot()
    let promptK = MLXRandom.normal([1, kvHeads, prefix, headDim], dtype: .bfloat16, key: key)
    let promptV = MLXRandom.normal([1, kvHeads, prefix, headDim], dtype: .bfloat16, key: MLXRandom.key(2767))
    let branchQ = MLXRandom.normal([2, qHeads, seq, headDim], dtype: .bfloat16, key: MLXRandom.key(2768))
    let branchK = MLXRandom.normal([2, kvHeads, seq, headDim], dtype: .bfloat16, key: MLXRandom.key(2769))
    let branchV = MLXRandom.normal([2, kvHeads, seq, headDim], dtype: .bfloat16, key: MLXRandom.key(2770))

    let base = KVCacheSimple()
    _ = base.update(keys: promptK, values: promptV)
    #expect(NativeParallelDraftCandidateIterator.expandToTwoRows([base]))
    let view = NativeRowOffsetKVCacheView(base: base, rows: 2, rowExact: true)
    let batched = view.updateAndAttend(queries: branchQ, keys: branchK, values: branchV, scale: scale, mask: .causal)
    eval(batched)

    for b in 0 ..< 2 {
      let single = KVCacheSimple()
      _ = single.update(keys: promptK, values: promptV)
      for t in 0 ..< seq {
        let qStep = branchQ[b ..< (b + 1), 0..., t ..< (t + 1), 0...]
        let kStep = branchK[b ..< (b + 1), 0..., t ..< (t + 1), 0...]
        let vStep = branchV[b ..< (b + 1), 0..., t ..< (t + 1), 0...]
        let (ck, cv) = single.update(keys: kStep, values: vStep)
        let expected = MLXFast.scaledDotProductAttention(queries: qStep, keys: ck, values: cv, scale: scale, mask: .none)
        let actual = batched[b ..< (b + 1), 0..., t ..< (t + 1), 0...]
        eval(expected, actual)
        #expect(MLX.all(expected .== actual).item(Bool.self), "branch \(b) token \(t) must match one-row plain attention bit-for-bit")
      }
    }
  }

  @Test func gatheredDraftTreeCacheViewMatchesPlainOneRowAttentionPast1024Tokens() {
    let prefix = 1280, qHeads = 16, kvHeads = 4, headDim = 64
    let scale: Float = 1.0 / Float(headDim).squareRoot()
    let promptK = MLXRandom.normal([1, kvHeads, prefix, headDim], dtype: .bfloat16, key: MLXRandom.key(2771))
    let promptV = MLXRandom.normal([1, kvHeads, prefix, headDim], dtype: .bfloat16, key: MLXRandom.key(2772))
    var tree = NativeDraftTree()
    let c0 = tree.add(token: 11, parent: nil, logProbability: -0.1)
    let c1 = tree.add(token: 12, parent: nil, logProbability: -0.2)
    _ = tree.add(token: 21, parent: c0, logProbability: -0.3)
    _ = tree.add(token: 22, parent: c1, logProbability: -0.4)
    let layout = tree.layout(count: 4)
    let slots = layout.count + 1
    let treeQ = MLXRandom.normal([1, qHeads, slots, headDim], dtype: .bfloat16, key: MLXRandom.key(2773))
    let treeK = MLXRandom.normal([1, kvHeads, slots, headDim], dtype: .bfloat16, key: MLXRandom.key(2774))
    let treeV = MLXRandom.normal([1, kvHeads, slots, headDim], dtype: .bfloat16, key: MLXRandom.key(2775))

    let base = KVCacheSimple()
    _ = base.update(keys: promptK, values: promptV)
    let positions = MLXArray([Int32(prefix)] + layout.depths.map { Int32(prefix + $0) })
    let mask = NativeDraftTreeTarget.mask(cacheLength: prefix, ancestors: layout.ancestorMask, slots: slots)
    let view = NativeDraftTreeCacheView(base, positions: positions, mask: mask, visible: layout.visibleSlots)
    let batched = view.updateAndAttend(queries: treeQ, keys: treeK, values: treeV, scale: scale, mask: .array(mask))
    eval(batched)

    for (slot, visiblePath) in layout.visibleSlots.enumerated() {
      let single = KVCacheSimple()
      _ = single.update(keys: promptK, values: promptV)
      var lastOut: MLXArray?
      for s in visiblePath {
        let qStep = treeQ[0..., 0..., s ..< (s + 1), 0...]
        let kStep = treeK[0..., 0..., s ..< (s + 1), 0...]
        let vStep = treeV[0..., 0..., s ..< (s + 1), 0...]
        let (ck, cv) = single.update(keys: kStep, values: vStep)
        lastOut = MLXFast.scaledDotProductAttention(queries: qStep, keys: ck, values: cv, scale: scale, mask: .none)
      }
      let expected = lastOut!
      let actual = batched[0..., 0..., slot ..< (slot + 1), 0...]
      eval(expected, actual)
      #expect(MLX.all(expected .== actual).item(Bool.self), "slot \(slot) path \(visiblePath) must match plain one-row attention bit-for-bit")
    }
  }

  @Test func rowBatchAttentionCacheMatchesPlainOneRowAttentionPast1024Tokens() {
    // 24 query heads / 4 KV heads (GQA factor 6, matching Qwen3.8-27B) pushes 2 verify tokens
    // past MLX's 8-row vector SDPA threshold unless each token attends one row at a time.
    let prefixes = [1280, 1150], seq = 2, qHeads = 24, kvHeads = 4, headDim = 64
    let scale: Float = 1.0 / Float(headDim).squareRoot()
    let promptKs = prefixes.enumerated().map { idx, len in
      MLXRandom.normal([1, kvHeads, len, headDim], dtype: .bfloat16, key: MLXRandom.key(UInt64(2780 + idx)))
    }
    let promptVs = prefixes.enumerated().map { idx, len in
      MLXRandom.normal([1, kvHeads, len, headDim], dtype: .bfloat16, key: MLXRandom.key(UInt64(2790 + idx)))
    }
    let verifyQ = MLXRandom.normal([2, qHeads, seq, headDim], dtype: .bfloat16, key: MLXRandom.key(2800))
    let verifyK = MLXRandom.normal([2, kvHeads, seq, headDim], dtype: .bfloat16, key: MLXRandom.key(2801))
    let verifyV = MLXRandom.normal([2, kvHeads, seq, headDim], dtype: .bfloat16, key: MLXRandom.key(2802))

    let rowCaches = prefixes.indices.map { i -> KVCacheSimple in
      let c = KVCacheSimple()
      _ = c.update(keys: promptKs[i], values: promptVs[i])
      return c
    }
    let view = MLXRowBatchAttentionCache(caches: rowCaches)
    let batched = view.updateAndAttend(queries: verifyQ, keys: verifyK, values: verifyV, scale: scale, mask: .none)
    eval(batched)

    for b in prefixes.indices {
      let single = KVCacheSimple()
      _ = single.update(keys: promptKs[b], values: promptVs[b])
      for t in 0 ..< seq {
        let qStep = verifyQ[b ..< (b + 1), 0..., t ..< (t + 1), 0...]
        let kStep = verifyK[b ..< (b + 1), 0..., t ..< (t + 1), 0...]
        let vStep = verifyV[b ..< (b + 1), 0..., t ..< (t + 1), 0...]
        let (ck, cv) = single.update(keys: kStep, values: vStep)
        let expected = MLXFast.scaledDotProductAttention(queries: qStep, keys: ck, values: cv, scale: scale, mask: .none)
        let actual = batched[b ..< (b + 1), 0..., t ..< (t + 1), 0...]
        eval(expected, actual)
        #expect(MLX.all(expected .== actual).item(Bool.self), "row \(b) token \(t) must match one-row plain attention bit-for-bit")
      }
    }
  }

  @Test func concurrentBatchedAndBatchedMTPMatchPlainOnHybridQwen35AcrossPromptSchedules() throws {
    MetalLibraryAnchor.register
    let vocab = 96
    let json = """
      {"model_type":"qwen3_5_text","hidden_size":64,"num_hidden_layers":4,"intermediate_size":128,
       "num_attention_heads":6,"num_key_value_heads":1,"head_dim":32,"linear_num_value_heads":16,
       "linear_num_key_heads":16,"linear_key_head_dim":128,"linear_value_head_dim":128,
       "linear_conv_kernel_dim":4,"rms_norm_eps":1e-6,"vocab_size":\(vocab),"rope_theta":10000,
       "partial_rotary_factor":0.25,"max_position_embeddings":4096,"tie_word_embeddings":false,
       "full_attention_interval":4,"mtp_num_hidden_layers":0}
      """
    let headJson = """
      {"model_type":"qwen3_5_text","hidden_size":64,"num_hidden_layers":4,"intermediate_size":128,
       "num_attention_heads":6,"num_key_value_heads":1,"head_dim":32,"linear_num_value_heads":16,
       "linear_num_key_heads":16,"linear_key_head_dim":128,"linear_value_head_dim":128,
       "linear_conv_kernel_dim":4,"rms_norm_eps":1e-6,"vocab_size":\(vocab),"rope_theta":10000,
       "partial_rotary_factor":0.25,"max_position_embeddings":4096,"tie_word_embeddings":false,
       "full_attention_interval":4,"mtp_num_hidden_layers":1}
      """
    MLXRandom.seed(2766)
    let base = Qwen35TextModel(try JSONDecoder().decode(Qwen35TextConfiguration.self, from: Data(json.utf8)))
    base.update(parameters: base.parameters().mapValues { $0.asType(.bfloat16) })
    eval(base.parameters())
    MLXRandom.seed(12766)
    let rawHead = Qwen35MTPDraftModel(try JSONDecoder().decode(Qwen35TextConfiguration.self, from: Data(headJson.utf8)))
    rawHead.update(parameters: rawHead.parameters().mapValues { $0.asType(.bfloat16) })
    eval(rawHead.parameters())
    nonisolated(unsafe) let drafter = NativeMTPDrafterSerialization.wrap(rawHead, lock: NSLock())

    EnginePrefillChunk.$current.withValue(64) {
      for lengths in [[44, 38], [150, 151]] {
        let prompts: [[Int32]] = lengths.enumerated().map { idx, len in
          (0 ..< len).map { Int32(($0 * 37 + 11 + idx * 19) % vocab) }
        }
        let maxTokens = 20

        nonisolated(unsafe) let batchPlainModel = MLXDecodeBatchModel(base, maximumRows: 2, coalescingSeconds: 0.02)
        nonisolated(unsafe) let batchMTPModel = MLXDecodeBatchModel(base, maximumRows: 2, coalescingSeconds: 0.02)

        final class PairBox: @unchecked Sendable {
          let lock = NSLock()
          var tokens: [[Int]] = [[], []]
          var errors: [Error] = []
        }

        let plainOut = PairBox()
        let plainGroup = DispatchGroup()
        for idx in 0 ..< 2 {
          plainGroup.enter()
          Thread.detachNewThread {
            defer { plainGroup.leave() }
            EnginePrefillChunk.$current.withValue(64) {
              do {
                let params = GenerateParameters(maxTokens: maxTokens, temperature: 0, prefill: NativePromptBoundary.prefill)
                let cache = try batchPlainModel.newCache(parameters: params)
                var it = try TokenIterator(
                  input: LMInput(tokens: MLXArray(prompts[idx])), model: batchPlainModel, cache: cache,
                  parameters: params,
                  components: NativeSamplingPipeline(parameters: params, promptTokens: prompts[idx].map(Int.init)).components)
                var out: [Int] = []
                while let t = it.next() { out.append(t) }
                plainOut.lock.withLock { plainOut.tokens[idx] = out }
              } catch {
                plainOut.lock.withLock { plainOut.errors.append(error) }
              }
            }
          }
        }
        #expect(plainGroup.wait(timeout: .now() + 30) == .success)
        #expect(plainOut.errors.isEmpty)

        let mtpOut = PairBox()
        let mtpGroup = DispatchGroup()
        for idx in 0 ..< 2 {
          mtpGroup.enter()
          Thread.detachNewThread {
            defer { mtpGroup.leave() }
            EnginePrefillChunk.$current.withValue(64) {
              do {
                let params = GenerateParameters(maxTokens: maxTokens, temperature: 0, prefill: NativePromptBoundary.prefill)
                let cache = try batchMTPModel.newCache(parameters: params)
                var it = try MTPSpeculativeTokenIterator(
                  input: LMInput(tokens: MLXArray(prompts[idx])), mainModel: batchMTPModel, drafter: drafter,
                  mainCache: cache, parameters: params, blockSize: 2,
                  components: NativeMTPGeneration.components(parameters: params, promptTokens: prompts[idx].map(Int.init), mask: nil))
                var out: [Int] = []
                while let t = it.next() { out.append(t) }
                mtpOut.lock.withLock { mtpOut.tokens[idx] = out }
              } catch {
                mtpOut.lock.withLock { mtpOut.errors.append(error) }
              }
            }
          }
        }
        #expect(mtpGroup.wait(timeout: .now() + 30) == .success)
        #expect(mtpOut.errors.isEmpty)

        #expect(plainOut.tokens[0].count == maxTokens && plainOut.tokens[1].count == maxTokens)
        #expect(mtpOut.tokens[0] == plainOut.tokens[0], "lengths \(lengths) stream 0 batched-mtp must match batched bit-for-bit")
        #expect(mtpOut.tokens[1] == plainOut.tokens[1], "lengths \(lengths) stream 1 batched-mtp must match batched bit-for-bit")
      }
    }
  }
}
