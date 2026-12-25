# Project Publishing Mappings and Changed-File Queue

> **Status: superseded by [remote-files.md](remote-files.md).** Implemented as the Remote Files publishing mapping and changed-file queue, see [remote-files.md](remote-files.md). The text below is the
> original plan and is kept for history; where it differs, remote-files.md is authoritative.

## Overview

In desktop web and application development, developers frequently configure project publishing destinations (e.g., local preview servers, staging directories, or remote deployment targets). Tracking changed files automatically and queuing them for selective, user-triggered deployment prevents stale or inadvertent overwrites.

Nova introduces project publishing mappings and changed-file queue (Row 1051). Orvlet provides local-first, privacy-preserving publishing with destination mapping, ignore rules, conflict detection, and user-directed upload and reverse download.

## Architecture & Guarantees

1. **Publishing Destinations (`PublishDestination`):**
   - Maps a project's `localRoot` to an explicit `remoteRoot` / staging directory.
   - Configures destination-specific `ignoreRules` (e.g., `*.tmp`, `node_modules`, `.git`, `.env*`).
   - Retains destination credentials/paths without telemetry or unauthorized transmission.

2. **Changed-File Queue (`PublishQueueItem`):**
   - Automatically tracks modified project files against the target destination.
   - Indicates change type, file size, timestamp diff, and status (`pending`, `in_progress`, `published`, `failed`).
   - Detects conflicts when both local and remote files have been modified independently.

3. **User-Triggered & Selective Execution:**
   - Publishing is strictly user-initiated; files are never published without deliberate approval.
   - Supports selecting specific files from the queue for publishing.
   - Supports reverse publishing (downloading newer files from destination to local workspace) with conflict prompts to safeguard uncommitted local edits.

4. **Desktop Workbench Integration:**
   - Accessible via QuickPick command `open-project-publishing`.
   - `ProjectPublishingDialog` provides destination switching, queue filtering, conflict inspection, and publishing execution in the monochrome design system.
