# Conversation actions: web results, copy, regenerate, model changes, hooks, sketches

This document covers what the user can do with a finished assistant turn and what the timeline says
about how the turn ran. Everything here is local: no action sends data anywhere except the model
request the user explicitly starts (regenerate), and no action changes files without an explicit
choice.

## Web search and web fetch results

- `WebSearch` and `WebFetch` tool calls (and a provider-native `web_search` / `web_fetch` tool that
  reaches the timeline as a tool call) render as collapsible cards, not as a generic "Find" line.
- Web cards are never folded into the "Explored" group of read-only tools; they stay visible on
  their own.
- The search card header reads "Searched the web" (running: "Searching the web") with the query.
  Expanded, it lists each result: title, host and, when present, a snippet or the page age. Results
  come from the tool output (`WebSearchOutput` JSON or the formatted text the runtime sends to the
  model: `Web search results for query: "…"`, an optional `Summary:` block and a `Links:` list of
  markdown links). An unparseable output shows the raw text, as before. When the search ran
  through a configured backend (`specs/web-search.md`) the header also names it (`backend` in the
  JSON output or a `Search backend: <name>` line in the text), and indented lines under a link give
  that result's age and snippet.
- The fetch card header reads "Fetched <title>" when a page title is known (a leading markdown
  heading or HTML `<title>` in the result), otherwise "Fetched <host>"; the running state reads
  "Fetching <host>". Expanded it shows the final URL, the HTTP status, content type and size when the
  output carries them, and the start of the fetched text.
- A per-turn **Sources** footer below the assistant's final text lists every URL the turn's web
  searches returned or fetched, deduplicated by normalized URL (scheme and host lower-cased, fragment
  and trailing slash dropped), in first-seen order. It is shown only after the turn finished and only
  when it has at least one source.
- Links open through the same path as markdown links in messages
  (`resolveMessageLinkOpenTarget`: external sites in the system browser, local development URLs in
  the in-app browser). Only `http:` and `https:` URLs are links; anything else is shown as text.
- No favicon is downloaded. Fetching each result's `/favicon.ico` would contact every listed site
  just because a card rendered, which Orvlet does not do. Each source shows a globe icon and its host.

## Copying an assistant turn

The copy button of a finished turn is a menu:

- **Copy** — plain text: markdown syntax removed (emphasis, headings, link targets, code fences),
  list markers and code content kept.
- **Copy as Markdown** — the turn's markdown as written (the previous behavior of the button).
- **Copy as quote** — the markdown with every line prefixed by `> `, ready to paste into a reply.
- **Copy as image** — a PNG rendered locally on a canvas: the turn's text laid out with the app's
  current foreground and background colors, headings in bold and code in the monospace font, wrapped
  at 720 CSS pixels and capped at 8,000 pixels tall (longer text is cut with "…"). The image is put on
  the clipboard as `image/png`; nothing is uploaded and no library is loaded.

The button shows a check mark for 1.2 seconds after a successful copy; a failed clipboard write
shows an error toast.

### Copy picker and rich text (row 1805)

- **`/copy`** (desktop, local: no model turn) opens the copy picker on the latest assistant message
  of the open task; the same picker opens from the copy menu's **Copy a code block or quote…**.
  `/copy` without an open task, or without a reply yet, only shows a notice.
- The picker lists the **Full reply**, then every fenced **Code block** (with its language) and every
  block **Quote** in order (`buildCopyPickerParts`, `assistantCopyPicker.ts`). Choosing a part and
  **Copy text** (code content or quote text without syntax), **Copy as Markdown** (a code block keeps
  its fences, a quote its `>` markers) or **Copy with formatting** writes it.
- **Copy with formatting** (also an item of the copy menu, for the whole reply) puts `text/html` and
  `text/plain` on the clipboard together (`ClipboardItem`): the HTML is built from the Markdown by a
  small converter that escapes everything first and emits only headings, paragraphs, lists, tables,
  code, block quotes, emphasis and `http(s)`/`mailto` links, and the plain flavor is the Markdown
  source, so apps that accept formatted paste get formatting and plain targets get Markdown.
- Nothing is uploaded; a failed clipboard write shows the existing error toast.

## Regenerate

- A finished latest assistant turn whose row carries `actions.canRetry` shows **Regenerate** in its
  action bar. The menu offers **Regenerate** (same model) and **Regenerate with…**, which lists the
  models of the picker. Choosing a model updates the composer's model (the single owner of the next
  submission's model) and sends `switchModelConfig` before `retryTurn`, in the same ordering barrier
  the composer uses for config commands, so the retry runs on the chosen model and the next message
  keeps it.
