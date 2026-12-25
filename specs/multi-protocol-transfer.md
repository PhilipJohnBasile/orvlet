# Multi-Protocol File Transfer Manager Specification

> **Status: superseded by [remote-files.md](remote-files.md).** SFTP and WebDAV transfers with a queue, progress, cancel and conflict rules are implemented as described in [remote-files.md](remote-files.md). FTP/FTPS and S3 are not implemented (S3 needs a vendor account or a local S3-compatible server; re-scoping needed). The text below is the
> original plan and is kept for history; where it differs, remote-files.md is authoritative.

## Overview

The Multi-Protocol File Transfer Manager provides a unified, user-facing transfer queue and remote server connection manager supporting SFTP, FTP/FTPS, WebDAV, and S3-compatible object endpoints. In conformance with Orvlet's standalone desktop workbench principles, all transfer credentials, progress tracking, and conflict rules are stored and managed locally on the user's workstation.

## Key Capabilities

1. **Protocol Adaptability**:
   - Manages connection endpoints for SFTP, FTP/FTPS, WebDAV, and S3.
   - Saves endpoint configuration (host, port, username, authentication type, base directory) in encrypted local storage.

2. **Unified Transfer Queue**:
   - Enqueues upload and download tasks with source and destination URI identity.
   - Real-time bytes-transferred progress, transfer speed estimation, and cancel/pause/resume controls.

3. **Conflict Resolution Rules**:
   - Policy configuration: `overwrite`, `skip`, `rename`, `prompt`.
   - Emits transfer receipts upon task completion.

## Architecture

```
+-------------------------------------------------------------+
|                     Orvlet Workbench                        |
|                                                             |
|  +------------------------------+  +---------------------+  |
|  | MultiProtocolTransferDialog  |  | Quick Pick          |  |
|  +--------------+---------------+  +----------+----------+  |
|                 |                             |             |
|  +--------------v-----------------------------v----------+  |
|  | MultiProtocolTransferService (Transfer Queue & Store) |  |
|  +--------------+-----------------------------+----------+  |
|                 |                             |             |
|  +--------------v-------------+  +------------v----------+  |
|  | Endpoint Connection Pool   |  | Queue Progress Engine |  |
|  +----------------------------+  +-----------------------+  |
+-------------------------------------------------------------+
```

## Security & Privacy

- Transfers strictly connect to user-designated server addresses.
- Passwords and SSH keys are stored in the host OS keychain or local encrypted storage.
