# Next-edit locations across dependent files

> Status: implemented for the file editor of local projects. The earlier simulation named in older
> revisions of this document (`advancedEditorWorkbench`, `nextEditFileSuggestion`) was removed on
> 2026-09-29 and is not part of this design.

## Goal

After the user changes a definition that other files use (renames a function, changes its
parameters, renames a class member), the editor says where else the change is probably needed and
**Tab** jumps there, file after file, until every place was visited. The prediction comes from the
project's code map (`specs/code-map.md`): the Tree-sitter definitions of the changed file and the
references of every other indexed file. No model is involved and nothing leaves the Mac.

## Event order and ownership

```
FileEditor (renderer): save succeeded
  └─ changedDefinitionHints(previous saved text, new saved text)  (pure, packages/shared)
       → { changedLines, removedNames }  (nothing to do when both are empty)
  └─ ICodeMapService.nextEditLocations({ workspace, path, changedLines, removedNames })
       Local Host, the code map's single owner: reads the built index (never builds or refreshes it),
       reads the referencing files (secret-file and outside-the-project rules as for slices)
  └─ useNextEditStore (renderer, one entry per workspace key): the locations and the next one
       ← read by every file editor of that workspace (the Tab hint), advanced by Tab, cleared by
         Escape, by a newer save that finds locations, or when the last one was visited
```

- The store holds only what the Host returned for the last save that found locations; a newer save
  that finds locations replaces it (each save takes a counter and an older answer is dropped), and a
  save that finds none keeps it, so fixing one dependent file and saving it keeps the rest of the
  list.
- **Keeping locations current.** Whenever a file editor of the workspace saves a file, or loads or
  reloads it from disk (for example after the agent changed it), the pending locations in that file
  are refreshed from its text: each location moves to the closest line (to its old line) that still
  uses its name as a whole word and is not already taken by another pending location of that file.
  The name is the one written on the location's line when the code map found it: a location reached
  through a local alias or an aliasing barrel (`import { getUser } from "./alias"`, where the barrel
  exports `fetchUser as getUser`) carries that name in the additive `usageName` field and is matched
  by it; other locations are matched by the symbol;
  a location with no such line left is dropped (the user or the agent already fixed it). When no
  location is left the list ends. Two workspaces never share an entry:
  the key is `workspaceIdentity?.trim() || workspacePath`.
- Remote workspaces have no code map, so the editor does not ask.

## What changed (`changedDefinitionHints`, pure)

A line diff of the previously saved text and the saved text (common first and last lines trimmed):

- `changedLines`: the 1-based numbers, in the previous version, of every removed or replaced line (at
  most 2,000). A definition whose first line (its signature) is among them changed its name or
  signature. Pure additions and deletions inside a body do not name the definition.
- `removedNames`: identifiers of at least 3 characters (`[A-Za-z_$][A-Za-z0-9_$]*`) that occur in the
  removed lines and in none of the added lines, in order of first occurrence, at most 50. A rename
  puts the old name here.

## Host operation `nextEditLocations` (`ICodeMapService`, channel `code-map`)

- Request (runtime-validated, `packages/shared/src/code-map.ts`): `{ workspace: { workspacePath,
  workspaceIdentity? }, path (absolute inside the project, or relative to it), changedLines:
  int ≥ 1 [≤ 2,000], removedNames: string[≤ 50] (identifier syntax, ≤ 200 chars), limit?: 1–50
  (default 20) }`.
