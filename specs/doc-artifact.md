# Doc artifact (row 1797)

A doc artifact is a multi-tab rich-text document the agent drafts and the user edits in place. It is a
workspace file, so every write keeps the normal tool approvals and the Files pane's conflict rules.

## Product rules

- **File.** `<name>.orvdoc.json` in the workspace: `{ version: 1, id, title, tabs, comments }`. A tab is
  `{ id, title, html }`; `html` is a sanitized subset (`p h1 h2 h3 ul ol li strong em u a br blockquote`,
  `a` only with `https:`/`mailto:`; everything else, including scripts, styles and event attributes, is
  removed when a document is read or edited). At most 20 tabs, 200,000 characters per tab.
- **Drafting.** `buildDocDraftPrompt` asks the agent to ask the user a few clarifying questions first
  (at most 4, through the normal ask-the-user tool), then write the file with the normal Write tool and
  annotate each choice it made with an `author: "agent"` comment on the tab. Nothing is written by the UI.
- **Editing and autosave.** Tabs can be added, renamed and removed (never the last one). Typing in the
  editor autosaves after 800 ms of quiet, and on tab switch and unmount. Autosave goes through the existing
  persistence owner, `IFileService.writeWorkspaceTextFile`, with `expectedSha256`; the UI never writes
  files itself and never passes `overwrite`.
- **Conflict.** If the file changed on disk (the agent edited it), the save answers `conflict`. The
  document merges: a tab the user did not change takes the disk version, a tab the user changed keeps the
  user's text unless the disk text for that tab also changed (then the disk text wins and the user's draft is
  kept as a new tab "<title> (your edit)"), comments are united by id. The merged document is saved on the
  new hash. User text is never discarded.
- **Comments.** A comment belongs to a tab, has an author (`user` or `agent`), may be a reply (`parentId`)
  and may be resolved. A user comment containing `@agent` has **Send to agent** available; it is checked by
  default when it mentions the agent and unchecked otherwise. Unchecked comments stay in the document and
  nothing is sent.
- **Send to agent.** A checked comment is sent to the task through the existing task message path
  (`sendSteerTextToTaskWithReason`, a `sendText` command), never directly to the file. The message
  names the file, tab and comment, quotes the tab text, and asks the agent to reply with an `author:
  "agent"` comment with `parentId`, and, if the comment asks for a change, to edit the tab and say what
  changed in the reply. The agent writes the file with its normal Edit/Write tool, which asks for approval as
  usual. The view reloads the file when the file watcher reports a change to it (local workspaces; the
  pane watches the containing directory with `IFileWatcherService` and ignores other paths), when it
  regains focus, or when the task finishes. A rejected send keeps the
  comment, marks it `send failed` and reports the reason; it never retries silently.
- **Shortcuts.** Cmd/Ctrl+/ lists the doc shortcuts (bold, italic, underline, heading, list, new tab, add
  comment).

## Entry points

- **Files pane and file links.** Opening a `.orvdoc.json` file through the normal file-open path
  (Files tree, quick open, a file link) opens the **doc artifact side-pane tab**, not the text
  editor. The tab is keyed by its workspace and path, so opening the same file again focuses the
  existing tab. The raw JSON stays available through the editor's normal "open in editor" route.
- **Open as artifact.** A Write/Edit result whose path ends in `.orvdoc.json` offers the same
  "Open as artifact" action as HTML, Markdown and images; it opens the doc tab.
- **Comments and agent actions.** The tab renders the existing `DocArtifactView`: tabs, the
  sanitized editor, autosave, comments, Resolve, Send to agent and Cmd+/ shortcuts. It uses the
  task's file service and the task message path; the side pane adds no second writer or sender.

## State ownership

| State | Owner |
| --- | --- |
| Document file, hash, conflicts | the workspace host (`IFileService`) |
| Draft text and dirty tabs | `useDocArtifact` in the window until saved |
| Messages to the agent | the task (`sendText`), approvals unchanged |

## Acceptance

1. A scripted agent writes a two-tab document with agent comments; the view shows both tabs and comments.
2. The user edits tab 2, 800 ms later the file holds the text; switching tab flushes at once.
3. The user writes "@agent shorten this" with Send to agent checked: one `sendText` is made; the scripted
   agent writes a reply comment and a shortened tab; after reload both show. Unchecked: nothing is sent.
4. An agent write between the user's edit and its save merges without losing either edit.
5. A rejected send shows the reason and keeps the comment.
6. A `.orvdoc.json` file opened through the file-open route becomes an artifact side-pane tab
   (workspace + path keyed); the tab renders the document, its agent comments and the comment box,
   and an @agent comment sent from the tab reaches the task. Reopening the same file focuses the
   same tab.

Limits: the editor is a native `contentEditable` surface with an allow-list sanitizer (the installed Lexical
packages do not include the rich-text package as a declared dependency, and adding one is a download).
The entry point and comments are proven by DOM/service tests; a real Electron run with the agent's
clarifying questions and approved writes is still needed.
