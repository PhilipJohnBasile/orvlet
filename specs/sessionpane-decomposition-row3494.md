# SessionPane decomposition (row 3494)

## Gate

Reduce `packages/ui/src/v4/SessionPane.tsx` from its historical 7,559 lines to
fewer than 2,000 lines, preserving local state, approvals, drafts, selection,
keyboard handling and remote identity. Stage the decomposition and compare the
full interaction suite after each extraction.

## State (2026-12-21, updated after concern-split decomposition)

- **`SessionPane.tsx` reduced from 4,780 lines (4,781 with trailing line) to
  1,882 lines (-2,898 lines, 60.6% reduction), clearing the `< 2,000`-line
  gate.**
- Earlier history: 173 pure-const extraction slices plus JSX render-helper
  slices 1–13 and slice 14 (`SessionPaneComposerNode.tsx`, option 1) brought
  `SessionPane.tsx` from its historical 7,559 lines to 4,780 lines.
- Concern-split decomposition (owner decision "Split by concern first",
  2026-12-21): extracted 22 bounded concern modules under
  `packages/ui/src/v4/session-pane/` while keeping `SessionPane.tsx` as the
  single owner of `lease`, `useConversationProjection(lease)` (`state`/
  `snapshot`), `snapshotRef`, `dispatchCommand`, `composerDraftStateRef`,
  `composerRestoreRequest`, `queueEditOperation`, `terminalHandoff`, and
  root prop/JSX assembly.
- Every extracted module passes `oxlint` (including the 400-line non-blank/
  non-comment limit) with zero warnings, zero errors, and zero lint disables.

## Extracted concern modules (`packages/ui/src/v4/session-pane/`)

| File | Lines | Owns |
| --- | ---: | --- |
| `types.ts` | 69 | Shared typed contracts for concern controllers (`SessionPaneDispatchCommand`, draft/send/prewarm types) |
| `dispatchLocalSendSlashCommand.ts` | 303 | Pre-send local slash intercepts (`/context`, `/doctor`, `/request`, `/withhold`, `/limits`, `/voice`, `/collab`, `/plan`, `/design`, goal budget validation, design-scope enforcement) |
| `dispatchMultiAgentSendCommand.ts` | 197 | Pre-send `/moa`, `/boost`, and `/review` command parsing, local-Git gating, and evidence/review delivery |
| `dispatchDraftSessionSend.ts` | 287 | Draft-mode first-turn send: prewarm promotion, temporary-draft bypass, and `createSession` fallback (single-admission, no silent retries) |
| `dispatchSessionInputSend.ts` | 346 | Post-readiness send orchestration: tool withholding, handoff drift checks, context pin expansion, idle resume cost dialog, one-turn agent override, and `sendText`/`sendDesignImplementation` |
| `dispatchExternalAgentSend.ts` | 184 | External-agent draft/session send path and desktop local slash pass-through |
| `useSessionPaneSendController.ts` | 316 | Send-pipeline hook composing local/draft/session/external sends, recent model recording, timeline focus-to-latest, and submission error mapping |
| `buildAppSlashCommands.ts` | 201 | Pure builder assembling `AppSlashCommand[]` with session/CLI/availability gating |
| `useSessionPaneLocalSlashSuite.ts` | 174 | Local composer slash suite (core, presets, templates, recap, color, name, council) |
| `useSessionPaneExternalAgents.ts` | 141 | External-agent catalog, task-options resolution, harness switching (`EXTERNAL_AGENT_SWITCH_EVENT`), one-turn agent return, and AI suggestion state |
| `useSessionPaneSlashAndAgentCommands.ts` | 314 | Slash command catalog, local slash handlers, slash-opened dialog flags, and external-agent coordination |
| `useSessionPaneDialogs.ts` | 234 | Export, task outputs, read-only share, publish, copy picker, file-changes/rewind handlers, edit-from-here, checkpoint tree, and branch diff |
| `useSessionPaneSideNavigationAndSelection.ts` | 226 | Side-tab openers, workflow run projections, selection handlers, selection side-chat opener registration, background tasks opener, and device screen offers |
| `useSessionPaneRowContextController.ts` | 416 | Task config handlers, row action handlers, dynamic-workflow slash refresh, workflow run/refusal/turn-brief handlers, and `ConversationRowRenderContext` memoization |
| `useSessionPaneQueueAndTurnActions.ts` | 406 | Fork/edit/retry/regenerate, workbench/fork event listeners, queue editor & queue mutations, config CAS, followup-mode sync, and model/thought/compression controls |
| `useSessionPaneExecutionControls.ts` | 232 | Stop & Escape-to-stop shortcut, goal pause/resume, interrupted/stopped recovery, task memory & external compaction, task routing/advisor/delegation, and live agent profile refresh |
| `useSessionPaneVoiceAndMeetingNotes.ts` | 224 | Meeting-notes recording/transcription/upload/waiter flow and hands-free voice conversation & avatar |
| `useSessionPaneSubscriptionAndReconnect.ts` | 287 | Lease acquire/release lifecycle, focus-ranked coalescing, online model transitions, incomplete leading-turn autoload, route restore, auto-reconnect, and pending command recovery |
| `useSessionPaneTranscriptAndLoop.ts` | 207 | Transcript view filtering, annotations, summarize-up-to, `⇧⌘D` shortcut listener, task loop chip, and collaboration mode switching |
| `useSessionPaneStatusAndErrors.ts` | 353 | Status panel model, section toggles, background-work start notifications, subagent tab sync, open-todos recording, composer error projection/dismissal, and bridge/toolbar extras |
| `useSessionPaneDraftController.ts` | 318 | Draft readiness, draft config control, temporary/profile/external-agent revisions, model selection view, submission factory, and draft-to-session promotion |
| `useSessionPaneContextPinsController.ts` | 75 | Workspace context pins, test-run snapshot resolution, and diagnostics/test-log pinning |

