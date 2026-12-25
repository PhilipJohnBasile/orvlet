// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 2219: prompt reuse for speculative MTP turns (`NativeMTPPromptReusePlan` +
/// `NativeMTPGeneration` wiring). These tests prove prefix matching, the suffix range, the
/// hidden-row memory lease, cache trim/checkpoint rewind on shortened or identical prompts,
/// lease-bounded staging, and end-to-end 95% + reply-identity verification on a Qwen3.5 hybrid
/// target with its MTP draft head.
@Suite(.serialized)
struct NativeMTPPromptReuseRow2219Tests {
  init() { MetalLibraryAnchor.register }

  @Test func aShortFollowUpKeepsNearlyTheWholePrompt() throws {
    let prompt = Array(0..<530)
    let decision = NativeMTPPromptReusePlan.make(prompt: prompt, keptPrefix: Array(prompt.prefix(528)),
      hiddenSize: 5120, elementBytes: 2, leaseBytes: 512 << 20)
    guard case .reuse(let plan) = decision else {
      Issue.record("a matching prefix must reuse")
      return
    }
    #expect(plan.prefixTokens == 528)
    #expect(plan.suffixTokens == 2)
    #expect(plan.suffixRange == 528..<530)
    #expect(plan.hiddenBytesPerToken == 10_240)
    #expect(plan.retainedHiddenBytes == 5_406_720)
    #expect(plan.cachedFraction > 0.996)
    #expect(plan.meetsCachedFractionGate)
    #expect(plan.isExecutable)
  }

