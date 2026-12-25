// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import CryptoKit
import Darwin
import Foundation
import LocalAuthentication
import Testing
@testable import ModelVaultCore

// Rows 1145 and 1290 (specs/encrypted-model-vaults.md). Real Secure Enclave keys here use the
// test-only policy without user presence and a context that may not interact, so no prompt can
// appear; real disk images live in scratch folders and are ejected and removed by each test.

struct SoftwareKey: VaultKeyAgreementKey {
  let key: P256.KeyAgreement.PrivateKey
  var publicKeyX963: Data { key.publicKey.x963Representation }
  var dataRepresentation: Data { key.rawRepresentation }
  func sharedSecret(with peer: P256.KeyAgreement.PublicKey) throws -> SharedSecret { try key.sharedSecretFromKeyAgreement(with: peer) }
}

struct SoftwareProvider: VaultKeyProvider {
  var name: String { "software-test" }
  func isAvailable() -> Bool { true }
  func createKey(context: LAContext) throws -> any VaultKeyAgreementKey { SoftwareKey(key: P256.KeyAgreement.PrivateKey()) }
  func restoreKey(_ data: Data, context: LAContext) throws -> any VaultKeyAgreementKey {
    guard let key = try? P256.KeyAgreement.PrivateKey(rawRepresentation: data) else { throw VaultError.foreignVault }
    return SoftwareKey(key: key)
  }
}

final class ScriptedAuthenticator: VaultAuthenticator, @unchecked Sendable {
  var answer: VaultError?
  private(set) var reasons: [String] = []
  init(answer: VaultError? = nil) { self.answer = answer }
  func canAuthenticate() -> Bool { answer != .authenticationUnavailable }
  func method() -> String { "password" }
  func authenticate(reason: String) throws -> LAContext {
    reasons.append(reason)
    if let answer { throw answer }
    let context = LAContext()
    context.interactionNotAllowed = true
    return context
  }
}

let vaultId = "0f1e2d3c-4b5a-4987-a654-3210fedcba98"

func scratch(_ name: String) throws -> URL {
  // Short base path: disk image mount points and sockets stay well under path limits.
  let base = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
    .appendingPathComponent("ovault-\(name)-\(UUID().uuidString.prefix(8))", isDirectory: true)
  try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
  return base
}

func noInteraction() -> LAContext {
  let context = LAContext()
  context.interactionNotAllowed = true
  return context
}

@Suite struct VaultEnvelopeTests {
  let passphrase = Data("not-a-real-passphrase-0123456789abcdefghij=".utf8)

