// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import Darwin
import Foundation
import LocalAuthentication

public enum AuthFormat: String, Sendable, Equatable {
  case appLock = "app-lock"
  case deviceOwner = "device-owner"
}

public enum AuthAction: Sendable, Equatable {
  case status
  case authenticate(reason: String)
}

public struct AuthRequest: Sendable, Equatable {
  public let format: AuthFormat
  public let action: AuthAction

  public init(format: AuthFormat, action: AuthAction) {
    self.format = format
    self.action = action
  }
}

public enum AuthParseError: Error, Sendable, Equatable {
  case missingAction
  case invalidFormat(String)
  case invalidReason
  case unexpectedArguments
}

private final class SendableLAContext: @unchecked Sendable {
  let raw: LAContext

  init(_ context: LAContext = LAContext()) {
    self.raw = context
  }
}

private final class LockedOutcome: @unchecked Sendable {
  private let lock = NSLock()
  private var stored: (payload: [String: Any], exitCode: Int32)?

  func setIfEmpty(_ value: ([String: Any], Int32)) {
    lock.withLock {
      if stored == nil {
        stored = value
      }
    }
  }

  var value: ([String: Any], Int32)? {
    lock.withLock { stored }
  }
}

public enum AuthCommand {
  public static let defaultReason = "unlock Orvlet"
  public static let maxReasonLength = 200
  public static let promptTimeoutSeconds: Double = 120

  public static func parseArguments(_ args: [String]) -> Result<AuthRequest, AuthParseError> {
    var format: AuthFormat = .appLock
    var positional: [String] = []
    var explicitReason: String?
    var index = 0

    while index < args.count {
      let token = args[index]
      if token == "--format" {
        guard index + 1 < args.count else { return .failure(.invalidFormat("")) }
        let raw = args[index + 1]
        guard let parsed = AuthFormat(rawValue: raw) else {
          return .failure(.invalidFormat(raw))
        }
        format = parsed
        index += 2
      } else if token == "--reason" {
        guard index + 1 < args.count else { return .failure(.invalidReason) }
        explicitReason = args[index + 1]
        index += 2
      } else if token.hasPrefix("-") {
        return .failure(.unexpectedArguments)
      } else {
        positional.append(token)
        index += 1
      }
    }

    guard let actionToken = positional.first else {
      return .failure(.missingAction)
    }

    switch actionToken {
    case "status":
      guard positional.count == 1, explicitReason == nil else {
        return .failure(.unexpectedArguments)
      }
      return .success(AuthRequest(format: format, action: .status))

    case "authenticate":
      if format == .deviceOwner {
        let reasonValue: String?
        if let explicitReason {
          guard positional.count == 1 else { return .failure(.unexpectedArguments) }
          reasonValue = explicitReason
        } else {
          guard positional.count == 2 else { return .failure(.invalidReason) }
          reasonValue = positional[1]
        }
        guard let reason = reasonValue, !reason.isEmpty, reason.count <= maxReasonLength else {
          return .failure(.invalidReason)
        }
        return .success(AuthRequest(format: format, action: .authenticate(reason: reason)))
      }

      if let explicitReason {
        guard positional.count == 1 else { return .failure(.unexpectedArguments) }
        guard !explicitReason.isEmpty, explicitReason.count <= maxReasonLength else {
          return .failure(.invalidReason)
        }
        return .success(AuthRequest(format: format, action: .authenticate(reason: explicitReason)))
      }

      if positional.count == 1 {
        return .success(AuthRequest(format: format, action: .authenticate(reason: defaultReason)))
      }
      if positional.count == 2 {
        let reason = positional[1]
        guard !reason.isEmpty, reason.count <= maxReasonLength else {
          return .failure(.invalidReason)
        }
        return .success(AuthRequest(format: format, action: .authenticate(reason: reason)))
      }
      return .failure(.unexpectedArguments)

    default:
      return .failure(.unexpectedArguments)
    }
  }

