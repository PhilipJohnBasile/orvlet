// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// One step of a streamed reply: a model event, or a tick after the stream sat idle for a whole interval
/// (specs/orvlet-engine-stream-keepalive-row-2213.md).
enum LocalKeepaliveItem: Sendable {
  case event(LocalModelStreamEvent)
  case tick
}

enum EngineStreamKeepalive {
  /// The longest silence on a streamed reply. A client that times out after 60 s of body silence
  /// survives a long prefill when this stays under 15 s. Tests shorten it.
  static let interval = LockedBox<Duration>(.seconds(10))
}

extension LocalModelStream {
  /// The events, with a `.tick` whenever `interval` passes with no event (and no earlier tick). Every tick is a
  /// chance for the route to write its dialect's keepalive, so no reply goes quiet for longer than `interval`.
  func keepaliveEvents(interval: Duration? = nil) -> AsyncThrowingStream<LocalKeepaliveItem, Error> {
    let interval = interval ?? EngineStreamKeepalive.interval.value
    let source = events
    return AsyncThrowingStream { continuation in
      let lastActivity = LockedBox(ContinuousClock.now)
      let pump = Task {
        do {
          for try await event in source {
            lastActivity.value = .now
            continuation.yield(.event(event))
          }
          continuation.finish()
        } catch { continuation.finish(throwing: error) }
      }
      let ticker = Task {
        while !Task.isCancelled {
          let idle = lastActivity.value.duration(to: .now)
          if idle >= interval {
            lastActivity.value = .now
            continuation.yield(.tick)
            try? await Task.sleep(for: interval)
          } else {
            try? await Task.sleep(for: interval - idle)
          }
        }
      }
      continuation.onTermination = { _ in pump.cancel(); ticker.cancel() }
    }
  }
}
