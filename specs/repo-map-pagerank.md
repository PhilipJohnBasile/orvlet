# Repository Map Token Budget Optimizer and PageRank

> **Status: superseded.** The implemented design is `specs/code-map.md` (Settings → Code map and the
> agent's `CodeMap` tool). The text below is the earlier plan and names files that do not exist.

## Overview
Dynamic repository map generation analyzes symbol definitions, exports, imports, and references across repository files, ranking signatures using PageRank centrality to fit maximum structural context within a strict token budget.

## Architecture
- **Layer**: `packages/shared/src/repoMap.ts` defines symbol extraction, PageRank scoring, and token-bounded formatting.
- **Service**: `packages/services/src/repo-map/repoMapService.ts` maintains repository symbol indices and builds bounded maps.
- **UI**: `packages/ui/src/repo-map/RepoMapDialog.tsx` allows developers to preview repo maps and inspect token usage.
- **Command Palette**: `open-repo-map` wired in `quickPickExtendedCommands.ts`.
- **Specification**: See [specs/token-budgeted-repo-map.md](token-budgeted-repo-map.md).

## Verification
- Automated test suite: `tests/token-budgeted-repo-map.test.ts`.
- Architecture governance: `pnpm architecture:check`.
