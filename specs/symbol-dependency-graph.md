# Symbol-Level Semantic Dependency Graph

> **Status: superseded.** The implemented design is `specs/code-map.md` (Settings → Code map and the
> agent's `CodeMap` tool). The text below is the earlier plan and names files that do not exist.

## Overview
Cross-file AST dependency extraction indexing imports, call hierarchies, type definitions, and caller/callee relationships into an in-memory graph for instant context assembly and cross-repo navigation without full file scans.

## Architecture
- **Layer**: `packages/shared/src/advancedEditorWorkbench.ts` provides symbol dependency graph representation, multi-repo synchronization, and indexing logic.
- **Service**: `packages/services/src/editor/advancedEditorWorkbenchService.ts` maintains symbol graphs and multi-repo state.
- **UI**: `packages/ui/src/editor/AdvancedEditorWorkbenchInspector.tsx` renders symbol dependencies and workspace graphs.
- **Specification**: See [specs/advanced-editor-workbench.md](advanced-editor-workbench.md).

## Verification
- Automated test suite: `tests/advanced-editor-workbench.test.ts`.
- Architecture governance: `pnpm architecture:check`.
