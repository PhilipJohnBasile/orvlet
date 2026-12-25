// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// TESTS ONLY; never packaged or shipped (packages/desktop/scripts/build-ssh-secure-enclave-helper.mjs
// copies only `orvlet-ssh-secure-enclave`). The same core as the production helper, but its Secure
// Enclave keys need no Touch ID and its authenticator never shows anything, so tests use the real
// Secure Enclave without a prompt. ORVLET_SSH_SECURE_ENCLAVE_TESTKIT_AUTH selects the scripted answer:
// `allow` (default), `deny` (the person cancels) or `unavailable`.
// ORVLET_SSH_SECURE_ENCLAVE_TESTKIT_KEYS=software uses CryptoKit software keys where no Secure Enclave exists.
import CryptoKit
import Foundation
import LocalAuthentication
import SshSecureEnclaveCore

struct ScriptedAuthenticator: SshAuthenticator {
  let answer: String
  func canAuthenticate() -> Bool { answer != "unavailable" }
  func quietContext() -> LAContext {
    let context = LAContext()
    context.interactionNotAllowed = true
    return context
  }
  func authenticate(reason: String) throws -> LAContext {
    switch answer {
    case "deny": throw SshKeyError.authenticationCancelled
    case "unavailable": throw SshKeyError.biometryUnavailable
    // A key that unexpectedly needed Touch ID would fail here instead of prompting.
    default: return quietContext()
    }
  }
}

struct SoftwareKey: SshSigningKey {
  let key: P256.Signing.PrivateKey
  var publicKeyX963: Data { key.publicKey.x963Representation }
  var dataRepresentation: Data { key.rawRepresentation }
  func signatureDER(for data: Data) throws -> Data { try key.signature(for: data).derRepresentation }
}

struct SoftwareKeyProvider: SshKeyProvider {
  var name: String { "software-testkit" }
  func isAvailable() -> Bool { true }
  func createKey(context: LAContext) throws -> any SshSigningKey { SoftwareKey(key: P256.Signing.PrivateKey()) }
  func restoreKey(_ data: Data, context: LAContext) throws -> any SshSigningKey {
    guard let key = try? P256.Signing.PrivateKey(rawRepresentation: data) else { throw SshKeyError.foreignKey }
    return SoftwareKey(key: key)
  }
}

let environment = ProcessInfo.processInfo.environment
let keys: any SshKeyProvider = environment["ORVLET_SSH_SECURE_ENCLAVE_TESTKIT_KEYS"] == "software"
  ? SoftwareKeyProvider() : SecureEnclaveSshKeyProvider(policy: .noAuthenticationForTesting)
SshCommandLine.run(service: SshKeyService(keys: keys,
  authenticator: ScriptedAuthenticator(answer: environment["ORVLET_SSH_SECURE_ENCLAVE_TESTKIT_AUTH"] ?? "allow")))
