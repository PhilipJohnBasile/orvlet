# Live file-change notices during a turn

When the user (or another program) changes a file on disk while the agent is working with it, the
agent hears about it in the same turn and re-reads the file before it acts on stale content. Two
mechanisms work together:

1. **Live notice (this spec).** While a turn runs, the runtime watches the files the agent has read
   or written in this session and tells the model as soon as one changes.
2. **Write-time guard (existing).** Edit, Write, ApplyPatch and NotebookEdit refuse with
   `STALE_FILE` when a file changed since the agent read it
   (`apps/orvlet-cli/packages/core/src/tool/read-file-state.ts`), so a missed or late notice can
   never lead to overwriting the user's change.

## Behavior

- **When.** The watcher runs only during a regular turn (`beginActiveTurn` with kind `regular`
  starts it, `finishActiveTurn` and runtime shutdown stop it). Nothing is watched while the task is
  idle. The write-time guard covers changes made between turns, including an Undo or an
  edit before a task is reopened. Attaching a watch to a pre-existing read, even if the file
  has since disappeared, does not announce a change. A late notice can therefore start a
  follow-up without that follow-up repeatedly announcing the same revision.
- **Which files.** The files in the session's read state (every file the agent read with Read or a
  reading command, or wrote with Edit/Write/patch tools), newest first, at most 256. Files read
  during the turn are picked up within half a second. Each file has a native watch
  (`fs.watch`, FSEvents/kqueue on macOS). A change is checked 300 ms after the last event.
  A new read or write recorded during the turn gets one check when first observed to cover
  changes between the read and watch installation. Native events still trigger checks for
  files read in earlier turns.
- **What counts as a change.** The file's modification time is later than the agent's last read or
  write of it, or its size differs, or it was deleted. A file that was only touched (same content
  as the agent's last full read) is not reported. The agent's own Edit and Write record the new
  state right after writing, so they are not reported; the check is repeated after 150 ms so a write
  still being recorded is not mistaken for someone else's. A change the agent made with a shell
  command is reported, because the runtime cannot tell who ran it: the notice says "by the user,
  another program or a command".
- **Once per change.** A given revision (modification time and size) of a file is reported once.
- **Delivery.** Changes found within 100 ms are sent as one notice through the runtime's task
  notification queue (`enqueueBackgroundTaskNotification`, `source: background_task`, model-only),
  which the turn loop drains between steps (`drainPendingRuntimeCommandsForActiveLoop`), so the
  model sees it in its next request of the same turn. A notice queued as the turn ends starts a
  short follow-up turn, like any task notification. Stale-branch and shutdown fences apply.
- **The notice.**

  ```
  <file-change-notice>
  These files changed on disk while you were working, after you last read or wrote them (by the user, another program or a command):
  - src/app.ts (modified)
  - notes.md (deleted)
  Your earlier view of these files is out of date. Read them again before you edit them, and adjust your plan if the change affects it. Do not undo the change unless the user asked for that.
  </file-change-notice>
  ```

  Paths inside the workspace are shown relative to it; at most 10 are listed, then "and N more".
- The watcher only reads file metadata (and, for an unchanged size, the file's content to rule out
  a touch). It changes nothing and sends nothing off the machine.

## Ownership

The agent runtime of the task owns the watcher (`TurnFileWatcher`,
`apps/orvlet-cli/packages/core/src/runtime/helpers/turn-file-watcher.ts`); the read state it reads
is the runtime's own `readFileState`. A remote workspace's runtime runs on the remote host and
watches files there. Each runtime watches only its own files.

## Verification

- `apps/orvlet-cli/packages/core/test/turn-file-watcher.test.ts` exercises restored and
  deleted files, live edits, the gap before the first rescan, and a new follow-up watcher
  over the same session state.

- `apps/orvlet-cli/packages/bootstrap/test/file-change-notice-acp.test.ts` (ACP server, isolated
  home, scripted model on 127.0.0.1): the model reads a file, the user changes it while the turn is
  running, and the model's next request in the same turn carries one notice naming the file; the
  agent's own Edit in a later turn adds no notice. Reverting the edit between turns does
  not add a notice or a request during the next prompt.
- Write-time guard: `apps/orvlet-cli/packages/core/test/checkpoint-tree.test.ts` and the Edit/Write
  stale-file tests.
