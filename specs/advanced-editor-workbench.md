# Advanced Editor Workbench & Context Engine Specification

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Purpose & Scope
Orvlet integrates deep code understanding, offline knowledge, and intelligent editor capabilities:
1. **Symbol-Level Semantic Dependency Graph**: Indexes call hierarchies, import graphs, and type dependencies in memory without continuous full-tree rescans.
2. **Multi-Repo Context Synchronization**: Aggregates disparate local repository checkouts into unified cross-project context.
3. **Multi-Line Inline Ghost Text Intent**: Context-aware indentation matching and next-edit file suggestions.
4. **LocalDocs Offline RAG Indexer**: Air-gapped local PDF, DOCX, and markdown vector indexing with zero remote egress.
5. **Persona Role Profiles**: Customizable agent personas with scoped tool allow/deny lists and token budgets.
6. **Scriptable ADK Lifecycle Hooks**: User-defined event hooks before prompts, after tools, on error, and on task completion.
7. **Dual-Brain Split Architecture**: Routes complex reasoning to deep reasoning models while streaming deterministic edits to local low-latency engines.

## Architecture
- **Data Models**: `@orvlet/shared/advancedEditorWorkbench.ts`.
- **Service Layer**: `AdvancedEditorWorkbenchService` (`packages/services/src/editor/advancedEditorWorkbenchService.ts`).
- **UI Surface**: `AdvancedEditorWorkbenchInspector` (`packages/ui/src/editor/AdvancedEditorWorkbenchInspector.tsx`).
