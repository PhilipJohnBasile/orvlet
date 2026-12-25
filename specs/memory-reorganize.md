# Reorganize memory as a reviewed new copy (ledger row 1660)

Settings → Memory gets a **Reorganize memory** job that rereads the memory folder and chosen past
tasks and proposes a reorganized memory set. The current memory stays exactly as it is until the
user accepts all or part of the proposal. Complements automatic consolidation
(`specs/agent-memory.md`, "Consolidation"), which only merges near-duplicates and archives decayed
entries.

## Job (`packages/services/src/memory/memoryReorganize.ts`)

- Input: the memory folder, at most 20 selected saved tasks (temporary chats are refused and never
  read), optional instructions (≤ 2 000 characters), the user's chosen local or own-key model and an
  abort signal.
- The job reads the topic files (not `MEMORY.md`, dot files or `archive/`), at most 200, and a
  secret-redacted excerpt of each task (the last 6 000 characters). It asks the model for JSON
  `{ memories: [{ name, description, type, body, sources, from }] }`.
- Validation: kebab-case unique names, known types, `sources` limited to the selected task ids,
  `from` limited to current entry names, bodies redacted and ≤ 4 000 characters. An entry with
  neither a source task nor a current entry behind it is dropped (no unsupported facts).
- The candidate (job id, time, the SHA-256 of the memory files it read, task ids, memories and the
  diff) is written atomically to `.memory-candidates/<jobId>.json` beside the memory folder, never
  inside it, so recall never loads it. An aborted job writes nothing.

## Diff and review

Each candidate entry is classified against the current files: **new** (no current entry behind it),
**merged** (several current entries), **split** (one current entry feeding several candidates),
**changed** or **unchanged**; current entries no candidate uses are **removed**. Every entry
lists its source tasks so the review can link to them.

## Accept, partial accept, discard, cancel

- `acceptReorganizeCandidate({ entryIds | "all" })` first re-reads the folder and refuses when it
  changed since the job read it. Chosen new/merged/split/changed entries are written as topic files
  (with `reorganizedFrom` naming their source tasks); the current files they replace, and chosen
  removals, move to `archive/` (restorable, like consolidation). Unchosen entries change nothing.
  `MEMORY.md` loses the lines of archived files and gains one line per new file. The candidate is
  then deleted.
- **Discard** deletes the candidate; **Cancel** aborts the model request and leaves no candidate.

## Host and Settings (Settings → Memory → Reorganize memory)

- `IMemoryService` gains `listReorganizeTasks`, `startMemoryReorganize`, `getMemoryReorganize`,
  `cancelMemoryReorganize`, `acceptMemoryReorganize` and `discardMemoryReorganize`
  (`packages/services/src/memory/memoryReorganizeService.ts`), on the Local Host. They take the
  project target (`workspacePath`, `workspaceIdentity?`); the memory folder is derived as the CLI
  derives it (`<data root>/cli/memories/projects/<slug>-<sha256(identity || path)[0:16]>/memory`).
- The task picker lists the project's saved tasks (newest first, at most 100). Tasks the user hid
  from memory (task exclusions in `.memory-state.json`) are listed as not selectable and refused by
  the job; temporary chats are never listed. Candidate entries that contain a phrase the user
  excluded are dropped.
- **Job.** One job per project at a time, in the background: phases `reading` (task snapshots
  through the workspace agent), `asking-model` (the preferred selection through
  `generateWorkspaceText`, no tools) and `ready`, or `failed` / `cancelled`. **Cancel** aborts the
  read or the model request and leaves no candidate. The view polls `getMemoryReorganize` while the
  job runs. A finished candidate is the candidate file; the in-memory job state does not survive a
  restart.
- **Diff view.** Each entry shows its kind, the current entries behind it, the proposed text and
  its source tasks (each opens the task), with a checkbox; removed entries are listed too.
  **Accept selected** / **Accept all** apply the chosen entries as described above; **Discard**
  deletes the candidate. A concurrent memory change shows the refusal and keeps the candidate.

## Verification

- `packages/services/test/memoryReorganizeService.row1660.test.ts`: the Host job derives the CLI's
  memory folder, reads only the selected tasks, refuses a hidden task, drops an entry naming an
  excluded phrase, reports phases, cancel leaves no candidate, accept and discard through the service.

- `packages/services/test/memoryInsightsSecondLook.v508.test.ts` (scripted model): candidate
  beside the folder, memory and index byte-identical until Accept, a merged entry and a new entry
  linked to their tasks, an unsupported entry dropped, a temporary task never read, partial accept
  writing only the chosen entry (archives and index updated), cancel leaving no candidate, discard,
  and refusal after a concurrent memory change.
- `packages/services/test/memoryInsightsSecondLook-real.v508.test.ts` (opt-in, real local model
  over five recorded tasks): new entries link to source tasks, memory byte-identical until Accept,
  and a partial accept applies only the chosen entry.