  public static func classifyLAErrorCode(_ code: LAError.Code) -> String {
    switch code {
    case .userCancel, .systemCancel, .appCancel, .userFallback:
      return "cancelled"
    case .passcodeNotSet, .biometryNotAvailable, .biometryNotEnrolled, .notInteractive:
      return "unavailable"
    default:
      return "failed"
    }
  }

  public static func classifyError(_ error: Error?) -> (category: String, code: Int) {
    guard let nsError = error as NSError?, nsError.domain == LAError.errorDomain,
          let laCode = LAError.Code(rawValue: nsError.code)
    else {
      return ("failed", 0)
    }
    return (classifyLAErrorCode(laCode), nsError.code)
  }

  public static func formatStatusPayload(
    format: AuthFormat,
    available: Bool,
    method: String
  ) -> [String: Any] {
    switch format {
    case .appLock:
      let resolvedMethod = available ? method : "none"
      return ["ok": true, "available": available, "method": resolvedMethod]
    case .deviceOwner:
      let biometry: String
      switch method {
      case "touchID":
        biometry = "touchID"
      case "none":
        biometry = "none"
      default:
        biometry = "other"
      }
      return ["available": available, "biometry": biometry]
    }
  }

  public static func formatAuthenticateSuccess(
    format: AuthFormat,
    methodLabel: String
  ) -> ([String: Any], Int32) {
    switch format {
    case .appLock:
      return (["ok": true], 0)
    case .deviceOwner:
      return (["result": "success", "method": methodLabel], 0)
    }
  }

  public static func formatAuthenticateFailure(
    format: AuthFormat,
    category: String,
    laErrorCode: Int
  ) -> ([String: Any], Int32) {
    switch format {
    case .appLock:
      return (["ok": false, "error": category], 1)
    case .deviceOwner:
      let exitCode: Int32
      switch category {
      case "cancelled":
        exitCode = 1
      case "unavailable":
        exitCode = 3
      case "invalid":
        exitCode = 64
      default:
        exitCode = 2
      }
      return (["result": category, "code": laErrorCode], exitCode)
    }
  }

