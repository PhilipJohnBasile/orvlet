# Prompt template slots (row 2060)

A saved prompt template is a user or plugin command file (`specs/multi-agent-commands.md`; Settings →
Commands). This feature lets the user insert one into the composer as editable text and fill its
placeholders with Tab. Nothing is sent when a template is picked, and no network request is added.
Existing slash commands keep working unchanged: picking `/name` still inserts the command mention
that the runtime expands when the message is sent.

## Placeholders

`@orvlet/shared/prompt-template-slots` (adapted from ThinkRail's `slotSession.ts`, Apache-2.0, see
`third-party/copied-components.json`) understands `$1` … `$9`, `$ARGUMENTS`, `$@`, `${N:-default}` and
`${@:N[:L]}`. Parsing produces the composer text and the slot ranges:

- `$N` and `$ARGUMENTS` become a marker such as `⟨file⟩` (the word comes from the command's
  `argument-hint`, `⟨argN⟩` without one, `⟨arguments⟩` for `$ARGUMENTS`); `${N:-default}` becomes its
  default text and counts as filled.
- Repeated placeholders (`$1` twice) share a group and mirror: when the user leaves an edited slot, the
  others of its group take its text.
- A template without placeholders is inserted as plain text with no session.

## Composer behaviour

- `/template` (composer `/` menu, plus the command center entry) opens **Prompt templates**, a filterable
  list of the enabled commands of the open project's Host (a remote workspace lists its own Host's). Picking
  one strips frontmatter, parses the slots, replaces the composer text and selects the first slot.
- Tab selects the next slot, Shift+Tab the previous (wrapping); typing replaces the selected slot;
  Escape ends the session and keeps the text and markers. Replacing the whole text, clearing the composer
  or sending also ends it. Tab and Escape defer to the slash and mention panels when they are open.
- Slots are marked with the CSS Custom Highlight API (`orvlet-slot-unfilled`, `-filled`, `-active`).
- On send, markers that were never edited are removed (`getSubmitMarkdown` and the keyboard submit use
  `finalizeTemplateSlotText`); when the Markdown differs from the plain text (mention tokens) the markers are
  removed by their text. A user who pressed Escape sends the markers as they are.
- With no saved templates, the `/` menu ends with a **Create a template** row that opens Settings →
  Commands; `/template` shows the same action.
- The plain-text offsets of the Lexical tree (paragraphs joined by a blank line, line breaks as `\n`) are in
  `prompt-editor/lexicalPlainTextOffsets.ts`.

## Verification

Executed: see `docs/parity-workstreams/receipts/thinkrail-20261026/row2060/README.md`.
Not run: a real Electron composer session (Custom Highlight painting is not visible in jsdom).
