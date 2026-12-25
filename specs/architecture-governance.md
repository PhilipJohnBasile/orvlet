# Architecture governance and repository architecture maps

## Goal

Provide automated codebase architecture governance, dependency graph generation, and bounded context validation across packages and modules. Developers can generate complete Mermaid architectural maps of the workspace, inspect package layering invariants, and detect boundary violations before code changes are committed.

## Architecture and Tooling

- **Dependency Graph Generator (`scripts/dependency-graph.mjs`)**:
  - Parses TypeScript ASTs across all workspace files (`packages/*`, `apps/*`, `extensions/*`).
  - Emits comprehensive Mermaid (`.mmd`) architecture diagrams showing directed import dependencies, cluster groupings, and isolated modules.
  - Supports `--direction`, `--format`, and subgraph isolation for focused inspection.
  - The diagram is generated on demand (`pnpm dep:graph`, default output `dependency-graph.mmd` at the
    repository root) and is not tracked: a committed snapshot goes stale with every change. The last
    tracked snapshot (generated 2026-09-29) named 320 of its 3,463 files that no longer existed and no
    script, test, build step or document read it, so row 1618 removed it and ignores the output.
- **Architecture Checker (`scripts/architecture/architecture-check.mjs`)**:
  - Validates package boundaries, prevents circular dependencies, and checks module-level import rules.
  - Inspects bounded context contracts (`architecture:context <module>`).
  - Enforces 0 new violations policy across pull requests.
- **Governance Skill (`.agents/skills/architecture-governance/SKILL.md`)**:
  - Enforces baseline-aware architecture rules on every code edit.
