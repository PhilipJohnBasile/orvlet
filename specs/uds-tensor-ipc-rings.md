# Zero-Copy Tensor IPC Rings over Unix Domain Sockets

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Ultra-low latency shared-memory and Unix Domain Socket (UDS) message framing between host workbench, background agents, and local inference workers with strict path validation and zero network exposure.

## Architecture
- **Layer**: `packages/shared/src/internalTransportProxies.ts` defines `StdioUdsBridgeConfig` and buffer framing utilities.
- **Service**: `packages/services/src/transport/internalTransportProxiesService.ts` implements framing, socket path validation, and UDS bridge routing.
- **UI**: Internal transport proxies dialog and traffic metrics viewer.
- **Specification**: See [specs/internal-transport-proxies.md](internal-transport-proxies.md).

## Verification
- Automated test suite: `tests/internal-transport-proxies.test.ts`.
- Architecture governance: `pnpm architecture:check`.
