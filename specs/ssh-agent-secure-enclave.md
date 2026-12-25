# SSH key agent forwarding and Secure Enclave keys

> Touch ID-gated signing with the user's existing keys is implemented as a gating agent
> (`specs/touch-id-ssh-auth.md`).
>
> **Status: implemented; owner acceptance pending.** SSH agent forwarding is an opt-in per Remote
> Files SFTP connection (see [remote-files.md](remote-files.md), "Agent forwarding"). Secure Enclave
> key generation and Touch ID signing are implemented as described in
> [ssh-agent-secure-enclave-v153-row-1155.md](ssh-agent-secure-enclave-v153-row-1155.md): CryptoKit
> Secure Enclave keys whose wrapped blob lives in a file (no Keychain item, so no signing
> entitlement is needed), a Main-owned agent socket and Settings controls. Unattended tests use a
> prompt-free test kit; the real Touch ID sheet is an owner-present acceptance step.

## Goal

Provide cryptographic security for remote SSH sessions and agent command executions by integrating macOS Secure Enclave hardware key generation and SSH agent forwarding. Private keys never leave the hardware security module; signing operations require local cryptographic authorization.

## Ownership and Architecture

- **Host & Remote Gateway (`packages/server/src/remote/sshAuth.ts`, `ssh-backend.ts`, `packages/shared/src/sshJumpHostRouting.ts`)**:
  - Leverages local SSH agent sockets (`SSH_AUTH_SOCK`) with standard PKCS#11 / ECDSA NIST P-256 / Ed25519 key formats.
  - Supports agent forwarding across bastion jump hosts (`SshJumpHostRoutingService`) without exposing private key material on intermediate nodes.
  - Validates host key fingerprints and enforces jump route cycle rejection.
- **Safety Invariants**:
  - Secure Enclave keys are generated with `kSecAccessControlPrivateKeyUsage` flags.
  - Hardware tokens cannot be exported or cloned.
