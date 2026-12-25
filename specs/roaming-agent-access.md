# Roaming / Remote Agent Access

## Overview
Peer-to-peer authenticated remote access allowing users to drive desktop workbench agent tasks from another device (mobile or laptop) via authenticated local network listener or encrypted tunnel.

## Architecture
- **Layer**: `packages/desktop/src/main/remoteControl/` implements pairing, rate limiting, and device tokens.
- **Service**: Local network server with loopback-only binding, TLS encryption, and single-use pairing codes.
- **UI**: Remote control settings panel with active device registry and QR pairing dialog.
- **Specification**: See [specs/remote-control.md](remote-control.md).

## Verification
- Automated test suite: `tests/remote-control.test.ts`.
- Architecture governance: `pnpm architecture:check`.
