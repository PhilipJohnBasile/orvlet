# Remote Server Terminal with Synchronized Directory Tracking

> **Status: superseded by [remote-files.md](remote-files.md), "Remote terminal and resilient
> connections" (Folder tracking).** Implemented with OSC 7 reports from the shell and `cd` typed only
> at the prompt. The text below is the original plan.

## Overview
Connects a terminal shell session to a remote server while automatically synchronizing the terminal's working directory with the active remote file tree browser as the user navigates.

## Architecture
- **Layer**: `packages/shared/src/advancedTerminalAutomation.ts` defines `SshMoshSessionConfig`.
- **Service**: `packages/services/src/terminal/advancedTerminalAutomationService.ts` maintains remote session states and connection multiplexing.
- **UI**: `packages/ui/src/terminal/AdvancedTerminalAutomationDialog.tsx` renders connection status and synchronized remote directories.
- **Specification**: See [specs/advanced-terminal-automation.md](advanced-terminal-automation.md).

## Verification
- Automated test suite: `tests/advanced-terminal-automation.test.ts`.
- Architecture governance: `pnpm architecture:check`.
