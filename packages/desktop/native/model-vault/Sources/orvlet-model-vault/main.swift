// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Orvlet encrypted model vault helper (specs/encrypted-model-vaults.md). Production: each vault's
// passphrase is sealed to a Secure Enclave key that needs user presence (Touch ID, Apple Watch or the
// Mac password), and every create, unlock or key replacement first asks the person to authenticate.
import ModelVaultCore

VaultCommandLine.run(service: VaultService(
  keys: SecureEnclaveVaultKeyProvider(policy: .userPresence),
  authenticator: LocalAuthenticationAuthenticator()))
