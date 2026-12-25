# Find in files and replace

## Goal

Search the text of every file of a project for a string or a regular expression, see the matches
grouped by file, preview a replacement and apply it to the chosen files in one step that can be
undone (Zed's project search with regex and replace, VS Code's Search view).

## Behavior

- **Entry.** **Find in files** in the side pane's add-tab menu (and in the empty side pane's **Open tab** list) opens the **Find in files** tab (one
  per workspace, like Run and Debug).
- **Query.** Text or regular expression (JavaScript syntax, `u` flag), **Match case**, **Whole
  word**, and optional **Files to include** globs (comma separated, for example `src/**, *.md`).
  An invalid regular expression shows the parser's message and searches nothing. Matches never
  span lines. A zero-length match (for example `x*(?=y)` just before a `y`) is not a match: the
  scan moves one position on. Find, the counts and Replace use this one iterator (`lineMatches`),
  so Replace changes exactly the matches find lists and counts.
- **Results.** A tree of files (relative path, number of matches in the file) with their matching
  lines (line number and the line with the match highlighted). Clicking a line opens the file in the
  editor at that line. At most 2,000 matches and 200 matches per file are listed; every match in a
  listed file is still counted (`total`), and the summary says "N matches in F files, L listed" when
  some are not listed. The panel says why a search stopped early (see **Bounds**) and how many files
  were searched.
- **Editable multi-buffer.** **Open in editor** combines the included result files in one
  editable CodeMirror view, with one excerpt per unique listed matching line and read-only path/line
  headers. Multiple selections can edit several files in the same transaction; Undo/Redo reverses
  those edits together. Separators cannot be deleted or crossed by an edit. Unseen source text is
  preserved. Host positions supply initial highlights; the renderer never reruns the expression.
  Pre-existing dirty drafts use a clearly labelled full-draft excerpt without stale search marks;
  external draft changes reset the projection and history. Full reads must match search SHA, and
  changed or unreadable files are omitted with an explanation. Limits remain 100 files, 64 MB
  aggregate and 2 MB per file, refusing an oversized opening before reads. The existing window-memory
  draft store owns full file text using workspace identity/path keys. **Preview changes** shows all
  dirty files' full diffs. **Save all changed files** snapshots every dirty draft and saves through
  existing per-file CAS with original line endings. It reports partial success/conflicts/refusals;
  failed or newer concurrent edits remain available. Saves are not a multi-file atomic transaction.
  See `find-in-files-multibuffer-v153-row-1308.md` for admission, ownership and acceptance details.