- Answer: `{ status: "ok", symbols: [{ name, kind, line }], locations: [{ path (relative, "/"),
  absolutePath, line, column, symbol, preview (the line, trimmed, ≤ 160 chars) }] }` or `{ status:
  "unavailable", message }` for: no built code map ("Build the code map in Settings → Code map to see
  where else a change is needed."), a file that is not in the code map, a remote project.
- **Changed symbols.** Definitions of the file in the built index that other files can name
  (exported top-level definitions and members, `definitionKey`) whose `line` is in
  `changedLines`, or whose name is in `removedNames`; at most 10, in line order. A removed name that
  is not a definition of the file in the index (the index was refreshed after the rename) still
  counts when another indexed file imports this file and has a matching reference or stored import
  binding.
- **Locations.** For each changed symbol, other indexed files that reference its key (the name, or
  `.name` for a member) or reach it through a stored direct import binding; the edited file itself
  is excluded. Candidate files are ordered by indexed reference count. Each file is read again (at
  most 1 MiB, the code map's slice rules: never a file that may contain secrets or one that now
  points outside the project). Unaliased names and member calls use the whole-word reference rule.
  Named aliases use the imported spelling for a rename and the local spelling for a signature
  change. Default imports map signature references to their local name; renaming a default-exported
  function does not require changing its local import. Namespace and CommonJS module aliases match
  qualified member accesses and member values. Python `from` aliases and module aliases use the
  same mapping. At most 5 locations per file and `limit` in all are returned, ordered by file then
  line. A file that cannot be read is skipped.
- **Prediction boundary.** These are static matches against the current built index and safe current
  file text. This operation does not infer arbitrary semantic edits,
  follow more than three hops of ES re-exports, run a language server, or ask a model to predict changes. Binding extraction details, re-export hops and coverage
  are specified in [the import-binding addendum](next-edit-import-bindings-v153-row-1236.md).
- The index is used as built: nothing is parsed or refreshed, so the answer is immediate. Line
  numbers come from reading the files now, so they are current even when the index is older.

## Interface in the file editor

- After a save that found locations, the status row says "Saved. N places in M other files use
  <names>: Tab goes to the next one." (one symbol name, or the first two and "and K more").
- **Where the hint shows (the anchor).** The workspace's entry has an anchor: the file and line of
  the cursor when the save that found the locations happened, and, after each Tab, the file and line
  that Tab opened (the user is navigating). The hint shows, and Tab is taken, only in the editor of
  the anchor's file while its cursor is on the anchor's line, the selection is empty and no completion
  or edit suggestion is showing; everywhere else Tab keeps its normal meaning (indentation). The hint
  at the end of that line reads "⇥ Next edit: <file name>:<line> (<i> of <n>)". It hides while the
  user types and returns after 1 s without typing. Edits in the anchor's editor move the anchor line
  with the text (lines inserted or deleted above it). **Tab** opens that file at that line (the same navigation as go to definition) in the editor, not in
  the read-only viewer (a jump made from the editor opens its target with `openMode: "edit"`, so the
  anchor's editor exists and the hint continues in the file it opened; the first real-app run found the
  chain stopped after one hop because the target opened read-only; the revealed line also takes
  keyboard focus, so the next Tab is handled by the editor that now shows the anchor), and
  advances to the next location; after the last one the hint disappears. **Escape** with the hint
  showing clears the workspace's locations.
- The Tab priority is the one of `specs/inline-tab-completion.md`: completion, edit suggestion,
  import and jump hints, then the next-edit location, then the delimiter jump and indentation.
- The editor needs a way to open other files (`onOpenFile`); where it has none, only the status row
  is shown.

## Verification

- `tests/next-edit-locations.test.ts`: `changedDefinitionHints` (renames, signature changes, body-only
  edits, limits) and request validation.
- `packages/services/test/codeMapNextEdits.test.ts`: a real fixture project indexed with Tree-sitter;
  a renamed exported function, a changed signature and a renamed method give locations in the
  dependent files with current line numbers; the edited file is excluded; a secret file is never
  read; the index refreshed after the rename still finds importers; no built index and remote
  projects are unavailable.
- `packages/services/test/codeMapNextEdits.v153Row1236.test.ts`: named, default, namespace,
  CommonJS, and Python import bindings; current call-site lines; existing read-boundary coverage
  remains in the original service fixture.
- `packages/ui/test/nextEditHint.test.ts` (jsdom, real CodeMirror): the hint text, Tab opens the
  location and advances, hiding while typing, Escape clears, completion ghost text wins.
- Real app: in the isolated Electron run, renaming an exported function and saving shows the hint;
  Tab opens the dependent file at the reference.
