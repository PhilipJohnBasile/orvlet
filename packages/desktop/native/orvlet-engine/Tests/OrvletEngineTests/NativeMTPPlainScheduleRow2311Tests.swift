// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import MLXLLM
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Row 2311 without weights: the MTP route's prompt forwards are plain decoding's.
/// A tiny bf16 Qwen3.5 hybrid with a Gated-DeltaNet head layout mlx core runs fused (16 key heads,
/// 16 value heads, 128 dims: a sequential kernel up to eight steps, a chunked one past it), so the
/// way a prompt is cut into forwards changes the recurrent state, as it does on Qwen3.8-27B.
/// Every comparison is over cache bytes and whole logits rows (`NativeRouteIdentityProbe`).
private enum Row2311Fixture {
  static let vocabulary = 96
  static let promptLength = 150
  static let step = 64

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
    MLXRandom.seed(2311)
    let model = Qwen35TextModel(try configuration())
    model.update(parameters: model.parameters().mapValues { $0.asType(.bfloat16) })
    eval(model.parameters())
    return model
  }

  static func head() throws -> Qwen35MTPDraftModel {
    MLXRandom.seed(12311)
    let head = Qwen35MTPDraftModel(try configuration(mtpLayers: 1))
    head.update(parameters: head.parameters().mapValues { $0.asType(.bfloat16) })
    eval(head.parameters())
    return head
  }

  static var prompt: [Int32] {
    (0 ..< promptLength).map { Int32(($0 * 37 + 11) % vocabulary) }
  }

  struct Arm {
    let record: NativeRouteIdentityProbe.Record
    let tokens: [Int]
    let drafted: Int
    let accepted: Int
    let passthrough: String?
  }

  static func parameters(maxTokens: Int) -> GenerateParameters {
    GenerateParameters(maxTokens: maxTokens, temperature: 0, prefill: NativePromptBoundary.prefill)
  }

  /// Plain decoding as the engine's plain route builds it: the boundary on the fixed schedule,
  /// then the pinned token iterator.
  static func plain(_ model: Qwen35TextModel, maxTokens: Int) throws -> Arm {
    let parameters = parameters(maxTokens: maxTokens)
    let tokens = prompt
    let schedule = NativePromptSchedule.prefill(
      NativePromptSchedule.forModel(model, tokens: tokens.count), model: model, tokens: tokens.count,
      parameters: parameters.prefill, reused: false)
    let probe = NativeRouteIdentityProbe()
    probe.begin(route: "plain", model: model, promptTokens: tokens.count, schedule: schedule?.encoded,
      prefillStep: parameters.prefill.resolvedStepSize())
    let recorder = probe.processor()
    let cache = try model.newCache(parameters: parameters)
    let boundary = NativePromptBoundary(model, enabled: true, schedule: schedule)
    var iterator = try TokenIterator(input: LMInput(tokens: MLXArray(tokens)), model: boundary, cache: cache,
      parameters: parameters,
      components: NativeSamplingPipeline(parameters: parameters, promptTokens: tokens.map(Int.init)).components
        .appendingLogitProcessor { recorder })
    probe.promptEnded(cache: cache)
    var emitted: [Int] = []
    while let token = iterator.next() { emitted.append(token) }
    return Arm(record: probe.end(), tokens: emitted, drafted: 0, accepted: 0, passthrough: nil)
  }

  /// The MTP chain as `NativeMTPGeneration` builds it. `onPlainSchedule: false` is the route
  /// before row 2311: the bare model, one unchunked prompt forward.
  static func mtp(_ model: Qwen35TextModel, head: Qwen35MTPDraftModel, depth: Int, maxTokens: Int,
    onPlainSchedule: Bool) throws -> Arm {
    let parameters = parameters(maxTokens: maxTokens)
    let tokens = prompt
    let schedule = NativePromptSchedule.prefill(
      NativePromptSchedule.forModel(model, tokens: tokens.count), model: model, tokens: tokens.count,
      parameters: parameters.prefill, reused: false)
    let probe = NativeRouteIdentityProbe()
    probe.begin(route: "mtp", model: model, promptTokens: tokens.count, schedule: schedule?.encoded,
      prefillStep: parameters.prefill.resolvedStepSize())
    let recorder = probe.processor()
    let cache = try model.newCache(parameters: parameters)
    let boundary = NativePromptBoundary(model, enabled: true, schedule: schedule, emitHidden: true, keepEmitting: true)
    var iterator = try MTPSpeculativeTokenIterator(
      input: LMInput(tokens: MLXArray(tokens)), mainModel: onPlainSchedule ? boundary : model, drafter: head,
      mainCache: cache, parameters: parameters, blockSize: depth + 1,
      components: NativeMTPGeneration.components(parameters: parameters, promptTokens: tokens.map(Int.init), mask: nil)
        .appendingLogitProcessor { recorder })
    probe.promptEnded(cache: cache)
    var emitted: [Int] = []
    while let token = iterator.next() { emitted.append(token) }
    let telemetry = iterator.speculativeDecodingTelemetry
    return Arm(record: probe.end(), tokens: emitted, drafted: telemetry?.draftTokenCount ?? 0,
      accepted: telemetry?.acceptedDraftTokenCount ?? 0, passthrough: iterator.passthroughReason)
  }

  static func equalLayers(_ left: Arm, _ right: Arm) -> Int {
    zip(left.record.layerDigests, right.record.layerDigests).filter { $0 == $1 }.count
  }

  static func equalRows(_ left: Arm, _ right: Arm) -> Int {
    let rows = min(left.record.rows.count, right.record.rows.count)
    return (0 ..< rows).first { left.record.rows[$0].digest != right.record.rows[$0].digest } ?? rows
  }
}

