// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLXLMCommon

/// Raw text delivery for a paired speculative iterator. MLXLMCommon's generic generateTokenTask
/// owns the token loop, cancellation and iterator finalization; this adapter only detokenizes its
/// target-verified tokens into the event shape consumed by NativeSpeculativeGeneration.
enum NativeSpeculativeRawTextTask {
  static func make<T: TokenIteratorProtocol>(promptTokenCount: Int, context: ModelContext, iterator: consuming T,
    qualificationIDs: NativeQualificationTokenIDs? = nil)
    -> (events: AsyncStream<Generation>, producer: Task<Void, Never>) {
    let (tokens, producer) = generateTokenTask(promptTokenCount: promptTokenCount,
      modelConfiguration: context.configuration, tokenizer: context.tokenizer, iterator: iterator)
    return adapt(tokens: tokens, producer: producer, tokenizer: context.tokenizer, qualificationIDs: qualificationIDs)
  }

  static func adapt(tokens: AsyncStream<TokenGeneration>, producer: Task<Void, Never>, tokenizer: Tokenizer,
    qualificationIDs: NativeQualificationTokenIDs? = nil)
    -> (events: AsyncStream<Generation>, producer: Task<Void, Never>) {
    let (events, continuation) = AsyncStream<Generation>.makeStream()
    let pump = Task {
      var detokenizer = NaiveStreamingDetokenizer(tokenizer: tokenizer)
      for await event in tokens {
        switch event {
        case .token(let id):
          qualificationIDs?.append(id)
          detokenizer.append(token: id)
          if let chunk = detokenizer.next(), !chunk.isEmpty { continuation.yield(.chunk(chunk)) }
        case .info(let info): continuation.yield(.info(info))
        }
      }
      continuation.finish()
    }
    continuation.onTermination = { _ in pump.cancel() }
    let joined = Task {
      await withTaskCancellationHandler { await producer.value; await pump.value } onCancel: { producer.cancel() }
    }
    return (events, joined)
  }
}
