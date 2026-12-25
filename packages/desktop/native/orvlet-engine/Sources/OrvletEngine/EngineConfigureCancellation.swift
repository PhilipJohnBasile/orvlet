// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

enum EngineConfigureOutcomeState: String, Codable, Sendable {
  case completed
  case failed
  case cancelled
  case unknown
}

struct EngineConfigureOutcome: Encodable, Sendable, Equatable {
  let configureRequestId: String
  let state: EngineConfigureOutcomeState
  let mutationApplied: Bool?
  let status: EngineStatus?
  let error: String?

  static func completed(_ id: String, status: EngineStatus) -> Self {
    .init(configureRequestId: id, state: .completed, mutationApplied: true, status: status, error: nil)
  }

  static func failed(_ id: String, mutationApplied: Bool, error: String) -> Self {
    .init(configureRequestId: id, state: .failed, mutationApplied: mutationApplied, status: nil, error: error)
  }

  static func cancelled(_ id: String) -> Self {
    .init(configureRequestId: id, state: .cancelled, mutationApplied: false, status: nil, error: nil)
  }

  static func unknown(_ id: String) -> Self {
    .init(configureRequestId: id, state: .unknown, mutationApplied: nil, status: nil, error: nil)
  }

  private enum CodingKeys: String, CodingKey {
    case configureRequestId
    case state
    case mutationApplied
    case status
    case error
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(configureRequestId, forKey: .configureRequestId)
    try container.encode(state, forKey: .state)
    if let mutationApplied { try container.encode(mutationApplied, forKey: .mutationApplied) }
    else { try container.encodeNil(forKey: .mutationApplied) }
    try container.encodeIfPresent(status, forKey: .status)
    try container.encodeIfPresent(error, forKey: .error)
  }
}

struct EngineConfigureAcknowledgement: Encodable, Sendable, Equatable {
  let configureRequestId: String
  let acknowledged: Bool
}

/// One configure call. Its lock is the cancel-versus-first-mutation fence: whichever wins decides
/// whether cancellation is still allowed to prevent settings from being applied.
final class EngineConfigureOperation: @unchecked Sendable {
  let requestID: String
  private let lock = NSLock()
  private var cancellationRequested = false
  private var mutationWasApplied = false
  private var task: Task<Void, Never>?
  private var terminalOutcome: EngineConfigureOutcome?
  private var terminalWaiters: [CheckedContinuation<EngineConfigureOutcome, Never>] = []

  init(requestID: String) { self.requestID = requestID }

  var mutationApplied: Bool { lock.withLock { mutationWasApplied } }
  var isTerminal: Bool { lock.withLock { terminalOutcome != nil } }
  var outcome: EngineConfigureOutcome? { lock.withLock { terminalOutcome } }

  func attach(_ task: Task<Void, Never>) {
    let cancel = lock.withLock { () -> Bool in
      self.task = task
      return cancellationRequested && !mutationWasApplied && terminalOutcome == nil
    }
    if cancel { task.cancel() }
  }

  /// Called synchronously immediately before the Host's first option or process-wide memory change.
  func beginMutation() throws {
    let committed = lock.withLock { () -> Bool in
      guard !cancellationRequested, !Task.isCancelled, terminalOutcome == nil else { return false }
      mutationWasApplied = true
      return true
    }
    guard committed else { throw CancellationError() }
  }

  func outcomeForFailure(_ error: Error) -> EngineConfigureOutcome {
    let state = lock.withLock { (cancellationRequested && !mutationWasApplied, mutationWasApplied) }
    if state.0 { return .cancelled(requestID) }
    return .failed(requestID, mutationApplied: state.1, error: LocalModelServer.message(for: error))
  }

  func finish(_ outcome: EngineConfigureOutcome) {
    let waiters = lock.withLock { () -> [CheckedContinuation<EngineConfigureOutcome, Never>] in
      guard terminalOutcome == nil else { return [] }
      terminalOutcome = outcome
      let result = terminalWaiters
      terminalWaiters.removeAll(keepingCapacity: false)
      return result
    }
    for waiter in waiters { waiter.resume(returning: outcome) }
  }

  /// Cancellation before the fence interrupts a queued Host admission. After the fence this waits
  /// for the configure call's terminal result and never reports a false not-applied outcome.
  func cancelAndWait() async -> EngineConfigureOutcome {
    let snapshot = lock.withLock { () -> (Task<Void, Never>?, EngineConfigureOutcome?) in
      if let terminalOutcome { return (nil, terminalOutcome) }
      if mutationWasApplied { return (nil, nil) }
      cancellationRequested = true
      return (task, nil)
    }
    if let result = snapshot.1 { return result }
    snapshot.0?.cancel()
    return await waitForTerminalOutcome()
  }

  private func waitForTerminalOutcome() async -> EngineConfigureOutcome {
    await withCheckedContinuation { continuation in
      let result = lock.withLock { () -> EngineConfigureOutcome? in
        if let terminalOutcome { return terminalOutcome }
        terminalWaiters.append(continuation)
        return nil
      }
      if let result { continuation.resume(returning: result) }
    }
  }
}

/// The control process retains each configure outcome until Main acknowledges consuming it.
final class EngineConfigureRequestRegistry: @unchecked Sendable {
  private let lock = NSLock()
  private var operations: [String: EngineConfigureOperation] = [:]

  func begin(requestID: String) -> EngineConfigureOperation? {
    guard !requestID.isEmpty, requestID.utf8.count <= 128 else { return nil }
    return lock.withLock {
      guard operations[requestID] == nil else { return nil }
      let operation = EngineConfigureOperation(requestID: requestID)
      operations[requestID] = operation
      return operation
    }
  }

  func cancel(requestID: String) async -> EngineConfigureOutcome {
    guard let operation = lock.withLock({ operations[requestID] }) else { return .unknown(requestID) }
    return await operation.cancelAndWait()
  }

  func acknowledge(requestID: String) -> Bool {
    lock.withLock {
      guard let operation = operations[requestID], operation.isTerminal else { return false }
      operations.removeValue(forKey: requestID)
      return true
    }
  }
}
