# Quick-quote toolbar (row 2675)

Selecting text copies it and shows a small toolbar that quotes it into the current task's composer,
asks for a translation, or asks about it. In this build the toolbar covers the Orvlet surfaces
(chat, Files and artifacts). A selection made in another application is not read: that needs the
macOS Accessibility grant, which Orvlet only preflights and never requests; it is the remaining gap
for the full row and is listed under "Not met" below.

## Surfaces and switches

| Surface id | Where | Marker |
| --- | --- | --- |
| `conversation` | A chat message's rendered text | the existing row selection tooltip |
| `files` | The file preview / code viewer pane | `data-quick-quote-surface="files"` |
| `artifacts` | An artifact or doc artifact pane | `data-quick-quote-surface="artifacts"` |

- Settings → General → **Quick-quote toolbar in <surface>** controls each surface
  (`quickQuoteSurfaces` in `packages/shared/src/quick-quote.ts`). All three default to on.
  Normalize unknown stored values to known ids without disabling the feature. Disabled surfaces and editing fields (input, textarea and contenteditable) never show the toolbar or copy.
- Inspect a detached pane in its own document. Cancel pending work on docking.
  A Markdown preview with Add and Side chat owns its selection. Other file and artifact
  viewers use the quick-quote toolbar.
- Choosing a toolbar action closes the toolbar. Releasing the button must neither reopen it nor copy the selection a second time.
  Releasing an action key, modifier or Tab must keep the menu dismissed, including after
  Command+I or Command+L. A new pointer selection, Select All or Shift-based text navigation can reopen it.
A context menu must not leave the document in drag mode. Native Edit menu selections still
work if the menu consumed the pointer release.
  Check for changed endpoints after keydown. macOS can omit keyup and modifiers may be released first. Ignore Shift+Command+A, Shift+Control+A, handled keys and edits in form fields.
  In both the main window and a detached pane, Escape dismisses a visible quick-quote toolbar on keydown.
  The first Escape belongs to the toolbar. A second Escape follows the focused task's normal Stop rules.
  Keep the selected text available and ignore key release after dismissal.
The system Edit menu can select the document without sending a key event. Observe a trusted
document selection start outside a pointer gesture and inspect the resulting range once.
Keep the same surface, endpoint, length and privacy checks. Selecting content across the window
title and a file must never copy a file quote or offer a task action.
  A detached preview sends the quote to the original composer.
- Both endpoints must belong to one surface. Reject controls, hidden metadata and
  cross-tree selections. For a drag inside an open code block, use the viewer document's
  own range. Check both the inner endpoints and their host. A collapsed outer range must
  keep a genuine single-tree code selection active in chat and in Markdown previews.

- Omit hidden text, line numbers and fully hidden blocks. Preserve selected blank lines
  and skip untouched boundary rows, including a nonempty row selected only from its end.
- Trim projected text and limit it to 8,000 characters. Never copy or quote empty or
  oversized selections. Warn only for nonempty overflows or a selection beyond the raw limit.

## Copy on select

When the toolbar appears, the selected text is written to the clipboard
(`navigator.clipboard.writeText`). A failure (clipboard unavailable) leaves the toolbar usable and
is not logged. The same text is copied once per distinct selection; moving the pointer or
re-selecting identical text does not write again.

## Actions

- **Quote in task** appends the selection to the current task's composer as a block quote through
  the existing quote event (`dispatchComposerQuote`, row 1680). In chat it is **Quote in reply** and
  keeps that menu's Markdown reconstruction. Nothing is sent.
- **Translate** appends `Translate the following text into <language>. Reply with only the
  translation.` followed by the text as a block quote (`buildQuickQuotePrompt`); the language is the
  UI locale's language name. Nothing is sent.
- **Ask about it** appends `Explain the following text and answer any question it raises.` followed
  by the quote (`buildAskPrompt`). Nothing is sent.
- When no task composer is open (no active task, or a draft without one), the action shows a toast
  instead of silently dropping the text.

## Ownership

| State | Owner |
| --- | --- |
| Selected text, menu position | the toolbar in that window (memory) |
| Enable switches | `AppSettings.quickQuoteSurfaces` through the settings service |
| Composer insertion | the task's composer event; the toolbar never sends |

## Not met (system-wide selection)

The row's "selecting text in any app" clause is not met. Reading the focused selection of another
application requires the macOS Accessibility permission for Orvlet's Computer Use helper, which the
app preflights but never requests (hard rule: no TCC prompts). The existing macOS Services action
(`specs/selected-text-ai-actions-v153-row-1409.md`) carries a selection from any app only after the
user invokes that Services item; it is not a selection-triggered floating toolbar. A future build
that polls the helper's focused selection and shows a floating window must first be granted
Accessibility by the owner and needs a helper method that returns the selection text (the existing
`focusedSelection` returns only its SHA-256).

