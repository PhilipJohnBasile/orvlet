# Orvlet settings, commands and shortcuts reference (part 3)

## External coding agents (ACP client) — Harness bundles

Source: specs/external-agents.md § Harness bundles

- **Import**: Settings → Coding agents → **Import harness bundle…** reads a file the user chooses
  (at most 1 MiB), validates every entry with the same schema as the custom-entry document, and
  writes each valid entry through the Host's custom-entry service into `external-agents.json`.
  Invalid or duplicate entries are skipped with their reason; a bundle with no valid entry imports
  nothing. The file is a document, not an installer: no command runs, nothing is downloaded, and a
  built-in id or `orvlet` cannot be replaced. Credentials are never part of a bundle (only
  environment variable **names** in `env`).
- **Export** is the document itself: `external-agents.json` and a bundle share the entry schema, so
  copying the `agents` array into a bundle (and back) loses nothing.

## External coding agents (ACP client) — Switching agents in a task

Source: specs/external-agents.md § Switching agents in a task

- **Where**: `/agent <id>` in the desktop composer (a desktop app command; the menu lists
  `/agent orvlet` and `/agent <id>` for every installed catalog entry except the current agent)
  switches the open task; nothing is sent to a model. The switched-to agent works in the task's
  own folder (`worktree: false`), where the earlier turns' changes are; a separate worktree would
  start from `HEAD` without them. The switch is refused while a turn is running
  ("Stop the running turn before switching agents.").
- **Command**: v4 `switchAgent { externalAgent: { id, worktree } | null }` (null is Orvlet). The
  runtime of the task (the single owner of the binding) validates the id on its machine exactly like
  `createSession.externalAgent` (unknown or not installed: the command fails, nothing changes),
  closes the previous agent process, and binds the new agent, or none.
- **Persistence**: the task's single `external_agent` session entry is rewritten: the new binding
  (no ACP session id yet), or, for Orvlet, the previous binding with `active: false`. A resumed task
  whose entry has `active: false` is an Orvlet task. The conversation snapshot's
  `config.externalAgent` follows (removed for Orvlet), so the chip, the model picker and the mode
  switch update.
- **Hand-over to an external agent**: an external agent has not seen the conversation. When the
  task already has messages, the first prompt after the switch starts with one text block:
  "Context handed over by Orvlet from t …

## External coding agents (ACP client) — Keep external agents running after quit

Source: specs/external-agents.md § Keep external agents running after quit

- **Setting**: Settings → Local models → Keep running after quit → **Keep external agents running
  after quit** (beside the kept engine and End all) (`externalAgentsKeepRunning` in the desktop settings `{home}/.orvlet/v2/setting.json`,
  default off). Main's `installKeptEngineSupport` (`packages/desktop/src/main/providerHost/providerHostMain.ts`)
  tracks `externalAgentsKeepRunning` alongside `orvletEngineKeepRunning` via `KeepRunningSettings` and
  settings patches, exposing `keepExternalAgentsRunningOnQuit()`, `startExternalAgentKeeper(...)`, and
  `stopKeptExternalAgentsIfDisabled()`. The agent process also reads it when it starts an agent (`{home}` is
  `$ORVLET_DESKTOP_HOME_DIR`, else `$HOME`). Off: nothing below applies and the process lifecycle
  above is unchanged.
- **Agent keeper**: with the setting on, the agent process does not start the agent itself. It starts
  `orvlet external-agent __keeper` (this CLI again, as Node), detached in its own session; its
  process title is `Orvlet agent keeper`. The configuration (command, arguments, environment as
  above, `cwd`, attach token, idle time) is the first line on the keeper's stdin, never argv or the
  environment. The keeper itself gets a minimal environment (`PATH`, `HOME`, `USER`, `LOGNAME`,
  `TMPDIR`, `LANG` and `ELECTRON_RUN_AS_NODE` when set); the agent gets exactly the environment
  described above. The keeper starts the agent exactly as described above (own process group, behind
  the parent-death watchdog,  …

## External coding agents (ACP client) — Session notices and context compaction

Source: specs/external-agents.md § Session notices and context compaction

- A session notice is shown as its own row attributed to the agent ("_<Title> warning: …_"), never
  mixed into the answer text, and is persisted like any other timeline text so a cold resume shows
  it in place. The level is shown; an unknown level reads as info.
- The task menu has **Compact <Agent> context…** only while the task is bound to an external agent.
  It sends `session/compact { sessionId }` — an Orvlet ACP extension, because ACP v1 has no
  compaction request — and records the answer as a notice row. An agent that answers
  method-not-found (-32601) is reported as not supporting it, which is not a failure. The request is
  never sent to an agent that is not running (the notice asks for a message first), never during a
  turn, and never to an Orvlet task (the runtime refuses and points at `/compact`). Compaction is
  the agent's own operation: Orvlet does not summarize or truncate the agent's context itself.

## External coding agents (ACP client) — Claude auto-compaction and idle return (row 3106)

Source: specs/external-agents.md § Claude auto-compaction and idle return (row 3106)

- The supported native Claude transport is the installed CLI's `--autocompact <auto|tokens>` flag,
  not a fabricated control-channel request. The captured installed CLI help describes token
  thresholds from 100k through 1M; its stream-json `initialize` catalog reports `/autocompact` and
  `/compact` commands, plus models and other commands, but no cache lifetime or numeric setting.
  Orvlet therefore passes `--autocompact <tokens>` only for a validated explicit threshold. The
  per-agent **Auto-compact after** value is stored in `external-agents.json` and copied into a new
  external-agent binding's existing `selectedOptions` (`autoCompactAfter`, decimal token count);
  valid values are integers from 100,000 to 1,000,000 inclusive. An absent value leaves Claude's own
  default unchanged. The setting is available from the Claude catalog entry before the binary is
  installed. Existing task bindings keep their saved value; later Settings changes apply to new
  tasks only. Invalid values are rejected by Settings and by the native driver before launch.
- The Local Host owns each agent's persisted `idleCompactionMode` preference in
  `external-agents.json`; a new task copies the chosen mode into its binding so later preference
  changes do not rewrite existing task behavior. Modes are **when-you-return** (default),
  **before-cache-expires**, and **never**. Anthropic's prompt-caching documentation describes a
  five-minute ephemeral default for supported products; Claude Code's  …

## External coding agents (ACP client) — Client terminals (row 3099)

Source: specs/external-agents.md § Client terminals (row 3099)

- When the task's agent is started with a terminal host, `initialize` advertises `terminal: true`; without
  one it stays `false` and `terminal/*` is answered `-32601`, exactly as before.
- `terminal/create` first asks the user (Allow once / Deny, kind `execute`, titled with the full command
  line, arguments included); a denial is returned to the agent as an error. An approved command runs with a scrubbed
  environment (the host's base variables plus the agent's own `env`), only inside the task's folder (a
  `cwd` outside it is refused with `-32602`), through the task's sandbox wrapper, with
  at most 8 terminals and 256 KiB of kept output (the tail, `truncated: true`).
- `terminal/output`, `terminal/wait_for_exit` (exit code and signal), `terminal/kill` and
  `terminal/release` work on those terminals only. A new prompt starts with fresh terminals; ending the
  prompt or closing the session kills every command still running.
- **Opt-in (wired).** Settings → Coding agents → an ACP agent's card has **Let the agent run its commands through Orvlet**
  (`clientTerminals` in `external-agents.json`, off by default). When on, the next task of that agent starts with a terminal host
  (task folder as `cwd`, `PATH`, `HOME`, `USER`, `LANG`, `TERM`, `SHELL`, `TMPDIR` as the base environment); when off, `initialize`
  says `terminal: false` as before. Each command still asks first. Real app: `tests/fixtures/agent-terminal-real-app.row3099.mjs`.
- **Visible in the task (row 3099).** Every …

## External coding agents (ACP client) — Per-agent environment values (row 3104, partly built)

Source: specs/external-agents.md § Per-agent environment values (row 3104, partly built)

- A custom agent's edit form has an environment table (`AgentEnvTable.tsx`): name and value rows, a **Sensitive** box per row and a
  **Turned off** box for the entry (kept in the list; its task history stays). Plain values stay in `external-agents.json`
  (`envValues`). A Sensitive value is kept in the Host's credential store (`external-agent-env:<id>:<NAME>`), the file lists only
  the names (`sensitiveEnv`), the field is a password field, the stored value is never shown again (blank, "Stored; leave blank to keep")
  and is never logged. Rename moves it, turning Sensitive off or removing the agent deletes it; a Host with no credential store refuses
  a sensitive value instead of writing it to the file. Tests: `agentSensitiveEnv.row3104.test.ts`; real app:
  `tests/fixtures/agent-signin-settings.row3097.mjs` (second half).
- **Only that agent's process.** At each agent-runtime spawn the Host adds one hashed variable per stored sensitive value
  (`ORVLET_AGENT_SECRET_<hash of agent id and name>`, `agentSecretSpawnEnv`). The runtime captures them into memory at start and removes
  them from its own environment (`sanitizeOrvletRuntimeEnvInPlace`, also never restored by the tool-environment passthrough), so no Bash
  tool, MCP server or other agent inherits them; the agent launcher gives each value, under its own name, only to the process of the agent
  whose `sensitiveEnv` lists it. A changed value applies when the runtime next starts (restart the app or the project). Proof:
   …

## External coding agents (ACP client) — Native sessions (row 3101, partly built)

Source: specs/external-agents.md § Native sessions (row 3101, partly built)

- The Host lists an ACP agent's own sessions for a project with `session/list { cwd }` (`agentSessionList.ts`; paged, a
  malformed entry skipped, refused unless the agent announced `sessionCapabilities.list`). Nothing is sent to a model.
- A task bound to a native session is created with `externalAgent.nativeSessionId` (v4 `createSession`, protocol
  `externalAgent`, `ExternalAgentRequest`): the new binding starts with that `acpSessionId`, so the first turn resumes it with
  `session/load`. The Host remembers which task came from which native session per agent and project
  (`agent-session-imports.json`, `recordAgentSessionImport`), so importing it again opens the same task.
- Settings → Coding agents → an installed ACP agent's card has **List sessions in this project** (`AgentSessionsPanel.tsx`): the
  agent's own titles and times. **Import** prepares a new-task draft in that project bound to the native session (the draft carries
  `nativeSessionId`; the first message creates the task, which resumes that session) and the Host remembers the pair; an imported
  session then shows **Open task**. The agent's title is shown in the list only: Orvlet never writes it over a title the user set.
