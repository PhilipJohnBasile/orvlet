# Agent run handoff checkpoints (row 2651)

## Goal

A long agent run saves a handoff checkpoint on its own, every N seconds while a turn runs. If the
agent process dies (crash, kill, power loss) or the user wants to continue on another machine, the
run resumes from the last checkpoint. Everything is a local file; nothing is uploaded and no
network is used. Idea from the Warp Agent CLI's handoff checkpoints; no Warp code or service is used.

## Ownership

- The session store stays the only owner of a session. A checkpoint is a **copy** written by the
  agent process that owns the session (`apps/orvlet-cli/packages/bootstrap/src/app/handoff-checkpoint.ts`,
  started from `createOrvletApp`, so the desktop's agent, `orvlet acp`, `orvlet serve` and runners all
  get it). Main, the Host and the renderer keep no checkpoint state.
- Resuming goes through the ACP extension methods below, handled by the agent that will own the
  resumed session (`acp/handoff-checkpoint-resume.ts`); it reuses the existing snapshot import of
  `_orvlet/session/import` (`specs/sdk-session-storage.md`) and the interrupted-turn history rules
  (`specs/interrupted-turns.md`): a tool call that was running when the process died is in the
  stored history with an unknown outcome, and the model decides what to do next.
- Workspace identity is unchanged: a checkpoint is for a local root session of one folder. A
  checkpoint never merges with a session of another folder; remote workspaces are not checkpointed
  by this feature.

## Where and when

- Folder: `{storageRoot}/cli/handoff-checkpoints/`, mode 0700; one file per session
  `<sessionId>.json`, mode 0600, written to a temporary file and renamed, so a crash leaves the
  previous complete checkpoint.
- Written at the start of a turn, every `interval` seconds while the turn runs, and when the turn
  ends (complete, error or cancelled) or the session ends. An unchanged transcript and in-flight
  state is not rewritten. Only root tasks write checkpoints (not subagent or workflow children).
- A failed write is logged (`could not save a handoff checkpoint`) and never affects the turn.
- Files not modified for 30 days are removed when a later agent starts.

## Interval setting

`ORVLET_HANDOFF_CHECKPOINT_INTERVAL_SECONDS` (environment of the agent process) or the
`handoffCheckpointIntervalSeconds` app option. Default 60, range 1 to 3600, `0` turns checkpoints
off. A value that is not a number falls back to the default (it never silently disables). There is
no settings screen for it yet.

## File format (`orvlet.handoff-checkpoint`, version 1)

`{ kind, version, sequence, savedAt, reason, turnInFlight, workspace, snapshot, snapshotSHA256 }`:

- `snapshot` is the session snapshot of `_orvlet/session/export` (transcript, title, model choice).
- `workspace` is `{ cwd, gitHead?, uncommittedPaths?, uncommittedPathsTruncated?, patch?,
  patchSHA256?, patchTruncated? }`, read with Orvlet's hardened Git (`specs/git-hardening.md`, level
  `read`). The paths of uncommitted changes are listed (at most 200). `patch` is `git diff HEAD` of
  the **tracked** files (text, no binary or untracked files) when it is at most 1 MiB, with its
  SHA-256; a larger one is left out and `patchTruncated` is true. Untracked and binary changes are
  not carried: restore them yourself (copy the folder) before continuing.
- `snapshotSHA256` covers the canonical JSON of `snapshot`. A file that was edited or damaged is
  refused with a clear error. The checksum detects accidents, not a malicious author.
- A checkpoint contains the conversation, including tool output, in clear text, like the session
  database. Copy it only to machines you trust.

## Resume methods (ACP extensions)

- `_orvlet/session/handoff_checkpoints {cwd}` returns `{checkpoints}` for the folder, newest first
  (`sessionId, title, savedAt, sequence, turnInFlight, messageCount, file`).
- `_orvlet/session/resume_handoff_checkpoint {cwd, sessionId | file, applyWorkspaceChanges?}` verifies the checkpoint (a
  `file` may be copied from another machine), imports its transcript into this agent's store when
  the store does not have the session, and returns `{sessionId, imported, turnInFlight, savedAt,
  messageCount, localBehind, workspace}`. `cwd` is the folder to resume in; on another machine it
  differs from the recorded folder and `workspace.originalCwd` says so. `workspace.gitHeadMatches`
  compares the checkpoint's commit with the folder's (null when either is not a git folder) and
  `workspace.checkpointUncommittedPaths` lists the changes at that time. `workspace.changes` says
  what happened to the checkpoint's tracked changes: `available` (carried, not applied: the default),
  `applied` (the client passed `applyWorkspaceChanges: true`, the folder is at the same commit and
  has no uncommitted changes, `git apply --check` then `git apply` succeeded), `skipped` (with
  `changesNote`: other commit, local changes, git refused, too large) or `none`. Changes are never
  applied over local changes. If the store
  already has the session (the same machine after a crash) nothing is imported; `localBehind` is
  true when the store has fewer messages than the checkpoint.
- The client then calls `session/load` and prompts; the history includes everything up to the last
  checkpoint. The resume never runs a tool call or sends a prompt by itself.

## Limits

- The checkpoint is as fresh as the last tick: up to `interval` seconds of a turn can be missing on
  another machine. On the same machine the session database is the more current copy.
- Untracked files, binary changes, processes and terminals are not part of a checkpoint.
- The desktop shows no checkpoint list yet; resuming is an ACP/SDK operation.

## Acceptance

1. Unit: interval parsing, writes at turn start, per tick, at turn end, no rewrite of unchanged
   state, mode bits, failure isolation, checksum and tamper refusal, listing, pruning.
2. Integration (real agent process): a scripted multi-step run with a 1 s interval is killed with
   SIGKILL mid-turn; the last checkpoint on disk is valid with the tool results so far; a second
   agent with an empty store in another folder resumes it from a copy of the file and the model's next
   request carries the history; the crashed machine's own store reports nothing to import. The
   checkpoint also carries the run's uncommitted edit; a clone of the repository at the same commit
   receives it only when asked (`applyWorkspaceChanges`), and a checkpoint whose patch was edited
   is refused.

## Executed / Not run

See the receipt `docs/parity-workstreams/receipts/q1-app-sub-a-20261031/row2651/README.md`.
