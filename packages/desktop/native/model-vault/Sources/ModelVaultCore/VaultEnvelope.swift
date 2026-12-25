// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation

/// A vault's wrapped passphrase (specs/encrypted-model-vaults.md, "Keys"). ECIES with the vault key as
/// recipient: an ephemeral P-256 key agrees a secret with the vault key's public key, HKDF-SHA256
/// derives a 256-bit key bound to both public keys and the vault id, and AES-256-GCM seals the
/// passphrase with every other field as additional data. Opening needs the vault key's private half,
/// which for a Secure Enclave key means the Secure Enclave and, in production, user presence.
public struct VaultEnvelope: Codable, Equatable, Sendable {
  public static let currentFormat = "orvlet-model-vault-envelope-1"
  static let derivationInfo = "orvlet.model-vault.passphrase.v1"

  public let format: String
  public let vaultId: String
  public let keyProvider: String
  /// The vault key's opaque representation (for the Secure Enclave, a blob only this Mac can use).
  public let sealedKey: String
  public let recipientPublicKey: String
  public let ephemeralPublicKey: String
  /// AES-GCM combined form: nonce, ciphertext and tag.
  public let sealedPassphrase: String

  /// Seals `passphrase` to `recipient`.
  public static func wrap(passphrase: Data, vaultId: String, recipient: any VaultKeyAgreementKey,
    provider: String) throws -> VaultEnvelope {
    guard VaultIdentifier.valid(vaultId), !passphrase.isEmpty else { throw VaultError.invalidRequest }
    let ephemeral = P256.KeyAgreement.PrivateKey()
    let recipientPublic: P256.KeyAgreement.PublicKey
    do { recipientPublic = try P256.KeyAgreement.PublicKey(x963Representation: recipient.publicKeyX963) }
    catch { throw VaultError.envelopeInvalid }
    let shared = try ephemeral.sharedSecretFromKeyAgreement(with: recipientPublic)
    let ephemeralPublic = ephemeral.publicKey.x963Representation
    let key = derive(shared, ephemeral: ephemeralPublic, recipient: recipient.publicKeyX963, vaultId: vaultId)
    let associated = associatedData(format: currentFormat, vaultId: vaultId, provider: provider,
      sealedKey: recipient.dataRepresentation, recipient: recipient.publicKeyX963, ephemeral: ephemeralPublic)
    let box = try AES.GCM.seal(passphrase, using: key, authenticating: associated)
    guard let combined = box.combined else { throw VaultError.envelopeInvalid }
    return VaultEnvelope(format: currentFormat, vaultId: vaultId, keyProvider: provider,
      sealedKey: recipient.dataRepresentation.base64EncodedString(),
      recipientPublicKey: recipient.publicKeyX963.base64EncodedString(),
      ephemeralPublicKey: ephemeralPublic.base64EncodedString(), sealedPassphrase: combined.base64EncodedString())
  }

  /// The decoded fields, after checking that this envelope belongs to `vaultId` and `provider`.
  public func parts(vaultId expected: String, provider: String) throws -> (sealedKey: Data, recipient: Data,
    ephemeral: P256.KeyAgreement.PublicKey, sealed: AES.GCM.SealedBox) {
    guard format == Self.currentFormat else { throw VaultError.envelopeInvalid }
    guard vaultId == expected, keyProvider == provider else { throw VaultError.foreignVault }
    guard let sealedKey = Data(base64Encoded: sealedKey), !sealedKey.isEmpty,
      let recipient = Data(base64Encoded: recipientPublicKey),
      let ephemeralBytes = Data(base64Encoded: ephemeralPublicKey),
      let combined = Data(base64Encoded: sealedPassphrase),
      let ephemeral = try? P256.KeyAgreement.PublicKey(x963Representation: ephemeralBytes),
      let sealed = try? AES.GCM.SealedBox(combined: combined) else { throw VaultError.envelopeInvalid }
    return (sealedKey, recipient, ephemeral, sealed)
  }

