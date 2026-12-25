// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Cancellation of one running chat or text-reranking request by its id (specs/orvlet-engine-request-cancellation.md):
/// `POST /v1/mtplx/cancel/{request_id}`, MTPLX's route. The registry is local to one listener, holds
/// no prompt content and is not persisted. `LocalModelServer` owns the connection tasks; a handle only
/// carries the callback that cancels its exact task.
final class EngineCancellationRegistry: @unchecked Sendable {
  /// One registered request. Cancellation and the terminal (successful) answer are arbitrated here:
  /// whichever claims the handle first wins.
  final class Handle: @unchecked Sendable {
    enum State { case running, cancelled, finished }
    private let lock = NSLock()
    private var state = State.running
    fileprivate let cancel: @Sendable () -> Void
    let id: String

    fileprivate init(id: String, cancel: @escaping @Sendable () -> Void) { self.id = id; self.cancel = cancel }

    /// True when an explicit cancellation won.
    var isCancelled: Bool { lock.withLock { state == .cancelled } }

    /// Claims the terminal answer for a normal completion; false when a cancellation already won.
    func claimCompletion() -> Bool {
      lock.withLock {
        guard state == .running else { return state == .finished }
        state = .finished
        return true
      }
    }

    /// Whether this call (or an earlier one) cancelled the request; false when it already finished.
    fileprivate func requestCancel() -> (acknowledged: Bool, first: Bool) {
      lock.withLock {
        switch state {
        case .running: state = .cancelled; return (true, true)
        case .cancelled: return (true, false)
        case .finished: return (false, false)
        }
      }
    }
  }

  static let route = "/v1/mtplx/cancel/{request_id}"
  static let routePrefix = "/v1/mtplx/cancel/"
  static let hintHeader = "x-mtplx-request-id"
  static let maximumIDBytes = 105

  private let lock = NSLock()
  private var handles: [String: Handle] = [:]

  /// Registers a request; nil when another active request already has this id (HTTP 409).
  func register(_ id: String, cancel: @escaping @Sendable () -> Void) -> Handle? {
    lock.withLock {
      guard handles[id] == nil else { return nil }
      let handle = Handle(id: id, cancel: cancel)
      handles[id] = handle
      return handle
    }
  }

  /// Removes the mapping only when it is still this handle, so late cleanup cannot remove a replacement.
  func unregister(_ handle: Handle) {
    lock.withLock { if handles[handle.id] === handle { handles.removeValue(forKey: handle.id) } }
  }

  var activeCount: Int { lock.withLock { handles.count } }

  /// Cancels every registered request (a draining engine, row 2264); each stream ends with its terminal
  /// `request_cancelled` error frame. The callbacks run outside the registry lock. Returns how many were asked.
  @discardableResult
  func cancelAll() -> Int {
    let all = lock.withLock { Array(handles.values) }
    var asked = 0
    for handle in all {
      let outcome = handle.requestCancel()
      if outcome.first { handle.cancel(); asked += 1 }
    }
    return asked
  }

  /// Cancels the registered request with this id. The callback runs outside the registry lock.
  func cancel(_ id: String) -> (cancelled: Bool, active: Int) {
    let handle = lock.withLock { handles[id] }
    guard let handle else { return (false, activeCount) }
    let outcome = handle.requestCancel()
    if outcome.first { handle.cancel() }
    return (outcome.acknowledged, activeCount)
  }

  // MARK: Ids

  /// The id characters MTPLX accepts, after trimming.
  static func validHint(_ text: String) -> Bool {
    guard let first = text.utf8.first, text.utf8.count <= 96 else { return false }
    let alphanumeric: (UInt8) -> Bool = { (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) }
    return alphanumeric(first) && text.utf8.allSatisfy { alphanumeric($0) || "_.:-".utf8.contains($0) }
  }

  static func prefixed(_ text: String) -> String { text.hasPrefix("chatcmpl-") ? text : "chatcmpl-" + text }

  /// A chat request's id hint: a nonempty `x-mtplx-request-id` header, else `metadata.mtplx_request_id`.
  /// Nil when neither is sent; a present malformed hint is a 400.
  static func hint(headers: [String: String], body: Data) throws -> String? {
    if let header = try headerHint(headers: headers) { return header }
    guard let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
      let metadata = object["metadata"] as? [String: Any], let value = metadata["mtplx_request_id"], !(value is NSNull) else { return nil }
    guard let text = (value as? String)?.trimmingCharacters(in: .whitespaces), validHint(text) else {
      throw LocalAPIInputError.invalid("metadata.mtplx_request_id must be a string matching [A-Za-z0-9][A-Za-z0-9_.:-]{0,95}.")
    }
    return prefixed(text)
  }

  /// Reranking shares the header contract, without adding metadata to its task body.
  static func headerHint(headers: [String: String]) throws -> String? {
    if let header = headers[hintHeader]?.trimmingCharacters(in: .whitespaces), !header.isEmpty {
      guard validHint(header) else { throw LocalAPIInputError.invalid("x-mtplx-request-id must match [A-Za-z0-9][A-Za-z0-9_.:-]{0,95}.") }
      return prefixed(header)
    }
    return nil
  }

  /// The id a cancellation path names, in canonical ASCII form, or nil for anything else (encoded
  /// separators, extra segments, empty or oversized ids).
  static func pathID(_ path: String) -> String? {
    guard path.hasPrefix(routePrefix) else { return nil }
    let id = String(path.dropFirst(routePrefix.count))
    guard !id.isEmpty, !id.contains("/"), !id.contains("%"), id.utf8.count <= maximumIDBytes,
      let first = id.utf8.first, (48...57).contains(first) || (65...90).contains(first) || (97...122).contains(first),
      id.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || "_.:-".utf8.contains($0) })
    else { return nil }
    return id
  }
}
