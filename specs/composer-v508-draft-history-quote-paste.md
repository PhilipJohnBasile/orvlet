# Desktop composer additions from ledger v508: cleared-draft restore, several skills, prompt-history search, quoting a selection and plain or rich paste

Ledger rows 1649, 1651, 1671, 1680 and 1684 (desktop parts; the terminal parts are in
`specs/tui-v508-terminal-additions.md`). Row 1664 (predicted follow-up as ghost text) is specified
in `specs/prompt-suggestions.md`. Design references: Claude Code v2.1.288 (restore a cleared
prompt), the Claude Code commands reference (several skills in one message), Codex (Ctrl+R prompt
search), Antigravity (quote a selection, plain and rich paste). Only the public behaviour
descriptions were read; no code was copied.

All state here is renderer-local presentation state of one window. Nothing new is persisted,
sent, logged or synchronised, and no new Main/Host IPC is added. Workspace keys are
`workspaceIdentity?.trim() || workspacePath`; equal paths of different remote identities never
share a slot or a search result.

## Restore a cleared unsent draft (row 1649)

- **Clear.** The composer-scoped shortcut command `composerClearDraft` (default `Ctrl+c`; on
  keyboards where Ctrl is the command key it only fires while the editor has no selected text, so
  copying still works) clears the draft's text and its attachments and saves both into a
  cleared-draft slot. Selecting all of a draft of at least two characters and deleting or cutting it
  in one edit saves its text the same way (its attachments were not removed, so they stay in the
  composer). An empty draft saves nothing.
- **Slot.** One slot per (workspace key, task scope) in this window's memory
  (`v4/composer/clearedDraftSlot.ts`): the editor state (text with its mention chips) and, for the
  shortcut, the ready attachment entries as they were (the same in-memory objects, so pasted images
  come back without re-reading anything; attachments still uploading are discarded as before). A
  newer clear replaces it.
- **Restore.** `ArrowUp` in an empty composer restores the slot before prompt history is consulted;
  Edit ▸ Restore Cleared Draft (window command `restoreClearedDraft`, no default key) does the same
  for the focused task's composer. The restored draft is editable and nothing is sent. The slot is
  then empty. A restore while the composer has text does nothing from ArrowUp; the menu command
  refuses with "Clear the composer before restoring the cleared draft."
- **Discard.** The slot is emptied when that composer sends anything, when its task closes and
  when the window closes. A task closes when its tab leaves the window's session tab strip
  (`specs/session-tab-strip.md`): the user closes the tab, the tab is trimmed by the twelve-tab
  limit, or the task is archived or deleted. Only that task's slot (same workspace key and task id)
  is emptied; the new-task draft's slot is unaffected. The slot is never written to the draft
  store, prompt history or the task.

## Several skills in one message (row 1651)

- The `/` menu inserts the chosen skill as a chip where `/` was typed, so typing `/` again after a
  skill chip adds another one. Up to six skill chips can be in one message; choosing a seventh is
  refused with "At most six skills can be used in one message." (a toast) and the typed `/token`
  is removed; a skill already in the message is refused with "That skill is already in this
  message.". The decision is read from the editor state before the menu's update runs.
