// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CLabGGUF
import Darwin
import Foundation

/// Runs one validated kernel request in a separate `metal-kernel-worker` process.
///
/// Inline MSL is arbitrary GPU code. A Metal command-buffer fault, an out-of-bounds access found by
/// shader validation, or a kernel that never finishes ends only that worker. The supervisor turns
/// those outcomes, the request deadline and SIGINT/SIGTERM into a diagnostic and a nonzero status.
final class EngineCustomMetalKernelSupervisor: @unchecked Sendable {
  static let workerArgument = "metal-kernel-worker"
  static let maximumWorkerOutputBytes = 32 * 1024 * 1024
  static let maximumDiagnosticBytes = 64 * 1024
  static let maximumWorkerMemoryBytes: UInt64 = 4 * 1024 * 1024 * 1024
  static let timeoutStatus: Int32 = 124
  /// The worker's own deadline trails the supervisor's by this much, so the supervisor normally
  /// reports a timeout first; the worker's deadline matters when the supervisor cannot act.
  static let workerDeadlineGraceMilliseconds = 1_000
  static let cancelledStatus: Int32 = 130

  enum Outcome: Equatable {
    case completed
    case failed
    case timedOut
    case cancelled
    case memoryExceeded
  }

  private let executable: URL
  private let arguments: [String]
  private let lock = NSLock()
  private var process: Process?
  private var cancelled = false

  init(executable: URL, arguments: [String] = [workerArgument]) {
    self.executable = executable
    self.arguments = arguments
  }

  /// Stops the current worker, or the next one before it starts.
  func cancel() {
    lock.withLock {
      cancelled = true
      if let process, process.isRunning { kill(process.processIdentifier, SIGKILL) }
    }
  }

  /// The worker sees only what it needs; credentials and inference settings never reach it.
  /// Without `HOME`, MLX neither loads nor writes the Engine's persistent Metal pipeline archive, so
  /// a developer kernel never enters the inference cache. That archive also cannot be loaded under
  /// shader validation.
  static func workerEnvironment(boundsChecking: Bool, parent: [String: String] = ProcessInfo.processInfo.environment) -> [String: String] {
    var environment = ["PATH": "/usr/bin:/bin"]
    for key in ["TMPDIR", "MLX_ENABLE_TF32"] { environment[key] = parent[key] }
    if boundsChecking {
      environment["MTL_SHADER_VALIDATION"] = "1"
      environment["MTL_SHADER_VALIDATION_REPORT_TO_STDERR"] = "1"
      environment["MTL_SHADER_VALIDATION_ABORT_ON_FAULT"] = "1"
      environment["MTL_DEBUG_LAYER"] = "1"
    }
    return environment
  }

  /// Shader validation reports asynchronously and may do so after the worker printed a result.
  static func reportsInvalidMetalUsage(_ diagnostics: Data) -> Bool {
    diagnostics.range(of: Data("Invalid Metal usage".utf8)) != nil
  }

  func run(input: FileHandle, output: FileHandle, errorOutput: FileHandle) -> Int32 {
    func report(_ message: String) {
      try? errorOutput.write(contentsOf: Data(("orvlet-engine metal-kernel: " + message + "\n").utf8))
    }
    let data: Data
    let request: EngineCustomMetalKernel.Request
    do {
      data = try EngineCustomMetalKernel.readRequest(from: input)
      request = try EngineCustomMetalKernel.parse(data)
    } catch {
      report((error as? CoreFailure)?.message ?? "The kernel request could not be read.")
      return 1
    }
    let timeout = request.timeoutMilliseconds ?? EngineCustomMetalKernel.defaultTimeoutMilliseconds
    let result = execute(data, timeoutMilliseconds: timeout,
      environment: Self.workerEnvironment(boundsChecking: request.boundsChecking ?? false))
    if !result.diagnostics.isEmpty {
      try? errorOutput.write(contentsOf: result.diagnostics)
      if result.diagnostics.last != 0x0A { try? errorOutput.write(contentsOf: Data([0x0A])) }
    }
    switch result.outcome {
    case .completed:
      guard Self.isSingleResult(result.output) else {
        report("The kernel process returned no single JSON result.")
        return 1
      }
      do {
        try output.write(contentsOf: result.output)
        return 0
      } catch {
        report("The kernel result could not be written.")
        return 1
      }
    case .timedOut:
      report("The kernel did not finish within \(timeout) ms; its process was stopped.")
      return Self.timeoutStatus
    case .cancelled:
      report("The kernel was cancelled; its process was stopped.")
      return Self.cancelledStatus
    case .memoryExceeded:
      report("The kernel process exceeded 4 GiB of memory; it was stopped.")
      return 1
    case .failed:
      if Self.reportsInvalidMetalUsage(result.diagnostics) {
        report("Metal shader validation found an invalid memory access; no result was returned.")
      } else if let signal = result.signal {
        report("The kernel process ended with signal \(signal) (\(String(cString: strsignal(signal)))). "
          + "This usually means a Metal execution fault or a bounds-check failure; see the diagnostics above.")
      } else if result.diagnostics.isEmpty {
        report("The kernel process failed with status \(result.status).")
      }
      return 1
    }
  }

