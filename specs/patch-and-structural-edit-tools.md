# Patch and structural edit tools: ApplyPatch, ast_grep, ast_edit, NotebookEdit

## Goal

Some models edit code best with a multi-file patch, and some changes are clearer as a syntax-aware
rewrite than as a text replacement. Three agent tools add those styles next to Read, Edit and Write.
None of them adds a new permission kind, a new sandbox or a new way to reach files outside the
project: they reuse the edit permission, the secret-file check, the approval reviewer's hard limits
and the "only offered tools run" gate.

## ApplyPatch

### Format

`ApplyPatch` takes one string, `patch_text`, in the structured patch format used by several coding
agents (OpenAI Codex, OpenCode). Orvlet reimplements the format; no code is copied.

```text
*** Begin Patch
*** Add File: docs/new.md
+first line
+second line
*** Update File: src/app.ts
*** Move to: src/main.ts
@@ function start() {
 context line
-removed line
+added line
*** End of File
*** Delete File: old/unused.ts
*** End Patch
```

- A patch starts with `*** Begin Patch` and ends with `*** End Patch`. A patch wrapped in a shell
  heredoc (`apply_patch <<'EOF'` … `EOF`) is unwrapped first; blank lines around the markers are
  ignored.
- `*** Add File: <path>` is followed by one or more `+` lines, the whole new file.
- `*** Delete File: <path>` has no body.
- `*** Update File: <path>` may be followed by `*** Move to: <path>` and one or more hunks. A hunk
  starts with `@@` or `@@ <anchor>`; its lines start with a space (context), `-` (removed) or `+`
  (added). An empty line inside a hunk counts as an empty context line. `*** End of File` after a
  hunk anchors that hunk at the end of the file. The first hunk of a file may omit its `@@` line.
- Paths are relative to the working folder (absolute paths are accepted). A file may appear only
  once per patch.

### Matching

Each hunk's old lines (context and removed lines) are searched for in the file from the position
after the previous hunk, after moving past the `@@ <anchor>` line when one is given. The search
tries, in order and stopping at the first level that finds a match: exact lines; lines equal after
removing trailing whitespace; lines equal after trimming both ends; lines equal after also mapping
typographic punctuation (curly quotes, dashes, non-breaking spaces) to ASCII. A match found at a
fuzzy level replaces the file's actual lines, so indentation outside the changed lines is kept.

When no level matches, the whole patch fails with `apply_patch_hunk_not_found` and a message that
names the file and the hunk number, quotes the expected lines (at most 12) and, when a line of the
hunk occurs in the file, shows the nearest region ("Closest match starts at line N: …") so the model
can re-read and retry. When an anchor is not found the message says so.

### Atomicity

The tool validates everything before it writes anything:

1. Parse the whole patch. A syntax error fails the call (`apply_patch_invalid_patch`) with the line
   number; an empty patch fails with `apply_patch_empty_patch`.
2. Resolve every path (sources and move destinations) and check workspace containment (below).
3. Read every updated, moved and deleted file, and check that an added file or a move destination
   does not exist (`apply_patch_file_exists`) and that an updated or deleted file does
   (`apply_patch_file_not_exist`).
4. Apply every hunk in memory.
5. Only then write: added and updated files (atomic write of each file, with the revision read in
   step 3 as the expected revision), move destinations, then removals of moved sources and deleted
   files.

If a write fails in step 5 (a file changed in between, disk full, permission), every file already
written in this call is restored to its content from step 3 (created files are removed again) and
the call fails with `apply_patch_io_error`, naming the file and saying that the other files were
restored. Restoration is best effort; a file that could not be restored is named in the message.

Unlike Edit, ApplyPatch does not require a prior Read: the context lines prove what the model
expects. When the file was read in this task and changed on disk since, the call fails like Edit
("File has been modified since read …"). After a successful call the read state of each written
file is updated like after Edit, so a later Edit or Write does not need another Read.

### Permissions, containment and secrets

