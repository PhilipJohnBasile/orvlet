# Broken machine-translated English (row 3489)

## Gate

Correct all broken machine-translated English legacy failures, including
`browserControlMainBridge`, `orvletAgentProcessManager` and
`windowHostControllerService`. Preserve accurate delivery and recovery
instructions. Audit all remaining user-facing error paths and historical
strings. Do not resend a task just because the reply was lost.

## Audit (2026-12-20)

- `packages/ui/src` and `apps/orvlet-cli/packages`: zero CJK/Japanese/Korean
  strings; pre-rename upstream mentions are legitimate legacy references.
- The three named files: every user-facing error string (`throw new Error`,
  `message:` fields) is clean English with accurate delivery and recovery
  instructions (e.g. "Run `pnpm build:desktop-agent:bytecode`", "Set
  `ORVLET_AGENT_SERVER_COMMAND` before integration"). No user-facing string
  needs correction.
- The broken machine translation is confined to comments in the three files:
  word-salad English with literal `——` separators and mistranslated terms
  ("The old results are transferred to the new Promise", "All are alive CLI
  In the process memory", "Continuous rebound is the first snapshot Before
  Failure"). Comments are historical strings; they are corrected in place,
  preserving the technical meaning from the surrounding code. The named files
  plus `orvletAgentSpawnCwd.ts` were fixed in commit `4adcdee650`.
- Broader sweep (2026-12-20): the `——` artifact is not confined to the named
  files. Excluding `/dist/` and test files, 1352 source lines in 411 files
  under `packages/ui/src`, `packages/desktop/src`, `packages/services/src`
  and `apps/orvlet-cli/packages` contain `——`. This is a whole-codebase
  cleanup, so it proceeds in bounded, user-facing-first slices, each
  comment-only and verified the same way as the named files. First slice:
  the Settings cluster — 15 comment blocks in 11 files under
  `packages/ui/src/settings/` (saved-workflows, `McpSettingsSection`,
  `HooksSection`, `AutomationEditView`, `AutomationsSection`).
- 1-hit tail complete (2026-12-21): the final 88 single-hit files under
  `apps/orvlet-cli/packages` were rewritten comment-only, one file per
  commit, in batches of five (last commit `be3d7f813e`). That pass only
  covered single-hit files under `apps/orvlet-cli/packages`; re-deriving
  the population across all hand-written source (excluding `/dist/`,
  test files, generated `.cjs` bundles, and pure `// ———` divider lines)
  still found 35 prose hits in 21 files, including multi-hit files and
  `packages/ui`, `packages/shared` and `packages/desktop/scripts`.
- Remaining prose sweep (2026-12-21): all 35 hits rewritten comment-only
  in one slice — section-divider labels in plain English (dash runs
  preserved) and the prose blocks in `WorkflowArtifactSidePane`,
  `prepare-agent-node-bundle.mjs`, `build.mjs`, `causality-graph-types.ts`
  and the test-id/profile comments. The only `——` occurrences left in
  hand-written source are section dividers with English labels and pure
  `// ———` / `* ———` divider lines, which are intentionally left in place.
  The diff is comment-only (verified: 0 non-comment changed lines).
- Independent re-audit (2026-12-21): the three named files'
  user-facing error strings (`throw new Error`, `message:` fields) were
  re-checked and are clean English with accurate delivery and recovery
  instructions; a scan of error-path lines (`throw new Error`, `message:`,
  `error:`, `title:`, `description:`) across `packages/ui/src`,
  `packages/desktop/src`, `packages/services/src`, `apps/orvlet-cli/packages`,
  `packages/server/src` and `packages/shared/src` found 0 lines with
  non-English scripts. `node scripts/check-english-source.mjs` reports
  0 findings. Row 3489 is not promoted: promotion still requires live
  acceptance evidence, not code existence alone.

- Live Wave 1 audit cleanup (2026-12-21): rewrote residual non-`——`
  machine-translated logger messages and comments in
  `packages/ui/src/settings/ShortcutSettingsSection.tsx` (`"Save the fast key link failure"`
  and surrounding comments), `packages/ui/src/v4/composer/useComposerAttachments.ts`
  (`"Identify the cutting panel more payload"` and surrounding comments),
  `packages/desktop/src/main/taskRealtimeBus.ts`,
  `packages/ui/src/ChatErrorBanner.tsx`, and
  `packages/ui/src/v4/ConversationComposer.tsx` (including draft/send logger
  messages) into natural English without altering control flow, identifiers,
  or user-visible error matching strings.

## Fix rule

- Rewrite each broken comment and internal logger message in plain English,
  keeping the same facts: ownership, ordering, lifecycle, and recovery behaviour.
- Do not change any user-facing error matching literal, identifier, or control flow.
- Do not touch comments that are already clear English, including the
  `host↔main` / `host→main` arrows and the `…[truncated]` marker.
