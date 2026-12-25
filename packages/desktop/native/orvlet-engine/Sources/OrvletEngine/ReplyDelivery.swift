// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Darwin
import Foundation

/// Reply writes that cannot be held open by a slow consumer (specs/orvlet-engine-reply-delivery-deadline-row-2411.md).
enum ReplyDelivery {
  /// Seconds a write may make no progress before it fails; 0 disables the bound.
  static let stallSeconds = LockedBox<Double>(
    ProcessInfo.processInfo.environment["ORVLET_ENGINE_DELIVERY_STALL_SECONDS"].flatMap(Double.init).map { max(0, $0) } ?? 30)
  /// Seconds a request may take in all, applied to its reply writes; nil leaves requests unbounded.
  static let requestDeadlineSeconds = LockedBox<Double?>(
    ProcessInfo.processInfo.environment["ORVLET_ENGINE_REQUEST_DEADLINE_SECONDS"].flatMap(Double.init).flatMap { $0 > 0 ? $0 : nil })

  struct SyscallMetrics: Equatable, Sendable {
    var setSockOptCalls = 0
    var getFlagsCalls = 0
    var setFlagsCalls = 0
  }

  private struct DescriptorState: Sendable {
    var deadline: ContinuousClock.Instant?
    var noSigPipeConfigured: Bool
    var knownNonBlocking: Bool
  }

  private final class StateStore: @unchecked Sendable {
    private let lock = NSLock()
    var descriptors: [Int32: DescriptorState] = [:]
    var metrics = SyscallMetrics()

    func withLock<T>(_ body: (StateStore) -> T) -> T {
      lock.withLock { body(self) }
    }
  }

  private static let store = StateStore()

  static var syscallMetrics: SyscallMetrics {
    store.withLock { $0.metrics }
  }

  static func resetSyscallMetrics() {
    store.withLock { $0.metrics = SyscallMetrics() }
  }

  /// Stateful per-descriptor writer for callers that stream multiple chunks without `begin`/`end`.
  struct Writer {
    let descriptor: Int32
    private var noSigPipeConfigured = false
    private var knownNonBlocking = false

    init(_ descriptor: Int32) {
      self.descriptor = descriptor
    }

    mutating func write(
      _ data: Data, stall: Double? = nil, deadline: ContinuousClock.Instant? = nil
    ) -> Bool {
      guard !data.isEmpty else { return true }
      if !noSigPipeConfigured {
        noSigPipeConfigured = ReplyDelivery.configureNoSigPipe(descriptor)
      }
      var restoreFlags: Int32?
      if !knownNonBlocking {
        let flags = ReplyDelivery.readFlags(descriptor)
        if flags >= 0 {
          if (flags & O_NONBLOCK) != 0 {
            knownNonBlocking = true
          } else {
            ReplyDelivery.setFlags(descriptor, flags | O_NONBLOCK)
            restoreFlags = flags
          }
        }
      }
      defer {
        if let restoreFlags {
          ReplyDelivery.setFlags(descriptor, restoreFlags)
        }
      }
      let resolvedStall = stall ?? ReplyDelivery.stallSeconds.value
      let resolvedDeadline =
        deadline ?? ReplyDelivery.store.withLock { $0.descriptors[descriptor]?.deadline }
      return ReplyDelivery.sendAll(
        descriptor, data, stall: resolvedStall, deadline: resolvedDeadline)
    }
  }

  /// A request began on `descriptor`: its deadline, when one is configured, starts now.
  static func begin(_ descriptor: Int32, now: ContinuousClock.Instant = .now) {
    let deadlineAt = requestDeadlineSeconds.value.map {
      now.advanced(by: .milliseconds(Int($0 * 1_000)))
    }
    let existing = store.withLock { $0.descriptors[descriptor] }
    let noSigPipeOk = existing?.noSigPipeConfigured == true ? true : configureNoSigPipe(descriptor)
    let isNonBlocking: Bool
    if let existing, existing.knownNonBlocking {
      isNonBlocking = true
    } else {
      let flags = readFlags(descriptor)
      isNonBlocking = flags >= 0 && (flags & O_NONBLOCK) != 0
    }
    store.withLock {
      $0.descriptors[descriptor] = DescriptorState(
        deadline: deadlineAt,
        noSigPipeConfigured: noSigPipeOk,
        knownNonBlocking: isNonBlocking)
    }
  }

  /// The connection's request ended or the descriptor closed.
  static func end(_ descriptor: Int32) {
    store.withLock {
      _ = $0.descriptors.removeValue(forKey: descriptor)
    }
  }

