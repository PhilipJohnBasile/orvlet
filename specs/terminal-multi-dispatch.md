# Terminal Overview and Multi-Session Command Dispatch

> **Status: superseded by [terminal-workbench.md](terminal-workbench.md), "Overview and dispatch".** The text
> below is the original plan and is kept for history; where it differs, terminal-workbench.md is
> authoritative (for example, nothing is ever run or inserted without an explicit user action).

## Purpose

Enables power users and developers managing multiple concurrent terminal sessions to inspect all active sessions at a glance ("Omniview") and explicitly dispatch shell commands to a selected set of sessions with pre-execution confirmation.

## Architecture and Safety Principles

1. **Explicit Target Selection**: Dispatch requires an explicit target session selection and a deliberate "Dispatch" confirmation action. Ordinary typing never broadcasts to multiple terminals.
2. **Per-Session Isolation & Accounting**: Commands are dispatched independently to each target session's stdin/execution pipeline. A failure in one session does not halt execution in others.
3. **Session Overview State**: Each session overview snapshot captures the terminal nickname, working directory, running status, last command, and recent preview output lines.
4. **Audit and Result Reporting**: Each multi-session dispatch operation produces an immutable `MultiDispatchResult` containing timestamps, per-target execution status, and error details.
5. **Local-First Design**: All dispatching and state tracking operate entirely on the local Host with zero external network dependencies or telemetry.

## Shipped Interface

- `TerminalMultiDispatchDialog`: accessible via QuickPick palette command (`open-terminal-overview`).
- Allows searching/filtering terminals by nickname or path.
- Checkbox selection with "Select All" / "Clear Selection" controls.
- Explicit confirmation modal before multi-terminal dispatch.
- Output log displaying individual dispatch receipts.