- **Permission.** ApplyPatch uses the `edit` permission with the same risk level and side-effect
  scope as Edit and Write: "Accept edits" allows it, plan mode and read-only profiles refuse it,
  project rules for `Edit` also match ApplyPatch (each file is matched as written, normalized
  relative to the working folder, so `./a.txt` and `sub/../a.txt` meet a rule for `a.txt`, and as an
  absolute path; on a case-insensitive volume deny and ask rules also ignore case while allow rules
  stay exact, `specs/tool-approvals.md` "Path rules for file tools"), and hooks matching `Edit` or
  `Write` also match it
  (the existing hook alias). The Reviewer profile never offers it.
- **Containment.** Every path in a patch, including `Move to`, is checked by the
  outside-the-project rule (`specs/tool-approvals.md`, "Files outside the project"), after
  following symbolic links of the path or of its nearest existing parent: a path outside the
  workspace asks with the folder named, exactly like Edit and Write, and runs only after the user
  allows it (once, for the task or for the project) or in Full access. The handler keeps its own
  containment check as a second line: every resolved path must lie inside the workspace or inside a
  folder the permission flow allowed for this call (the task's and project's allowed folders and
  the folders just approved); in Full access the handler does not restrict the folder. ast_edit
  applies the same check to the files it rewrites.
- **Secret files (default deny, row 2360).** A patch that names a file that may contain credentials or
  secrets (`specs/tool-approvals.md`, "Files that may contain secrets"; `isSecretFilePath`: `.env*`,
  private keys, `.npmrc` and similar) is refused as a whole with `apply_patch_sensitive_path` (code 11)
  before anything is read, journaled or written. This covers every path in the patch (added, updated,
  moved to, deleted). The reason: the effect ledger copies original bytes and the result would show the
  file's lines to the model. Such a file is changed with Edit or Write, which ask first.
- **Approval reviewer.** Every path in the patch is checked against the reviewer's hard limits
  ("Writes outside the workspace", "Credentials and secrets"); a patch the classifier cannot parse
  is `uninspectable`.
- **Command sandbox.** ApplyPatch runs no command, like Edit and Write; the command sandbox does not
  apply (`specs/command-sandbox.md`, "Only the Bash tool … are confined").

### Limits

- `patch_text` is at most 2 MiB (UTF-8), a patch names at most 200 files and has at most 2,000
  hunks. A larger patch fails with `apply_patch_too_large` ("The patch is too large (3.1 MiB; at
  most 2 MiB). Split the change into several smaller patches.", "The patch changes 201 files; at
  most 200 …", "The patch has 2001 hunks; at most 2000 …"). The check is the tool's `validateInput`,
  so it runs before hooks, permission checks and approvals and before any file is read; the handler
  checks again for input a PreToolUse hook rewrote (`core/src/tool/apply-patch/limits.ts`).
- Matching is linear in the file and hunk length: each file's lines are normalized once per match
  level, and each level searches with the Knuth-Morris-Pratt algorithm, so a large or repetitive
  file cannot make a hunk search quadratic. The "closest match" shown after a failed hunk stops
  after 5 million line comparisons and shows the best region found so far. The handler yields to
  the event loop between files.
- An updated file has no size limit of its own; matching it is linear in its length.

### Result, timeline and checkpoints

- The model receives a short summary: one line per file (`A path`, `M path`, `D path`,
  `R old -> new`) and "(file state is current in your context — no need to Read it back)".
- The timeline shows a `file_diffs` display: one entry per file with its diff and line counts.
- One workspace checkpoint per call records every file, so undo, rewind and the checkpoint tree
  restore all files of the patch together. A deleted file (or the old path of a move) is recorded
  with `deletedAfter: true`: rewinding recreates it with its old content.

### Which models are offered ApplyPatch

