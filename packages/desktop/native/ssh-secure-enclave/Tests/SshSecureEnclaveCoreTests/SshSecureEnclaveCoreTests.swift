// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation
import LocalAuthentication
import Testing
@testable import SshSecureEnclaveCore

// Row 1155 (specs/ssh-agent-secure-enclave-v153-row-1155.md). Real Secure Enclave keys here use the
// test-only policy without Touch ID and contexts that may not interact, so no prompt can appear.

struct SoftwareKey: SshSigningKey {
  let key: P256.Signing.PrivateKey
  var publicKeyX963: Data { key.publicKey.x963Representation }
  var dataRepresentation: Data { key.rawRepresentation }
  func signatureDER(for data: Data) throws -> Data { try key.signature(for: data).derRepresentation }
}

struct SoftwareProvider: SshKeyProvider {
  var name: String { "software-test" }
  func isAvailable() -> Bool { true }
  func createKey(context: LAContext) throws -> any SshSigningKey { SoftwareKey(key: P256.Signing.PrivateKey()) }
  func restoreKey(_ data: Data, context: LAContext) throws -> any SshSigningKey {
    guard let key = try? P256.Signing.PrivateKey(rawRepresentation: data) else { throw SshKeyError.foreignKey }
    return SoftwareKey(key: key)
  }
}

final class ScriptedAuthenticator: SshAuthenticator, @unchecked Sendable {
  var answer: SshKeyError?
  private(set) var reasons: [String] = []
  init(answer: SshKeyError? = nil) { self.answer = answer }
  func canAuthenticate() -> Bool { answer != .biometryUnavailable }
  func quietContext() -> LAContext {
    let context = LAContext()
    context.interactionNotAllowed = true
    return context
  }
  func authenticate(reason: String) throws -> LAContext {
    reasons.append(reason)
    if let answer { throw answer }
    return quietContext()
  }
}

func scratchStore() throws -> (SshKeyStore, URL) {
  let base = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("se1155-\(UUID().uuidString)")
  try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
  return (SshKeyStore(directory: base.appendingPathComponent("keys")), base)
}

func mode(_ path: String) -> mode_t {
  var info = stat()
  _ = lstat(path, &info)
  return info.st_mode & 0o777
}

@Test func softwareKeysRoundTripThroughFilesWithPrivateModes() throws {
  let (store, base) = try scratchStore()
  defer { try? FileManager.default.removeItem(at: base) }
  let auth = ScriptedAuthenticator()
  let service = SshKeyService(keys: SoftwareProvider(), authenticator: auth)
  let identity = try service.generate(store: store)
  #expect(SshKeyRecord.validId(identity.id))
  #expect(identity.comment.hasPrefix("orvlet-secure-enclave:"))
  #expect(auth.reasons.isEmpty, "creating a key asks for nothing")
  #expect(mode(store.directory.path) == 0o700)
  let file = store.directory.appendingPathComponent("\(identity.id.dropFirst(SshKeyRecord.idPrefix.count)).json")
  #expect(mode(file.path) == 0o600)
  #expect(try service.list(store: store) == [identity])

  let message = Data("ssh session data".utf8)
  let signature = try service.sign(store: store, id: identity.id, data: message)
  let publicKey = try P256.Signing.PublicKey(x963Representation: Data(base64Encoded: identity.publicKey)!)
  #expect(publicKey.isValidSignature(try P256.Signing.ECDSASignature(derRepresentation: signature), for: message))
  #expect(auth.reasons == [SshKeyService.signReason], "each signature authenticates once")
  let contents = try String(contentsOf: file, encoding: .utf8)
  #expect(!contents.contains("PRIVATE"))
}

@Test func cancelledOrUnavailableAuthenticationSignsNothing() throws {
  let (store, base) = try scratchStore()
  defer { try? FileManager.default.removeItem(at: base) }
  let auth = ScriptedAuthenticator()
  let service = SshKeyService(keys: SoftwareProvider(), authenticator: auth)
  let identity = try service.generate(store: store)
  auth.answer = .authenticationCancelled
  #expect(throws: SshKeyError.authenticationCancelled) { try service.sign(store: store, id: identity.id, data: Data([1])) }
  auth.answer = .biometryUnavailable
  #expect(throws: SshKeyError.biometryUnavailable) { try service.sign(store: store, id: identity.id, data: Data([1])) }
  #expect(throws: SshKeyError.biometryUnavailable) { try service.generate(store: store) }
}

