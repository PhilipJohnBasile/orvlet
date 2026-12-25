# Pure-CPU Workbench Council UI Panels Specification (Round 2 Wave B2: Rows #3402, #3404, #3407, #3408, #3411, #3428)

This specification defines the pure-CPU React workbench UI components in `packages/ui/src/workbench-council/` that surface the deterministic domain modules from `specs/council-cpu-workbench-differentiators.md` and `packages/shared/src/cli-and-ops/harness-presets-and-telemetry.ts` for parity ledger rows `#3402`, `#3404`, `#3407`, `#3408`, `#3411`, and `#3428`.

## Architecture and Ownership

All components live in `packages/ui/src/workbench-council/` and obey Orvlet's UI and architecture boundaries:

- **Single authoritative state owner:** Every component consumes immutable snapshots or reports produced by `@orvlet/shared/workbench/*` and `@orvlet/shared/cli-and-ops/harness-presets-and-telemetry` via props and emits explicit callbacks (`onSelectTurn`, `onForkFromTurn`, `onScrubTurn`, `onSelectRateCard`, `onReclaimResult`, `onPlainTextModeChange`, `onCopyTable`) so the host store or controller remains the sole owner of mutable application state. Local React state is strictly limited to presentation concerns (active inspector selection, fork-form draft inputs, and transient copy/reclaim status announcements).
- **Public package boundaries only:** Shared domain types and pure functions are imported exclusively through public `@orvlet/shared/...` subpaths (`@orvlet/shared/workbench/prompt-cache-inspector`, `@orvlet/shared/workbench/trajectory-time-travel`, `@orvlet/shared/workbench/zero-egress-and-savings`, `@orvlet/shared/workbench/composer-reclaim-and-scoping`, and `@orvlet/shared/cli-and-ops/harness-presets-and-telemetry`). No repository, SQLite, Electron main, or runtime implementations are imported.
- **Zero side effects and pure CPU:** No synchronous I/O, no network requests, no telemetry uploads, no secret logging, no GPU/MLX/Metal calls, and no native `<select>` elements in product chrome (`DESIGN.md`).
- **Design system and accessibility:** English-only sentence-case labels, Orvlet `text-ui-*` typography scale, semantic color tokens, `rounded-xl` -> `rounded-lg` -> `rounded-md` container radius hierarchy, and ARIA roles (`region`, `status`, `alert`, `aria-pressed`, `aria-current`, accessible form labels).

## Component Contracts

### 1. `PromptCacheBreakInspectorPanel` (`#3407`)

- Backed by `@orvlet/shared/workbench/prompt-cache-inspector` (`inspectPromptCacheTimeline`, `PromptTurnSnapshot`, `PromptCacheTimelineSummary`, `PromptCacheBreakReport`).
- Renders overall cache hit ratio (`averageCacheHitRatio`), exact `firstDivergenceIndex`, reused vs. wasted reprefill token distribution bar, estimated `wastedPrefillMs` and `extraKvBytes`, deterministic root-cause badge (`static_hit`, `tools_schema_mutation`, `system_prompt_mutation`, `dropped_reasoning_content`, `timestamp_or_nonce_drift`, `history_compaction`, `prefix_mismatch`), divergent token context snippet, and an accessible per-turn timeline list where selecting a row updates the detail view.
- When fewer than two prompt turns are supplied and no precomputed summary is provided, renders a calm empty state instead of fabricating cache statistics.

### 2. `TrajectoryTimeTravelPanel` (`#3408`)

- Backed by `@orvlet/shared/workbench/trajectory-time-travel` (`getBranchLineage`, `scrubTrajectoryToTurn`, `forkTrajectoryAtTurn`, `diffTrajectoryBranches`).
- Renders an accessible branch switcher (button pills, zero native `<select>`), turn scrubber controls (`Previous turn`, `Next turn`, and direct `Jump to turn` controls), active checkpoint summary with cumulative file patches, and an inline `Fork from turn` control with model override, temperature override, and `SegmentedControl` tool-policy override inputs that validates numeric temperature bounds before invoking `forkTrajectoryAtTurn`.
- When a sibling branch is selected for comparison, renders a side-by-side fork-diff summary showing LCA turn ID, divergence turn index, override deltas, tool-call sequence diff (`matched`, `changed`, `left_only`, `right_only`), file-patch diff (`onlyLeft`, `onlyRight`, `bothDifferent`, `bothIdentical`, line totals), and prompt/completion token, latency, and outcome deltas.

### 3. `ZeroEgressAndSavingsHeader` (`#3411` & `#3428`)

- Backed by `@orvlet/shared/workbench/zero-egress-and-savings` (`evaluateSessionZeroEgressBadge`, `aggregateCloudSavingsMeter`, `DEFAULT_CLOUD_REFERENCE_RATE_CARDS`) and `@orvlet/shared/cli-and-ops/harness-presets-and-telemetry` (`buildCodingAgentTelemetryReport`).
- Renders a fail-closed Zero-Egress Verification Badge with `role="status"` and exact outbound-event count mapping `verified_zero_egress` -> `"Verified Zero Egress"`, `local_only_unverified` -> `"Local Only (Unverified)"`, and `egress_observed` -> `"Egress Observed"`.
- Renders a Local Cloud-Savings Meter displaying session and cumulative USD saved against static reference API rate cards, with an optional `SegmentedControl` rate-card selector.
- Renders an explicit `#3428` silent-fallback warning pill (`role="alert"`) whenever `silentFallbackDetected === true`, listing all observed fallback model names without hiding silent reroutes, and omits the warning pill when no silent fallback occurred.

### 4. `ComposerReclaimAndTableCopyControls` (`#3402` & `#3404`)

- Backed by `@orvlet/shared/workbench/composer-reclaim-and-scoping` (`reclaimComposerOnEscape`, `applyComposerInput`, `serializeChatTable`).
- Renders an Esc-to-reclaim undo banner and keyboard `Escape` handler that reclaims pending draft text and image/file attachment pills cleanly before assistant tokens or tool calls begin, and preserves unsaved composer edits or assistant-started lockouts without silent data loss.
- Renders a plain-text composer mode toggle switch with `aria-pressed` that switches `applyComposerInput` between `"plain_text"` and `"markdown"` modes.
- Renders a structured chat table copy bar (`Copy TSV`, `Copy CSV`, `Copy Markdown`) invoking `serializeChatTable` with the exact format and delivering the serialized payload to `onCopyTable` (or clipboard fallback) with an accessible `role="status"` confirmation.

## Verification Boundary

- **Executed (pure CPU):** JSDOM + React 19 render and interaction tests in `packages/ui/test/council-r2-seat4-ui.test.tsx`, `pnpm exec tsc -b packages/ui`, `pnpm exec oxlint packages/ui/src/workbench-council packages/ui/test/council-r2-seat4-ui.test.tsx`, `node scripts/architecture/architecture-check.mjs check --changed`, and `pnpm run spec:lint`.
- **Not run in this pure-CPU pass:** Live Electron shell mounting, GPU/Metal inference, visual screenshot capture, and real OS clipboard integration.