- Tests: `agentSessionList.row3101.test.ts`; real app `tests/fixtures/agent-sessions-import.row3101.mjs`. The Pi card (Pi does not speak ACP) has **List Pi sessions in this
  project** (`PiSessionsPanel.tsx`): it opens the conversation import wizard already set to Pi for this project (the Pi  …

## External coding agents (ACP client) — Approvals

Source: specs/external-agents.md § Approvals

- `session/request_permission { toolCall, options }` becomes an Orvlet permission request for that
  tool row (`PermissionRequested` → the approval panel, notifications and the waiting indicator of
  `specs/tool-approvals.md`). The request always has `optionsPolicy: "no-always-allow"`: the panel
  offers **Allow once** and **Deny** only, without the written-feedback field (the agent can only
  receive allow or reject; the event carries `feedbackSupported: false`). Full access is never offered, no "always" rule is created,
  and the approval reviewer never answers it (the no-always-allow hard limit). Nothing is
  approved without the user's answer, whatever the task's permission mode.
- The panel says "Allow <Title> to …" with the same plain-English subjects (command, file, diff).
- **Allow once** selects the agent's `allow_once` option; **Deny** selects `reject_once`, else
  `reject_always`. When the agent offers no `allow_once` option, Allow is answered as `cancelled`
  and the row says "<Title> did not offer a one-time approval." A stop, a closed task or a crash
  answers `cancelled`. There is no timeout: the agent waits for the user.
- Orvlet's project rules, folder trust, command sandbox and Full access do not apply to what an
  external agent does on its own; Orvlet only answers the questions the agent asks.
- **Mode-aware answers (row 3098), opt-in per agent, off by default.** Settings → Coding agents has a
  "Follow the task's permission mode for approvals" switch on e …

## External coding agents (ACP client) — OpenCode's existing server (row 3114)

Source: specs/external-agents.md § OpenCode's existing server (row 3114)

The built-in `opencode` entry keeps its `opencode acp` subprocess. Separately, Settings → Coding
agents → OpenCode may point Orvlet at an **already running** OpenCode HTTP server. This is not the
ACP path and does not replace it: ACP is a child process over stdio, while an existing server is a
user-owned HTTP endpoint that Orvlet contacts only for explicit settings actions and task turns.

- **No start, install or probe.** Orvlet never starts `opencode serve`, never installs or updates
  OpenCode for this feature, never watches the endpoint and never retries. Saving, testing and
  refreshing are explicit user actions, each one bounded request sequence, and the endpoint is not
  contacted while Settings merely opens or the app starts.
- **Mounted catalog consumers.** Successful server save, check, catalog refresh and removal
  notify the window's existing external-agent catalog listeners. Each consumer rereads its
  own Host's public catalog, so an already-mounted task pane sees the new configuration
  without remounting. The invalidation event carries no URL, password or catalog payload;
  rejected mutations send no success notification, and catalog reads never rebroadcast it.
- **Address and password.** The server URL must be an absolute `http:` or `https:` URL without
  embedded user information, a query or a fragment, at most 2048 characters; a trailing slash is
  ignored. The password is written only to the Host's OS-backed credential store under
  `opencode-server:<agent id>:<encoded origin>`, and `external-agents.json` stores only the URL,
  that opaque credential reference, the last checked version and its support line. The Settings
  field is write-only: it shows whether a password is saved and never reads it back. A URL change
  scopes a new credential to the new origin, so a saved password is never sent to a different host.
  Neither the password nor  …

## Edit the composer draft in an external editor — Behavior

Source: specs/external-editor.md § Behavior

- The shortcut is the composer-scoped command `composerOpenExternalEditor` (default `Ctrl+g`,
  rebindable in Settings → Shortcuts). It works only while focus is inside a composer editor. On
  macOS ⌃G is not used by the text system for anything the composer needs; the file viewer's
  Ctrl+G (Go to line, non-Apple only) is scoped to the viewer and does not conflict.
- The draft's Markdown (`getMarkdown()`) is written to a new private file and the editor is started
  on it. While it is open the composer shows "Editing the draft in your external editor. Close the
  editor tab or window to continue." and the draft is read-only.
- When the editor process exits with status 0, the file is read back (UTF-8, at most 1 MiB; one
  trailing newline added by the editor is removed) and replaces the draft (`setText`). A mention
  chip becomes its Markdown text, and runs of blank lines collapse to paragraph breaks. If the
  text is unchanged nothing changes. If the draft was changed in Orvlet while the editor was open,
  the draft is kept and the editor's text is copied to the clipboard with a toast saying so.
- A non-zero exit, a spawn failure or a file larger than 1 MiB leaves the draft unchanged and shows
  the reason as a toast. The session gives up after 6 hours ("The editor did not close"); the
  editor is not killed.
- The temporary folder (`mkdtemp` under `os.tmpdir()`, mode 0700, file `draft.md` mode 0600) is
  removed when the session ends. The draft is never logged; logs contain  …

## Failed turn notice with Try again — Wording

Source: specs/failed-turn-notice.md § Wording

Recovery labels name what they act on, so no two buttons read a bare "Resume": the held-queue banner says
**Resume queue**, the interrupted-turn banner **Resume turn**, the session picker **Resume session** and the
task list **Resume task**; the stopped-run banner and the failure notice say **Continue**. Context compaction
strings (`chat.contextCompaction.*`) use "compact" and "compaction" throughout, matching `/compact`. The
error-boundary fallbacks say that details stay in the local log, and the desktop restart button label comes
from the message catalog (`appError.restart`).

## Editing files in the Files pane — Goal

Source: specs/file-editor.md § Goal

A text file opened from the file tree can be edited in place in its side-pane tab, saved with ⌘S,
searched with ⌘F, reloaded, and compared with what is on disk. Saving never silently overwrites a
change someone else (usually the agent) made after the file was opened, never writes outside the
workspace, and never keeps a file open between operations.

## Editing files in the Files pane — Interface

Source: specs/file-editor.md § Interface

- A text file opened from the file tree opens in the editor (`FileCodeViewerSource.openMode:
  "edit"`). A file opened from anywhere else opens in the viewer, whose header has **Edit** when
  the file can be edited (a `file` source inside the tab's workspace, not an image, PDF, Office,
  media or presentation file). **Done** returns to the viewer; it is refused while there are unsaved
  changes (the editor says to save or revert first).
- The read-only viewer's 256 KiB initial text slice is independent of the editor's 2 MiB full-text
  Host read. A non-binary file above 256 KiB and up to 16 MiB streams read-only chunks through
  `IFileService.readFileRange` in `PreviewPaneLargeFileContent` (files above 16 MiB show the viewer's
  size refusal), and this must never disable editing or hide **Edit** for a `file` source contained
  in the owning workspace. A tree-opened
  file remains in edit mode while the asynchronous viewer slice settles. FileEditor calls the
  existing owning Host's `readWorkspaceTextFile`; its binary, invalid UTF-8, containment, missing
  and over-2-MiB outcomes decide whether a draft can be loaded. Before the viewer settles, the
  Host must still refuse binary or unsafe files without creating an editable draft. Once the
  viewer identifies binary content, its existing binary gate remains in force. A file above
  2 MiB opened for editing shows the actual Host refusal; no larger read, draft or write is allowed.
  The viewer slice cap, singular draft owner, wor …

## Editing files in the Files pane — Auto save and manual save (row 1913)

Source: specs/file-editor.md § Auto save and manual save (row 1913)

Settings → Appearance → File editor → **Auto save** (`autoSave`, default on; stored with the other
file editor preferences, so older stored values without it read as on).

- **On.** The draft is written 1 second after the last edit through the same `save` the Save
  button uses (`useEditorAutoSave`, `editorSaveMode.ts`), so the content-hash precondition and the
  Host's containment rules are unchanged. Auto save waits while a conflict prompt is open, while
  agent hunks are under review and while a co-edit session is active, and it never retries the
  same draft text on the same disk version after a failed or conflicting save. **Save** (⌘S) stays
  available; the conflict prompt keeps Reload, Compare, Overwrite and Cancel.
- **Off.** Nothing is written until the user chooses. The toolbar shows **Save** and **Cancel**
  (Cancel discards the unsaved changes after the usual confirmation). When the file changed on disk
  the prompt offers **Override** (save the draft over it, `overwrite: true`) or **Discard** (drop
  the draft and load the version on disk, confirmed), plus **Compare**; it never overwrites
  silently. A deleted file offers Override (disabled, as before) and no Discard.

## Editing files in the Files pane — Editing

Source: specs/file-editor.md § Editing

- Undo history (⌘Z / ⇧⌘Z), multiple cursors and selections: ⌥-click adds a cursor, ⌥-drag makes a
  rectangular (column) selection, ⌃⌥↑ / ⌃⌥↓ add a cursor on the line above or below, ⌘D selects the
  next occurrence of the selection, ⌃⌘E selects all occurrences. Typing, deleting or pasting with
  several cursors is one transaction, so a single Undo reverts the edit at every cursor.
- Bracket matching, auto-closing pairs per language (`closeBrackets` with the language's own
  pairs: backquote in JavaScript/TypeScript, triple quotes are not special, `<` is never
  auto-closed), toggle line comment (⌃/) and block comment (⌥⌘/) with the language's comment tokens, indentation on Enter.
- Folding: a fold gutter (chevrons shown only when the gutter is hovered or a region is folded),
  ⌥⌘[ / ⌥⌘] to fold and unfold at the cursor. Fold regions come from the Tree-sitter fold query of
  the file's language, or from the CodeMirror language's own folding for the fallback languages.
- Soft wrap (Settings → Appearance → File editor → **Wrap long lines**, off by default). With
  **Wrap to indentation** (on by default) a wrapped line continues under the first non-blank
  character of its line instead of the left margin; **Hanging indent** adds 0, 2, 4 or 8 more
  columns to continuation lines. Both are line decorations over CodeMirror's `lineWrapping`.
- Inline color previews: in CSS, SCSS, Less, HTML, JavaScript, TypeScript and JSON files a small
  swatch is drawn before each hex color (`#rgb …

## Editing files in the Files pane — Key bindings

Source: specs/file-editor.md § Key bindings

CodeMirror's default key map (undo/redo, line moves and copies, ⌘D select next occurrence, ⌘L
select line, ⌘G / ⇧⌘G, ⌥⌘G go to line, fold ⌥⌘[ / ⌥⌘]) plus these editor bindings, chosen to be
familiar to users of native Mac code editors:

| Keys | Command |
|---|---|
| ⌃⌘E | Select all occurrences of the selection |
| ⌃G / ⌥⌘G | Go to line / column (`line`, `line:col`, or `+N`/`-N` relative) |
| ⇧⌥O | Go to symbol (outline jump) |
| ⌃/ | Toggle line comment |
| ⌥⌘/ | Toggle block comment |
| ⌥⌘F | Find and replace (focuses the replace field) |
| ⌘E | Use the selection for find |
| ⇧⌥I | A cursor at the end of every selected line |
| ⌃⌘M | Select inside the enclosing brackets (again: the next pair out) |
| ⌃\ / ⌃\| | Next / previous uncommitted change (git gutter) |
| ⌃⌥↑ / ⌃⌥↓ | Add a cursor on the line above / below |
| ⌥-drag | Rectangular (column) selection |
| ⌃Space | Show completions (language server) |
| F12 | Go to definition |
| ⇧F12 | Find references |
| F2 | Rename symbol |
| ⌘. | Code actions (quick fixes and refactorings) |
| ⇧⌥F | Format document |
| F8 / ⇧F8 | Next / previous problem |
| ⇧⌘M | Problems panel |
| Tab / ⌘→ / Escape | Accept ghost text / accept its next word / dismiss it |

The window handles its own shortcuts at capture time, before the editor sees the key, so these
editor keys are not bound because the app already uses them: ⌘/ (Keyboard Shortcuts; line comment
is ⌃/), ⇧⌘L (Switch Theme; select all occurrences is ⌃⌘E), ⌘[ / ⌘] (Back / Forward; indent is Tab
/ ⇧Tab), ⌥⌘↑ / ⌥⌘↓ (previous / next prompt; add cursors with ⌃⌥↑ / ⌃⌥↓), ⌃M (model menu; jump
to the matching bracket stays on CodeMirror's ⇧⌘\\) and ⌃T (thought level). ⌘F, ⌘G and ⇧⌘G are
also taken by the window, so the editor opens its own find panel from its container's key handler.

## Editing files in the Files pane — Find and replace

Source: specs/file-editor.md § Find and replace

⌘F opens an Orvlet-styled panel at the top of the editor (a CodeMirror `createPanel`, built with
Orvlet's input, button and `:focus-visible` ring styles) with a find field, a collapsible replace row
(collapsed on ⌘F to save vertical space in narrow side panes, expanded with the toggle button or
opened and focused directly by ⌥⌘F), the match count, previous / next (Enter, ⇧Enter, ⌘G / ⇧⌘G)
and toggles for **Match case**, **Regular expression**, **Whole word** and **In selection**. The
panel wraps cleanly in narrow panes with no horizontal overflow, stays synchronized when external
commands such as **Use selection for find** (⌘E) update the query, disables **In selection** when
nothing is selected (and not already scoped), and disables **Replace** / **Replace all** when the
query is empty or invalid. In selection limits matches to the selection ranges that were current
when the toggle was switched on (mapped through later edits). **Replace** replaces the current
match, **Replace all** replaces every match (in the selection when that toggle is on) as one undoable
change. An invalid regular expression shows "Invalid regular expression" and matches nothing.
Escape closes the panel and returns focus to the text.

## Editing files in the Files pane — Go to line / column and symbol outline

Source: specs/file-editor.md § Go to line / column and symbol outline

- **Go to line / column** (⌃G, ⌥⌘G, Actions → **Go to line…**, or clicking `Ln X, Col Y` in the
  status bar) opens an Orvlet-styled bottom panel accepting `line`, `line:col`, `:line`, `:line:col`,
  and relative offsets (`+N` / `-N` from the current line). Values outside the document bounds clamp
  cleanly to valid positions or report the valid range `1–N`. Submitting centers the target line and
  returns focus to the editor; Escape closes it without moving the cursor.
- **Go to symbol** (⇧⌥O, Actions → **Go to symbol…**, or the status bar **Outline** button) opens a
  filterable, keyboard-navigable symbol jump list (up to 500 symbols, stale-request guarded):
  1. When an attached language server advertises `documentSymbolProvider`, the editor queries
     `textDocument/documentSymbol` (handling both hierarchical `DocumentSymbol[]` and flat
     `SymbolInformation[]`).
  2. Otherwise, for files with a bundled Tree-sitter grammar, the editor queries the shared
     Tree-sitter worker via its validated `symbols` request/response (`treeSitterProtocol.ts`),
     working even without an LSP server or in an untrusted folder.
  3. For Markdown files (`.md` / `.markdown`), it parses headings (`#`–`######`, ignoring fenced
     code blocks).
  Choosing a symbol jumps to its line and column and focuses the editor.

## Editing files in the Files pane — Whitespace visibility

Source: specs/file-editor.md § Whitespace visibility

Settings → Appearance → File editor → **Show whitespace** (`showWhitespace`, default off; normalized
without resetting older stored settings, and also toggleable directly from the editor Actions menu
and status bar) enables CodeMirror's `highlightWhitespace` and `highlightTrailingWhitespace`
extensions using subtle semantic tokens.

## Editing files in the Files pane — Git gutters

Source: specs/file-editor.md § Git gutters

- **Uncommitted changes** (Settings → Appearance → File editor → **Show uncommitted changes**, on
  by default): a thin bar in the gutter marks lines that differ from the last commit, from the
  existing Host hunk data (`IGitService.getDiffHunks`, unstaged and staged). Added lines, modified
  lines and the position of deleted lines have distinct bars. Staged hunks (index against `HEAD`) are
  mapped to working-tree lines through the unstaged hunks. Requests use the workspace's own git
  service, so a remote workspace asks its remote Host, keyed by `workspaceIdentity?.trim() ||
  workspacePath`. Hunks are requested when the file is loaded, saved or reloaded, never on a timer;
  a failure or a non-repository shows no bars and is not retried.
- **Blame** (Settings → Appearance → File editor → **Show blame**, off by default): a gutter with
  the short commit and author of each line (`IGitService.getBlame`, the same lazy ranges as the
  viewer's blame, `nextBlameRange`), with the full detail as the gutter's tooltip. Uncommitted
  lines show "Not committed". A failure shows "Blame unavailable" once and is not retried.
  - **Heatmap**: each blame label is tinted by how recent the line's last change is, from the
    brand token (`color-mix` of `--color-brand`): strongest within a week (and uncommitted lines),
    then within a month, six months and two years; older lines are untinted (`blameAgeLevel`,
    absolute ages, so a tint never changes as more ranges load; `data-blame-age` 0  …

## Editing files in the Files pane — Vim mode

Source: specs/file-editor.md § Vim mode

Settings → Appearance → File editor → **Vim mode** (off by default) turns on `@replit/codemirror-vim`
(MIT) for every file editor. It covers normal, insert, visual and command-line modes. Ex commands
are wired to the editor: `:w` saves (the normal Save, with its hash precondition and conflict
prompt), `:q` closes the editor's tab and is refused with "No write since last change (add ! to
override)" while there are unsaved changes, `:q!` discards the draft and closes the tab, `:wq` and
`:x` save and close only when the save succeeded. The current mode (NORMAL, INSERT, VISUAL,
REPLACE) is a badge in the editor toolbar, messages such as the `:q` refusal appear in the
editor's status row, and the ex command line opens at the bottom of the editor. The package's own
status panel is not used, because it fails when Vim mode is switched on in an open editor. With
Vim mode off, none of this is loaded.

## Editing files in the Files pane — Language intelligence

Source: specs/file-editor.md § Language intelligence

When a language server handles the file's extension (`specs/lsp.md`, "Editor language servers"),
the editor connects to it through the Local Host with `@codemirror/lsp-client` (MIT, pinned). One
`LSPClient` per (workspace key, server) is shared by the window's editors
(`codemirror/languageServerClients.ts`, reference-counted; the last editor to close releases the
connection). Only local workspaces are served; a remote workspace's editor shows "Language servers
run only for local projects." in its status row once. Servers run project code, so they start
  only in a folder trusted for automation (`specs/lsp.md`, "Folder trust"); in an untrusted or
  undecided folder the toolbar shows the reason and **Trust this folder and start language
  servers**, which records the decision (as the folder trust prompt does) and connects. Settings → Appearance → File editor →
**Language servers** (on by default) turns the whole feature off for every editor.

- **Status.** The toolbar shows the server name ("typescript-language-server") while connected,
  "No language server for .rs files" with **Set up…** (opens Settings → Language servers) when none
  handles the extension but a built-in would, and "The language server stopped." after an exit.
- **Completion** from the server as you type and with ⌃Space, merged with CodeMirror's own
  completion UI; **signature help** while typing arguments (⇧⌘Space shows it again, ⇧⌘↑ / ⇧⌘↓
  switch signatures); **hover** tooltips (Markdown rendered by the client, with HTML sanitized: only
  a fixed set of formatting tags survive, no attributes except `class` on `code`/`pre`, no links'
  `javascript:`/`data:` URLs, no images).
- **Go to definition** (F12): in the same file the cursor moves; in another file of the
  workspace the file opens in the editor at that line and column (`openFile(path, line, column?)`).
  When the server returns multiple definitions, a keyboard-navigable definitions panel opens below
  the text so the user can choose which target to jump to. **Find references** (⇧F12) opens a
  references panel below the text (path, line and the line's text, keyboard-navigable, Escape
  closes it); entries in other files open the same way. Async definition, references, code-action
  and rename callbacks verify the view is still connected before mutating editor state. **Format
  document** (⇧⌥F) applies the server's edits as one undoable change.
- **Trust banner.** In an untrusted folder …

## Editing files in the Files pane — AI completions (ghost text)

Source: specs/file-editor.md § AI completions (ghost text)

Settings → Appearance → File editor → **AI completions** (off by default). The details, including
the model path, are in `specs/inline-tab-completion.md`. In short: after a pause in typing
(**Completion delay**, 100–2,000 ms, default 350 ms) the editor asks the Local Host for a
completion of the code at the cursor from the user's current model; the suggestion appears as grey
ghost text (one or more lines, indented like the code), **Tab** accepts it, ⌘→ accepts the next
word, Escape or any other edit dismisses it. The toolbar shows which provider and model receive the
code while completions are on.

## Editing files in the Files pane — Minimap

Source: specs/file-editor.md § Minimap

Settings → Appearance → File editor → **Show minimap** (off by default) draws an overview of the
whole file in a narrow column (80 CSS pixels) at the editor's right edge
(`codemirror/minimap.ts`, an original implementation on a `<canvas>`):

## Editing files in the Files pane — Edit with model

Source: specs/file-editor.md § Edit with model

The toolbar's **Edit with model…** and ⌘K / Ctrl+K open an inline edit panel for the selection (or
the current line): an instruction, a model-proposed replacement shown as a diff, Accept or Reject.
See `specs/inline-prompt-editing.md`.

## Editing files in the Files pane — Verification

Source: specs/file-editor.md § Verification

- `packages/services/test/workspaceTextFileEdit.test.ts`: read/write round trip, hash precondition
  and conflict with the current content, deleted file, overwrite, containment (outside path,
  symbolic link escaping the root, `.git`), binary and invalid UTF-8 refusal, size limit,
  permission bits preserved, no temporary file left behind.
- `packages/ui/test/fileEditor.test.ts`: line-ending detection and application, dirty state, find
  matching, indentation helpers, draft store keying.
- `packages/ui/test/treeSitterEngine.test.ts`: the real grammar WASMs and upstream queries load in
  `web-tree-sitter`; JavaScript, TypeScript, CSS, JSON and Python highlight spans; HTML with
  `<script>` and `<style>` produces JavaScript and CSS spans through injections; incremental edits
  give the same spans as a fresh parse; a wrong length asks for a resync; fold ranges; no bundled
  grammar exports `EM_ASM`/`EM_JS` code; the protocol validators reject malformed messages.
- `packages/ui/test/codeEditorExtensions.test.ts` (jsdom, real CodeMirror): select next / select
  all occurrences then typing is one undo step; rectangular selection commands; Vim `:w`, `:q`
  (refused while dirty), `:q!`, `:wq` call the editor's save and close handlers; the uncommitted
  and blame gutter data (hunk classification, staged-to-working-tree mapping, markers moving with
  edits, heatmap age levels and tints, the author velocity tooltip); color literal detection; wrap-to-indent decorations; find panel regex  …

## Editing files in the Files pane — Indentation setting (row 2684)

Source: specs/file-editor.md § Indentation setting (row 2684)

Settings → Appearance → File editor → **Indentation** chooses what Tab and automatic indentation insert: Auto (the file's own detected indentation, the default), Tabs, or 2, 4 or 8 spaces. An unknown stored value falls back to Auto and leaves every other file-editor setting unchanged. Together with Auto save, Wrap long lines and Hanging indent this covers the file pane's autosave, indent and word-wrap settings.

## File mention modes: path only, contents, summary — Behavior

Source: specs/file-mention-modes.md § Behavior

- Setting `fileMentionDefaultMode` (Settings > Composer, `path` by default; invalid values fall back to `path`) is the mode a newly inserted mention starts in. Older settings files without it behave as before.
- The mode is stored in the chip (`data.fileMode`, serialised with the editor state) and in its canonical markdown. A bar under the composer text lists each file mention with Path only / Contents / Summary buttons (the active one is pressed), the cost of every choice, and a line naming the model whose tokenizer counted.
- **Token cost (row 2781).** The composer reads each mention's sized text once: the path link, the file text (bounded to 30,000 characters, truncated and marked) and, once written, the summary text. It asks the Orvlet Engine `/tokenize` with the selected model and shows `N tokens`. The local path is used only when the model selected in the composer is exactly the model the Engine has loaded; for any other model (a cloud model, or no local model) there is no tokenizer to ask, so the four-characters-per-token estimate (`estimateFileMentionTokens`) is shown labelled `(estimate)`. Nothing claims a tokenizer count that was not measured.
- **Summary (row 2781).** Choosing Summary asks the selected local model (Engine `/chat/completions`, temperature 0, no thinking, at most 320 tokens) for a summary of the bounded file text, through `IPlatformService.engineFileMention`; the endpoint and token stay in Main. The answer is parsed (code fences and a "Summary:" pref …

## Files folder (ledger row 2517) — Where the user sees it

Source: specs/files-folder.md § Where the user sees it

- **Settings → Files folder** (`settings/FilesFolderSection.tsx`, section id `filesFolder`): the
  resolved absolute location, **Choose folder…** (the native directory picker writes the setting),
  **Use default**, **Open in Finder**, **Refresh**, and the folder's files listed in place with
  size, modified time, **Open** and **Reveal**. An empty folder has its own message.
- **Side panel landing → Files folder** (`app-shell/WorkbenchToolsLanding.tsx`): the first five
  files with "and N more"; a file opens in the side pane's code viewer, and **Open folder** reveals
  the folder. This is the same folder Settings chooses.
- **Outputs → Save to Files folder** (`deliverables/TaskOutputsDialog.tsx`): the agent's generated
  outputs of the open task are written into a task-named subfolder of the chosen Files folder
  through the existing `ITaskOutputService.saveTaskOutputsToFolder` path (the ordinary **Save to
  folder…** picker stays). The toast names the folder and offers **Reveal in Finder**.

## Forked subagents — Opt-in

Source: specs/forked-subagents.md § Opt-in

- A profile's front matter `fork: true` makes it a fork profile (`AgentProfile.fork`). Profiles
  without the key are unchanged, and the Agent tool has no fork parameter.
- **The built-in `fork` agent type.** Besides `general-purpose` and `Explore`, every task offers a
  built-in profile named `fork` (`FORK_AGENT_TYPE`, `createBuiltInForkAgentProfile`): `fork: true`,
  `background: true`, every tool the ordinary subagent ceiling allows (`tools: ["*"]`), no prompt of
  its own and no model of its own. The model hands a side task to it with
  `Agent({ subagent_type: "fork", prompt, description })`: the child starts with the task's whole
  conversation and its prompt cache (sections 1 to 4), runs in the background, and its final message
  comes back to the parent as the ordinary background completion notification
  (`formatLocalAgentTaskNotification`). The child's working steps (its tool calls and results) stay
  in the child's own session and never enter the parent's conversation; only that final message
  does. The subagent role default model (Settings → Models → Roles) is not applied to it, because
  another model would make it start fresh; it always runs on the parent's model. A user, plugin or
  trusted project profile named `fork` replaces the built-in one, as for the other built-ins. The
  Agent tool's description says that this type, unlike the others, does not need a self-contained
  prompt.
- **User profiles** (`<storage root>/agents/*.md`) and plugin profiles, which t …

## Forked subagents — 4. The prompt cache key

Source: specs/forked-subagents.md § 4. The prompt cache key

- On a provider whose runtime takes a key that names a cache partition (`promptCacheKeyMode:
  "prompt_cache_key"`, `specs/provider-neutral-models.md` "Prompt cache keys"), a fork child's agent
  steps and compactions carry the **parent's** key: the fork's family scope is the parent's prompt
  cache scope (`promptCacheScopeFor(parent session, parent cache generation)`, captured when the
  fork launches), and the family key is derived from it exactly as the parent's session key is. The
  child's first request therefore carries the same key and the same prefix as the parent's last.
- On a provider whose key picks a slot or a session (`llama-cpp-slot`, `mtplx-session-header`) the
  child keeps its own session key, as every subagent does (`selectPromptCacheKey` uses a family key
  only for `prompt_cache_key`). Sharing the parent's slot would make the child and the parent wait
  for, and overwrite, one another's slot state.
- Other purposes (titles, memory extraction) keep their own keys, as for every session. Providers
  without a key mode send no key.
- This replaces the sibling family key (`<parent>\u0000subagent\u0000<agent type>`) for fork
  children only; ordinary subagents keep it.
- A `/reset-cache` of the parent after the fork does not change a running child's key.

## Git rules for agent commands

Source: specs/git-agent-policy.md § Git rules for agent commands

Rows 1865 (force-push setting) and 1812 (co-author trailer hook). Extends rows 938 (Branch prefix
setting) and 935 (Commit and pull request instructions); settings live next to them in
Settings → Git (`gitWorkflow`, `packages/shared/src/git-workflow-settings.ts`).

## Git rules for agent commands — Verification

Source: specs/git-agent-policy.md § Verification

- `apps/orvlet-cli/packages/core/test/git-force-push-policy.row1865.test.ts`: command detection
  (flags, clusters, refspecs, wrappers, nested shells, pipelines, unparseable text), policy off/on,
  tool coverage, and an end-to-end admission refusal before approval.
- `apps/orvlet-cli/packages/core/test/managed-git-hooks.row1812.test.ts`: the environment overlay,
  and real `git commit` runs in a temporary repository: the trailer is added, not duplicated, an
  existing repository hook still runs, a `core.hooksPath` hook still runs, off adds nothing.
- `packages/shared/test/git-agent-policy.test.ts`: settings schema tolerance and resolution.
- `packages/ui/test/gitAgentRulesSettings.rows1865-1812.test.ts`: the Settings → Git controls.

## Background Git fetch — Setting

Source: specs/git-auto-fetch.md § Setting

**Settings → Git → Fetch remotes in the background**: Off, or every 5, 15, 30 or 60 minutes. Stored as
`gitWorkflow.autoFetchMinutes` (`0` or absent is Off). The default is Off because a fetch contacts the remote, and
Orvlet adds no network traffic the user did not choose. There is no separate "background profile" in Orvlet; this
setting is where the interval comes from. An invalid stored value reads as Off.

## `orvlet git`: open Git workbench views from the terminal — Handoff

Source: specs/git-cli-open.md § Handoff

The request goes to the running app over the existing local MCP bridge used by `orvlet send`
(`specs/mcp-server-mode.md`): the token-authenticated Unix socket that exists only while
**Settings → MCP → Use Orvlet from other apps** is on. When it is off or the app is not running the
command says so and exits 1; it never starts the app, never queues and never retries.

## Git graph history, commit changes, commit and push — Behavior and ownership

Source: specs/git-graph-history.md § Behavior and ownership

**Commit changes.** The expanded detail has **Show changes**. It asks the workspace's Host for the
commit's diff against its first parent (`IGitService.getRevisionReviewDiff` with the commit hash as
the target, the same read-only `rev-parse`/`diff` path `/review <commit>` uses; nothing is fetched
or written) and lists each changed file with its kind, added and removed line counts and its
unified diff. Binary files show "Binary file" instead of a diff. A diff larger than the review
limit says that later files were left out. A failed read shows the error in place; selecting
another commit discards a result that arrives late. The detail component receives the loader from
the dialog, which binds it to the dialog's `gitService`.

## GitHub pull-request webhook review trigger — Production admission and restart boundary

Source: specs/github-webhook-review-trigger.md § Production admission and restart boundary

The existing loopback listener exposes `/automations/<id>/github-pull-request`; a bearer `/run` request never admits a signed GitHub event. Ingress verifies the exact bytes before decoding, requires JSON and the expected repository, and retains only the bounded validated public fields. The webhook target's serialized owner handles both ingress persistence and one pending-item drain per scheduler sync. The existing automation event-state JSON stores the pending records, dedup IDs and a monotonic queue revision; conditional writes reject a stale revision or edited/disabled trigger. No second accepted queue or database migration is introduced. A successful ingress response means persistence completed; it does not claim a model ran. Secret-resolution and persistence feedback rechecks the live entry and current canonical automation after asynchronous work; a retired or replaced owner cannot publish an error or clear a replacement's error. Diagnostic writes carry a captured automation and queue revision from that same receiver entry through the existing event monitor and repository port. The repository snapshots the canonical workspace key, exact saved workspace path/identity, normalized trigger and webhook revision before awaiting storage readiness. After that final await it checks the original entry's live ownership and immediately performs one synchronous conditional SQL update, with no intervening await. The update requires the same enabled active local automation, workspace ke …

## GitHub pull request loop — Viewing a link without cloning (row 2625)

Source: specs/github.md § Viewing a link without cloning (row 2625)

**Check out pull or merge request…** (command palette, Git pane **Check out PR…**) also has **View without
cloning**, enabled when the field holds a GitHub `https://<host>/<owner>/<repo>/pull/<n>` or `/issues/<n>` URL
(`parseGitHubItemUrl`; a trailing `/files`, query or fragment is ignored). It works for any repository, not
only the project's remote, and never clones, fetches or creates a worktree.

## GitHub pull request loop — Remove agent credits when merging (row 3050)

Source: specs/github.md § Remove agent credits when merging (row 3050)

Setting **Remove agent credits when merging** (`gitWorkflow.removeAgentCreditsOnMerge`, Settings → Git, off by default) and the merge dialogs' **Remove agent credits from the commit message** checkbox (remembered per project in browser storage, which overrides the setting) make a GitHub merge or squash send an explicit commit message with recognized agent credits removed.

## Global dictation shortcut (dictate into any app) — Goal

Source: specs/global-transcription-hotkey.md § Goal

A system-wide shortcut dictates into whatever app is in front: press it, speak, press it again, and
the text appears where the cursor is. Speech is recognized on this Mac with the transcription engine
chosen in Settings → Voice, exactly as for the composer (`specs/voice-input.md`): Apple's on-device
recognizer, the Orvlet Engine, or local Whisper with Silero VAD
(`specs/voice-silero-whisper-v153-row1124.md`). Nothing leaves the Mac, and the transcript goes to no
model, task, log or other app's model context: only into the app the user dictated into, or the
clipboard. Off by default. Replaces the earlier planned "Global Audio Transcription & Streaming
Sessions" design, whose simulated implementation was removed on 2026-09-29.

## Global dictation shortcut (dictate into any app) — Settings

Source: specs/global-transcription-hotkey.md § Settings

Settings → Voice → **Dictate into any app** (desktop, macOS only):

- `globalDictationShortcutEnabled` (default `false`) and `globalDictationShortcut` (an Electron
  accelerator, default `CmdOrCtrl+Alt+'`). Registered with the same global shortcut registration as
  Quick Entry and the voice mode shortcut (`createQuickEntryShortcutRegistration`): suspended while
  a shortcut is being recorded, and a shortcut macOS or another app already owns is reported as
  unavailable ("That shortcut is in use").
- When enabled, the setting includes a recorder for changing the accelerator. It rejects invalid
  combinations and conflicts with Orvlet window shortcuts or another enabled global shortcut before
  saving. Main reports whether this exact shortcut is registered, in use, invalid or unsupported on
  this platform.
- The section explains: "Press <shortcut> anywhere to start dictating, again to stop, or Esc to
  cancel. The text is typed into the text field you were in when Orvlet may control this Mac
  (Accessibility, granted in Computer Use); otherwise it is copied so you can paste it with ⌘V."

## Global dictation shortcut (dictate into any app) — Owner and order

Source: specs/global-transcription-hotkey.md § Owner and order

1. First press: `controller.start(GLOBAL_DICTATION_OWNER)` with the usual preferences (language,
   punctuation, dictionary, microphone, engine). A refusal is shown as a notification with the
   helper's message (for example "Microphone access is needed …") — the microphone permission is
   never requested from here; the macOS prompt can only come from Settings → Voice.
   The microphone indicator shows "Dictation". At the same press Main notes the app in front
   (`frontmostAppForDictation`, the Computer Use helper's `frontmostWindow`, which needs no
   permission): the text may only be typed into that app.
2. Second press (or the ten-minute limit): `controller.stop(...)`. A press while startup or result
   delivery is in progress is ignored; no second global dictation session starts before delivery
   settles.
3. **Esc cancels.** While the dictation listens, Main registers Esc as a system-wide shortcut
   (`globalShortcut`, released as soon as the dictation stops, is cancelled or fails; if Esc cannot
   be registered, only the second press ends it). Esc cancels the helper's session: the recording
   is dropped and nothing is typed, copied or reported.
4. On `ended` with text: the text is delivered (below). A cancelled or empty session delivers
   nothing ("Nothing was heard."). An `error` ends it with the error's message as a notification
   and delivers nothing, the partial text included: a lost microphone (helper protocol 5,
   `audio_device_lost`: "The microphone was dis …

## Global dictation shortcut (dictate into any app) — Delivery

Source: specs/global-transcription-hotkey.md § Delivery

- `permissions` is a **preflight** (`AXIsProcessTrusted`): it never shows a prompt.
- When Accessibility is granted, `frontmostWindow` names the app in front. If it is Orvlet itself,
  or an app Computer Use never touches (password managers, Keychain Access and the rest of the
  forbidden list), nothing is typed. Nothing is typed either when it is not the app that was in
  front at the first press (the user switched apps while speaking).
- **Only into a focused text field.** `focusedTextInput { app: "pid:<pid>" }` (Computer Use helper
  protocol 5, Main only, Accessibility read only; it never focuses, clicks or types) classifies the
  app's focused element: `editable` (an enabled text field, text area, combo box or search field
  with a text selection or a settable value, or a web or custom editor that keeps a text selection
  and lets it or its value be set), `secure` (a password field) or `none` (nothing focused, a list,
  a canvas, a button…). Only `editable` is typed into; elsewhere typed characters could act as
  shortcuts. A password field is never typed into.
- Then `insertFocusedText { app: "pid:<pid>", text }` (Computer Use helper, Main only, additive to
  protocol 5) puts the text into the focused element (at most 10,000 characters). Line breaks become
  spaces, so dictation never presses Return in the app in front.
  1. It measures the element first: its character count (`AXNumberOfCharacters`, or the length of
     its value) and its selected range, in UTF-16 unit …

## Global dictation shortcut (dictate into any app) — Verification

Source: specs/global-transcription-hotkey.md § Verification

Real app, two apps (`tests/fixtures/global-dictation-two-apps-real-app.row335.mjs`, macOS, run
deliberately through the exclusive lane because it brings other apps to the front): the source-built
desktop app on a disposable home with the shortcut turned on, Settings → Voice on Local Whisper with
Silero VAD, the bundled Orvlet Engine, and `say` recordings fed through the voice test mode with
`ORVLET_VOICE_TEST_DICTATION_TYPING=1` (never the microphone). The shortcut and Esc are pressed as
system-wide key events (`global-dictation-keys.row335.py`, CoreGraphics; the running terminal's
Accessibility permission, never asked for). The run checks: the transcript is typed into a TextEdit
document and into a Script Editor document at the cursor, read back through the Accessibility API;
switching to the other app while speaking copies instead (`app_changed`) and leaves the first
document unchanged; Esc while listening types and copies nothing; a second launch with
`ORVLET_VOICE_TEST_MICROPHONE=denied` refuses the first press with a notification and starts no
session and no helper. Clipboard contents are restored afterwards.

## Direct editable Google Docs and Slides export (ledger row 1577) — Host wiring (this change)

Source: specs/google-docs-slides-export.md § Host wiring (this change)

- **Own OAuth client, no vendor app.** The user enters the client ID and client secret of their own
  Google Cloud OAuth client of type "Desktop app" (same rule as `specs/account-connectors.md`). The
  secret is stored in the Host credential file under `google-workspace:client-secret`, the refresh
  token under `google-workspace:refresh-token`; both namespaces are refused by the renderer's
  credential service. Orvlet ships only the public endpoint and scope names.
- **One scope.** `https://www.googleapis.com/auth/drive.file` only: Orvlet can see and edit just the
  files it creates (or the user opens with it). It cannot read the rest of Drive. With this scope a
  destination folder must be one the app created or was given; a folder Google hides answers 404 and
  the export fails with nothing created. No destination means My Drive.
- **Consent before contact.** **Sign in...** first shows, without contacting anything: the client ID,
  the authorization endpoint, the scope in plain English, the loopback redirect address and what the
  account will be allowed to do. Only **Continue in browser** starts the sign-in; **Cancel** makes no
  request. The flow is the authorization code with PKCE (S256) and a random `state` through the
  system browser and a one-time listener on `127.0.0.1` (ephemeral port, `/callback`, 10 minutes, one
  code). The signed-in identity is read from Drive `about.get` and stored with the refresh token. A
  `state` mismatch, an error answer, an answer withou …

## Edit an existing Google Doc, Sheet or Slides file in place (ledger row 1657) — Google Picker (grants `drive.file` access to an existing file)

Source: specs/google-workspace-in-place-edit.md § Google Picker (grants `drive.file` access to an existing file)

- Settings -> Connectors -> Google Docs and Slides takes the user's own **Cloud project number**
  (the Picker `appId`) and **browser API key** (the Picker developer key) from the same Google Cloud
  project as their OAuth client. The key is kept in the Host credential file under
  `google-workspace:picker-developer-key` (refused to the renderer like the other Google secrets);
  the project number is in the settings file. Orvlet has no developer key of its own.
- **Pick from Google Drive** (composer menu) asks the Host to start a one-time page on `127.0.0.1`
  (random port, random 32-byte path, served once, `no-store`, 10 minutes). The page loads Google's
  Picker script from `https://apis.google.com/js/api.js` with the saved sign-in's current
  `drive.file` access token, the developer key and the `appId`, and shows only Docs, Sheets and
  Slides. The UI opens the page in the system browser. When the user picks a file, the page posts
  the picked ids to the same listener with the one-time `state`; Google grants `drive.file` access
  to the picked file, and the Host records `{fileId, kind, name}` (newest 20) in the settings file.
  A wrong `state`, another path or host, or a second load is refused. Cancel or timeout records
  nothing. The access token is never put in a URL.
- **Test seam.** With `ORVLET_GOOGLE_WORKSPACE_TEST_API_BASE_URL`, the Picker script comes from
  `{base}/picker/api.js` and the Host asks `{base}/picker/open?page=…` to load the page and pick
  (no system  …

## Graph memory core and its benchmarks (rows 2958, 2967, 2970; core for rows 2960 to 2971) — Local Host surface (`packages/services/src/graph-memory`, Settings → Memory → Graph)

Source: specs/graph-memory.md § Local Host surface (`packages/services/src/graph-memory`, Settings → Memory → Graph)

`IGraphMemoryService` (channel `graphMemory`) persists one private JSON snapshot per project under
`<data root>/graph-memory/<slug>-<hash>.json` through the shared atomic `createJsonFileStore`. It offers `getGraph`,
`ingestWorkspace`, `recordFact` (the model write path: asks for verification, is stored unverified and `downgraded`),
`forgetFact` (verified evidence needs `allowVerified`), `runBenchmarks` and `lastBenchmarks`. Settings → Memory → Graph
shows every node's kind, label, source, source revision, observed time, confidence and verification, the typed edges,
the ingest and record-fact actions and the benchmark results. The renderer reaches it through
`useOptionalBaseWorkspaceServices().graphMemoryService`; no I/O in the renderer.

## Guided study, flashcard decks and learning plans — Learner calibration

Source: specs/guided-study.md § Learner calibration

The learner sets it in Settings → Personalization → **Study calibration**:

## Guided study, flashcard decks and learning plans — Acceptance (row 1473)

Source: specs/guided-study.md § Acceptance (row 1473)

- Shared and service tests: calibration bounds and normalization, the private file and its mode,
  persistence across a new Host instance, invalid and unreadable files preserved, the Study prompt with
  and without calibration, the prompt limit with the oldest corrections left out, corrections and reset
  re-sent only to open Study tasks, a task switched away from Study no longer refreshed.
- Lesson tests: parser accepts the fixture and the Study example and refuses each invalid shape with its
  path. Right/wrong branches, the easier-step offer, hints one at a time, reveal only after all hints,
  settled steps immutable, finish tally, restart and hostile stored state. The real answer block with no
  network or form.
- Real Electron (isolated profile, scripted loopback model): calibrate in Settings, switch a task with
  history to Study and check that the next model request carries the Study section and calibration with
  the earlier turns kept. A correction reaches the open task's next request. Restart, then check that the
  calibration and the task's style are kept. Walk the synthetic lesson through wrong, hint, easier step,
  right and reveal, then switch back to Default with the conversation kept.
- The task menu's Output style trigger carries `data-output-style` (the effective style) and
  `data-output-style-loaded`. The second is `"false"` until this task's stored style has been read, so
  `data-output-style="default"` before that is only a placeholder. A reply that arri …

## Hardware keypad — Behavior

Source: specs/hardware-keypad-adapter.md § Behavior

- **Where:** Settings → General → **Hardware keypad** (desktop, macOS). A switch (off by default)
  and, while on, one row per action with **Set key** (press the keypad key; Escape cancels) and
  **Clear**. Rows show why a key is not active ("Another app or macOS already uses this key", bound to
  another action, not usable).
- **Keys:** Electron accelerators accepted by the Quick Entry rules: F-keys alone (F1–F24), or a
  key with ⌘/⌃/⌥; the macOS system shortcuts Quick Entry refuses are refused here too. One key per
  action and one action per key; invalid or duplicate entries are skipped.
- **Actions** (`@orvlet/shared/hardware-keypad`):
  | Action | What it does |
  | --- | --- |
  | Show Orvlet | brings the front main window forward (creates one if none) |
  | New task | the File ▸ New Task command in the front main window |
  | Quick Entry | toggles the Quick Entry panel (`specs/desktop-windows.md`) |
  | Next task needing attention | shows Orvlet and runs `nextAttentionTask` |
  | Approve / Deny the shown request | runs `approvePendingRequest` / `denyPendingRequest` **only when an Orvlet main window is already focused**, exactly like the keyboard shortcut; from another app the key only shows Orvlet on the waiting task (`nextAttentionTask`), so nothing is approved unseen; while the panel is still in its arming delay after that (or any other) activation the command is consumed without answering (`specs/tool-approvals.md`, "Keyboard arming after focus changes") |
  | Togg …

## Hashline edits: line anchors that survive drift — Setting

Source: specs/hashline-edits.md § Setting

Hashline edits are per model: Settings → Models → a model → **Edit format**, `Replace text (Edit)`
(default) or `Line anchors (HashlineEdit)`. It is stored as the model property `editFormat:
"hashline"` next to the prompt size (`packages/shared/src/model-config.ts`), merged from
recommended, provider and personal model rules like the other properties, and is absent by default.
No model family turns it on automatically: whether a model benefits depends on the model and its
quantization, so the user decides.

## Headless CLI: `orvlet exec`, `orvlet review`, MCP configuration and `orvlet send` — MCP configuration

Source: specs/headless-cli.md § MCP configuration

- **Files.** User scope (the default): `~/.orvlet/cli/config.json`, key `mcp.servers`. Project
  scope: `<cwd>/.orvlet/config.json`, key `mcp.servers`. These are the files Settings → MCP and the
  agent runtime read (`packages/desktop/src/main/mcpUserDirectory/`). When the `.orvlet` file of a
  scope has no servers, the app reads `.agents/mcp.json` of that scope instead; `list` and `get`
  show that effective view and say which file each server comes from. `add` always writes the
  `.orvlet` file; when that makes `.agents/mcp.json` servers of the same scope stop being read, it
  names them on standard error.
- **Project scope requires folder trust.** `--scope project` writes, removes or logs in only when
  the folder (key `workspaceIdentity?.trim() || workspacePath`, here the resolved `--cwd`) is
  recorded as trusted in `~/.orvlet/cli/folder-trust.json` (`specs/tool-approvals.md`, "Folder
  trust"). Otherwise: "This folder is not trusted. Open it in Orvlet and choose Trust, then try
  again." and exit code 1. Reading (`list`, `get`) needs no trust.
- **Validation.** Names match `^[A-Za-z0-9_-]{1,64}$`. The new entry is validated with the agent's
  configuration schema (`OrvletConfigFileSchema`) before anything is written. `add` refuses an
  existing name ("A server named “x” already exists in … Remove it first."). A URL must be `http:`
  or `https:`. `--env` is only for command servers and `--header` only for URL servers.
- **Writes.** Read, change one key, write through a t …

## Headless CLI: `orvlet exec`, `orvlet review`, MCP configuration and `orvlet send` — MCP setup wizard

Source: specs/headless-cli.md § MCP setup wizard

Row 2672. `/mcp add` (no arguments) in the terminal agent starts a guided wizard, one answer per step in the
composer input: server name, transport (`stdio`, `http`, `sse`), command with arguments or URL, scope
(`user` or `project`; `project` is refused while the folder is not trusted), optional environment variables
(command servers) or headers (URL servers), then a review of the exact entry and a `yes` to write. Env and
header values are secrets: their steps use the masked input, the answers are sent as `/mcp wizard-secret`
(transcript shows `<redacted>`, kept out of input history) and the review shows `KEY = ****`. `cancel` at
any step, `Esc`, or anything but `yes` at the review writes nothing. The wizard is a pure state machine
(`mcp-config/wizard.ts`); the write runs `orvlet mcp add` code (`runMcpConfigCommand`), so parsing,
validation, trust and duplicate checks are identical to the command line.
Tests: `apps/orvlet-cli/packages/cli/test/mcp-wizard-row2672.test.ts`.
Executed: that test (state machine, masking, write in an isolated HOME, duplicate refusal). Not run: a
real terminal session of the wizard.

## Headless CLI: `orvlet exec`, `orvlet review`, MCP configuration and `orvlet send` — `orvlet send`

Source: specs/headless-cli.md § `orvlet send`

- Posts `message` (or standard input with `-`, at most 20,000 characters, not empty) to an existing
  task open in the running app, through the MCP bridge (`specs/mcp-server-mode.md`, method
  `tasks.send`). The bridge rules apply unchanged: the app must be running with “Use Orvlet from
  other apps” on, the bridge file and socket must be private, and the user confirms the message in
  Orvlet before it is sent (“orvlet send” wants to send a message to “<task>”). The message is
  delivered like a composer message (the task's current mode, model and follow-up setting;
  CommandInbox ordering). A bridge client cannot answer approvals, change the mode or model, or stop
  the task.
- Refusals exit 1 with the bridge's message: app not running or switch off ("Orvlet is not running,
  or “Use Orvlet from other apps” is off (Settings → MCP). Nothing was done."), unsafe files, unknown
  task (`not_found`), the user declined or nobody answered within 50 seconds (`refused`), busy.
  Nothing is retried or queued for later.
- Success prints "Sent to <task-id>." (exit 0).

## Headless CLI: `orvlet exec`, `orvlet review`, MCP configuration and `orvlet send` — MCP setup wizard and multi-line paste in the terminal agent (row 2672)

Source: specs/headless-cli.md § MCP setup wizard and multi-line paste in the terminal agent (row 2672)

`/mcp-add` in the terminal agent (TUI) is a guided way to add a custom MCP server without remembering `orvlet mcp add`'s flags.
- **Four questions** in the TUI's own question panel: how the server runs (Command or Web address), its name, its command line or
  https address (the panel's Other: press `o`, type, Enter), and where to save it (User or Project). Cancel at any step adds nothing.
- **Same command.** The answers become `orvlet mcp add <name> --scope <scope> (--url <address> | -- <command> [args...])` and the host
  runs it (`addMcpServer` in `tui-command.ts` -> `runMcpConfigCommand`), so the name rule, URL validation, "already exists" and the
  project-trust rule are the CLI's. The result text is shown as a system line; the new server is used from the next session.
- **Never the model.** The wizard does not send anything to the model and logs no command line.
- **Paste mode.** Pasting several lines into the prompt keeps the lines in the editor (a very large paste becomes a sized
  placeholder, specs/tui-large-paste) and Enter submits the whole text as one message.
Code: `apps/orvlet-cli/packages/tui/src/app-mcp-add-wizard.ts`, `app-submit-controller.ts`, `types.ts`. Tests:
`tui/test/tui-mcp-add-wizard.row2672.test.tsx` (the real renderer and key presses; multi-line paste), `cli/test/mcp-add-wizard-host.row2672.test.ts`
(real config files, repeat refused, bad URL refused, untrusted project refused).
Limit: the wizard asks for command servers' arguments as one line (quo …

## Headless server, run API, sidecars, routines and runners — `orvlet attach`

Source: specs/headless-server.md § `orvlet attach`

A terminal client over the HTTP API (so it also works through an SSH tunnel). Without a run id it
lists runs. Attached, it prints the run's events as they arrive, sends each line typed as a message,
and answers a pending approval with `/allow <n>` (the option numbered in the prompt) or `/deny`;
`/cancel` cancels the turn and `/quit` detaches without closing the run. Runs started with `--new`
use the returned grant; attaching to another device's run needs an admin token.

## Headless server, run API, sidecars, routines and runners — The bot on an always-on host

Source: specs/headless-server.md § The bot on an always-on host

The user's bot (`specs/dots.md`) can keep working on a machine the user keeps on, such as a Mac mini
or a Linux server, through `orvlet serve` on that machine. Nothing is hosted: the machine is the
user's own, it reads its own `~/.orvlet/cli/dot.json` and uses its own provider configuration, and no
bot file, credential or provider setting is copied to it by Orvlet. The user sets the bot up there
(for a Mac that also runs the desktop app, Settings → Bot writes the same file; elsewhere the user
copies the file).

## Headless server, run API, sidecars, routines and runners — Verification

Source: specs/headless-server.md § Verification

- `tests/headless-server.test.ts`: real `orvlet serve` from the built bundle, real `orvlet acp`
  children, scripted model on 127.0.0.1, isolated HOME: health/OpenAPI, Host and Origin refusals,
  401 without or with a wrong token and the lockout, `view` cannot start, start a run, stream
  events, a Write approval answered through the API, a message queued and delivered, grants from
  another device refused, admin grant, cancel and close, the dashboard's CSP.
- `tests/headless-server-dashboard-browser.test.ts`: headless Chromium against the real dashboard
  and isolated scripted server: connect with a start-role device, start and follow a run, select the
  runtime's one-time approval, send a follow-up, keep the token and run grant in tab-only
  `sessionStorage`, render model markup as text, and make no request outside the server origin.
- `tests/headless-server-dashboard-admin-browser.test.ts`: the same headless browser against a server with a
  real sidecar: the Server panel lists it, shows its logs, an admin device restarts it (restart count rises),
  a start-role device is shown the server's refusal, and Close run ends a run.
- `tests/headless-server-attach-pty.test.ts`: a real PTY runs `orvlet attach --new`, selects only an
  approval option displayed by the runtime, follows a streamed response, sends a follow-up, and
  verifies `/quit` detaches without closing the server-owned run.
- `tests/headless-server-socket.test.ts`: the JSON-RPC socket (auth first, subscribe), `orv …

## Headless server, run API, sidecars, routines and runners — Linux systemd OOM protection (`orvlet service protect`, row 3307)

Source: specs/headless-server.md § Linux systemd OOM protection (`orvlet service protect`, row 3307)

- **Platform boundary.** Supported strictly on Linux (`platform === "linux"`). On macOS (`darwin`)
  and every other non-Linux platform, `orvlet service protect` (including `--status`, `--remove`,
  and `--dry-run`) writes a plain-English unsupported message to `stderr`, performs zero filesystem
  mutations and runs no external commands, and exits with code `1`.
- **Managed drop-in (`apps/orvlet-cli/packages/cli/src/serve/service-unit.ts`, `user-manager-oom.ts`):**
  - Writes `<unitDir>/<unitName>.d/90-orvlet-protect.conf` (mode `0644`, creating `<unitName>.d`
    when absent) with `[Service]`, `ManagedOOMMemoryPressure=omit`, `OOMPolicy=continue`, and
    `OOMScoreAdjust=-200` (optional `--oom-score-adjust` integer from `-900` to `0`, default `-200`).
    Setting `OOMScoreAdjust` below `0` takes effect when the user manager permits lowering the
    process OOM score (for example via user-manager configuration); `ManagedOOMMemoryPressure=omit`
    and `OOMPolicy=continue` apply directly in user systemd units.
  - Validates `ORVLET_SERVICE_LABEL` and `ORVLET_SERVICE_UNIT_DIR` with the same strict identifier
    guards as `install`/`restart`/`uninstall` before touching any path.
- **Reload and `systemd-oomd` watch restoration (`user-manager-oom.ts`):**
  - Applying or removing the drop-in runs `systemctl --user daemon-reload`. On reload failure the
    command reports the error and exits with code `1`.
  - After a successful `daemon-reload`, runs the best-effort `RESTORE_OOMD_W …

## Herd: Orvlet's agent runtime — Persistent agent panes

Source: specs/herd.md § Persistent agent panes

Implemented. Settings → Terminal → Background terminals → **Keep coding agents running after quit**
(`herdKeepAgentsRunning`, off by default, available only while **Keep terminals running after quit**
is on). With it on, a coding agent the agent launcher starts (`specs/agent-launchers.md`: a launch
carries `agentId`) runs as a program session of the terminal host (protocol v3,
`specs/persistent-terminals.md`) instead of a local terminal, so it keeps running when its window
closes or Orvlet quits. The Local Host prepares the program from the launcher handoff; the renderer
never sends a command. Prepared detached task handoffs (`specs/terminal-handoff.md`, workspace tasks)
can also run in the terminal host when it advertises `detached-handoff-create`; they count toward the
shell cap. Without that capability they run locally. A restored window reattaches a kept agent like a
shell, with its scrollback, under its own label. Agents have their own cap of 16 next to the 16
shells. Turning the sub-option off applies to agents started afterwards; **End all background
terminals** ends kept agents too. A v2 host is ended at the handshake, as protocol changes already do.

## Herd: Orvlet's agent runtime — Status

Source: specs/herd.md § Status

Implemented in the Local Host for its own terminals (`packages/services/src/herd/app/paneStatusTracker.ts`),
sampled every 2 s only while something watches: an open terminal panel (each tab with a detected
agent shows its state next to its title), a visible side pane containing terminal tabs (each
terminal tab with a detected agent shows its state next to its title), or the Agents page's
Terminal agents section. The
foreground program of a terminal is its controlling terminal's process group (`tpgid`) and that
process's command name, read from `/proc` on Linux and with `ps` elsewhere
(`adapters/foregroundProcess.ts`), and is mapped to an agent with herdr's process-name table
(`identifyAgent`). The screen is recent output replayed into a headless terminal of the pane's size
(`@xterm/headless`, `adapters/virtualScreen.ts`), so in-place redraws are applied as the user sees
them. Terminal title and progress are read from OSC 0/2 and OSC 9;4. While status is watched, the
tracker consumes newly arriving PTY data through the terminal data event for both local and hosted
panes; it does not rediscover notifications by rescanning historical scrollback. Its bounded,
incremental parser recognizes non-progress OSC 9, OSC 99 title/body notifications, and OSC 777
`notify` actions, but maps only the TUI's fixed “Orvlet: approval needed.” and “Orvlet: the turn
finished.” messages to status. Other notification bodies are untrusted output: they are not used as
status, rendered, logged or persis …

## Herd: Orvlet's agent runtime — Socket API

Source: specs/herd.md § Socket API

Implemented in the Local Host (`adapters/herdSocketServer.ts`), off by default: Settings → Coding
agents → **Terminal agent socket for scripts** (`herdSocketApi`); turning it off closes the socket.

## Herd: Orvlet's agent runtime — herdr-compatible reports

Source: specs/herd.md § herdr-compatible reports

Implemented, off by default: Settings → Coding agents → **Accept herdr agent reports**
(`herdSocketHerdrReports`), available only while the terminal agent socket is on. With it on, the
same Host also serves `herdr-<host pid>.sock` (0600) in the same private folder. Like herdr's own
socket it has no token, and like herdr it answers one request per connection and then closes it.
It accepts only `ping`, `pane.report_agent` and `pane.release_agent`, with the same pane ids,
validation, 30-minute report expiry and release-by-source as the token socket; herdr's `done` state
is recorded as `idle`, which the tracker latches as done until the pane is viewed. Every other
method (read, send text, prompt, list, snapshot, wait, subscribe, hello) is answered `forbidden`, so
a process without the token can set a pane's reported status but never read or type into a terminal.
The folder stays private state of the command sandbox, so a sandboxed command can reach neither
socket.

## herdr integration — Discovery

Source: specs/herdr-integration.md § Discovery

The integration is **off by default**: Settings → Coding agents → **Show herdr agents**
(`herdrIntegration`). With it off, no socket is opened: the setting is checked before every
connection and retry, and turning it off ends every watched session at once.

## herdr integration — Verification

Source: specs/herdr-integration.md § Verification

- `packages/shared` schema tests: valid and invalid frames, unknown fields, `events_lost`.
- A fake herdr NDJSON server fixture in a 0700 temporary folder drives the socket client, discovery
  (resolution order, symlink and foreign-owner refusal, no process spawned), the connector
  (snapshot, live status, `events_lost` resnapshot, bounded backoff, setting off means no
  connection), the agent tools (ask semantics, Plan and restricted denial) and CLI reporting (state
  mapping, no content, `off` respected).
  The fixture resolves its newly created private directory before deriving, binding or exporting
  the socket path, so macOS's `/var` to `/private/var` alias does not invalidate the genuine
  owned-socket case. The production resolved-path equality check and every original refusal
  assertion remain unchanged; a deliberately symlinked socket or parent is still refused.

## Original CLIP checkpoint admission and pooling — Original image classification product path

Source: specs/hf2000-clip-batch-acceptance.md § Original image classification product path

Settings → Model library → Image analysis calls the existing local Host service
through a transient hook. It reuses `orvletEmbeddingModel`; no new persisted model
choice or settings migration is introduced. The Library remains the choice owner.
The native file picker and local file service return original image bytes without
reencoding. The renderer shows the selected image, exact editable prompt list,
Classify/Stop, input-order probabilities and expandable raw logits. It clears stale
results on image, labels or model changes; unmount, owner changes and Stop reject
late responses. A bounded image is sent only after Classify, never to an external
provider. Work Offline does not prevent this explicit local inference request.

## Prompt history persistence — Settings and owners

Source: specs/history-persistence.md § Settings and owners

| Surface | Stored as | Owner |
| --- | --- | --- |
| Settings → Data & storage → History → **Save prompt history** (on by default) | `historyPersistence: "save-all" \| "none"` in `~/.orvlet/v2/setting.json` | the Host's settings service |
| CLI config (`~/.orvlet/cli/config.json`, project config, `--config history.persistence="none"`) | `history.persistence` | the CLI's ConfigFactory |

## Prompt history persistence — Size cap (ledger row 1935, Codex rust-v0.65.0)

Source: specs/history-persistence.md § Size cap (ledger row 1935, Codex rust-v0.65.0)

`history.maxBytes` in the CLI config (`~/.orvlet/cli/config.json`, `--config history.maxBytes=1048576`,
or `/config history.maxBytes <n>` in the terminal UI) caps the stored prompt history. `0` (the default) keeps only the
existing limit of 100 entries; a value from 1024 to 1073741824 keeps the newest prompts whose text and
attachment references together fit that many UTF-8 bytes and deletes the older ones in the same transaction that
stores the new prompt (`recordInputHistory` in `adapters/src/storage/session-store/repositories/input-history.ts`).
The newest prompt is always kept, even when it alone is larger than the cap, so recall of the last prompt never
disappears. A project config may only lower the user's cap (a larger value, or `0` against a non-zero user cap, is
reported as a user-only key and ignored), the same direction rule as `history.persistence`. The Host's desktop composer
recall and `historyPersistence: "none"` are unchanged. The cap applies to tasks started or reopened afterwards.

## Lifecycle hooks — Sources and trust

Source: specs/hooks.md § Sources and trust

- **User hooks** live in `~/.orvlet/cli/config.json` under `hooks` (`enabled`, `timeoutMs`,
  `maxOutputBytes`, `events`). Settings → Hooks creates, edits and deletes them.
- **Project hooks** live in the project's `orvlet.json` or `.orvlet/config.json`. They run only
  in a trusted folder, and every declaration still needs its own review and trust
  (`security/workspace-hook-trust-v1.json`; `specs/tool-approvals.md`, "Folder trust"). Every
  event below goes through the same admission; no event bypasses review.
  - **Pre-dispatch script integrity re-verification (row 3311):** When a project hook declaration
    unambiguously identifies a direct workspace entry script (POSIX command or `process` hook
    invoking a safe workspace-relative path directly or via a known script interpreter `sh`, `bash`,
    `zsh`, `node`, `python`, `python3`, `ruby`, `perl`, optionally prefixed with
    `"$ORVLET_PROJECT_DIR"/` or `"$CLAUDE_PROJECT_DIR"/` for command hooks or
    `${ORVLET_PROJECT_DIR}/` or `${CLAUDE_PROJECT_DIR}/` for process hooks; commands with shell
    metacharacters, newlines, non-ASCII whitespace, custom shells, absolute paths, or `..` segments
    stay declaration-level), discovery opens the file directly with `O_RDONLY | O_NONBLOCK |
    O_NOFOLLOW` (closing the stat-to-open TOCTOU window). Windows has no `O_NOFOLLOW` (Node's flag is
    undefined there), so the open follows a leaf symlink or junction. On Windows, discovery therefore
    `lstat`s the path after the open  …

## Lifecycle hooks — Events

Source: specs/hooks.md § Events

| Event | When | Matcher value | Extra input | Output honored |
|---|---|---|---|---|
| `SessionStart` | First turn of a session (and resume, clear, compact) | `source` | `source`, `model` | Context |
| `UserPromptSubmit` | Before a prompt is sent | — | `prompt`, attachments summary, `prompt_origin` (`user`, or `external_content` for outside text added through ACP external content, `specs/acp.md`) | Context; block the prompt. A guide that joins a running turn (a user guide, or an ACP external-content guide) also runs these hooks with its own origin; a blocked guide is refused (`blocked_by_hook`) and never queued, and context output is ignored for guides |
| `PreToolUse` | Before a tool runs | tool name | `tool_input`, risk | allow / ask / deny / defer, changed input, context. `defer` stops a headless or SDK run at the call so a person can decide later (`specs/sdk-host-control.md`, row 1828); where nobody can, it is an ask |
| `PermissionRequest` | When a tool needs approval | tool name | reason, suggestions | allow (with rules or changed input) / deny |
| `PostToolUse` | After a tool succeeds | tool name | `tool_response` | Context |
| `PostToolUseFailure` | After a tool fails | tool name | `error`, `is_interrupt` | Context |
| `Stop` | The agent is about to finish its turn | — | `last_assistant_message`, `stop_hook_active` | `decision: "block"` continues the turn (at most 3 times) |
| `SubagentStop` | A subagent (Agent tool) finished | agent type | `agent_id`, `agent_type`,  …

## Lifecycle hooks — Runtime events (row 1823)

Source: specs/hooks.md § Runtime events (row 1823)

- Sources: `CwdChanged` is raised by the runtime's working-folder setter; `InstructionsLoaded` when
  the first turn reads the context sources, when `/reload` reads them again and when a folder's
  nested `AGENTS.md` is attached; `PostCompact` after any compaction that replaced the conversation
  (manual, automatic, reactive); `StopFailure` when a turn ends with a provider-attributed error;
  `TaskCreated` for each `TodoWrite` item whose text was not in the previous list;
  `ElicitationResult` by the MCP elicitation handler after the answer; `PermissionDenied` by the
  tool executor when the approval reviewer's denial resolves a call.
- `FileChanged`, `ConfigChange` and `WorkspaceFolderAdded` need an event source: the runtime
  watches the names a `FileChanged` matcher lists (names only; no globs or regular expressions),
  the user and project settings files when a `ConfigChange` hook exists, and the project's folders
  when a `WorkspaceFolderAdded` hook exists. Watching starts with the first turn, follows the working
  folder, reads only existence and timestamps, stops with the task, and does nothing while no such
  hook is configured. A change is reported after a 150 ms settle; a folder added is noticed at the
  start of the next turn.
- Extension handlers see the same events (`specs/extensions.md`).
- Verification: `apps/orvlet-cli/packages/bootstrap/test/hook-runtime-events-rows-1823-1842-1895.test.ts`
  (real app, real command hooks: CwdChanged, InstructionsLoaded sessio …

## Lifecycle hooks — Model switches

Source: specs/hooks.md § Model switches

- A model switch is a change of the task's session model: the model menu or `/model` (`source:
  "command"`), a submission that carries a different model (`"submission"`), or a guide message
  that carries one (`"guide"`). A submission whose model equals the current one is not a switch,
  and an execution-scoped model (a scheduled task's temporary provider, a routed or delegated step)
  never runs these hooks. The first model of a new task is not a switch either (there is no
  `from_model`).
- `PreModelSwitch` runs before anything changes. Exit code 2, `continue: false` or
  `decision: "block"` blocks the switch: the task keeps its model, nothing is persisted, and
  - from the model menu or `/model` the command fails with "A PreModelSwitch hook blocked the
    switch to <model>: <reason>";
  - from a submission or a guide the message is still delivered and runs on the current model;
    the hook's blocked row in the transcript names the reason.
  A failed or timed-out hook does not block unless it is set to block on failure (below).
- `PostModelSwitch` runs after the new model is applied and persisted. Its context is added to the
  conversation as a hook reminder before the next model request, exactly like `SessionStart`
  context. Blocking output is ignored (the switch already happened).
- Only the configured hooks see the model names; nothing is sent anywhere.

## Lifecycle hooks — MCP tool hooks

Source: specs/hooks.md § MCP tool hooks

A user can make a hook call a tool of a configured MCP server instead of running a command. They
live only in the user's own configuration file (`~/.orvlet/cli/config.json`, the same file the
desktop and the CLI read) under `mcpToolHooks`; projects, plugins, CLI flags and environment
variables cannot declare them. They are not shown or edited in Settings → Hooks, which keeps the
key unchanged when it saves the file. An invalid `mcpToolHooks` value is reported as a
configuration diagnostic and ignored; the rest of the file still loads.

## Lifecycle hooks — Fail-closed hooks

Source: specs/hooks.md § Fail-closed hooks

- With `allow` nothing changes from before: the failure is shown on the hook's row as a warning and
  the action continues. Existing configurations, which have no `onFailure`, behave exactly as before;
  Settings writes the key only when it is `block`.
- With `block` the failure blocks the action exactly like exit code 2, with the reason
  `Hook "<status message or command>" failed and is set to block on failure: <error>` (`timed out`
  for a timeout). The hook's row is recorded as blocked with that reason. It applies to the events
  that gate an action: `PreToolUse` and `PermissionRequest` (the tool call is denied and the model
  is told why), `UserPromptSubmit` (the prompt is not sent) and `PreModelSwitch` (the task keeps
  its model). On every other event, including `Stop` (whose block would keep the turn running) and
  the observing events, `onFailure` has no effect.
- An `async` hook runs after the action started, so `onFailure` is ignored for it.
- Scope: the user's own hooks (`~/.orvlet/cli/config.json`, edited in Settings → Hooks, which shows
  the setting for the four gating events) and plugin hook files. Project hooks are reviewed by
  digest (`security/workspace-hook-trust-v1.json`) and always fail open; Settings says so instead
  of offering the setting. Administrator-managed hooks (`specs/managed-policy.md`, "Managed hooks")
  default to `block`: a managed hook without `onFailure` fails closed.
- Verification: `apps/orvlet-cli/packages/bootstrap/test/hook-managed …

## Hybrid ANE + GPU Accelerator Pipeline — Single State Owners

Source: specs/hybrid-ane-gpu-acceleration.md § Single State Owners

- **Native runtime state**: `NativeHybridANEGPUAccelerator.shared` owns live preferences (`mode`, `fp8ValueIsland`, `qkScratchpadCoalescing`, `splitDecodeGpuKeepAlive`), the latest `ContentionMeasurement`, cumulative FP8 V byte savings, GQA read reduction factor, and coordinates `NativeGPUClockKeepAlive.shared`.
- **Engine control & status**:
  - `EngineOptions.hybridAcceleration` (`hello` and `configure`) applies saved preferences to `NativeHybridANEGPUAccelerator.shared`.
  - Control method `setHybridAcceleration` updates preferences live on a running engine and returns the updated `HybridAccelerationStatus`.
  - `EngineStatus.hybridAcceleration` reports chip family (`m1`..`m6`, `a18pro`, `unknown`), `hasNativeFP8TensorOps`, `aneAvailable`, `mode`, `fp8ValueIsland`, `qkScratchpadCoalescing`, `splitDecodeGpuKeepAlive`, `active`, `fp8VBytesSaved`, `gqaReadReduction`, `keepAliveActive`, `keepAliveSuppressedReason`, and `pairedSpeedupRatio`.
  - CLI command `orvlet-engine hybrid-ane-bench [--layers N] [--blocks N] [--block-size N] [--head-dim N] [--repeats N]` runs a reproducible synthetic A/B wavefront + FP8/Q·K kernel benchmark and emits a JSON receipt to stdout.
- **Persisted user preferences** (`packages/shared/src/validationAppSettings.ts`, `protocol.ts`, `orvlet-engine.ts`, `orvlet-engine-options.ts`):
  - `orvletEngineHybridAcceleration`:
    - `mode`: `"auto" | "off"` (default `"auto"`, contention-gated so it never regresses).
    - `fp8ValueIsland`: `boolean` (default  …

## Hybrid Dense-Sparse Vector Search with Reciprocal Rank Fusion

Source: specs/hybrid-dense-sparse-search.md § Hybrid Dense-Sparse Vector Search with Reciprocal Rank Fusion

> **Status: superseded.** The implemented design is `specs/code-map.md` (Settings → Code map and the
> agent's `CodeMap` tool). The text below is the earlier plan and names files that do not exist.

## IDE companion: the Orvlet extension for VS Code — Verification

Source: specs/ide-companion.md § Verification

- Real editor, automated (`scripts/verify-vscode-companion-automated.mjs`, run 2026-10-06 with
  VS Code 1.141.0-insider): the packaged VSIX installed by VS Code's own CLI into disposable
  user-data and extensions directories, the editor and the source desktop both launched through
  Playwright's Electron launcher, and every action typed or clicked into the two real windows
  (Quick Open, Go to Line, line selection, command palette, Orvlet's Settings → MCP switch,
  Include, ×, Send, the tool approval). VS Code runs with `--disable-workspace-trust`: its startup
  trust prompt is a native dialog and the Workspace Trust editor did not render reliably under
  automation (one independent rerun timed out there), so the untrusted-workspace refusal stays
  covered only by `extensions/vscode/test/companion.test.ts`. Checked: "not connected"
  with the switch off; the chip "From VS Code: src/app.ts:2" not included; a send without Include
  carries no editor text; Include sends the selection, the active file and the open file
  `src/helper.ts` once as `# userselect:` items; Pause/Resume; × removes; a `.env` selection shares
  only the file name; a file outside the folder clears the context; **Open task in Orvlet** opens
  the chosen task; **Review Orvlet task diff** on a task whose scripted Read + Write of an existing
  `src/notes.md` was approved in Orvlet opens the `orvlet-diff:` document with
  `diff -- src/notes.md (+1 -1)`: the status bar language is Diff, typing changes nothing, …

## Image attachment guards (row 2083) — Before send (new)

Source: specs/image-attachment-guard.md § Before send (new)

- **Too large**: more than the user's limit is refused: "<name> is 24 MB, more than the 10 MB limit for images. Change the limit in Settings."
  The limit is **Settings → General → Largest image attachment (MB)** (`imageAttachmentMaxMb`, whole number 1 to 100, 10 unless set,
  row 2574), separate from other attachments. A limit above the agent's 20 MB inline media limit
  (`INLINE_MEDIA_ATTACHMENT_MAX_BYTES`) still ends in the agent's `image_too_large` placeholder at send.
- **Unsupported type**: an image that is not a PNG, JPEG, GIF or WebP (TIFF, BMP, HEIC, SVG, ...) is refused:
  "<name> is not a PNG, JPEG, GIF or WebP image, which are the types models read."
- **Not a readable image**: a file of a supported type whose first 64 KB hold no valid header or a zero size,
  an empty file, or one that cannot be read, is refused: "<name> could not be read as an image. The file may
  be damaged."
- Each refusal is a visible toast; the other files of the same drop are still added, in their original order.
  Files that are not images are not delayed. Images added by local path (the picker with paths) are not
  read by the renderer; the agent applies the checks below to them.

## Image attachment guards (row 2083) — Already in the agent (unchanged)

Source: specs/image-attachment-guard.md § Already in the agent (unchanged)

- **Downscale**: an attached image is resized so that neither side exceeds the long-edge bound and compressed
  under the 5 MiB base64 limit before the model sees it (`prepareImageDataUrl` ->
  `ImageProcessorPort.prepareForModel`). The bound is **1,568 px by default** (the size vision models document as
  their native ceiling; default since 2026-10-26); **Settings -> General -> Keep original image quality**
  raises it to 2,000 px. The Host passes it to each agent it starts as `ORVLET_IMAGE_MAX_EDGE`
  (`imageAttachmentMaxEdge` setting: `default` or `original`), so a change applies to agents started afterwards.
  Images are never scaled up.
- **At send**: an image larger than the inline limit, one that cannot be resized, or one that is not a valid
  image is replaced by a text placeholder naming the reason (`image_too_large`,
  `attachment_image_resize_failed`, `attachment_image_invalid`) instead of failing the turn.
- **A model that rejects images**: the request is repeated once without them, with text notes in their place
  (`specs/provider-neutral-models.md`, "Images a model rejects").

## ImageSearch tool (row 2382)

Source: specs/image-search.md § ImageSearch tool (row 2382)

A model, including one served by a user-added provider or a local model, can search for images
through the backend the user chose in **Settings → Web search**, under the normal tool permission
rules.

## Imported agent conversation synchronization — Cursor reader boundary

Source: specs/imported-agent-chat-sync-v153-row-1395.md § Cursor reader boundary

The CLI `/import cursor` command reads the selected machine's Cursor `state.vscdb` from its known
macOS or Linux location. Cursor's `cursorDiskKV` schema is private and may change; unknown tables or
records produce an actionable failure or a skipped-record count. The database is opened read-only
and accessed from a worker thread so a slow or locked database does not block the TUI. Listing is
bounded to the 100 most recently updated composer conversations. Reading a conversation follows
only that conversation's header-referenced bubble keys; it does not scan unrelated files. Cursor's
files are never written.

The worker accepts only a database path, a list request or a validated composer identifier. Its
response is data validated and converted by the existing pure functions in
`packages/shared/src/task-bundle-cursor.ts`. The task bundle then follows the existing atomic,
inert `/import` commit path.

## Imported agent conversation synchronization — Selected Cursor refresh at CLI resume

Source: specs/imported-agent-chat-sync-v153-row-1395.md § Selected Cursor refresh at CLI resume

The bootstrap session store is the sole owner of import provenance, stored on the inert
leading notice in the same transaction as the transcript. Explicit `/import cursor ID`
records the native ID, normalized local home owner and directory, entry count and SHA-256
revision of validated entries. File imports and legacy imports remain snapshots.
Before CLI `--resume`, `--continue` or TUI resume creates the app, the selected source is
read once through the existing bounded read-only Cursor reader. No global scan or timer
is added. A source entry extension appends inert converted messages and advances provenance
in one SQLite transaction. Identical revisions do nothing. Historical edits/deletions,
missing/invalid sources, ownership mismatch, active tool rows or stale transcript snapshots
refuse refresh and preserve the last known good transcript. A CLI warning reports refusal.
Existing titles, settings, permissions, parent links and Orvlet continuations are untouched.
A fresh read after a failed commit can retry; deterministic message IDs and atomic revision
commit prevent duplicate append. Concurrent writers are detected by the complete expected
transcript snapshot inside `begin immediate`; active tool or incomplete assistant rows are refused at the store boundary.

## Preregistered inline-completion model comparison (row 1716) — Goal

Source: specs/inline-completion-comparison.md § Goal

The file editor's AI completions (`specs/inline-tab-completion.md`) can use any local
fill-in-the-middle (FIM) model. Settings → Appearance → File editor → **Compare completion
models** lets the user decide between two or more installed models on their own code, with a test
fixed before any completion is seen: a frozen hole set from the project's last commit, the same
prompt format and greedy decoding for every model, per-length exact match with bootstrap intervals,
and a decision rule registered in advance that cannot be changed once results exist.

## Inline prompt editing in the file editor — Behavior

Source: specs/inline-prompt-editing.md § Behavior

- **Entry points.** The file editor toolbar's **Edit with model** button and ⌥⌘K / Ctrl+Alt+K in
  the editor open the inline edit panel for the current selection (⌘K stays the app's Command
  Center). Without a selection, the current line is used.
- **Files that may contain secrets** (`isSecretFilePath`, `specs/tool-approvals.md`): the panel
  warns "This file may contain secrets. Send the selection and up to 60 lines around it to
  <model>." and Generate stays disabled until the user ticks it; nothing is sent before.
- **Panel.** A small dialog over the editor: the instruction field, the model it will use (the
  default model of the workspace, `IModelSelectionService.getView().preferredSelection`), **Generate**
  (Enter), then a unified diff of the selection against the proposal with **Accept** (⌘Enter) and
  **Reject** (Esc). Generating again replaces the proposal. While the model works, **Stop** cancels
  the request.
- **Model request.** One request through the workspace's agent
  (`IOrvletAgentService.generateWorkspaceText`, query source `inline_prompt_edit`, the same route
  `/fresh`, live artifacts and Mixture of Agents use), so provider selection, credentials, the
  privacy filter, cost recording and cancellation apply as for any model request. The request
  carries a fixed system instruction, the file's path, up to 60 lines before and after the
  selection as read-only context, the selection and the instruction (`buildInlineEditMessages`),
  at most 4,096 output tok …

## AI completions in the file editor (ghost text, Tab to accept, jump and import) — Comparing completion models

Source: specs/inline-tab-completion.md § Comparing completion models

Settings → Appearance → File editor → **Compare completion models** runs a preregistered comparison
of local FIM models on the project's own code (row 1716): `specs/inline-completion-comparison.md`.

## AI completions in the file editor (ghost text, Tab to accept, jump and import) — Display and keys (`codemirror/ghostText.ts`, an original CodeMirror extension)

Source: specs/inline-tab-completion.md § Display and keys (`codemirror/ghostText.ts`, an original CodeMirror extension)

- The first line is an inline widget after the cursor; further lines are a block widget below the
  cursor's line, in the editor font, with the `--color-foreground-subtlest` color and no
  background, so it reads as a hint. It is `aria-hidden`, and a polite live region announces
  "Suggestion available, Tab to accept" once per suggestion.
- **Tab** inserts the whole suggestion as one undoable change (`userEvent: "input.complete"`) and
  moves the cursor to its end. **⌘→** inserts up to the end of the next word. **Escape** dismisses
  it (and, as everywhere in the editor, makes the next Tab leave the editor). Typing a character the
  suggestion continues with keeps the rest; any other change dismisses it.
- **Tab to import.** After an accepted suggestion, when a language server is connected, the editor
  waits for the server's next diagnostics for the file (at most 2 s). For diagnostics inside the
  inserted range it asks for code actions of kind `quickfix` and keeps those whose title starts
  with "Add import" or "Update import" (typescript-language-server, pyright and gopls use these
  titles). The first becomes a hint at the cursor ("⇥ Add import from "react""); **Tab** applies its
  edit as one undoable change. Escape, typing or moving the cursor drops the hint.
- **Tab to jump.** After an accepted suggestion (and after an import), when the file has an error
  diagnostic below the cursor, a hint "⇥ Next problem, line 42" appears; **Tab** moves the cursor
  there. With comp …

## AI completions in the file editor (ghost text, Tab to accept, jump and import) — Verification

Source: specs/inline-tab-completion.md § Verification

- `tests/inline-tab-completion.test.ts`: FIM formats, `shapeCompletion` (fences, echo,
  suffix overlap, re-indentation, block end, max lines), format detection from model ids.
- `packages/services/test/editorCompletionService.test.ts`: a scripted fake model on `127.0.0.1`
  serving `/v1/completions` (FIM path: the exact prompt with the format's tokens, stop tokens, the
  abort) and a fake agent service for the chat path; validation, consent for remote providers,
  eligibility rules (credential, privacy filter), the Orvlet Engine FIM path (a scripted fake engine
  on `127.0.0.1` that requires the Bearer token, the endpoint asked per request, a non-loopback
  endpoint refused, no engine port → chat path), cancellation, timeouts without retry.
- The engine route itself is tested in the engine's `swift test` (fake responder) and, when a model
  is present offline, against a real MLX and GGUF model.
- `packages/ui/test/ghostText.test.ts` (jsdom, real CodeMirror): debounce and the delay setting,
  the stale-result rule, typing through a suggestion, Tab accept as one undo step, ⌘→ next word,
  Escape, multi-line block widget, import hint and jump hint, delimiter jump, Escape-then-Tab.
- Real app: the isolated Electron run with a scripted fake model on `127.0.0.1` configured as an
  OpenAI-compatible provider shows ghost text, Tab accepts it; a real small FIM model is reported
  separately when one is available: `tests/fixtures/ghost-text-real-model-app.mjs` (llama-server on
  a pri …

## Instruction controls — Per-task memory switch

Source: specs/instruction-controls.md § Per-task memory switch

- **Scope.** The switch can only turn memory off for the task; it never turns on memory that
  Settings, a temporary chat (`specs/temporary-chat.md`) or the task type turned off. Effective
  memory = the runtime's memory setting at creation AND the task switch.
- **Off means:** no memory index in the prompt, no memory root for the memory tools (the memory
  folder loses its special read rule for this task), no extraction after turns. Memories already
  stored are kept; nothing is deleted.
- **Owner.** The CLI runtime that owns the session. `AgentRuntime.setTaskMemoryEnabled(enabled)`
  stores the choice as a session entry (`task_memory`, upsert, one per session), applies it to the
  running runtime (it re-reads the memory root and index the way `/reload` does, so the next model
  request uses it) and a resumed or rebuilt runtime restores it from the entry before its first turn.
  A fork does not copy the parent's switch: it starts with memory as Settings has it.
- **Protocol.** v4 command `setTaskMemory { enabled: boolean }` (no base revision; last write wins;
  the same value again is a no-op). Refused with `fault.taskMemory.unavailable` when memory is not
  available for the task. The runtime appends a memory-only `task_memory_changed` event; the
  projection sets `config.taskMemory = { enabled }` (additive). Hydration seeds it from the runtime.
  `config.taskMemory` is present only when memory is available for the task, so older clients and
  tasks without memory show noth …

## Instruction controls — AGENTS.override.md

Source: specs/instruction-controls.md § AGENTS.override.md

- Applies to the user file (`~/.orvlet/AGENTS.override.md` over `~/.orvlet/AGENTS.md`), the chain
  from the repository root to the working folder at task start, and nested files attached when the
  agent works in a subfolder (`specs/project-knowledge.md`, "Nested AGENTS.md files"). Each folder
  contributes at most one file.
- **Links.** A project's `AGENTS.override.md` or `AGENTS.md` that is a symbolic link is followed
  only when its real path stays inside the real repository root (without a repository: inside the
  folder it was found in), at task start as for nested files. A link that leads out is treated as a
  missing file, so the next name in the folder is used. A cloned repository therefore cannot pull
  another file (for example `../../.aws/credentials`) into the prompt; the rule does not depend on
  folder trust. The user file under `~/.orvlet` is the user's own and is not limited.
- The rule is one shared helper (`realPathStaysInside`, `packages/shared/src/node/realPathContainment.ts`)
  used by the runtime and by Settings → Instructions & rules, so the listing matches what the
  runtime reads: such a link is listed with the status **Blocked** and the reason "Ignored: links
  outside the project", its target is never read, and the next name in the folder is shown as
  loaded (an `AGENTS.md` beside an ignored `AGENTS.override.md` is not shadowed).
- The runtime's default priority list is `["AGENTS.override.md", "AGENTS.md"]`
  (`apps/orvlet-cli/packages/adapters/sr …

## Instruction controls — Size limit

Source: specs/instruction-controls.md § Size limit

- **Limits** (unchanged numbers, now documented and shown): each instruction file is read up to
  100 KiB; all workspace instruction files of a task together up to 200 KiB; a nested file attached
  later up to 32 KiB of text.
- A file truncated at a byte limit ends at a complete UTF-8 character boundary; the loaded prompt
  does not contain a replacement character caused by cutting through a multibyte character.
- **Truncation notice.** A file cut by either limit ends with
  `[Truncated: <file name> is <size>; only the first <limit> were loaded. The rest of this file was
  not read.]` in the prompt, so the model knows the text is incomplete. A workspace file that no
  longer fits at all is still named, with
  `[Not loaded: <file name> is <size>; the instruction files of this task together exceed 200 KB.]`,
  instead of being dropped silently (the `user_instructions_budget` diagnostic stays).
- **UI warning.** Settings → Instructions & rules shows, for each Orvlet instruction file over a
  limit, the **Truncated** badge and the status "Loaded by Orvlet. Warning: this file is <size>;
  only the first <limit> reach the model." (or, with the status Off, "Not loaded: this file is
  <size> and the instruction files together exceed 200 KB."). The discovery applies the same
  per-file and total limits in the same order as the runtime.
- The limits are fixed; there is no setting to raise them in this change.

## Interactive answers — Behavior and contract

Source: specs/intelligent-answers.md § Behavior and contract

Settings → Appearance → Interactive answers offers **Automatic** (default) and **Collapsed**.
Collapsed answers retain titles and summaries and can be explicitly opened. This preference applies
to the new native answer blocks, not historical Markdown images or the separate HTML sandbox.
Old settings normalize to Automatic without dropping other preferences. Saving uses the existing
settings service. Each block also offers a local collapse/expand control and inspectable source.

## Interactive answers — Local refusal log (row 1954)

Source: specs/intelligent-answers.md § Local refusal log (row 1954)

When a finished (non-streaming) parse refuses a record, the refusal is recorded in a local
log shown under **Settings → Diagnostics**: the time, the session's model and provider at
refusal time (`unknown` when the render site cannot attribute one), the card type the record
claimed, and the first field path the parser refused at. The log holds at most 200 entries,
deduplicated per answer source so re-rendering history does not recount, and can be cleared
from Diagnostics. Entries carry paths and type names only — never record content or values —
and live in this window's local storage on this Mac; nothing is sent to a provider. Counts
per model are shown so a model that keeps producing refused cards is visible at a glance.
A2UI surfaces are recorded too (`a2ui` or `a2ui/<Component>`): a message the reader rejected, an
unsupported catalog or component, and a VegaChart spec outside Orvlet's validated subset, each
with the surface/component path and the answer's model when known (`a2uiRefusals.ts`).

## Internal transport proxies (`orvlet proxy`) — `orvlet proxy responses --upstream-url <url> [--port <n>] [--server-info <file>] [--http-shutdown]`

Source: specs/internal-transport-proxies.md § `orvlet proxy responses --upstream-url <url> [--port <n>] [--server-info <file>] [--http-shutdown]`

- **The key.** Read from stdin until end of input (at most 16 KiB, one line, surrounding whitespace
  removed). It is never taken from argv or the environment, so it does not appear in `ps` or in a
  child's environment, and it is never written to a file or log. An empty key exits with 1.
- **The upstream.** `--upstream-url` is required: Orvlet has no default provider. It must be an
  http or https URL without embedded credentials. It is the full endpoint URL (for example
  `https://api.example.com/v1/responses` or a local server's).
- **Listening.** Always `127.0.0.1`, on `--port` or a free port. With `--server-info <file>` the
  command writes `{"port":…,"pid":…}` (mode 0600, written to a temporary name and renamed) once it
  is listening, so a launcher can find the port.
- **Local clients only.** Every request (also `/shutdown`) must name this proxy in its `Host`
  header (`127.0.0.1`, `localhost` or `[::1]` with the listening port), and an `Origin` header, when
  sent, must be loopback. Anything else is answered with 403 before it is read: a web page that
  rebinds its own name to 127.0.0.1, or posts to the port from another site, cannot use the key.
- **Forwarding.** Only `POST /v1/responses` with no query string is forwarded; anything else is
  answered with 403 and never reaches the upstream. The client's `Authorization`, `Host`,
  proxy-authorization and hop-by-hop headers are dropped and `Authorization: Bearer <key>` is set.
  The upstream's status, headers (except h …

## Internal transport proxies (`orvlet proxy`) — Verification

Source: specs/internal-transport-proxies.md § Verification

- stdio-to-uds relays a JSON-RPC line to a real Unix domain socket server and prints its reply; a
  missing socket exits with 1 without retrying.
- responses refuses a foreign `Host` (DNS rebinding), another port in `Host` and a foreign `Origin`
  with 403 without reaching the upstream.
- responses forwards `POST /v1/responses` to a local fake upstream with the stdin key injected in
  place of the client's `Authorization`, relays status, headers and body, answers 403 to `GET`, a
  query string, another path and `/shutdown` (without `--http-shutdown`) without contacting the
  upstream, never prints the key, and refuses a missing upstream, a URL with credentials and an empty
  key; `--http-shutdown` stops it.

## Isolated VM workspace for agent commands — Configuration and launch

Source: specs/isolated-vm-workspace-v153-row-736.md § Configuration and launch

- `isolatedVm`: `{ runnerPath, kernelPath, initialRamdiskPath }`, absolute paths to the signed native runner, an uncompressed `aarch64` Linux `Image` and a gzip `newc` initramfs whose `/orvlet-guest-agent` is the guest agent. Nothing fills these in automatically.
- A project policy's `isolation`: absent or `host` keeps the existing host sandbox; `vm` runs the project's Bash and TerminalStart commands in the VM. Settings > Command sandbox > this project shows the switch "Run commands in an isolated Linux VM"; it can be turned on only on macOS, with resources configured, in Read only or Workspace write, and with network off or on. A task's permission profile replaces the project's mode and network but never its `isolation`, and applying a profile from Settings keeps it.

## Isolated VM workspace for agent commands — Row 736 implementation status

Source: specs/isolated-vm-workspace-v153-row-736.md § Row 736 implementation status

Integrated: the core handlers, the shared execution adapter route, the settings fields and the Settings switch above, the runner fixes (main-actor VM lifecycle, host message sequence, pending-reply drain, guest-stop detection, signal stop, raw terminal relay, console diagnostics), and the guest agent fixes (vsock connect without `x/sys`, `/proc` before reading launch settings, `/dev/pts` after devtmpfs, flush and power-off). The runner is not yet bundled into the packaged app or signed with the release identity; until it is, a user configures a locally built, entitled runner.

## Kapitsa as a local provider (row 2150) — What Orvlet adds

Source: specs/kapitsa-local-provider-row-2150.md § What Orvlet adds

- **Built-in template `kapitsa`** (`config/provider/orvlet-builtin.json`): Anthropic Messages API
  at `http://127.0.0.1:8000` (Kapitsa's documented default and Homebrew service port), API-key
  access required, with the start command in the key hint. The template is found by the same
  "Add provider" picker as every other local runtime; the user supplies the key.
- **Local runtime detection.** Port 8000 is already scanned for generic compatible servers. The
  Kapitsa candidate is reported only when two keyless answers name Kapitsa: `GET /health` is the
  fixed `{"status":"ok"}`, and `GET /cluster` (also keyless) returns the cluster record — an
  object with a numeric `proto`, the Mac's `chip` name, `budget_gb` and `tok_s`. An earlier draft
  gated on a `Server: cpp-httplib` header; the 0.2.26 source sends no `Server` header at all
  (cpp-httplib appears only in its client User-Agent), so that gate could never match a real
  server. A key-protected Kapitsa therefore appears as "running, needs a key" instead of being
  mislabelled or probed with the wrong auth.
- **Model listing.** `GET /v1/models` with the key is read as the Anthropic listing. Kapitsa's
  extra facts are used where Orvlet has a place for them: `active` marks the resident model; the
  serving window on this Mac is `min(context_length, context_fit)`, where `context_fit` is an
  **integer token count** (the positions one conversation can hold under the memory budget), not
  a boolean — the 0.2.18-based draft had …

## Kapitsa source study (2026-11-03) — Server and product surface

Source: specs/kapitsa-source-study-20261103.md § Server and product surface

The row-2150 provider wire was corrected from this source on 2026-11-03 (see
`specs/kapitsa-local-provider-row-2150.md`): detection by keyless `/health` + `/cluster`,
integer `context_fit`, fit-capped serving window.

## Keyboard task navigation and approval shortcuts

Source: specs/keyboard-navigation.md § Keyboard task navigation and approval shortcuts

All commands below are window-channel entries of `SHORTCUT_COMMANDS`
(`packages/shared/src/shortcutCommands.ts`): they appear in Settings → Shortcuts, can be rebound or
cleared, and go through the same conflict check (`checkShortcutBindingConflict`).

| Command | Default (macOS / other) | Behavior |
| --- | --- | --- |
| `goToTask1` … `goToTask9` | ⌘1…⌘9 / Ctrl+1…9 | Opens the Nth task row visible in the sidebar, in on-screen order (list and grouped views; collapsed sections are skipped), through the row's own click path, so unread clearing and the temporary chat confirmation apply. No-op past the end. |
| `nextAttentionTask` | ⌥⌘A and ⇧⌘A / Ctrl+Alt+A and Ctrl+Shift+A | Opens the next task that needs the user: waiting approvals (every open project, oldest first), then waiting questions, then unread tasks — the current project's unread first, then the unread tasks of every other open project, oldest first inside each group (the same set the attention palette lists, `specs/attention-switcher.md`). A project is `workspaceIdentity?.trim() \|\| workspacePath`, so a remote project on the same path counts as another project. Repeating walks the list, wrapping. With nothing waiting, a toast says so. |
| `approvePendingRequest` | ⇧⌘Y / Ctrl+Shift+Y | Answers the open task's permission panel with its one-time **Approve**. |
| `denyPendingRequest` | ⇧⌘X / Ctrl+Shift+X | Answers it with one-time **Deny**. |
| `newTemporaryTask` | ⇧⌘N / Ctrl+Shift+N | `specs/temporary-chat.md`. |
| `openCheckpoints` | ⇧⌘H / Ctrl+Shift+H | Opens the checkpoint tree of the open task (`specs/checkpoints.md`). |
| `openChangesPanel` | ⌥⌘D / Ctrl+Alt+D | Shows the Changes (git review) panel: creates or activates its side-pane tab and reveals the side pane, …

## Keyboard task navigation and approval shortcuts — Conflicts

Source: specs/keyboard-navigation.md § Conflicts

- ⌘1–⌘9 are unused elsewhere (⌘0 is Reset Zoom). The environment action slots (⌃⌥1–9,
  `specs/project-environments.md`) require Ctrl+Alt and never match a go-to-task binding; on macOS ⌃1…
  is a different key from ⌘1.
- `Tab` and `Escape` are valid keys only with a modifier: bare `Tab` and bare `Escape` are reserved.
  ⌃Tab is not used by the composer or Radix; ⇧Esc does not dismiss dialogs (they close on a plain
  Escape).
- None of the defaults is in the reserved list (`RESERVED_BINDINGS`: clipboard, undo, select all,
  reload, devtools, F-keys, arrows, Enter) or a macOS menu reservation. A unit test checks that every
  default binding is unique and passes the conflict check.

## Keyboard task navigation and approval shortcuts — Approval shortcut safety

Source: specs/keyboard-navigation.md § Approval shortcut safety

- The permission panel's digit keys (1–3) answer only a plain digit: a press with ⌘, Ctrl or Alt, or
  one a window shortcut already handled (`defaultPrevented`), is ignored (`isPlainPermissionDigitEvent`).
  Without this, ⌘1/⌘2 pressed while an option had focus both switched tasks and answered the request.

## Keyboard task navigation and approval shortcuts — Roles and states by flow

Source: specs/keyboard-navigation.md § Roles and states by flow

Reduced motion and increased contrast follow `DESIGN.md` (Appearance preferences). JavaScript-driven
animation (the thinking shimmer, rolling toolbar labels, flip metrics, queued summaries, the turn
navigator) reads `usePrefersReducedMotion` (`packages/ui/src/hooks/usePrefersReducedMotion.ts`),
which honours both the system setting and Settings → Appearance → Reduce motion; the CSS rule for
the root attribute cannot stop such animation. The shimmer shows still text when motion is reduced.
A collapsed control (the header's hidden New task button) is `inert`, so it is never an invisible
Tab stop.

## Keyboard task navigation and approval shortcuts — Search by keystroke

Source: specs/keyboard-navigation.md § Search by keystroke

Settings → Shortcuts has a keyboard button beside the text search. While it is armed the next
valid combination is captured (a bare letter is ignored, Escape leaves, Backspace clears the
captured one) and the table shows only commands with a binding on the same physical key
(`filterShortcutCommands` in `packages/ui/src/settings/useShortcutKeySearch.ts`, compared with
`isSamePhysicalBinding`), combined with the text query. The captured filter stays until cleared.

## Keyboard task navigation and approval shortcuts — Leader key (row 1663, desktop)

Source: specs/keyboard-navigation.md § Leader key (row 1663, desktop)

Settings → Shortcuts starts with a **Leader key** card. A leader key is one key combination that,
when pressed anywhere in the window, opens a hint list of second keys; pressing one of them runs its
command. The terminal CLI's leader key is specified in `specs/tui-v508-terminal-additions.md`.

- **Setting.** `shortcutLeader` in `setting.json`: `{ key: <binding> | null, bindings: { <char>:
  <command id> } }`. Absent or `key: null` is off; the desktop leader is off by default, so an update
  never takes a key the user already uses. `bindings` maps one lowercase letter or digit to a window
  command of `SHORTCUT_COMMANDS` (not a composer-scoped or menu-only one). Turning the leader on with
  no bindings saved uses the defaults: `s` Open Settings, `b` Toggle Sidebar, `t` Toggle Terminal,
  `f` Find in Task, `k` Keyboard Shortcuts, `a` Next Task Needing Attention, `p` Open command palette.
  Unknown commands and invalid characters in a hand-edited file are ignored.
- **Card.** Shows the leader key (or "Off"), **Set leader key** (records the next combination the
  same way a shortcut row records), **Turn off**, the list of bindings (each with **Remove** named
  for its key), an **Add** row (a one-character key field, a command list, **Add binding**) and
  **Restore default bindings**.
- **Conflicts are reported on save, never resolved silently.** A leader key without Cmd/Ctrl/Alt,
  a reserved key (`RESERVED_BINDINGS`, ⌘M on macOS), or a key on the same physical combination as
  any effective binding of any command (window, composer or menu) is refused with the reason, for
  example "⌘ B is already bound to Toggle Sidebar." or "⌘ C is reserved." (the key in its Settings display form); nothing is saved.
  A second key that is already bound is refused with "B is already b …

## Keyboard task navigation and approval shortcuts — Numbered task navigation

Source: specs/keyboard-navigation.md § Numbered task navigation

`scripts/verify-numbered-task-shortcuts.mjs` qualifies the existing window keyboard dispatcher,
task row components and Settings → Shortcuts controls in an isolated Electron renderer. Native
keyboard events exercise numbered selection, hidden-row skipping, out-of-range no-op, distinct
remote identities, recording conflict rejection, remapping and clearing. Settings writes use the
real setting service in a disposable home and are read again after renderer reload. The fixture
has synthetic task summaries and records the existing row selection callbacks; it does not
create agent tasks or claim full application, remote connection or packaged-build acceptance.
Permission digit isolation is checked with the production event predicate, not an approval RPC.

`tests/composer-v508-real-app.electron.mjs` (rows 1652 and 1663): in the built app, a recorder on
the two live regions captures "‹task› is working", "‹task› finished" and, in plan mode with a
scripted `ExitPlanMode` call, "Plan ready for review in ‹task›"; Settings → Shortcuts sets a leader
key, refuses a conflicting one, adds a binding, and the leader overlay runs it, refuses an unbound
key and closes on Escape; the setting is read again after a restart.

`packages/ui/test/wave7Accessibility.test.ts`: axe-core and role/name checks for the Automations
missed notice, the MCP inspector's tabs and schema blocks, and the task profile fields;
`packages/ui/test/knowledgeSearchCard.test.ts` runs axe on the KnowledgeSearch transcript card. The
real app run (isolated profile) runs axe-core through the DevTools protocol on Settings → Knowledge,
Voice, MCP (with the inspector open), Model library → Engine, the model provider (keys) and the
scoped-model pages.

## Keyboard task navigation and approval shortcuts — Transcript selection (row 2416)

Source: specs/keyboard-navigation.md § Transcript selection (row 2416)

Every command is a window shortcut command: rebindable and listed in Settings → Shortcuts (View). A motion
pressed while the mode is off, or while a text field has focus, does nothing except a toast naming how to turn it
on. In-transcript search is the existing Find in task (`findInTask`, `findNext`, `findPrevious`). Verified by
`packages/ui/test/shortcutDefaultUniqueness.test.ts` (no default collides) and
`tests/fixtures/transcript-keyboard-selection-real-app.row2416.mjs` (real app: word, line-end and page motions select
text, then the mode turns off).

## Knowledge collections (local retrieval) — Goal

Source: specs/knowledge-collections.md § Goal

A **knowledge collection** is not a sidebar **Collection** of tasks (`CONTEXT.md`); interface text
always says "knowledge collection" or shows it under Settings → Knowledge.

## Knowledge collections (local retrieval) — Embeddings (optional)

Source: specs/knowledge-collections.md § Embeddings (optional)

- **Provider interface** (`KnowledgeEmbeddingProvider` in `packages/services/src/knowledge`):
  `{ identity, embed(texts, signal) → Float32Array[] }`. `identity` names the endpoint and model;
  vectors are stored with it and are used only while it matches the configured provider.
- Two providers ship. The user picks one in Settings → Knowledge → Embeddings.
- **OpenAI-compatible**: `POST <baseUrl>/embeddings` with
  `{ model, input: [...] }` (at most 32 inputs per request, 60 s timeout, one attempt, no hidden
  retry), through the Host's network transport (the user's proxy and certificate settings).
  A `baseUrl` on this Mac or the local network (the same rule as model providers) needs no API key;
  a public host requires one. The key is saved in the Host's OS-backed credential store under
  `knowledge-embeddings:default`; the renderer can save or remove it but never read it back.
  Identity: `openai-compatible|<baseUrl>|<model>`. Any local server that implements the route
  (Ollama, LM Studio, llama.cpp) works. Redirects are refused (`redirect: "error"`), so passages and
  the key are never resent to another address. Endpoint error text (shown in Settings, stored with
  the index, logged) has the key and anything that looks like a bearer token or API key replaced by
  `[redacted]`.
- **Orvlet Engine** (desktop Local Host only): embeds with the encoder chosen in Settings → Model
  library → **Use for embeddings** (the `orvletEmbeddingModel` setting, `specs/orvlet-engine.md`,
 …

## Knowledge collections (local retrieval) — Per-project search settings

Source: specs/knowledge-collections.md § Per-project search settings

The settings live in `{dataBaseDir}/.orvlet/v2/knowledge/retrieval-v1.json` (mode 0600, atomic,
`{ schemaVersion: 1, workspaces: { <key>: { topN, minSimilarity, mode, metric?, embeddingModel? } } }`;
a record without `metric` means `cosine`), apart from the
collections file so older builds still read that file. An unreadable file means defaults and is
never overwritten; saving then fails with its error. They apply to searches from that project: the
agent's KnowledgeSearch (through the runtime's own workspace) and the Settings test search. **No project**, the MCP bridge and remote projects use the defaults; a remote project
cannot save settings ("Knowledge collections for remote projects are not supported."). Settings →
Knowledge shows **Search settings for this project** with the three controls and **Save**.

## Knowledge collections (local retrieval) — Mac sources

Source: specs/knowledge-collections.md § Mac sources

Notes, the Mail inbox and Calendar on this Mac can be enrolled as sources of the same search, each
on its own and only with its connector on in Settings → Connectors. They are searched with the
collections from local projects (never from remote projects or the MCP bridge), every passage
carries its source and date, passages about one subject that state different facts are reported as
possibly conflicting evidence, and removing a source or turning its connector off deletes its index.
See `specs/knowledge-mac-sources.md` (row 1483). File passages carry `source: { kind: "file",
date }`, the indexed file's modification time.

## Knowledge collections (local retrieval) — Other apps (MCP)

Source: specs/knowledge-collections.md § Other apps (MCP)

With Settings → MCP → **Use Orvlet from other apps** on, the `search_knowledge` MCP tool searches
global collections and the collections of projects open on this Mac's local Host in the answering
window, through `IKnowledgeService.searchForMcpBridge` (the agent tool's workspace resolution and
search). Remote workspaces contribute nothing and results are marked untrusted
(`specs/mcp-server-mode.md`, "Bridge methods").

## Knowledge collections (local retrieval) — Interface: Settings → Knowledge

Source: specs/knowledge-collections.md § Interface: Settings → Knowledge

- **Embeddings**: a **Provider** menu (Off, OpenAI-compatible endpoint, Orvlet Engine; the engine
  entry is shown only when the Host has an engine). For the endpoint: URL, model, API key (Save key
  / Remove key, presence only) and Save. For the engine: the chosen Model library encoder, or
  "No embedding model is chosen. Choose one in Settings → Model library → Use for embeddings." when
  there is none, and **Use Orvlet Engine**. "Keyword search only" when not configured.
- **Collections**: every collection visible from the active workspace, with its scope ("This
  project" or "All projects"), sources, file and chunk counts, skipped files (expandable, with
  reasons), status (Not indexed, Indexing N of M files…, Indexed <time>, Failed: …) and actions
  **Add folder…**, **Add files…** (desktop pickers), a path field, **Reindex**, **Remove source** and
  **Delete** (confirmation dialog). **New collection** asks for name, description and scope.
- **Test search**: a query field and collection menu (All collections or one) that shows the ranked
  results with their citations and scores, the same function the agent calls.

## Knowledge collections (local retrieval) — Verification

Source: specs/knowledge-collections.md § Verification

- `packages/services/test/knowledgeWatch.test.ts` and `knowledgeWatchEmbedding.test.ts`: twelve
  focused cases cover real native notifications, ordinary dot files, atomic saves, source deletion,
  restart catch-up, pause, one lease across two Host service instances, takeover and cross-Host
  revocation, debounce, native errors, cancelled lock admission, blocked publication on disable or
  shutdown, I/O failure retention, last-watched-source removal, separate embedding consent,
  same-size/restored-mtime edits, changed vectors, unchanged hash reuse, untouched manual sources,
  provider/encoder identity changes, revoke-during-batch and no hidden retry after embedding failure.
  The deterministic provider/encoder cases exercise routing and vector storage, not model quality.
- September 27, 2026: the root process ran all four knowledge service suites with **46/46 passing**.
  The worker's native-watch attempt exposed `EMFILE` honestly; the root's real filesystem acceptance
  passed. Existing source inspection/hook tests remain separate from desktop acceptance.
- `node --import tsx scripts/verify-knowledge-watch-host.mjs`: actual source Electron application,
  Settings UI and normal Local Host routing with an isolated profile and a scripted loopback
  embeddings endpoint. Final receipt `orvlet-acp-test-iJptKI/receipt.json` records **6/6 checks**, six
  embedding requests and no renderer errors: Watch without embedding dispatch, explicit
  endpoint/model consent, native atomic-sav …

## Knowledge link import (row 2380) — In the app (row 2380)

Source: specs/knowledge-link-import.md § In the app (row 2380)

`IKnowledgeService.importLinks({ id, urls })` (Host side `knowledgeLinkImportRequest.ts`) takes up to 50 links, fetches them over the
Host's network transport into `links/<collection id>` beside the collections file, adds that folder as one source of the collection
(once) when anything was saved, and starts indexing. Settings → Knowledge → a collection → **Import links…** opens a dialog: one link
per line (blank lines and repeats dropped, `knowledgeLinkImportModel.ts`), **Import** runs it only on click, and the dialog lists every
link with "Saved as Web page / PDF / File (size)" or "Failed: reason" and a "N saved, M failed" summary. Nothing is fetched until Import.

## Permission-aware search across this Mac's sources

Source: specs/knowledge-mac-sources.md § Permission-aware search across this Mac's sources

Parity row 1483 (`specs/openai-announcement-parity-2025-2026.md`, "Collaboration and live
documents"), re-scoped on 2026-10-17 from "Permission-aware cross-application knowledge search"
(which needed enrolled hosted work accounts and two-user permission tests) to a local-first form:
one knowledge search across the user's own sources on this Mac — files in knowledge collections
(`specs/knowledge-collections.md`) plus **Mac sources**: Apple Notes, the Mail inbox and Calendar,
read through the bundled Apple data helper with the grants the user already gave in Settings →
Connectors (`specs/apple-connectors.md`). Each Mac source is enrolled and revoked on its own;
results carry exact snippets and source dates; passages about one subject that state different
facts are reported as possibly conflicting evidence; and a revoked source's index is deleted and
its passages are never returned. Orvlet contacts no account, service or network for this.

## Permission-aware search across this Mac's sources — Enrolment and revocation

Source: specs/knowledge-mac-sources.md § Enrolment and revocation

- `listMacSources`, `enrollMacSource`, `refreshMacSource`, `revokeMacSource` (`{ workspace, kind }`,
  `kind` = `notes`, `mail` or `calendar`). Requests from a remote project are refused ("Mac sources
  can be searched only from projects on this Mac."). Listing is allowed in read-only windows.
- **Enroll** requires the matching connector to be on in Settings → Connectors ("Turn on Notes in
  Settings → Connectors first; …") and starts one refresh. Mac sources are global to this Mac.
- `{dataBaseDir}/.orvlet/v2/knowledge/mac-sources-v1.json` (mode 0600, atomic, under a file lock):
  `{ schemaVersion: 1, generation, sources: [{ kind, enrolledAt, generation }] }`. Every enrol and
  revoke bumps `generation`.
- **Revoke** (Remove) aborts a running refresh, removes the enrolment (new generation), deletes
  `mac-sources/<kind>.json` and fires a change. Nothing in the Mac app is touched.
- **Connector off**: whenever the service reads Mac sources (listing, search, the agent's
  instructions), an enrolled source whose connector is off has its refresh aborted and its index
  deleted before anything is returned; it shows "Not searched: the Notes connector is off…". It stays
  enrolled; after the connector is on again, **Refresh** rebuilds it.
- **macOS permission withdrawn**: a refresh the helper refuses (its tool error) deletes that
  source's index and shows the helper's message.
- **Fences**: a refresh captures the enrolment generation when it starts and publishes its index
  only u …

## Permission-aware search across this Mac's sources — Search

Source: specs/knowledge-mac-sources.md § Search

- Settings → Knowledge **Test search** and the agent's KnowledgeSearch from a local project search
  the visible collections and every enrolled, indexed Mac source together with one set of BM25
  statistics. Mac sources appear as collections named "Notes on this Mac", "Mail on this Mac" and
  "Calendar on this Mac" (ids `kc_mac-notes`, `kc_mac-mail`, `kc_mac-calendar`), so `collection`
  can name one of them. The MCP bridge (`search_knowledge` for other apps) and remote projects never
  search Mac sources.
- **Exact snippets**: each passage's text is the stored chunk of the item, verbatim. Its reference
  is `mac/<kind>/<first 12 hex digits of the SHA-256 of the item id>, lines A–B` (the item's lines),
  which the citation parser reads like a path. Mac source passages carry no citation evidence stamp,
  so the citation check reports them as unverified rather than verified.
- **Source dates**: every result carries `source: { kind, title?, date?, dateKind?, detail? }`:
  files (`kind: "file"`, the indexed file's modification time), notes (title, modified, folder),
  mail (subject, received, sender) and events (title, start, calendar). The tool shows it after the
  reference, for example `— Mail "Re: Offsite venue", received 2026-10-12T09:30:00-04:00, from
  Dana <dana@example.com>`.
- **Conflicting evidence** (`knowledgeEvidenceConflicts.ts`): among the returned passages, those
  from different items or files whose subjects match (note/mail/event title or Markdown heading,
  el …

## Permission-aware search across this Mac's sources — Acceptance

Source: specs/knowledge-mac-sources.md § Acceptance

- `packages/services/test/knowledgeMacSources.test.ts` with a fake helper speaking the helper's MCP
  protocol (`tests/fixtures/apple-data-mac-sources-helper.mjs`) and a real knowledge service on a
  temporary data folder: enrol requires the connector; one search returns a file, a note, a mail and
  an event with exact snippets and source dates; a conflict between a note and a mail is reported
  with the newer one; revoke deletes the index and the next search returns nothing from it;
  connector off deletes the index; a refresh revoked before it publishes writes nothing; a search
  racing a revoke drops the revoked passages; a helper permission error deletes the index; remote
  and MCP-bridge searches never include Mac sources; the automation Mail source still works through
  the shared client.
- Real app (`tests/fixtures/knowledge-mac-sources-electron.row1483.mjs`): the source Electron app
  on an isolated profile in background acceptance mode with the real Local Host, knowledge service
  and agent runtime. Main hands the Host the development helper path
  (`packages/desktop/resources/apple-data/orvlet-apple-data`, a git-ignored build output); the
  fixture places the fake helper there for the run (refusing to run when a real helper is built
  there) and removes it afterwards. It enrolls the three sources in Settings → Knowledge, runs Test
  search (one ranking over a file, a note, a mail and an event with source lines and the conflict),
  has a scripted loopback model call  …

## Retrieval-preprocessing experiment workbench — Collection wiring (row 2001)

Source: specs/knowledge-preprocessing-workbench.md § Collection wiring (row 2001)

Settings -> Knowledge -> **Compare chunking** (`KnowledgeRecipeWorkbench.tsx`) calls `IKnowledgeService.compareRecipes`
(`knowledgeService.ts` -> `knowledgeWorkbenchCollection.ts`). The Host reads the collection's own indexed text files through
the guarded `readKnowledgeDocument` (secret-looking files are left out, as the indexer leaves them out), runs four default
recipes with the keyword ranking and returns the report plus its Markdown table. The user's questions are typed one per
line as `question => file | optional marker`. Read-only: nothing is indexed, saved or sent; no encoder, so `method` is `bm25`.
Contract: `packages/shared/src/knowledge-workbench.ts`. Tests: `tests/knowledge-workbench-collection.row2001.test.ts`.
Real app: `tests/fixtures/knowledge-subquery-workbench-real-app.row1999-2001.mjs`.

## LaTeX paper workspace — Voice editing

Source: specs/latex-paper-workspace.md § Voice editing

1. The file must be a loaded, valid UTF-8 text file of the project, and the quote must occur in it
   (with several occurrences, `--occurrence` is required). These are checked before anything is
   transcribed.
2. The recording is a regular WAV, MP3, M4A, AIFF, FLAC or CAF file of at most 25 MiB. It is read
   from disk: `dictate` never starts the voice helper and never opens a microphone, so it needs no
   macOS permission. A live dictation is recorded first by any tool the user likes.
3. The Whisper checkpoint is `--whisper` (an absolute folder: CTranslate2 `model.bin` or original
   `model.safetensors`), else the one chosen in Orvlet's Settings → Voice
   (`voiceWhisperModelPath` in the desktop settings file the CLI's voice input reads). Without one
   the command fails and names both options. Nothing is downloaded.
4. The CLI starts a private Orvlet Engine with the launcher of `specs/cli-voice.md` ("Private
   engine": `ORVLET_ENGINE_EXECUTABLE` or the installed app's engine, a random in-memory token,
   127.0.0.1 only), uploads the recording to its `POST /v1/audio/transcriptions` with the checkpoint
   folder as `model` (`specs/voice-silero-whisper-v153-row1124.md`, "File transcription") and stops
   the engine when the answer arrives. Audio and transcript never leave the Mac. Any transcription
   failure exits 1 with one line and writes nothing: an engine refusal names its status and message,
   a timeout says "Transcription timed out", and any other error (a refused lo …

## Learned shortcut replay (row 1981) — Replay

Source: specs/learned-shortcut-replay.md § Replay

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

## Learned shortcut replay (row 1981) — Interface

Source: specs/learned-shortcut-replay.md § Interface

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

## Start tasks from Linear issues (ledger row 1675) — Key custody (Settings → Connectors → Linear)

Source: specs/linear-issue-tasks.md § Key custody (Settings → Connectors → Linear)

- The key lives only in the Local Host's encrypted credential store (`credentials.json`, OS-backed
  encryption, key `linear:api-key`). The renderer's generic credential service refuses every
  `linear:` key (read, save and delete); only the Local Host's `ILinearService` (channel `linear`)
  touches it, and no method returns it.
- `ILinearService`: `getKeyStatus()` (`{ saved }`, no request), `saveKey({ apiKey })` (format
  check, then save; makes no request), `checkKey()` (the `Viewer` query; answers
  `Connected as <name>` or the mapped error), `removeKey()`. Requests use the Host's network
  transport (proxy settings) and are refused while **Work offline** is on.
- Settings → Connectors → **Linear** has a password field with **Save**, **Check** and **Remove**,
  and shows whether a key is saved. The field is cleared after saving; the key is never shown,
  logged or sent back to the renderer.
- Test-only endpoint: the Host reads `ORVLET_LINEAR_TEST_API_URL` only when it is an `http:` URL on
  `127.0.0.1`, `localhost` or `[::1]` (as `ORVLET_ACCOUNT_CONNECTORS_TEST_API_BASE_URL`); any other
  value is ignored with a warning. Production always uses `https://api.linear.app/graphql`.

## Start tasks from Linear issues (ledger row 1675) — Linear MCP server

Source: specs/linear-issue-tasks.md § Linear MCP server

- When the user already has a Linear MCP server in Settings → MCP (any name; the tab asks for the
  server name, default `linear`), the tab can use it instead of an API key. Calls go through the
  owning Host's MCP inspector call (`IMcpSyncService.callWorkspaceMcpToolFromInspector`) for the
  dialog's workspace, so the project's MCP permission rules apply: a deny rule refuses, an allow rule
  runs, otherwise the dialog shows the agent's confirmation title with **Run once** and **Cancel**
  and sends `confirmed: true` only after **Run once**.
- Tools: `list_issues` (`{ limit: 50, label?, team?, cursor? }`), `get_issue` (`{ id }`), and for the
  comment `create_comment` or, when the server offers only that, `save_comment`
  (`{ issueId, body }`). The tool result (JSON in `structuredContent` or in the first text content)
  is validated with the same bounds as the API client (title ≤ 1 KiB, body ≤ 128 KiB, identifier
  pattern, `https://linear.app/` URL); anything else is refused, never truncated into a prompt.
- The same rules hold: the digest is computed over the same fields (SHA-256, WebCrypto in the
  renderer, equal to the Host's digest), **Create** reads the issue again with `get_issue` and
  refuses a changed issue, and the status comment is posted only after the confirm card (below),
  with the card's **Post comment** click as the confirmation of that one call.

## Start tasks from Linear issues (ledger row 1675) — Watching a label (automation trigger)

Source: specs/linear-issue-tasks.md § Watching a label (automation trigger)

- `createLinearLabelWatch(...).poll(now)` runs only when an automation the user created and can see
  fires: the automation editor's trigger **When a Linear issue gets a label** (`linear-label`:
  `label` 1–200 characters, optional `teamKey`, **Check every** `pollSeconds` 60–3600, default
  300). Like other event triggers it is for local projects, the automation has no cron schedule,
  and its runs are new tasks in **Ask before changes**. Nothing polls without an enabled
  automation with this trigger; turning it off stops polling.
- The cron scheduler owns timing and claims (`specs/automation-triggers.md`). At each due poll it
  asks the Local Host through Main with runtime-validated messages
  (`automation-linear-issues-request { requestId, automationId }` →
  `automation-linear-issues-result { requestId, issues | null, error? }`). The Host re-reads the
  automation (enabled, active, local, trigger `linear-label`), loads the key and lists one page of
  issues with that label (and team) using the stored trigger, never values from the request. The
  key never leaves the Host. Main relays only the reply of the Host it asked.
- The watch state persists with the automation's event state: `lastSignature: "linear:<since>"`
  and `seenEventIds` (the last 200 issue ids). The first poll records a baseline and starts nothing,
  so existing issues never start tasks. A later poll starts one task for the oldest issue created
  after the baseline and not seen before; other new issues stay …

## Link preview cards — Setting

Source: specs/link-previews.md § Setting

Settings → **Privacy** → **Link previews**:

## Linked places, place cards and itinerary selection — Optional basemap

Source: specs/linked-places.md § Optional basemap

The schematic stays the default. A user may choose a local MBTiles/PMTiles tile pack or a consented
tile URL in Settings → Appearance → Places map background; a card then offers **Show map
background**, which draws the same points and route over those tiles with their attribution. There
is no default tile host and no routing service. See `specs/places-basemap.md`.

## Linked pull requests — Pull requests across projects

Source: specs/linked-pull-requests.md § Pull requests across projects

Git settings → **Pull requests across projects** (row 3202; Git settings open from a project's menu →
**Git & worktrees** in the current layout, Settings → Git in the classic one) lists every open project's pull requests in
one place, with an Open / Closed / All filter and Refresh. It reuses the same cached `listPullRequests`
read as the task's Git pane; a project that cannot list (not signed in, no GitHub remote, a remote
workspace that is disconnected) is named with its reason instead of disappearing. Rows open the pull
request's address in the system browser. The per-task pane keeps the Code tab, merge and review actions.
A row's key includes the project and repository, so the same pull-request number in two projects stays two
rows (`packages/ui/test/crossProjectPullRequests.row3202.test.ts`).

## Live security guidance while the agent edits (row 1776) — Setting

Source: specs/live-security-guidance.md § Setting

- **Security guidance after edits** is off by default and set per project, in the same user-level
  file as format-after-edits, `~/.orvlet/cli/auto-format.json`:
  `{ "version": 1, "projects": { "<project identity>": { "enabled": true, "securityGuidance": true } } }`.
  `enabled` (format after edits) and `securityGuidance` are independent; either may be absent.
  A project entry with neither flag true is removed. The project key is
  `workspaceIdentity?.trim() || workspacePath`. A repository cannot turn it on.
- Settings -> Command sandbox shows a second switch on the **Format after edits** card:
  "Security guidance after edits" with the sentence "Checks the lines the agent adds against
  Orvlet's local security rules and adds a warning to the result. It never blocks or reverts an
  edit."
- The Host reads and writes it through `ISystemService.getAutoFormatSettings` /
  `setAutoFormatSettings` (the update carries `securityGuidance`; omitted fields keep their value).
  The agent reads it through `FormatterPort.securityGuidanceEnabled` before each edit result.

## LM Studio speculative decoding load configuration — User behavior

Source: specs/lmstudio-speculative-decoding-config-v153-row-661.md § User behavior

On Settings → Local models, a chat model can be loaded with an explicit speculative decoding
configuration supported by the installed LM Studio CLI. The user chooses the mode and its options
in Orvlet before the load starts. The options cover Draft MTP, Draft Simple with a selected draft
model, and the supported draft token count, minimum draft length, and minimum continuation
probability settings. The ordinary Load action remains available for loading without a requested
speculative override.

## Agent aids for local models — Content-aware reduced view

Source: specs/local-model-agent-aids.md § Content-aware reduced view

- **JSON** (a top-level array, or the largest top-level array property such as `{"items": [...]}`):
  a table of the first five rows, the last three, every error row (an error/exception/stack field,
  `ok`/`success: false`, a 4xx/5xx `status`, a failed `status`/`level`, or an error message) and up
  to ten outlier rows (a numeric value more than six median absolute deviations from its column's
  median). Up to ten columns are shown; error fields of other columns are appended to error rows.
  Unparseable JSON is reduced as a log.
- **Unified diffs:** every file header and every hunk header, changed lines in order while they
  fit, runs of unchanged lines as `[n unchanged lines]`, and lockfile hunks (pnpm, npm, yarn, bun,
  Cargo, Gemfile, poetry, uv, Pipfile, composer, go.sum, SwiftPM, CocoaPods, mix, pub, Nix, NuGet)
  as their hunk headers plus one `[lockfile: n hunks collapsed, +a -b lines]`; a hunk none of whose
  changed lines fit is one note `[+a -b changed, u unchanged lines not shown]`. Hunks are delimited by their header line counts;
  combined-diff (`@@@`) and miscounted hunks end at the first line without a hunk marker.
- **Search hits** (`path:line:text`, at least 60% of lines): grouped by file with each file's hit
  count, hits filled round-robin so every file shows its first hits, the rest named by line.
- **Logs** (any error, stack-trace or failing-test line): every such line, including whole Python
  tracebacks, JavaScript/Java/Go/Rust/Swift stack frames and `F …

## Local music with YuE2 (row 2671) — Transcribe in the app (row 2671)

Source: specs/local-music-yue2.md § Transcribe in the app (row 2671)

Settings → Media has a **Transcribe** tab. `IMediaCreationService.listTranscribeRoutes` offers the local music tool routes whose
note contains the word `transcribe`; `transcribe({workspace, routeId, audioPath})` runs that route's tool as
`<python> <tool.py> transcribe --yue-dir D --models-dir M <audio>` (only those two flags are copied from the route command) and
returns the tool's stdout (an ABC score for `scripts/media-tools/orvlet_yue2.py`). The audio must resolve inside the project
(links out of it are refused) and be at most 200 MB; one run, no retry, no job record. The Local Host owns it like every media call.

## Local speech output guards (row 2024) — Acceptance

Source: specs/local-speech-output-guards-row-2024.md § Acceptance

1. Real WAV fixtures made locally with ffmpeg (a 220 Hz speech-like tone, digital silence, a
   truncated take, a take ending in silence, and a 220→440 Hz octave jump) decode and measure to
   the documented durations, dBFS, trailing silence and pitch within tolerance.
2. The decision table maps those fixtures to accept / stop / redraw with the reasons above.
3. The service renders again only for a redraw, passes only allowlisted controls to `orvlet speech`,
   reports dropped controls, stops a silent take, and stops redrawing at the count and time bounds.
4. Settings → Voice exposes the toggle, thresholds, bounds and allowlist; a change is saved through
   the settings service and an invalid value is rejected by the stored-settings schema.
5. The existing single-render path is unchanged when the guards are off.

## Local speech output guards (row 2024) — Verification

Source: specs/local-speech-output-guards-row-2024.md § Verification

- `packages/services/test/speechOutputGuard.row2024.test.ts` (11 tests): delivery-control parsing,
  expected-duration arithmetic, decision order, and the service loop with a stub `orvlet speech`
  that copies real fixtures — redraw, silent stop, the count and time bounds, the cross-reply pitch
  reference, guards off, controls-only text and an undecodable WAV.
- `packages/services/test/speechOutputGuardWav.row2024.test.ts` (8 tests): the committed ffmpeg WAV
  fixtures and the manifest's recorded decisions.
- `packages/ui/test/speechOutputGuards.row2024.test.tsx` (4 tests): the Settings → Voice controls and the
  stored-settings ranges.
- `packages/shared/src/validationAppSettings.ts`: the stored-settings ranges, checked by typecheck
  and the settings DOM test (invalid values are refused in the form).

## Local speech routes, consented voice profiles and designed voices — Routes

Source: specs/local-speech-routes.md § Routes

- **Capability labeling in Settings → Voice (row 2670)**: Settings → Voice lists Qwen3-TTS (`Base` for **Voice cloning**, `VoiceDesign` for **Instruction voice design**), VoxCPM2 (**Zero-shot TTS**, **Voice cloning**), Fish Audio S2 Pro (**Zero-shot TTS**, **Voice cloning**, **Inline prosody tags**), IndexTTS / IndexTTS2 (**Voice cloning**), Zonos 2 (**Zero-shot TTS**), and OmniVoice (**Zero-shot TTS**, **Voice cloning**, **Instruction voice design**) with explicit capability badges and pre-download license disclosures.
| `granite-speech5` | speech to text (`en`, multilingual ISO-639 codes, `auto`; row 2415) | `ibm-granite/granite-speech-5.0-470m-turboctc`: `config.json` (`model_type: granite_speech`), `model.safetensors`, `tokenizer.json` | Apache-2.0 |
| `phonon2` | speech to text (`en`, `fr`, `de`, `es`, `it`, `pt`, `auto`; row 2415) | `mlx-community/Phonon-2`: `config.json` (`model_type: phonon`), `model.safetensors`, `tokenizer.json` | CC-BY-4.0 |
| `ming3-asr` | speech to text (`en`, `zh`, `ja`, `ko`, `yue`, `auto`; row 2415) | `mlx-community/Ming-3.0-asr-tiny-4bit`: `config.json` (`model_type: ming3_asr`), `model.safetensors`, `tokenizer.json` | Apache-2.0 |
| `whisper` | speech to text (row 2923) | `mlx-community/whisper-large-v3-turbo`: `config.json` (`model_type: whisper`), `weights.safetensors` | MIT |
| `canary` | speech to text (row 2923) | `CogniSoftOrg/canary-1b-v2-mlx-bf16` (MLX conversion of `nvidia/canary-1b-v2`): `config.json`, `model.safetensors`, `tokeniz …

## Local speech routes, consented voice profiles and designed voices — Desktop (rows 414, 579, 1271)

Source: specs/local-speech-routes.md § Desktop (rows 414, 579, 1271)

Settings → Voice:

## Local task event archive (`orvlet task-events`) — Verification

Source: specs/local-task-event-archive.md § Verification

- `apps/orvlet-cli/packages/core/test/task-lifecycle-recording.test.ts`: a real `AgentRuntime` with a
  scripted model reports start/completed and start/failed for two task turns with tool counts and
  names, nothing for `/compact` or a temporary chat, and no prompt text, path, key, tool argument or
  error message.
- `apps/orvlet-cli/packages/cli/test/task-event-archive.test.ts`: default off and nothing created,
  archived fields and keyed references, duplicate and stale refusal, selected kinds, retention by
  days and by count, disable keeping everything and adding nothing, the recorder stopping at once,
  export contents and mode, refused overwrite, `clear` consent.
- `apps/orvlet-cli/packages/cli/test/task-event-report.test.ts`: classification, Wilson and
  Newcombe intervals, a synthetic two-week archive compared with its previous week (denominators,
  adverse outcomes, provenance ids, medians, small-sample note), a labelled manual estimate only,
  corrections and deletion reaching the report and export, report file mode, invalid options.
- Real CLI (`tests/fixtures/task-event-archive-cli-row-609.mjs`): the built `orvlet.cjs` with a
  disposable home and a loopback model server, under `sandbox-exec` with outbound network denied
  except loopback: off by default, `exec` archives nothing; enable; successful and failing `exec`
  runs archive start/completed and start/failed once each; a restart keeps settings and events;
  disable; a later `exec` adds nothing and nothing is …

## Local transcript alignment — Desktop entry point: `/align-transcript`

Source: specs/local-transcript-alignment.md § Desktop entry point: `/align-transcript`

The user reaches alignment from the desktop composer of a local task with `/align-transcript` (a
local command like `/meeting-notes`; `specs/core-slash-commands.md`). It never sends a message to the
task, never creates a model turn and never writes into the project. It runs in the new-task composer
too. A task on another computer refuses it ("Transcript alignment runs on this Mac; open a local
task."), because the engine and the files are on this Mac. A desktop without the engine media bridge
(the web host) does not offer it.

## OpenAI-compatible local `/v1/videos` (row 1630) — Engine port (desktop: Engine → Main → Local Host)

Source: specs/local-video-endpoint.md § Engine port (desktop: Engine → Main → Local Host)

In the desktop app the same OpenAI-shaped routes are on the Orvlet Engine's port (the key gateway,
`specs/orvlet-engine-api-keys.md`, and the loopback API behind it). The engine makes no video and
keeps no video state: the desktop Local Host's media-creation job (`specs/media-creation-jobs.md`) of
the key's project is the single owner, exactly as if the user had submitted it in Settings → Media →
Create, and long clips use its windows (`specs/video-long-windows.md`, "Desktop").

- **Who may ask.** Only a named API key with the new **`media`** scope ("Videos made by a project's
  media jobs (/v1/videos)" in Settings → Engine API → API keys), which must be bound to a local
  project when it is created (the same binding as `mcp`; a remote project cannot be bound). The key
  gateway checks the scope per route shape (`/v1/videos`, `/v1/videos/{id}`, `/{id}/content`,
  `/{id}/cancel`, `/{id}/retry`; ids are `video_<32 hex>`) and names the key to the loopback API with
  the in-process gateway secret (`X-Orvlet-Api-Key-Id`); a request without a verified key id (Orvlet's
  own loopback token, the LAN key, an agent key) is refused 403, so no project is ever guessed. Videos
  are not offered over the LAN gateway.
- **Relay.** The engine (`EngineAPIVideoBroker`) sends `event apiVideos {id: "av_<24 hex>", op: "http",
  keyId, method, path, contentType, body (base64, at most 4 MiB)}` and waits at most 90 s for
  `apiVideosResult {id, status, json | file, filename}`; a client that hangs up sends `op: "cancel"`
  and nothing is answered. JSON bodies are passed back as Main wrote them (Main keeps them under
  48 KiB of control line). A `file` answer must be the resolved path of a regular `.mp4` inside a
  `.orvlet/media/` folder; anything else (a symbolic link out, a missing file) is 404, and the engine
  streams it with `Content-Disposition: attachment; filename="<id>.mp4"`.
- **Main** (`orvletEngineApiVideos.ts`) checks the key (`media`, unexpired, a bound project; …

## OpenAI-compatible local `/v1/videos` (row 1630) — Not built

Source: specs/local-video-endpoint.md § Not built

- `input_reference` on the engine port (use a project file in Settings → Media, or `orvlet serve`).
- `DELETE` on the engine port (the clip stays a project file).
- OpenAI's remix, edits, extensions, characters and thumbnail/spritesheet variants; `expires_at`.
- Audio in the generated clip.

## Loop monitor — Setting

Source: specs/loop-monitor.md § Setting

- It is edited in Settings → **Agent behavior** → **Stream rules** → **Loop monitor** (a switch,
  the action and the threshold). Only the user file counts; a `loopMonitor` in a project file is
  ignored. An invalid value is reported like an invalid rule and the monitor stays off.
- Like stream rules, it is read when the task's runtime starts; a running task keeps what it
  started with, and saving rebuilds prewarmed new-task drafts.

## Language servers (LSP) for agents and the file editor — Protocol (`ILanguageServerService`, channel `language-servers`)

Source: specs/lsp.md § Protocol (`ILanguageServerService`, channel `language-servers`)

- `connect({ workspacePath, workspaceIdentity?, filePath, clientId })` →
  - `{ status: "ready", connectionId, serverName, languageId, rootUri, reused }`;
  - `{ status: "none", extension, suggestion? }` — no server handles the extension; `suggestion`
    names a built-in server and its install command when one would;
  - `{ status: "untrusted", serverName, message }` — the folder is not trusted for automation;
    nothing was started;
  - `{ status: "blocked", serverName, message }` — the server failed to start five times within
    a minute (`@orvlet/shared/restart-backoff`); it starts again only after **Try again** in
    Settings → Language servers;
  - `{ status: "failed", serverName?, message }`.
  `clientId` is a random id the renderer creates once per page load. `connect` for a live
  connection of the same key and server returns it (`reused: true`) when the `clientId` matches;
  a different `clientId` (the window reloaded, so its old `LSPClient` is gone) shuts the old process
  down and starts a new one, because a server accepts only one `initialize`.
- `send({ connectionId, message })`: one JSON-RPC 2.0 message as JSON text, at most 16 MiB. A
  message for an unknown or closed connection is refused with "The language server connection
  closed." (stale-connection rule: ids are never reused). The Host rewrites the first `initialize`
  request: `processId` becomes the Host's pid, `rootUri`/`rootPath`/`workspaceFolders` the checked
  workspace, and `initializationOptio …

## macOS Native Preview and Renderer UI Diet — 1. Office Quick Look & Lightweight OOXML Metadata Preview

Source: specs/macos-native-preview-and-ui-diet.md § 1. Office Quick Look & Lightweight OOXML Metadata Preview

- Displays the document file name, semantic Office format badge (`Spreadsheet`, `Document`, `Presentation`), formatted byte count, and a lightweight zero-dependency OOXML ZIP/XML summary (sheet names/count for `.xlsx`/`.xlsm`, extracted document title and text paragraphs for `.docx`, slide count/dimensions and slide text outline for `.pptx`, or a clean binary summary for legacy OLE `.doc`/`.xls` and synthetic buffers).
- Exposes **Open in macOS Quick Look** (wired to `platform.localFileAction("quick-look", sourcePath)` or `platform.previewLocalFile(sourcePath)`) and **Open in Default App** (wired to `platform.localFileAction("open", sourcePath)` or `platform.openExternalFile(sourcePath)`). Controls disable cleanly when no local path or desktop `IPlatformService` binding is present.
- Corrupted or non-ZIP payloads never crash the renderer; explicit caller `error` props render an `alert` error state, while unparseable binary payloads fall back to a clear Quick Look guidance message.
- **Contextual native `Print…` dialog (`PlatformChannels.PrintDocument`)**:
  - Electron Main (`packages/desktop/src/main/desktopPrintDocument.ts`) handles `orvlet:print-document` with per-sender concurrency protection (`error: "print_in_progress"`). When `html` is provided, Main validates size bounds (max 10 MiB), strips `<script>` elements defensively, injects a strict offline Content-Security-Policy (`default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;`), renders the pri …

## Native macOS workbench shell — Auxiliary window roles and opt-in native window tabbing

Source: specs/macos-native-swiftui-wkwebview-shell.md § Auxiliary window roles and opt-in native window tabbing

Opt-in native macOS window tabbing (`setNativeWindowTabbing({ enabled })`, off by default) applies
exclusively to independent main windows (`window.tabbingIdentifier = "tools.orvlet.main-window"`,
`window.tabbingMode = enabled ? .automatic : .disallowed`). All auxiliary windows explicitly enforce
`window.tabbingMode = .disallowed` with no tabbing identifier. `⌘T` remains strictly owned by the
in-workbench tab bar (`newTab`), and untabbed windows never show an always-visible second tab strip.

## Native macOS workbench shell — Native operations

Source: specs/macos-native-swiftui-wkwebview-shell.md § Native operations

- NSOpenPanel selects folders and files. NSSavePanel writes explicitly supplied bytes to the
  user-selected file. NSWorkspace opens allowed URLs, local files and Privacy & Security panes,
  and reveals items in Finder. A native confirmation precedes opening potentially executable
  files. Quick Look uses QLPreviewPanel, verifies file readability and panel availability, and
  returns an explicit `BridgeOperationResult` (`success` and optional `error`). `shareLocalFile`
  validates an absolute local regular file path (rejecting missing files, directories, symlinks,
  remote paths, traversal, and unreadable paths) and presents an owner-window
  `NSSharingServicePicker`, cleanly handling cancellation or window close during presentation.
- Local document proxy (`setRepresentedFilename`) validates existing local paths off Main and
  binds `window.representedURL` while preserving the status-first window title; `null`, remote,
  missing, invalid, or reloaded/settings contexts clear `window.representedURL = nil`.
- Native print and vector PDF export: `printPageToPdf` serializes concurrent jobs and invokes
  `WKWebView.pdf(configuration:)` (`createPDF(configuration:)`) on a clean offscreen print-only
  `WKWebView` (disposable data store, JavaScript disabled, external navigation blocked) when
  printable HTML is supplied (such as presentation slides from `pptx-preview-viewer.tsx`) or on
  the active `WKWebView` otherwise, returning bounded PDF bytes. `printDocument` uses
  `WKWebView.p …

## Magic keywords — Settings

Source: specs/magic-keywords.md § Settings

Settings → **Agent behavior** → **Magic keywords** (`magicKeywords` in app settings, read field by
field; a bad entry is dropped without invalidating other settings):

## Magic keywords — Composer

Source: specs/magic-keywords.md § Composer

- While the draft contains keywords, a row of chips above the input shows each match:
  "ultrathink → High reasoning", "quick → Low reasoning · Local/small-model". A chip whose effect
  cannot apply says why ("High reasoning is not offered by <model>", "<model> is not configured");
  that part is skipped.
- Each chip has **Ignore** (×): the keyword is not applied to this message (the draft keeps the
  word). Ignored keywords reset when the draft is sent or cleared.
- On send, the effects are applied to the submission's frozen execution configuration
  (`createComposerSubmissionConfig`): the model selection (and its reasoning level) only.
  `mode` and `planEnabled` are copied unchanged. The message text is sent as typed, followed, when
  a matching keyword has an instruction, by a blank line and one line per such keyword in settings
  order: `[<word>] <instruction>` (`appendMagicKeywordInstructions`). The chip reads
  `orchestrate → adds “<first 60 characters>”`; Ignore also drops the instruction.
- A model effect applies only when the model is configured and enabled on the workspace's Host.
  A reasoning effect applies only when the resulting model offers that level; otherwise the
  model's current level is kept.
- The composer's own model and reasoning pickers are not changed: the next message uses them
  again. Because the runtime runs each submission with its own selection, the transcript shows
  the usual model change notice when a keyword switched the model.
- Keywords a …

## Managed external engine installs (row 1631) — Local runtime detection and the memory lease broker

Source: specs/managed-engine-installs-row-1631.md § Local runtime detection and the memory lease broker

- Settings → Local models shows a **Managed engines** group with each recipe's state, and the
  llama.cpp entry under **Not running** offers **Start** for an installed managed build when
  port 8080 is free.
- **Enroll for memory leases** enrolls the managed engine in the row 1628 broker
  (`specs/unified-memory-lease-broker.md`) with runtime `llama.cpp`, its loopback address,
  unload method `none` (a single-model `llama-server` has no unload API) and the managed start
  command (absolute executable and arguments). The broker's Start runs that command itself, so
  its escalation rule (SIGTERM, then SIGKILL, only for the very process it spawned) applies
  only to a process Orvlet started. A user's own llama.cpp is never enrolled by this action.
  Only one of the two Starts can bind port 8080; the second fails without signalling the first.

## Managed MLX LM increment for original row3249

Source: specs/managed-mlx-lm-lifecycle-row-3249.md § Managed MLX LM increment for original row3249

Existing native directory picker returns an existing checkpoint below configured local
Model library roots. Revalidate canonical metadata/tokenizer/shards/weights before each
Start; refuse remote code. Models are read in place, never downloaded/copied/mutated.
Run the official `mlx_lm.server` module with canonical model and loopback port 8028,
no speculative/draft model or remote-code flag. Reuse private HOME/HF/cache/tmp,
offline flags, no telemetry, outbound sandbox and explicit model-write denial.
HF_HUB_CACHE points to the already validated private HF directory so upstream cache
listing works without creating or inspecting a user cache.
Use the existing watchdog, listener PID sampling, retained log and observed exit.
Readiness checks upstream `/health` status=ok and `/v1/models` canonical path with owned
listener samples before and after. Health and listing can succeed while loading is pending.
Start therefore remains starting until one non-streaming, one-token local completion for
the canonical selected model succeeds with validated model/usage fields. The probe runs
once under the existing startup deadline; failure, quitting, owned exit or lost listener
ownership follows the manager's existing failed-start termination path. It is never retried.
The successful completion is followed by a fresh health and listener check. Version remains
install-verified and sealed. Start performs this minimal local inference; no model download
or external request is added. Never fabricate …

## Managed policy (administrator settings and requirements) — Managed settings

Source: specs/managed-policy.md § Managed settings

Keys in `managed-settings.json` are validated with the settings patch schema and override the user's
values. `ISettingService.update` drops managed keys from a patch; the raw settings editor
(`specs/raw-config-editor.md`) and Settings → Experimental (`specs/experimental-features.md`) show them
as set by the administrator. An invalid file is ignored (it fixes nothing).

## Managed policy (administrator settings and requirements) — Administrator switches (row 3125)

Source: specs/managed-policy.md § Administrator switches (row 3125)

- `allowRemoteAccess`: remote control and LAN/Tailscale sharing. The listener binds loopback only,
  only loopback is offered as an address, paired devices are dropped, and pairing is refused. Settings →
  Remote control says "Not allowed by your administrator."
- `allowWebhookIntake`: the local webhook port. Webhook, GitHub webhook and MCP-event automations do
  not listen and show "Not allowed by your administrator."
- `allowCookieImport`: importing browser cookies (Chrome/Chromium, Safari and Firefox). The import
  returns before any browser profile, cookie file or Keychain entry is touched.
- `enablePreviewTunnel`: local-first loopback preview tunnel (`/api/preview/tunnel`, `specs/preview-loopback-tunnel.md`).
  `false` (or an unreadable/invalid policy file or `managed-settings.json` lock of `enablePreviewTunnel: false`)
  fails closed, refuses new tunnel upgrades with `x-orvlet-tunnel-disabled: 1`, and immediately terminates
  all active tunnel sockets via the live policy watcher.

## Managed policy (administrator settings and requirements) — Managed requirements

Source: specs/managed-policy.md § Managed requirements

- **Guards fail closed by default.** A managed hook without `onFailure` is `block`: when it cannot
    start, times out, exits with a status other than 0 or 2 or prints invalid hook output, the tool
    call, prompt or model switch it guards is denied naming the hook (`specs/hooks.md`, "Fail-closed
    hooks"). The administrator may write `"onFailure": "allow"` for a hook that should only warn.
  - They run whatever the user's `hooks.enabled` says, also with the restricted profile active,
    in safe mode and in headless restricted mode, and before the user's, workspace and plugin hooks
    of the same event. The configuration factory (`applyManagedHooks` in
    `apps/orvlet-cli/packages/adapters/src/config/config-factory-support.ts`) attaches them as the
    runtime-only `hooks.managed`, which no user or project file can set, and the app runtime
    configuration keeps them even when a caller supplies its own hook configuration.
  - Their transcript rows name the source "Administrator" (`sourceKind: "managed"`). They are not
    listed or editable in Settings → Hooks, and like project and plugin hooks they cannot replace an
    MCP tool result.
  - A file that fails to validate fails closed as below and runs no managed hook.
- **Update controls (row 3126).** In managed-settings, locking `automaticUpdateCheckEnabled` to `false`
  turns the update check off (automatic and the Check for updates click answer "Update checks are
  turned off by your administrator." and make no req …

## Managed policy (administrator settings and requirements) — Enforcement (single owner per decision)

Source: specs/managed-policy.md § Enforcement (single owner per decision)

| Decision | Owner | Behavior |
| --- | --- | --- |
| Permission mode of a new task | bootstrap `resolveAppRuntimeConfig` | A requested, persisted or configured mode that is not allowed starts as the least permissive allowed mode. |
| Changing the mode (menu, ⌃⇧M, `/mode`, protocol, ACP) | core `applyRuntimeExecutionState` | Refused with "Your administrator doesn't allow “Full access” on this computer." The mode is unchanged and nothing is persisted. |
| Granting Full access from a permission prompt | core `grantPermissionFullAccess` | Refused with the same sentence when `yolo` is not allowed. |
| Resuming a task | core `resumeSession` | A stored mode that is not allowed continues as the least permissive allowed mode. |
| Tool-call checks | core `readRuntimePermissionMode` / `readRuntimeExecutionState` | Always read the clamped mode, whatever reached the configuration. |
| Sandbox of each command | adapters `CommandSandboxSettingsStore.resolve` | The task, project or default policy's mode and network become the least permissive allowed ones (`applyManagedSandboxRequirements`); this applies even when the user's settings file is invalid. |
| Leaving the sandbox (`dangerouslyDisableSandbox`, the on-failure retry) | core Bash handler (`assertLeavingSandboxAllowed`, `askToRetryOutsideSandbox`) with the store's `managedLimits` | Without `full-access` in `allowedSandboxModes`, an escape is refused before it asks and the retry is never offered. |
| Turn grants (RequestPermissions) |  …

## Managed policy (administrator settings and requirements) — Interface

Source: specs/managed-policy.md § Interface

- The composer's mode menu reads the requirements through the workspace's command sandbox view
  (`CommandSandboxSettingsView.managedRequirements`): a disallowed mode is disabled with "Not allowed by
  your administrator." and ⌃⇧M skips it.
- Settings → Plugins shows the block reason under a blocked plugin and disables its switch while it is
  off.
- Settings → Command sandbox shows "Your administrator limits the sandbox choices on this computer"
  (with the file error when there is one) and disables disallowed modes and network choices with
  "(not allowed by your administrator)".

## Manual updates from a signed release feed — Automatic check (row 2609)

Source: specs/manual-in-app-updates.md § Automatic check (row 2609)

Settings -> What's new has **Check for updates automatically**, on by default (`automaticUpdateCheckEnabled`;
a missing value means on). Main owns the schedule (`packages/desktop/src/main/updates/automaticUpdateCheck.ts`):

## Manual updates from a signed release feed — Install and restart journey (row 2096)

Source: specs/manual-in-app-updates.md § Install and restart journey (row 2096)

Settings -> What's new shows **Install & Restart** (macOS) beside **Open disk image** once a download is verified.

## maya2-native on MLX (row 2717) — Surfaces

Source: specs/maya2-native-mlx.md § Surfaces

- CLI: `orvlet speech say --route maya2-native --model-dir <folder> [--voice Ahana] [--language hi] --text ... --out file.wav`.
- Settings → Voice → Local speech models: the "Maya 2 Native folder" row (`localSpeechMaya2ModelPath`) and, in the maya2-native card,
  "Try Maya 2", which speaks a Hindi sentence in the Ahana voice through `synthesizeLocalSpeech` (route `maya2`).

## Always-loaded MCP tools (row 1678) — Who marks a tool

Source: specs/mcp-always-loaded-tools.md § Who marks a tool

- **The user**, per tool, in Settings → MCP → a server's **Inspect** dialog → Tools: the **Always
  load** switch. It is stored on the server entry as `alwaysLoadTools`, a map from the server's own
  tool name to `true` (always load) or `false` (never always load, even when the server asks), at
  most 200 entries. The setting is local: it lives in the same MCP configuration file as the
  server, is never sent anywhere and applies to that server's entry only.
- **The server**, per tool, with the tool metadata flag `_meta.alwaysLoad: true` in its `tools/list`
  result. Only the boolean `true` counts. The user's `false` wins over the flag.

## MCP Apps — Apps page (outside a chat)

Source: specs/mcp-apps.md § Apps page (outside a chat)

Settings → **MCP Apps** lists the apps that connected MCP servers offer and opens one without a
task. It uses the MCP status process that already answers `mcp/list` and the MCP inspector
(`specs/mcp-server-mode.md`, "Part 2"), so it never starts a connection of its own beyond the
status listing the MCP settings page already performs.

- **Listing.** `mcp/listApps { workspace }` → `{ apps: [{ serverName, toolName, title?,
  description?, resourceUri, visibility }], connectedServers }`: one entry per `ui://` resource of a
  connected server (the same `_meta.ui` parsing as in chat), named by the tool that opens it; a
  model-visible tool wins over app-only tools of the same resource, which the app calls from
  inside. At most 500 apps. The page first refreshes statuses with `mcp/list` for the active project (with the same
  server list Settings → MCP sends, so the status process keeps one set of connections), then lists apps
  grouped by server, with a notice when no server is connected or none offers an app. Only local
  and remote projects the window already shows are used; the workspace identity rule applies.
- **Opening.** **Open** reads the resource with `mcp/appReadResource { workspace, serverName, uri }`
  (same checks as `session/mcpApp/readResource`: `ui://` only, server connected, MIME type
  `text/html;profile=mcp-app`, ≤ 2 MiB) and mounts it with the same `orvlet-artifact://mcp-<hash>`
  mount, the same host page, preload and bridge (`McpAppView` with a workspace source instead of a
  session source). The app starts with no tool input and no tool result
  (`ui/notifications/tool-input` sends `{}`, no `tool-result` is sent).
- **Tool calls.** An app's `tools/call` goes to `mcp/appCallTool { workspace, serverName, toolName,
  arguments, confirmed }`: only a tool of the **same server** whose visibili …

## MCP Bundles (.mcpb) — Install, update, enable, uninstall

Source: specs/mcp-bundles.md § Install, update, enable, uninstall

- Entry points: **Install bundle…** in Settings → MCP (file picker or drop a `.mcpb`/`.dxt` file on
  the dialog, or paste an `https://` URL); opening a `.mcpb`/`.dxt` file with Orvlet (file association
  on macOS; Finder "Open With", double click, second-instance argv) opens the same
  dialog in the focused window. Nothing is installed without the dialog's **Install**.
- A URL is downloaded by the Host only after the user presses **Review**: `https://` only, no
  credentials in the URL, at most 5 redirects, 200 MiB, 3 minutes.
- Inspection stages the archive in memory for 30 minutes; install reads that exact staged copy and
  records its SHA-256, so what was reviewed is what is installed.
- The bundle id is the manifest `name`, lowercased, with runs of other characters than `a-z`, `0-9`,
  `-` and `_` replaced by `-` (at most 64 characters). The MCP server name is the bundle id. Names
  used by built-in servers (`node_repl`, `apple_data`, `computer-use`) and names of existing servers
  that did not come from this bundle are refused.
- Files go to `{dataRoot}/mcp-bundles/<bundle id>/<version>-<sha256 prefix>/`. The Host records each
  installed bundle in `{dataRoot}/mcp-bundles/installed.json` (manifest summary, signature, source,
  non-secret values, secret key names, install directory, runtime choice). The server itself is a
  user-scope entry written through `IMcpSyncService.saveMcpToUserDirectory`, so the existing MCP list,
  status, enable/disable switch and tool approva …

## Per-chat MCP server controls and reconnect (row 2069) — Session info → Connectors

Source: specs/mcp-chat-controls.md § Session info → Connectors

Each connector row (status dot, tool count and status text, unchanged) now offers buttons, in this order
(`connectorRowActions`, `session-info/connectorActions.ts`):
- **Disable in this chat** / **Enable in this chat** on every row. It sends the existing v4 command
  `setTaskMcpServerEnabled { server, enabled }` for the open task's root session. The runtime leaves the
  server's tools out from the task's next model step (a running turn included) and persists the set, so a
  setting reached the chat no later than its next idle point. A rejected command shows its reason in the
  section. Settings and other chats are unchanged.
- **Reconnect** on a failed or disconnected server that does not need a sign-in. It asks the project's Host for the status in
  `connect` mode (`listWorkspaceMcpServerStatuses({ mode: "connect" })`), which retries failed servers, then
  re-reads the rows. It runs only when the user presses it.
- **Sign in** instead of Reconnect when the server's failure is an OAuth one (`oauth_authorization_failed`,
  `oauth_consent_required`, `not_authenticated`) or it carries a pending authorization; **Edit** on a failed
  or untrusted server. Both open Settings → MCP; sign-in and editing stay there.
- A server turned off for this chat offers only **Enable in this chat**.

## Reuse MCP servers already configured for Claude Code (row 2597)

Source: specs/mcp-claude-code-reuse.md § Reuse MCP servers already configured for Claude Code (row 2597)

Settings → MCP Servers shows a **Found in Claude Code** section listing the MCP servers that the
terminal Claude Code already has configured, in every workspace, each with an enable switch.

## MCP elicitation — Routing

Source: specs/mcp-elicitation.md § Routing

- An elicitation belongs to the task that is running one of that server's tools. The adapter keeps
  the in-flight tool calls of each server with the per-call answer handler the core supplies
  (`McpCallToolOptions.elicit`).
- When exactly one task has calls in flight on that server, the request goes to that task (the
  newest call of that task when it has several). When no call is in flight (the server asks on its
  own) or calls of several tasks are in flight on a shared connection, the adapter answers
  `decline` without showing anything: it cannot tell which task the question belongs to, and it
  never guesses.
- The request lives only as long as the tool call that asked. The adapter gives each call an abort
  signal that fires when the call settles (result, error, timeout, cancel, task stopped); the
  elicitation's signal combines it with the server's own cancellation of the request. When it fires, the
  runtime's ask ends (the pending interaction is removed from the task), the server receives `cancel`, and
  an answer the user gives afterwards is never sent — the runtime and the adapter both check the
  signal after the answer arrives.
- The call's MCP timeout keeps running while a request is open: the server's `timeoutMs` (30
  seconds by default). Orvlet does not pause it, because the call is the server's request and the
  server may be waiting on its own deadline. The form or URL prompt shows the remaining time and
  disables its accept action after the call expires. …

## Server-side MCP Events publisher (row 3288) — Discovery, poll and stream

Source: specs/mcp-events-publisher.md § Discovery, poll and stream

Authenticated `server/discover` always advertises the `/mcp` endpoint's `2026-07-28` capabilities
(including `tools: { listChanged: false }`) and adds `capabilities.extensions["io.modelcontextprotocol/events"]`
only when an Events owner port is attached; without a publisher, `server/discover` omits the Events
extension and `events/*` methods return `-32601`. `events/list` advertises the registered milestone
schemas. Events requests use the stateless `2026-07-28` version, forward the request through the
established `/mcp` authorization boundary and check MCP method and event name headers. Other MCP
requests retain their existing behavior.

## Fix a failed MCP server with the agent (row 1677)

Source: specs/mcp-fix-with-agent.md § Fix a failed MCP server with the agent (row 1677)

When an MCP server fails to start, its row in Settings → MCP offers **Fix with agent** next to the
failure message. It opens a **new task** whose composer is prefilled with a diagnosis request; the
user reviews and sends it. Nothing is sent, installed, changed or retried automatically.

## MCP list caching, routing headers, transport recovery, and async catalog (rows 1984, 3322) — Acceptance scenarios

Source: specs/mcp-list-caching.md § Acceptance scenarios

1. A fixture server answers `prompts/list` with `ttlMs: 60000`. Two `listPrompts` calls reach the
   server once.
2. The same fixture answers `resources/list` without `ttlMs`. Two `listResources` calls reach the
   server twice.
3. After the fixture sends `notifications/prompts/list_changed`, the next `listPrompts` reaches the
   server again.
4. After disconnect and reconnect, the first `listPrompts` reaches the server again.
5. A modern-revision HTTP fixture records `Mcp-Method: tools/list` on the list request and
   `Mcp-Name` on `tools/call`; a legacy fixture records neither.
6. A stateful Streamable HTTP fixture that returns 405 on GET connects without invalidation, and
   transparently reconnects and retries once on a session-expired POST 404 or POST 400 `No valid
   session ID`.
7. Three consecutive fetch/SSE network errors trigger invalidation while an intervening HTTP
   response resets the strike counter.
8. A `builtin` stdio server automatically restarts up to 5 times in 10 minutes while retaining
   tools, then transitions to `failed` (`unexpected_disconnect`) with its tool catalog retained.
9. A connection failing with `oauth_authorization_failed` retains its last known tool catalog.
10. Modifying a local stdio MCP binary's mtime/size or its `sandbox` config immediately invalidates
    the cross-session stdio tool-catalog cache; LRU and TTL bounds evict old entries.
11. `WatchedSource` trips wedged `stat`/watchers within the bind timeout while keeping healthy
    …

## MCP OAuth issuer binding and Client ID Metadata Documents (row 1972) — Acceptance scenario (loopback fixtures only; `adapters/test/mcp-oauth-issuer-row1972.test.ts`)

Source: specs/mcp-oauth-issuer-binding.md § Acceptance scenario (loopback fixtures only; `adapters/test/mcp-oauth-issuer-row1972.test.ts`)

1. AS advertises `iss` support; callback carries the right `iss` -> tokens stored with that issuer.
2. Same AS; callback omits `iss` -> rejected, token endpoint never called, nothing stored.
3. Callback carries another issuer -> rejected, token endpoint never called.
4. AS without the flag: no `iss` is accepted; a wrong `iss` is still rejected.
5. A stored sign-in for issuer A; discovery now returns issuer B -> refresh sends nothing to B,
   tokens are invalidated, sign-in required.
6. AS advertising CIMD with `clientMetadataUrl` set -> `client_id` is the URL and `/register` is
   never called; AS without CIMD -> `/register` is used.

## MCP OAuth sign-in storage — Reconnect and sign-in again

Source: specs/mcp-oauth-storage.md § Reconnect and sign-in again

- Reconnect: an MCP server whose stored access token is near expiry is refreshed before use; a 401
  refreshes and retries once; a failed refresh (revoked grant) starts a new authorization, which
  the desktop shows as **Open authorization** and the CLI prints.
- `orvlet mcp logout <name>` removes every `mcp:oauth:` record of that server from the store in
  use (the Keychain-keyed file, or the Host's store under the desktop), so the next connection or
  `orvlet mcp login <name>` signs in again. Other servers' records and other credentials are kept.
  It reports how many records it removed ("Signed out of “x” (6 saved sign-in records removed)." or
  "“x” had no saved sign-in; nothing was removed.").
- The records are found by the key the agent derives when it connects (server name, URL, client id,
  scope, redirect path). `mcp/signOut` derives it from the server as Settings shows it and also from
  the agent's own configuration of that name (`createConfig` for the workspace), and removes both
  sets, so a difference between the two views never leaves the connected sign-in behind. The result
  is `{ signedOut, removed }`, and Settings says which.
- Settings → MCP shows **Sign out** on enabled URL servers that can sign in (no fixed
  Authorization header, no client credentials). It sends `mcp/signOut` (the server's name, URL,
  transport and non-secret OAuth settings) through `IMcpSyncService.signOutWorkspaceMcpServer` to
  the workspace's MCP status agent, which removes the rec …

## MCP OAuth sign-in storage — Sign-in consent

Source: specs/mcp-oauth-storage.md § Sign-in consent

- An `authorization_code` OAuth configuration may carry `signInConsent: "ask" | "allowed"`. Absent
  keeps the behavior above. MCP servers created from a user-owned preset are saved with `"ask"`
  (`specs/mcp-presets.md`); the user can also set it in the server's JSON.
- With `"ask"`, the adapter's single interactive-authorization entry point
  (`runInteractiveOAuthAuthorization`, used by connection and by tool-call recovery) returns before
  taking the sign-in lease: no discovery, no dynamic client registration, no PKCE verifier, no
  callback listener and no authorization URL. The connection fails with
  `failureKind: "oauth_consent_required"`. The adapter runs both in the desktop's agent and in the
  standalone CLI and does not know which, so its error message names the way to allow the sign-in in
  each: `orvlet mcp login <name>`, or **Allow sign-in** in Settings → MCP in the app (the desktop shows
  its own text for this failure kind and the message only as technical details; the CLI shows the
  message). Stored records for the same key are still used, and a
  refresh with a stored refresh token is still allowed (it registers nothing and opens nothing).
- `signInConsent` is not part of the record key, so allowing sign-in keeps any earlier sign-in.
- Settings → MCP shows **Allow sign-in** for that failure when the server's authorization-code
  settings carry any consent other than `"allowed"`, read the same way as the desktop's conversion
  (`readMcpOAuthSignInConsent`),  …

## Optional MCP servers and MCP tool output limits — Configuration

Source: specs/mcp-optional-servers-and-output-limits.md § Configuration

Settings → MCP exposes optional startup, its grace in milliseconds, a server output limit and a
JSON map of per-tool limits. Form/JSON switching, editing an existing server and saving preserve
all four fields. Blank numeric fields use defaults; zero is valid only for startup grace. Invalid
new input blocks saving with an English error, including an invalid per-tool JSON map. Existing
valid transport, authentication and sandbox fields retain their normal owners and save path.

## Optional MCP servers and MCP tool output limits — Optional servers

Source: specs/mcp-optional-servers-and-output-limits.md § Optional servers

- Ownership: the task's runtime owns MCP startup (`startMcpStartup`/`initializeMcp`); the MCP
  adapter (or the shared connection pool) owns connections. Nothing about connecting changes:
  every configured server is still connected with one `connectConfiguredServers` call and its own
  `timeoutMs`.
- Interactive desktop protocol sessions use background startup (`specs/mcp-list-caching.md`) for
  required and optional servers alike. The wait rules below apply to blocking sessions,
  including headless and automation tasks. Both paths use the same tool and approval gates.
- Without optional servers a blocking session waits for MCP startup before the first turn.
- With optional servers, the first turn waits until every **required** server has settled
  (connected, failed, needs authorization or timed out) and each optional server either settled
  or exhausted its own `startupGraceMs` since startup began, or until all servers settled,
  whichever comes first. A connected optional server's longer grace cannot extend the wait for
  another optional server with a shorter grace. It then registers connected tools and starts. An optional
  server still connecting is not an error and nothing is shown for it in the transcript.
- When the full startup settles later, newly connected tools pass the same allowlist,
  disallowlist, agent-profile and permission checks. The task switch filters the next model
  request and ToolSearch. The registry keeps an admitted tool while the task switch is …

## User-owned MCP connection presets — Import and review

Source: specs/mcp-presets.md § Import and review

- Entry point: Settings → MCP → **Add from** → **Presets** → **Import preset file…** (a file picker on this Mac).
  The Host reads the chosen file once (a regular file of at most 1 MiB), computes its SHA-256 and
  parses it. Nothing is saved yet; the review is staged in Host memory for 30 minutes (at most three
  reviews at a time) and identified by an inspection id.
- Accepted formats (runtime-validated with zod):
  - Orvlet preset file: `{ "orvletMcpPresets": 1, "source"?: { "name"?, "url"? }, "presets": [ {
    "name", "title"?, "description"?, "server": { ... } } ] }`.
  - The common `mcpServers` map used by other MCP clients: `{ "mcpServers": { "<name>": { ... } } }`.
- At most 100 entries. A server is `stdio` (non-empty `command`, string `args`, string `env`) or
  `http`/`sse` (`url`, string `headers`; `streamable-http` and `streamableHttp` mean `http`; the
  type is inferred from `command`/`url` when absent). A working folder (`cwd`) is ignored with a
  warning because the server form cannot keep it. A URL must be `https://`, or `http://` on a loopback
  host (`localhost`, `127.0.0.1`, `[::1]`), and must not contain a user name or password; any other URL
  rejects that entry. OAuth settings are kept only
  for `authorization_code` (`clientId`, `clientName`, `scope`, `redirectPath`); a `client_credentials`
  entry is rejected because it requires a stored secret.
- An entry that fails validation is listed with its reason and cannot be selected. Fields Orvlet does
  not u …
