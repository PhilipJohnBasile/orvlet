# Browser Use with Persistent Per-Agent Profiles

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Isolated per-agent browser sessions with persistent cookie and storage partitions, dedicated user-agent signatures, and picture-in-picture stream previewing to prevent cross-task credential contamination.

## Architecture
- **Layer**: `packages/shared/src/models/remotePipBrowser.ts` defines streaming sessions and telemetry.
- **Service**: `packages/services/src/browser/remotePipBrowserService.ts` manages stream lifecycle and input forwarding.
- **UI**: Remote PiP browser overlay and profile manager.
- **Specification**: none. The former `specs/remote-pip-browser.md` covered an out-of-scope vendor-hosted service and was removed.

## Verification
- Automated test suite: `tests/remote-pip-browser.test.ts`.
- Architecture governance: `pnpm architecture:check`.
