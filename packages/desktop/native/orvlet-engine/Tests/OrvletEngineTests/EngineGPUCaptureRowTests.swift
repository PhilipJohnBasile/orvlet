// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Metal
import Testing

@testable import OrvletEngine

/// Row 1346: one request per capture, tied to its request id; cancellation, errors and an
/// unavailable switch stop or refuse capture (specs/orvlet-engine-power-and-diagnostics.md). Metal is
/// replaced by recording closures here; the real capture runs in EnginePowerModelTests and the
/// receipt's engine run.
@Suite(.serialized) struct EngineGPUCaptureRowTests {
  init() { MetalLibraryAnchor.register }

  private final class Calls: @unchecked Sendable {
    private let lock = NSLock()
    private var started: [URL] = []
    private var stopped: [URL] = []
    var failStart = false
    func start(_ url: URL) throws {
      try lock.withLock {
        if failStart { throw CoreFailure(code: "provider_failure", message: "refused") }
        started.append(url)
      }
      // Metal writes a bundle; stand in for it.
      try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false)
      try Data(repeating: 7, count: 4096).write(to: url.appendingPathComponent("capture"))
    }
    var stopDelay: TimeInterval = 0
    func stop(_ url: URL) throws {
      let delay = lock.withLock { stopDelay }
      // Metal's stopCapture writes the whole trace before it returns (seconds for a 1 GB trace).
      if delay > 0 { Thread.sleep(forTimeInterval: delay) }
      lock.withLock { stopped.append(url) }
    }
    var starts: [URL] { lock.withLock { started } }
    var stops: [URL] { lock.withLock { stopped } }
  }

  private final class Outcomes: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [EngineGPUCapture.Outcome] = []
    func append(_ value: EngineGPUCapture.Outcome) { lock.withLock { values.append(value) } }
    var all: [EngineGPUCapture.Outcome] { lock.withLock { values } }
  }

  private func folder() throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("gputrace-row1346-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
  }

  private final class Clock: @unchecked Sendable {
    private let lock = NSLock()
    private var seconds: Double = 1_800_000_000
    var now: Double { lock.withLock { seconds } }
    func advance(_ by: Double) { lock.withLock { seconds += by } }
  }

  private final class Flag: @unchecked Sendable {
    private let lock = NSLock()
    private var on = true
    var value: Bool { lock.withLock { on } }
    func set(_ value: Bool) { lock.withLock { on = value } }
  }

  /// The model host's actor, which runs a request's end.
  private actor Host {
    func finish(_ capture: EngineGPUCapture, _ id: UUID) -> Double {
      let started = Date()
      capture.requestFinished(id)
      return Date().timeIntervalSince(started)
    }
    func ping() -> Bool { true }
  }

  /// `onePerProcess: false` lets one instance stand in for several engine runs. The stop runs
  /// inline and the watchdog timer is off unless a test asks otherwise.
  private func makeCapture(_ calls: Calls, available: Bool = true, onePerProcess: Bool = false, clock: Clock? = nil,
    queued: Bool = false) -> (EngineGPUCapture, Outcomes) {
    let now: @Sendable () -> Double
    if let clock { now = { clock.now } } else { now = { 1_800_000_000 } }
    let capture = queued
      ? EngineGPUCapture(available: { available }, start: { try calls.start($0) },
        stop: { try calls.stop($0) }, now: now, onePerProcess: onePerProcess, watchdogInterval: nil)
      : EngineGPUCapture(available: { available }, start: { try calls.start($0) },
        stop: { try calls.stop($0) }, now: now, onePerProcess: onePerProcess, finishOn: { $0() }, watchdogInterval: nil)
    let outcomes = Outcomes()
    capture.onFinished { outcomes.append($0) }
    return (capture, outcomes)
  }

  @Test func exactlyTheNextRequestIsCapturedAndTiedToItsId() throws {
    let calls = Calls()
    let (capture, outcomes) = makeCapture(calls)
    let directory = try folder()
    defer { try? FileManager.default.removeItem(at: directory) }
    try capture.arm(directory: directory.path)
    #expect(capture.status(modelFormat: "mlx").armed)
    let request = UUID()
    capture.requestStarted(request)
    #expect(!capture.isArmed, "starting disarms")
    #expect(capture.status(modelFormat: "mlx").capturingRequestId == request.uuidString.lowercased())
    let other = UUID()
    capture.requestStarted(other)
    capture.requestFinished(other)
    #expect(calls.starts.count == 1 && outcomes.all.isEmpty, "a second request is not captured")
    capture.requestFinished(request)
    let outcome = try #require(outcomes.all.first)
    #expect(outcome.requestId == request.uuidString.lowercased() && outcome.error == nil)
    #expect(outcome.path == calls.starts.first?.path && outcome.path?.hasSuffix(".gputrace") == true)
    #expect(outcome.bytes == 4096 && outcome.startedAt == 1_800_000_000 && outcome.finishedAt == 1_800_000_000)
    #expect(calls.stops == calls.starts)
    let status = capture.status(modelFormat: "mlx")
    #expect(!status.armed && status.capturingRequestId == nil && status.last == outcome)
  }

  @Test func cancellingAnArmedCaptureDisarmsItAndCancellingARunningOneRemovesItsTraceAtTheRequestsEnd() throws {
    let calls = Calls()
    let (capture, outcomes) = makeCapture(calls)
    let directory = try folder()
    defer { try? FileManager.default.removeItem(at: directory) }
    #expect(!capture.cancel(), "nothing to cancel")
    try capture.arm(directory: directory.path)
    #expect(capture.cancel())
    #expect(!capture.isArmed && outcomes.all.last?.error?.contains("before a request ran") == true)
    capture.requestStarted(UUID())
    #expect(calls.starts.isEmpty, "a disarmed capture records nothing")

    try capture.arm(directory: directory.path)
    let request = UUID()
    capture.requestStarted(request)
    let trace = try #require(calls.starts.first)
    #expect(FileManager.default.fileExists(atPath: trace.path))
    let before = outcomes.all.count
    #expect(capture.cancel())
    #expect(!capture.cancel(), "a cancel already pending has nothing more to cancel")
    // Metal's capture layer is never stopped while the request may still commit GPU work.
    #expect(calls.stops.isEmpty && FileManager.default.fileExists(atPath: trace.path), "the stop waits for the request's end")
    #expect(outcomes.all.count == before)
    #expect(throws: CoreFailure.self) { try capture.arm(directory: directory.path) }
    capture.requestFinished(request)
    #expect(calls.stops == [trace] && !FileManager.default.fileExists(atPath: trace.path), "the partial trace is removed")
    let cancelled = try #require(outcomes.all.last)
    #expect(cancelled.requestId == request.uuidString.lowercased() && cancelled.path == nil)
    #expect(cancelled.error?.contains("partial trace was removed") == true)
    #expect(outcomes.all.count == before + 1)
    capture.requestFinished(request)
    #expect(outcomes.all.count == before + 1, "the request's end has nothing left to stop")

    // The next capture is a normal one, not cancelled.
    try capture.arm(directory: directory.path)
    let next = UUID()
    capture.requestStarted(next)
    capture.requestFinished(next)
    #expect(outcomes.all.last?.error == nil && outcomes.all.last?.path != nil)
  }

  @Test func oneCaptureStartsPerEngineProcess() throws {
    let calls = Calls()
    let (capture, outcomes) = makeCapture(calls, onePerProcess: true)
    let directory = try folder()
    defer { try? FileManager.default.removeItem(at: directory) }
    // Arming and cancelling before a request ran spends nothing.
    try capture.arm(directory: directory.path)
    #expect(capture.cancel())
    #expect(capture.status(modelFormat: "mlx").restartRequired == nil)
    try capture.arm(directory: directory.path)
    let request = UUID()
    capture.requestStarted(request)
    #expect(capture.status(modelFormat: "mlx").restartRequired == true)
    capture.requestFinished(request)
    #expect(outcomes.all.last?.path != nil)
    let status = capture.status(modelFormat: "mlx")
    #expect(status.available && status.restartRequired == true && !status.armed)
    #expect {
      try capture.arm(directory: directory.path)
    } throws: { error in
      (error as? CoreFailure)?.code == "unavailable_capability"
        && (error as? CoreFailure)?.message.contains("stop and start the Orvlet Engine") == true
    }
    capture.requestStarted(UUID())
    #expect(calls.starts.count == 1, "no second capture starts in the same process")
  }

  @Test func aGGUFRequestIsRefusedBeforeMetalStartsAndDoesNotSpendTheCapture() throws {
    let calls = Calls()
    let (capture, outcomes) = makeCapture(calls, onePerProcess: true)
    let directory = try folder()
    defer { try? FileManager.default.removeItem(at: directory) }
    try capture.arm(directory: directory.path)
    let request = UUID()
    capture.requestStarted(request, gguf: true)
    #expect(calls.starts.isEmpty, "Metal capture never starts for a llama.cpp request")
    #expect(outcomes.all.last?.error?.contains("MLX models only") == true)
    #expect(outcomes.all.last?.requestId == request.uuidString.lowercased())
    let status = capture.status(modelFormat: "gguf")
    #expect(!status.armed && status.capturingRequestId == nil && status.restartRequired == nil)
    // The engine run's one capture is still available for an MLX request.
    try capture.arm(directory: directory.path)
    let next = UUID()
    capture.requestStarted(next)
    capture.requestFinished(next)
    #expect(outcomes.all.last?.path != nil && calls.starts.count == 1)
  }

  @Test func aCancelledCaptureStillNeedsARestartAndSaysSoAccurately() throws {
    let calls = Calls()
    let (capture, _) = makeCapture(calls, onePerProcess: true)
    let directory = try folder()
    defer { try? FileManager.default.removeItem(at: directory) }
    try capture.arm(directory: directory.path)
    let request = UUID()
    capture.requestStarted(request)
    #expect(capture.cancel())
    capture.requestFinished(request)
    #expect {
      try capture.arm(directory: directory.path)
    } throws: { error in
      let message = (error as? CoreFailure)?.message ?? ""
      return message.contains("already started a GPU capture (kept or cancelled)") && !message.contains("recorded")
    }
  }

  @Test func refusalsAndErrorsNeverLeaveACaptureRunning() throws {
    let calls = Calls()
    let (unavailable, _) = makeCapture(calls, available: false)
    let directory = try folder()
    defer { try? FileManager.default.removeItem(at: directory) }
    #expect(throws: CoreFailure.self) { try unavailable.arm(directory: directory.path) }
    #expect(!unavailable.status(modelFormat: nil).available)

    let (capture, outcomes) = makeCapture(calls)
    #expect(throws: CoreFailure.self) { try capture.arm(directory: "relative/folder") }
    #expect(throws: CoreFailure.self) { try capture.arm(directory: directory.appendingPathComponent("missing").path) }
    calls.failStart = true
    try capture.arm(directory: directory.path)
    let request = UUID()
    capture.requestStarted(request)
    #expect(outcomes.all.last?.error?.contains("could not start") == true)
    #expect(outcomes.all.last?.requestId == request.uuidString.lowercased())
    #expect(capture.status(modelFormat: "mlx").capturingRequestId == nil && !capture.isArmed)
    calls.failStart = false

    try capture.arm(directory: directory.path)
    capture.requestStarted(UUID())
    #expect(throws: CoreFailure.self) { try capture.arm(directory: directory.path) }
    capture.refuseGGUF()
    #expect(outcomes.all.last?.error?.contains("MLX models only") == true)
    #expect(try FileManager.default.contentsOfDirectory(atPath: directory.path).isEmpty, "the GGUF trace is removed")
    #expect(capture.status(modelFormat: "gguf").modelSupported == false)
    #expect(capture.status(modelFormat: "mlx").modelSupported == true)
    #expect(capture.status(modelFormat: nil).modelSupported == nil)
  }

  /// Row 1346 fourth pass: with a 1–1.7B model, Metal's stop (which writes a ~1.1 GB trace) ran on
  /// the model host's actor and held it for longer than Main's 5 s monitor timeout; the Engine page
  /// stopped polling and showed "Capturing" forever. The request's end now returns at once, the
  /// monitor keeps showing the capture until its outcome exists, and the outcome then arrives.
  @Test func theRequestsEndNeverWaitsForMetalToWriteTheTrace() async throws {
    let calls = Calls()
    calls.stopDelay = 1.5
    let (capture, outcomes) = makeCapture(calls, queued: true)
    let directory = try folder()
    defer { try? FileManager.default.removeItem(at: directory) }
    try capture.arm(directory: directory.path)
    let request = UUID()
    capture.requestStarted(request)
    let host = Host()
    let finishing = Task { await host.finish(capture, request) }
    let pinged = Date()
    #expect(await host.ping())
    let pingSeconds = Date().timeIntervalSince(pinged)
    let finishSeconds = await finishing.value
    #expect(finishSeconds < 0.5, "the request's end returned after \(finishSeconds) s")
    #expect(pingSeconds < 0.5, "the host's actor answered after \(pingSeconds) s")
    // While Metal writes, the monitor still names the captured request and nothing is reported yet.
    #expect(capture.status(modelFormat: "mlx").capturingRequestId == request.uuidString.lowercased())
    #expect(outcomes.all.isEmpty && !capture.cancel(), "a capture whose request ended has nothing to cancel")
    let deadline = Date().addingTimeInterval(10)
    while outcomes.all.isEmpty, Date() < deadline { try await Task.sleep(nanoseconds: 50_000_000) }
    let outcome = try #require(outcomes.all.first)
    #expect(outcome.error == nil && outcome.path?.hasSuffix(".gputrace") == true && outcome.requestId == request.uuidString.lowercased())
    let status = capture.status(modelFormat: "mlx")
    #expect(status.capturingRequestId == nil && status.last == outcome)
    capture.requestFinished(request)
    #expect(outcomes.all.count == 1, "a second end reports nothing")
  }

  @Test func theWatchdogEndsACaptureWhoseRequestIsGoneOrThatRunsTooLong() throws {
    let calls = Calls()
    let clock = Clock()
    let (capture, outcomes) = makeCapture(calls, clock: clock)
    let directory = try folder()
    defer { try? FileManager.default.removeItem(at: directory) }

    // The request's meter went away without its end being reported.
    try capture.arm(directory: directory.path)
    let alive = Flag()
    let gone = UUID()
    capture.requestStarted(gone, alive: { alive.value })
    capture.checkWatchdog()
    #expect(outcomes.all.isEmpty && calls.stops.isEmpty, "a live request inside the limit keeps recording")
    alive.set(false)
    capture.checkWatchdog()
    let ended = try #require(outcomes.all.last)
    #expect(ended.error == EngineGPUCapture.requestGoneError && ended.path == nil && ended.requestId == gone.uuidString.lowercased())
    let leftAfterGone = try FileManager.default.contentsOfDirectory(atPath: directory.path)
    #expect(calls.stops.count == 1 && leftAfterGone.isEmpty, "Metal is stopped and the partial trace removed")
    #expect(capture.status(modelFormat: "mlx").capturingRequestId == nil)
    capture.requestFinished(gone)
    #expect(outcomes.all.count == 1, "a late end reports nothing more")

    // A request that is still running but outlives the limit.
    try capture.arm(directory: directory.path)
    let slow = UUID()
    capture.requestStarted(slow)
    clock.advance(EngineGPUCapture.maximumCaptureSeconds - 1)
    capture.checkWatchdog()
    #expect(outcomes.all.count == 1)
    clock.advance(1)
    capture.checkWatchdog()
    #expect(outcomes.all.last?.error == EngineGPUCapture.timedOutError && outcomes.all.last?.requestId == slow.uuidString.lowercased())
    let leftAfterLimit = try FileManager.default.contentsOfDirectory(atPath: directory.path)
    #expect(calls.stops.count == 2 && leftAfterLimit.isEmpty)

    // A cancelled capture whose request is gone reports the cancellation.
    try capture.arm(directory: directory.path)
    let cancelledAlive = Flag()
    capture.requestStarted(UUID(), alive: { cancelledAlive.value })
    #expect(capture.cancel())
    cancelledAlive.set(false)
    capture.checkWatchdog()
    #expect(outcomes.all.last?.error?.contains("cancelled; its partial trace was removed") == true)
    #expect(capture.status(modelFormat: "mlx").capturingRequestId == nil)
  }

  @Test func theWatchdogTimerRunsWhileACaptureRecords() async throws {
    let calls = Calls()
    let capture = EngineGPUCapture(available: { true }, start: { try calls.start($0) }, stop: { try calls.stop($0) },
      onePerProcess: false, watchdogInterval: .milliseconds(50))
    let outcomes = Outcomes()
    capture.onFinished { outcomes.append($0) }
    let directory = try folder()
    defer { try? FileManager.default.removeItem(at: directory) }
    try capture.arm(directory: directory.path)
    let alive = Flag()
    capture.requestStarted(UUID(), alive: { alive.value })
    alive.set(false)
    let deadline = Date().addingTimeInterval(10)
    while outcomes.all.isEmpty, Date() < deadline { try await Task.sleep(nanoseconds: 50_000_000) }
    #expect(outcomes.all.first?.error == EngineGPUCapture.requestGoneError)
    #expect(capture.status(modelFormat: "mlx").capturingRequestId == nil)
  }

  @Test func availabilityFollowsTheLaunchSwitchAndMetal() {
    let metal = MTLCaptureManager.shared().supportsDestination(.gpuTraceDocument)
    print("MTL_CAPTURE_ENABLED=\(EngineGPUCapture.launchSwitch ? "1" : "unset"), Metal trace documents supported: \(metal)")
    #expect(EngineGPUCapture.enabled == (EngineGPUCapture.launchSwitch && metal))
    if !EngineGPUCapture.launchSwitch { #expect(!EngineControlExtras.capabilities.contains("gpu-capture")) }
    #expect(EngineControlExtras.capabilities.contains("bandwidth-reference"))
  }

  @Test func theCancelRequestTakesNoArgumentsAndReportsWhetherItCancelled() throws {
    let request = try EngineControl.parseRequest(Data(#"{"type":"request","id":"1","method":"gpuCaptureCancel"}"#.utf8))
    let result = try #require(try EngineControlExtras.handle(request) as? [String: Bool])
    #expect(result["cancelled"] == false)
    #expect(throws: CoreFailure.self) {
      _ = try EngineControlExtras.handle(try EngineControl.parseRequest(
        Data(#"{"type":"request","id":"2","method":"gpuCaptureCancel","params":{"directory":"/tmp"}}"#.utf8)))
    }
  }

  @Test func theMonitorReportsCaptureStatus() async throws {
    let monitor = EngineMonitor(log: EngineLog(directory: nil))
    let snapshot = await monitor.snapshot()
    let status = try #require(snapshot.gpuCapture)
    #expect(status.available == EngineGPUCapture.enabled && status.modelSupported == nil)
    let encoded = try JSONSerialization.jsonObject(with: try JSONEncoder().encode(snapshot)) as? [String: Any]
    #expect((encoded?["gpuCapture"] as? [String: Any])?["available"] as? Bool == EngineGPUCapture.enabled)
  }
}