@Test func changedForeignOrMissingKeyFilesAreRefused() throws {
  let (store, base) = try scratchStore()
  defer { try? FileManager.default.removeItem(at: base) }
  let service = SshKeyService(keys: SoftwareProvider(), authenticator: ScriptedAuthenticator())
  let identity = try service.generate(store: store)
  let file = store.directory.appendingPathComponent("\(identity.id.dropFirst(SshKeyRecord.idPrefix.count)).json")
  let original = try store.read(id: identity.id)

  // Another key's public half in the file: the restored key does not match it.
  let other = P256.Signing.PrivateKey().publicKey.x963Representation.base64EncodedString()
  let swapped = SshKeyRecord(version: 1, id: original.id, keyProvider: original.keyProvider, publicKey: other, keyData: original.keyData, createdAt: original.createdAt)
  try JSONEncoder().encode(swapped).write(to: file)
  #expect(throws: SshKeyError.foreignKey) { try service.sign(store: store, id: identity.id, data: Data([1])) }

  // A file of another provider is neither listed nor used.
  let foreign = SshKeyRecord(version: 1, id: original.id, keyProvider: "secure-enclave", publicKey: original.publicKey, keyData: original.keyData, createdAt: original.createdAt)
  try JSONEncoder().encode(foreign).write(to: file)
  #expect(try service.list(store: store).isEmpty)
  #expect(throws: SshKeyError.foreignKey) { try service.sign(store: store, id: identity.id, data: Data([1])) }

  try FileManager.default.removeItem(at: file)
  #expect(throws: SshKeyError.keyMissing) { try service.sign(store: store, id: identity.id, data: Data([1])) }
  #expect(throws: SshKeyError.invalidRequest) { try service.sign(store: store, id: "app.orvlet.ssh.secureenclave.../x", data: Data([1])) }
}

@Test func symbolicLinkFoldersAndFilesAreRefused() throws {
  let (store, base) = try scratchStore()
  defer { try? FileManager.default.removeItem(at: base) }
  let elsewhere = base.appendingPathComponent("elsewhere")
  try FileManager.default.createDirectory(at: elsewhere, withIntermediateDirectories: true)
  try FileManager.default.createSymbolicLink(at: store.directory, withDestinationURL: elsewhere)
  let service = SshKeyService(keys: SoftwareProvider(), authenticator: ScriptedAuthenticator())
  #expect(throws: SshKeyError.ioFailed) { try service.generate(store: store) }
  #expect(throws: SshKeyError.ioFailed) { try service.list(store: store) }
}

@Test func productionProviderNameDiffersFromTheTestKit() {
  #expect(SecureEnclaveSshKeyProvider(policy: .biometryCurrentSet).name == "secure-enclave")
  #expect(SecureEnclaveSshKeyProvider(policy: .noAuthenticationForTesting).name == "secure-enclave-testkit")
}

@Test(.enabled(if: SecureEnclave.isAvailable)) func realSecureEnclaveKeySignsWithoutPrompt() throws {
  let (store, base) = try scratchStore()
  defer { try? FileManager.default.removeItem(at: base) }
  let service = SshKeyService(keys: SecureEnclaveSshKeyProvider(policy: .noAuthenticationForTesting), authenticator: ScriptedAuthenticator())
  let identity = try service.generate(store: store)
  let record = try store.read(id: identity.id)
  #expect(record.keyProvider == "secure-enclave-testkit")
  // The wrapped blob is not a raw P-256 scalar.
  #expect((try? P256.Signing.PrivateKey(rawRepresentation: try record.keyDataBytes())) == nil)
  let message = Data("real secure enclave".utf8)
  let signature = try service.sign(store: store, id: identity.id, data: message)
  let publicKey = try P256.Signing.PublicKey(x963Representation: try record.publicKeyBytes())
  #expect(publicKey.isValidSignature(try P256.Signing.ECDSASignature(derRepresentation: signature), for: message))
  // The production provider refuses a key created without Touch ID protection.
  let production = SshKeyService(keys: SecureEnclaveSshKeyProvider(policy: .biometryCurrentSet), authenticator: ScriptedAuthenticator())
  #expect(throws: SshKeyError.foreignKey) { try production.sign(store: store, id: identity.id, data: message) }
  #expect(try production.list(store: store).isEmpty)
}
