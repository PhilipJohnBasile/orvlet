// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import MLX
import MLXLMCommon

/// Keeps sampler history independent of the KV prefix reused by either native MLX iterator.
struct NativeSamplingPipeline {
  let parameters: GenerateParameters
  let components: GenerationComponents
  let sharedSort: NativeSharedSortProcessor?

  /// `components` with the shared-sort filter as the last processor (a no-op when it is not in use).
  func completing(_ components: GenerationComponents) -> GenerationComponents {
    guard let sharedSort else { return components }
    return components.appendingLogitProcessor { sharedSort }
  }

  /// `dry`: DRY sampling's settings and breaker tokens, when the request turned it on.
  /// `compiledChain`: run the penalties through the engine's compiled penalty stage
  /// (specs/orvlet-engine-compiled-graph-cache-row-1111.md); the sampler is always the pinned one.
  init(parameters: GenerateParameters, promptTokens: [Int], dry: (settings: NativeDRYSettings, breakers: Set<Int>)? = nil,
    compiledChain: Bool = false, sharedSort sharesSort: Bool = false) {
    var iteratorParameters = parameters
    // Two or more of top-p, min-p and top-k share one sort (row 2182); the library sampler then only draws. The caller adds
    // the processor last, after every constraint, with `completing`, because the library applies its filters after all processors.
    sharedSort = sharesSort ? NativeSharedSortProcessor.Filters(parameters).map { NativeSharedSortProcessor(filters: $0) } : nil
    if sharedSort != nil { iteratorParameters = NativeSharedSortProcessor.neutralized(iteratorParameters) }
    iteratorParameters.repetitionPenalty = nil
    iteratorParameters.presencePenalty = nil
    iteratorParameters.frequencyPenalty = nil
    self.parameters = iteratorParameters
    let penalties = EngineCompiledPenaltyStage.Settings(parameters)
    components = GenerationComponents(logitProcessorFactory: {
      var processors: [any LogitProcessor] = []
      if compiledChain {
        if !penalties.isEmpty { processors.append(EngineCompiledPenaltyStage(settings: penalties, promptTokens: promptTokens)) }
      } else if let processor = parameters.processor() {
        processors.append(FullPromptPenaltyProcessor(processor: processor, tokens: promptTokens))
      }
      if let dry { processors.append(DRYLogitProcessor(settings: dry.settings, breakers: dry.breakers, history: promptTokens)) }
      // The power policy's decode duty cycle (specs/orvlet-engine-power-and-diagnostics.md).
      processors.append(EnginePowerPacingProcessor())
      return ChainedLogitProcessor(processors: processors)
    })
  }
}

/// Supplies complete prompt history while the iterator prefills only a cached prompt's suffix.
struct FullPromptPenaltyProcessor: LogitProcessor {
  var processor: any LogitProcessor
  let tokens: [Int]
  mutating func prompt(_ prompt: MLXArray) { processor.prompt(MLXArray(tokens)) }
  func process(logits: MLXArray) -> MLXArray { processor.process(logits: logits) }
  mutating func didSample(token: MLXArray) { processor.didSample(token: token) }
  func copy() -> Self { .init(processor: processor.copy(), tokens: tokens) }
}
