# Composer, chat and task-list rows 3131 to 3208

Clean-room behavior for the 2026-11-05 audit rows of lane m15-composer. Every behavior stays local: no network
call is added, no account is assumed, and nothing is sent without an explicit Send.

## Markdown editing keys (row 3131)
- The draft stays plain Markdown text; what is typed is what is sent. Shift+Enter on a bullet, numbered, task or quote line
  continues it with the next marker (numbers count up, a new task item is unchecked) and on an empty item ends it. Tab and
  Shift+Tab nest and un-nest list items, and inside a fenced code block indent and outdent every selected line (existing indentation
  is kept). Off with the plain-text composer setting. Not built: styling the Markdown as it is typed (headings, quotes,
  rules, task boxes) and the code-block language picker.

## Large paste and draft limit (row 3132)
- A paste of 32 KiB or more (UTF-8 bytes), or any paste that would take the draft past 120,000 characters,
  becomes a text-file attachment stored with the other temporary attachments; the draft is unchanged.
- Cmd/Ctrl+Shift+V (`composerPastePlainText`) always inserts inline, so it can push a draft past the limit.
- A draft over 120,000 characters shows `composer-draft-limit` with the limit, stays editable, and cannot be sent.

## Images and attachment count (row 3133)
- At most 100 attachments per message (`MAX_CHAT_ATTACHMENTS`); the existing toast names the count.
- A HEIC/HEIF image is converted to JPEG and an image over Settings > General > Largest image attachment is
  downscaled until it fits, instead of being refused. The conversion runs in the Electron main process
  (`prepareImageAttachment`, output in the paste-attachments folder) and needs the file's path; a file with no path
  keeps the old behavior (refusal or the format message). On macOS, when the native `orvlet-image` helper
  (`packages/desktop/native/image/Raster.swift`) is executable, `prepareImageAttachment` uses it first for PNG and
  JPEG inputs so Display P3 color profiles survive Lanczos downscaling; other formats (such as HEIC/WebP/GIF) or
  helper failures fall back cleanly to Electron `nativeImage` and `sips`.

## Prompt stash (row 3137)
- Composer command `composerStashDraft` (default Ctrl+Shift+Y): with a draft it saves text, editor state and file
  attachments (by path) to the stash and empties the composer; with an empty composer it restores the only stash
  or opens `composer-stash-menu` when there are several or an attachment has expired.
- Stashes live in this device's local storage (`orvlet-composer-stash:v1`, at most 50), so they survive a restart.
  Attachments are promised for 7 days; afterwards the menu row shows "Attach again". A pasted image that has no file
  behind it cannot be kept; the restore says so. The clear-draft slot and ArrowUp restore are unchanged.

## `#` pull request picker (row 3140)
- `#` in the composer adds a Pull requests group above Tasks: the newest 100 pull requests of the project's GitHub
  repository, the one for the task's own branch first. Digits filter by number; a full number outside the list
  resolves with `gh pr view`; other text filters title, branch and author. The choice inserts a chip whose Markdown is
  `[#N Title](url)`. It uses the user's existing gh or saved token only; without GitHub the group is simply empty.

## Files on elicitation answers (row 3142)
- A free-text AskUserQuestion answer shows "Attach files" and accepts pasted files. Files with a path are referenced
  where they are; pasted bytes are stored with the temporary attachments. Each question keeps its own files (up to
  100). Submit waits while a file is uploading; a failed file shows its reason and the draft stays. The answer text the
  agent receives ends with `Attached files:` and one stored path per line. Plan approval shows no attachment control.

## Math (row 3149)
- Settings > Appearance > Display detail > Render math (on by default). On: `$...$`, `$$...$$`, `\(...\)`, `\[...\]`
  and ```math fences typeset outside code, also in tables; `\$` stays literal. Copying a selection or a table cell
  that holds a formula yields its TeX. Off: formulas stay plain text. The composer is unchanged text.

## Display detail (row 3150)
- Appearance preferences gain `panelAnimationMs` (0 to 400, absent = built-in 200 ms, ignored under Reduce
  motion), `promptFont`, `terminalFont`, `codeWordWrap`, `fontSmoothing` and `renderMath`; all per device.

## Working fold (rows 3143 and 3208)
- Sidebar tasks whose turn runs, or that wait on subagents, workflow runs, monitors, shell commands or a watched
  pull request, fold into a collapsed "Working (n)" section under the active tasks of their project. A task that
  finishes, fails, or needs an approval or an answer returns at once. A running dev server (see
  `background-work-classification.ts`) does not count: the sessions-index `hasBackgroundWork` flag now ignores it.
  View menu > Fold working tasks turns the fold off on this device.

## Focus areas and sidebar keys (row 3146)
- F6 and Shift+F6 (`focusNextArea`, `focusPreviousArea`; F6 is the one bare function key no longer reserved) move focus
  between the areas marked `data-focus-area`. The sidebar, conversation, pending file or plan approval, composer
  and side panels participate in document order. Use the innermost visible area when areas are nested. Return
  to the last focused control of that exact area, even when several tasks have composers. Ignore hidden and
  inert areas. While Settings is open its two areas, the list and the section, are the only
  ones. In the sidebar, Up and Down move between task rows without opening, Enter opens, Right and Left expand and collapse
  a parent, F2 renames and Shift+F10 opens the task menu. All are rebindable commands.

## Copy links and task chips (row 3147)
- `copyTaskLink` (copies the `orvlet://shortcuts/open-task` link), `copyPullRequestLink` and `copyPullRequestNumber`
  (`#N`) copy for the open task; each is also a palette action. Pasting a task link into the composer inserts a task chip
  (its Markdown is the link); clicking a task chip opens that task. The existing Copy session ID copies the bare id.

