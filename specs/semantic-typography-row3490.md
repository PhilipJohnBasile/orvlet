# Semantic typography and accessible controls (row 3490)

## Audit state (2026-12-20)

- Banned Tailwind text-size utilities (`text-xs`, `text-sm`, `text-base`, `text-lg`,
  `text-xl`, `text-2xl` and larger) occur **zero** times under `packages/ui/src` and
  `apps/`. Product chrome already uses the semantic `text-ui-*` scale. The three
  typography findings without exact locations in the original audit are therefore
  closed by this audit; no further typography locations remain to locate.
- Raw `<select>` controls occur **zero** times under `packages/ui/src/settings`
  (all migrated to the Radix-based `Select` in `@/components/ui/select.js`).
- **81** raw `<select>` controls remained in ~20 files outside Settings
  (`career/`, `design-canvas/`, `visualization/`, `runner-tasks/`,
  `encounter-review/`, `learning/`, `finance/`, `role-budget/`, `lessons/`).
  These are product-chrome dialogs and forms, not document content, so they are
  in scope for replacement. All 81 are now converted (see "Completion" below);
  the only remaining `<select` text under `packages/ui/src` is a generated
  standalone HTML page in `design-canvas/designOutputs.ts` (document content,
  not React product chrome) and the literal `"<selection>"` marker in
  `file-editor/inlinePromptEdit.ts`.

## Replacement rule

Each raw `<select>` is replaced by `Select` / `SelectTrigger` / `SelectValue` /
`SelectContent` / `SelectItem` from `@/components/ui/select.js`, preserving:

- the `data-testid` on the trigger (moved from the `<select>` element),
- the `id` on the trigger so the existing `Label htmlFor` association still works,
- the option values and labels, including empty-string values via
  `toSelectValue` / `fromSelectValue` (Radix `Select` cannot use `""` as a value),
- the `onChange` semantics via `onValueChange`.

## Completion (2026-12-20)

All 81 raw `<select>` controls in 19 files are converted, each slice verified
with `pnpm typecheck`, `oxlint` on the changed files, `pnpm architecture:check
--changed`, and a render test asserting no user-facing raw `<select>` remains
(Radix's hidden `aria-hidden` fallback select is filtered out):

- `runner-tasks/RunnerTaskNewForm.tsx` (2), `learning/learningPlanParts.tsx` (3),
  `design-canvas/GamePlaytestBar.tsx` (1), `design-canvas/AudioStudioCaptions.tsx`
  (2), `finance/FinanceDashboardDialog.tsx` (3),
  `encounter-review/EncounterReviewDialog.tsx` (3),
  `design-canvas/MovieProjectBar.tsx` (3), `design-canvas/AudioStudioDubs.tsx` (4),
  `lessons/LessonsDialog.tsx` (5), `design-canvas/AudioStudioEdits.tsx` (6),
  `role-budget/RoleBudgetDialog.tsx` (7), `design-canvas/GameEngineBar.tsx` (8),
  `design-canvas/AudioStudioSongs.tsx` (9), `career/CareerWorkspaceDialog.tsx` (19),
  and the five `visualization/InteractiveAnswer*` files (1 each: Diagram, Forms,
  Scene, Split, Tool).

The `InteractiveAnswer*` conversion also updated the existing Diagram, Scene,
Split and Forms interaction tests, which previously drove the native selects
directly; they now open the Radix trigger and pick the item, and all 49 tests
in those five suites pass. The `id` and `onKeyDown` (`keepEscapeInControl`)
moved onto the `SelectTrigger`, preserving `Label htmlFor` association and
Escape handling.

Focus, keyboard selection and dismissal of the Radix popover are exercised by
the live-Electron acceptance gate, which remains open for this row.
