# Session record and replay

## Goal

Play back an existing task step by step: the user's messages, the assistant's text, every tool
call with its input and output, file changes as diffs and the work of its subagents, with play,
pause, speed and step controls. A replay can be saved to a local file and opened again later,
also on another Mac.

Replay is **read-only**. It never runs a tool, never calls a model, never sends a command to the
task and never changes files, the task or its settings. Deterministic re-execution (running the
task again against a scripted model) is out of scope.

Design idea (a recorded session played back as a timeline) follows Codex "Record and replay"
(Apache-2.0); no code was copied from it.

## Ownership and data flow

```text
task menu "Replay…" ─┐
                     ├─ window request (replayRequests.ts) → EvidenceHost → SessionReplayDialog
palette "Open replay file…" ─ file picker (renderer) → parseSessionReplayFile ─┘

SessionReplayDialog ── IReplayService.getReplay (Host that owns the workspace)
   Host: IOrvletTaskService.getTaskSnapshot(task)            (persisted messages and tool calls)
         IOrvletAgentService.listSessionSubagents(task)      (child session ids, types, tool call ids)
         IOrvletTaskService.getTaskSnapshot(child) per subagent (bounded)
         buildSessionReplay (pure, @orvlet/shared/session-replay) → SessionReplay
UI player (pure reducer, sessionReplayPlayer.ts) steps through SessionReplay.steps
Export replay… → redactSessionReplay → IPlatformService.saveFile (native save dialog)
```

- **Builder**: `@orvlet/shared/session-replay` is pure (no I/O): `session-replay.ts` turns
  persisted messages into steps and links subagent timelines, `session-replay-diff.ts` reads edit
  diffs, `session-replay-model.ts` holds the shape and limits, and `session-replay-file.ts`
  validates replay files (`sessionReplayFileSchema`, zod) when they are opened.
- **Host**: `packages/services/src/replay/replayService.ts`, `IReplayService` on the `replays`
  channel of every Host (local and remote), so a remote task is read by its own Host. It keeps no
  state. It only reads: the task snapshot is the same read that restores a task and the walkthrough
  uses (`specs/task-walkthrough.md`); nothing is sent to the task.
- **UI**: `packages/ui/src/replay/`. The dialog keeps the loaded replay and the player state in
  memory only. The workspace key is `workspaceIdentity?.trim() || workspacePath`; the dialog
  reaches the Host through the task's own workspace services.

## Steps

`SessionReplay` (`format: "orvlet-replay"`, `version: 1`) has `title`, `taskId`, `recordedAt`
(the newest message time), `generatedAt`, `truncated` flags and `steps` in recorded order. Each
step has an `index`, a `timestamp` (ms, may repeat), an optional `depth` (0 main task, 1 subagent)
and one `kind`:

- `user`: a real user message (text, attachment names only).
- `assistant`: assistant text (`thought` is left out: reasoning is not replayed).
- `tool`: tool name, a one-line subject (command, file, URL, pattern or query), status
  (`completed`, `failed`, `denied`, `stopped`, `running`), input as indented JSON and the output
  text. A failed call shows its error.
- `diff`: file changes of an edit tool, one entry per file with its unified hunks
  (`file_diff`/`file_diffs` displays when recorded; otherwise from the input: `old_string` →
  `new_string`, or a Write's `content` as added lines). A diff step follows its tool step.
- `subagent-start` / `subagent-end`: the boundaries of a subagent's own timeline, with its type,
  title and final status. The child's steps between them have `depth: 1`.

Ordering: main-task steps keep their recorded order. A subagent's block is placed right after the
tool call that started it (matched by tool call id when the persisted call carries one); otherwise
before the first main step recorded after the subagent started; otherwise at the end.

## Limits

- Tool input: at most 16,000 characters; output: at most 32,000 characters, keeping the first
  and last halves with a line `… N characters not shown …`. The step says how much was left out
  (`inputOmittedChars`, `outputOmittedChars`). An output the Host had already shortened
  (a snapshot ref) is shown as recorded and marked shortened.
- Diffs: at most 20 files per step and 400 lines per file (the rest is counted, not shown).
- At most 20 subagents (their first 500 steps each) and 5,000 steps in total; the replay says
  when something was left out. Only one level of subagents is read.
- A replay file is at most 20 MB. Larger files, invalid JSON, another `format` or an unknown
  `version` are refused with a plain message.

## Player

- Controls: Play/Pause (Space), Previous step (←), Next step (→), Restart, a position slider and
  speed 0.5×, 1×, 2×, 4×. "Instant" steps show everything up to the end.
- Playback advances one step per interval: 1,200 ms at 1× divided by the speed, longer for long
  text (up to 3,000 ms at 1×). It stops at the last step. Timing is the player's own; recorded
  timestamps are shown but not waited for, so a replay of a one-hour task does not take an hour.
- The view shows every step up to the current one, the current step highlighted and scrolled
  into view, and the step count `N of M`. Tool outputs and diffs are collapsed except for the
  current step.
- Everything is rendered as plain text (no Markdown, so no link or image is ever loaded; diffs
  use the diff colors). Nothing in a replay can trigger an action: there are no approve, retry,
  open-file or run buttons.

## Entry points

- Task menu (header "…" and the sidebar row's context menu): **Replay…** and **Export replay…**
  (Export opens the player and saves once it is loaded). Both stay available in read-only
  workspaces because they only read.
- Command palette: **Replay task…** (open task) and **Open replay file…**.
- The dialog is owned by the shell's `EvidenceHost` (`{ kind: "replay" | "replay-file" }` window
  requests), like the walkthrough.

## Export and open

- **Export replay…** (task menu and the dialog) saves `<title words>-replay-<date>.orvlet-replay.json`
  through `IPlatformService.saveFile`. Before saving, every string passes the conversation export's
  redaction (`redactExportText`: authorization headers, bearer tokens, `key=value` secrets, private
  keys, credentials in URLs, home-folder paths, common token shapes) and the file carries
  `redacted: true`. Web builds without `saveFile` explain that export is not available.
- **Open replay file…** (command palette) opens the renderer's file picker (`.json`), reads the
  file in the renderer and validates it with `sessionReplayFileSchema`. An opened file is shown in
  the same player, labelled "From file"; it is never imported as a task and nothing is written.
- Nothing is uploaded; no IPC channel is added.

## Failure semantics

- The Host refuses an invalid request (missing folder, invalid task id) with a plain message; a
  task with no recorded messages gives an empty replay ("Nothing recorded yet").
- A subagent whose history cannot be read is replayed as its start and end only, with "Its steps
  could not be read".
- A task that is being driven from the terminal (`specs/terminal-handoff.md`) cannot be read by
  the desktop runtime until control is handed back; the dialog shows that message. A replay file
  can always be opened.

## Verification

- `tests/session-replay.test.ts` (run with `pnpm exec tsx --test`): step order,
  tool input/output, diffs from displays and from inputs, subagent placement (by tool call id, by
  time, at the end), large outputs shortened with counts, total and subagent caps, file
  validation (format, version, size, bad JSON) and round trip.
- `packages/services/test/replayService.test.ts`: the service reads only snapshots and the
  subagent list (a fake task/agent port that fails on any other call, including sending prompts or
  commands), request validation, unreadable subagents.
- `packages/ui/test/sessionReplayPlayer.test.ts`: player reducer (play, pause, step, restart,
  speed, end of replay), interval computation, export redaction and file names.