## Theme editor (row 3148)
- The custom theme card gains Pick an area (the next click is captured and the tokens painting that area are listed;
  choosing one writes it into the editor JSON) and Export theme JSON. VS Code theme import by file already existed.
  `cycleAppearanceMode` steps System, Light, Dark.

## Window capture feedback (row 3151)
- Settings > Computer Use > Window capture: Capture sound, Capture flash and Fly-in animation are separate switches (per device).
  A capture with no composer to receive it is kept in local storage until it reaches a draft, also across a restart.
  Not built: the window's accessibility tree ("Include app text"), which needs the Accessibility permission.

## Context strip (row 3192)
- The permission menu (managed-policy denials disabled, tooltip with the shortcut) is a chip inside the composer card's toolbar
  (clean-pro phase 3b, `specs/composer-controls.md`); it keeps the `composer-context-strip` test id.
- Settings > Appearance > Chat and sidebar exposes the **Composer context meter** switch bound to
  `appearancePreferences.composerContext` (default off when absent), controlling whether `<SessionContextMeterStrip>` is
  shown above the composer dock in active threads (`SessionPane.tsx`), while read-only subagent sessions always display it.

## Keyboard rules (row 3194)
- Settings > Keyboard > Rules: JSON `[{ key, command, when? }]`; `when` combines terminalFocus, composerFocus, sidebarFocus,
  settingsOpen, turnRunning, isDesktop and isMac with `!`, `&&`, `||`. The last matching rule wins; invalid rules are listed and ignored.
  The rules text lives in the settings file, not in a separate keybindings file. A rule may name `script.<id>.run`: the key then runs the open project's environment action with that id (repository or
  workspace list, enabled and trusted folder only) through the same Host run path as its header button.

## Palette ranking (row 3195)
- Threads picked from the palette are remembered (points that halve every week) and rank first in Recent tasks.
- Shortcut map, scopes and the new Clone project / Open usage / Open appearance settings actions: `specs/command-palette-actions.md`.

## Thread details card (row 3196)
- Session info gains Pull requests (links the task created) and Relationships (started by, forked from, started) rows. Every row
  can be hidden from its context menu or in Settings > Appearance > Display detail; Reset rows brings them back.

## Welcome (row 3197)
- `/welcome` reopens the welcome wizard. It checks Claude Code, Codex and Pi readiness with the
  exact install/sign-in command prefilled in a terminal, discovers projects from those agents'
  histories (git repositories first, 30-day default selection), and imports at most 200 messages
  per conversation. Closing skips without importing.

## Terminal (row 3198)
- Shift+PageUp/PageDown scroll a page, Ctrl/Cmd+Shift+Home/End jump to the oldest and newest output, the terminal menu has Select all and
  Jump to latest, and a Jump to latest button appears while scrolled up. Scrollback stays at 5,000 lines and drops lower when wide lines
  would pass 8 MiB (`data-scrollback-limit`). A shell named fish starts with `-C 'set -g fish_features … no-query-term'`.

## Edit from here (row 3136)
- Each sent user message gains an "Edit from here" control. It opens a choice: "Revert and keep changes"
  (conversation only) or "Revert files too" (conversation and files, through the existing checkpoint restore,
  which refuses a shared folder). The restore targets the checkpoint just before that message; the message
  text and its own attachments return to the composer above any unsent draft and nothing is sent.
- The checkpoint-tree result is the availability snapshot for this control: it carries
  `canRewindConversation` (the task's provider/runtime can restore an earlier conversation state; absent
  from an older host means the successful query itself is the capability). When the query is unsupported or
  the flag is false, the dialog offers no mode and says this provider cannot go back to an earlier message.
- "Revert files too" is offered only for an isolated worktree task: the pane passes whether the Host has
  confirmed this workspace as a managed worktree (`useWorktreeProjectStore`); an unconfirmed or main
  checkout never offers the files mode. The restore command still refuses, with its own message, when
  another task or agent uses the directory or a parent/child folder; the UI filter never replaces that
  server-side refusal, and tool-approval and stale-run defenses stay on the restore path unchanged.
- The dialog loads the checkpoint tree when it opens and filters the modes before offering any of them
  (`editFromHereModes`). With no checkpoint for the message, or while a turn runs, it explains instead of
  acting. State owner: the runtime checkpoint tree remains the single owner of rewind facts; the dialog
  keeps no second copy beyond the open request.

