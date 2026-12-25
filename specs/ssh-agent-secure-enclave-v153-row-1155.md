# Secure Enclave SSH keys — v153 row 1155 implementation contract

This is the implementation specification for [SSH key agent forwarding and Secure Enclave keys](ssh-agent-secure-enclave.md). It defines the bounded user and runtime behavior for the Secure Enclave path.

## User workflow

- On supported macOS (Apple silicon with Touch ID), Settings → Privacy & network → Touch ID for SSH keys has a **Secure Enclave keys** part, independent of the gating-agent switch above it. **Create Secure Enclave key** makes a P-256 SSH key whose private key is generated inside the Secure Enclave and can never leave it. Each key is listed with its comment, `SHA256:` fingerprint and full `ecdsa-sha2-nistp256` public key line, which the user can copy into a server's `authorized_keys`. Orvlet never exports or imports a private key, and never edits `~/.ssh/config`, `authorized_keys`, Git configuration, shell files or remote data.
- The part also shows the Secure Enclave agent's socket and the lines to use it (`IdentityAgent <socket>` in a `Host` block, or `SSH_AUTH_SOCK=<socket>` for one command). Only clients pointed at that socket, and Remote Files endpoints that select it (below), see these keys.
- Creating a key shows no prompt. Every signature shows the macOS Touch ID sheet ("Use Touch ID to sign with this Orvlet SSH key"); the Secure Enclave itself refuses the key without a current Touch ID match. There is no password fallback. Cancel, a failed match, a changed set of enrolled fingers, a locked Mac, missing hardware, a missing helper, a malformed request, a changed key file or a helper error fails closed (SSH agent `FAILURE`; the ssh client then tries nothing else from this agent).
- When this Mac cannot make Secure Enclave keys (no Secure Enclave, no enrolled Touch ID, or the helper is not part of this installation), the part says so and the create button is disabled. It never claims that configuration alone proves Secure Enclave hardware.
- Existing keys and the user's normal `SSH_AUTH_SOCK` remain untouched. Each Remote Files SSH endpoint keeps forwarding off by default; with forwarding on, the form offers **Agent to forward**: *My SSH agent* (default) or *Orvlet Secure Enclave keys*. A Secure Enclave selection with an unavailable socket fails closed. Remote Files forwards only to the final destination; the SSH jump-route builder continues to omit `agent` and `forwardAgent` for each hop. Profile import/export strips both local forwarding choices.

## Keys on disk (no Keychain item)

A permanent Keychain item for a Secure Enclave key (`kSecAttrIsPermanent`) needs a signed helper with a `keychain-access-groups` entitlement; without it key creation fails with `errSecMissingEntitlement` (-34018). Orvlet therefore keeps no Keychain item, the same way the encrypted model vault does (specs/encrypted-model-vaults.md):

- The helper creates the key with CryptoKit `SecureEnclave.P256.Signing.PrivateKey` and access control `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` + `.privateKeyUsage` + `.biometryCurrentSet`. Its `dataRepresentation` is an opaque blob wrapped by this Mac's Secure Enclave: it is not the private key, and no other Mac (and no process without this Secure Enclave) can use it.
- Each key is one JSON file `<settings folder>/ssh-secure-enclave/keys/<uuid>.json` (folder `0700`, file `0600`, written atomically): `version`, `id` (`app.orvlet.ssh.secureenclave.<uuid>`), `keyProvider`, `publicKey` (X9.63 uncompressed P-256 point, base64), `keyData` (the wrapped blob, base64) and `createdAt`. Main names the folder; the helper reads and writes only `*.json` files there and refuses a folder or file that is a symbolic link or not owned by the user.
- Before every signature the helper restores the key from the blob and refuses it when its public key differs from the file's, or when the file's `keyProvider` is not the helper's own. The production helper's provider is `secure-enclave`; the test kit's is `secure-enclave-testkit` (or `software-testkit`), so a production helper never signs with a key created without Touch ID protection.
- Removing a key file removes the key from Orvlet (the Secure Enclave can no longer use a blob that is gone). Orvlet itself never deletes key files; backups and Time Machine copies of the blob are useless on another Mac.

## Helper

`packages/desktop/native/ssh-secure-enclave` is a Swift package: `SshSecureEnclaveCore`, the production executable `orvlet-ssh-secure-enclave`, and `orvlet-ssh-secure-enclave-testkit` (tests only, never packaged). One JSON request on stdin, one JSON answer on stdout (`{"ok":true,...}` or `{"ok":false,"code":"<stable code>"}`); answers carry public keys, signatures and stable codes only, never key blobs, system error text or input data.