- The chips are ordinary skill mention chips: Backspace removes one, and the sent text keeps them
  in order (`[$name](path)` each, then the user's text), so the model loads each skill in order
  with the remaining text as the request. Each skill is loaded by its own `Skill` tool call, whose
  result (the skill's instructions) is part of every later request of the turn, so the context
  meter (the provider-reported prompt tokens of the last request) and the `/context` breakdown
  count each loaded skill, as for a single skill. Removing a chip before sending removes that skill
  from the sent text.

## Prompt-history search (row 1671)

- The composer-scoped command `composerSearchPromptHistory` (default `Ctrl+r`) opens a search box
  above the editor. Typing filters, case-insensitively by substring, the user's own earlier prompts:
  first the prompts sent from this window in this run, then the current workspace's saved prompt
  history newest first, then other workspaces' saved prompt history newest first; equal texts
  appear once. At most 50 matches are listed.
- `ArrowUp`/`ArrowDown` (and `Ctrl+r` again) move through matches; `Enter` puts the match into
  the composer as an editable draft (replacing it; not sent) and closes the box; `Escape` closes it
  and leaves the draft as it was.
- Saved prompt history is the existing per-workspace local list (`lib/promptHistoryStorage.ts`),
  kept in the renderer's local storage, so prompts of earlier sessions are found after a restart.
  With Settings → Data & storage → Save prompt history off (`historyPersistence: "none"`) only the
  prompts sent from this window in this run are searchable: prompts saved earlier are not offered
  (they stay stored and come back when the setting is on again). The search only reads.

- **Fuzzy search, preview, scopes and jump to chat (row 2062).** Matches are ranked fuzzily (a subsequence of
  the query's non-space characters, case-insensitive; consecutive characters and word starts score higher,
  ties keep the newest-first order) and the matching characters are underlined in the list
  (`lib/promptHistorySearch.ts`). `Tab` opens a preview of the selected match with its full text, the chat
  title, the workspace and the time it was sent ("Time not recorded" for entries saved before times were
  kept); `Tab` again closes it. A scope menu switches **This chat**, **Workspace**, **Project** and
  **Everywhere** (`Alt+Left` / `Alt+Right` or the buttons; default Everywhere, which is the list above).
  Workspace is the current workspace path; Project is the checkout and its managed worktrees
  (`worktreeProjectStore`); remote workspaces keep their own paths and never merge. `Shift+Enter` opens the
  chat the match was sent to (the normal task selection path) instead of inserting it, and the chat scrolls to
  and highlights that message: the match is found by its text with the conversation-search highlight request
  (`chatHighlightBus`), sent once the chat has opened, so no message id is stored. A prompt whose chat is
  unknown cannot be opened; the first prompt of a new chat takes the chat id of its saved record. Saved history records now carry an optional send time (`a`, milliseconds); existing
  records without it stay valid. The search still only reads.
- **Save as template (row 2061).** `Cmd+S` (`Ctrl+S` off Apple keyboards) on the selected match saves it as a prompt template instead of inserting it (`specs/prompt-template-editor.md`).

## Quote selected reply text into the composer (row 1680)

- The transcript selection menu (`SelectionActionMenu`) gains **Quote in reply** next to the
  existing **Add to current task** (which attaches the selection as a context chip, unchanged).
  While the menu is shown, `⌘L` (Ctrl+L off Apple) quotes and `⌘I` (Ctrl+I) adds as context.
- Quote inserts, at the end of the current task's composer draft, the selected text as a Markdown
  block quote (every line prefixed with `> `) followed by a link
  line `[Quoted reply](task://<task id>#row-<row id>)` and a blank line, then focuses the editor.
  Nothing is sent. The selection is bounded by the existing 8,000-character selection limit.
- **Markdown is kept.** The quoted text is rebuilt from the selected rendered nodes
  (`renderedSelectionToMarkdown` in `lib/htmlPasteToMarkdown.ts`): bold `**…**`, italic `*…*`,
  strikethrough `~~…~~`, inline code `` `…` ``, code blocks as fenced blocks, links `[text](url)` (only
  `http:`, `https:` and `mailto:`; other links keep their text), headings `#`, list items `- ` or
  `1. `, nested block quotes `> ` and line breaks. Buttons, copy controls, hidden and `aria-hidden`
  nodes are dropped. When the selection holds no formatting, or the rebuilt text would exceed the
  selection limit, the plain selected text is quoted.
- **Add as context** (**Add to current task**, `⌘I`) attaches the selection to the same composer as
  a selection chip (`data-conversation-selection-reference-count`); nothing is sent and the draft
  text is unchanged.
- In a sent user message the link is shown as a "Quoted reply" chip; clicking it scrolls the source
  row of this conversation into view (when it is loaded) and outlines it briefly
  (`data-quote-highlight`). The link is only ever built for the task the selection came from.
- Quoting is offered only where Add to current task is offered (a saved task, not a side chat).

## Plain or rich paste (row 1684)

- **Rich paste (default).** When a paste carries `text/html` (and no files or images, which keep
  today's attachment handling), the composer converts it to Markdown text: links become
  `[text](url)` for `http:`, `https:` and `mailto:` URLs (other schemes keep only their text),
  paragraphs and line breaks become newlines, list items become `- ` lines, everything else is its
  text. Scripts, styles and hidden content are dropped. Without a link the paste is left to the
  editor's own plain-text paste (unchanged). Pasted images and files still become attachments; the
  large-paste-to-attachment rule is unchanged.
- **Plain paste.** `Shift+⌘V` (Shift+Ctrl+V off Apple; composer-scoped command
  `composerPastePlainText`) reads only the clipboard's plain text and inserts it at the cursor,
  with no conversion. Edit ▸ Paste and Match Style does the same through the paste event, which
  then carries only plain text.
- The conversion is bounded (at most 200,000 characters of HTML are read; longer HTML pastes
  as plain text).

## Verification

- `packages/ui/test/composerV508Additions.test.tsx`: the real `LexicalChatInput` in a DOM
  (happy-dom/jsdom per the package's test setup): the cleared-draft slot (clear key, select-all
  delete, ArrowUp restore before history, discard on send), skill chip chaining and the seven-skill
  refusal, the history search box (ordering, Enter inserts unsent, Escape), the HTML-to-Markdown
  converter (links, schemes, lists, scripts dropped, bounds), plain paste, and the quote Markdown
  builder.
- `packages/ui/test/composerV508TaskClose.test.ts`: a task's slot is emptied when its tab leaves the
  strip (closed, trimmed, forgotten after archive or delete) and other tasks' slots stay;
  `renderedSelectionToMarkdown` (formatting kept, controls dropped, unsafe links, bounds).
- `tests/composer-v508-real-app.electron.mjs`: the built desktop app in an isolated HOME with
  `--use-mock-keychain` and a scripted loopback model: each behaviour driven through the real
  composer, the real Edit menu and Electron's own `webContents.paste()` / `pasteAndMatchStyle()`,
  with screenshots (receipts in `docs/parity-workstreams/receipts/1649-composer-v508-20261020/` and
  `docs/parity-workstreams/receipts/1649-composer-close-20261020/`). It also closes a task's tab with
  a cleared draft and checks ArrowUp no longer restores it; removes one of two skill chips before
  sending; lets the scripted model load two skills with `Skill` calls and reads the meter; quotes a
  reply holding bold, inline code and a link, and uses ⌘L, ⌘I and Add to current task; and
  relaunches on the same profile to find an earlier session's prompt with Ctrl+R, then turns Save
  prompt history off and checks that prompt is no longer offered while this run's prompts are.
- Not exercised: a VoiceOver pass, and pasting from another real application's clipboard (the
  Electron run writes its own HTML to the clipboard and restores the previous text afterwards).
