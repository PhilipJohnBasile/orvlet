# AI Command Output Explainer and Fixer

> **Status: superseded by [terminal-workbench.md](terminal-workbench.md), "Terminal assist (AI)".** The text
> below is the original plan and is kept for history; where it differs, terminal-workbench.md is
> authoritative (for example, nothing is ever run or inserted without an explicit user action).

## Overview
Automated error interception and diagnostics on failed terminal exit codes. Analyzes stderr traces and non-zero exit codes, parses error contexts, and synthesizes one-click patch commands and runbook fixes.

## Architecture
- **Layer**: `packages/shared/src/advancedTerminalAutomation.ts` provides error trace parsing, risk assessment, and auto-fix generation.
- **Service**: `packages/services/src/terminal/advancedTerminalAutomationService.ts` intercepts terminal exit codes and coordinates fixes.
- **UI**: `packages/ui/src/terminal/AdvancedTerminalAutomationDialog.tsx` displays error explanations and auto-fix actions.
- **Specification**: See [specs/advanced-terminal-automation.md](advanced-terminal-automation.md).

## Verification
- Automated test suite: `tests/advanced-terminal-automation.test.ts`.
- Architecture governance: `pnpm architecture:check`.