  @Test func aPrefixThatDoesNotMatchThePromptRunsCold() {
    let decision = NativeMTPPromptReusePlan.make(prompt: [1, 2, 3, 4], keptPrefix: [1, 2, 9],
      hiddenSize: 64, elementBytes: 2, leaseBytes: 1 << 20)
    #expect(decision == .cold(.keptPrefixNotAPrefix))
    #expect(NativeMTPPromptReusePlan.make(prompt: [], keptPrefix: [1], hiddenSize: 64, elementBytes: 2,
      leaseBytes: 1 << 20) == .cold(.emptyPrompt))
    #expect(NativeMTPPromptReusePlan.make(prompt: [1], keptPrefix: [], hiddenSize: 64, elementBytes: 2,
      leaseBytes: 1 << 20) == .cold(.emptyKeptPrefix))
  }

  @Test func aLongNewMessageFallsBelowTheNinetyFivePercentGate() {
    let prompt = Array(0..<600)
    let decision = NativeMTPPromptReusePlan.make(prompt: prompt, keptPrefix: Array(prompt.prefix(530)),
      hiddenSize: 5120, elementBytes: 2, leaseBytes: 512 << 20)
    guard case .reuse(let plan) = decision else {
      Issue.record("a matching prefix must reuse")
      return
    }
    #expect(plan.cachedFraction < 0.95)
    #expect(!plan.meetsCachedFractionGate)
  }

  @Test func theLeaseShortensThePrefixButNeverPastIt() {
    let prompt = Array(0..<530)
    let decision = NativeMTPPromptReusePlan.make(prompt: prompt, keptPrefix: Defaults.kept(prompt),
      hiddenSize: 5120, elementBytes: 2, leaseBytes: 1_000_000)
    guard case .reuse(let plan) = decision else {
      Issue.record("a matching prefix must reuse")
      return
    }
    #expect(plan.prefixTokens == 97)
    #expect(plan.suffixRange == 97..<530)
    #expect(plan.retainedHiddenBytes == 993_280)
    #expect(plan.retainedHiddenBytes <= plan.leaseBytes)
    #expect(!plan.meetsCachedFractionGate)
    #expect(plan.isExecutable)
    // Even one row does not fit.
    #expect(NativeMTPPromptReusePlan.make(prompt: prompt, keptPrefix: Defaults.kept(prompt),
      hiddenSize: 5120, elementBytes: 2, leaseBytes: 1_000) == .cold(.hiddenRowsDoNotFitLease))
  }

  @Test func theGateNeedsIdentityAndNinetyFivePercent() throws {
    let cold = [11, 12, 13]
    let passing = try #require(NativeMTPPromptReuseEvidence(promptTokens: 530, cachedTokens: 528,
      coldReply: cold, warmReply: cold))
    #expect(passing.passesGate())
    let changed = try #require(NativeMTPPromptReuseEvidence(promptTokens: 530, cachedTokens: 528,
      coldReply: cold, warmReply: [11, 12, 99]))
    #expect(!changed.identicalReply)
    #expect(!changed.passesGate())
    let coldTurn = try #require(NativeMTPPromptReuseEvidence(promptTokens: 530, cachedTokens: 0,
      coldReply: cold, warmReply: cold))
    #expect(!coldTurn.passesGate())
    let emptyReply = try #require(NativeMTPPromptReuseEvidence(promptTokens: 530, cachedTokens: 528,
      coldReply: [], warmReply: []))
    #expect(!emptyReply.passesGate())
    #expect(NativeMTPPromptReuseEvidence(promptTokens: 10, cachedTokens: 11, coldReply: cold,
      warmReply: cold) == nil)
  }

  @Test func leaseEnvironmentOverrideAndExecutableBoundary() {
    #expect(NativeMTPPromptReusePlan.leaseBytes(environment: [:]) == NativeMTPPromptReusePlan.defaultLeaseBytes)
    #expect(NativeMTPPromptReusePlan.leaseBytes(
      environment: [NativeMTPPromptReusePlan.leaseEnvironmentKey: " 262144 "]) == 262_144)
    #expect(NativeMTPPromptReusePlan.leaseBytes(
      environment: [NativeMTPPromptReusePlan.leaseEnvironmentKey: "-10"]) == 0)
    #expect(NativeMTPPromptReusePlan.leaseBytes(
      environment: [NativeMTPPromptReusePlan.leaseEnvironmentKey: "invalid"])
      == NativeMTPPromptReusePlan.defaultLeaseBytes)
    // A plan whose kept prefix covers 100% of the prompt has suffixTokens == 0 and is not directly
    // executable without rewinding/trimming at least one suffix token for the MTP boundary forward.
    if case .reuse(let fullPlan) = NativeMTPPromptReusePlan.make(
      prompt: [1, 2, 3, 4], keptPrefix: [1, 2, 3, 4], hiddenSize: 16, elementBytes: 2, leaseBytes: 1 << 20
    ) {
      #expect(fullPlan.suffixTokens == 0)
      #expect(!fullPlan.isExecutable)
    } else {
      Issue.record("expected a full-prompt plan")
    }
  }

  @Test func resolvePromptReuseTrimsOrdinaryCacheWhenLeaseShortensAndFallsBackWhenUntrimmable() throws {
    try EnginePrefillChunk.$current.withValue(8) {
      let prompt = Array(0..<20)
      let schedule = try #require(
        NativePromptSchedule.standard(tokens: prompt.count, prefill: NativePromptBoundary.prefill,
          reservesFinalToken: true))
      // Schedule for 20 tokens with step 8 is [8, 8, 3, 1].
      #expect(schedule.chunks == [8, 8, 3, 1])

      let hiddenSize = 16
      let takenTokens = 16
      let kv = KVCacheSimple()
      let keys = MLXArray.zeros([1, 1, takenTokens, 8], type: Float16.self)
      let values = MLXArray.zeros([1, 1, takenTokens, 8], type: Float16.self)
      _ = kv.update(keys: keys, values: values)
      #expect(kv.offset == takenTokens)

      let hidden = MLXArray.ones([1, takenTokens, hiddenSize], type: Float16.self).asType(.bfloat16)
      eval(hidden)
      let taken = NativePromptReuse.Prefix(
        cache: [kv], tokens: takenTokens, boundary: nil, mtpHidden: hidden)

      // 16 BFloat16 elements = 32 bytes/token. A lease of 300 bytes fits at most 9 tokens.
      let resolution = NativeMTPGeneration.resolvePromptReuse(
        taken: taken, promptTokens: prompt, schedule: schedule, leaseBytes: 300)
      guard case .warm(let resolved) = resolution else {
        Issue.record("expected trimmable KV cache to trim to the lease-shortened prefix")
        return
      }
      #expect(resolved.plan.prefixTokens == 9)
      #expect(resolved.plan.suffixTokens == 11)
      #expect(resolved.prefix.tokens == 9)
      #expect(kv.offset == 9)
      #expect(resolved.retainedHidden.shape == [1, 9, hiddenSize])
      // 9 is not a chunk end of [8, 8, 3, 1], so a resumedSchedule [8, 1] is synthesized.
      #expect(resolved.prefix.resumedSchedule?.chunks == [8, 1])

      // An untrimmable non-hybrid cache cannot trim from 16 to 9 and must fall back to cold.
      let untrimmable = UntrimmableTestCache(offset: takenTokens)
      let untrimmablePrefix = NativePromptReuse.Prefix(
        cache: [untrimmable], tokens: takenTokens, boundary: nil, mtpHidden: hidden)
      let coldResolution = NativeMTPGeneration.resolvePromptReuse(
        taken: untrimmablePrefix, promptTokens: prompt, schedule: schedule, leaseBytes: 300)
      guard case .cold(let reason) = coldResolution else {
        Issue.record("expected untrimmable cache to fall back to cold when lease shortens prefix")
        return
      }
      #expect(reason == .cacheCannotAlignToPlan(targetTokens: 9, takenTokens: 16))
    }
  }

  @Test func warmMTPFollowUpReusesOverNinetyFivePercentAndMatchesColdRunBitForBit() throws {
    try EnginePrefillChunk.$current.withValue(Row2219Fixture.step) {
      let model = try Row2219Fixture.model()
      let head = try Row2219Fixture.head()
      let maxTokens = 28
      let depth = 3
      // Turn 1: 513 tokens (16 × 32 = 512, plus [1]); Turn 2: 530 tokens sharing the first 512
      // tokens (512 / 530 = 96.60% >= 95%).
      let turn1Prompt = Array(Row2219Fixture.prompt.prefix(513))
      let turn2Prompt = Row2219Fixture.prompt
      #expect(turn2Prompt.count == 530)

      let reuse = NativePromptReuse()
      let key = "row2219-qwen35-mtp"
      let turn1 = try Row2219Fixture.runTurn(
        model: model, head: head, prompt: turn1Prompt, depth: depth, maxTokens: 8,
        reuse: reuse, reuseKey: key)
      #expect(turn1.reusedTokens == 0)
      #expect(turn1.staged)
      #expect(reuse.retainedTokens == turn1Prompt.count)

      // Over-lease staging check: if the lease is smaller than Turn 1's full hidden rows,
      // `retainedMTPHidden` omits the hidden rows rather than keeping a partial slice.
      #expect(NativeMTPGeneration.retainedMTPHidden(
        turn1.boundary, prompt: turn1Prompt.map(Int.init), leaseBytes: 1_024) == nil)
      #expect(NativeMTPGeneration.retainedMTPHidden(
        turn1.boundary, prompt: turn1Prompt.map(Int.init),
        leaseBytes: NativeMTPPromptReusePlan.defaultLeaseBytes)?.shape == [1, turn1Prompt.count, 64])

      let warm = try Row2219Fixture.runTurn(
        model: model, head: head, prompt: turn2Prompt, depth: depth, maxTokens: maxTokens,
        reuse: reuse, reuseKey: key)
      let cold = try Row2219Fixture.runTurn(
        model: model, head: head, prompt: turn2Prompt, depth: depth, maxTokens: maxTokens,
        reuse: nil, reuseKey: key)

      #expect(warm.reusedTokens == 512)
      #expect(warm.boundary.promptForwardedTokens == 18)
      #expect(warm.passthrough == nil)
      #expect(warm.drafted > 0)
      #expect(warm.record.layerOffsets.last == cold.record.layerOffsets.last)
      #expect(Row2219Fixture.equalLayers(warm, cold) == cold.record.layerDigests.count)
      #expect(Row2219Fixture.equalRows(warm, cold) == cold.record.rows.count)
      #expect(warm.tokens == cold.tokens)

      let evidence = try #require(NativeMTPPromptReuseEvidence(
        promptTokens: turn2Prompt.count,
        cachedTokens: warm.reusedTokens,
        coldReply: cold.tokens,
        warmReply: warm.tokens
      ))
      #expect(evidence.cachedFraction > 0.96)
      #expect(evidence.passesGate())
    }
  }

  @Test func hybridLeaseShorteningRewindsToEarlierCheckpointOrFallsBackToCold() throws {
    try EnginePrefillChunk.$current.withValue(Row2219Fixture.step) {
      let model = try Row2219Fixture.model()
      let head = try Row2219Fixture.head()
      let turn1Prompt = Array(Row2219Fixture.prompt.prefix(513))
      let turn2Prompt = Row2219Fixture.prompt

      // Stage Turn 1 (records chunk checkpoints at 480 and 512, plus end at 513).
      let reuse = NativePromptReuse()
      let key = "row2219-qwen35-lease"
      _ = try Row2219Fixture.runTurn(
        model: model, head: head, prompt: turn1Prompt, depth: 2, maxTokens: 4,
        reuse: reuse, reuseKey: key)

      // Hidden size is 64 in bfloat16 (128 bytes/token).
      // A lease of 490 * 128 = 62_720 bytes cannot hold 512 tokens, so `resolvePromptReuse`
      // shortens the plan to 490 and rewinds the hybrid cache to the checkpoint at 480.
      let warmShortened = try Row2219Fixture.runTurn(
        model: model, head: head, prompt: turn2Prompt, depth: 2, maxTokens: 16,
        reuse: reuse, reuseKey: key, leaseBytes: 490 * 128)
      let cold = try Row2219Fixture.runTurn(
        model: model, head: head, prompt: turn2Prompt, depth: 2, maxTokens: 16,
        reuse: nil, reuseKey: key)

      #expect(warmShortened.reusedTokens == 480)
      #expect(warmShortened.boundary.promptForwardedTokens == 530 - 480)
      #expect(Row2219Fixture.equalLayers(warmShortened, cold) == cold.record.layerDigests.count)
      #expect(warmShortened.tokens == cold.tokens)

      // When a warm turn runs under a tightened lease (490 tokens < 530 prompt tokens),
      // end-of-turn staging omits `mtpHidden` so a subsequent take reports `.missingRetainedHidden`.
      let schedule2 = NativePromptSchedule.forModel(model, tokens: turn2Prompt.count)
      let overLeaseAdmission = reuse.begin(partition: .default)
      let overLeaseTaken = try #require(reuse.take(
        admission: overLeaseAdmission, key: key, partition: .default,
        prompt: turn2Prompt.map(Int.init), schedule: schedule2))
      #expect(overLeaseTaken.mtpHidden == nil)
      let missingHidden = NativeMTPGeneration.resolvePromptReuse(
        taken: overLeaseTaken, promptTokens: turn2Prompt.map(Int.init), schedule: schedule2,
        leaseBytes: NativeMTPPromptReusePlan.defaultLeaseBytes)
      if case .cold(let reason) = missingHidden {
        #expect(reason == .missingRetainedHidden)
      } else {
        Issue.record("expected over-lease staging to omit retained hidden rows")
      }

      // Re-stage Turn 1 with full hidden rows (under default lease), then verify that when the next
      // turn's lease is tightened below the earliest retained chunk checkpoint (400 tokens < 480),
      // the hybrid cache cannot rewind to <= 400 and falls back cleanly to `.cacheCannotAlignToPlan`.
      _ = try Row2219Fixture.runTurn(
        model: model, head: head, prompt: turn1Prompt, depth: 2, maxTokens: 4,
        reuse: reuse, reuseKey: key)
      let admission = reuse.begin(partition: .default)
      let taken = try #require(reuse.take(
        admission: admission, key: key, partition: .default,
        prompt: turn2Prompt.map(Int.init), schedule: schedule2))
      let fallback = NativeMTPGeneration.resolvePromptReuse(
        taken: taken, promptTokens: turn2Prompt.map(Int.init), schedule: schedule2,
        leaseBytes: 400 * 128)
      guard case .cold(let reason) = fallback else {
        Issue.record("expected hybrid cache to fall back to cold when lease is below earliest checkpoint")
        return
      }
      #expect(reason == .cacheCannotAlignToPlan(targetTokens: 400, takenTokens: 512))
    }
  }

  @Test func identicalPromptRewindsBoundaryReplayToInteriorCheckpointAndMatchesCold() throws {
    try EnginePrefillChunk.$current.withValue(Row2219Fixture.step) {
      let model = try Row2219Fixture.model()
      let head = try Row2219Fixture.head()
      let prompt = Row2219Fixture.prompt
      let reuse = NativePromptReuse()
      let key = "row2219-qwen35-identical"

      let cold = try Row2219Fixture.runTurn(
        model: model, head: head, prompt: prompt, depth: 2, maxTokens: 20,
        reuse: reuse, reuseKey: key)
      #expect(cold.reusedTokens == 0)
      #expect(cold.staged)

      // Repeating the exact same 530-token prompt produces `taken.boundary != nil` from
      // `NativePromptReuse.take`; `resolvePromptReuse` rewinds to the interior checkpoint at 512
      // (96.60% cached) so the boundary forwards the 18-token tail and primes the MTP head cleanly.
      let repeated = try Row2219Fixture.runTurn(
        model: model, head: head, prompt: prompt, depth: 2, maxTokens: 20,
        reuse: reuse, reuseKey: key)
      #expect(repeated.reusedTokens == 512)
      #expect(repeated.boundary.promptForwardedTokens == 18)
      #expect(Row2219Fixture.equalLayers(repeated, cold) == cold.record.layerDigests.count)
      #expect(repeated.tokens == cold.tokens)

      let evidence = try #require(NativeMTPPromptReuseEvidence(
        promptTokens: prompt.count,
        cachedTokens: repeated.reusedTokens,
        coldReply: cold.tokens,
        warmReply: repeated.tokens
      ))
      #expect(evidence.passesGate())
    }
  }

  @Test func retainedMTPHiddenEnforcesLeaseCapAndDropsOversizedRows() throws {
    let model = try Row2219Fixture.model()
    let prompt = Array(Row2219Fixture.prompt.prefix(64))
    let schedule = NativePromptSchedule.forModel(model, tokens: prompt.count)
    let boundary = NativePromptBoundary(model, replay: nil, enabled: true, schedule: schedule, emitHidden: true)
    let parameters = GenerateParameters(maxTokens: 1, temperature: 0, prefill: NativePromptBoundary.prefill)
    let cache = try model.newCache(parameters: parameters)
    _ = try TokenIterator(input: LMInput(tokens: MLXArray(prompt)), model: boundary, cache: cache, parameters: parameters)
    let hidden = try #require(boundary.capturedHidden)
    let promptInts = prompt.map(Int.init)
    let totalHiddenBytes = hidden.nbytes
    #expect(totalHiddenBytes > 0)

    // Lease tight enough that NativeMTPPromptReusePlan truncates prefixTokens < prompt.count:
    // retainedMTPHidden must NOT leak the oversized full hidden tensor.
    let dropped = NativeAPIGeneration.retainedMTPHidden(boundary, prompt: promptInts, leaseBytes: max(1, totalHiddenBytes / 2))
    #expect(dropped == nil)

    // Lease large enough to fit all prompt.count hidden rows retains them intact.
    let kept = NativeAPIGeneration.retainedMTPHidden(boundary, prompt: promptInts, leaseBytes: totalHiddenBytes)
    #expect(kept != nil)
    #expect(kept?.dim(1) == prompt.count)
  }
}

