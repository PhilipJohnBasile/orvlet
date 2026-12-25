# Multi-agent surface consolidation (row 3496)

## Gate

Consolidate the six multi-agent surfaces to three while preserving commands,
aliases, saved state and access to each workflow.

## Decision (2026-12-20)

The three destinations are **Review**, **Council** and **Fleet**.

| Legacy surface | Destination | Preservation rule |
| --- | --- | --- |
| `/boost` → `RunAttemptsDialog` (boost mode) | Review | `/boost` command, `--attempts` parsing, boost checks and comparing review unchanged; dialog still opens via the `run-attempts` evidence request. |
| `/review` → `RevisionReviewDialog` | Review | `/review` command, `--parallel` / `--models` flags, review-delivery settings (`dialog` / `inline` / `detached`) and the `workspaceKey + "\0revision:" + label` change-review store key unchanged. |
| `WorkbenchCouncilDrawer` (cache inspector, trajectory, egress/savings, presets, composer controls) | Council | Drawer tabs, keyboard handling and controller state unchanged. |
| Subagents settings / inspection (`SubagentsSection`, `SubagentLimitsSettings`, agent inspection) | Council | Settings section ids and saved subagent preferences unchanged; subagents are configured and inspected from the Council destination, not as a separate top-level surface. |
| `FleetCapacityPlannerCard` / PowerFleet routing | Fleet | Fleet capacity planning, lane selection and power/fleet status unchanged; the card is the Fleet surface, reachable from the Council drawer capacity tab and as a standalone Fleet surface. |
| Multi-agent slash commands in the composer (`multiAgentSlashCommands.ts`) | Entry points into Review / Council / Fleet | `/boost`, `/review`, `/moa`, `/teamwork` and `/research` keep their names, argument hints and parsing; each routes into one of the three destinations. |

## Implementation discipline

- Spec first (this file), then one slice at a time: mapping module, Review
  surface, Fleet surface, Council entry points.
- No command, alias, saved-state key, store key or delivery mode is renamed or
  removed. Consolidation is a routing/presentation change only.
- Each slice: `pnpm exec oxlint <changed files>` 0/0, `pnpm typecheck` exit 0,
  `pnpm architecture:check --changed` 0 violations, targeted tests run for
  real, then commit.
- Live Electron acceptance (opening each destination in the real app) remains
  open until the live app lane runs; pure-CPU slices are verified by unit
  tests only and must not be claimed as live-verified.

## Pure-CPU phase (verified 2026-12-20)

- Mapping module `packages/ui/src/multi-agent/multiAgentSurfaces.ts` with
  `packages/ui/test/multiAgentSurfaces.test.ts`: 4/4 pass.
- `ReviewSurface` (`packages/ui/src/attempts/ReviewSurface.tsx`) is the single
  Review entry for both `run-attempts` and `review-revision` evidence kinds;
  `EvidenceHost` delegates to it. Existing `multiAgentCommands.test.ts` still
  passes (12/12 combined with the mapping tests).
- `FleetSurface` (`packages/ui/src/workbench-council/FleetSurface.tsx`) wraps
  `FleetCapacityPlannerCard`; the Council drawer capacity tab renders it and
  the drawer carries `data-surface="council"`. `council-r12-seat5-ui-wiring`
  still passes 5/5.
- Gates per slice: oxlint 0/0, `pnpm typecheck` exit 0,
  `pnpm architecture:check --changed` 0 violations.
