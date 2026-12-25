# Remote SFTP/S3/WebDAV File Browser Integration

> **Status: superseded by [remote-files.md](remote-files.md).** SFTP and WebDAV browsing is implemented in the Remote Files view, see [remote-files.md](remote-files.md). S3 and FTP are not implemented. The text below is the
> original plan and is kept for history; where it differs, remote-files.md is authoritative.

## Overview
Provides a multi-protocol transfer engine and remote file manager supporting SFTP, S3, FTP, and WebDAV endpoints with atomic transfers, queue management, progress reporting, and pause/resume capabilities.

## Architecture
- **Layer**: `packages/shared/src/transfer/` defines endpoint credentials, transfer tasks, and queue models.
- **Service**: `packages/services/src/transfer/multiProtocolTransferService.ts` executes concurrent protocol transfers with progress reporting.
- **UI**: `packages/ui/src/transfer/MultiProtocolTransferDialog.tsx` renders transfer queues, bandwidth statistics, and endpoint trees.
- **Command Palette**: `open-multi-protocol-transfer` wired in `quickPickExtendedCommands.ts`.
- **Specification**: See [specs/multi-protocol-transfer.md](multi-protocol-transfer.md).

## Verification
- Automated test suite: `tests/multi-protocol-transfer.test.ts`.
- Architecture governance: `pnpm architecture:check`.
