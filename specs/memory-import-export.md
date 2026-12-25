# Import memory from another assistant, and export it as text

Row 1878. Extends row 749 (importing a chat-service data export) and the memory review of
`specs/memory-review-corrections.md`. Nothing leaves the Mac; the user copies text by hand.

## Import

Settings > Memory > Review memories > "Import memory from another assistant":

1. **A copyable prompt** (`MEMORY_IMPORT_PROMPT` in `packages/shared/src/memory-import.ts`) asks the
   other assistant to list what it remembers as short third-person statements, one per line with
   `- `, under the headings "About me", "Preferences and instructions", "Projects" and "Tools and
   references", without secrets, ID numbers or account numbers. **Copy prompt** puts it on the
   clipboard.
2. The user **pastes the answer** (at most 200,000 characters) and presses **Review entries**.
   `parseMemoryImport` proposes one entry per bullet, numbered item or paragraph; Markdown headings
   give each entry its heading and a type guess (`user`, `feedback`, `project`, `reference`); fenced
   code, blank lines and repeated entries are dropped; an entry is cut at 1,000 characters and the
   list stops at 100 entries (the screen says so). Each proposal has a one-line summary (the
   memory's description, at most 120 characters).
3. Each entry is flagged before anything is saved: an ID or account number or a secret-shaped value
   is **blocked** (never saved), and a sensitive topic is blocked while Include sensitive topics is
   off (`specs/memory-sensitive-topics.md`). Blocked entries are unticked and cannot be ticked; the
   others are ticked and the user unticks what they do not want.
4. **Save N selected** sends `memory/revise importMemories` with the ticked entries (1 to 100). The
   CLI saves each through the memory store as the user's own memory (`author: user`, not the
   model's): the same refusals apply (secrets, IDs and account numbers, sensitive topics when off,
   exclusions), a memory with the same text is not saved twice, names are made from the summary and
   made unique. The answer counts what was saved and says why each refused entry was not.

## Export

"Export this project's memory as text" shows every visible (not hidden by an exclusion) memory of the
project as Markdown (`formatMemoryExport`): a header with the project label, the date and the count,
then for each memory (newest first) a `## summary` line, a `type / layer / updated` line and its text.
**Copy export** puts it on the clipboard. The text is the same shape the import prompt asks for, and
`parseMemoryImport` reads it back (headings and paragraphs).

## Verification

- `apps/orvlet-cli/packages/core/test/memory-sensitive-and-import.test.ts`: the prompt, the parser
  (bullets, numbers, headings, types, fences, duplicates, flags), accepted entries becoming user-authored
  memories, refused entries reported, no duplicates on a second import, and the export text.
- `apps/orvlet-cli/packages/bootstrap/test/v4-memory-sensitive-and-import.test.ts`: `importMemories`
  through the real protocol agent (one saved, a card number refused, an empty import refused).
- `packages/ui/test/memorySensitiveImportPanel.test.ts`: the prompt box, pasting, the proposals with
  their blocked reasons, the save request, and the export text.
