# Previewable Folder Synchronization

> **Status: superseded by [remote-files.md](remote-files.md).** Implemented on real folders (this Mac, SFTP, WebDAV) with preview, apply, trash and two-way state, see [remote-files.md](remote-files.md). The text below is the
> original plan and is kept for history; where it differs, remote-files.md is authoritative.

## Overview

In desktop development and deployment, developers frequently need to synchronize directories between project roots, build output directories, and local staging targets.

Transmit introduces previewable folder synchronization with directional comparison, skip rules, optional destination-orphan deletion, simulated plans, and execution reports (Row 1050). Orvlet provides local-first, privacy-preserving, and non-destructive folder synchronization adhering to the repository's strict local-first desktop workbench principles.

## Architecture & Guarantees

1. **Directional Comparison & Skip Rules:**
   - Supports directional transfer (`source-to-destination`, `destination-to-source`) or bidirectional sync.
   - Skip rules filter out build artifacts, temporary caches, and VCS directories (e.g., `node_modules`, `.git`, `.DS_Store`).
   - Destination orphan deletion is explicitly opt-in and disabled by default for data safety.

2. **Immutable Sync Plans (`FolderSyncPlan`):**
   - Synchronization is strictly separated into a **preview simulation phase** and an **execution phase**.
   - An immutable `FolderSyncPlan` is computed containing:
     - `id`: Unique timestamped plan ID.
     - `sourceRoot` and `destinationRoot`.
     - `entries`: Array of planned item actions (`create`, `update`, `delete`, `skip`) with size, timestamp diff, and human-readable reason.
     - `summary`: Aggregate metrics including items to transfer, items to delete, bytes to transfer, and skipped items.

3. **Safe Execution with Partial-Failure Reporting:**
   - Execution requires explicit user confirmation of the generated plan.
   - File operations are individually isolated; a failure to write or delete a single file does not corrupt the remaining operations.
   - Generates an immutable `FolderSyncExecutionResult` detailing completed operations, failed operations, and specific error diagnostics.

4. **Desktop Workbench Integration:**
   - Accessible via QuickPick command `open-folder-sync`.
   - `FolderSyncDialog` renders source/destination inputs, rule toggles, preview comparison table, and execution progress within the monochrome design system.