ApplyPatch is registered for every session but offered only where it helps: when the model of the
step belongs to a family trained on this patch format (`prefersApplyPatch(modelId)` in
`packages/shared/src/model-chat-profiles.ts`: gpt-oss, GPT-4.1, GPT-5 and the o-series; not GPT-3.5,
GPT-4 or GPT-4o), or whose declaration on its provider names the native `apply_patch` tool or the
grammar form of ApplyPatch (`specs/model-capability-lifecycle.md`, "Tools on the wire"), and the
step's prompt profile is Full or Compact. The Minimal profile never offers it. Edit and Write stay offered alongside it. A
model that calls ApplyPatch without being offered it gets "Tool ApplyPatch is not available in this
session." (`specs/tool-approvals.md`, "Only offered tools run"). Subagents and workflow actors
follow the same rule for their own model.

## Structural search and replace: ast_grep and ast_edit

### Engine and packaging

Both tools use the `@ast-grep/napi` package (MIT; prebuilt for darwin-arm64, linux-x64 and
linux-arm64 with glibc and musl; the Windows prebuilds are locked but never installed). The
adapters package loads it lazily when a session is created
(`@orvlet/adapters/structural-search`); when it cannot be loaded (no prebuild for the host, a
stripped install), the two tools are simply not registered and nothing else changes.

- The CLI bundle keeps `@ast-grep/napi` external, like node-pty.
- The Local Host passes the directory of the copy it ships in `ORVLET_AST_GREP_NAPI_PATH` (as it
  does with `ORVLET_NODE_PTY_PATH`), so the packaged desktop agent loads the same addon. The desktop
  package keeps only the darwin-arm64 prebuild, unpacked from `app.asar`
  (`desktop-native-package-policy.mjs`, `electron-builder.config.js`).
- Not yet shipped: the remote workspace assets (SSH/Docker hosts) and the standalone SEA binaries do
  not contain the package, so on those hosts the tools are not offered. Adding them means copying
  the Linux prebuild packages into the remote assets like node-pty.
- `node scripts/licenses.mjs check` covers the packages; their notices use the upstream ast-grep
  LICENSE (`third-party/npm-overrides.json`), because the prebuild packages ship none.

The napi build knows JavaScript, TypeScript, TSX, HTML and CSS. Other languages would need the
separate `@ast-grep/lang-*` parser packages, which are not bundled; the tools list the supported
languages in their schema.

### ast_grep

`ast_grep({ pattern, lang, path?, glob?, max_results? })` finds syntax nodes that match an ast-grep
pattern (`console.log($MSG)`, `useEffect($$$ARGS)`). `path` is a file or folder (default: the working
folder); `glob` narrows the files of a folder; `max_results` defaults to 50 (at most 200).

- Read-only, low risk, no approval, allowed in plan mode, like Grep.
- Files are listed through the workspace file system (the same walk as Glob) and filtered by the
  language's extensions; `node_modules`, `.git`, `dist`, `build`, `out`, `coverage`, `.next`,
  `.turbo`, `.cache` and `vendor` folders below `path` are left out. At most 5,000 files and
  2 MiB per file are parsed; larger or unreadable files are counted and skipped.
- A folder search never reads a file that may contain secrets; the result says "Left out N file(s)
  that may contain secrets". Searching one such file by `path` asks like Read.
- An invalid pattern (for example two statements, "Multiple AST nodes") fails with the engine's
  message. A pattern that is not valid code for the language simply matches nothing.
- The result lists each match with its file, start line and column, the matched text (at most 400
  characters) and the values of named meta-variables.

### ast_edit

`ast_edit({ pattern, rewrite, lang, path?, glob?, apply? })` rewrites every match of `pattern` with
`rewrite` (meta-variables such as `$MSG` are substituted).

- `apply` defaults to `false`: the tool returns the unified diff of every file it would change and
  writes nothing. This preview is read-only and needs no approval.
