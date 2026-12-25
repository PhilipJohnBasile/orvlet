# Contextual editor and terminal clips

> **Status: superseded by [terminal-workbench.md](terminal-workbench.md), "Clips".** The text
> below is the original plan and is kept for history; where it differs, terminal-workbench.md is
> authoritative (for example, nothing is ever run or inserted without an explicit user action).

## Goal

Provide a local-first library of contextual clips and snippets for terminal sessions and code editors, with support for scope filtering (terminal, editor, project, global), trigger prefixes, navigable named placeholders, and explicit execution boundaries (Row 1053).

## Data Model

Clips are modeled in `packages/shared/src/contextualClips.ts`:

- `id`: unique clip identifier (`clip-<uuid>` or built-in ID).
- `title`: human-readable label.
- `content`: text template containing optional indexed placeholders (`${1:placeholder}`).
- `scope`: `"terminal" | "editor" | "project" | "global"`.
- `language`: optional language hint (`bash`, `typescript`, `python`, `sql`, `json`).
- `trigger`: optional prefix trigger shortcut (e.g. `!gbf`).
- `executeOnTerminalInsert`: boolean; if true, executing newline is appended when inserted into an identified terminal. Defaults to false (safe-by-default).
- `createdAt` / `updatedAt`: ISO timestamps.

## Placeholders and Interpolation

- `${1:variable_name}` defines an indexed parameter with a default label.
- `renderClipWithValues` replaces placeholders with user-supplied values while keeping defaults when blank.
- The UI exposes structured input fields for each placeholder in the selected clip.

## Persistence and Service

- `ContextualClipsService` (`packages/services/src/clips/contextualClipsService.ts`) manages CRUD operations and writes to `~/.orvlet/v2/clips.json`.
- When no custom clips exist, defaults (`DEFAULT_CONTEXTUAL_CLIPS`) provide common Git, Docker, cURL, and TypeScript patterns.

## User Interface

- `ContextualClipsDialog` (`packages/ui/src/clips/ContextualClipsDialog.tsx`) provides:
  - Scope filter tabs (All, Terminal, Editor, Global).
  - Search filter input by title, code content, or trigger shortcut.
  - Parameter form for real-time placeholder interpolation.
  - Formatted preview pane.
  - Insert action with execution mode indicator.
- Palette command `quickPick.command.openContextualClips` ("Contextual Clips & Snippets...") registered in `quickPickCommands.ts`.

## Verification

- Automated test suite: `tests/contextual-clips.test.ts`.
- Validates placeholder parsing, value rendering, filter queries, service persistence, and QuickPick registration.