## Verification evidence (2026-12-21)

- **Line count:** `packages/ui/src/v4/SessionPane.tsx` reduced from **4,780 lines**
  to **1,882 lines** (`wc -l`, strictly `< 2,000`).
- **SessionPane interaction suite (11 files, baseline vs final):**
  - Baseline: 85 tests / 81 pass / 4 pre-existing source-grep failures
    (`aiCapabilityNameBranch.row3224.test.ts` task-options grep,
    `answerFollowUpTarget.test.tsx` AST check, `appUiRefresh.test.ts`
    `taskColorCommand.handleCommandText` grep, `outputLimitMarker.test.ts`
    `OUTPUT_LIMIT_CONTINUE_PROMPT` grep).
  - Final: **85 tests / 81 pass / 4 identical pre-existing failures** (0 regressions).
- **New unit tests (`packages/ui/test/sessionPaneConcernControllers.row3494.test.ts`):**
  **5 / 5 pass** (covering `buildAppSlashCommands`,
  `dispatchLocalSendSlashCommand` remote workspace-identity isolation &
  design-scope refusal, `dispatchMultiAgentSendCommand`, and
  `dispatchDraftSessionSend` prewarm promotion & temporary-draft bypass).
- **Broader v4 & safety suites:** `tests/ai-capability-guard.test.mjs`,
  `tests/draft-session-prewarm.test.ts`, `tests/vendor-removal.test.ts`, and
  11 v4 conversation/approval/split/stop/recovery suites — **80 / 80 pass**.
- **Static & architecture gates:**
  - `pnpm exec oxlint` on all 24 changed/new files: 0 warnings, 0 errors.
  - `pnpm lint`: 0 warnings, 0 errors (20,293 files).
  - `pnpm architecture:check --changed`: OK (0 violations, 0 new).
  - `pnpm typecheck`: exit 0 across all workspace projects.
- **Unrun checks:** real Electron window, live model provider, and offline
  desktop runtime tests were not executed in this worktree verification pass.

## Owner-approved concern-split architecture (2026-12-21)

Per owner decision ("Split by concern first", 2026-12-21), `SessionPane.tsx`
is decomposed by cohesive domain concern into bounded controller hooks and
pure helpers under `packages/ui/src/v4/session-pane/`, while preserving single
state ownership inside `SessionPane`:

