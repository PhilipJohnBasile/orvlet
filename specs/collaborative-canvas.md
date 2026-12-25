# Interactive Collaborative Canvas

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview

The Collaborative Canvas provides an interactive, live split surface in the Orvlet desktop workbench where users and agents can collaboratively author, inspect, format, and refine documents (Markdown, architectural specifications, checklists, and code snippets) without intrusive modal dialogs or detached scratchpads.

Inspired by frontier local agent workbenches (such as LM Studio Bionic), the Canvas serves as a dedicated working surface that bridges conversational prompts and persistent repository artifacts.

## Invariants & Principles

1. **Local-First & Non-Destructive**:
   - Canvas state is maintained locally within the active window host.
   - Edits are committed either to designated workspace files or ephemeral canvas drafts with full revision history.
2. **Singular State Ownership**:
   - The canvas document state is owned by `CollaborativeCanvasService`.
   - The UI renders projections and dispatches atomic update operations (e.g. `insertText`, `replaceBlock`, `setHeading`, `toggleChecklist`).
3. **User & Agent Co-Authoring**:
   - Both user manual edits and agent tool completions generate distinct revision tags (`user` vs `agent`).
   - Agent suggestions highlight uncommitted blocks with clear Accept / Revert controls.
4. **No External Network Dependencies**:
   - Document rendering and markdown parsing happen entirely on-device with zero telemetry or cloud sync.

## Contract & Key Types

```typescript
export type CanvasDocumentFormat = "markdown" | "code" | "rich_text" | "tasklist";

export interface CanvasDocument {
  id: string;
  title: string;
  format: CanvasDocumentFormat;
  content: string;
  version: number;
  lastModifiedBy: "user" | "agent";
  createdAt: number;
  updatedAt: number;
  workspacePath?: string;
  associatedTaskId?: string;
}

export interface CanvasRevision {
  documentId: string;
  version: number;
  content: string;
  author: "user" | "agent";
  changeSummary: string;
  timestamp: number;
}

export interface CanvasBlockProposal {
  proposalId: string;
  documentId: string;
  startLine: number;
  endLine: number;
  proposedContent: string;
  status: "pending" | "accepted" | "rejected";
}
```
