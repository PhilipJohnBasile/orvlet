// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import LocalAuthentication
import Security

/// A P-256 signing key. A Secure Enclave key never exposes its private scalar: `dataRepresentation`
/// is an opaque blob only this Mac's Secure Enclave can use (specs/ssh-agent-secure-enclave-v153-row-1155.md).
public protocol SshSigningKey {
  var publicKeyX963: Data { get }
  var dataRepresentation: Data { get }
  /// ECDSA P-256 over SHA-256 of `data`, DER encoded.
  func signatureDER(for data: Data) throws -> Data
}

/// Creates and restores the keys of one kind.
public protocol SshKeyProvider {
  /// The key file's `keyProvider` value; a file of another provider is refused.
  var name: String { get }
  func isAvailable() -> Bool
  func createKey(context: LAContext) throws -> any SshSigningKey
  func restoreKey(_ data: Data, context: LAContext) throws -> any SshSigningKey
}

/// Genuine Secure Enclave P-256 signing keys (CryptoKit).
public struct SecureEnclaveSshKeyProvider: SshKeyProvider {
  public enum Policy: Sendable {
    /// Production: every use of the key needs a match of the currently enrolled Touch ID set.
    case biometryCurrentSet
    /// Tests only (`orvlet-ssh-secure-enclave-testkit`): a real Secure Enclave key without a
    /// Touch ID requirement, so tests on real hardware never show a prompt.
    case noAuthenticationForTesting
  }

  public let policy: Policy
  public var name: String { policy == .biometryCurrentSet ? "secure-enclave" : "secure-enclave-testkit" }

  public init(policy: Policy) { self.policy = policy }

  public func isAvailable() -> Bool { SecureEnclave.isAvailable }

  public func createKey(context: LAContext) throws -> any SshSigningKey {
    guard SecureEnclave.isAvailable else { throw SshKeyError.secureEnclaveUnavailable }
    var flags: SecAccessControlCreateFlags = [.privateKeyUsage]
    if policy == .biometryCurrentSet { flags.insert(.biometryCurrentSet) }
    var error: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(kCFAllocatorDefault,
      kSecAttrAccessibleWhenUnlockedThisDeviceOnly, flags, &error) else {
      throw SshKeyError.secureEnclaveUnavailable
    }
    do {
      return SecureEnclaveSigningKey(try SecureEnclave.P256.Signing.PrivateKey(compactRepresentable: false,
        accessControl: access, authenticationContext: context))
    } catch {
      throw SshKeyError.classify(error, fallback: .secureEnclaveUnavailable)
    }
  }

  public func restoreKey(_ data: Data, context: LAContext) throws -> any SshSigningKey {
    guard SecureEnclave.isAvailable else { throw SshKeyError.secureEnclaveUnavailable }
    do {
      return SecureEnclaveSigningKey(try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: data,
        authenticationContext: context))
    } catch {
      // A blob from another Mac or a changed one: the Secure Enclave refuses it.
      throw SshKeyError.classify(error, fallback: .foreignKey)
    }
  }
}

struct SecureEnclaveSigningKey: SshSigningKey {
  let key: SecureEnclave.P256.Signing.PrivateKey
  init(_ key: SecureEnclave.P256.Signing.PrivateKey) { self.key = key }
  var publicKeyX963: Data { key.publicKey.x963Representation }
  var dataRepresentation: Data { key.dataRepresentation }
  func signatureDER(for data: Data) throws -> Data {
    do { return try key.signature(for: data).derRepresentation }
    catch { throw SshKeyError.classify(error, fallback: .authenticationFailed) }
  }
}

/// What the helper reports, as stable codes (never key material, a path or system error text).
public enum SshKeyError: Error, Equatable, Sendable {
  case invalidRequest
  case secureEnclaveUnavailable
  case biometryUnavailable
  case authenticationCancelled
  case authenticationFailed
  case keyMissing
  case keyInvalid
  case foreignKey
  case ioFailed

  public var code: String {
    switch self {
    case .invalidRequest: "invalid_request"
    case .secureEnclaveUnavailable: "secure_enclave_unavailable"
    case .biometryUnavailable: "biometry_unavailable"
    case .authenticationCancelled: "authentication_cancelled"
    case .authenticationFailed: "authentication_failed"
    case .keyMissing: "key_missing"
    case .keyInvalid: "key_invalid"
    case .foreignKey: "foreign_key"
    case .ioFailed: "io_failed"
    }
  }

  /// Maps LocalAuthentication and Security errors to codes; anything else is `fallback`.
  public static func classify(_ error: any Error, fallback: SshKeyError) -> SshKeyError {
    if let known = error as? SshKeyError { return known }
    let nsError = error as NSError
    if nsError.domain == LAError.errorDomain {
      switch LAError.Code(rawValue: nsError.code) {
      case .userCancel, .appCancel, .systemCancel, .userFallback: return .authenticationCancelled
      case .authenticationFailed: return .authenticationFailed
      case .notInteractive, .passcodeNotSet, .biometryNotAvailable, .biometryNotEnrolled, .biometryLockout,
        .biometryNotPaired, .biometryDisconnected:
        return .biometryUnavailable
      default: return fallback
      }
    }
    if nsError.domain == NSOSStatusErrorDomain {
      switch OSStatus(nsError.code) {
      case errSecUserCanceled: return .authenticationCancelled
      case errSecAuthFailed: return .authenticationFailed
      case errSecInteractionNotAllowed: return .biometryUnavailable
      default: return fallback
      }
    }
    return fallback
  }
}