  /// Writes all of `data` (specs/orvlet-engine-reply-delivery-deadline-row-2411.md, point 4). False when the peer is gone, makes no progress for the stall limit, or the request deadline passes.
  static func write(
    _ descriptor: Int32, _ data: Data, stall: Double? = nil,
    deadline: ContinuousClock.Instant? = nil
  ) -> Bool {
    guard !data.isEmpty else { return true }
    let tracked = store.withLock { $0.descriptors[descriptor] }
    let resolvedStall = stall ?? stallSeconds.value
    let resolvedDeadline = deadline ?? tracked?.deadline

    if tracked?.noSigPipeConfigured != true {
      let configured = configureNoSigPipe(descriptor)
      if configured, tracked != nil {
        store.withLock {
          if $0.descriptors[descriptor] != nil {
            $0.descriptors[descriptor]?.noSigPipeConfigured = true
          }
        }
      }
    }

    // macOS honors neither MSG_DONTWAIT on a full send buffer nor a poll()ed partial write on a blocking socket, so
    // a blocking descriptor is made non-blocking for the length of this write and restored after it; descriptors that
    // are already O_NONBLOCK skip toggling altogether.
    var restoreFlags: Int32?
    if tracked?.knownNonBlocking != true {
      let flags = readFlags(descriptor)
      if flags >= 0 {
        if (flags & O_NONBLOCK) != 0 {
          if tracked != nil {
            store.withLock {
              if $0.descriptors[descriptor] != nil {
                $0.descriptors[descriptor]?.knownNonBlocking = true
              }
            }
          }
        } else {
          setFlags(descriptor, flags | O_NONBLOCK)
          restoreFlags = flags
        }
      }
    }
    defer {
      if let restoreFlags {
        setFlags(descriptor, restoreFlags)
      }
    }
    return sendAll(descriptor, data, stall: resolvedStall, deadline: resolvedDeadline)
  }

  private static func configureNoSigPipe(_ descriptor: Int32) -> Bool {
    store.withLock { $0.metrics.setSockOptCalls += 1 }
    var noSigPipe: Int32 = 1
    return setsockopt(
      descriptor, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size)) == 0
  }

  private static func readFlags(_ descriptor: Int32) -> Int32 {
    store.withLock { $0.metrics.getFlagsCalls += 1 }
    return fcntl(descriptor, F_GETFL)
  }

  private static func setFlags(_ descriptor: Int32, _ flags: Int32) {
    store.withLock { $0.metrics.setFlagsCalls += 1 }
    _ = fcntl(descriptor, F_SETFL, flags)
  }

  private static func sendAll(
    _ descriptor: Int32, _ data: Data, stall: Double, deadline: ContinuousClock.Instant?
  ) -> Bool {
    data.withUnsafeBytes { raw in
      guard let base = raw.baseAddress else { return true }
      var offset = 0
      var lastProgress = ContinuousClock.now
      while offset < raw.count {
        let written = Darwin.send(
          descriptor, base.advanced(by: offset), raw.count - offset, Int32(MSG_DONTWAIT))
        if written > 0 {
          offset += written
          lastProgress = .now
          if let deadline, ContinuousClock.now >= deadline {
            return abandon("deadline", offset, raw.count)
          }
          continue
        }
        if written < 0, errno == EINTR { continue }
        guard written < 0, errno == EAGAIN || errno == EWOULDBLOCK else { return false }
        let now = ContinuousClock.now
        var budget = Duration.seconds(3600)
        if stall > 0 {
          let left = lastProgress.advanced(by: .milliseconds(Int(stall * 1_000)))
          if now >= left { return abandon("stall", offset, raw.count) }
          budget = min(budget, now.duration(to: left))
        }
        if let deadline {
          if now >= deadline { return abandon("deadline", offset, raw.count) }
          budget = min(budget, now.duration(to: deadline))
        }
        var poller = pollfd(fd: descriptor, events: Int16(POLLOUT), revents: 0)
        let milliseconds = max(
          1,
          Int32(
            min(
              Int64(Int32.max),
              Int64(budget.components.seconds) * 1_000 + budget.components.attoseconds
                / 1_000_000_000_000_000)))
        let ready = poll(&poller, 1, milliseconds)
        if ready < 0, errno != EINTR { return false }
        if ready > 0, poller.revents & Int16(POLLERR | POLLHUP | POLLNVAL) != 0 { return false }
      }
      return true
    }
  }

  /// Writes given up, by reason (`stall`, `deadline`); counters only, never payload.
  static let abandoned = LockedBox<[String: Int]>([:])

  private static func abandon(_ reason: String, _ written: Int, _ total: Int) -> Bool {
    var counts = abandoned.value
    counts[reason, default: 0] += 1
    abandoned.value = counts
    return false
  }
}
