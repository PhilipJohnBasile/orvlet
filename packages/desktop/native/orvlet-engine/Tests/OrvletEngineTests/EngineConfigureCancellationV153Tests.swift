// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

@Suite struct EngineConfigureCancellationV153Tests {
  @Test func cancellingQueuedConfigureRemovesItsTurnWaiterBeforeMutation() async throws {
    let governor = EngineGovernor(observeSystem: false)
    let host = EngineModelHost(governor: governor, options: EngineOptions())
    let originalWiredBudget = governor.wiredBudgetBytes
    try await host.acquire()

    var next = EngineOptions()
    next.wiredLimitBytes = EngineMLXMemoryControlsV153Row1186.minimumConfiguredLimitBytes
    let operation = EngineConfigureOperation(requestID: "configure-queued")
    let configure = Task {
      do {
        try await host.configure(next, request: operation)
        operation.finish(.completed(operation.requestID, status: await host.status()))
      } catch {
        operation.finish(operation.outcomeForFailure(error))
      }
    }
    operation.attach(configure)

    var waiterCount = 0
    for _ in 0..<1_000 {
      waiterCount = await host.queuedTurnWaitersForTesting()
      if waiterCount == 1 { break }
      await Task.yield()
    }
    #expect(waiterCount == 1, "configure should wait behind the held model turn")

    let outcome = await operation.cancelAndWait()
    #expect(outcome.state == .cancelled)
    #expect(outcome.mutationApplied == false)
    await configure.value

    #expect(await host.queuedTurnWaitersForTesting() == 0)
    #expect(await host.options.wiredLimitBytes == nil)
    #expect(governor.wiredBudgetBytes == originalWiredBudget)
    await host.release()
  }

  @Test func configureRequestIDParsesOnCancellationControlMethods() throws {
    for method in ["cancelConfigure", "ackConfigureOutcome"] {
      let request = try EngineControl.parseRequest(Data(
        #"{"type":"request","id":"control-1","method":"\#(method)","params":{"configureRequestId":"configure-1"}}"#.utf8))
      #expect(request.params?.configureRequestId == "configure-1")
    }
  }

  @Test func unknownConfigureOutcomeEncodesExplicitNullMutationState() throws {
    let bytes = try JSONEncoder().encode(EngineConfigureOutcome.unknown("missing"))
    let object = try #require(try JSONSerialization.jsonObject(with: bytes) as? [String: Any])
    #expect(object["configureRequestId"] as? String == "missing")
    #expect(object["state"] as? String == "unknown")
    #expect(object["mutationApplied"] is NSNull)
  }

  @Test func acknowledgementOnlyRemovesFinishedConfigureOutcomes() async throws {
    let registry = EngineConfigureRequestRegistry()
    let operation = try #require(registry.begin(requestID: "configure-ack"))

    #expect(!registry.acknowledge(requestID: operation.requestID))
    operation.finish(.cancelled(operation.requestID))
    #expect(registry.acknowledge(requestID: operation.requestID))
    #expect(await registry.cancel(requestID: operation.requestID).state == .unknown)
  }
}
