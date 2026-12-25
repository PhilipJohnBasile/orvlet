// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation

/// Control-channel additions for power modes and GPU capture
/// (specs/orvlet-engine-power-and-diagnostics.md): the `power`, `gpuCapture` and `gpuCaptureCancel`
/// requests and the `power` and `gpuCapture` events.
enum EngineControlExtras {
  /// Row 2375: set by the engine main once the server exists; a configure request calls it with the Settings list.
  nonisolated(unsafe) static var applyTrustedOrigins: (@Sendable ([String]) -> Void)?

  /// Listed in `ready` next to the engine's other capabilities.
  static var capabilities: [String] {
    ["power-modes", "logit-bias", "banned-strings", "token-healing", "bandwidth-reference", "request-flow", "hybrid-ane-gpu"]
      + (EngineGPUCapture.enabled ? ["gpu-capture"] : [])
  }

  /// Starts power observation and wires both events to the control channel and the log.
  static func start(options: EngineOptions, log: EngineLog?, send: @escaping @Sendable (String, any Encodable) -> Void) {
    EnginePower.shared.setMode(options.powerMode)
    if let hybrid = options.hybridAcceleration {
      NativeHybridANEGPUAccelerator.shared.configure(hybrid)
    }
    EnginePower.shared.start { status in
      send("power", status)
      log?.info("power.changed", [
        "mode": .string(status.mode.rawValue), "dutyCycle": .double((status.dutyCycle * 100).rounded() / 100),
        "backgroundPaused": .bool(status.backgroundPaused), "reasons": .string(status.reasons.joined(separator: ",")),
        "decodeSlotLimit": .string(status.decodeSlotLimit.map(String.init) ?? "none"),
        "batteryDischargeWatts": .string(status.conditions.batteryDischargeWatts.map(String.init) ?? "none"),
      ])
    }
    EngineGPUCapture.shared.onFinished { outcome in
      send("gpuCapture", outcome)
      if let path = outcome.path { log?.info("gpu.capture", ["path": .string(path)]) }
      else { log?.warn("gpu.capture_failed", ["message": .string(outcome.error ?? "")]) }
    }
  }

  /// Applies `configure` options that belong here.
  static func configure(_ options: EngineOptions) {
    EnginePower.shared.setMode(options.powerMode)
    if let hybrid = options.hybridAcceleration {
      NativeHybridANEGPUAccelerator.shared.configure(hybrid)
    }
    applyTrustedOrigins?(options.trustedOrigins ?? [])
  }

  /// Answers the requests this file adds; nil for any other method.
  static func handle(_ request: EngineControl.Request) throws -> (any Encodable)? {
    switch request.method {
    case "power":
      return EnginePower.shared.status
    case "setHybridAcceleration":
      guard let preferences = request.params?.hybridAcceleration else {
        throw CoreFailure(code: "invalid_input", message: "setHybridAcceleration needs hybridAcceleration preferences.")
      }
      NativeHybridANEGPUAccelerator.shared.configure(preferences)
      return NativeHybridANEGPUAccelerator.shared.status()
    case "gpuCapture":
      guard let directory = request.params?.directory, !directory.isEmpty, directory.utf8.count <= 4096 else {
        throw CoreFailure(code: "invalid_input", message: "gpuCapture needs the folder for the trace.")
      }
      try EngineGPUCapture.shared.arm(directory: directory)
      return ["armed": true]
    case "gpuCaptureCancel":
      guard request.params == nil else {
        throw CoreFailure(code: "invalid_input", message: "gpuCaptureCancel accepts no arguments.")
      }
      return ["cancelled": EngineGPUCapture.shared.cancel()]
    case "requestFlowArm":
      // Measure the model stages of the next admitted request (row 1591).
      guard request.params == nil else {
        throw CoreFailure(code: "invalid_input", message: "requestFlowArm accepts no arguments.")
      }
      EngineStageProfiler.shared.arm()
      return EngineStageProfiler.shared.status
    case "requestFlowCancel":
      guard request.params == nil else {
        throw CoreFailure(code: "invalid_input", message: "requestFlowCancel accepts no arguments.")
      }
      return ["cancelled": EngineStageProfiler.shared.cancel()]
    default:
      return nil
    }
  }
}
