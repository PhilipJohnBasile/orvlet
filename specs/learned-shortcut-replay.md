# Learned shortcut replay (row 1981)

A **learned shortcut** is the resolved action path of a successful desktop or voice request, saved
under the exact request text. When the same request comes back, Orvlet replays the saved steps
deterministically — **no model is involved** — through the same approval surface, asking the user for
every step again. A shortcut never carries an approval and never bypasses a permission.

A shortcut is data, like a routine (`specs/routines.md`): it records tool names and inputs, never
tool results, screenshots or page contents. Routines are named and replayed through the model's
`RunRoutine` tool; a learned shortcut is keyed by the request text itself and replayed without a
model.

## Recording

A shortcut is recorded from a task whose request was solved successfully (voice or desktop), with the
steps the runtime resolved for it — the same replayable browser and computer-use steps a routine
collects (`specs/routines.md`, "What is recorded"). Each step stores its tool, its complete input and
the approval scope the user granted when it first ran (`once`, or `project`); the scope is offered
again at replay, never applied silently.

- **Exact re-trigger only.** The key is the request text with the ends trimmed and nothing else
  changed. A different word, case or punctuation is a different request and goes to the model as
  usual. An empty request is never a shortcut.
- **One shortcut per request text.** Recording the same request text again replaces the shortcut.
- **Bounds.** At most 100 steps and 4,000 characters of request text per shortcut; a longer request
  is not kept.
- **Storage.** One JSON file per workspace, `.orvlet/learned-shortcuts.json`, written atomically
  through the guarded write path. The workspace key is the local workspace path; shortcuts are never
  shared across workspaces because paths matched.

**Where recording happens.** The Local Host's agent service sees the task's session events. A
`turn.started` event opens a draft with the turn's exact input text; every `tool.updated` event whose
step is a replayable browser or computer-use tool appends its complete input with the conservative
`once` scope. A successful `turn.completed` records the draft through the Host service; a stopped or
failed turn records nothing. Only the user's request text and tool inputs are kept.

## Replay

The runtime asks its Host **before the model request** (`interaction/learnedShortcut` with the exact
turn input). No match returns `{ shortcut: null }` and the ordinary model request proceeds. A match
replays the saved steps in order through the runtime's ordinary tool executor:

- **No model.** The Host service has no model port. A replay reaches only the approval surface and
  the step executor it is given. The runtime never calls the model for a matched turn and returns a
  short summary of the steps that ran.
- **Approvals are preserved.** Every step goes through the ordinary executor, so the same approval
  prompt the original step used is shown again; the recorded scope (`once` or `project`) is what the
  surface offers. A denial or a failure stops the replay at that step; later steps never run. A
  replay never widens a scope, never answers its own prompts and never grants anything.
- **Deterministic.** The steps run exactly as recorded, in order; a shortcut is not a plan the model
  revisits.
- **What will run.** Settings → Advanced → Learned shortcuts lists each saved request, every step
  with its tool and subject and the scope a replay will offer again. During a replay the ordinary
  approval prompts show each step as it is asked.

## Interface

- `packages/shared/src/learned-shortcuts.ts` — the model, the exact-match rule, the admission schemas
  and validation (pure).
- `packages/services/src/shortcuts/learnedShortcutService.ts` — the Host service: record, list,
  forget, `findExact` (the runtime admission) and `replayIfExact` through a
  `LearnedShortcutReplayPort` (approval surface plus executor; deliberately no model method).
- `packages/services/src/shortcuts/learnedShortcutPanelService.ts` — the settings view's RPC face.
- `apps/orvlet-cli/packages/core/src/runtime/methods/learned-shortcut-replay.ts` — the runtime's
  pre-model admission and step replay through `runtime.executor`.
- `apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/learned-shortcut-port.ts` — the agent-side
  protocol port to the owning Host.
- `packages/services/src/orvlet-agent/orvletAgentService.ts` — records successful turns, answers the
  admission ask, and (with `orvletTaskServiceAdapter`) records who answered browser/computer-use
  asks.
- `packages/ui/src/shortcuts/ShortcutReplayPanel.tsx` and
  `packages/ui/src/settings/LearnedShortcutsSection.tsx` — the panel, mounted in Settings → Advanced
  → Learned shortcuts in review mode.

## Verification

`packages/services/test/learnedShortcuts.row1981.test.ts` (service, scripted fake ports) and
`packages/ui/test/shortcutReplayPanel.row1981.test.tsx` (DOM) prove recording, exact matching, the
absence of a model in the replay path, per-step approvals, stop-on-deny, stop-on-failure and the
file round trip.

Real-app proof: `tests/fixtures/learned-shortcut-real-app.row1981.mjs` (source-built app, scripted
loopback model, real browser cell on a loopback site). The first request is solved by the model and
recorded; the identical request replays the step with the ordinary approval prompt and no model call;
a request one word different goes to the model. Receipt:
`docs/parity-workstreams/receipts/row1981-20261109-d-app/`.
