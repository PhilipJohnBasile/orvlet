// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Darwin
import Foundation

public struct SystemQoSSnapshot: Sendable, Equatable {
  public let thermalState: String
  public let isLowPowerModeEnabled: Bool
  public let physicalMemoryBytes: UInt64
  public let availableMemoryBytes: UInt64
  public let activeProcessorCount: Int
  public let qosClass: String

  public init(
    thermalState: String,
    isLowPowerModeEnabled: Bool,
    physicalMemoryBytes: UInt64,
    availableMemoryBytes: UInt64,
    activeProcessorCount: Int,
    qosClass: String = "utility"
  ) {
    self.thermalState = thermalState
    self.isLowPowerModeEnabled = isLowPowerModeEnabled
    self.physicalMemoryBytes = physicalMemoryBytes
    self.availableMemoryBytes = availableMemoryBytes
    self.activeProcessorCount = activeProcessorCount
    self.qosClass = qosClass
  }

  public func toDictionary() -> [String: Any] {
    [
      "ok": true,
      "thermalState": thermalState,
      "isLowPowerModeEnabled": isLowPowerModeEnabled,
      "physicalMemoryBytes": physicalMemoryBytes,
      "availableMemoryBytes": availableMemoryBytes,
      "activeProcessorCount": activeProcessorCount,
      "qosClass": qosClass,
    ]
  }
}

private final class LockedSnapshotBox: @unchecked Sendable {
  private let lock = NSLock()
  private var snapshot: SystemQoSSnapshot?

  func set(_ value: SystemQoSSnapshot) {
    lock.withLock { snapshot = value }
  }

  func get() -> SystemQoSSnapshot? {
    lock.withLock { snapshot }
  }
}

public enum SystemQoSCommand {
  private typealias OsProcAvailableMemoryFn = @convention(c) () -> Int

  public static func thermalStateName(_ state: ProcessInfo.ThermalState) -> String {
    switch state {
    case .nominal:
      return "nominal"
    case .fair:
      return "fair"
    case .serious:
      return "serious"
    case .critical:
      return "critical"
    @unknown default:
      return "nominal"
    }
  }

  /// Queries `os_proc_available_memory()` dynamically when available and non-zero (macOS SDK marks
  /// the C declaration unavailable on macOS CLI targets), falling back to Mach `HOST_VM_INFO64`
  /// available memory pages so the telemetry always reports a real Apple Silicon byte count.
  public static func probeAvailableMemoryBytes(physicalMemoryBytes: UInt64) -> UInt64 {
    if let rtldDefault = UnsafeMutableRawPointer(bitPattern: -2),
       let symbol = dlsym(rtldDefault, "os_proc_available_memory")
    {
      let fn = unsafeBitCast(symbol, to: OsProcAvailableMemoryFn.self)
      let bytes = fn()
      if bytes > 0 {
        return min(UInt64(bytes), physicalMemoryBytes)
      }
    }

    var pageSize: vm_size_t = 0
    guard host_page_size(mach_host_self(), &pageSize) == KERN_SUCCESS, pageSize > 0 else {
      return 0
    }

    var vmStats = vm_statistics64()
    var count = mach_msg_type_number_t(
      MemoryLayout<vm_statistics64_data_t>.stride / MemoryLayout<integer_t>.stride
    )
    let result = withUnsafeMutablePointer(to: &vmStats) { statsPtr in
      statsPtr.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { intPtr in
        host_statistics64(mach_host_self(), HOST_VM_INFO64, intPtr, &count)
      }
    }
    guard result == KERN_SUCCESS else {
      return 0
    }

    let availablePages = UInt64(vmStats.free_count) + UInt64(vmStats.inactive_count)
    let availableBytes = availablePages.multipliedReportingOverflow(by: UInt64(pageSize))
    if availableBytes.overflow {
      return physicalMemoryBytes
    }
    return min(availableBytes.partialValue, physicalMemoryBytes)
  }

  public static func captureOnUtilityQueue() -> SystemQoSSnapshot {
    let box = LockedSnapshotBox()
    let semaphore = DispatchSemaphore(value: 0)

    DispatchQueue.global(qos: .utility).async {
      let info = ProcessInfo.processInfo
      let physical = info.physicalMemory
      let available = probeAvailableMemoryBytes(physicalMemoryBytes: physical)
      let snapshot = SystemQoSSnapshot(
        thermalState: thermalStateName(info.thermalState),
        isLowPowerModeEnabled: info.isLowPowerModeEnabled,
        physicalMemoryBytes: physical,
        availableMemoryBytes: available,
        activeProcessorCount: info.activeProcessorCount,
        qosClass: "utility"
      )
      box.set(snapshot)
      semaphore.signal()
    }

    semaphore.wait()
    if let snapshot = box.get() {
      return snapshot
    }
    let info = ProcessInfo.processInfo
    return SystemQoSSnapshot(
      thermalState: thermalStateName(info.thermalState),
      isLowPowerModeEnabled: info.isLowPowerModeEnabled,
      physicalMemoryBytes: info.physicalMemory,
      availableMemoryBytes: 0,
      activeProcessorCount: info.activeProcessorCount,
      qosClass: "utility"
    )
  }

  public static func run(_ args: [String]) -> CommandResult {
    guard args.isEmpty else {
      return CommandResult(
        exitCode: 64,
        stdout: OrvletMacKitCLI.encodeJSONLine([
          "ok": false,
          "error": "usage",
          "message": "system-qos accepts no arguments.",
        ]),
        stderr: "usage: orvlet-mac-kit system-qos\n"
      )
    }

    let snapshot = captureOnUtilityQueue()
    return CommandResult(
      exitCode: 0,
      stdout: OrvletMacKitCLI.encodeJSONLine(snapshot.toDictionary())
    )
  }
}
