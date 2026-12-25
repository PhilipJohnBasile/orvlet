# Agent carets in the file editor (where agents and subagents are reading, editing or checking)

> Status: implemented for the file editor of ready local and remote workspaces. The earlier simulation named in older
> revisions of this document (`advancedEditorWorkbench`, `predictInlineGhostText`) was removed on
> 2026-09-29 and is not part of this design.

## Goal

While tasks of the project are running, the file editor shows where their agents are working in the
open file: a colored caret on the line an agent or subagent is reading, editing, searching or
checking, with a small label naming it ("Explore subagent · reading"). The carets come from the
tasks' live tool calls; nothing is predicted or invented, and a caret disappears when the agent
moves on or its task stops running.

## Data path and ownership

```
Local Host sessions index of the workspace ──(acquireSessionsIndex, shared, read-only)──┐
  running tasks (phase running/prewarming, not ended), each with its running subagents   │
  (activity.subagents: child session id, type, title)                                    ▼
useAgentPresence (renderer, one per open file editor)
  └─ acquireWorkspaceConnection(workspace).layer.acquire(sessionId) for each running task and each
     running subagent's child conversation (the shared, reference-counted subscriptions the task
     panes use; at most 4 tasks and 8 subagents)
  └─ deriveAgentFileFocus(rows, file) for each conversation (pure) → at most one focus per actor
        ▼
agentCarets CodeMirror extension (setAgentCarets effect): decorations only
```

- The conversation projections stay owned by the shared session data layer; the hook only reads
  their rows and releases its leases when the file, the running set or the editor goes away. The
  sessions index stays owned by its registry.
- Workspace identity is `workspaceIdentity?.trim() || workspacePath`. Ready remote workspaces use
  their resolved owning service and its resolved remote session endpoint for both registry leases.
  The caller uses service resolution readiness, never an absent or stale preferred editor endpoint. Tool
  paths are compared with that workspace's file paths; they are never read on the local machine.
  A remote target without an owning session id or ready service shows no carets.
- Actor and presence projections are tagged with their current owner and file. A scope, endpoint,
  service, file or running-actor change hides an older projection immediately, before effects release
  old leases. Remote service activation happens in the committed effect. This remains tool-derived
  presence; continuous agent cursor telemetry is outside this data path.
- Nothing is persisted and nothing is sent anywhere; the carets carry no tool output.

## Which tool calls count (`deriveAgentFileFocus`, pure)

Tool calls of the conversation's current turn (after the last turn header), newest first. A call
counts when its input names the open file: an absolute path equal to it, or a path relative to the
project folder that resolves to it.

| Tool | Input | Action | Line |
|---|---|---|---|
| `Read` | `file_path`, `offset?`, `limit?` | reading | `offset` (or 1) to `offset + limit - 1` |
| `lsp_definition`, `lsp_references`, `lsp_hover`, `lsp_symbols` | `file_path`, `line?` | reading | `line` |
| `CodeMap` (`slice`, `outline`) | `path`, `line?` | reading | `line` |
| `Edit` | `file_path`, `old_string`, `new_string` | editing | where `new_string` (after success) or `old_string` (before) is in the editor's text |
| `Write`, `NotebookEdit` | `file_path` / `notebook_path` | editing | 1 |
| `ApplyPatch` | `*** Update File:` / `*** Add File:` lines of `patch_text` | editing | 1 |
| `lsp_rename` | `file_path`, `line` | editing | `line` |
| `Grep`, `ast_grep` | `path` equal to the file | searching | none (a file-level badge) |
| `lsp_diagnostics`, `lsp_code_actions` | `file_path`, `line?` | checking | `line` or none |
| `Bash` | `pnpm lint -- <file>` or `pnpm run lint -- <file>` | linting | none (exact target file) |