- With `apply: true` the tool uses the `edit` permission exactly like Edit (same prompts, modes,
  rules and plan-mode refusal). Because a folder rewrite changes files the permission check cannot
  list in advance, an `Edit` deny or ask rule applies when the file or folder it names (the part
  before any `*`) lies inside the rewritten `path` (default: the working folder) or contains it; a
  `path` with a supported file extension names one file and is matched like Edit. An allow rule
  applies only when it names the rewritten `path` itself or has no content. The files are written with the same all-or-nothing procedure as
  ApplyPatch (compute every file first, write, restore on failure), the same workspace containment
  and the same secret-file handling (a secret file is never rewritten by a folder run; naming one by
  `path` asks first).
- At most 100 files and 2,000 replacements per call; a larger rewrite fails before writing and asks
  the model to narrow `path` or `glob`.
- The result and timeline carry the same `file_diffs` display and checkpoint as ApplyPatch.
- Both tools are offered with the Full prompt profile only (Compact and Minimal keep their fixed
  tool lists), because the pattern language needs a capable model.

## NotebookEdit

Edit and ApplyPatch refuse `.ipynb` files ("Use NotebookEdit to edit this file"), because a text
replacement in notebook JSON easily breaks the file or its outputs. NotebookEdit is the tool they
point to (`core/src/tool/handlers/notebook-edit.ts`, contract `contracts/src/tools/notebook-edit.ts`).
It is a built-in tool registered for every session and offered with the Full prompt profile
(Compact and Minimal keep their fixed tool lists); the Reviewer profile never offers it.

### Input and behavior

- `notebook_path` (required, `.ipynb`), `cell_id` or `cell_index` (0-based), `new_source`,
  `cell_type` (`code`, `markdown`, `raw`), `edit_mode` (`replace` default, `insert`, `delete`) and
  `clear_outputs`.
- A cell is found by its `id`; `cell-N` names the cell at index N when no cell has that id (the
  form other agents use); otherwise `cell_index`.
- **replace** sets the cell's source. `cell_type` changes the type: a code cell turned into markdown
  or raw loses `outputs` and `execution_count`; a cell turned into code gets empty ones. The
  cell's outputs and execution count are kept unless `clear_outputs` is true.
- **insert** adds a cell of `cell_type` (required) after `cell_id`, at position `cell_index`, or at
  the start. A notebook at nbformat 4.5 or later (or whose cells already have ids) gives the new
  cell a unique 8-character id. A new code cell has empty outputs and a null execution count.
- **delete** removes the cell.
- Everything else is kept as it was: other cells and their outputs, cell metadata, attachments,
  notebook metadata, key order, the source style of the edited cell (a list of lines or one
  string), the file's indentation (Jupyter writes one space) and its final newline.
- Failures change nothing and say why: not a notebook, missing file, invalid JSON, nbformat below
  4, unknown cell id, index past the end, missing `new_source` or `cell_type`, a notebook larger
  than 64 MB.
- **Read first.** The notebook must have been read in this task (any read counts, since notebooks
  with images are often read in part) and must not have changed on disk since; otherwise "Notebook
  has not been read yet…" or "Notebook has been modified since read…".

### Permissions, containment, secrets and checkpoints

- The `edit` permission with the risk level and side-effect scope of Edit: "Accept edits" allows
  it, "Ask before changes" asks (file-write prompt; the subject is the notebook), plan mode and
  read-only profiles refuse it. Project rules name the tool `NotebookEdit` and match its
  `notebook_path` like other path rules (`specs/tool-approvals.md`, "Path rules for file tools");
  "Always allow" stores the notebook path.
- **Containment** is ApplyPatch's: the notebook must resolve inside the workspace root after
  following symbolic links; otherwise "<path> is outside the workspace".
- **Secret files.** Its result and diff carry the notebook's text, so a notebook path that is, or
  links to, a file that may contain secrets (or a file with several hard links) asks with the
  secret-file prompt, even in Full access, like Read.
- The result has `filePath`, `originalFile`, `content` and `structuredPatch`, so the timeline shows a
  `file_diff`, one workspace checkpoint records the before and after text (undo and rewind restore
  it), and the read state is updated (no Read needed before the next edit).

## Verification

