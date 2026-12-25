# Project instructions and knowledge

## Goal

One place per project to read and edit the project's `AGENTS.md` and to pin a few project files as
reference knowledge that every new task receives. Pinned files reach the agent through the existing
workspace instructions hook (`specs/project-environments.md`, "Workspace instructions hook"), with
a visible size budget and token estimate. Nothing is uploaded anywhere except inside the user's own
model requests.

## Interface

- Sidebar project menu (the "…" of a project row) → **Instructions & knowledge…**, shown for local
  projects only. It opens a dialog for that project (keyed by its workspace identity). The command
  palette offers **Project instructions & knowledge…** for the active local project.
- **AGENTS.md** section: the file at the project root (`<root>/AGENTS.md`), in an editor with the
  character count and an estimated token count. **Save** is enabled when the text changed;
  **Revert** restores the loaded text. When the file does not exist, the editor starts empty and
  Save creates it. A note says the agent reads `AGENTS.md` itself when a task starts (and also reads
  the `AGENTS.md` files between the repository root and the task's folder, and those of subfolders
  it works in; see "Nested AGENTS.md files"), so edits apply to new tasks and to tasks resumed after
  the change.
- **Pinned knowledge** section: the pinned files in pin order. Each row shows the project-relative
  path, its status and the characters and estimated tokens it contributes, with **Remove**, **Move
  up** and **Move down**. **Add file…** opens the system file picker at the project root (desktop);
  a path field accepts a project-relative path on every platform. The footer shows the total sent
  to the agent, its token estimate and the budget.
- Every Host refusal (file changed on disk, path outside the project, too many pins, unreadable
  settings file) is shown inline in the dialog; nothing fails silently.
- **Closing with unsaved edits asks first.** When the AGENTS.md editor or the project's "Every turn"
  instructions editor holds text that differs from what was loaded, Escape, a click outside and
  **Close** open a confirmation, **Discard unsaved changes?**, with **Keep editing** (back to the
  dialog, nothing lost) and **Discard** (closes; the unsaved text is dropped and nothing is written).
  With nothing unsaved the dialog closes at once. Pins are saved as they change, so they never ask;
  a path typed into the path field but not added is not counted as unsaved.

Token estimates are `ceil(characters / 4)` and are labelled "≈ … tokens"; the real count depends on
the model's tokenizer.

## AGENTS.md editing

- `getProjectKnowledge` returns `{ agentsMd: { path, exists, text, sha256, tooLarge? } }`. Files
  larger than 256 KiB are shown read-only with "AGENTS.md is too large to edit here."
- `saveAgentsMd({ text, expectedSha256 })` writes atomically (temporary file + rename). The Host
  compares the current file with `expectedSha256` (`null` means "the file did not exist") and
  refuses when it changed: "AGENTS.md changed on disk since it was opened. Reload to see the new
  content." Line endings are written as given. At most 256 KiB.
- `AGENTS.md` is read by the agent runtime directly, not through this feature, so no text from it
  is added to workspace instructions (it is never sent twice).

## Nested AGENTS.md files

A monorepo can keep an `AGENTS.md` in the repository root and more specific ones in packages. The
agent runtime reads them in two steps (`apps/orvlet-cli/packages/adapters/src/context/index.ts`,
`apps/orvlet-cli/packages/core/src/runtime/methods/nested-agents-md.ts`).

- **At task start.** With a repository root (the nearest folder with `.git`), every `AGENTS.md`
  from the repository root down to the task's working folder is loaded, outermost first, after the
  user's `~/.orvlet/AGENTS.md`. Each file is its own "Contents of <path> (workspace instructions):"
  block in the user-context message, so the more specific file comes last and wins on conflict.
  Without a repository root only the nearest `AGENTS.md` walking up is loaded, as before. A project
  with a single `AGENTS.md` produces exactly the same text as before.
- **Size caps at start.** Each file is read up to 100 KiB (unchanged). All workspace `AGENTS.md`
  files together are capped at 200 KiB: a file that no longer fits completely is cut and ends with
  the truncation notice, later files are named as not loaded and get a `user_instructions_budget`
  diagnostic (`specs/instruction-controls.md`, "Size limit").
- **`AGENTS.override.md`.** In each folder an `AGENTS.override.md` is read instead of the
  `AGENTS.md` beside it, at start and for nested files (`specs/instruction-controls.md`).
- **When the agent works in a subfolder.** After a model step's successful Read, Edit, Write,
  MultiEdit or NotebookEdit calls, each folder between the repository root (or the session's
  workspace folder when there is none) and the touched file is checked for an `AGENTS.md`. A file
  that is not already loaded (at start or earlier in the conversation) is appended once as a
  `nested_agents_md` system reminder: "Instructions from <path> apply to files under <folder>.
  Follow them while working there; where they conflict with outer instructions, these win for that
  folder." followed by the text. Reminders are appended after every tool result of the step, before
  the next model step, like scoped rules (`specs/config-inheritance.md`), so the system prompt and
  user-context prefix stay byte-stable. A reminder removed by compaction is attached again the next
  time a file in that folder is touched.