- **Which files.** The same file index as the `@` file picker and file search: the project's
  `.orvletignore` rules (which carry the synced `.gitignore` patterns) and the default exclusions
  (`node_modules`, build output, `.git`, …). In addition a file is skipped when it may contain
  secrets (`isSecretFilePath`, `specs/tool-approvals.md`, by its listed path and by its real path),
  when it is not a regular file (a FIFO, socket or device; `lstat().isFile()`), when it is a
  symbolic link or reached through one (its real path differs from its path, or lies
  outside the project's real root), when it is larger than 2 MB, or when it is not UTF-8 text; the
  panel reports how many were skipped for each reason. A file is opened with `O_NOFOLLOW` and
  checked on the open descriptor, and with `O_NONBLOCK`, so a link or FIFO swapped in after the path
  check is refused, not read and not waited on.
  Files are read on the Host that owns the workspace, at most 8 at a time; nothing is sent to a
  model.
- **Git runs contained.** In a Git repository the scan lists what Git does not ignore with
  `git ls-files --cached --others --exclude-standard`, run hardened at `read` (`specs/git-hardening.md`:
  no fsmonitor, hook, filter or other program the repository names, no inherited Git variables) with
  `-c core.untrackedCache=false`, under the private-state guard, so a repository's config cannot make
  it run a program (an fsmonitor hook, for example). A configuration that cannot be read counts as a
  failed listing. The project is in a repository when it or any folder
  above it has `.git`. When the listing fails there (no Git, a damaged repository), the search still
  runs over the file index and the panel says "Git's ignore rules could not be read here, so
  git-ignored files may be included." When Git does not answer before the search's deadline, the
  search stops and says so ("Git did not list this repository's files in time…") rather than
  search files Git would have ignored. The deadline covers the whole hardened Git call: the
  helper's preparation (its configuration reads, `specs/git-hardening.md`) is given the same abort
  signal, so at the deadline no further preparation step starts and a running one is ended, and
  the listing itself is never started.
- **The expression runs in a worker.** The user's expression runs only in the Host's extraction
  worker thread (a separate instance for Find in files), never on the Host's event loop and never in
  the renderer. Each file has a 2-second budget, counted once the worker has loaded; a file over
  budget ends the worker and the search with "The expression took too long on <file>. Simplify it
  and search again." (a catastrophic pattern such as `(a+)+$` on a long line), and in Replace that
  file is refused with the same reason. JavaScript has no linear-time engine without a new
  dependency, so the budget is the bound.
- **Bounds.** A search stops after 20,000 files, 256 MB read, 20 seconds or 2,000 listed matches,
  whichever comes first, and says which (up to 8 files in flight may finish after the byte bound).
  The 20 seconds are a hard bound on the whole search: the Git listing and the file index listing
  wait at most what is left (at the deadline the search gives up its wait on the file index scan,
  which the `@` picker and file search share: the scan itself stops when no other caller still
  waits for it, and is not cached then), and each file's expression budget is the smaller of 2 seconds and what
  is left, including the worker's start-up. Listed matches are counted when each file's result
  arrives, so files searched in parallel never list more than 2,000.
- **Cancel.** Each search has an id chosen by the panel. A new search, **Stop**, or closing the panel
  cancels the previous one on the Host (`cancelWorkspaceFind`): the scan stops reading, the worker
  running its expression is ended, and the search answers `cancelled`.
- **Search engine.** A Node scan over that index in the Local Host (or the remote Host for a
  remote workspace, keyed by `workspaceIdentity?.trim() || workspacePath`). The Host has no native
  ripgrep binary (the agent's ripgrep is WebAssembly inside the agent process), so none is used.
- **Replace.** With a replacement text (for a regular expression `$1`, `$&` and `$<name>` refer to
  groups), each match line of a checked file shows its replaced form; an unchecked file shows its
  matches without one. The preview expands the replacement from the captures the Host recorded for
  the match on its full line (`previewWorkspaceReplacement`), so lookarounds and groups show exactly
  what Replace writes, and the renderer never runs the expression. **Replace all** (after a
  confirmation naming every match in the checked files, listed or not, and saying so when some are
  not listed) applies the replacement to the files still checked in the tree. Each
  file is written through the editor's save path (`writeWorkspaceTextFile`): only when its content
  still has the SHA-256 the search saw, as one atomic rename keeping permission bits. A file changed
  since the search is skipped and reported ("changed since the search"); the others are written.
  A file that is, or is reached through, a symbolic link is refused, checked again right before the
  write; Undo applies the same check.
- **Undo.** The replace result keeps, in the Host that did it, the previous content of each
  written file for the last 10 replacements (at most 20 MB in all). **Undo replace** restores each
  file only while it still has the content the replacement wrote; a file edited since is left alone
  and reported. The journal lives in memory: after the Host restarts (window closed, app quit) the
  replacement can no longer be undone, and the button says so.
- Open editor drafts of replaced files are not rewritten: the editor already reports a file that
  changed on disk under an unsaved draft (`specs/file-editor.md`).

## Ownership

- Host: `packages/services/src/file/workspaceFindReplace.ts` (with its file access in
  `workspaceFindFiles.ts`: contained Git listing, path checks, no-follow read) owns the scan, the cancellation, the
  replace writes (via `createWorkspaceTextFileEditor`) and the undo journal; exposed on
  `IFileService` as `findInWorkspaceFiles`, `cancelWorkspaceFind`, `replaceInWorkspaceFiles` and
  `undoWorkspaceReplace` (optional, so an older Host answers "not supported"). The expression runs
  in `hostExtractionWorker.ts` (`regexFind`, `regexReplace` tasks) through `extractionWorkerClient.ts`.
- Shared: request and result types plus the pure matcher (`buildWorkspaceFindMatcher`,
  `findInText`, `applyWorkspaceReplace`, `previewWorkspaceReplacement`) in
  `packages/shared/src/workspaceFindReplace.ts` (`@orvlet/shared/workspace-find-replace`).
- UI: `packages/ui/src/find-in-files/FindInFilesPanel.tsx` holds the query, results and last replace
  id; `FindInFilesMultiBuffer.v153Row1308.tsx` holds the combined excerpt view and uses the existing
  `useFileEditorDraftStore` for each file's single renderer-owned draft. The workspace-scoped
  `IFileService` reads and compare-and-swap writes the files; strings are in `en-US-find-in-files.ts`.

## Verification

- `tests/workspace-find-replace.test.ts`: on a temporary Git project, text, case, whole word,
  regex with groups, include globs, `.gitignore`d and secret files skipped, binary and large files
  counted, limits; replace writes only unchanged files and reports a changed one; undo restores
  the replaced files and leaves a file edited since.
- `tests/workspace-find-replace-hardening.test.ts`: a repository whose `core.fsmonitor` names a
  program (it does not run); links to a secret, to a project file and to a folder outside are
  neither searched nor written; `(a+)+$` on a line of 30 `a`s ends by the time budget while the
  Host's event loop keeps running, and Replace refuses that file; the file bound; a search cancelled
  while its expression runs answers `cancelled` promptly; a file with 250 matches counts 250 with
  200 listed; a lookbehind preview equals what Replace writes; `x*(?=y)`, `\b(?=foo)|bar` and
  `a{0}(?=b)|c` replace exactly the matches find counts; a listing that never ends and a slow file
  both end at the search's time limit; a link is refused by the no-follow read; a failed ignore
  listing is reported; 12 files of 200 matches list exactly 2,000; a FIFO is skipped without
  hanging; the listing is told to stop at the deadline; a Git that does not answer stops the search
  with nothing searched; the repository is found above a project folder.
- `packages/ui/test/findInFilesPanel.test.tsx`: the real panel over a file service answering from
  the Host implementation on a temporary folder: results tree, preview of the replacement (none for
  an unchecked file), Replace all, Undo replace, and a confirmation counting unlisted matches.
- `packages/ui/test/findInFilesMultiBuffer.v153Row1308.test.tsx`: real Host and mounted
  combined editor, simultaneous cross-file changes/Undo, unique matching-line excerpts, preservation
  of unseen lines, separator refusal, mapped offsets, all-file diff and CAS outcomes, line endings,
  newer edits during save, external draft fallback, stale SHA and all-or-nothing bounds.
