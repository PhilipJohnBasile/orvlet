# Session recap when returning to a task

When the user comes back to a task that kept working while they were not looking, the conversation
shows a short recap of what happened since they last looked. `/recap` shows it on demand. A
setting turns the automatic recap off. The recap is built locally from the task's conversation
snapshot: no model call, nothing sent anywhere.

## "Last looked" (one owner)

- The renderer module `packages/ui/src/session-recap/sessionLastSeen.ts` owns a per-task
  **last seen** time: the last moment the task's conversation was on screen in a focused, visible
  window. It is kept in memory and in the renderer's localStorage (`orvlet.taskLastSeen.v1`, keyed
  by the task's workspace key `workspaceIdentity?.trim() || workspacePath` and task id, at most 200
  entries, oldest dropped), so it survives closing the window or quitting the app. Unreadable
  storage means "unknown"; nothing else is stored.
- While the task is the focused pane and its window is focused and visible, the time is refreshed
  every 15 seconds and when that ends (the window loses focus or is hidden, another task is
  selected, the pane unmounts).
- A task never seen in this renderer has no last-seen time and gets no automatic recap.

## What the recap says

`buildSessionRecap(rows, since)` (`packages/ui/src/session-recap/sessionRecap.ts`, pure) reads the
rows created after `since` (row `createdAt`, the row's own time) and returns null when there are
none. Otherwise, in one short block:

- the time window: "While you were away (since 3:42 PM)";
- turns that ran (distinct turn ids of the new rows) and how many tool calls, with the three most
  used tool names and their counts ("7 tool calls: Bash 4, Edit 2, Read 1");
- files changed (distinct file paths of new `file_diff` tool results), tool calls that failed, and
  subagents started;
- the latest assistant message's first line (at most 200 characters), or the latest turn brief when
  the turn has one (`specs/turn-briefs.md`);
- what waits now, from the snapshot: "Waiting for your approval" or "Waiting for your answer" when
  a pending interaction exists, "Still working" while the task runs.

Private rows (`privateShell`) are counted like others but their text is never quoted.

## When it is shown

- **Automatically**: when the task's conversation becomes visible in a focused window (the window
  regains focus, the task is selected, the app reopens it) and rows were created after its last-seen
  time, a recap card appears above the composer. It is not shown for a draft or a temporary chat,
  and not when the only new rows are the user's own messages sent from this window. It stays until
  dismissed (×), until the user sends a message, or until the next recap replaces it.
- **On demand**: `/recap` (composer `/` menu, "Show what happened since you last looked") shows the
  card for the time window before the current visit; if nothing happened, the card says "Nothing new
  since you last looked at <time>." A same-named CLI or custom command wins.
- **Setting**: Settings → General → **Recap when I return to a task** (`sessionRecapAuto`, on by
  default; only `false` turns it off). Off stops the automatic card only; `/recap` still works. The
  card has a **Turn off automatic recaps** button that writes the same setting.

## Verification

- `packages/ui/test/sessionRecap.row1736.test.ts`: the pure recap (window, turns, tool counts and top
  names, files, failures, subagents, latest text and brief, waiting states, private rows not
  quoted, nothing new is null) and the last-seen store (keying by workspace key, localStorage round
  trip, 200-entry cap, unreadable storage).
- `packages/ui/test/useSessionRecap.row1736.test.tsx` (jsdom): a visit reads the stored last-seen
  time and shows the automatic card for rows after it; the card stays with its task; a message sent
  after it closes it; `/recap` shows it on demand; the setting off shows nothing by itself; an
  unfocused window records no visit; the time of leaving is stored; a draft has no recap.
- `packages/ui/test/sessionRecapCard.row1736.test.tsx` (jsdom): the card text, Dismiss, Turn off
  automatic recaps writing `sessionRecapAuto: false`, and the "nothing new" text.
