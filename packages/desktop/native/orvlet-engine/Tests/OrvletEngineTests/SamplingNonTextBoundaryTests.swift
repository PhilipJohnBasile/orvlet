// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX
import MLXLMCommon
import MLXNN
import Testing
@testable import OrvletEngine

/// Deliberately simple scores isolate adapter/state behavior from checkpoint numerics.
private final class NonTextBoundaryProbe: Module, LanguageModel {
  static let stateKey = LMOutput.Key<Int>("fixture.decode-step")
  let carriesState: Bool
  private(set) var preparedKinds: [String] = []
  private(set) var decodedStates: [Int] = []

  init(carriesState: Bool) { self.carriesState = carriesState; super.init() }

  func prepare(_ input: LMInput, cache: [KVCache], state: LMOutput.State?,
    prefill: PrefillParameters) throws -> PrepareResult {
    preparedKinds = [input.image == nil ? nil : "image", input.video == nil ? nil : "video",
      input.audio == nil ? nil : "audio", input.text.mask == nil ? nil : "mask"].compactMap { $0 }
    return .logits(output(step: 0))
  }

  func callAsFunction(_ input: LMInput.Text, cache: [KVCache]?, state: LMOutput.State?) -> LMOutput {
    let step = state?[Self.stateKey] ?? -1
    decodedStates.append(step)
    return output(step: step + 1)
  }

  private func output(step: Int) -> LMOutput {
    var state = LMOutput.State()
    state[Self.stateKey] = step
    return LMOutput(logits: MLXArray([Float(0), 10, 9, 8], [1, 1, 4]), state: carriesState ? state : nil)
  }

  func newCache(parameters: GenerateParameters?) throws -> [KVCache] { [] }
}

@Suite(.serialized) struct SamplingNonTextBoundaryTests {
  init() { MetalLibraryAnchor.register }

  private func run(_ input: LMInput, enabled: Bool, carriesState: Bool, penalty: Float) throws
    -> (tokens: [Int], boundary: NativePromptBoundary, model: NonTextBoundaryProbe) {
    let model = NonTextBoundaryProbe(carriesState: carriesState)
    let boundary = NativePromptBoundary(model, enabled: enabled)
    let parameters = GenerateParameters(maxTokens: 2, temperature: 0, frequencyPenalty: penalty)
    let pipeline = NativeSamplingPipeline(parameters: parameters, promptTokens: [1, 1, 1])
    var iterator = try TokenIterator(input: input, model: boundary, cache: [],
      parameters: pipeline.parameters, components: pipeline.components)
    var tokens: [Int] = []
    while let token = iterator.next() { tokens.append(token) }
    return (tokens, boundary, model)
  }

  @Test func carriedOpaqueStateKeepsProcessorsAndDecodeStateWithoutRetainingBoundary() throws {
    let input = LMInput(tokens: MLXArray([Int32(1), 1, 1]))
    let plain = try run(input, enabled: true, carriesState: true, penalty: 0)
    let penalized = try run(input, enabled: true, carriesState: true, penalty: 2)
    #expect(plain.tokens == [1, 1])
    #expect(penalized.tokens == [2, 3])
    #expect(penalized.model.decodedStates == [0, 1])
    #expect(penalized.boundary.captured == nil)
  }

  @Test func mediaAndMasksDelegatePreparationAndKeepFullPromptPenalties() throws {
    let text = LMInput.Text(tokens: MLXArray([Int32(1), 1, 1]))
    let samples: [(String, LMInput)] = [
      ("image", LMInput(text: text, image: .init(pixels: MLXArray.zeros([1, 2, 2, 3])))),
      ("video", LMInput(text: text, video: .init(pixels: MLXArray.zeros([1, 2, 2, 3])))),
      ("audio", LMInput(text: text, audio: .init(samples: MLXArray.zeros([8])))),
      ("mask", LMInput(tokens: text.tokens, mask: MLXArray([Int32(1), 1, 1]))),
    ]
    for (kind, input) in samples {
      let plain = try run(input, enabled: false, carriesState: true, penalty: 0)
      let penalized = try run(input, enabled: false, carriesState: true, penalty: 2)
      #expect(plain.tokens == [1, 1] && penalized.tokens == [2, 3])
      #expect(penalized.model.preparedKinds == [kind])
      #expect(penalized.model.decodedStates == [0, 1])
      #expect(penalized.boundary.captured == nil)
      #expect(penalized.boundary.promptForwardedTokens == 0, "Delegated preparation has no boundary-reuse claim")
    }
  }
}