  @Test func opensWithItsKeyAndRefusesEveryChangedFieldAnotherVaultOrAnotherKey() throws {
    let key = SoftwareKey(key: P256.KeyAgreement.PrivateKey())
    let envelope = try VaultEnvelope.wrap(passphrase: passphrase, vaultId: vaultId, recipient: key, provider: "software-test")
    #expect(try envelope.open(vaultId: vaultId, key: key, provider: "software-test") == passphrase)
    let json = String(decoding: try JSONEncoder().encode(envelope), as: UTF8.self)
    #expect(!json.contains("not-a-real-passphrase"), "the envelope holds no passphrase in the clear")

    #expect(throws: VaultError.foreignVault) {
      _ = try envelope.open(vaultId: "11111111-2222-4333-8444-555555555555", key: key, provider: "software-test")
    }
    #expect(throws: VaultError.foreignVault) { _ = try envelope.open(vaultId: vaultId, key: key, provider: "secure-enclave") }
    #expect(throws: VaultError.foreignVault) {
      _ = try envelope.open(vaultId: vaultId, key: SoftwareKey(key: P256.KeyAgreement.PrivateKey()), provider: "software-test")
    }
    func changed(_ edit: (inout [String: String]) -> Void) throws -> VaultEnvelope {
      var fields = try JSONDecoder().decode([String: String].self, from: JSONEncoder().encode(envelope))
      edit(&fields)
      return try JSONDecoder().decode(VaultEnvelope.self, from: JSONEncoder().encode(fields))
    }
    let other = try VaultEnvelope.wrap(passphrase: passphrase, vaultId: vaultId, recipient: key, provider: "software-test")
    let tampered: [VaultEnvelope] = [
      try changed { $0["sealedPassphrase"] = flipLastByte($0["sealedPassphrase"]!) },
      try changed { $0["ephemeralPublicKey"] = other.ephemeralPublicKey },
      try changed { $0["sealedPassphrase"] = other.sealedPassphrase.isEmpty ? "" : String($0["sealedPassphrase"]!.dropLast(4)) + "AAA=" },
    ]
    for envelope in tampered {
      #expect(throws: (any Error).self) { _ = try envelope.open(vaultId: vaultId, key: key, provider: "software-test") }
    }
    #expect(throws: VaultError.envelopeInvalid) {
      _ = try (try changed { $0["format"] = "orvlet-model-vault-envelope-0" }).open(vaultId: vaultId, key: key, provider: "software-test")
    }
  }

  @Test func envelopeFilesAreOwnerOnlyAndAtomic() throws {
    let folder = try scratch("env")
    defer { try? FileManager.default.removeItem(at: folder) }
    let url = folder.appendingPathComponent("vault.envelope.json")
    let envelope = try VaultEnvelope.wrap(passphrase: passphrase, vaultId: vaultId,
      recipient: SoftwareKey(key: P256.KeyAgreement.PrivateKey()), provider: "software-test")
    try envelope.write(to: url)
    var info = stat()
    #expect(lstat(url.path, &info) == 0 && info.st_mode & 0o777 == 0o600)
    #expect(try VaultEnvelope.read(url) == envelope)
    #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path) == ["vault.envelope.json"], "no temporary file is left")
    try FileManager.default.createSymbolicLink(at: folder.appendingPathComponent("link.json"), withDestinationURL: url)
    #expect(throws: (any Error).self) { _ = try VaultEnvelope.read(folder.appendingPathComponent("link.json")) }
    VaultService.wipe(url)
    #expect(!FileManager.default.fileExists(atPath: url.path))
  }
}

func flipLastByte(_ base64: String) -> String {
  var data = Data(base64Encoded: base64)!
  data[data.count - 1] ^= 0x01
  return data.base64EncodedString()
}

/// The real Secure Enclave of this Mac, with the test-only policy (no presence, no prompt).
@Suite struct SecureEnclaveVaultKeyTests {
  let provider = SecureEnclaveVaultKeyProvider(policy: .noUserPresenceForTesting)

  @Test func aSecureEnclaveKeyWrapsAndOpensButNeverExposesItsPrivateKey() throws {
    guard SecureEnclave.isAvailable else { print("skipped: no Secure Enclave on this Mac"); return }
    let key = try provider.createKey(context: noInteraction())
    let passphrase = Data("vault-passphrase-sealed-to-the-enclave-0000=".utf8)
    let envelope = try VaultEnvelope.wrap(passphrase: passphrase, vaultId: vaultId, recipient: key, provider: provider.name)
    let blob = try #require(Data(base64Encoded: envelope.sealedKey))
    // The stored representation is the Secure Enclave's own wrapped key, not a P-256 scalar.
    #expect(blob.count != 32)
    #expect((try? P256.KeyAgreement.PrivateKey(rawRepresentation: blob)) == nil)
    let restored = try provider.restoreKey(blob, context: noInteraction())
    #expect(restored.publicKeyX963 == key.publicKeyX963)
    #expect(try envelope.open(vaultId: vaultId, key: restored, provider: provider.name) == passphrase)
  }

