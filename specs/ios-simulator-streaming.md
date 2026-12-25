# iOS Simulator Streaming & Interactive Device Tools

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Streams iOS Simulator video frames and remote browser buffers directly into the workbench window with interactive coordinate click/tap forwarding, viewport resizing, and telemetry monitoring.

## Architecture
- **Layer**: `packages/shared/src/models/remotePipBrowser.ts` and `vncFramebufferPreview.ts`.
- **Service**: `packages/services/src/browser/remotePipBrowserService.ts` and `vncFramebufferPreviewService.ts`.
- **UI**: Picture-in-picture floating stream viewer with click forwarding.
- **Specification**: none. The former `specs/remote-pip-browser.md` covered an out-of-scope vendor-hosted service and was removed.

## Verification
- Automated test suite: `tests/remote-pip-browser.test.ts`.
- Architecture governance: `pnpm architecture:check`.
