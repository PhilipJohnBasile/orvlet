# Atomic Dual-Pane File Synchronizer

> **Status: superseded by [remote-files.md](remote-files.md).** Implemented as the Remote Files view's two panes and folder sync (local or remote, preview then atomic apply), see [remote-files.md](remote-files.md). The text below is the
> original plan and is kept for history; where it differs, remote-files.md is authoritative.

## Overview
The dual-pane file synchronizer allows developers and agents to compare two local or remote directory trees, analyze file metadata differences (size, mtime, presence), compute deterministic change plans (create, update, delete, skip), and execute atomic synchronization operations.

## Architecture
- **Layer**: `packages/shared/src/folderSync.ts` provides file metadata definitions, ignore/skip rule evaluation, plan generation, and filtering.
- **Service**: `packages/services/src/sync/folderSyncService.ts` executes synchronization plans with transaction rollback and error reporting.
- **UI**: `packages/ui/src/sync/FolderSyncDialog.tsx` renders split folder views, transfer diffs, and action buttons.
- **Command Palette**: `open-folder-sync` wired in `quickPickExtendedCommands.ts`.
- **Specification**: See [specs/folder-sync.md](folder-sync.md).

## Verification
- Automated test suite: `tests/folder-sync.test.ts`.
- Architecture governance: `pnpm architecture:check`.