- `retryTurn` rewinds the conversation to before the turn and resubmits the original prompt with its
  attachments (unchanged runtime command). It never touches files.
- When the turn changed files that are still active (`fileChanges.files > 0`, not reverted), a dialog
  asks first: **Regenerate and keep file changes**, or **Also undo file changes…**, which opens the
  existing file rewind preview (`previewFileRewind`) listing what will be restored and what cannot be;
  applying it runs `applyFileRewind` and only then `retryTurn`. There is no path that undoes files
  without the preview.
- Both **Undo files** and **Also undo file changes…** require an accepted or replayed command
  with an explicit `applyFileRewind` result and `applied: true` before reporting success. A file
  can change between preview and confirmation. When the runtime refuses the write, keep the dialog
  open, show its updated conflict list and require a fresh preview before trying again. When the
  outcome is unknown, discard the stale preview and tell the user to check their files. Neither
  case may switch models, rewind the conversation or send a new request. The explicit option
  to regenerate and keep the files remains available on reopening the menu.
- Restoring to any earlier point of the task, with redo, is the checkpoint tree
  (`specs/checkpoints.md`).

## Edit a sent prompt

- **Where.** A real prompt row (`origin: realUser`) carries `actions.canEdit` with
  `editDisposition: "rewind"` when it can be edited: the latest prompt (as before, also while its
  turn runs; the edit first stops the turn), and every earlier prompt of a finished turn while the
  task is idle (no active work, nothing waiting for the user, no compaction). The projection
  (`product-projection.ts`, `materializeCommandRowActions`) is the single owner of this decision;
  `resolveRowActionTarget("editUserQuery")` accepts exactly the rows it marked, so a stale or
  running-task target is refused with `guard.actionUnavailable` and nothing stops. The command
  handler checks again: an edit whose target has later turns is refused
  (`guard.latestQueryEditOnly`) while any turn of the task runs, even if the projection has not
  caught up yet; nothing is stopped for it.
- **In place.** `editUserQuery` rewinds the conversation to before the edited prompt
  (`rewindConversationToMessage`, active chain) and runs the new text as that turn. Every later
  turn leaves the conversation: it disappears from the timeline and is never sent to the model
  again.