- `apps/orvlet-cli/packages/core/test/apply-patch.test.ts`: parser (all operations, heredoc, syntax
  errors), fuzzy matching levels, a context mismatch error with the closest match, atomicity (a
  failing second file leaves the first untouched; an I/O failure while writing restores the files
  already written), containment escape (`../`, absolute path, symbolic link, `Move to` outside),
  a secret file asks, move, delete, add over an existing file, read-state staleness, the offer gate
  by family and profile, reviewer hard limits.
- `apps/orvlet-cli/packages/core/test/apply-patch-limits.test.ts`: the size, file and hunk limits
  (before permissions and in the handler), a bounded search in a 200,000-line repetitive file, and
  an ordinary hunk near the end of a large file.
- `apps/orvlet-cli/packages/core/test/ast-structural-tools.test.ts`: with `@ast-grep/napi` itself:
  meta-variables, folder listing (dependencies and secret files left out), preview vs apply,
  nested matches, UTF-16 offsets with non-ASCII text, invalid patterns, and the permission split
  (preview free, apply asks like Edit, plan mode, a secret `path` asks).
- `apps/orvlet-cli/packages/core/test/notebook-edit.test.ts`: registration and the Edit pointer,
  replace by id and index (outputs, metadata, indentation and other cells kept; `clear_outputs`),
  cell type changes, insert (ids, positions) and delete, failures that change nothing, read-first
  and staleness, containment (direct and through a link), the checkpoint candidate, and the
  permission split (Accept edits allows, Ask asks, a notebook linked to `.env` asks with the secret
  prompt in Full access).
- `apps/orvlet-cli/packages/bootstrap/test/apply-patch-acp.test.ts`: end to end with the ACP server,
  an isolated home and a scripted OpenAI-compatible model: the model applies a multi-file patch,
  the files change, a failing patch changes nothing, the Accept-edits mode allows it without asking.

## Mass-deletion guard for Edit (row 2364)

An `Edit` call is refused with `EditErrorCode.MASS_DELETION` (15) when the file has at least 20 lines and
the edit would remove at least half of them (emptying a file counts). The file is not written; the model
sees the line counts and is told to use `Write` for a deliberate rewrite or to split the change. Smaller
edits and files under 20 lines are unchanged. Implemented in `core/src/tool/edit-deletion-guard.ts`,
called by the Edit handler after the replacement is computed and before anything is written.

Executed: `tsx --test apps/orvlet-cli/packages/core/test/edit-deletion-guard.row2364.test.ts` (3/3).
Not run: a real model attempting a mass deletion in the app.

## ApplyPatch effect ledger and crash recovery (row 2360)

ApplyPatch keeps a small ledger in `<workspace>/.orvlet/patch-journal/<id>.json`, where `<id>` is the
SHA-256 of the workspace root and the patch text. Only file hashes and, while a write is in flight, the
original bytes are stored; nothing leaves the Mac.

- **Before any write**, a pending journal records each touched file's original bytes and hash.
- **On every call**, pending journals from an interrupted run are recovered first: files the killed run
  had already changed (current hash differs from the recorded original) are restored to the recorded
  bytes, or removed when they did not exist; then the journal is deleted. A file whose current content
  still equals its original is left alone.
- **After the writes**, the journal becomes a committed entry holding the original and resulting hashes.
  Sending the same patch again while every file still has its resulting hash returns "Already applied"
  and writes nothing. If any file changed since, the patch is planned and applied normally.
- If the writes fail, the existing in-call restore runs and the journal is dropped. The newest 50
  committed entries are kept.
- Secret-file, containment and permission checks are unchanged and run before the ledger is touched.

Executed: `tsx --test apps/orvlet-cli/packages/core/test/apply-patch-journal.row2360.test.ts`
(2/2: duplicate patch applied once; a child process SIGKILLed on its second write is undone and the
resent patch applies exactly once), plus `apply-patch.test.ts` and `apply-patch-limits.test.ts`
(24/24 together). Not run: a kill during a real model-driven task in the app.
