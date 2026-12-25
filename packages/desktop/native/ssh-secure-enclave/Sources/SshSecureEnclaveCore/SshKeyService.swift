// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Foundation
import LocalAuthentication

/// The operations behind the helper's stdio protocol (specs/ssh-agent-secure-enclave-v153-row-1155.md).
public struct SshKeyService {
  public static let signReason = "Use Touch ID to sign with this Orvlet SSH key"
  public static let maxSignBytes = 256 * 1024

  public let keys: any SshKeyProvider
  public let authenticator: any SshAuthenticator

  public init(keys: any SshKeyProvider, authenticator: any SshAuthenticator) {
    self.keys = keys
    self.authenticator = authenticator
  }

  public struct Identity: Equatable, Sendable {
    public let id: String
    public let publicKey: String
    public let comment: String
  }

  public func availability() -> (secureEnclave: Bool, biometry: Bool) {
    (keys.isAvailable(), authenticator.canAuthenticate())
  }

  /// The identities of this provider; files of another provider are not offered.
  public func list(store: SshKeyStore) throws -> [Identity] {
    try store.list().filter { $0.keyProvider == keys.name }.map(Self.identity)
  }

  /// Creates a key in the Secure Enclave and writes its file. Shows nothing.
  public func generate(store: SshKeyStore, now: Date = Date()) throws -> Identity {
    guard keys.isAvailable() else { throw SshKeyError.secureEnclaveUnavailable }
    // A Touch ID-bound key cannot be made without an enrolled finger.
    guard authenticator.canAuthenticate() else { throw SshKeyError.biometryUnavailable }
    try store.prepare()
    let context = authenticator.quietContext()
    defer { context.invalidate() }
    let key = try keys.createKey(context: context)
    let publicKey = key.publicKeyX963
    guard publicKey.count == 65, publicKey.first == 0x04 else { throw SshKeyError.keyInvalid }
    let record = SshKeyRecord(
      version: 1,
      id: SshKeyRecord.idPrefix + UUID().uuidString.lowercased(),
      keyProvider: keys.name,
      publicKey: publicKey.base64EncodedString(),
      keyData: key.dataRepresentation.base64EncodedString(),
      createdAt: ISO8601DateFormatter().string(from: now))
    try store.write(record)
    return Self.identity(record)
  }

  /// Touch ID, then one ECDSA P-256 signature, verified against the file's public key before it is returned.
  public func sign(store: SshKeyStore, id: String, data: Data) throws -> Data {
    guard data.count <= Self.maxSignBytes else { throw SshKeyError.invalidRequest }
    guard keys.isAvailable() else { throw SshKeyError.secureEnclaveUnavailable }
    let record = try store.read(id: id)
    guard record.keyProvider == keys.name else { throw SshKeyError.foreignKey }
    let expected = try record.publicKeyBytes()
    let blob = try record.keyDataBytes()
    let context = try authenticator.authenticate(reason: Self.signReason)
    defer { context.invalidate() }
    let key = try keys.restoreKey(blob, context: context)
    guard key.publicKeyX963 == expected else { throw SshKeyError.foreignKey }
    let signature = try key.signatureDER(for: data)
    guard let publicKey = try? P256.Signing.PublicKey(x963Representation: expected),
      let parsed = try? P256.Signing.ECDSASignature(derRepresentation: signature),
      publicKey.isValidSignature(parsed, for: data) else { throw SshKeyError.authenticationFailed }
    return signature
  }

  static func identity(_ record: SshKeyRecord) -> Identity {
    Identity(id: record.id, publicKey: record.publicKey, comment: record.comment)
  }
}