A lint command counts only after Bash has entered `running` or ended, and only when its single target resolves to the open file as an absolute path or a path relative to the project folder. A request still streaming input or waiting for approval is not shown as linting. The toolbar lists the agent as linting; no line is inferred. Whole-workspace commands without a file target, directory targets, command chains, and commands with unrecognized arguments do not create file presence.

- A call is **active** while its status is `inputStreaming`, `pendingApproval` or `running`, and
  **recent** for 20 s after it ended (`endedAt`). Older calls do not count. The newest counting call
  of each conversation is its focus; a conversation of a task that is no longer running has none.
- A line outside the file is clamped to its last line; an `Edit` whose text is not found in the file
  shows a file-level badge.

## Display (`codemirror/agentCarets.ts`, an original CodeMirror extension)

- **Cost.** Decorations are built only when the presence changes (`setAgentCarets`). A keystroke
  only maps the existing decorations through the change; nothing searches the document. The Edit
  text search (`locate`) runs once per new presence, not per keystroke. The hook recomputes presence
  at most every 250 ms however often the leased conversations change (streaming), and hands the
  editor a new list only when a caret's actor, call, action, line or state changed; the "· N s ago"
  text refreshes every 2 s.

- Each focus with a line: a 2 px caret bar in the actor's color at the start of that line and a
  small label after the line's text ("Explore subagent · reading", "Refactor task · editing"); a
  reading range gets a faint background of the same color on its lines (at most 200 lines). An
  active focus is drawn solid; a recent one at half opacity with "· 12 s ago" in its label.
- The editor toolbar lists every agent working in the file as "Agents here: …" with the same labels
  (a status element, so screen readers hear it); focuses without a line appear only there.
- Actor colors come from a fixed list of six theme colors, chosen by a stable hash of the actor id
  (the session id), so the same agent keeps its color. The label says the actor and action in words;
  color is never the only signal. Labels are `aria-hidden`; the toolbar text is readable by screen
  readers.
- Labels: a task is "<task title> task" (at most 40 characters); a subagent is "<type> subagent"
  (for example "Explore subagent").

## Verification

- `packages/ui/test/agentPresence.test.ts`: `deriveAgentFileFocus` for every tool in the table
  (absolute and relative paths, other files ignored, active and recent windows, current turn only,
  the newest call wins, Edit location by new and old text, ApplyPatch sections), the label and color
  rules, the accessible toolbar status for file-level linting, and the CodeMirror extension (caret,
  label, range background, updates and removal) in jsdom with real CodeMirror.
- `packages/ui/test/agentPresenceLintV153Row1170.test.ts`: targeted workspace lint commands, exact
  path matching, active/recent/current-turn lifecycle, and rejection of broad or ambiguous shell
  calls.
- `packages/ui/test/useAgentPresenceOwnership.row1170.test.tsx`: mounted real registries and
  shared leases with typed projection fixtures; endpoint/identity/file isolation and reuse of the
  task pane conversation. This qualifies renderer ownership, not native remote wire delivery.
- Real app: `pnpm exec tsx scripts/verify-editor-agent-flow.mjs`
  (`tests/fixtures/editor-agent-flow-ui.mjs`) opens a file in the source app's file editor. A
  scripted model on `127.0.0.1` makes the task read that file with an offset and stream slowly. The
  run checks for one ghost caret, its label (task title, "reading") and the read range. It then
  checks that no active caret is left after the task stops running. The task then writes the same
  file. No caret position is asserted for that write.
- Real app, remote: `pnpm exec tsx scripts/verify-editor-ghost-caret-remote.mjs` repeats the check in
  a real SSH remote workspace, using an unprivileged loopback sshd with its own HOME and keys
  (`tests/fixtures/remote-workspace-acceptance-helpers.mjs`). It also checks that the remote task's
  walkthrough is built by the remote Host. That run found that `FileEditor` passed
  `agentPresences={isRemoteTarget ? null : …}`, which hid carets for ready remote workspaces even
  though the hook already routes through the remote owner. The editor now always passes the hook's
  result, and the hook returns none until the owning remote session and service are ready.