| op | request | answer | prompt |
| --- | --- | --- | --- |
| `availability` | — | `secureEnclave`, `biometry` (booleans) | none |
| `list` | `keyDir` | `identities: [{id, publicKey, comment}]` | none |
| `generate` | `keyDir` | `identity` | none |
| `sign` | `keyDir`, `id`, `data` (base64, ≤ 256 KiB) | `signature` (DER ECDSA, base64) | Touch ID sheet |

Codes: `invalid_request`, `secure_enclave_unavailable`, `biometry_unavailable`, `authentication_cancelled`, `authentication_failed`, `key_missing`, `key_invalid`, `foreign_key`, `io_failed`. A signature is verified against the stored public key before it is returned. The production `sign` first evaluates `deviceOwnerAuthenticationWithBiometrics` with a fresh `LAContext` (no reuse window, 120-second limit) and restores the key with that evaluated context, so each signature needs its own Touch ID.

The test kit uses the same core with Secure Enclave keys that need no Touch ID and a scripted authenticator that never shows anything (`ORVLET_SSH_SECURE_ENCLAVE_TESTKIT_AUTH` = `allow`, `deny` or `unavailable`; `ORVLET_SSH_SECURE_ENCLAVE_TESTKIT_KEYS=software` for Macs without a Secure Enclave). Its contexts set `interactionNotAllowed`, so a key that unexpectedly needed a prompt fails instead of prompting.

## Ownership and data

- Electron Main owns the helper path, the key folder, helper invocations and the local agent socket `<settings folder>/run/ssh-secure-enclave/agent.sock` (folder `0700`, socket `0600`). Main starts the agent at launch on supported Macs, before the first Local Host starts, and closes it on quit. The Local Host receives only the socket path through `ORVLET_SSH_AUTH_SOCK_SECURE_ENCLAVE`.
- The packaged app ships `Contents/Resources/ssh-secure-enclave/orvlet-ssh-secure-enclave`, signed by electron-builder like the other helpers. A source (unpackaged) run may name another build in `ORVLET_SSH_SECURE_ENCLAVE_HELPER`, which acceptance runs use for the prompt-free test kit; a packaged app ignores it. Only for that override, Main passes the test kit's two control variables to the helper; otherwise the helper runs with `PATH` only.
- The shared platform contract admits only `list` and explicit `generate` commands (`manageSshSecureEnclaveKeys`); renderer code has no filesystem or Keychain access.
- `packages/server` chooses the agent path from a validated per-endpoint enum at SSH connection time. It does not persist a path, copy agent state, or infer an identity from matching workspace paths.
- Agent protocol requests are framed and size-bounded, serialized per client, limited to 16 unanswered requests per connection, and closed with the owning Main process. It implements identity enumeration and ECDSA P-256 signing only. Key-management requests and unsupported extensions return `FAILURE`.
- No user credential, signature input, key blob or biometric result is logged. Public key and fingerprint are not treated as secrets.

## Failure and migration behavior

- Preexisting endpoint data with `forwardAgent: true` still resolves to the inherited user agent because `forwardAgentSource` defaults to `user`. No schema migration is required. New imports drop both opt-in fields so a profile cannot silently enable agent forwarding.
- The Secure Enclave socket is not placed in `SSH_AUTH_SOCK`; choosing Secure Enclave forwarding is per endpoint and cannot silently replace the existing agent for other Orvlet commands.
- No fallback to a software key, another agent, passcode-only authorization, or unprotected signing occurs.
- Earlier builds never created a usable key (their permanent Keychain item failed with -34018), so there is nothing to migrate.

## Acceptance evidence

- Focused tests use isolated fake helper processes and scratch agent sockets to verify standard SSH identity/sign framing, ECDSA P-256 SSH wire encoding, user-vs-enclave endpoint selection, default-off/import behavior, jump-hop exclusion, request limits, helper failure and cancellation.
- Swift core tests and a Node test run the real test-kit helper: real Secure Enclave keys without Touch ID, key files with the documented modes, a signature that OpenSSH accepts against an unprivileged scratch `sshd` (`tests/support/unprivilegedSshd.ts`), refusal of a changed key file and of a test-kit key by the production provider, and scripted cancel/unavailable failures. They never show a prompt.
- The Electron fixture `tests/fixtures/ssh-secure-enclave-row-1155.mjs` drives the real app: Settings creates a key, the public key from Settings goes into the scratch `sshd`'s `authorized_keys`, and `ssh` with the `IdentityAgent` line from Settings logs in. With the test kit it runs unattended (and also checks a cancelled signature fails closed). Without the override it uses the production helper, and the owner approves the one Touch ID sheet at the Mac (owner step for row 1155).
