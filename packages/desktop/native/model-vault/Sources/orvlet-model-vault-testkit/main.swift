// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// TESTS ONLY; never packaged or shipped (packages/desktop/scripts/build-model-vault-helper.mjs copies
// only `orvlet-model-vault`). The same core as the production helper, but its Secure Enclave keys
// need no user presence and its authenticator never shows anything, so integration tests use the
// real Secure Enclave and real disk images without a prompt. ORVLET_MODEL_VAULT_TESTKIT_AUTH selects
// the scripted answer: `allow` (default), `deny` (the person cancels) or `unavailable`.
// ORVLET_MODEL_VAULT_TESTKIT_KEYS=software uses CryptoKit software keys where no Secure Enclave exists.
import CryptoKit
import Foundation
import LocalAuthentication
import ModelVaultCore

struct ScriptedAuthenticator: VaultAuthenticator {
  let answer: String
  func canAuthenticate() -> Bool { answer != "unavailable" }
  func method() -> String { answer == "unavailable" ? "none" : "password" }
  func authenticate(reason: String) throws -> LAContext {
    switch answer {
    case "deny": throw VaultError.authenticationCancelled
    case "unavailable": throw VaultError.authenticationUnavailable
    default:
      let context = LAContext()
      // A key that unexpectedly needed presence would fail here instead of prompting.
      context.interactionNotAllowed = true
      return context
    }
  }
}

struct SoftwareKey: VaultKeyAgreementKey {
  let key: P256.KeyAgreement.PrivateKey
  var publicKeyX963: Data { key.publicKey.x963Representation }
  var dataRepresentation: Data { key.rawRepresentation }
  func sharedSecret(with peer: P256.KeyAgreement.PublicKey) throws -> SharedSecret {
    try key.sharedSecretFromKeyAgreement(with: peer)
  }
}

struct SoftwareKeyProvider: VaultKeyProvider {
  var name: String { "software-testkit" }
  func isAvailable() -> Bool { true }
  func createKey(context: LAContext) throws -> any VaultKeyAgreementKey { SoftwareKey(key: P256.KeyAgreement.PrivateKey()) }
  func restoreKey(_ data: Data, context: LAContext) throws -> any VaultKeyAgreementKey {
    guard let key = try? P256.KeyAgreement.PrivateKey(rawRepresentation: data) else { throw VaultError.foreignVault }
    return SoftwareKey(key: key)
  }
}

let environment = ProcessInfo.processInfo.environment
let keys: any VaultKeyProvider = environment["ORVLET_MODEL_VAULT_TESTKIT_KEYS"] == "software"
  ? SoftwareKeyProvider() : SecureEnclaveVaultKeyProvider(policy: .noUserPresenceForTesting)
VaultCommandLine.run(service: VaultService(keys: keys,
  authenticator: ScriptedAuthenticator(answer: environment["ORVLET_MODEL_VAULT_TESTKIT_AUTH"] ?? "allow")))
