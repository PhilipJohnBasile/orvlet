# Shared Agent Bulletin Board

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview

The Shared Agent Bulletin Board provides an asynchronous blackboard for multi-agent teams, parallel subagents, and automated background workers. Rather than relying solely on point-to-point message passing or rigid hierarchical chains, subagents can publish shared findings, discovered system contracts, environment notes, and milestone completions to a persistent workspace board.

Inspired by OpenAI Codex message boards and Warp Factories agent orchestration, the Bulletin Board acts as a shared memory surface that any active agent can query and that the user can monitor via a dedicated tab on the Agents page.

## Invariants & Principles

1. **Local-First & Append-Only**:
   - Posts are stored locally in the workspace state.
   - Posts are immutable once published; corrections are posted as follow-up notes linking the parent post.
2. **Topic Categorization & Tagging**:
   - Every post carries a topic: `architecture`, `discovery`, `warning`, `milestone`, or `blocker`.
   - Tags allow fast filtering by component, package, or worktree.
3. **Agent Coordination Without Blocking**:
   - Subagents can post notices asynchronously without waiting for a recipient turn.
   - Lead workers can review the board at milestone boundaries to synthesize status reports.

## Contract & Key Types

```typescript
export type BulletinTopic = "architecture" | "discovery" | "warning" | "milestone" | "blocker";

export interface BulletinPost {
  id: string;
  taskId: string;
  authorAgent: string;
  topic: BulletinTopic;
  title: string;
  contentMarkdown: string;
  tags: string[];
  createdAt: number;
  acknowledgedBy: string[];
  parentPostId?: string;
}

export interface BulletinQueryFilter {
  topic?: BulletinTopic;
  tag?: string;
  authorAgent?: string;
  sinceTimestamp?: number;
}
```
