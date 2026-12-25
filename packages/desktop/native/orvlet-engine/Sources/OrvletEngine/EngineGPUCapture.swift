// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import Metal
import MLX

/// Metal GPU trace capture of one request (specs/orvlet-engine-power-and-diagnostics.md, row 1346).
/// Developer only: it works only when Main started the engine with `MTL_CAPTURE_ENABLED=1` and Metal
/// can write a GPU trace document. It records the next request that runs a model into a `.gputrace`
/// in the folder the user chose, tied to that request's id.
final class EngineGPUCapture: @unchecked Sendable {
  static let shared = EngineGPUCapture()

  /// Metal honors programmatic capture only when this was set at launch.
  static var launchSwitch: Bool { ProcessInfo.processInfo.environment["MTL_CAPTURE_ENABLED"] == "1" }
  /// The launch switch is set and Metal says it can write a trace document.
  static var enabled: Bool {
    launchSwitch && MTLCaptureManager.shared().supportsDestination(.gpuTraceDocument)
  }
  static let minimumFreeBytes: Int64 = 16 * 1_000_000_000
  static let ggufRefusal =
    "GPU capture records MLX models only: a llama.cpp trace of one request can exceed tens of gigabytes. Load an MLX model and capture again."

  struct Outcome: Codable, Sendable, Equatable {
    var path: String?
    var error: String?
    /// The captured request's id: the same id as its row in the monitor's recent requests.
    var requestId: String? = nil
    /// Unix seconds.
    var startedAt: Double? = nil
    var finishedAt: Double? = nil
    /// The trace's size on disk.
    var bytes: UInt64? = nil
  }

  /// What the Engine page shows (`monitor` → `gpuCapture`).
  struct Status: Codable, Sendable, Equatable {
    let available: Bool
    let armed: Bool
    let capturingRequestId: String?
    /// False while a GGUF model is the loaded model; nil when no model is loaded.
    let modelSupported: Bool?
    let last: Outcome?
    /// A capture already started in this engine process; the next one needs an engine restart.
    var restartRequired: Bool? = nil
  }

  /// The longest a capture may record before the watchdog ends it (a captured request that never
  /// reports its end must not leave the capture, and its partial trace, running forever).
  static let maximumCaptureSeconds: Double = 15 * 60
  static let timedOutError =
    "The captured request did not finish within 15 minutes, so the capture was stopped and its partial trace removed."
  static let requestGoneError =
    "The captured request ended without reporting its end, so the capture was stopped and its partial trace removed."

  private typealias Active = (request: UUID, path: URL, startedAt: Double, alive: @Sendable () -> Bool)

  private let lock = NSLock()
  private var armedDirectory: URL?
  /// The running capture. It stays set until Metal has stopped and the outcome is reported, so the
  /// monitor keeps showing the request as capturing while the trace is written.
  private var active: Active?
  /// The running capture has been taken by its request's end (or the watchdog); its stop is queued.
  private var finishing = false
  /// A running capture the user cancelled. Metal's capture layer must not be stopped while the
  /// request's thread may still be committing command buffers (stopping it from the control thread
  /// crashed the engine inside GPUToolsCapture), so the stop and removal wait for the request's end.
  private var cancelRequested = false
  /// Metal's capture layer (GPUToolsCapture) crashes on the first command-buffer commit of a second
  /// capture in one process: its residency-set tracker walks MLX's wired residency set, which
  /// changed since the first capture (row 1346 receipt run, EXC_BAD_ACCESS in
  /// GTResourceTrackerUsingResource). One capture per engine process; a restart allows the next.
  private let onePerProcess: Bool
  private var spent = false
  private var lastOutcome: Outcome?
  private var listener: (@Sendable (Outcome) -> Void)?
  private let isAvailable: @Sendable () -> Bool
  private let start: @Sendable (URL) throws -> Void
  private let stop: @Sendable (URL) throws -> Void
  private let now: @Sendable () -> Double
  /// Runs a capture's stop, trace check and report. Metal's stopCapture writes the whole trace
  /// (seconds for a 1 GB trace) and the request's end runs on the model host's actor, so the stop
  /// must not run there: it blocked the actor, the monitor's status read timed out, and the
  /// Engine page stopped polling with the capture still shown as running (row 1346 fourth pass).
  private let finishOn: @Sendable (@escaping @Sendable () -> Void) -> Void
  private let maximumSeconds: Double
  private var watchdog: DispatchSourceTimer?
  private let watchdogInterval: DispatchTimeInterval?
  private static let queue = DispatchQueue(label: "orvlet-engine.gpu-capture", qos: .utility)

