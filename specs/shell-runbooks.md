# Markdown shell runbooks with parameterized insertion

> **Status: superseded by [terminal-workbench.md](terminal-workbench.md), "Workflows".** The text
> below is the original plan and is kept for history; where it differs, terminal-workbench.md is
> authoritative (for example, nothing is ever run or inserted without an explicit user action).

## Goal

Provide structured Markdown shell runbooks with parameterized variables and explicit terminal insertion, achieving parity with Warp Terminal notebooks (Row 1060).

## Architecture & Data Model

Runbooks are modeled in `packages/shared/src/shellRunbooks.ts`:

- `ShellRunbook`:
  - `id`: unique runbook identifier.
  - `title`: human-readable title extracted from the top-level H1 `# ...`.
  - `description`: overview paragraph extracted following the title.
  - `markdownContent`: complete markdown source.
  - `blocks`: list of extracted `ShellRunbookBlock` items.
  - `parameters`: list of extracted `ShellRunbookParameter` items.
- `ShellRunbookBlock`:
  - `id`: unique block identifier.
  - `language`: shell language (`bash`, `sh`, `zsh`, `shell`).
  - `code`: raw shell command template.
  - `parameters`: array of extracted parameter names found in the block.
- `ShellRunbookParameter`:
  - `name`: uppercase parameter identifier.
  - `description`: descriptive label.
  - `defaultValue`: fallback string value.

## Parameter Extraction & Rendering

- Parameter patterns: `{{PARAMETER}}` and `${PARAMETER}`.
- `extractParameterNames(code)`: scans shell code blocks and extracts distinct parameter names.
- `renderParameterizedCode(code, values, defaults)`: interpolates parameter values into the template.
- Execution boundary: parameter rendering prepares commands for review and explicit insertion; execution is never automatic or hidden.

## User Interface

- `ShellRunbooksDialog` (`packages/ui/src/terminal/ShellRunbooksDialog.tsx`):
  - Monochrome palette (`--ground`, `--panel`, `--line`, `--ink`, `--muted`, `--code`).
  - Search filter input by title, description, or shell commands.
  - Runbook selector list.
  - Dynamic parameter form allowing live editing of variables.
  - Block preview cards with "Insert Block" and "Insert All Blocks".
- Palette integration:
  - `quickPick.command.openShellRunbooks` ("Markdown Shell Runbooks...") in `packages/ui/src/quickpick/quickPickCommands.ts`.

## Verification

- Automated test suite: `tests/shell-runbooks.test.ts`.
- Validates parameter extraction, interpolation, Markdown parsing, built-in runbooks, and QuickPick registration.
