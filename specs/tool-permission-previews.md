# Tool permission request previews

## Goal

Tool execution approvals require transparent, granular previews before execution. Whenever an agent requests permission to execute potentially destructive or privileged operations (such as running arbitrary shell commands, modifying workspace files, or initiating external network calls), Orvlet renders an interactive preview modal. The modal displays exact command invocations, parsed argument arrays, target file paths, and live before/after file diffs so the user can verify the operation with complete confidence before granting access.

## Ownership and Architecture

- **Host & Gateway Protocol**: Approval requests originate from the agent runtime or CUA permission broker. They emit structured approval prompts with tool name, action category, arguments, and affected targets.
- **Renderer / UI**:
  - `packages/ui/src/PermissionEditFileDiff.tsx` presents whole-file and hunk diffs for file modification operations with real line numbers and context lines.
  - `packages/ui/src/lib/permissionPresentation.ts` maps raw tool identifiers into user-friendly plain English descriptions, categorizing actions into shell, filesystem, network, or desktop integration.
  - `packages/ui/src/lib/permissionEditDiff.ts` resolves target file paths and computes proposed replacement text using literal replacements to guarantee preview fidelity.
- **Safety Invariants**:
  - Arguments and command lines are never executed prior to user consent.
  - Sensitive environment variables and secrets are masked or highlighted.
  - If a file cannot be read or an edit no longer cleanly applies against the current workspace state, the preview indicates staleness and prevents accidental overwrites.
