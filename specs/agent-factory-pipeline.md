# Autonomous Agent Factory Pipeline Builder

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Configure recurring multi-step workflows and task factory pipelines triggered by webhooks, git commits, or timers, executing code review, test runs, and build verification.

## Architecture
- **Layer**: `packages/shared/src/models/cloudTasksBridge.ts` defines task requests, statuses, and steps.
- **Service**: `packages/services/src/cloud/cloudTasksBridgeService.ts` dispatches tasks, collects logs, and synchronizes artifacts.
- **UI**: Cloud Tasks Bridge dialog with task status cards and step progress.
- **Specification**: none. The former `specs/cloud-tasks-bridge.md` covered an out-of-scope vendor-hosted service and was removed.

## Verification
- Automated test suite: `tests/cloud-tasks-bridge.test.ts`.
- Architecture governance: `pnpm architecture:check`.
