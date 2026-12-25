// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import MLX
import Testing
@testable import OrvletEngine

/// Real-model acceptance for MLX continuous batching (rows 678 and 1120) and batch priorities
/// (row 1119), through EngineModelHost and the loaded engine: no fakes between the request and the
/// model. Set ORVLET_ENGINE_TEST_MODEL_HOME to a read-only model home that already contains
/// mlx-community/Qwen3-0.6B-4bit (and mlx-community/Qwen3-8B-4bit for the large throughput run,
/// with ORVLET_ENGINE_TEST_BATCH_LARGE=1). Nothing is downloaded. Measurements are printed as one
/// `[goal-batching]` JSON line per test for the receipts.
@Suite(.serialized) struct MLXBatchingGoalRealModelTests {
  init() { MetalLibraryAnchor.register }

  static let smallModel = "mlx-community/Qwen3-0.6B-4bit"
  static let largeModel = "mlx-community/Qwen3-8B-4bit"
  static var home: String? { ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_MODEL_HOME"] }

  /// Four prompts of very different lengths that keep the model writing for the whole limit.
  static let prompts: [String] = [
    "Count from 1 to 400 in digits, separated by commas.",
    "Write a long story about a lighthouse keeper during a winter storm. "
      + String(repeating: "Describe the sea, the wind, the light and the people in great detail. ", count: 20),
    "List one hundred animals, one per line, with one fact about each.",
    String(repeating: "The committee reviewed the river survey, the bridge loads and the budget for the next year. ", count: 60)
      + "Summarize the text above in detail and then list ten questions a reader might ask about it.",
  ]

  private func makeHost(home: String, governor: EngineGovernor = EngineGovernor(observeSystem: false)) -> EngineModelHost {
    var options = EngineOptions()
    options.home = home
    options.idleUnloadSeconds = 0
    options.promptReuse = false
    return EngineModelHost(governor: governor, options: options)
  }

  private func modelID(_ host: EngineModelHost, _ repository: String) async -> String? {
    await host.models().first {
      $0.kind == "chat" && $0.format == "mlx" && ($0.id == repository || $0.id.hasPrefix(repository + "/"))
    }?.id
  }

  private func request(_ prompt: String, maxTokens: Int) -> LocalInferenceRequest {
    LocalInferenceRequest(messages: [.init(role: .user, content: prompt)], tools: [], toolChoice: .none,
      parallelTools: false, maxTokens: maxTokens, temperature: 0)
  }

  private static func seconds(_ duration: Duration) -> Double {
    Double(duration.components.seconds) + Double(duration.components.attoseconds) / 1e18
  }

  private static func receipt(_ name: String, _ values: [String: Any]) {
    var object = values
    object["test"] = name
    let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data()
    print("[goal-batching] " + String(decoding: data, as: UTF8.self))
  }

  private func waitForBatch(_ host: EngineModelHost, timeout: Duration = .seconds(60),
    _ predicate: (EngineBatchingStatus) -> Bool) async throws -> EngineBatchingStatus? {
    let deadline = ContinuousClock.now + timeout
    while ContinuousClock.now < deadline {
      if let status = await host.status().batching, predicate(status) { return status }
      try await Task.sleep(for: .milliseconds(5))
    }
    return nil
  }

  /// Serial references on a one-request load, then the same prompts at once on a `parallel: 4` load.
  private func throughputRun(repository: String, maxTokens: Int) async throws {
    guard let home = Self.home else {
      print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME with \(repository)")
      return
    }
    let host = makeHost(home: home)
    guard let model = await modelID(host, repository) else {
      print("skipped: \(repository) is not installed in ORVLET_ENGINE_TEST_MODEL_HOME")
      await host.shutdown()
      return
    }
    do {
      // One forward per prompt in both profiles (prompts stay under the 2048-token chunk), so the
      // greedy outputs must be identical.
      _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096), parallel: 1, prefillChunk: 2048))
      _ = try await host.complete(model: model, request: request("Say hello.", maxTokens: 4))
      var serial: [LocalChatCompletion] = []
      let serialStart = ContinuousClock.now
      for prompt in Self.prompts { serial.append(try await host.complete(model: model, request: request(prompt, maxTokens: maxTokens))) }
      let serialSeconds = Self.seconds(serialStart.duration(to: .now))

