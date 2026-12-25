// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// A process default for a fused-decode kernel switch, with a per-thread override for A/B parity tests.
///
/// The parity suites flip fused decode off and on around single synchronous calls. A plain static
/// flag leaked that choice into other suites running at the same time (Swift Testing runs suites in
/// parallel), so an unrelated test briefly saw the unfused fallback and flushed its tail (dec11 GPU
/// run of `NativeSpeculationParityPhase1Tests`). An override now applies only to the thread that set
/// it. Production code never sets one, so a read is one flag check plus the cached default.
final class FusedDecodeSwitch: @unchecked Sendable {
  private let defaultValue: Bool
  private let key: String
  private let lock = NSLock()
  private var overridden = false

  init(environmentDisableKey: String?, key: String) {
    if let environmentDisableKey {
      defaultValue = ProcessInfo.processInfo.environment[environmentDisableKey] == nil
    } else {
      defaultValue = true
    }
    self.key = "orvlet.fusedDecode." + key
  }

  var value: Bool {
    get {
      guard lock.withLock({ overridden }) else { return defaultValue }
      return (Thread.current.threadDictionary[key] as? Bool) ?? defaultValue
    }
    set {
      lock.withLock { overridden = true }
      if newValue == defaultValue {
        Thread.current.threadDictionary.removeObject(forKey: key)
      } else {
        Thread.current.threadDictionary[key] = newValue
      }
    }
  }
}
