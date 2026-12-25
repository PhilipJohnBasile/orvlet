// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import LocalAuthentication

/// Explicit OS authentication before a vault key is created or used (specs/encrypted-model-vaults.md,
/// "Authentication"). Production shows the macOS sheet (Touch ID, Apple Watch or the Mac password);
/// tests inject an authenticator that never shows anything.
public protocol VaultAuthenticator {
  /// Whether this Mac can authenticate its user now (a password is set); shows nothing.
  func canAuthenticate() -> Bool
  /// What the Mac offers: `touchID`, `opticID`, `password` or `none`; shows nothing.
  func method() -> String
  /// Authenticates the person and returns the evaluated context, which the Secure Enclave then
  /// accepts for the key operation. Throws `authenticationCancelled` or `authenticationUnavailable`.
  func authenticate(reason: String) throws -> LAContext
}

public struct LocalAuthenticationAuthenticator: VaultAuthenticator {
  /// How long the system sheet may wait for the person.
  public let timeout: TimeInterval

  public init(timeout: TimeInterval = 120) { self.timeout = timeout }

  public func canAuthenticate() -> Bool {
    LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
  }

  public func method() -> String {
    let context = LAContext()
    guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else { return "none" }
    _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
    switch context.biometryType {
    case .touchID: return "touchID"
    case .opticID: return "opticID"
    default: return "password"
    }
  }

  public func authenticate(reason: String) throws -> LAContext {
    let context = LAContext()
    context.localizedReason = reason
    var availability: NSError?
    guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &availability) else {
      throw VaultError.authenticationUnavailable
    }
    let done = DispatchSemaphore(value: 0)
    let outcome = AuthenticationOutcome()
    context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, error in
      outcome.set(success ? nil : VaultError.classify(error ?? VaultError.authenticationFailed, fallback: .authenticationFailed))
      done.signal()
    }
    guard done.wait(timeout: .now() + timeout) == .success else {
      context.invalidate()
      throw VaultError.authenticationCancelled
    }
    if let failure = outcome.failure { throw failure }
    return context
  }
}

private final class AuthenticationOutcome: @unchecked Sendable {
  private let lock = NSLock()
  private var stored: VaultError?
  func set(_ value: VaultError?) { lock.withLock { stored = value } }
  var failure: VaultError? { lock.withLock { stored } }
}
