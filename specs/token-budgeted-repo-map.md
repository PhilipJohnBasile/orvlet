# Token-Budgeted Repository Dependency Map

> **Status: superseded.** The implemented design is `specs/code-map.md` (Settings → Code map and the
> agent's `CodeMap` tool). The text below is the earlier plan and names files that do not exist.

## Goal

Provide a repository map of source symbols, definitions, and signatures ranked by dependency relationships, file depth, and prompt context relevance under a strict token budget, matching the repo map capabilities found in Aider.

## Architecture & Data Flow

```
Workspace Source Files
           │
           ▼
RepoMapService (packages/services/src/repo-map/repoMapService.ts)
     - extractSymbolsFromCode (functions, classes, interfaces, types)
     - In-memory symbol cache with per-file invalidation
     - Score ranking by symbol density and query relevance
           │
           ▼
renderTokenBudgetedRepoMap (packages/shared/src/repoMap.ts)
     - Strict token budgeting enforcement (~4 chars / token)
     - Truncation marker `... [budget limit]` when budget is exceeded
           │
           ▼
RepoMapDialog (packages/ui/src/repo-map/RepoMapDialog.tsx)
     - Interactive budget selector (512, 1024, 2048, 4096 tokens)
     - Real-time keyword / symbol query filtering
     - Direct "Send to Composer" insertion
           │
           ▼
QuickPick Command ("open-repo-map")
```

## Security & Local-First Boundaries

1. **Local Analysis**: AST and signature extraction occurs entirely on the local device; no code is uploaded to third-party indexing engines.
2. **Context Budget Protection**: Token estimation ensures model context windows are never blown out by large repositories.
3. **Deterministic Output**: Ranking and formatting are deterministic for identical file trees and token limits.