## Cite in composer (row 3138)
- Selecting assistant text offers "Cite in composer": a chip is inserted at the caret holding the quoted
  words (trimmed to an excerpt) and a link to the source row. The user types a comment after the chip; the
  sent Markdown is the quoted words as a link followed by the comment, and it counts toward the draft limit
  like other text. Clicking the chip scrolls to the source; the chip keeps its excerpt if the source later
  changes. Chips survive copy, reload and stash as ordinary mentions. Editing the comment inside the chip
  itself is not built (the comment is the text after the chip), so this row stays PARTIAL.

## Context chips on paste (row 3139, one clause)
- Pasting a pull request URL into the composer re-creates its chip, fetching the title for this draft first
  while the chip is dashed (built 2026-11-11, commit 612c1249d: the chip appears immediately dashed with the
  URL-derived label and settles to the fetched title; an unfetchable title leaves it dashed with the fallback,
  link intact). Pasted task URLs take the same dashed route (task title fetched through the task snapshot).

## Context chips: copy and stash (row 3139, 2026-11-10)
- Chip inventory: terminal excerpts (`terminalSelections`), review comments (code comments), picked
  elements (web elements), files, pull requests and tasks (inline mentions). Inline mentions live in the
  editor state; code-comment and web-element contexts are composer state beside it. Each context hook
  remains the single owner of its chip list.
- Copy out: `buildUserMessageCopyMarkdown` renders every context type as Markdown a person can paste
  elsewhere — a Markdown link where the chip has a page URL (`[page — element](url)`) or a file path
  (`[file lines a-b](<path>)`), then the quoted payload and the user's comment. Prompt markup and the
  model-facing instruction lines never appear in copied text.
- Stash: a stash entry also stores the code-comment and web-element payloads (`contexts`); restoring a
  stash restores them through each hook's `replaceContexts`, and stashing clears them from the live
  draft. Web-element payloads restore as their captured snapshot (the same shape a parsed transcript
  produces) and re-pick against their live page (built 2026-11-11): a restored element with a selector
  shows its chip dashed while the composer asks the owning browser tab to re-run the programmatic
  selector re-pick on the same page origin; the same-id answer replaces the snapshot with the live one
  and ends the dashed state. With no live tab (closed, navigated away, different workspace or origin)
  the request stays unanswered and the chip keeps its captured snapshot after the revalidation window
  (packages/ui/src/lib/webElementRevalidation.ts, test/webElementRevalidationRow3139.test.tsx).
For a local preview, the workspace, local file path and query must match at lookup and when
the pick returns. A fragment may change. Opaque origins such as data URLs and blank pages
cannot answer a restored chip. A web page must still match the captured web origin.
  Terminal selections travel inside the draft text and
  inline mentions inside the editor state, so both already survive stash and cut/paste.
- Not built here: a dashed pending outline while a pasted chip re-fetches in another draft (the PR paste
  still inserts its chip after the title fetch settles), and re-picking a restored web element against a
  live page. The row therefore stays PARTIAL with those exact clauses named in its verdict.

## Side chat bring back (row 3199)
- A side chat shows "Bring back to thread" above its composer. It appends the side chat's last exchanges as
  a quoted note to its thread's message box; nothing is sent, and neither the thread's nor the side chat's
  task or run identity changes (see `specs/multi-ai-chat.md`: bring back is a composer hand-off, not a merge).
  The side chat keeps its own composer and is not listed differently in the sidebar.

## Layered settings (row 3193)
- Settings > General opens with a sentence naming the target of the layered rows below it: this device, one open project, or all
  open projects. A layered row shows a layers control with the source of its value (Built-in default, This device, This project),
  "Mixed" when several targets differ, a popover listing the chain, and Reset to inherit. Largest image attachment and Title
  instructions are layered rows (`projectSettingOverrides[projectKey].imageAttachmentMaxMb` and `.titleInstructions`; the composer
  and title regeneration of that project use the value). With all open projects as the target, Title instructions reads Mixed
  by using `titleInstructionsView` (`packages/ui/src/settings/titleInstructionsLayers.ts`) and Reset clears every project value.
  The per-project provider switch is the separate row 3182 (`WorkspaceProvidersSection`).
  Not built: per-environment values for remote hosts (an application setting has this device and projects only).

## Regenerate title and title instructions (row 3144)
- A task's menu has Regenerate title (disabled while one is being written): the task is read through its own agent, its model
  writes a title from the conversation, and the task is renamed with it. Settings > General > Title instructions (up to 500
  characters) adds wording to the request, for this device or, with the scope bar on a project, for that project (the project's value wins).
  New titles written by the agent's own title step are not changed by the instructions (that needs the runtime to receive them).

## Executed
(see the receipts under docs/parity-workstreams/receipts/row31xx-20261105-m15-composer)

## Not run
Linux and Windows, a real GitHub account, HEIC from the clipboard (no path).