  struct Execution {
    var outcome: Outcome
    var status: Int32
    var signal: Int32?
    var output: Data
    var diagnostics: Data
  }

  func execute(_ request: Data, timeoutMilliseconds: Int, environment: [String: String]) -> Execution {
    let process = Process()
    let input = Pipe(), output = Pipe(), errors = Pipe()
    process.executableURL = executable
    process.arguments = arguments
    process.environment = environment
    process.standardInput = input
    process.standardOutput = output
    process.standardError = errors
    let started: Bool = lock.withLock {
      guard !cancelled, (try? process.run()) != nil else { return false }
      self.process = process
      return true
    }
    guard started else {
      let wasCancelled = lock.withLock { cancelled }
      return Execution(outcome: wasCancelled ? .cancelled : .failed, status: 1, signal: nil, output: Data(),
        diagnostics: wasCancelled ? Data() : Data("orvlet-engine metal-kernel: The kernel process could not start.\n".utf8))
    }

    let group = DispatchGroup()
    let collected = Collected()
    let queue = DispatchQueue.global(qos: .userInitiated)
    queue.async(group: group) {
      try? input.fileHandleForWriting.write(contentsOf: request)
      try? input.fileHandleForWriting.close()
    }
    queue.async(group: group) { [self] in
      let (data, overflowed) = Self.drain(output.fileHandleForReading, limit: Self.maximumWorkerOutputBytes)
      if overflowed { stopWorker() }
      collected.lock.withLock { collected.output = data; collected.overflowed = overflowed }
    }
    queue.async(group: group) {
      // Diagnostics keep their first bytes and keep draining so the worker never blocks on stderr.
      let diagnostics = Self.drain(errors.fileHandleForReading, limit: Self.maximumDiagnosticBytes, stopAtLimit: false).0
      collected.lock.withLock { collected.diagnostics = diagnostics }
    }

    let deadline = Date().addingTimeInterval(Double(timeoutMilliseconds) / 1000)
    var outcome: Outcome?
    while process.isRunning {
      if lock.withLock({ cancelled }) {
        outcome = .cancelled
      } else if Date() >= deadline {
        outcome = .timedOut
      } else if lab_process_memory(process.processIdentifier) > Self.maximumWorkerMemoryBytes {
        outcome = .memoryExceeded
      }
      if outcome != nil {
        kill(process.processIdentifier, SIGKILL)
        break
      }
      usleep(10_000)
    }
    process.waitUntilExit()
    // A stopped worker's pipes close with it; do not let an inherited descriptor hold the result.
    _ = group.wait(timeout: outcome == nil ? .distantFuture : .now() + 2)
    lock.withLock { self.process = nil }

    let signal = process.terminationReason == .uncaughtSignal ? process.terminationStatus : nil
    var (result, diagnostics, overflowed) = collected.lock.withLock {
      (collected.output, collected.diagnostics, collected.overflowed)
    }
    if outcome == nil {
      if lock.withLock({ cancelled }) {
        outcome = .cancelled
      } else if overflowed {
        outcome = .failed
        diagnostics.append(Data("orvlet-engine metal-kernel: The kernel result exceeded 32 MiB.\n".utf8))
      } else if Self.reportsInvalidMetalUsage(diagnostics) {
        outcome = .failed
      } else if process.terminationReason == .exit && process.terminationStatus == Self.timeoutStatus {
        outcome = .timedOut
      } else {
        outcome = process.terminationReason == .exit && process.terminationStatus == 0 ? .completed : .failed
      }
    }
    if outcome != .completed { result = Data() }
    return Execution(outcome: outcome!, status: process.terminationStatus, signal: signal,
      output: result, diagnostics: diagnostics)
  }

  private func stopWorker() {
    lock.withLock { if let process, process.isRunning { kill(process.processIdentifier, SIGKILL) } }
  }

  private final class Collected: @unchecked Sendable {
    let lock = NSLock()
    var output = Data()
    var diagnostics = Data()
    var overflowed = false
  }

  /// Reads to end of file, keeping at most `limit` bytes, and reports whether more arrived. The
  /// Metal compiler and validation layers report the first error first.
  private static func drain(_ handle: FileHandle, limit: Int, stopAtLimit: Bool = true) -> (Data, Bool) {
    var data = Data()
    var overflowed = false
    while let chunk = try? handle.read(upToCount: 64 * 1024), !chunk.isEmpty {
      if data.count + chunk.count > limit {
        data.append(chunk.prefix(limit - data.count))
        overflowed = true
        if stopAtLimit { break }
        continue
      }
      data.append(chunk)
    }
    return (data, overflowed)
  }

  /// The worker contract is exactly one JSON object line with the documented object tag.
  static func isSingleResult(_ data: Data) -> Bool {
    guard data.last == 0x0A, data.dropLast().firstIndex(of: 0x0A) == nil,
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
    return object["object"] as? String == "orvlet.metal-kernel"
  }
}