- **Confirmation and recovery.** Editing a prompt that has later turns first asks: "Edit an earlier
  message?", naming how many later turns will be removed and whether their file changes will be
  undone (only with **Reset chat + files**) or kept. Confirming first keeps a copy: the app forks
  the task at its latest answer (`forkAssistant`, the same command as **Fork**) into a new task that
  holds every turn, and only then sends the edit. The copy is the way to get the removed turns back;
  the edited task itself cannot bring them back (an edit cut is not a checkpoint restore, so the
  checkpoint tree has no Redo for it). If the task has no forkable latest answer (for example the
  last turn failed), the dialog says that the removed turns cannot be recovered. Cancel changes
  nothing. If keeping the copy fails (the fork is refused or finds no answer to fork), the edit is
  not sent and the user sees an error ("Could not keep a copy of the later turns, so the prompt was
  not edited.").
- **Files.** By default files are kept (`workspaceMode: "preserve"`). **Reset chat + files**
  (`workspaceMode: "rewind"`) undoes the file changes of the edited turn **and of every later
  turn**, so the workspace returns to how it was before the edited prompt. The runtime collects the
  message ids from the stored active branch (every message from the edited prompt on, including
  turns that are not loaded in the timeline window and turns without a header row), not only from
  the rows the timeline shows. The same safety applies as for the latest prompt: an unsafe, ignored
  (shell) or conflicting file blocks the whole edit and returns the preview; nothing is changed.
- **Button state and copy.** **Reset chat + files** considers the edited turn and every later
  turn together: it is disabled while any of them runs; it is disabled when any of them has active
  file changes that cannot be undone now (no `canRewindFiles`), because the runtime would refuse the
  whole rewind; and it is enabled when at least one of them has active file changes and all such
  turns can be undone. Its tooltip says what it does: "Undo the file changes of this turn and the N later
  turns, reset the conversation, and send" (or "of this turn" when there are no later turns); when
  disabled it says why ("No reversible file changes in this turn or later turns", …).

## Model picker: recent configurations and mid-task switches

- The picker shows a **Recent** group above the providers: the last five distinct
  model + reasoning level combinations the user sent a message with, newest first. They are stored in
  the renderer's localStorage (`orvlet.recentModelConfigurations.v1`) as provider id, model id and
  reasoning level only; unreadable storage means an empty list. Entries whose model no longer exists
  or is hidden are not shown. Choosing one sets both the model and the reasoning level.
- Choosing a different model in a task that already has turns shows a confirmation: "Switching
  models mid-task can lose cached context and change behavior." with **Switch model**, **Cancel** and
  **Don't show this again** (stored in localStorage `orvlet.modelSwitchWarning.dismissed.v1`). New
  tasks and drafts never ask.
- The timeline shows a notice row at the turn where the model, reasoning level or collaboration mode
  changed. The runtime projection emits it (lane `lightBoundary`) as the existing `modelChange`
  marker with optional `fromThought`, `fromMode` and `toMode` fields: a model change reads
  "Model switched A → B"; an unchanged model with a changed level reads
  "Reasoning effort changed: High → Low"; a changed mode reads "Mode changed: Build → Plan". A
  marker without the new fields renders as before, and a client that does not know the fields reads
  them as a plain model marker.

## Hook activity

- A finished turn in which hooks ran shows a compact summary next to the hook button in its action
  bar: "2 hooks", plus "1 blocked" / "1 failed" when that happened. The popover lists each run hook
  with its display name, event, source, duration and status, and the block reason when one was
  given.
- The data comes from the existing `hookInvocation` rows. Text that a hook added to the model's
  context (additional context / feedback) is not in those rows, so it is not shown; exposing it would
  need a client-safe `feedbackPreview` field on `hookExecutionProjection`.

## Sketch and annotate images

- An image attachment in the composer has an **Annotate** action, and the attach menu has
  **Draw a sketch**. Both open a local canvas editor with pen, arrow, rectangle and text tools, a
  color choice, **Undo** and **Clear**. **Attach** exports a PNG: annotating replaces the original
  attachment, a sketch is added as a new one (`sketch-<time>.png`). **Cancel** discards the drawing.
- Only images the composer holds as bytes (pasted, dropped or picked through the web file input)
  can be annotated; a path-only attachment is sent as is.

## Attachment chip labels

- An image or video the composer holds as bytes (pasted, dropped, sketched or picked through the
  web file input) shows as a thumbnail tile; its file name is the tile's tooltip.
- An image or video attached by path (the desktop file picker, **Add to chat**, files opened with
  Orvlet from Finder or the Dock, attachments restored with a saved draft) has no thumbnail in the
  composer. It shows as a labeled chip, like any other file: its file name (for example
  `diagram.png`) and its type (`PNG`), with the name as tooltip and accessible name, instead of an
  unnamed icon square.
- In a sent message, image and video tiles carry their file name as tooltip and accessible name;
  a tile whose image can no longer be read says so after the name ("diagram.png — This image is
  no longer available to preview.").

## Attachment previews (row 2392)

Clicking an attachment chip, in the composer or on a sent message, opens an in-app preview when the app can show it
(`attachmentPreviewKind` in `packages/shared/src/attachment-preview-kind.ts`):

- images (gallery), video and PDF: their existing viewers;
- audio (`audio/*`): the preview dialog plays it with the browser's own controls;
- text-like documents (`text/*`, JSON, XML, YAML, TOML, Markdown, CSV and the listed source/log extensions when the type is
  empty or `application/octet-stream`): the dialog shows the text, at most the first 256 KiB with a note when cut;
- anything else (Word, Excel, PowerPoint, archives, binaries) has no in-app preview and stays a plain chip.

A sent attachment is read through the Host's preview read, which accepts exactly the previewable kinds; other types still
fail with `previewNotMedia`. The chip's open label names the kind ("Play audio preview", "Open document preview"). A video the
chosen model cannot read still goes to the model as a note that names the video (`createUnsupportedModelInputMediaText`),
not as a failed attachment.

## Send shortcut

- **Settings → General → Send messages with** offers **Enter** (Shift+Enter adds a new line) and
  **⌘ Enter** / **Ctrl+Enter** (Enter adds a new line). It writes the `composerSend` and
  `composerInsertNewline` bindings of the shortcut registry (`settings.shortcutBindings`), so the
  Shortcuts page shows the same keys. Custom bindings that match neither choice show **Custom** and
  are left untouched until the user picks a choice.
- A third choice, **Enter for one line, ⌘/Ctrl+Enter for multiline drafts**, binds send to Enter and
  ⌘/Ctrl+Enter and sets `composerModEnterForMultiline`. A bare Enter in a draft that already holds a
  line break inserts a new line; ⌘/Ctrl+Enter sends. Shift+Enter inserts a new line in all three modes.
  The option text names the keys, so the choice is visible beside the Shortcuts table.

## Read aloud, annotate page and send in background

See `specs/task-quick-actions.md`: **Read aloud** on assistant turns (local system voices only),
**Annotate page** in the Browser and Preview panes (opens the sketch editor above), and **Send in
background** (⌘Enter in the new-task composer; ⇧⌘Enter when the send key is ⌘Enter).

## Failed attachments

- A failed attachment shows **Retry** (its accessible name names the file:
  "Retry upload of report.pdf") and a banner above the composer says how many files failed, with
  **Retry all** and **Send without files**. Send without files removes only the failed attachments
  and sends the message with the rest; attachments still uploading keep blocking the send as before.

## Verification

- `packages/ui/test/conversationActions.test.ts`: web result parsing (JSON and formatted text,
  fetch titles), source deduplication and link eligibility, plain-text and quote copy transforms,
  image text layout, regenerate decision, recent configurations (dedupe, cap, unreadable storage),
  model switch warning decision, marker labels, hook summary, send shortcut mode mapping, failed
  attachment actions and sketch shape history.
- `packages/ui/test/attachmentChipLabels.test.tsx`: thumbnail versus labeled chip decision for
  byte-held and path images and videos, the type label (extension, then MIME subtype), the sent
  tile name and unavailable-preview wording, and a rendered path image chip that shows its file
  name and type.
- `apps/orvlet-cli/packages/bootstrap/test/model-change-marker-config.test.ts`: the projection emits
  the reasoning-level and mode notices and keeps model markers unchanged.
- `apps/orvlet-cli/packages/bootstrap/test/v4-conversation-branches.test.ts` (real protocol agent,
  fake desktop Host, scripted model on 127.0.0.1): the `/side` / `/btw` side chat
  (`createSelectionSideSession` with a first input) sends the parent's conversation plus the side
  question to the model while the parent's rows and later requests never contain it; `editUserQuery`
  on the latest prompt replaces that turn, and on an earlier prompt drops every later turn, and the
  model no longer sees the replaced or dropped prompts; `forkAssistant` on an earlier answer creates a new
  conversation ending at that answer whose next request excludes the later turns, and the original
  is unchanged. `packages/ui/test/selectionSideSlashCommand.test.ts` covers the `/side` and `/btw`
  parser, when the command is offered and the side chat runtime's single pending creation.
- `apps/orvlet-cli/packages/bootstrap/test/v4-edit-earlier-prompt-files.test.ts`: editing an earlier
  prompt with `workspaceMode: "rewind"` removes the files that turn and a later turn created, drops
  the later turns and runs the rewritten prompt; an earlier prompt loses Edit (and the command is
  refused) while a turn runs, and gets it back when the task is idle; the runtime's file rewind from
  an earlier prompt includes the stored messages of later turns that the request did not name.
- Per-turn diffs: `apps/orvlet-cli/packages/bootstrap/test/v4-turn-data-queries.test.ts` runs two
  turns that write, read and edit files. Each turn header carries only its own totals (files,
  additions, deletions), and `v4/conversation/fileChanges` for the second turn lists its two files
  with their line counts, the tools that changed them and the diff hunks (`-beta`, `+BETA`).
- Load earlier: the same test pages `v4/conversation/rowsRange` before a row id (ascending order,
  `hasMore`, every row once), and `tests/transcript-paging.test.ts` connects the desktop's real
  `SessionDataLayer` and `ConversationProjectionStore` to a 30-turn conversation of the real agent:
  the snapshot holds only the tail window, and `loadOlder` prepends older rows in order until the
  first prompt is loaded.
- Manual check in an isolated profile against a local model with tool calling: search and fetch
  `https://example.com`, open a source, use each copy variant, regenerate (same and different model),
  switch models mid-task, sketch and attach.

## Streaming send options (row 2102, ThinkRail parity)

While a reply streams, `buildSendButtonModel` (`packages/ui/src/v4/composer/streamingSendOptions.ts`) names the
primary button Steer and lists Steer, Queue and Interrupt in the chevron menu, each with a one-line meaning.
They map onto the existing `requestedDelivery` values (`guide`, `queue`, `startNow`; Interrupt stops the turn
first) and act on the current draft without changing a sticky mode. Shortcut hints per item and the menu
component are not yet wired into `ConversationComposer`.

Executed: `tsx --test packages/ui/test/streamingSendOptions.row2102.test.ts`. Not run: Electron.

## Streaming send options: wiring (second pass)

`StreamingSendMenu` (chevron beside the send button, only while a reply streams and there is a draft) lists Steer,
Queue and Interrupt with their meanings; the primary button reads Steer. Choosing an item submits the draft once
with the mapped delivery (Interrupt stops the turn first) and leaves the follow-up mode untouched.

Executed: real Electron run `thinkrail-chat-real-app-2.row2044.mjs` (Steer label, Queue from the menu, Interrupt).
