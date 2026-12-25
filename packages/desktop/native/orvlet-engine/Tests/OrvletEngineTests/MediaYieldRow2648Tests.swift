// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Testing
@testable import OrvletEngine

/// Chat keeps the turn while a media job runs (specs/orvlet-engine-images.md, row 2648): an image
/// generation hands the engine turn to a request already waiting at a denoising step.
@Suite(.serialized) struct MediaYieldRow2648Tests {
  private actor Flag {
    private(set) var raised = false
    func raise() { raised = true }
  }

  @Test func anImageTurnYieldsToAWaitingChatRequest() async throws {
    var options = EngineOptions()
    options.home = "/nonexistent"
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    try await host.beginImageTurn()
    let entered = Flag()
    let started = ContinuousClock.now
    let chat = Task {
      try await host.acquire()
      await entered.raise()
      await host.release()
    }
    for _ in 0..<2_000 {
      if await host.queuedTurnWaitersForTesting() > 0 { break }
      await Task.yield()
    }
    #expect(await host.queuedTurnWaitersForTesting() == 1)
    await host.yieldMediaTurnToWaitingRequest()
    #expect(await entered.raised)
    #expect(ContinuousClock.now - started < .seconds(2))
    await host.endImageTurn(counted: false)
    try await chat.value
  }

  @Test func anImageTurnWithoutAWaiterKeepsTheTurn() async throws {
    var options = EngineOptions()
    options.home = "/nonexistent"
    let host = EngineModelHost(governor: EngineGovernor(observeSystem: false), options: options)
    try await host.beginImageTurn()
    let started = ContinuousClock.now
    await host.yieldMediaTurnToWaitingRequest()
    #expect(ContinuousClock.now - started < .milliseconds(500))
    #expect(await host.mediaGenerationActive())
    await host.endImageTurn(counted: false)
    #expect(!(await host.mediaGenerationActive()))
  }
}
