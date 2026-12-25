// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation
import LocalAuthentication

/// The vault operations behind the helper's stdio protocol (specs/encrypted-model-vaults.md). Every
/// operation that creates or uses a vault key first authenticates the person explicitly; the random
/// image passphrase exists only in this process's memory and on the disk tool's stdin.
public struct VaultService {
  public let keys: any VaultKeyProvider
  public let authenticator: any VaultAuthenticator
  public let images: DiskImageTool

  public init(keys: any VaultKeyProvider, authenticator: any VaultAuthenticator, images: DiskImageTool = DiskImageTool()) {
    self.keys = keys
    self.authenticator = authenticator
    self.images = images
  }

  public struct Availability: Codable, Equatable, Sendable {
    public let secureEnclave: Bool
    public let authentication: String
  }

  public func availability() -> Availability {
    Availability(secureEnclave: keys.isAvailable(), authentication: authenticator.method())
  }

  /// Creates the vault: authenticates, makes a vault key, seals a new random passphrase to it, writes
  /// the envelope, creates the encrypted image and attaches it. Anything this call created is removed
  /// again when a later step fails.
  public func create(vaultId: String, image: URL, envelope envelopeURL: URL, mountPoint: URL,
    volumeName: String, sizeBytes: UInt64) throws -> VaultAttachment {
    guard VaultIdentifier.valid(vaultId), sizeBytes >= 64 << 20 else { throw VaultError.invalidRequest }
    guard keys.isAvailable() else { throw VaultError.secureEnclaveUnavailable }
    guard !FileManager.default.fileExists(atPath: image.path), !FileManager.default.fileExists(atPath: envelopeURL.path) else {
      throw VaultError.imageExists
    }
    let context = try authenticator.authenticate(reason: "create an encrypted Orvlet model vault")
    defer { context.invalidate() }
    let key = try keys.createKey(context: context)
    var passphrase = Self.newPassphrase()
    defer { Self.zero(&passphrase) }
    let envelope = try VaultEnvelope.wrap(passphrase: passphrase, vaultId: vaultId, recipient: key, provider: keys.name)
    try envelope.write(to: envelopeURL)
    do {
      try images.create(at: image, volumeName: volumeName, sizeBytes: sizeBytes, passphrase: passphrase)
      let attachment = try images.attach(image, at: mountPoint, passphrase: passphrase)
      // Spotlight is asked not to index the private volume.
      FileManager.default.createFile(atPath: mountPoint.appendingPathComponent(".metadata_never_index").path, contents: Data())
      return attachment
    } catch {
      try? FileManager.default.removeItem(at: image)
      Self.wipe(envelopeURL)
      throw error
    }
  }

  /// Unlocks the vault: authenticates, restores the vault key, opens the passphrase and attaches the
  /// image. When a key rotation was interrupted after the image's passphrase changed, the pending
  /// envelope holds the new passphrase; it is tried with the same authentication and then committed.
  public func unlock(vaultId: String, image: URL, envelope envelopeURL: URL, pending pendingURL: URL?,
    mountPoint: URL) throws -> VaultAttachment {
    guard VaultIdentifier.valid(vaultId) else { throw VaultError.invalidRequest }
    if let pendingURL, pendingURL.resolvingSymlinksInPath() == envelopeURL.resolvingSymlinksInPath() {
      throw VaultError.invalidRequest
    }
    guard FileManager.default.fileExists(atPath: image.path) else { throw VaultError.imageMissing }
    let current = try VaultEnvelope.read(envelopeURL)
    _ = try current.parts(vaultId: vaultId, provider: keys.name)
    let pending = pendingURL.flatMap { try? VaultEnvelope.read($0) }
    let context = try authenticator.authenticate(reason: "unlock an encrypted Orvlet model vault")
    defer { context.invalidate() }
    var passphrase = try open(current, vaultId: vaultId, context: context)
    defer { Self.zero(&passphrase) }
    do {
      let attachment = try images.attach(image, at: mountPoint, passphrase: passphrase)
      // The current envelope opened the image, so the pending passphrase was never installed.
      if let pendingURL { _ = unlink(pendingURL.path) }
      return attachment
    } catch VaultError.incorrectPassphrase {
      guard let pending, let pendingURL else { throw VaultError.incorrectPassphrase }
      var next = try open(pending, vaultId: vaultId, context: context)
      defer { Self.zero(&next) }
      let attachment = try images.attach(image, at: mountPoint, passphrase: next)
      // The image already uses the pending passphrase: make its envelope the current one.
      if rename(pendingURL.path, envelopeURL.path) != 0 {
        try? images.eject(attachment.device)
        throw VaultError.rotationRecoveryRequired
      }
      return attachment
    }
  }

