// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Orvlet Secure Enclave SSH key helper (specs/ssh-agent-secure-enclave-v153-row-1155.md). Production:
// keys live in the Secure Enclave and need the current Touch ID set for every signature; each
// signature first shows the macOS Touch ID sheet.
import SshSecureEnclaveCore

SshCommandLine.run(service: SshKeyService(
  keys: SecureEnclaveSshKeyProvider(policy: .biometryCurrentSet),
  authenticator: TouchIdAuthenticator()))