  @Test func aChangedOrForeignEnclaveBlobOpensNothing() throws {
    guard SecureEnclave.isAvailable else { print("skipped: no Secure Enclave on this Mac"); return }
    let key = try provider.createKey(context: noInteraction())
    let envelope = try VaultEnvelope.wrap(passphrase: Data("p".utf8), vaultId: vaultId, recipient: key, provider: provider.name)
    var blob = try #require(Data(base64Encoded: envelope.sealedKey))
    blob[blob.count / 2] ^= 0x40
    // Not every byte of the Secure Enclave's blob is checked when it is restored, so a changed blob
    // may restore. It must still open nothing: the envelope authenticates its stored key blob.
    let tampered = VaultEnvelope(format: envelope.format, vaultId: envelope.vaultId, keyProvider: envelope.keyProvider,
      sealedKey: blob.base64EncodedString(), recipientPublicKey: envelope.recipientPublicKey,
      ephemeralPublicKey: envelope.ephemeralPublicKey, sealedPassphrase: envelope.sealedPassphrase)
    #expect(throws: (any Error).self) {
      let restored = try provider.restoreKey(blob, context: noInteraction())
      _ = try tampered.open(vaultId: vaultId, key: restored, provider: provider.name)
    }
    let otherKey = try provider.createKey(context: noInteraction())
    #expect(throws: VaultError.foreignVault) {
      _ = try envelope.open(vaultId: vaultId, key: otherKey, provider: provider.name)
    }
  }
}

/// Real AES-256 APFS sparsebundles through diskutil, with throwaway passphrases.
@Suite(.serialized) struct DiskImageToolTests {
  let tool = DiskImageTool()

  @Test func contentIsEncryptedAtRestAndOnlyTheCurrentPassphraseOpensIt() throws {
    let folder = try scratch("img")
    defer { try? FileManager.default.removeItem(at: folder) }
    let image = folder.appendingPathComponent("v.sparsebundle")
    let mount = folder.appendingPathComponent("m")
    let first = VaultService.newPassphrase(), second = VaultService.newPassphrase()
    try tool.create(at: image, volumeName: "Orvlet Test Vault", sizeBytes: 256 << 20, passphrase: first)
    #expect(try tool.isEncrypted(image))
    let attachment = try tool.attach(image, at: mount, passphrase: first)
    defer { try? tool.eject(attachment.device) }
    #expect(attachment.mountPoint == mount.standardizedFileURL.path)
    #expect(try tool.attachedDevices(of: image) == [attachment.device])
    let marker = "ORVLET-MODEL-VAULT-AT-REST-MARKER-\(UUID().uuidString)"
    try String(repeating: marker + "\n", count: 4_000).write(to: mount.appendingPathComponent("weights.txt"), atomically: false, encoding: .utf8)
    try tool.eject(attachment.device)
    #expect(try tool.attachedDevices(of: image).isEmpty)
    #expect(!bundleContains(image, Data(marker.utf8)), "no plaintext marker in the image's bands")

    #expect(throws: VaultError.incorrectPassphrase) { _ = try tool.attach(image, at: mount, passphrase: second) }
    try tool.changePassphrase(image, from: first, to: second)
    #expect(throws: VaultError.incorrectPassphrase) { _ = try tool.attach(image, at: mount, passphrase: first) }
    let again = try tool.attach(image, at: mount, passphrase: second)
    let content = try String(contentsOf: mount.appendingPathComponent("weights.txt"), encoding: .utf8)
    try tool.eject(again.device)
    #expect(content.hasPrefix(marker), "the data key is unchanged; the content survives the passphrase change")
  }
}

func bundleContains(_ bundle: URL, _ needle: Data) -> Bool {
  guard let files = FileManager.default.enumerator(at: bundle, includingPropertiesForKeys: nil) else { return false }
  for case let file as URL in files {
    if let data = try? Data(contentsOf: file), data.range(of: needle) != nil { return true }
  }
  return false
}

/// The helper's operations end to end with the real Secure Enclave and real disk images.
@Suite(.serialized) struct VaultServiceTests {
  func service(_ authenticator: ScriptedAuthenticator) -> VaultService {
    VaultService(keys: SecureEnclave.isAvailable ? SecureEnclaveVaultKeyProvider(policy: .noUserPresenceForTesting) : SoftwareProvider(),
      authenticator: authenticator)
  }

  struct Paths {
    let folder: URL
    var image: URL { folder.appendingPathComponent("vault.sparsebundle") }
    var envelope: URL { folder.appendingPathComponent("vault.envelope.json") }
    var pending: URL { folder.appendingPathComponent("vault.envelope.next.json") }
    var mount: URL { folder.appendingPathComponent("mnt") }
  }

