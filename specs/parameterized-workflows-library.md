# Workflows Library with Parameterized Inputs

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Interactive workflows library allowing developers to browse, edit, parameterize, and run multi-step markdown shell runbooks with dynamic variable forms and execution safety bounds.

## Architecture
- **Layer**: `packages/shared/src/shellRunbooks.ts` provides parameter extraction, template rendering, and markdown runbook parsing.
- **Service**: `packages/services/src/terminal/` manages runbook storage and terminal execution dispatch.
- **UI**: `packages/ui/src/terminal/ShellRunbooksDialog.tsx` renders interactive parameterized forms.
- **Command Palette**: `open-shell-runbooks` wired in `quickPickExtendedCommands.ts`.
- **Specification**: See [specs/shell-runbooks.md](shell-runbooks.md).

## Verification
- Automated test suite: `tests/shell-runbooks.test.ts`.
- Architecture governance: `pnpm architecture:check`.
