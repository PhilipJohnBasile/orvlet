// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import LocalAuthentication
import Security

/// A key-agreement private key that unwraps a vault's passphrase. The Secure Enclave key never
/// exposes its private scalar: `dataRepresentation` is an opaque blob only this Mac's Secure Enclave
/// can use (specs/encrypted-model-vaults.md, "Keys").
public protocol VaultKeyAgreementKey {
  var publicKeyX963: Data { get }
  var dataRepresentation: Data { get }
  func sharedSecret(with peer: P256.KeyAgreement.PublicKey) throws -> SharedSecret
}

/// Creates and restores the vault keys of one kind.
public protocol VaultKeyProvider {
  /// The envelope's `keyProvider` value; an envelope of another provider is refused.
  var name: String { get }
  func isAvailable() -> Bool
  func createKey(context: LAContext) throws -> any VaultKeyAgreementKey
  func restoreKey(_ data: Data, context: LAContext) throws -> any VaultKeyAgreementKey
}

/// Genuine Secure Enclave P-256 key-agreement keys (CryptoKit). With `.userPresence` every use of the
/// key needs Touch ID, an Apple Watch or the Mac password, enforced by the Secure Enclave itself.
public struct SecureEnclaveVaultKeyProvider: VaultKeyProvider {
  public enum Policy: Sendable {
    /// Production: private-key use needs user presence.
    case userPresence
    /// Tests only (`orvlet-model-vault-testkit`): a real Secure Enclave key without a presence
    /// requirement, so tests on real hardware never show a prompt.
    case noUserPresenceForTesting
  }

  public let policy: Policy
  public var name: String { "secure-enclave" }

  public init(policy: Policy) { self.policy = policy }

  public func isAvailable() -> Bool { SecureEnclave.isAvailable }

  public func createKey(context: LAContext) throws -> any VaultKeyAgreementKey {
    guard SecureEnclave.isAvailable else { throw VaultError.secureEnclaveUnavailable }
    var flags: SecAccessControlCreateFlags = [.privateKeyUsage]
    if policy == .userPresence { flags.insert(.userPresence) }
    var error: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(kCFAllocatorDefault,
      kSecAttrAccessibleWhenUnlockedThisDeviceOnly, flags, &error) else {
      throw VaultError.secureEnclaveUnavailable
    }
    do {
      return SecureEnclaveKey(try SecureEnclave.P256.KeyAgreement.PrivateKey(compactRepresentable: false,
        accessControl: access, authenticationContext: context))
    } catch {
      throw VaultError.classify(error, fallback: .secureEnclaveUnavailable)
    }
  }

  public func restoreKey(_ data: Data, context: LAContext) throws -> any VaultKeyAgreementKey {
    guard SecureEnclave.isAvailable else { throw VaultError.secureEnclaveUnavailable }
    do {
      return SecureEnclaveKey(try SecureEnclave.P256.KeyAgreement.PrivateKey(dataRepresentation: data,
        authenticationContext: context))
    } catch {
      // A blob from another Mac or another key, or a changed one: the Secure Enclave refuses it.
      throw VaultError.classify(error, fallback: .foreignVault)
    }
  }
}

struct SecureEnclaveKey: VaultKeyAgreementKey {
  let key: SecureEnclave.P256.KeyAgreement.PrivateKey
  init(_ key: SecureEnclave.P256.KeyAgreement.PrivateKey) { self.key = key }
  var publicKeyX963: Data { key.publicKey.x963Representation }
  var dataRepresentation: Data { key.dataRepresentation }
  func sharedSecret(with peer: P256.KeyAgreement.PublicKey) throws -> SharedSecret {
    do { return try key.sharedSecretFromKeyAgreement(with: peer) }
    catch { throw VaultError.classify(error, fallback: .authenticationFailed) }
  }
}

/// What the helper reports, as stable codes (never a passphrase, path or system error text).
public enum VaultError: Error, Equatable, Sendable {
  case invalidRequest
  case secureEnclaveUnavailable
  case authenticationUnavailable
  case authenticationCancelled
  case authenticationFailed
  case envelopeInvalid
  case foreignVault
  case imageExists
  case imageMissing
  case imageCreateFailed
  case imageAttachFailed
  case incorrectPassphrase
  case passphraseChangeFailed
  case rotationRecoveryRequired
  case imageStillAttached
  case ioFailed

  public var code: String {
    switch self {
    case .invalidRequest: "invalid_request"
    case .secureEnclaveUnavailable: "secure_enclave_unavailable"
    case .authenticationUnavailable: "authentication_unavailable"
    case .authenticationCancelled: "authentication_cancelled"
    case .authenticationFailed: "authentication_failed"
    case .envelopeInvalid: "envelope_invalid"
    case .foreignVault: "foreign_vault"
    case .imageExists: "image_exists"
    case .imageMissing: "image_missing"
    case .imageCreateFailed: "image_create_failed"
    case .imageAttachFailed: "image_attach_failed"
    case .incorrectPassphrase: "incorrect_passphrase"
    case .passphraseChangeFailed: "passphrase_change_failed"
    case .rotationRecoveryRequired: "rotation_recovery_required"
    case .imageStillAttached: "image_still_attached"
    case .ioFailed: "io_failed"
    }
  }

  /// Maps LocalAuthentication and Security errors to codes; anything else is `fallback`.
  static func classify(_ error: any Error, fallback: VaultError) -> VaultError {
    if let vault = error as? VaultError { return vault }
    let nsError = error as NSError
    if nsError.domain == LAError.errorDomain {
      switch LAError.Code(rawValue: nsError.code) {
      case .userCancel, .appCancel, .systemCancel, .userFallback: return .authenticationCancelled
      case .authenticationFailed: return .authenticationFailed
      case .notInteractive, .passcodeNotSet, .biometryNotAvailable, .biometryNotEnrolled, .biometryLockout:
        return .authenticationUnavailable
      default: return fallback
      }
    }
    if nsError.domain == NSOSStatusErrorDomain {
      switch OSStatus(nsError.code) {
      case errSecUserCanceled: return .authenticationCancelled
      case errSecAuthFailed: return .authenticationFailed
      case errSecInteractionNotAllowed: return .authenticationUnavailable
      default: return fallback
      }
    }
    return fallback
  }
}
