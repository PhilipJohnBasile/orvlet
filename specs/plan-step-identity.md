# Plan steps keep identity across re-plans

Ledger row 2159 (ThinkRail gap audit, clean-room from the behaviour in `packages/pi-todos/SPEC.md`).
Extends `specs/plan-approval.md` (the plan is the task's todo list) and the TodoWrite tool.

## Behaviour

- `TodoWrite` still takes the full list each call. The runtime now matches each submitted step to the stored
  one **by step text** (trimmed, whitespace collapsed, case ignored; a repeated text matches in order), so
  re-submitting a plan keeps the step's **id**, **finished status**, **summary** and **verification**:
  a step sent as `pending` that is stored as `in_progress` or `completed` keeps the stored status (to reopen a
  step the agent sends it as `in_progress`).
- A step has an optional `id` (assigned by the runtime from its text the first time and kept), `summary`
  (what was done), `verification` (how it was checked) and `note` (set by the runtime). The agent can send the
  fields back; the stored value wins for `id`.
- **Starting a step pauses the one in progress.** When a write starts exactly one step that was not in
  progress and another step stays in progress, the other step is set to `pending` with the note
  `Paused when "<step>" was started.` and listed in the result's `paused`. Several steps may still be in
  progress when a write starts none of them newly (parallel work is unchanged).
- **In-band nudge.** When open steps (not completed) exist but none is in progress, the TodoWrite result carries
  `reminder`, which tells the agent to mark the next step in progress or finish the open ones.
- The extra step facts are stored with the step's text in the same sealed content value
  (`<text>\x1Eorvlet-step\x1E<JSON>`), so encrypted storage seals them with the text, no column or trigger changes;
  reads split them again. Older stored todos read as before.
- Tool permissions are unchanged (TodoWrite only updates session-local state).

## Verification

Executed: see `docs/parity-workstreams/receipts/thinkrail-20261026/row2159/README.md`.
Not run: a real model re-planning.