@Suite(.serialized)
struct NativeMTPPlainScheduleRow2311Tests {
  init() { MetalLibraryAnchor.register }

  @Test func theFixtureScheduleCutsThePromptAndEndsWithAOneTokenForward() throws {
    try EnginePrefillChunk.$current.withValue(Row2311Fixture.step) {
      let model = try Row2311Fixture.model()
      let schedule = try #require(NativePromptSchedule.forModel(model, tokens: Row2311Fixture.promptLength))
      #expect(schedule.chunks.count >= 3)
      #expect(schedule.chunks.last == 1)
      #expect(schedule.tokens == Row2311Fixture.promptLength)
    }
  }

  @Test func plainDecodingRepeatsItselfBitForBit() throws {
    try EnginePrefillChunk.$current.withValue(Row2311Fixture.step) {
      let model = try Row2311Fixture.model()
      let first = try Row2311Fixture.plain(model, maxTokens: 24)
      let second = try Row2311Fixture.plain(model, maxTokens: 24)
      #expect(first.record.layerDigests.count == 4)
      #expect(Row2311Fixture.equalLayers(first, second) == 4)
      #expect(Row2311Fixture.equalRows(first, second) == first.record.rows.count)
      #expect(first.tokens == second.tokens)
    }
  }

  /// The contract: on plain decoding's schedule the MTP route leaves plain decoding's cache at the
  /// prompt's end and samples from plain decoding's logits rows, at every depth.
  @Test func mtpOnThePlainScheduleStartsFromPlainDecodingsCacheAndSamplesItsRows() throws {
    try EnginePrefillChunk.$current.withValue(Row2311Fixture.step) {
      let model = try Row2311Fixture.model()
      let head = try Row2311Fixture.head()
      let plain = try Row2311Fixture.plain(model, maxTokens: 40)
      #expect(plain.tokens.count == 40)
      for depth in 1 ... 3 {
        let drafted = try Row2311Fixture.mtp(model, head: head, depth: depth, maxTokens: 40, onPlainSchedule: true)
        #expect(drafted.passthrough == nil, "depth \(depth): the head must stay primed from the chunked prompt")
        #expect(drafted.drafted > 0, "depth \(depth)")
        #expect(drafted.record.layerOffsets == plain.record.layerOffsets, "depth \(depth)")
        #expect(Row2311Fixture.equalLayers(plain, drafted) == plain.record.layerDigests.count,
          "depth \(depth): prompt-end cache layers differ from plain decoding")
        #expect(drafted.record.rows.count >= 40, "depth \(depth)")
        #expect(Row2311Fixture.equalRows(plain, drafted) == min(plain.record.rows.count, drafted.record.rows.count),
          "depth \(depth): a sampled logits row differs from plain decoding")
        #expect(drafted.tokens == plain.tokens, "depth \(depth)")
      }
    }
  }

  /// The control that shows the probe discriminates: the route before row 2311 (one unchunked
  /// prompt forward) does not leave plain decoding's cache on this fixture.
  @Test func oneUnchunkedPromptForwardDoesNotLeavePlainDecodingsCache() throws {
    try EnginePrefillChunk.$current.withValue(Row2311Fixture.step) {
      let model = try Row2311Fixture.model()
      let head = try Row2311Fixture.head()
      let plain = try Row2311Fixture.plain(model, maxTokens: 8)
      let unchunked = try Row2311Fixture.mtp(model, head: head, depth: 3, maxTokens: 8, onPlainSchedule: false)
      let equal = Row2311Fixture.equalLayers(plain, unchunked)
      print("[row2311-schedule] unchunked prompt forward: \(equal) of \(plain.record.layerDigests.count) cache layers equal plain decoding;"
        + " \(Row2311Fixture.equalRows(plain, unchunked)) leading logits rows equal")
      #expect(equal < plain.record.layerDigests.count)
    }
  }

  /// An emitting forward that takes no checkpoint is the plain forward: same logits, same cache,
  /// for one token (the compiled decode step) and for a block.
  @Test func anEmittingForwardWithoutACheckpointIsThePlainForward() throws {
    let model = try Row2311Fixture.model()
    let prompt = Array(Row2311Fixture.prompt.prefix(40))
    func run(emit: Bool, tail: [Int32]) throws -> (logits: String, layers: [String], hiddenRows: Int) {
      let cache = try model.newCache(parameters: nil)
      _ = model(LMInput.Text(tokens: MLXArray(prompt)[.newAxis]), cache: cache, state: nil)
      eval(cache.flatMap(\.state))
      var state: LMOutput.State?
      if emit {
        var emitting = LMOutput.State()
        emitting[mtpEmitFlagKey] = true
        state = emitting
      }
      let output = model(LMInput.Text(tokens: MLXArray(tail)[.newAxis]), cache: cache, state: state)
      return (NativeRouteIdentityProbe.digest([output.logits]), cache.map { NativeRouteIdentityProbe.digest($0.state) },
        output.state?[mtpLastHiddenStatesKey]?.dim(1) ?? 0)
    }
    for tail in [[Int32(5)], [Int32(5), 9, 61, 2, 33, 17, 80, 44, 7, 12]] {
      let plain = try run(emit: false, tail: tail)
      let emitting = try run(emit: true, tail: tail)
      #expect(emitting.hiddenRows == tail.count)
      #expect(emitting.logits == plain.logits, "\(tail.count) rows")
      #expect(emitting.layers == plain.layers, "\(tail.count) rows")
    }
  }
}
