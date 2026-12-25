# Interactive multi-file diff staging inspector

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Goal

Provide granular, visual hunk and line-level staging and unstaging across multi-file agent edits. Rather than forcing an all-or-nothing commit of agent proposals, the multi-file interactive staging diff inspector enables developers to review side-by-side or unified diffs, selectively stage individual lines or hunks, discard specific unwanted modifications, and inspect security alerts prior to merging.

## Ownership and Architecture

- **Host (`packages/services/src/git/hunkService.ts`, `hunkPatch.ts`)**:
  - Computes precise unified diffs across working trees and indices.
  - Reconstructs valid patch buffers for selected hunks and line subsets.
  - Executes `git apply --cached` (for staging) or `git apply --cached -R` (for unstaging) with strict hunk boundary recounting and fingerprint verification to prevent race conditions.
  - Provides reversible undo tokens for accidental reverts.
- **Renderer / UI (`packages/ui/src/GitPane/`, `packages/ui/src/GitPaneReviewToolbar.tsx`, `packages/ui/src/ToolCallBlocks/renderers/EditInlineDiffContent.tsx`)**:
  - Multi-file split-pane navigation with viewed file tracking and progressive diff rendering.
  - Granular hunk action buttons (`Stage Hunk`, `Unstage Hunk`, `Revert Hunk`) and line-level selection menus.
  - Security review panel integration (`DiffSecurityReviewPanel.tsx`) flagging potential secrets, wildcard bindings, and shell-injection vectors directly alongside diff lines.