## Verification

- `packages/shared/test/quick-quote.test.ts`: surface normalization, per-surface enablement,
  selection-surface boundary, text limits, and the translation/ask prompts.
- `packages/ui/test/quickQuoteToolbar.test.tsx`: the toolbar appears only for an enabled marked
  surface, copies once, the three actions append their exact Markdown and close the menu, and a
  switched-off surface shows nothing.
- `packages/ui/test/fileLinksSelectionAndShortcuts.rows3317-3318.test.tsx`: scroll-stable
  `useTextSelection` repositioning, `ResizeObserver` updates, `dismissedRef` anti-reopen tracking,
  popout ownerDocument isolation, KaTeX TeX reconstruction, and `@pierre/diffs` Shadow-DOM code
  extraction.
- Real app: `tests/fixtures/quick-quote-real-app.row2675.mjs` — select text in chat (toolbar with
  Translate; Quote inserts a block quote; Translate appends the request), select text in the Files
  pane (toolbar appears, quotes into the task), turn the Files switch off and confirm it stays away.

## Scroll-stable selection and KaTeX / Shadow-DOM extraction (row 3317)

- **Scroll-stable selection (`packages/ui/src/hooks/useTextSelection.ts`):** When
  `repositionOnScroll` is active (the default), streaming scroll events inside the selection root
  and container layout changes (`ResizeObserver` on the root element) re-run `inspect()` via
  `requestAnimationFrame` instead of closing the floating menu, keeping active selections alive
  while assistant output streams. Listeners and animation frames continue to follow the element's
  `ownerDocument` and `defaultView` via `useOverlayPortalContainer` so popped-out side-pane windows
  stay isolated.
- **Anti-reopen dismissal guard and clean dismissal:** Calling `close()` (pressing `Escape` on
  `keydown`/`keyup`, clicking outside the selection root and floating selection toolbar
  `[data-conversation-selection-tooltip="true"]`, or invoking an action) sets an internal
  `dismissedRef` flag. While dismissed, subsequent scroll and resize events do not reopen the menu
  for the still-highlighted DOM selection; only a fresh user selection gesture (`mouseup`,
  `touchend`, Select All, Shift-based range navigation, or observed non-collapsed `selectionchange`) or collapsing the
  selection resets the guard. Cross-realm node checks keep popped-out side-pane windows isolated.
- **KaTeX and Shadow-DOM code extraction (`packages/ui/src/lib/htmlPasteToMarkdown.ts`):**
  - Rendered KaTeX formulas (`.katex` / `.katex-display` / `math[display="block"]`) reconstruct
    their TeX source from `annotation[encoding="application/x-tex"]` back into `$...$` (inline) or
    `$$...$$` (display) instead of emitting garbled MathML text.
  - `@pierre/diffs` code blocks rendered inside open Shadow DOM (`diffs-container` `[data-line]`)
    are extracted into fenced code blocks preserving both language tags (resolved from the host
    element, ancestor `[data-language]`, or inner Shadow-DOM `[data-language]` / `[data-lang]` /
    `code.language-*`) and internal blank lines (blank-line collapsing runs only on prose outside
    code fences).
  - `readSelectionText` and `selectionCodeSignature` provide live `Selection`/`Range` extraction
    across inline/display KaTeX and intersected Shadow-DOM code blocks, falling back cleanly when
    rendered text counts diverge.
  - Transcript selection and the in-app quick-quote surfaces must preserve rich content through
    clipboard and quote actions. Pair open code hosts with the matching positions in a cloned range because
    cloning does not copy shadow trees. Collect only selected, visible code. Never pair a missing
    or closed host with its neighbor or capture unselected content.
  - A highlighted chat fence contributes one code block. Ignore its controls, omit the zero-width
    placeholder for an empty line and preserve indentation, blank lines and any unhighlighted
    tail. Retain ordinary browser text for plain selections. Check the size limit again after
    reconstruction, before copying or offering a quote. No auto-send or additional permissions.
  - Apply the limit to reconstructed text on file, artifact, Markdown and conversation surfaces.
    Duplicated math accessibility text and an empty light-DOM string alone cannot reject a rich
    selection. Bound preflight work for unusually large input. A range wholly inside a code block
    includes only its selected characters, without controls or line numbers. Preserve its language
    and blank lines. Use the real open shadow root for a file selection. Ignore ambiguous selections
    across independent roots and never expand a partial code selection to the whole file.
    Markdown previews use the same projection for Add and side chat, including in a pop-out.
