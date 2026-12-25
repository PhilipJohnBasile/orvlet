# Second look: an opt-in reviewer for finished turns (ledger row 1644)

With **Second look** turned on for a workspace (off by default), a read-only reviewer on the user's
chosen local or own-key model looks at each finished turn and shows at most one dismissible note
above the composer when it finds a likely oversight.

## What it sees (`packages/services/src/second-look/secondLook.ts`)

`deriveSecondLookTurn` collects, for one finished turn: the user's request, the final reply, the
files changed by edit tools (Write, Edit, MultiEdit, NotebookEdit, ApplyPatch), the shell commands
run and whether each failed, and whether a test command ran (test runners such as `pnpm test`,
`vitest`, `pytest`, `go test`, `cargo test`, `swift test`, `node --test`). Text is
secret-redacted and bounded. `skippedTestsHint` lists source files changed while no test ran.

## The reviewer has no tools

- `createReadOnlyReviewerCompletion` sends a plain OpenAI-compatible chat request with system and
  user messages only: no `tools`, no `tool_choice`, no functions. A reply that nevertheless contains
  `tool_calls` is discarded (`refusedToolCall: true`) and shows nothing. The reviewer cannot write
  files, run commands or reach the network; it only answers.
- The reply is JSON `{ note: null }` or `{ note, kind }` with kind `skipped-tests`,
  `unanswered-question`, `failed-command` or `other`. A note that contradicts the recorded facts is
  dropped: `skipped-tests` needs source changes without a test run, `failed-command` needs a failed
  command. (Added after the real-model run showed a small model writing a "skipped tests" note for a
  turn whose tests passed.)
- The reply's token usage is returned with the outcome so the note can show its cost.

## Controller

`createSecondLookController` runs one review per finished turn while the workspace has the setting
on (checked before the request and again before a note is shown), replaces an in-flight review of
the same task, never shows a note the user dismissed for that turn, and `stopWorkspace` aborts
in-flight reviews when the setting is turned off.

## Host, setting and note

- **Setting.** Per local project, off by default, stored by the Local Host in
  `<orvlet data root>/second-look.json` keyed by `workspaceIdentity?.trim() || workspacePath`.
  `ISecondLookService` (channel `secondLook`, `packages/services/src/second-look/secondLookService.ts`):
  `getSetting`, `setSetting`, `getState`, `dismissNote`, `onDidChangeState`. Remote projects are
  not reviewed.
- **After-turn hook.** The service subscribes to the task index's terminal events
  (`onSessionTerminalEvent`); a successfully completed turn of a project with the setting on is read
  with `runtimePolicy: "existing-only"` (child sessions are skipped), `deriveSecondLookTurn` collects
  the last user request and the parts after it, and the controller reviews it.
- **Reviewer path.** The completion is the workspace agent's `generateWorkspaceText` with
  `messages` (system and user) and no `tools`, on the model the user chose (the preferred selection).
  A result that nevertheless carries `toolCalls` is refused like a raw `tool_calls` reply. Token usage
  comes from the result.
- **Note.** At most one note per task, shown above the composer (the task assist dock) with its kind,
  the token cost and **Dismiss**. Dismissing remembers the turn; a new turn replaces the note.
  Turning the setting off (Settings → Agent behavior → Second look, for the active project) aborts an
  in-flight review and clears the project's notes.

## Second opinion (row 2783)

A second per-project setting, **Second opinion for this project** (Settings → Agent behavior → Second look; off by
default, stored with the other Second look settings, local projects only), independent of the oversight note.
- When a task's turn finishes, `checkTurnAgainstGoal` (`secondOpinion.ts`) sends the user's request, the final reply, the
  changed files and the commands (secret-redacted, bounded) to the user's chosen model through the same tool-less
  completion. The reply is `{ agrees, disagreements[≤3, ≤30 words each] }`; a reply that tries to call a tool is dropped.
  No disagreement means no opinion is shown.
- **The checker model is the user's choice.** Settings → Agent behavior → Second look has a **Checker model** picker while Second opinion is on; the choice is stored per project in `second-look.json` (`checkerModel`) and survives a restart. Without a choice the project's preferred model is used. The picker lists the models the project can use, so the user can pick one from another vendor than the working model. The view records the working model's family (from the assistant
  message) and the checker's (`modelFamily`: claude, gpt, gemini, qwen, llama, mistral, deepseek, glm, kimi, minimax, phi,
  nemotron, flint) and says "<checker> checking <working>" or, when the families are equal or unknown, "same or unknown
  model family: not an independent check".
- Each opinion can be rated **Useful** or **False alarm** once. The per-project pass rate is useful / rated, kept in
  `second-look.json` (`checkerStats`) and shown on every opinion. After 5 ratings under 40% useful the checker is
  **demoted**: its opinions are collapsed behind "Show (weak checker)" and labelled so. Ratings stay on this Mac.
- Service additions: `getOpinionSetting` (returns `checkerModel` when chosen), `setOpinionSetting` (off clears the project's opinions; `checkerModel: null` returns to the preferred model), `rateOpinion`;
  `SecondLookState.opinions`. At most one opinion per task; a new turn replaces it.

## Verification

- `packages/services/test/secondLookService.row1644.test.ts`: off by default, a finished turn of an
  enabled project produces one note through `generateWorkspaceText` without tools, a returned tool
  call is refused, dismiss, turning off aborts and clears, a disabled project is never read.

- `packages/services/test/memoryInsightsSecondLook.v508.test.ts`: hint for an edit without tests,
  none after a test run, a request body without tools, a returned tool call refused, at most one
  note, dismissal, off stops reviews and drops a late result.
- `packages/services/test/memoryInsightsSecondLook-real.v508.test.ts` (opt-in, real local model):
  an edit-without-tests turn produces a note naming tests, a clean turn produces none, no tool call
  was attempted, and every request went to the loopback engine.

- Row 2783: `packages/services/test/secondOpinion.row2783.test.ts` (families, parsing, demotion thresholds, tool-less
  request) and `secondOpinionService.row2783.test.ts` (off by default, opinion with both families, ratings, demotion,
  restart, clearing).