private enum Defaults {
  static func kept(_ prompt: [Int]) -> [Int] { Array(prompt.prefix(530)) }
}

private final class UntrimmableTestCache: KVCache {
  var state: [MLXArray] = []
  var metaState: [String] = []
  var offset: Int
  var isTrimmable: Bool { false }
  let maxSize: Int? = nil

  init(offset: Int) {
    self.offset = offset
  }

  func innerState() -> [MLXArray] { state }
  func copy() -> any KVCache { UntrimmableTestCache(offset: offset) }

  func update(keys: MLXArray, values: MLXArray) -> (MLXArray, MLXArray) {
    offset += keys.dim(2)
    return (keys, values)
  }

  func trim(_ n: Int) -> Int { 0 }
  func makeMask(
    n: Int, windowSize: Int?, returnArray: Bool
  ) -> MLXFast.ScaledDotProductAttentionMaskMode { .none }
}

private enum Row2219Fixture {
  static let vocabulary = 96
  static let promptLength = 530
  static let step = 32
  static let governor = EngineGovernor(observeSystem: false, systemAvailable: { 16 << 30 })

  static func configuration(mtpLayers: Int = 0) throws -> Qwen35TextConfiguration {
    let json = """
      {"model_type":"qwen3_5_text","hidden_size":64,"num_hidden_layers":4,"intermediate_size":128,
       "num_attention_heads":2,"num_key_value_heads":1,"head_dim":32,"linear_num_value_heads":16,
       "linear_num_key_heads":16,"linear_key_head_dim":128,"linear_value_head_dim":128,
       "linear_conv_kernel_dim":4,"rms_norm_eps":1e-6,"vocab_size":\(vocabulary),"rope_theta":10000,
       "partial_rotary_factor":0.25,"max_position_embeddings":4096,"tie_word_embeddings":false,
       "full_attention_interval":4,"mtp_num_hidden_layers":\(mtpLayers)}
      """
    return try JSONDecoder().decode(Qwen35TextConfiguration.self, from: Data(json.utf8))
  }