- **Single state owner (`SessionPane.tsx`):** retains ownership of `lease`,
  `useConversationProjection(lease)` (`state`/`snapshot`), `snapshotRef`,
  `dispatchCommand`, `composerDraftStateRef`, `composerRestoreRequest`,
  `queueEditOperation`, `terminalHandoff`, and root prop/JSX assembly.
  Extracted concern hooks receive explicit typed dependencies, refs, and
  callbacks — never duplicating or competing over session projection or
  command admission state.
- **Remote workspace identity invariant:** every extracted concern propagates
  `workspaceKey = workspaceIdentity?.trim() || workspacePath`,
  `workspaceIdentity`, and `remoteSessionId` intact; remote state is never
  merged by filesystem path alone.
- **File size and lint discipline:** every extracted module stays within
  the repository's `oxlint` 400-line non-blank/non-comment limit with zero
  lint disables; hooks containing JSX use `.tsx`.
- **Concern modules (`packages/ui/src/v4/session-pane/`):**
  1. **Shared types** (`types.ts`) — typed dispatch, draft, prewarm, and
     slash-handler interfaces shared across concern controllers.
  2. **Send pipeline** (`dispatchLocalSendSlashCommand.ts`,
     `dispatchMultiAgentSendCommand.ts`, `dispatchDraftSessionSend.ts`,
     `dispatchSessionInputSend.ts`, `dispatchExternalAgentSend.ts`,
     `useSessionPaneSendController.ts`) — pre-send local & multi-agent slash
     intercepts, draft prewarm/create admission, post-readiness session send,
     external-agent send, submission error & recent-model recording.
  3. **Slash commands & agent switching** (`buildAppSlashCommands.ts`,
     `useSessionPaneLocalSlashSuite.ts`, `useSessionPaneExternalAgents.ts`,
     `useSessionPaneSlashAndAgentCommands.ts`) — slash command catalog,
     local command handlers, slash-opened dialog state, external agent
     switching & one-turn return.
  4. **Dialogs, checkpoints & file handlers** (`useSessionPaneDialogs.ts`) —
     export, outputs, share, publish, copy picker, file changes/rewind,
     edit-from-here, checkpoint tree, and branch diff.
  5. **Side navigation, selection & row context**
     (`useSessionPaneSideNavigationAndSelection.ts`,
     `useSessionPaneRowContextController.ts`) — side-tab openers, workflow
     projections, selection actions, background tasks & device offers, task
     config & row action handlers, refusal/turn-brief handlers, and
     `rowContext` assembly.
  6. **Queue, turn actions & execution controls**
     (`useSessionPaneQueueAndTurnActions.ts`,
     `useSessionPaneExecutionControls.ts`) — fork/edit/retry/regenerate,
     queue editing/reordering/send-now, config CAS & model/thought selection,
     stop/Escape shortcut, goal pause/resume, interrupted/stopped recovery,
     task memory/compaction, and agent profile refresh.
  7. **Voice, meeting notes, subscription, transcript & status**
     (`useSessionPaneVoiceAndMeetingNotes.ts`,
     `useSessionPaneSubscriptionAndReconnect.ts`,
     `useSessionPaneTranscriptAndLoop.ts`,
     `useSessionPaneStatusAndErrors.ts`) — meeting-notes recording flow,
     hands-free voice conversation, lease/reconnect/pending-recovery
     lifecycle, transcript views/annotations, task loop, status panel model,
     and composer error projection.
  8. **Draft lifecycle & context pins** (`useSessionPaneDraftController.ts`,
     `useSessionPaneContextPinsController.ts`) — draft readiness, draft
     config & prewarm invalidation, draft promotion/creation, and workspace
     context pins & test-log pinning.

## Verification discipline for the chosen approach

- One cohesive concern extraction at a time, with the full `SessionPane`
  interaction suite compared before and after (exact baseline verified in
  this checkout: 85 tests / 81 pass / 4 pre-existing source-grep failures).
- Gates per extraction and final check: `pnpm exec oxlint` on changed/new
  files, `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check --changed`,
  and the full `SessionPane` interaction suite plus focused unit tests for
  extracted modules.
- Preserve: local state, approvals, drafts, selection, keyboard handling,
  focus return, and remote identity (`workspaceIdentity?.trim() ||
  workspacePath`; never merge remote state by filesystem path alone).