  @Test func createAuthenticatesFirstAndUnlockAndRotateKeepTheContent() throws {
    let paths = Paths(folder: try scratch("svc"))
    defer { cleanup(paths) }
    let auth = ScriptedAuthenticator()
    let vault = service(auth)
    let created = try vault.create(vaultId: vaultId, image: paths.image, envelope: paths.envelope, mountPoint: paths.mount,
      volumeName: "Orvlet Private Models", sizeBytes: 256 << 20)
    #expect(auth.reasons == ["create an encrypted Orvlet model vault"], "creating a vault key needs authentication first")
    #expect(FileManager.default.fileExists(atPath: paths.mount.appendingPathComponent(".metadata_never_index").path))
    try "model weights".write(to: paths.mount.appendingPathComponent("adapter.safetensors"), atomically: true, encoding: .utf8)
    try vault.images.eject(created.device)

    let unlocked = try vault.unlock(vaultId: vaultId, image: paths.image, envelope: paths.envelope, pending: nil, mountPoint: paths.mount)
    #expect(try String(contentsOf: paths.mount.appendingPathComponent("adapter.safetensors"), encoding: .utf8) == "model weights")
    try vault.images.eject(unlocked.device)

    let before = try VaultEnvelope.read(paths.envelope)
    try vault.rotate(vaultId: vaultId, image: paths.image, envelope: paths.envelope, pending: paths.pending)
    let after = try VaultEnvelope.read(paths.envelope)
    #expect(after.sealedKey != before.sealedKey && after.recipientPublicKey != before.recipientPublicKey, "a new vault key")
    #expect(!FileManager.default.fileExists(atPath: paths.pending.path))
    // The old envelope no longer opens the image; the new one does.
    try before.write(to: paths.folder.appendingPathComponent("old.json"))
    #expect(throws: VaultError.incorrectPassphrase) {
      _ = try vault.unlock(vaultId: vaultId, image: paths.image, envelope: paths.folder.appendingPathComponent("old.json"),
        pending: nil, mountPoint: paths.mount)
    }
    let rotated = try vault.unlock(vaultId: vaultId, image: paths.image, envelope: paths.envelope, pending: nil, mountPoint: paths.mount)
    #expect(try String(contentsOf: paths.mount.appendingPathComponent("adapter.safetensors"), encoding: .utf8) == "model weights")
    try vault.images.eject(rotated.device)
  }

  @Test func deniedOrUnavailableAuthenticationLeavesTheVaultLockedAndCreatesNothing() throws {
    let paths = Paths(folder: try scratch("deny"))
    defer { cleanup(paths) }
    let denied = service(ScriptedAuthenticator(answer: .authenticationCancelled))
    #expect(throws: VaultError.authenticationCancelled) {
      _ = try denied.create(vaultId: vaultId, image: paths.image, envelope: paths.envelope, mountPoint: paths.mount,
        volumeName: "Orvlet Private Models", sizeBytes: 256 << 20)
    }
    #expect(!FileManager.default.fileExists(atPath: paths.image.path) && !FileManager.default.fileExists(atPath: paths.envelope.path))

    let allowed = ScriptedAuthenticator()
    let created = try service(allowed).create(vaultId: vaultId, image: paths.image, envelope: paths.envelope,
      mountPoint: paths.mount, volumeName: "Orvlet Private Models", sizeBytes: 256 << 20)
    try service(allowed).images.eject(created.device)
    for answer in [VaultError.authenticationCancelled, .authenticationUnavailable] {
      #expect(throws: answer) {
        _ = try service(ScriptedAuthenticator(answer: answer)).unlock(vaultId: vaultId, image: paths.image,
          envelope: paths.envelope, pending: nil, mountPoint: paths.mount)
      }
      #expect(try DiskImageTool().attachedDevices(of: paths.image).isEmpty, "nothing is attached")
    }
  }

  @Test func aForeignOrTamperedEnvelopeStaysLocked() throws {
    let paths = Paths(folder: try scratch("foreign"))
    defer { cleanup(paths) }
    let vault = service(ScriptedAuthenticator())
    let created = try vault.create(vaultId: vaultId, image: paths.image, envelope: paths.envelope, mountPoint: paths.mount,
      volumeName: "Orvlet Private Models", sizeBytes: 256 << 20)
    try vault.images.eject(created.device)
    // Another vault's envelope copied over this one's.
    let otherId = "99999999-8888-4777-a666-555555555555"
    let other = try VaultEnvelope.wrap(passphrase: VaultService.newPassphrase(), vaultId: otherId,
      recipient: try vault.keys.createKey(context: noInteraction()), provider: vault.keys.name)
    let foreignURL = paths.folder.appendingPathComponent("foreign.json")
    try other.write(to: foreignURL)
    #expect(throws: VaultError.foreignVault) {
      _ = try vault.unlock(vaultId: vaultId, image: paths.image, envelope: foreignURL, pending: nil, mountPoint: paths.mount)
    }
    // A changed sealed passphrase.
    let current = try VaultEnvelope.read(paths.envelope)
    var fields = try JSONDecoder().decode([String: String].self, from: JSONEncoder().encode(current))
    fields["sealedPassphrase"] = flipLastByte(fields["sealedPassphrase"]!)
    let tamperedURL = paths.folder.appendingPathComponent("tampered.json")
    try JSONDecoder().decode(VaultEnvelope.self, from: JSONEncoder().encode(fields)).write(to: tamperedURL)
    #expect(throws: VaultError.envelopeInvalid) {
      _ = try vault.unlock(vaultId: vaultId, image: paths.image, envelope: tamperedURL, pending: nil, mountPoint: paths.mount)
    }
    #expect(try vault.images.attachedDevices(of: paths.image).isEmpty)
  }

  @Test func anInterruptedRotationStillUnlocksWithThePendingEnvelopeAndCommitsIt() throws {
    let paths = Paths(folder: try scratch("rot"))
    defer { cleanup(paths) }
    let vault = service(ScriptedAuthenticator())
    let created = try vault.create(vaultId: vaultId, image: paths.image, envelope: paths.envelope, mountPoint: paths.mount,
      volumeName: "Orvlet Private Models", sizeBytes: 256 << 20)
    try vault.images.eject(created.device)
    // Simulate a rotation stopped after the image changed but before the envelope rename.
    let current = try VaultEnvelope.read(paths.envelope)
    let old = try vault.open(current, vaultId: vaultId, context: noInteraction())
    let new = VaultService.newPassphrase()
    let next = try VaultEnvelope.wrap(passphrase: new, vaultId: vaultId, recipient: try vault.keys.createKey(context: noInteraction()),
      provider: vault.keys.name)
    try next.write(to: paths.pending)
    try vault.images.changePassphrase(paths.image, from: old, to: new)
    #expect(throws: VaultError.rotationRecoveryRequired) {
      try vault.rotate(vaultId: vaultId, image: paths.image, envelope: paths.envelope, pending: paths.pending)
    }
    #expect(try VaultEnvelope.read(paths.pending) == next)

    let unlocked = try vault.unlock(vaultId: vaultId, image: paths.image, envelope: paths.envelope, pending: paths.pending,
      mountPoint: paths.mount)
    try vault.images.eject(unlocked.device)
    #expect(try VaultEnvelope.read(paths.envelope) == next, "the pending envelope became the current one")
    #expect(!FileManager.default.fileExists(atPath: paths.pending.path))
    // A rotation stopped before the image changed: the current envelope still opens it.
    let unchanged = try VaultEnvelope.wrap(passphrase: VaultService.newPassphrase(), vaultId: vaultId,
      recipient: try vault.keys.createKey(context: noInteraction()), provider: vault.keys.name)
    try unchanged.write(to: paths.pending)
    let still = try vault.unlock(vaultId: vaultId, image: paths.image, envelope: paths.envelope, pending: paths.pending,
      mountPoint: paths.mount)
    try vault.images.eject(still.device)
    #expect(try VaultEnvelope.read(paths.envelope) == next)
    #expect(!FileManager.default.fileExists(atPath: paths.pending.path), "unlock removes the unused pending envelope")
  }

  func cleanup(_ paths: Paths) {
    for device in (try? DiskImageTool().attachedDevices(of: paths.image)) ?? [] { try? DiskImageTool().eject(device) }
    try? FileManager.default.removeItem(at: paths.folder)
  }
}