  static func model() throws -> Qwen35TextModel {
    MLXRandom.seed(2219)
    let model = Qwen35TextModel(try configuration())
    model.update(parameters: model.parameters().mapValues { $0.asType(.bfloat16) })
    eval(model.parameters())
    return model
  }

  static func head() throws -> Qwen35MTPDraftModel {
    MLXRandom.seed(12219)
    let head = Qwen35MTPDraftModel(try configuration(mtpLayers: 1))
    head.update(parameters: head.parameters().mapValues { $0.asType(.bfloat16) })
    eval(head.parameters())
    return head
  }

  static var prompt: [Int32] {
    (0 ..< promptLength).map { Int32(($0 * 37 + 11) % vocabulary) }
  }

  struct TurnResult {
    let record: NativeRouteIdentityProbe.Record
    let tokens: [Int]
    let reusedTokens: Int
    let drafted: Int
    let accepted: Int
    let passthrough: String?
    let boundary: NativePromptBoundary
    let staged: Bool
  }

  static func runTurn(
    model: Qwen35TextModel,
    head: Qwen35MTPDraftModel,
    prompt: [Int32],
    depth: Int,
    maxTokens: Int,
    reuse: NativePromptReuse?,
    reuseKey: String,
    leaseBytes: Int = NativeMTPPromptReusePlan.defaultLeaseBytes
  ) throws -> TurnResult {
    let promptTokens = prompt.map(Int.init)
    let parameters = GenerateParameters(
      maxTokens: maxTokens, temperature: 0, prefill: NativePromptBoundary.prefill)
    let schedule = NativePromptSchedule.forModel(model, tokens: promptTokens.count)
    let admission = reuse?.begin(partition: .default)
    let takenPrefix = admission.flatMap {
      reuse?.take(
        admission: $0, key: reuseKey, partition: .default,
        prompt: promptTokens, schedule: schedule)
    }
    var resolved: NativeMTPGeneration.ResolvedPromptReuse?
    if let takenPrefix {
      if case .warm(let warm) = NativeMTPGeneration.resolvePromptReuse(
        taken: takenPrefix, promptTokens: promptTokens, schedule: schedule, leaseBytes: leaseBytes
      ) {
        resolved = warm
      }
    }
    var mainCache = try resolved?.prefix.cache ?? model.newCache(parameters: parameters)
    var prefillSchedule = NativePromptSchedule.prefill(
      schedule, model: model, tokens: promptTokens.count,
      parameters: parameters.prefill, reused: resolved != nil)
    var recorder = admission != nil ? NativeAPIGeneration.recurrentRecorder(
      model: model, cache: mainCache, schedule: prefillSchedule, prefill: parameters.prefill,
      inherited: resolved?.prefix.recurrent ?? []) : nil
    if resolved != nil, recorder == nil {
      resolved = nil
      prefillSchedule = NativePromptSchedule.prefill(
        schedule, model: model, tokens: promptTokens.count,
        parameters: parameters.prefill, reused: false)
      mainCache = try model.newCache(parameters: parameters)
      recorder = admission != nil ? NativeAPIGeneration.recurrentRecorder(
        model: model, cache: mainCache, schedule: prefillSchedule, prefill: parameters.prefill,
        inherited: []) : nil
    }
    let boundary = NativePromptBoundary(
      model, enabled: true, schedule: prefillSchedule,
      reusedPositions: resolved?.plan.prefixTokens ?? 0, recurrent: recorder,
      resumedSchedule: resolved?.prefix.resumedSchedule, emitHidden: true, keepEmitting: true,
      retainedHidden: resolved?.retainedHidden)
    let probe = NativeRouteIdentityProbe()
    probe.begin(
      route: "mtp", model: model, promptTokens: promptTokens.count,
      schedule: prefillSchedule?.encoded, prefillStep: parameters.prefill.resolvedStepSize())
    let probeProcessor = probe.processor()
    let iteratorCache = NativeRowExactAttentionCache.wrapping(mainCache, active: false)
    let iteratorModel = NativeMTPGeneration.iteratorMainModel(
      boundary: boundary, fallback: model, cache: mainCache,
      reusedTokens: resolved?.plan.prefixTokens ?? 0)
    var iterator = try MTPSpeculativeTokenIterator(
      input: LMInput(tokens: MLXArray(prompt)), mainModel: iteratorModel, drafter: head,
      mainCache: iteratorCache, parameters: parameters, blockSize: depth + 1,
      components: NativeMTPGeneration.components(
        parameters: parameters, promptTokens: promptTokens, mask: nil
      ).appendingLogitProcessor { probeProcessor })
    for layer in iteratorCache { (layer as? NativeRowExactAttentionCache)?.active = true }
    probe.promptEnded(cache: mainCache)
    var emitted: [Int] = []
    while let token = iterator.next() { emitted.append(token) }
    var staged = false
    if let reuse, let admission, let recorder, let row = boundary.captured,
      let kept = recorder.checkpoints, kept.rewindToEnd(mainCache) {
      let stagedOK = reuse.stage(
        admission: admission, key: reuseKey, partition: .default,
        prompt: promptTokens, cache: mainCache, boundary: row, recurrent: kept,
        mtpHidden: NativeMTPGeneration.retainedMTPHidden(
          boundary, prompt: promptTokens, leaseBytes: leaseBytes))
      let committedOK = reuse.commit { bytes, rowBytes in
        try governor.reserveModelMemory(
          NativeMemoryEstimate(
            cacheBytes: UInt64(max(0, bytes)) + rowBytes, scratchBytes: 0, overheadBytes: 0),
          job: "row2219-test")
      }
      staged = stagedOK && committedOK
    }
    let telemetry = iterator.speculativeDecodingTelemetry
    return TurnResult(
      record: probe.end(),
      tokens: emitted,
      reusedTokens: resolved?.plan.prefixTokens ?? 0,
      drafted: telemetry?.draftTokenCount ?? 0,
      accepted: telemetry?.acceptedDraftTokenCount ?? 0,
      passthrough: iterator.passthroughReason,
      boundary: boundary,
      staged: staged)
  }

  static func equalLayers(_ left: TurnResult, _ right: TurnResult) -> Int {
    zip(left.record.layerDigests, right.record.layerDigests).filter { $0 == $1 }.count
  }

  static func equalRows(_ left: TurnResult, _ right: TurnResult) -> Int {
    let rows = min(left.record.rows.count, right.record.rows.count)
    return (0 ..< rows).first { left.record.rows[$0].digest != right.record.rows[$0].digest } ?? rows
  }
}
