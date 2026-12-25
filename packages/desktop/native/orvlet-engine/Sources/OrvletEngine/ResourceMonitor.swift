// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Philip John Basile. Licensed under the Apache License, Version 2.0.

import Dispatch
import Foundation

struct NativeSystemConditions: Equatable, Sendable {
  var memoryPressure: UInt32 = 0
  var thermalState: UInt32
  var lowPowerMode: Bool

  /// Dispatch can coalesce flags. A normal flag must not hide a worse event.
  mutating func recordPressure(_ events: DispatchSource.MemoryPressureEvent) {
    if events.contains(.critical) {
      memoryPressure = 2
    } else if events.contains(.warning) {
      memoryPressure = 1
    } else if events.contains(.normal) {
      memoryPressure = 0
    }
  }

  static func readProcessState() -> Self {
    let process = ProcessInfo.processInfo
    let thermal: UInt32
    switch process.thermalState {
    case .nominal: thermal = 0
    case .fair: thermal = 1
    case .serious: thermal = 2
    case .critical: thermal = 3
    @unknown default: thermal = 3
    }
    return Self(thermalState: thermal, lowPowerMode: process.isLowPowerModeEnabled)
  }
}

/// One serial queue orders pressure, thermal and power observations. A thermal
/// notification cannot reset a previously observed pressure warning.
/// Memory pressure starts as "no event observed"; Dispatch supplies changes,
/// not a synchronous measurement of free or usable physical memory.
final class NativeResourceMonitor: @unchecked Sendable {
  private let queue = DispatchQueue(label: "app.orvlet.engine.resources", qos: .utility)
  private let source: any DispatchSourceMemoryPressure
  private let center: NotificationCenter
  private let deliver: @Sendable (NativeSystemConditions) -> Void
  private var observers: [NSObjectProtocol] = []
  // Access only on queue after initialization.
  private var state: NativeSystemConditions

  init(
    center: NotificationCenter = .default,
    deliver: @escaping @Sendable (NativeSystemConditions) -> Void
  ) {
    self.center = center
    self.deliver = deliver
    state = NativeSystemConditions.readProcessState()
    source = DispatchSource.makeMemoryPressureSource(
      eventMask: [.normal, .warning, .critical], queue: queue)

    // Set the initial policy before the host can accept a generation request.
    deliver(state)
    source.setEventHandler { [weak self] in
      guard let self else { return }
      refresh(pressure: source.data)
    }
    for name in [
      ProcessInfo.thermalStateDidChangeNotification,
      Notification.Name.NSProcessInfoPowerStateDidChange,
    ] {
      observers.append(
        center.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
          self?.refreshProcessState()
        })
    }
    source.activate()
    // Close the interval between the initial sample and observer registration.
    refreshProcessState()
  }

  deinit {
    for observer in observers { center.removeObserver(observer) }
    source.cancel()
    // No queue.sync here: the final reference may be released on this queue.
    // A callback retains its sink (and therefore the C host) until it returns.
  }

  func refreshProcessState() {
    queue.async { [weak self] in self?.refresh(pressure: []) }
  }

  private func refresh(pressure: DispatchSource.MemoryPressureEvent) {
    let process = NativeSystemConditions.readProcessState()
    state.thermalState = process.thermalState
    state.lowPowerMode = process.lowPowerMode
    state.recordPressure(pressure)
    deliver(state)
  }
}
