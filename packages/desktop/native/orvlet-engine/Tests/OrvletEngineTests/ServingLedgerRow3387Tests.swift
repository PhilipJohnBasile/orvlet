// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure-CPU Swift unit tests (zero Metal/GPU execution) for rows 3387
// (ServingMemoryLedger, sampling clamp, checkpoint suggestions) and 3383
// (reasoning-floor translation), mirroring the shared TypeScript
// reference in
// `packages/shared/src/wave-a/concurrency-ledger-and-floor-translation.ts`.

import Foundation
import Testing
@testable import OrvletEngine

@Suite(.serialized)
struct ServingLedgerRow3387Tests {

  @Test func ledgerAdmitsWithinCapacityAndFinishes() throws {
    let ledger = try ServingMemoryLedger3387(capacityBytes: 1000)
    let first = TurnRequest3387(id: "a", engine: "e1", model: "m1", weights: 400, working: 100)
    _ = try ledger.enqueue(first)
    let admitted = try #require(ledger.admitNext())
    #expect(admitted.lease.id == "a")
    #expect(ledger.usedBytes == 500)
    #expect(ledger.finish(admitted.lease))
    #expect(!ledger.finish(admitted.lease))
    #expect(ledger.usedBytes == 400)
  }

  @Test func ledgerEvictsIdleResidentForConflictingModel() throws {
    let ledger = try ServingMemoryLedger3387(capacityBytes: 1000)
    _ = try ledger.enqueue(TurnRequest3387(id: "a", engine: "e1", model: "m1", weights: 600, working: 100))
    let first = try #require(ledger.admitNext())
    #expect(ledger.finish(first.lease))
    _ = try ledger.enqueue(TurnRequest3387(id: "b", engine: "e1", model: "m2", weights: 600, working: 100))
    let second = try #require(ledger.admitNext())
    #expect(second.evicted.map(\.engine) == ["e1"])
    #expect(ledger.usedBytes == 700)
  }

  @Test func ledgerRejectsDuplicatesAndOversizedTurns() throws {
    let ledger = try ServingMemoryLedger3387(capacityBytes: 1000)
    _ = try ledger.enqueue(TurnRequest3387(id: "a", engine: "e1", model: "m1", weights: 400, working: 100))
    #expect(throws: CoreFailure.self) {
      _ = try ledger.enqueue(TurnRequest3387(id: "a", engine: "e1", model: "m1", weights: 400, working: 100))
    }
    #expect(throws: CoreFailure.self) {
      _ = try ledger.enqueue(TurnRequest3387(id: "b", engine: "e1", model: "m1", weights: 950, working: 100))
    }
  }

  @Test func mediaReadinessGatesDispatch() throws {
    let ledger = try ServingMemoryLedger3387(capacityBytes: 1000)
    _ = try ledger.enqueue(TurnRequest3387(id: "a", engine: "e1", model: "m1", weights: 400, working: 100, media: .image))
    let admitted = try #require(ledger.admitNext())
    #expect(!ledger.canDispatch(admitted.lease))
    try ledger.markMediaReady(admitted.lease)
    #expect(ledger.canDispatch(admitted.lease))
  }

  @Test func samplingClampAndCheckpointSuggestions() throws {
    let clamped = try clampSampling3387(topK: 999, topP: 1.5, temperature: -1, vocabSize: 100)
    #expect(clamped.topK == 100 && clamped.topP == 1 && clamped.temperature == 0)
    let suggestions = try smallerModelSuggestions3387(
      requested: .init(id: "big", bytes: 5000), availableBytes: 1000,
      catalog: [.init(id: "small", bytes: 800), .init(id: "tiny", bytes: 200), .init(id: "big", bytes: 5000)])
    #expect(suggestions.map(\.id) == ["small", "tiny"])
    #expect(try smallerModelSuggestions3387(
      requested: .init(id: "big", bytes: 500), availableBytes: 1000,
      catalog: [.init(id: "small", bytes: 800)]).isEmpty)
    #expect(try localModelConflicts3387(resident: "m1", requested: "m2"))
    #expect(!(try localModelConflicts3387(resident: nil, requested: "m2")))
  }

  @Test func reasoningFloorFloorsAllContainersWhenDisabled() throws {
    let payload: [String: Any] = [
      "model": "m1",
      "chat_template_kwargs": ["enable_thinking": false, "other": 1],
      "extra_body": ["chat_template_kwargs": ["enable_thinking": true]],
    ]
    let floored = try translateReasoningFloor3383(payload)
    #expect(floored["reasoning_effort"] as? String == "none")
    #expect((floored["chat_template_kwargs"] as? [String: Any])?["enable_thinking"] as? Bool == false)
    #expect((floored["chat_template_kwargs"] as? [String: Any])?["reasoning_effort"] as? String == "none")
    let extra = floored["extra_body"] as? [String: Any]
    #expect(extra?["reasoning_effort"] as? String == "none")
    #expect((extra?["chat_template_kwargs"] as? [String: Any])?["enable_thinking"] as? Bool == false)
    let untouched = try translateReasoningFloor3383(["model": "m1"])
    #expect(untouched["reasoning_effort"] == nil)
    let auto = try translateReasoningFloor3383(["model": "m1"], autoNothink: true)
    #expect(auto["reasoning_effort"] as? String == "none")
  }
}
