# Multi-Tab Split Terminal Grid with Synchronized Typing

> **Status: superseded by [terminal-workbench.md](terminal-workbench.md), "Split grid and broadcast input".** The text
> below is the original plan and is kept for history; where it differs, terminal-workbench.md is
> authoritative (for example, nothing is ever run or inserted without an explicit user action).

## Overview
Allows splitting and managing multiple terminal sessions across grids and tabs, with synchronized command dispatch and multi-session overview monitoring.

## Architecture
- **Layer**: `packages/shared/src/terminalMultiDispatch.ts` provides session filtering, dispatch plan generation, and broadcast execution.
- **Service**: `packages/services/src/terminal/terminalMultiDispatchService.ts` tracks active sessions and maintains execution histories.
- **UI**: `packages/ui/src/terminal/TerminalMultiDispatchDialog.tsx` renders terminal multi-dispatch and overview grids.
- **Command Palette**: `open-terminal-overview` wired in `quickPickExtendedCommands.ts`.
- **Specification**: See [specs/terminal-multi-dispatch.md](terminal-multi-dispatch.md).

## Verification
- Automated test suite: `tests/terminal-multi-dispatch.test.ts`.
- Architecture governance: `pnpm architecture:check`.