      let loaded = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096), parallel: 4, prefillChunk: 2048))
      #expect(loaded.batching?.slots == 4)
      _ = try await host.complete(model: model, request: request("Say hello.", maxTokens: 4))
      let before = try #require(await host.status().batching)
      let batchedStart = ContinuousClock.now
      let batched = try await withThrowingTaskGroup(of: (Int, LocalChatCompletion).self) { group in
        for (index, prompt) in Self.prompts.enumerated() {
          group.addTask { (index, try await host.complete(model: model, request: self.request(prompt, maxTokens: maxTokens))) }
        }
        var results = Array<LocalChatCompletion?>(repeating: nil, count: Self.prompts.count)
        for try await (index, result) in group { results[index] = result }
        return try results.map { try #require($0) }
      }
      let batchedSeconds = Self.seconds(batchedStart.duration(to: .now))
      let after = try #require(await host.status().batching)

      for index in Self.prompts.indices {
        #expect(batched[index].text == serial[index].text, "row \(index): batched greedy output equals serial decoding")
        #expect(batched[index].outputTokens == serial[index].outputTokens)
      }
      let outputTokens = serial.map(\.outputTokens).reduce(0, +)
      let steps = after.steps - before.steps
      let rows = (after.decodeRows ?? 0) - (before.decodeRows ?? 0)
      let serialRate = Double(outputTokens) / serialSeconds
      let batchedRate = Double(outputTokens) / batchedSeconds
      Self.receipt("throughput", [
        "model": repository, "requests": Self.prompts.count, "maxTokens": maxTokens,
        "promptTokens": serial.map(\.promptTokens), "outputTokens": outputTokens,
        "serialSeconds": serialSeconds, "batchedSeconds": batchedSeconds,
        "serialTokensPerSecond": serialRate, "batchedTokensPerSecond": batchedRate,
        "speedup": serialSeconds / batchedSeconds,
        "decodeSteps": steps, "sharedSteps": after.sharedSteps - before.sharedSteps,
        "meanRowsPerStep": steps > 0 ? Double(rows) / Double(steps) : 0, "peakRows": after.peak,
        "promptChunkForwards": (after.exclusiveForwards ?? 0) - (before.exclusiveForwards ?? 0),
        "identicalOutputs": zip(batched, serial).allSatisfy { $0.text == $1.text },
      ])
      #expect(after.sharedSteps > before.sharedSteps, "the batched run shared real model forwards")
      #expect(after.peak >= 2)
      #expect(batchedRate > serialRate, "batched decoding serves more tokens per second than one-at-a-time decoding")
      await host.shutdown()
    } catch {
      await host.shutdown()
      throw error
    }
  }

  @Test func smallModelBatchedOutputsEqualSerialAndThroughputIsMeasured() async throws {
    try await throughputRun(repository: Self.smallModel, maxTokens: 160)
  }

  @Test func largeModelBatchedOutputsEqualSerialAndThroughputIsMeasured() async throws {
    guard ProcessInfo.processInfo.environment["ORVLET_ENGINE_TEST_BATCH_LARGE"] == "1" else {
      print("skipped: set ORVLET_ENGINE_TEST_BATCH_LARGE=1 for the \(Self.largeModel) run")
      return
    }
    try await throughputRun(repository: Self.largeModel, maxTokens: 96)
  }

  /// A cancelled row ends alone; its siblings finish with serial-equal output, and every turn
  /// reservation and the row's cache memory are returned.
  @Test func cancellingOneRowReleasesItsAllocationOnly() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    let governor = EngineGovernor(observeSystem: false)
    let host = makeHost(home: home, governor: governor)
    guard let model = await modelID(host, Self.smallModel) else { print("skipped: model not installed"); await host.shutdown(); return }
    do {
      _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096), parallel: 1))
      let referenceB = try await host.complete(model: model, request: request(Self.prompts[0], maxTokens: 96))
      let referenceC = try await host.complete(model: model, request: request(Self.prompts[2], maxTokens: 64))

      _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096), parallel: 3))
      _ = try await host.complete(model: model, request: request("Say hello.", maxTokens: 4))
      Stream.gpu.synchronize()
      let reservedBaseline = governor.reservedBytes
      let activeBaseline = Memory.activeMemory

      let cancelled = try await host.stream(model: model, request: request(Self.prompts[1], maxTokens: 1_000))
      async let rowB = host.complete(model: model, request: request(Self.prompts[0], maxTokens: 96))
      async let rowC = host.complete(model: model, request: request(Self.prompts[2], maxTokens: 64))
      let shared = try #require(await waitForBatch(host) { $0.running >= 3 && $0.sharedSteps > 0 },
        "three rows share a real forward before the cancellation")
      let duringBatch = governor.reservedBytes
      cancelled.cancel()
      var cancelledError: Error?
      do { for try await _ in cancelled.events {} } catch { cancelledError = error }
      await cancelled.wait()
      #expect(cancelledError != nil, "the cancelled row ends with its own cancellation, not an answer")
      let (b, c) = try await (rowB, rowC)
      #expect(b.text == referenceB.text, "a sibling of the cancelled row keeps its serial-equal output")
      #expect(c.text == referenceC.text)
      let drained = try #require(await waitForBatch(host) { $0.running == 0 })
      Stream.gpu.synchronize()
      let reservedAfter = governor.reservedBytes
      let activeAfter = Memory.activeMemory
      Self.receipt("cancellation", [
        "model": Self.smallModel, "peakRowsAtCancel": shared.running,
        "reservedBaselineBytes": reservedBaseline, "reservedDuringBatchBytes": duringBatch,
        "reservedAfterBytes": reservedAfter, "mlxActiveBaselineBytes": activeBaseline,
        "mlxActiveAfterBytes": activeAfter, "sharedSteps": drained.sharedSteps,
      ])
      #expect(duringBatch > reservedBaseline, "each running row held its own reservation")
      #expect(reservedAfter == reservedBaseline, "every row's reservation was released, including the cancelled one")
      #expect(activeAfter <= activeBaseline + (64 << 20), "no row's key/value tensors outlived its request")
      await host.shutdown()
    } catch {
      await host.shutdown()
      throw error
    }
  }

  /// A long prompt is read one chunk at a time between the decode steps of a running row, so that
  /// row's stream keeps moving: its longest pause is bounded by about one chunk, not the prompt.
  @Test func aLongPromptDelaysARunningRowByAboutOneChunk() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    let host = makeHost(home: home)
    guard let model = await modelID(host, Self.smallModel) else { print("skipped: model not installed"); await host.shutdown(); return }
    do {
      _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(8192), parallel: 2, prefillChunk: 512))
      _ = try await host.complete(model: model, request: request("Say hello.", maxTokens: 4))
      let before = try #require(await host.status().batching)
      let streaming = try await host.stream(model: model, request: request(Self.prompts[0], maxTokens: 400))
      let clock = ContinuousClock()
      let started = clock.now
      let longPrompt = String(repeating: "The survey team measured the river depth at every bridge and wrote the results in a notebook. ", count: 330)
        + "What did the survey team measure?"
      var times: [Double] = []
      var longStart = 0.0
      let firstText = LockedBox<Double?>(nil)
      let longResult = LockedBox<LocalChatCompletion?>(nil)
      var longTask: Task<Void, Error>?
      for try await event in streaming.events {
        guard case .text = event else { continue }
        times.append(Self.seconds(started.duration(to: clock.now)))
        if times.count == 20 {
          longStart = Self.seconds(started.duration(to: clock.now))
          let longStream = try await host.stream(model: model, request: request(longPrompt, maxTokens: 8))
          longTask = Task {
            for try await longEvent in longStream.events {
              if case .text = longEvent, firstText.value == nil { firstText.value = Self.seconds(started.duration(to: clock.now)) }
              if case .completion(let completion) = longEvent { longResult.value = completion }
            }
          }
        }
      }
      await streaming.wait()
      try await longTask?.value
      let longFirstText = try #require(firstText.value)
      let result = try #require(longResult.value)
      let after = try #require(await host.status().batching)
      let window = times.filter { $0 >= longStart && $0 <= longFirstText }
      let gaps = zip(window.dropFirst(), window).map { $0 - $1 }
      let maxGap = gaps.max() ?? 0
      let prefill = longFirstText - longStart
      let chunks = (after.exclusiveForwards ?? 0) - (before.exclusiveForwards ?? 0)
      Self.receipt("bounded-latency", [
        "model": Self.smallModel, "longPromptTokens": result.promptTokens, "longPrefillSeconds": prefill,
        "promptChunkForwards": chunks, "runningRowDeltasDuringPrefill": window.count,
        "runningRowMaxGapSeconds": maxGap,
      ])
      #expect(result.promptTokens > 4_000)
      #expect(chunks >= result.promptTokens / 512, "the long prompt was read in separate chunk forwards")
      #expect(window.count >= 4, "the running row kept streaming while the long prompt was read")
      #expect(maxGap < prefill / 3, "the running row paused for about one chunk, not for the whole prompt")
      await host.shutdown()
    } catch {
      await host.shutdown()
      throw error
    }
  }

  /// Under a lowered memory limit a new row is refused before any model work; a running row is not
  /// disturbed, no reservation leaks, and the next row is admitted once memory is available again.
  @Test func memoryPressureRefusesANewRowWithoutLeaking() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    let governor = EngineGovernor(observeSystem: false)
    let host = makeHost(home: home, governor: governor)
    guard let model = await modelID(host, Self.smallModel) else { print("skipped: model not installed"); await host.shutdown(); return }
    do {
      _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096), parallel: 2))
      let reference = try await host.complete(model: model, request: request(Self.prompts[0], maxTokens: 64))
      let reservedBaseline = governor.reservedBytes
      async let running = host.complete(model: model, request: request(Self.prompts[0], maxTokens: 64))
      _ = try #require(await waitForBatch(host) { $0.running >= 1 && $0.steps > 0 })
      governor.configureWiredLimit(bytes: governor.reservedBytes + (1 << 20))
      var refusal: CoreFailure?
      do { _ = try await host.complete(model: model, request: request(Self.prompts[2], maxTokens: 32)) }
      catch let failure as CoreFailure { refusal = failure }
      let runningResult = try await running
      governor.configureWiredLimit(bytes: nil)
      _ = try #require(await waitForBatch(host) { $0.running == 0 })
      let reservedAfterRefusal = governor.reservedBytes
      let admitted = try await host.complete(model: model, request: request(Self.prompts[2], maxTokens: 32))
      Self.receipt("memory-pressure", [
        "model": Self.smallModel, "refusalCode": refusal?.code ?? "none",
        "reservedBaselineBytes": reservedBaseline, "reservedAfterRefusalBytes": reservedAfterRefusal,
        "admittedAfterRelief": admitted.outputTokens > 0,
      ])
      #expect(refusal?.code == "resource_pressure", "the new row is refused for memory, not run")
      #expect(runningResult.text == reference.text, "the running row is not disturbed by the refusal")
      #expect(reservedAfterRefusal == reservedBaseline, "the refused row left no reservation behind")
      #expect(admitted.outputTokens > 0)
      #expect(governor.reservedBytes == reservedBaseline)
      await host.shutdown()
    } catch {
      governor.configureWiredLimit(bytes: nil)
      await host.shutdown()
      throw error
    }
  }

  /// A load of another profile waits for the running batch to finish, then replaces the model; the
  /// rows finish with their own outputs and no row of the old profile survives the switch.
  @Test func aModelSwitchWaitsForTheBatchAndLeavesNoRowBehind() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    let governor = EngineGovernor(observeSystem: false)
    let host = makeHost(home: home, governor: governor)
    guard let model = await modelID(host, Self.smallModel) else { print("skipped: model not installed"); await host.shutdown(); return }
    do {
      _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096), parallel: 1))
      let referenceA = try await host.complete(model: model, request: request(Self.prompts[0], maxTokens: 96))
      let referenceB = try await host.complete(model: model, request: request(Self.prompts[2], maxTokens: 96))
      _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096), parallel: 2))
      async let rowA = host.complete(model: model, request: request(Self.prompts[0], maxTokens: 96))
      async let rowB = host.complete(model: model, request: request(Self.prompts[2], maxTokens: 96))
      _ = try #require(await waitForBatch(host) { $0.running >= 2 && $0.sharedSteps > 0 })
      let switched = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096), parallel: 1))
      let (a, b) = try await (rowA, rowB)
      #expect(a.text == referenceA.text && b.text == referenceB.text, "both rows finished before the switch, with their own outputs")
      #expect(switched.batching == nil, "the one-request profile replaced the batch profile")
      let after = try await host.complete(model: model, request: request(Self.prompts[0], maxTokens: 96))
      #expect(after.text == referenceA.text, "the reloaded model serves the same output")
      Self.receipt("model-switch", ["model": Self.smallModel, "batchingAfterSwitch": switched.batching == nil ? "none" : "present"])
      await host.shutdown()
    } catch {
      await host.shutdown()
      throw error
    }
  }

  /// Row 1119 on a real batch: background requests take at most `parallel - 1` slots, so an
  /// interactive turn joins a running batch at once; the waiting background request runs when a
  /// background slot frees; a cancelled waiter leaves the queue and the queue keeps moving.
  @Test func interactiveTurnsKeepABatchSlotFromBackgroundWork() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    let host = makeHost(home: home)
    guard let model = await modelID(host, Self.smallModel) else { print("skipped: model not installed"); await host.shutdown(); return }
    do {
      _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(4096), parallel: 2))
      let clock = ContinuousClock()
      let started = clock.now
      let elapsed: @Sendable () -> Double = { MLXBatchingGoalRealModelTests.seconds(started.duration(to: clock.now)) }
      let longBackground = Task {
        try await EngineRequestPriority.$current.withValue(.background) {
          let result = try await host.complete(model: model, request: self.request(Self.prompts[0], maxTokens: 300))
          return (result, elapsed())
        }
      }
      _ = try #require(await waitForBatch(host) { $0.running >= 1 && $0.steps > 0 })
      let secondBackground = Task {
        try await EngineRequestPriority.$current.withValue(.background) {
          let start = elapsed()
          let result = try await host.complete(model: model, request: self.request(Self.prompts[2], maxTokens: 16))
          return (result, start, elapsed())
        }
      }
      for _ in 0..<2_000 where await host.status().waitingBackground == 0 { try await Task.sleep(for: .milliseconds(5)) }
      let waitingBackground = await host.status().waitingBackground
      let cancelledWaiter = Task {
        try await EngineRequestPriority.$current.withValue(.background) {
          try await host.complete(model: model, request: self.request("Say one word.", maxTokens: 4))
        }
      }
      for _ in 0..<2_000 where await host.status().requestsWaiting < 2 { try await Task.sleep(for: .milliseconds(5)) }
      cancelledWaiter.cancel()
      var cancelledEarly = false
      do { _ = try await cancelledWaiter.value } catch { cancelledEarly = error is CancellationError }
      let interactiveStart = elapsed()
      let interactive = try await host.complete(model: model, request: request("Name the largest ocean. Answer with one word.", maxTokens: 8))
      let interactiveEnd = elapsed()
      let (background, backgroundEnd) = try await longBackground.value
      let (second, secondStart, secondEnd) = try await secondBackground.value
      Self.receipt("priority-batch-slot", [
        "model": Self.smallModel, "waitingBackgroundWhileSlotFree": waitingBackground,
        "interactiveSeconds": interactiveEnd - interactiveStart, "interactiveFinishedAt": interactiveEnd,
        "longBackgroundFinishedAt": backgroundEnd, "secondBackgroundQueuedAt": secondStart,
        "secondBackgroundFinishedAt": secondEnd, "cancelledWaiterEndedWithCancellation": cancelledEarly,
      ])
      #expect(waitingBackground == 1, "a second background request waits although a slot is free")
      #expect(cancelledEarly, "a cancelled waiter leaves the queue with its own cancellation")
      #expect(interactiveEnd < backgroundEnd, "the interactive turn joined the running batch and finished first")
      #expect(interactive.text.lowercased().contains("pacific"))
      #expect(background.outputTokens > 0 && second.outputTokens > 0, "the queue kept moving after the cancellation")
      #expect(secondEnd > backgroundEnd, "the second background request ran after a background slot freed")
      #expect(await host.status().requestsWaiting == 0)
      await host.shutdown()
    } catch {
      await host.shutdown()
      throw error
    }
  }

  /// Row 1119 starvation bound on a real one-at-a-time model: a background request waiting behind a
  /// steady stream of interactive requests is served once it has aged one class.
  @Test func aBackgroundRequestIsServedWithinTheAgingBound() async throws {
    guard let home = Self.home else { print("skipped: set ORVLET_ENGINE_TEST_MODEL_HOME"); return }
    let host = makeHost(home: home)
    guard let model = await modelID(host, Self.smallModel) else { print("skipped: model not installed"); await host.shutdown(); return }
    do {
      _ = try await host.load(model, profile: NativeLoadProfile(context: .tokens(2048)))
      let aging = 2.0
      await host.configureTurnsForTesting(sharedCapacity: 1, agingSeconds: aging)
      let clock = ContinuousClock()
      let started = clock.now
      let elapsed: @Sendable () -> Double = { MLXBatchingGoalRealModelTests.seconds(started.duration(to: clock.now)) }
      let stop = LockedBox(false)
      // Four interactive clients keep the queue full for the whole test.
      let interactive = (0..<4).map { _ in
        Task {
          var served = 0
          while !stop.value {
            _ = try await host.complete(model: model, request: self.request("Count from 1 to 30.", maxTokens: 24))
            served += 1
          }
          return served
        }
      }
      try await Task.sleep(for: .milliseconds(500))
      let queuedAt = elapsed()
      let background = try await EngineRequestPriority.$current.withValue(.background) {
        try await host.complete(model: model, request: request("Say one word.", maxTokens: 4))
      }
      let servedAt = elapsed()
      stop.value = true
      var interactiveServed = 0
      for task in interactive { interactiveServed += try await task.value }
      let waited = servedAt - queuedAt
      Self.receipt("priority-aging", [
        "model": Self.smallModel, "agingSeconds": aging, "backgroundWaitSeconds": waited,
        "interactiveServed": interactiveServed,
      ])
      #expect(background.outputTokens > 0)
      #expect(waited >= aging * 0.5, "the background request did wait behind interactive work")
      #expect(waited < aging * 2 + 5, "the background request was served within the aging bound")
      await host.shutdown()
    } catch {
      await host.shutdown()
      throw error
    }
  }
}
