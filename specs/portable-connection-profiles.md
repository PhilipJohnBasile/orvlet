# Portable Connection Profiles Specification

> **Status: superseded by [remote-files.md](remote-files.md).** Implemented for Remote Files connections (plain or AES-256-GCM encrypted export with remembered passwords, import with preview), see [remote-files.md](remote-files.md). The earlier in-memory service was removed. The text below is the
> original plan and is kept for history; where it differs, remote-files.md is authoritative.

## Overview

The Portable Connection Profiles service provides export and import of remote connection profiles (SSH, SFTP, Docker, WSL, and jump routes) with optional AES-GCM password-protected encryption when secrets (passwords or private key references) are included. In conformance with Orvlet's standalone desktop workbench principles, all profile serialization, encryption, and merge validation are executed locally on the user's workstation without cloud sync dependencies.

## Key Capabilities

1. **Profile Schema & Packaging**:
   - Bundles connection metadata: host, port, username, auth methods, jump route links, and environment tags.
   - Distinct modes: **Sanitized export** (credentials stripped) or **Encrypted bundle** (password-protected AES-256-GCM envelope).

2. **Authenticated Symmetric Encryption**:
   - Generates PBKDF2-derived keys and AES-256-GCM ciphertexts with random salt and IV for encrypted profile exports.
   - Verifies authentication tags before decrypting and admitting imported profiles.

3. **Atomic Merge & Preview**:
   - Previews incoming connection profiles before merging into local state.
   - Detects conflicts by profile ID / host identity, offering `overwrite` or `rename` policies with failed-import rollback.

## Architecture

```
+-------------------------------------------------------------+
|                     Orvlet Workbench                        |
|                                                             |
|  +--------------------------------+  +-------------------+  |
|  | PortableConnectionProfilesDlg  |  | Quick Pick        |  |
|  +---------------+----------------+  +---------+---------+  |
|                  |                             |            |
|  +---------------v-----------------------------v---------+  |
|  | PortableConnectionProfilesService (Export & Import)   |  |
|  +---------------+-----------------------------+---------+  |
|                  |                             |            |
|  +---------------v------------+  +-------------v---------+  |
|  | AES-256-GCM Encryptor      |  | Atomic Merge Validator|  |
|  +----------------------------+  +-----------------------+  |
+-------------------------------------------------------------+
```

## Security & Privacy

- Secret inclusion is strictly opt-in and requires an export password.
- Decryption failures immediately abort without writing partial records.