  /// Opens the passphrase with the restored vault key. The key agreement is the operation the Secure
  /// Enclave authorizes; any changed field, another key or another vault fails authentication.
  public func open(vaultId expected: String, key: any VaultKeyAgreementKey, provider: String) throws -> Data {
    let parts = try parts(vaultId: expected, provider: provider)
    guard key.publicKeyX963 == parts.recipient else { throw VaultError.foreignVault }
    let shared = try key.sharedSecret(with: parts.ephemeral)
    let derived = Self.derive(shared, ephemeral: parts.ephemeral.x963Representation, recipient: parts.recipient,
      vaultId: expected)
    let associated = Self.associatedData(format: format, vaultId: expected, provider: provider,
      sealedKey: parts.sealedKey, recipient: parts.recipient, ephemeral: parts.ephemeral.x963Representation)
    do { return try AES.GCM.open(parts.sealed, using: derived, authenticating: associated) }
    catch { throw VaultError.envelopeInvalid }
  }

  static func derive(_ shared: SharedSecret, ephemeral: Data, recipient: Data, vaultId: String) -> SymmetricKey {
    shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: ephemeral + recipient,
      sharedInfo: Data((derivationInfo + "\0" + vaultId).utf8), outputByteCount: 32)
  }

  static func associatedData(format: String, vaultId: String, provider: String, sealedKey: Data,
    recipient: Data, ephemeral: Data) -> Data {
    var data = Data()
    for field in [Data(format.utf8), Data(vaultId.utf8), Data(provider.utf8), sealedKey, recipient, ephemeral] {
      withUnsafeBytes(of: UInt32(field.count).bigEndian) { data.append(contentsOf: $0) }
      data.append(field)
    }
    return data
  }

  // MARK: Files

  /// Reads an envelope file (a regular file of this user, at most 64 KiB, not a symbolic link).
  public static func read(_ url: URL) throws -> VaultEnvelope {
    let descriptor = Darwin.open(url.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard descriptor >= 0 else { throw errno == ENOENT ? VaultError.envelopeInvalid : VaultError.ioFailed }
    let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
    var info = stat()
    guard fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size > 0,
      info.st_size <= 64 * 1024, info.st_uid == getuid() else { throw VaultError.envelopeInvalid }
    guard let data = try? handle.readToEnd(),
      let envelope = try? JSONDecoder().decode(VaultEnvelope.self, from: data) else { throw VaultError.envelopeInvalid }
    return envelope
  }

  /// Writes the envelope with mode 0600 to a temporary name, flushes it and renames it into place.
  public func write(to url: URL) throws {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .prettyPrinted]
    guard let data = try? encoder.encode(self) else { throw VaultError.ioFailed }
    let temporary = url.deletingLastPathComponent()
      .appendingPathComponent(".\(url.lastPathComponent).\(UUID().uuidString).tmp")
    let descriptor = Darwin.open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard descriptor >= 0 else { throw VaultError.ioFailed }
    var ok = data.withUnsafeBytes { buffer in
      var done = 0
      while done < buffer.count {
        let wrote = Darwin.write(descriptor, buffer.baseAddress! + done, buffer.count - done)
        if wrote < 0, errno == EINTR { continue }
        guard wrote > 0 else { return false }
        done += wrote
      }
      return true
    }
    ok = ok && (fcntl(descriptor, F_FULLFSYNC) == 0 || fsync(descriptor) == 0)
    close(descriptor)
    guard ok, rename(temporary.path, url.path) == 0 else {
      unlink(temporary.path)
      throw VaultError.ioFailed
    }
  }
}

/// Vault ids are the lowercase UUIDs Main creates.
public enum VaultIdentifier {
  public static func valid(_ value: String) -> Bool {
    value.range(of: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", options: .regularExpression) != nil
  }
}
