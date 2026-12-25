# LocalDocs Hybrid Semantic Vector & BM25 Keyword Search

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Air-gapped document indexer fusing dense semantic embeddings with BM25 lexical keyword ranking for high-precision retrieval over PDF, DOCX, and markdown documentation without network egress.

## Architecture
- **Layer**: `packages/shared/src/advancedEditorWorkbench.ts` defines `LocalDocIndexEntry`.
- **Service**: `packages/services/src/editor/advancedEditorWorkbenchService.ts` indexes documents into vector chunks via `indexLocalDocs`.
- **UI**: `packages/ui/src/editor/AdvancedEditorWorkbenchInspector.tsx` renders indexed documentation libraries, chunk counts, and search previews.
- **Specification**: See [specs/advanced-editor-workbench.md](advanced-editor-workbench.md).

## Verification
- Automated test suite: `tests/advanced-editor-workbench.test.ts`.
- Architecture governance: `pnpm architecture:check`.