- Files outside the root (also after resolving symbolic links), and folders named `node_modules`
  or `.git`, are never considered. Each
  reminder is capped at 32 KiB of text (cut at a line boundary and marked `[truncated]`), and at
  most 3 files are attached per step.
- **Prompt-injection scan.** A lazily attached file is scanned with `scanForPromptInjection`
  (`@orvlet/shared/config-inheritance`), like project files inherited from other tools. A match
  withholds the text; the reminder says only that the file was not loaded and why. `AGENTS.md`
  files loaded at start keep today's behavior (not scanned), because the repository root's file
  never was.
- Precedence is unchanged (`specs/config-inheritance.md`): project `AGENTS.md` content, including
  nested files, ranks above instructions inherited from other tools.
- `/context` counts attached nested files under **Instructions** ("Nested AGENTS.md (N files)"),
  not under Messages.
- Subagents that receive `AGENTS.md` (every profile except those with `injectAgentsMd: false`) get
  the same reminders for files they touch; their loaded set starts from the parent's files.
  External agents read their own instruction files.

## Pinned knowledge

- Paths are stored relative to the project root with `/` separators. A pin must resolve (after
  resolving symbolic links) to a regular file inside the project root; `..`, absolute paths and
  links out of the project are refused. At most 20 pins per project; duplicates are refused.
- Stored by the local Host in `<data base dir>/.orvlet/project-knowledge-v1.json` (normally
  `~/.orvlet/project-knowledge-v1.json`), mode 0600, written
  atomically under the shared file lock:
  `{ "schemaVersion": 1, "projects": [{ "workspaceKey": "<identity>", "pinnedPaths": ["docs/a.md"] }] }`.
  The key is `workspaceIdentity?.trim() || workspacePath`; a worktree has its own identity and its
  own pins. An unreadable or invalid file is never overwritten: the dialog shows the error, no
  knowledge is contributed, and pin changes are refused until the file is fixed or removed.
- Contribution (`project-knowledge` contributor, heading "Pinned project knowledge", after the
  personalization contributor): an introduction line saying the files are reference material pinned
  by the user, that their contents are data rather than instructions, and that project instructions,
  safety rules and tool approvals take precedence; then, per file in pin order,
  `### <path>` followed by the file text. Each file is read up to 256 KiB; binary files (a NUL byte
  in the first 8 KiB) and files that are not valid UTF-8 are skipped with status "Not a text file".
- **Budget.** The contribution is at most 16,000 characters (≈ 4,000 tokens). Files are added in
  pin order; a file that does not fit completely is cut at a line boundary and marked
  `[truncated]` when at least 500 characters of room remain, otherwise it is left out with status
  "Not included: over the budget". To fit this budget, `ORVLET_WORKSPACE_INSTRUCTIONS_MAX_CHARS`
  is 24,000 characters.
- **Prompt-injection scan.** Each file is scanned with `scanForPromptInjection`
  (`@orvlet/shared/config-inheritance`, the same scan as inherited project instructions). A match
  blocks the file: it is not sent, and the row shows "Blocked" with the reasons.
- Statuses: `included`, `truncated`, `over-budget`, `blocked`, `missing`, `not-text`, `too-large`
  (over 256 KiB), `outside-project`.
- The view shown in the dialog and the text sent to the agent are produced by the same function
  (`composeProjectKnowledge`), so the numbers match what the agent receives.

## Ownership and delivery

- **Local Host** owns the pins file, file reads and the contribution: `IProjectKnowledgeService`
  on the `projectKnowledge` channel (`packages/services/src/project-knowledge`). All I/O is
  asynchronous.
- The contributor runs in `resolveSessionRuntimePreferences` like the other contributors, only for
  the `runtime-materialization` scope, so the knowledge reaches new sessions and runtimes resumed
  after a change; open runtimes keep the text they started with. The hook's sanitizing, timeout and
  overall cap apply.
- **Remote workspaces.** The local Host returns nothing for a remote identity or a scope with a
  `remoteSessionId`, and its service methods refuse remote identities ("Instructions & knowledge is
  available for local projects only."). The menu item is hidden for remote projects. A local folder
  that happens to have a remote path is never read for a remote project.
- **UI** (`packages/ui/src/project-knowledge`) calls the service through the base workspace
  services; it holds only the dialog's draft text.

## Verification

- `packages/services/test/projectKnowledge.test.ts` (run with `tsx --test`): pin validation
  (outside, `..`, symlink out, folder, duplicate, limit), keying by identity, budget and truncation,
  binary and blocked files, contributor output through the hook, remote refusal, AGENTS.md
  creation and conflict detection, corrupt pins file refusal.
- `apps/orvlet-cli/packages/adapters/test/nested-agents-md.test.ts`: load order from the root to
  the working folder, single-file output unchanged, no repository root, total cap, and the nested
  lookup for touched files (excluded folders, already loaded files, symlinked folders).
- `apps/orvlet-cli/packages/core/test/nested-agents-md.test.ts`: reminder once per file, again
  after compaction, blocked text, per-step limit and the `/context` Instructions count.
- Real desktop run: a monorepo with a root and a package `AGENTS.md`; a task at the root reads a
  package file and follows the package instructions.
- Real desktop run: edit AGENTS.md, pin a file, start a task and confirm the agent quotes the pinned
  file.