  init(
    available: @escaping @Sendable () -> Bool = { EngineGPUCapture.enabled },
    start: @escaping @Sendable (URL) throws -> Void = { url in try withError { GPU.startCapture(url: url) } },
    stop: @escaping @Sendable (URL) throws -> Void = { url in try withError { GPU.stopCapture(url: url) } },
    now: @escaping @Sendable () -> Double = { Date().timeIntervalSince1970 },
    onePerProcess: Bool = true,
    finishOn: @escaping @Sendable (@escaping @Sendable () -> Void) -> Void = { work in EngineGPUCapture.queue.async(execute: work) },
    maximumSeconds: Double = EngineGPUCapture.maximumCaptureSeconds,
    watchdogInterval: DispatchTimeInterval? = .seconds(2)
  ) {
    isAvailable = available
    self.onePerProcess = onePerProcess
    self.start = start
    self.stop = stop
    self.now = now
    self.finishOn = finishOn
    self.maximumSeconds = maximumSeconds
    self.watchdogInterval = watchdogInterval
  }

  func onFinished(_ listener: @escaping @Sendable (Outcome) -> Void) { lock.withLock { self.listener = listener } }

  var isArmed: Bool { lock.withLock { armedDirectory != nil } }

  func status(modelFormat: String?) -> Status {
    let available = isAvailable()
    return lock.withLock {
      Status(available: available, armed: armedDirectory != nil,
        capturingRequestId: active.map { Self.requestID($0.request) },
        modelSupported: modelFormat.map { $0.lowercased() != "gguf" }, last: lastOutcome,
        restartRequired: spent ? true : nil)
    }
  }

  static func requestID(_ id: UUID) -> String { id.uuidString.lowercased() }

  /// Arms one capture into `directory` (an existing folder).
  func arm(directory: String) throws {
    guard isAvailable() else {
      throw CoreFailure(code: "unavailable_capability",
        message: "Metal GPU capture is off. Turn on Allow GPU capture in Settings → Model library → Engine; it takes effect the next time the Orvlet Engine starts.")
    }
    var isDirectory: ObjCBool = false
    guard directory.hasPrefix("/"), FileManager.default.fileExists(atPath: directory, isDirectory: &isDirectory), isDirectory.boolValue else {
      throw CoreFailure(code: "invalid_input", message: "Choose an existing folder for the GPU trace.")
    }
    try lock.withLock {
      guard !spent else {
        throw CoreFailure(code: "unavailable_capability",
          message: "This Orvlet Engine run already started a GPU capture (kept or cancelled). Metal can crash on a second capture in the same process, so stop and start the Orvlet Engine to capture again.")
      }
      guard active == nil else {
        throw CoreFailure(code: "busy", message: "A GPU capture is already recording a request. Wait for it to finish or cancel it.")
      }
      armedDirectory = URL(fileURLWithPath: directory, isDirectory: true)
    }
  }

  /// Cancels an armed capture, or marks a running one cancelled: its request's end then stops it and
  /// removes its partial trace. Returns whether there was anything to cancel.
  @discardableResult
  func cancel() -> Bool {
    enum Pending { case none, armed, active }
    let pending: Pending = lock.withLock {
      if active != nil {
        armedDirectory = nil
        // Its request has ended and the trace is being written: there is nothing left to cancel.
        if cancelRequested || finishing { return .none }
        cancelRequested = true
        return .active
      }
      if armedDirectory != nil {
        armedDirectory = nil
        return .armed
      }
      return .none
    }
    switch pending {
    case .none, .active:
      return pending == .active
    case .armed:
      report(Outcome(path: nil, error: "The capture was cancelled before a request ran.", finishedAt: now()))
      return true
    }
  }

