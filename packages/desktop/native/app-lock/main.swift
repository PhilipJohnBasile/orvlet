// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Orvlet app lock helper (specs/desktop-app-lock-v153-row-1025.md, "Authentication"). It asks macOS
// LocalAuthentication to authenticate the device owner: Touch ID, Apple Watch or the Mac login
// password, whichever macOS offers. It never decides on its own that the person is authenticated.
//
//   orvlet-app-lock status        one JSON line; never shows anything
//   orvlet-app-lock authenticate  shows the macOS sheet; one JSON line with the outcome
//
// While `authenticate` waits, the helper reads its standard input. End of input (Main closed it,
// or Main is gone) invalidates the context, which dismisses the sheet, and the helper exits.
import Foundation
import LocalAuthentication

private let reason = "unlock Orvlet"
private let promptTimeoutSeconds: Double = 120

private func answer(_ object: [String: Any]) -> Never {
  let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{\"ok\":false,\"error\":\"failed\"}".utf8)
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
  exit(object["ok"] as? Bool == true ? 0 : 1)
}

private func method(_ context: LAContext) -> String {
  guard context.canEvaluatePolicy(DeviceOwnerPolicy.preferred(for: context), error: nil) else { return "none" }
  // Evaluating biometric availability fills in biometryType; it shows nothing.
  _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
  if context.biometryType == .touchID { return "touchID" }
  if #available(macOS 14.0, *), context.biometryType == .opticID { return "opticID" }
  return "password"
}

/// Maps a LocalAuthentication error to the helper's small vocabulary. Anything unknown is a failure.
private func classify(_ error: Error?) -> String {
  guard let error = error as? LAError else { return "failed" }
  switch error.code {
  case .userCancel, .systemCancel, .appCancel, .userFallback: return "cancelled"
  case .passcodeNotSet, .biometryNotAvailable, .biometryNotEnrolled, .notInteractive: return "unavailable"
  default: return "failed"
  }
}

private final class Outcome: @unchecked Sendable {
  private let lock = NSLock()
  private var stored: [String: Any]?
  func set(_ value: [String: Any]) { lock.withLock { if stored == nil { stored = value } } }
  var value: [String: Any]? { lock.withLock { stored } }
}

private func status() -> Never {
  let context = LAContext()
  let available = context.canEvaluatePolicy(DeviceOwnerPolicy.preferred(for: context), error: nil)
  answer(["ok": true, "available": available, "method": method(context)])
}

private func authenticate() -> Never {
  let context = LAContext()
  context.localizedReason = reason
  var availability: NSError?
  guard context.canEvaluatePolicy(DeviceOwnerPolicy.preferred(for: context), error: &availability) else {
    answer(["ok": false, "error": "unavailable"])
  }
  let outcome = Outcome()
  let done = DispatchSemaphore(value: 0)

  // Main closing standard input cancels the prompt (screen lock, quit, Main gone).
  let input = FileHandle.standardInput
  DispatchQueue.global(qos: .userInitiated).async {
    while true {
      let chunk = input.availableData
      if chunk.isEmpty { break }
    }
    outcome.set(["ok": false, "error": "cancelled"])
    context.invalidate()
    done.signal()
  }

  DeviceOwnerPolicy.evaluate(context, reason: reason) { success, error, _ in
    outcome.set(success ? ["ok": true] : ["ok": false, "error": classify(error)])
    done.signal()
  }
  if done.wait(timeout: .now() + promptTimeoutSeconds) != .success {
    outcome.set(["ok": false, "error": "timeout"])
    context.invalidate()
  }
  answer(outcome.value ?? ["ok": false, "error": "failed"])
}

let arguments = CommandLine.arguments.dropFirst()
switch arguments.first {
case "status": status()
case "authenticate": authenticate()
default:
  FileHandle.standardError.write(Data("usage: orvlet-app-lock status|authenticate\n".utf8))
  answer(["ok": false, "error": "usage"])
}