  private static func preferredPolicy(for context: LAContext) -> LAPolicy {
    if #available(macOS 15.0, *),
       context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometricsOrCompanion, error: nil)
    {
      return .deviceOwnerAuthenticationWithBiometricsOrCompanion
    }
    return .deviceOwnerAuthentication
  }

  private static func needsOwnerFallback(_ error: Error?) -> Bool {
    guard let code = (error as? LAError)?.code else { return false }
    if #available(macOS 15.0, *), code == .companionNotAvailable {
      return true
    }
    return [.userFallback, .biometryNotAvailable, .biometryNotEnrolled, .biometryLockout].contains(code)
  }

  private static func detectMethod(_ context: LAContext) -> String {
    guard context.canEvaluatePolicy(preferredPolicy(for: context), error: nil) else {
      return "none"
    }
    _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
    switch context.biometryType {
    case .touchID:
      return "touchID"
    case .opticID:
      return "opticID"
    default:
      return "password"
    }
  }

  private static func evaluatePolicy(
    _ contextBox: SendableLAContext,
    reason: String,
    reply: @escaping @Sendable (Bool, Error?, String) -> Void
  ) {
    let context = contextBox.raw
    context.touchIDAuthenticationAllowableReuseDuration = 0
    let policy = preferredPolicy(for: context)
    let owner = LAPolicy.deviceOwnerAuthentication
    let label = policy == owner ? "device-owner" : "biometrics-or-companion"
    if #available(macOS 15.0, *), policy == .deviceOwnerAuthenticationWithBiometricsOrCompanion {
      context.localizedFallbackTitle = "Use Password…"
    }
    context.evaluatePolicy(policy, localizedReason: reason) { success, error in
      if policy != owner, needsOwnerFallback(error) {
        contextBox.raw.localizedFallbackTitle = nil
        contextBox.raw.evaluatePolicy(owner, localizedReason: reason) { fallbackSuccess, fallbackError in
          reply(fallbackSuccess, fallbackError, "device-owner")
        }
      } else {
        reply(success, error, label)
      }
    }
  }

  public static func run(_ args: [String]) -> CommandResult {
    switch parseArguments(args) {
    case .failure:
      let isDeviceOwner = args.contains("device-owner")
      let payload: [String: Any] = isDeviceOwner
        ? ["result": "invalid"]
        : ["ok": false, "error": "usage"]
      return CommandResult(
        exitCode: 64,
        stdout: OrvletMacKitCLI.encodeJSONLine(payload),
        stderr: "usage: orvlet-mac-kit auth [--format app-lock|device-owner] <status|authenticate> [reason]\n"
      )

    case .success(let request):
      switch request.action {
      case .status:
        let context = LAContext()
        let available = context.canEvaluatePolicy(preferredPolicy(for: context), error: nil)
        let method = detectMethod(context)
        let payload = formatStatusPayload(format: request.format, available: available, method: method)
        return CommandResult(exitCode: 0, stdout: OrvletMacKitCLI.encodeJSONLine(payload))

      case .authenticate(let reason):
        return executeAuthenticate(format: request.format, reason: reason)
      }
    }
  }

  private static func executeAuthenticate(format: AuthFormat, reason: String) -> CommandResult {
    let contextBox = SendableLAContext()
    contextBox.raw.localizedReason = reason
    var availabilityError: NSError?
    guard contextBox.raw.canEvaluatePolicy(preferredPolicy(for: contextBox.raw), error: &availabilityError) else {
      let (payload, code) = formatAuthenticateFailure(
        format: format,
        category: "unavailable",
        laErrorCode: availabilityError?.code ?? 0
      )
      return CommandResult(exitCode: code, stdout: OrvletMacKitCLI.encodeJSONLine(payload))
    }

    let outcome = LockedOutcome()
    let done = DispatchSemaphore(value: 0)

    // Watch SIGTERM so Main can cancel prompts in either format cleanly.
    signal(SIGTERM, SIG_IGN)
    let termSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global(qos: .userInitiated))
    termSource.setEventHandler {
      outcome.setIfEmpty(formatAuthenticateFailure(format: format, category: "cancelled", laErrorCode: 0))
      contextBox.raw.invalidate()
      done.signal()
    }
    termSource.resume()

    // In app-lock format, Main closing stdin cancels the prompt (screen lock, quit, Main gone).
    if format == .appLock {
      let input = FileHandle.standardInput
      DispatchQueue.global(qos: .userInitiated).async {
        while true {
          let chunk = input.availableData
          if chunk.isEmpty { break }
        }
        outcome.setIfEmpty(formatAuthenticateFailure(format: format, category: "cancelled", laErrorCode: 0))
        contextBox.raw.invalidate()
        done.signal()
      }
    }

    evaluatePolicy(contextBox, reason: reason) { success, error, label in
      if success {
        outcome.setIfEmpty(formatAuthenticateSuccess(format: format, methodLabel: label))
      } else {
        let (category, laCode) = classifyError(error)
        outcome.setIfEmpty(formatAuthenticateFailure(format: format, category: category, laErrorCode: laCode))
      }
      done.signal()
    }

    if done.wait(timeout: .now() + promptTimeoutSeconds) != .success {
      outcome.setIfEmpty(formatAuthenticateFailure(format: format, category: "timeout", laErrorCode: 0))
      contextBox.raw.invalidate()
    }
    termSource.cancel()

    let (payload, exitCode) = outcome.value
      ?? formatAuthenticateFailure(format: format, category: "failed", laErrorCode: 0)
    return CommandResult(exitCode: exitCode, stdout: OrvletMacKitCLI.encodeJSONLine(payload))
  }
}
