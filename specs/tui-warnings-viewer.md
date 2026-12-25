# Warnings viewer (dismiss and keep)

The runtime publishes non-fatal `model_anomaly_warning` session events (a turn made unusually many
tool calls, the model repeated the same tool call, a provider finish mismatch, a malformed tool
call). Before this feature the TUI ignored them. The TUI now collects them and lets the user review
them in one place, so they neither interrupt the transcript nor vanish unseen.

## Product rule

- Every `model_anomaly_warning` event of the main session is added to the **warnings list** unless its
  id was dismissed earlier. The screen shows a one-line indicator above the composer, "N warnings. Type /warnings to review."
  (singular for one), for as long as the list is not empty. Nothing is written to the transcript, and the runtime's own behaviour (the optional reminder to the model) is unchanged.
- `/warnings` opens the **warnings viewer**, a panel above the composer. It takes every key while
  open. When no warnings are collected it shows "No warnings to review." in the same place instead of opening.
- Keys (all keyboard; no mouse is required):
  - Up / Down (also Home / End): choose a warning.
  - Enter or Space: expand or collapse the chosen warning. `+` marks a collapsed one, `-` an
    expanded one.
  - `k`: **keep** the chosen warning for later (press again to un-keep). A kept warning is marked
    `[kept]`.
  - `d`: dismiss the chosen warning now, unless it is kept (a kept warning must be un-kept first).
  - Esc or `q`: close the viewer. **Closing dismisses the warnings that were reviewed**: every
    warning that was in the list when the viewer opened and is not kept. Kept warnings stay, and so
    do warnings that arrived while the viewer was open (they were not reviewed).
- A reopened viewer lists the kept warnings (and any new ones), oldest first.
- The list holds at most 100 warnings; when full, the oldest warning that is not kept is dropped
  (if all are kept, the oldest kept one is dropped). The same event id is never added twice (the
  per-turn and the permanent event sinks can both deliver it).

## State ownership

The TUI owns the list, the selection and the expanded set for the running screen. The runtime/session
stays the owner of the events and of any model-visible reminder; dismissing or keeping changes only
what this screen shows. **Kept warnings and dismissed warning ids are persisted** in the existing
local store, `~/.orvlet/cli/tui.json` (`warnings: { kept, dismissed }`), through the CLI that owns the
file; the TUI only passes the record to its save callback. At most 100 kept warnings (display text
only: id, severity, summary, detail — never a model request or response body) and 500 dismissed ids
are stored. On start the kept warnings return, oldest first, marked `[kept]`; an event whose id is in
`dismissed` is ignored, so replaying the same session does not resurrect a dismissed warning. A new
session (`/new`, `/resume`, `/fork`) resets the list and the stored record. A failed write leaves the
screen working and is not retried silently.

## Code

- `apps/orvlet-cli/packages/tui/src/app-warnings.ts`: pure store, viewer-key reducer and the
  stored/restored record (`warningsStateToStore`, `warningsFromStore`).
- `app-warnings-controller.ts`: the hook that holds the state and calls the save callback;
  `app-warnings-panel.tsx`: the view.
- `packages/cli/src/tui-preferences/file.ts`: validates the `warnings` record in `tui.json`;
  `tui-command.ts` passes `saveWarnings`.
- Keys are routed by `app-v508-keys.ts` with the other overlays; `/warnings` is intercepted by the
  submit wrapper in `app-v508-wiring.ts` and is never sent to the model.

## Acceptance scenario

1. A turn emits two `model_anomaly_warning` events. The indicator reads "2 warnings. Type
   /warnings to review." and the transcript is unchanged.
2. The user types `/warnings` and Enter. The viewer lists both; the first is selected and shows `+`.
3. Enter expands the first (`-`, detail shown). Down, then `k` keeps the second ("[kept]").
4. Esc closes the viewer. The first warning is dismissed; the second is kept.
5. `/warnings` shows only the kept warning. Esc keeps it. With no warnings, `/warnings` reports
   "No warnings to review."
6. Restart the TUI with the same `tui.json`: the kept warning is listed again and `[kept]`; a
   dismissed event id delivered again is not added.

Tests: `apps/orvlet-cli/packages/tui/test/tui-warnings.test.tsx` (store, key reducer, event mapping,
the viewer in the test renderer, and a real temporary `tui.json` restore/write round trip), and
`tests/tui-warnings-viewer-pty.row1866.test.ts` (row 1866): a real TUI in a pty against a scripted
loopback model whose Bash command repeats raise two live `model_anomaly_warning` events; the test
runs the acceptance scenario above and restarts the process with the same `tui.json`.
Executed 2026-11-02: `ORVLET_TEST_TUI_PTY=1 pnpm exec tsx --test tests/tui-warnings-viewer-pty.row1866.test.ts`
→ 1 pass.
