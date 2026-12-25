// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import Foundation
import LocalAuthentication

/// Explicit Touch ID before each signature (specs/ssh-agent-secure-enclave-v153-row-1155.md).
/// Production shows the macOS Touch ID sheet; tests inject an authenticator that never shows anything.
public protocol SshAuthenticator {
  /// Whether Touch ID can evaluate now (a sensor and an enrolled finger, not locked out); shows nothing.
  func canAuthenticate() -> Bool
  /// Asks for Touch ID and returns the evaluated context, which the Secure Enclave then accepts for
  /// one key operation. Throws `authenticationCancelled`, `authenticationFailed` or `biometryUnavailable`.
  func authenticate(reason: String) throws -> LAContext
  /// A context for creating a key or reading its public half; never shows anything.
  func quietContext() -> LAContext
}

public struct TouchIdAuthenticator: SshAuthenticator {
  /// How long the system sheet may wait for the person.
  public let timeout: TimeInterval

  public init(timeout: TimeInterval = 120) { self.timeout = timeout }

  public func canAuthenticate() -> Bool {
    LAContext().canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
  }

  public func quietContext() -> LAContext {
    let context = LAContext()
    context.interactionNotAllowed = true
    return context
  }

  public func authenticate(reason: String) throws -> LAContext {
    let context = LAContext()
    context.localizedReason = reason
    // No password fallback: the key itself accepts only the current Touch ID set.
    context.localizedFallbackTitle = ""
    context.touchIDAuthenticationAllowableReuseDuration = 0
    guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) else {
      throw SshKeyError.biometryUnavailable
    }
    let done = DispatchSemaphore(value: 0)
    let outcome = AuthenticationOutcome()
    context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason) { success, error in
      outcome.set(success ? nil : SshKeyError.classify(error ?? SshKeyError.authenticationFailed, fallback: .authenticationFailed))
      done.signal()
    }
    guard done.wait(timeout: .now() + timeout) == .success else {
      context.invalidate()
      throw SshKeyError.authenticationCancelled
    }
    if let failure = outcome.failure { throw failure }
    return context
  }
}

private final class AuthenticationOutcome: @unchecked Sendable {
  private let lock = NSLock()
  private var stored: SshKeyError?
  func set(_ value: SshKeyError?) { lock.withLock { stored = value } }
  var failure: SshKeyError? { lock.withLock { stored } }
}