  /// Rotates the vault key and the image passphrase. The new envelope is written to `pending` before
  /// the image changes, and replaces the current one only afterwards, so an interruption at any step
  /// leaves a passphrase that opens the image (see `unlock`).
  public func rotate(vaultId: String, image: URL, envelope envelopeURL: URL, pending pendingURL: URL) throws {
    guard VaultIdentifier.valid(vaultId) else { throw VaultError.invalidRequest }
    guard FileManager.default.fileExists(atPath: image.path) else { throw VaultError.imageMissing }
    var pendingInfo = stat()
    guard lstat(pendingURL.path, &pendingInfo) != 0 else { throw VaultError.rotationRecoveryRequired }
    guard errno == ENOENT else { throw VaultError.ioFailed }
    guard try images.attachedDevices(of: image).isEmpty else { throw VaultError.imageStillAttached }
    let current = try VaultEnvelope.read(envelopeURL)
    _ = try current.parts(vaultId: vaultId, provider: keys.name)
    let context = try authenticator.authenticate(reason: "replace the key of an encrypted Orvlet model vault")
    defer { context.invalidate() }
    var old = try open(current, vaultId: vaultId, context: context)
    defer { Self.zero(&old) }
    let key = try keys.createKey(context: context)
    var new = Self.newPassphrase()
    defer { Self.zero(&new) }
    let next = try VaultEnvelope.wrap(passphrase: new, vaultId: vaultId, recipient: key, provider: keys.name)
    try next.write(to: pendingURL)
    // Keep the pending envelope until unlock can determine which passphrase actually opens the image.
    try images.changePassphrase(image, from: old, to: new)
    guard rename(pendingURL.path, envelopeURL.path) == 0 else { throw VaultError.rotationRecoveryRequired }
  }

  func open(_ envelope: VaultEnvelope, vaultId: String, context: LAContext) throws -> Data {
    let parts = try envelope.parts(vaultId: vaultId, provider: keys.name)
    let key = try keys.restoreKey(parts.sealedKey, context: context)
    return try envelope.open(vaultId: vaultId, key: key, provider: keys.name)
  }

  /// 32 random bytes from the system generator, base64: what the disk image is encrypted with.
  static func newPassphrase() -> Data {
    Data(SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }.base64EncodedString().utf8)
  }

  static func zero(_ data: inout Data) {
    data.withUnsafeMutableBytes { if let base = $0.baseAddress { _ = memset_s(base, $0.count, 0, $0.count) } }
  }

  /// Overwrites a small file with zeros, flushes it and unlinks it.
  public static func wipe(_ url: URL) {
    let descriptor = Darwin.open(url.path, O_WRONLY | O_NOFOLLOW | O_CLOEXEC)
    if descriptor >= 0 {
      var info = stat()
      if fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_size > 0 {
        let zeros = [UInt8](repeating: 0, count: Int(info.st_size))
        _ = zeros.withUnsafeBytes { pwrite(descriptor, $0.baseAddress, $0.count, 0) }
        _ = fcntl(descriptor, F_FULLFSYNC) == 0 || fsync(descriptor) == 0
      }
      close(descriptor)
    }
    unlink(url.path)
  }
}
