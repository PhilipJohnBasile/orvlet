# Shell Command Editor, Inspector and Completion

> **Status: superseded by [terminal-workbench.md](terminal-workbench.md), "Command editor".** The text
> below is the original plan and is kept for history; where it differs, terminal-workbench.md is
> authoritative (for example, nothing is ever run or inserted without an explicit user action).

## Purpose

Provides a structured, multiline shell command editing environment with contextual command token inspection, security risk heuristics, and history/syntax-aware completions before execution in a terminal.

## Architecture and Safety Principles

1. **Contextual Token Inspection**: Deconstructs shell command lines into distinct semantic tokens: program, subcommands, flags, arguments, pipes, and environment variables.
2. **Explicit Safety Heuristics**: Identifies potentially destructive commands (`rm -rf`, recursive permissions, elevated execution via `sudo`) and displays clear warnings without fabricating approvals.
3. **Smart Autocompletion**: Evaluates cursor position to supply relevant subcommands, common flags for ubiquitous CLI tools (`git`, `pnpm`, `docker`, `npm`), and contextual history matches.
4. **Non-Intrusive Terminal Dispatch**: Explicit user action sends the finalized command string to the active terminal session or copies it to the clipboard.
5. **Strict Local Execution**: Lexical analysis and completion indexing execute synchronously in-memory on the local workstation with no telemetry.

## Shipped Interface

- `ShellCommandEditorDialog`: accessible via QuickPick (`open-shell-command-editor`).
- Multiline editor with cursor positioning and token inspector drawer.
- Token explanation cards displaying argument purposes and flag descriptions.
- Completion list with keyboard selection.
- Run in terminal button with keyboard shortcut (Enter / Cmd+Enter).
