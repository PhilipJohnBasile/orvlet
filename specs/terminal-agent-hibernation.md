# Hibernating and waking an agent pane

Ledger row 2389. A Claude Code or Codex pane can hibernate: its process ends (freeing its memory),
its conversation session id and scrollback are captured, and waking starts the same agent with its
resume command in the same folder. The UI offers both actions.

## Why only Claude Code and Codex

Hibernation is only offered when the agent can resume its own conversation. Orvlet already has
resume adapters for exactly two terminal agents (`agent-pane-restore.ts`):

| Agent | Session found in | Resume |
|---|---|---|
| Claude Code | newest `~/.claude/projects/<folder>-encoded/<uuid>.jsonl` changed after the pane started | `claude --resume <uuid>` |
| Codex | newest `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` whose `session_meta` cwd is the pane folder | `codex resume <id>` |

For any other foreground program the action reports that this pane cannot hibernate with its
conversation; nothing is stopped. This is deliberate: killing a pane that cannot resume would lose
the agent's context.

## Hibernate

The terminal toolbar shows **Hibernate** while the shown pane's foreground program is `claude` or
`codex`; Terminal tools has the same action. The Local Host (`hibernateAgentPane`):

1. reads the pane's foreground program and maps it to the resume adapter;
2. finds the agent's newest session file for the pane folder (the same discovery used for restart
   restore), refusing when there is none yet;
3. captures the last 64 KiB of the pane's output;
4. ends the pane's process and returns `{agentId, cwd, sessionId, label, scrollback, hibernatedAt}`.

The tab closes because its process ended. The record is kept per workspace in the renderer
(`orvlet-terminal-hibernated:<workspaceKey>`), so **Tabs, Notes and Archives → Hibernated agents**
lists it with the agent, folder, time and session id. The record carries no transcript text beyond
the captured scrollback and no credentials.

## Wake

**Wake** asks the Local Host (`prepareAgentWake`) to prepare the agent's resume command with
`agentResumeArgs` and the saved scrollback as the prelude, then opens a normal terminal tab with
the prepared launch id. The agent shows the old output, a line naming the session, and continues the
same conversation. The record is removed once the wake is prepared. If the agent is no longer
installed or its launch cannot be prepared, the record stays and the dialog shows the error.

The UI surface is complete. The Local Host also keeps every hibernation record in
`<Orvlet data>/terminal/hibernated-agents.json` (0600, at most 32, newest first, scrollback only),
so a record survives the renderer that made it. The Herd socket API exposes the same lifecycle to
scripts:

- `pane.hibernated` lists `{hibernated_id, workspace_id, cwd, agent, label, session_id,
  hibernated_at, scrollback_bytes}`; the scrollback itself is never returned by this method.
- `pane.hibernate` takes `{pane_id}`, runs the same Local Host hibernation as the toolbar and
  answers the record, or a `refused` error with the Host's reason (not a resume-capable pane, no
  session file yet). A CLI hibernate ends the pane's process, so the window closes its tab exactly
  as it does for a user hibernate.
- `pane.wake` takes `{hibernated_id}`, prepares the resume launch, starts it as a normal terminal in
  the same folder and answers the new pane. The record is removed only after the terminal starts;
  a failed wake keeps it.

`orvlet herd pane hibernate <pane>`, `orvlet herd pane hibernated` and `orvlet herd pane wake <id>`
use those methods. A CLI wake opens a terminal of the running window's Local Host; the window's
Tabs list is renderer state, so the woken pane appears in `orvlet herd list` and is read or prompted
with `orvlet herd pane read` and `agent prompt` even though the renderer does not adopt a
host-started tab by itself. The Host appends the saved scrollback and wake notice to the new
terminal's output, so a CLI read shows the old context above the resumed agent.

## Limits

- Session discovery is the agent's own local file layout; a different folder (a worktree) needs a
  session written for that folder.
- A pane whose agent has not written a session file yet cannot hibernate (wait for its first turn).
- Hibernation ends the process immediately; unsaved editor state inside the agent's TUI is lost
  exactly as if the pane had been closed. The conversation survives because the agent resumes it.
- Waking starts a new pane at the same folder; the old tab's group membership is not restored.
- A CLI-woken pane runs in the Local Host but is not added to a window's tab list. Manage it with
  `orvlet herd` until a later wake from the Tabs dialog.

## Verification

- `packages/ui/test/terminalHibernation.row2389.test.ts`: resumable agent mapping and wake text.
- `tests/fixtures/terminal-hibernate-wake-real-app.row2389.mjs` (real Electron app, fake `claude`
  that writes a Claude Code-layout session file and prints `RESUMED-<id>` when resumed): hibernate
  closes the pane, the dialog lists it, Wake opens a tab with the old output and the resumed agent.
- `tests/herd-cli.test.ts`: the real socket and `orvlet herd` code hibernate a pane, refuse a
  non-agent one, list the record with its session, wake it once and refuse a second wake.
- `packages/services/test/hibernatedAgentStore.row2389.test.ts`: the Host record file is 0600,
  survives a new store, is taken once, is capped at 32 and resets when corrupt.
- `tests/fixtures/terminal-hibernate-cli.row2389.mjs` (source Electron app, disposable profile,
  compiled `claude` stand-in, built `orvlet herd` CLI): `pane hibernate` ends the real process and
  collapses the window's pane, `pane hibernated` names the agent, project and session, and `pane
  wake` plus `pane read` show the old scrollback and `RESUMED-<session id>`.