  static func traceURL(in directory: URL, now: Date = Date()) -> URL {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.dateFormat = "yyyyMMdd-HHmmss"
    let stem = "orvlet-engine-" + formatter.string(from: now)
    var candidate = directory.appendingPathComponent(stem + ".gputrace")
    var suffix = 2
    while FileManager.default.fileExists(atPath: candidate.path) {
      candidate = directory.appendingPathComponent("\(stem)-\(suffix).gputrace")
      suffix += 1
    }
    return candidate
  }

  /// A request was admitted to run a model: starts the armed capture. A GGUF request is refused
  /// before Metal starts anything, so it does not spend this engine run's one capture. `alive` says
  /// whether the request's meter still exists; the watchdog ends a capture whose request is gone.
  func requestStarted(_ id: UUID, gguf: Bool = false, alive: @escaping @Sendable () -> Bool = { true }) {
    let directory: URL? = lock.withLock {
      guard active == nil, let directory = armedDirectory else { return nil }
      armedDirectory = nil
      cancelRequested = false
      return directory
    }
    guard let directory else { return }
    let startedAt = now()
    if gguf {
      report(Outcome(path: nil, error: Self.ggufRefusal, requestId: Self.requestID(id), startedAt: startedAt, finishedAt: now()))
      return
    }
    // A trace holds copies of the GPU buffers it touched; refuse to start on a nearly full disk.
    let free = (try? directory.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?
      .volumeAvailableCapacityForImportantUsage ?? 0
    guard free >= Self.minimumFreeBytes else {
      report(Outcome(path: nil, error: "GPU capture needs at least 16 GB free on the trace folder's disk.",
        requestId: Self.requestID(id), startedAt: startedAt, finishedAt: now()))
      return
    }
    let path = Self.traceURL(in: directory)
    do {
      try start(path)
      lock.withLock {
        active = (id, path, startedAt, alive)
        finishing = false
        spent = onePerProcess
      }
      startWatchdog()
    } catch {
      report(Outcome(path: nil, error: "Metal could not start the capture: \(error)",
        requestId: Self.requestID(id), startedAt: startedAt, finishedAt: now()))
    }
  }

  /// A GGUF request began generating under a capture. llama.cpp's Metal backend makes a trace of
  /// one short request tens of gigabytes, so the capture is stopped at once, its file removed, and
  /// the refusal reported (MLX models only).
  func refuseGGUF() {
    let captured: Active? = lock.withLock {
      guard let active, !finishing else { return nil }
      self.active = nil
      cancelRequested = false
      return active
    }
    guard let captured else { return }
    stopWatchdog()
    try? stop(captured.path)
    try? FileManager.default.removeItem(at: captured.path)
    report(Outcome(path: nil, error: Self.ggufRefusal + " This engine run's capture was used; stop and start the Orvlet Engine first.",
      requestId: Self.requestID(captured.request), startedAt: captured.startedAt, finishedAt: now()))
  }

  /// The request finished (completed, failed or cancelled): stops its capture and reports the trace,
  /// or removes it when the capture was cancelled while the request ran. The stop runs on the
  /// capture's own queue, so the caller (the model host's actor) is never held while Metal writes.
  func requestFinished(_ id: UUID) {
    let taken: (captured: Active, cancelled: Bool)? = lock.withLock {
      guard let active, active.request == id, !finishing else { return nil }
      finishing = true
      defer { cancelRequested = false }
      return (active, cancelRequested)
    }
    guard let (captured, cancelled) = taken else { return }
    stopWatchdog()
    finishOn { [self] in
      finish(captured, removing: cancelled ? "The capture was cancelled; its partial trace was removed." : nil)
    }
  }

  /// Ends a capture that outlived its request or the time limit: stops Metal, removes the partial
  /// trace and reports why. Called by the watchdog timer; tests call it directly.
  func checkWatchdog() {
    let taken: (captured: Active, error: String)? = lock.withLock {
      guard let active, !finishing else { return nil }
      let error: String
      if !active.alive() {
        error = cancelRequested ? "The capture was cancelled; its partial trace was removed." : Self.requestGoneError
      } else if now() - active.startedAt >= maximumSeconds {
        error = Self.timedOutError
      } else {
        return nil
      }
      finishing = true
      cancelRequested = false
      return (active, error)
    }
    guard let (captured, error) = taken else { return }
    stopWatchdog()
    finishOn { [self] in finish(captured, removing: error) }
  }

  /// Stops Metal's capture and reports the outcome; `removing` deletes the trace and reports that
  /// message instead of the trace. Clears the running capture last, so the monitor shows it until the
  /// outcome exists.
  private func finish(_ captured: Active, removing message: String?) {
    let requestId = Self.requestID(captured.request)
    var outcome: Outcome
    if let message {
      try? stop(captured.path)
      try? FileManager.default.removeItem(at: captured.path)
      outcome = Outcome(path: nil, error: message, requestId: requestId, startedAt: captured.startedAt, finishedAt: now())
    } else {
      do {
        try stop(captured.path)
        if FileManager.default.fileExists(atPath: captured.path.path) {
          outcome = Outcome(path: captured.path.path, error: nil, requestId: requestId, startedAt: captured.startedAt,
            finishedAt: now(), bytes: Self.size(of: captured.path))
        } else {
          outcome = Outcome(path: nil, error: "Metal did not write a trace.", requestId: requestId,
            startedAt: captured.startedAt, finishedAt: now())
        }
      } catch {
        outcome = Outcome(path: nil, error: "Metal could not stop the capture: \(error)", requestId: requestId,
          startedAt: captured.startedAt, finishedAt: now())
      }
    }
    report(outcome, ending: captured.request)
  }

  private func startWatchdog() {
    guard let interval = watchdogInterval else { return }
    let timer = DispatchSource.makeTimerSource(queue: Self.queue)
    timer.schedule(deadline: .now() + interval, repeating: interval)
    timer.setEventHandler { [weak self] in self?.checkWatchdog() }
    let previous: DispatchSourceTimer? = lock.withLock {
      defer { watchdog = timer }
      return watchdog
    }
    previous?.cancel()
    timer.resume()
  }

  private func stopWatchdog() {
    let timer: DispatchSourceTimer? = lock.withLock {
      defer { watchdog = nil }
      return watchdog
    }
    timer?.cancel()
  }

  /// Bytes on disk of a file or bundle.
  static func size(of url: URL) -> UInt64 {
    var isDirectory: ObjCBool = false
    guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory) else { return 0 }
    guard isDirectory.boolValue else {
      return (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.uint64Value ?? 0
    }
    var total: UInt64 = 0
    let keys: [URLResourceKey] = [.fileSizeKey, .isRegularFileKey]
    if let enumerator = FileManager.default.enumerator(at: url, includingPropertiesForKeys: keys) {
      for case let file as URL in enumerator {
        guard let values = try? file.resourceValues(forKeys: Set(keys)), values.isRegularFile == true else { continue }
        total &+= UInt64(values.fileSize ?? 0)
      }
    }
    return total
  }

  /// Records and sends an outcome; `ending` also clears that running capture in the same step, so
  /// the monitor never shows a capture that is neither running nor reported.
  private func report(_ outcome: Outcome, ending request: UUID? = nil) {
    var outcome = outcome
    // The monitor's schema bounds an error's length; Metal's descriptions are short, but never trust it.
    if let error = outcome.error, error.count > 2_000 { outcome.error = String(error.prefix(2_000)) }
    let reported = outcome
    let sink: (@Sendable (Outcome) -> Void)? = lock.withLock {
      if let request, active?.request == request { active = nil; finishing = false }
      lastOutcome = reported
      return listener
    }
    sink?(reported)
  }
}
