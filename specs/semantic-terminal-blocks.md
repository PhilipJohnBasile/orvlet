# Semantic Terminal Command Blocks

> **Status: superseded by [terminal-workbench.md](terminal-workbench.md), "Command blocks".** The text
> below is the original plan and is kept for history; where it differs, terminal-workbench.md is
> authoritative (for example, nothing is ever run or inserted without an explicit user action).

## Goal

Provide structured command execution boundaries, outputs, status tracking, search filtering, and navigation for terminal sessions, matching the command block workflows found in modern terminals like Warp.

## Architecture & Data Flow

```
PTY Data Stream / User Invocation
           │
           ▼
TerminalBlockService (packages/services/src/terminal/terminalBlockService.ts)
     - createTerminalBlock / appendBlockOutput / finalizeTerminalBlock
     - Session buffer (up to 100 blocks per session)
     - Status transitions: running -> success | failed | interrupted
           │
           ▼
TerminalBlocksDialog (packages/ui/src/terminal/TerminalBlocksDialog.tsx)
     - Command block search and status filtering
     - Command block list with status badge & timestamps
     - Detailed output viewer, copy command, copy output, re-run
           │
           ▼
QuickPick Command ("open-terminal-blocks")
```

## Security & Local-First Boundaries

1. **Local-Only State**: All command block models and outputs reside in local memory; no remote telemetries or sync relays.
2. **Safe Output Handling**: Truncation and line parsing stay within memory limits to prevent terminal stream runaway.
3. **Explicit Execution**: Re-running or inserting commands from blocks requires explicit user interaction and preserves workspace and shell approval boundaries.
