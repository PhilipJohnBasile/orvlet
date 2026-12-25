# Time-aware memory review, corrections, exclusions and deletion

Ledger row 1511. Project memory (`specs/agent-memory.md`) is synthesized from conversations by
extraction and consolidation and then reaches later requests through the `MEMORY.md` index,
pinned memories, `MemoryRecall` and automatic recall (`specs/memory-auto-recall.md`). This document
makes that synthesis aware of elapsed time and of contradictions, lets the user review and edit what
was synthesized with its sources, exclude topics and tasks explicitly, and delete a memory so that
every derived view and every task's context stop carrying it.

The memory folder format does not change: everything below is optional frontmatter, optional
fields of `.memory-state.json` and read-time rules. Files without the new keys behave as before.

## Ownership and event order

- **One owner.** The CLI file store (`core/src/memory/store.ts`) remains the only writer of a
  project's memory folder and of every view derived from it (`MEMORY.md`, `archive/`,
  `.memory-state.json`, `.memory-vectors.json`, `.memory-undo/`). The rules of this document live
  in the CLI core: `memory/temporal.ts` (time), `memory/exclusions.ts` (what is hidden),
  `memory/memory-views.ts` (what each derived view shows) and `memory/store-revisions.ts`
  (corrections, deletion, exclusions). Nothing else parses or rewrites memory files.
- **Two entry points, one store.** The model changes memory through the memory tools in a task
  (`MemoryRetain`, `MemoryEdit`). The user reviews and changes memory in Settings → Memory; the
  Local Host relays those requests to the CLI's management agent (the same control-surface agent
  process that serves plugin management, not a task) with the protocol methods `memory/review` and
  `memory/revise`, and that agent runs the same store code on the folder. The Host only relays; it
  keeps no copy of review state.
- **Event order of a revision.** store change → `.memory-state.json` `revision` increments (one
  atomic write) → the request answers → Settings reloads the review → every running task of that
  project notices the new revision at its next model turn (before the context prefix is rebuilt),
  reloads the index and pinned memories and redacts revoked recalled blocks from its live history.
  A task never needs a restart to stop using deleted, corrected or excluded memory.
- **Concurrency.** Two writers (two tasks, or a task and Settings) use the store's revision
  checks: a memory file is written with `expectedRevision`, the index is re-read once on a
  conflict, and a request that loses a race fails with the store's message; nothing is merged
  silently. `.memory-state.json` updates of one folder run one at a time inside an agent process
  and are written with the file's revision across processes: a conflicting write is re-read and
  applied again (up to three attempts), so an exclusion or a deletion record is not lost. The
  file system checks the revision just before writing, not atomically with the write, so two
  processes writing in the same instant remain the same narrow limit as for the memory files.
  `revision` is a counter, not a lock; the redaction compares names and content hashes, not
  counters.

## Record additions

| Frontmatter (`metadata.*`) | Meaning |
| --- | --- |
| `eventStart` | The memory is about something at a date or time: `YYYY-MM-DD` (a calendar date) or an ISO date-time with `Z` or an offset (an instant). |
| `eventEnd` | Optional end of the event in the same forms; absent means the event is the start date or instant only. An end before the start is ignored. |
| `supersedes` | Names of memories this one corrected. |
| `supersededBy`, `supersededAt` | Set on a corrected memory when it was replaced; the memory is then in `archive/`. |
| `mergedFrom` | Source traces of a consolidation merge: `{ name, task?, at }` per merged memory. |
| `editedBy: user`, `editedAt` | The user edited the summary or text in Settings. |

Invalid values are ignored as if absent; reading never throws and never rewrites a file.

`.memory-state.json` gains `revision` (a counter, absent = 0) and `exclusions` (below). Unknown or
invalid exclusion entries are dropped when read.

## Time awareness

- **Status.** A dated memory is `upcoming`, `ongoing` or `past` relative to now
  (`memory/temporal.ts`, pure, `memoryEventStatus(record, nowMs, timeZone)`). A calendar date is
  compared with today's date in the local time zone of the process that renders the view, so a trip
  on 2026-11-02 is "on 2026-11-02" wherever the user is; an instant is compared as an instant. A
  calendar-date event is ongoing for its whole first and last day. Moving between time zones can
  move "today" by one date; the status follows the local date, it never guesses a zone the user did
  not write.
- **Labels.** English, with the absolute dates and whole calendar days: `upcoming: starts
  2026-11-02 (in 24 days), ends 2026-11-09`, `ongoing: until 2026-11-09 (ends in 3 days)`,
  `past: ended 2026-11-09 (4 days ago)`; an event without an end says `upcoming: on 2026-11-02
  (in 24 days)`, `ongoing: 2026-11-02 (today)` and `past: was on 2026-11-02 (4 days ago)`; 0 and 1
  day say `later today`/`earlier today`, `tomorrow`, `yesterday`, `ends today`.
- **Every derived view.** The label is shown in the `# Project memory` index (appended to the line
  that links the memory, plus one first line `Today is YYYY-MM-DD (local date).` when any line
  carries a label), in pinned memory blocks, in `MemoryRecall` results and automatic recall
  (attributes `when="past"` and `event="2026-11-02/2026-11-09"` and a first line `Time: …`), in
  `MemoryReflect` ("Dated memories") and in Settings. So a synthetic trip saved as upcoming is
  presented as past after its end date without anyone rewriting the file.
- **Refresh.** A running task reloads its index and pinned memories when the local date changes
  between two turns, so the labels move from upcoming to ongoing to past within a long task.
- **Decay is not revision.** Episodic decay keeps ranking memories exactly as before; an event
  becoming past changes its label, never its salience, layer or text, and never archives it.
  Consolidation never merges two memories with different event dates.
- **Writing dates.** `MemoryRetain` and `MemoryEdit update` accept `eventStart` and `eventEnd`
  (validated forms above). The system prompt's memory section and the extraction prompt tell the
  agent to store absolute dates for plans and events and never relative words alone ("next week"),
  and to correct a saved fact instead of adding a contradicting one.

## Contradictions and corrections

- **Correcting in place.** `MemoryEdit update` (model) or Settings edit (user) changes a memory;
  the old text survives only in the undo journal of a model change and in nothing else.
- **Correcting with a new memory.** `MemoryRetain` with `supersedes: [names]` saves the new memory
  with `metadata.supersedes`, then marks each named memory `supersededBy`/`supersededAt` and moves
  it to `archive/` (its index line goes away). It is one memory change with an undo journal: Undo
  in the conversation brings the old preference back and archives the new one (reversible
  preference changes). Settings lists replaced memories under "Replaced" with **Restore**.
- **Detected contradictions.** Two current `user`, `feedback` or `decision` memories of the same
  type whose descriptions share most words (Jaccard ≥ 0.6) but whose texts differ are a possible
  contradiction (`findMemoryContradictions`). Nothing is changed automatically (two similar notes may
  be complementary). The older one is marked in every derived view: its index line gets
  `[possibly outdated: see newer <name>]`, its recalled block gets `contradicted_by="<name>"` and
  the line "Possibly contradicted by the newer memory <name> (updated <date>): prefer it or ask the
  user.", `MemoryReflect` lists the pair with the newer one, and Settings shows "Possibly
  contradicted by <name>". The extraction prompt tells the agent to correct with `MemoryEdit update`
  or `MemoryRetain supersedes` instead of adding a contradicting note.

## Review with source traces (Settings → Memory)

The project memory file list offers **Preview** for each listed document. The local Memory service
reads the exact catalog workspace ID and file name through its bounded, stable file reader.
The preview displays the saved Markdown source as text, with loading, empty, and retryable error
states. Closing it or changing projects discards the preview and its pending result. The action
does not launch an editor, ask a model, load remote content, or modify memory.

For the project chosen in the Memory viewer, **Review memories** lists every memory with its
summary (the description, the line in `MEMORY.md`), its type and layer, the time label, and its
source trace: who wrote it (the agent or the user), the task that wrote it, when it was last
changed, what it was merged from (with each source's task), what it replaced or was replaced by,
and whether the user edited it. Hidden memories say which exclusion hides them.

- **Edit** changes the summary and the text inline; the store writes `editedBy: user`/`editedAt`,
  updates the index line, keeps a user approval of pinning (the user is the approver), and the
  next recall re-encodes the changed text (the vector cache is keyed by a hash of the text).
- **Delete** (with a confirmation) deletes permanently with propagation (below).
- **Hide this task's memories** adds a task exclusion for the memory's source task.
- **Restore** brings a replaced memory back (it becomes current again; the memory that replaced it
  stays).
- **Never remember** adds a phrase exclusion; **Exclusions** lists phrase, task and deleted-memory
  exclusions, each with **Remove** (or **Allow again** for a deleted memory). Only the user removes
  an exclusion; no tool can.

The review is local only, like the viewer: a remote workspace's memory lives on the remote host.

## Explicit exclusions

`exclusions` in `.memory-state.json`, each `{ id, kind, createdAt, … }`:

- **phrase** (`phrase`, 2–100 characters): hides every memory whose name, summary or text contains
  the phrase as a whole-word sequence (case-insensitive); refuses `MemoryRetain`/`MemoryEdit` writes
  that contain it ("The user asked not to remember anything about …", said only to a model that
  just tried to write it); and drops index lines that contain it.
- **task** (`taskId`): hides every memory whose `originSessionId` is that task, removes merged
  sections whose trace names that task from every shown memory, and that task's conversation is no
  longer extracted (the scheduler checks before each extraction run).
- **deleted** (`name`, `salt` (random, shared by the folder's deletions so each memory is hashed once per view), `fingerprint`): written by a permanent deletion. It hides a
  later memory with the same name or whose salted-hash word set overlaps the deleted one's by
  Jaccard ≥ 0.5 (at least 3 words), and refuses such writes through the tools ("The user deleted a
  memory like this on <date>…", without its name): retained conversation text cannot silently
  bring a deleted fact back. Only the name and salted hashes are kept, never the deleted text; the
  name is shown only in Settings so the user can allow it again.

No prompt names an exclusion: an excluded topic or a deleted memory's name is private data itself.
When any exist, the extraction prompt says only that the user excluded some topics or deleted some
memories and that a refused save must not be retried in other words.

Hidden is a read-time rule applied by the single view builder to every derived view: the
`# Project memory` index, pinned memories, `MemoryRecall`, automatic recall, `MemoryReflect`
counts, consolidation (hidden memories are never merged into shown ones), the extraction agent's
list of existing memory files and the provider recall results (filtered by the same phrase and
deleted-name rules). A file written around the tools
(Write/Edit, a shell, an editor) is hidden by the same rules. Removing an exclusion shows the
memories again; nothing was deleted by hiding.

Distinctions: hiding is reversible suppression; turning memory or automatic recall off disables
use without changing anything; deleting removes the synthesized memory and its derived copies; the
conversation a memory came from (its source) stays in the task list until the user deletes that
task, and a task exclusion stops it from being a source.

## Permanent deletion with propagation

`deleteMemories(store, names)` (Settings **Delete**; the model's `MemoryEdit delete`, which always
asks the user and offers no always-allow, permission `memory.delete`):

1. the memory file and each of its archived copies (`archive/<name>.md`, `archive/<name>-<n>.md`
   whose frontmatter name is the memory's);
2. its `MEMORY.md` line;
3. its `.memory-vectors.json` entry and its usage entry; its name in the consolidation log;
4. every `Merged from <name> (…):` section in other memories (shown and archived) and its
   `mergedFrom` trace;
5. every undo journal that holds its content or its index line (so neither Undo nor a journal on
   disk can bring it back);
6. a `deleted` exclusion (above), then `revision` + 1.

Deletion is not undoable and is not shown with Undo. The tool path also tells a configured memory
provider (`forget`); the Settings path has no execution port for the provider command, so a
configured provider is reported as not told ("Remove it from your memory provider too"). A
memory a running task already received is redacted from that task's live history at its next turn:
each `<recalled_memory name="X">` block for a memory that is deleted, replaced or hidden becomes
`<recalled_memory_revoked name="X">This memory was deleted, replaced or hidden by the user after it
was recalled. Do not rely on it.</recalled_memory_revoked>`, and a block whose memory changed since
says to call MemoryRecall for the current version. The same check runs once at the first turn of a
restored task, so a resumed task's history does not carry it either. The conversation transcript the
user sees is the source record and is not rewritten.

## Deleting a source task

A memory's sources are the task that wrote it (`originSessionId`), the tasks its merged sections
came from (`mergedFrom`) and the user, when they edited it. Deleting a task deletes a source:

- **Who tells the store.** The desktop Host, after it deletes tasks (Delete, deleting archived tasks),
  calls the management agent's `memory/sourcesDeleted { workspacePath, workspaceIdentity?, taskIds }`;
  the agent resolves the project's memory folder itself. The CLI's task dashboard deletion calls the
  same store function after its deletion transaction. A remote workspace's memory is on its host and
  is not changed. A failure is logged and never undoes or blocks the deletion.
- **What changes.** Each deleted task becomes a `sourceDeleted` exclusion `{ id, kind:
  "sourceDeleted", taskId, createdAt }` (idempotent), and `revision` increments. A memory is hidden
  when every one of its sources is gone: written in a deleted task, never edited or kept by the user,
  and no merged section from a task that still exists. A memory with any other source stays shown,
  and its merged sections from the deleted task are removed from every view, as for a task
  exclusion. Running tasks redact recalled blocks of newly hidden memories at their next turn.
- **Review and the user's choice.** Settings lists each such memory as hidden by "Source task deleted
  (…): Edit to keep, or Delete". **Edit** (saving it, changed or not) makes the user its source, so it
  is shown again; **Delete** deletes it permanently with propagation. Nothing is deleted
  automatically: hiding is reversible until the user chooses.
- **Distinctions.** Hiding a topic (phrase exclusion) suppresses; turning memory or recall off
  disables use; deleting a memory removes the synthesized memory and refuses re-creation; deleting
  its source task hides what only that task supports, for review.

## Scope and retention (what Orvlet keeps, and who can reach it)

Everything below stays on this Mac (or, for a remote workspace, on its host). Nothing is uploaded,
collected as usage or used for training, and no telemetry exists.

| Kind | Where and how long | How it stops reaching context |
| --- | --- | --- |
| Saved preferences | App settings (`~/.orvlet/v2/setting.json`) until changed; the user's standing instructions as project instruction files (`AGENTS.md` and similar, project files) and as memories of type `feedback`/`user` | Edit the file or the memory; context accounting shows `instructions` and `memory` as separate sources |
| Memory | The project's memory folder (`<cli storage>/memories/projects/<key>/memory`) until the user deletes it | Memory off (disables use), phrase/task exclusions (suppress), Delete (removes it and every derived copy, refuses re-creation), deleting a source task (hides what only it supports, for review) |
| Transcripts | Task history in the agent session store (`~/.orvlet/sessions.db`) until the user deletes the task; archived tasks are kept until deleted; temporary chats are purged when closed, when the agent shuts down, or at the next start after a crash | Deleting a task deletes its session tree with freed pages zeroed and the log truncated (`specs/task-history-deletion.md`), and is a deleted memory source (above) |
| Model input/output records | `<cli storage>/debug/model-io-<session>.jsonl` (development builds, every session, 256 MB per file) and `<cli storage>/rollout/model-io-<session>.jsonl` (packaged builds, the three most recent sessions, 64 MB per file) | Deleted with the task or temporary chat; rotation drops older sessions' files |
| Per-session files | Tool outputs, subagent records, artifacts and attachment copies under `<cli storage>/exec`, `sessions`, `agents`, `artifacts`, `image-cache`, `pdf-cache`, `video-cache`; profile and recipe snapshots | Deleted with the task |
| Task list index | `~/.orvlet/v2/tasks-index.sqlite`: title, search text, metadata, search vectors while the task exists | Deleting a task leaves a tombstone without text (identity, kind and times only), with the full-text index merged and freed pages zeroed |
| Composer recall | The last 30 prompts per project in the app's local storage, each tagged with its task | Deleting a task removes its prompts; entries saved before tagging stay until recall is cleared; Save prompt history off stops new entries (`specs/history-persistence.md`) |
| Audit log | `audit_log` rows (tool name, outcome, input digest; no message text), kept | Append-only by design (`specs/audit-log.md`) |
| Recordings and media | Orvlet keeps no recordings. Voice input holds the audio in Main only for that one transcription; the engine's temporary decoding file is deleted before it answers (`specs/voice-input.md`). Meeting notes transcribe a file the user picked without copying it and may move it to the Trash after the notes are saved (`specs/meeting-notes.md`). Opt-in Chronicle screen text and browser memory have their own retention and Delete (`specs/chronicle-screen-memory.md`, `specs/browser-memory.md`) | A transcript or note reaches memory only like any task text, through the task that received it, so deleting that task hides what only it supports |

**Shared access.** Memory reaches another identity only through a task with memory that identity
may drive. Runs of devices paired with the headless server (`orvlet serve`,
`specs/headless-server.md`) receive the project's memory index (each memory's name and summary) in
their context and may be extracted from, but are offered no memory tools, so a memory's full text is
not recalled to them; `orvlet serve devices revoke` refuses the device's token for every call at
once, including the events of runs it started, so nothing more reaches it. A phone paired for remote control
(`specs/remote-control.md`) drives the desktop's own tasks, which use memory when it is on; Settings
→ Remote control → Revoke refuses that device's token at once. The owner's access is unchanged. A live
session sharing guest (`/collab`, `specs/collab.md`) sees one task's redacted projection and may send
prompts only while the host allows it, so memory reaches a guest only as that task's answers;
stopping the sharing session ends the guest's access. A remote workspace's memory lives on that
workspace's host and is governed there.

## Isolation

- Every rule works inside one project folder (`<cliStorageRoot>/memories/projects/<key>/memory`,
  key = `workspaceIdentity?.trim() || workspacePath`). Exclusions, tombstones and revisions of one
  project never affect another; a remote workspace with the same path has another key.
- With memory off in Settings, the task's memory switch off, a temporary chat, a subagent or a
  workflow actor, the runtime has no memory root: no index, no labels, no recall, no extraction, no
  refresh, and the tools answer "Memory is off for this task".
- `memory/review` and `memory/revise` accept only a folder id of the form `<slug>-<16 hex>` and
  resolve it inside the agent's own `<cliStorageRoot>/memories/projects`; a symbolic link anywhere
  on the path, a missing folder or any other name is refused before any read.
- Re-enabling memory or recall later shows nothing an exclusion or deletion hid: the rules are in
  the folder, not in the switch.

## Protocol (`packages/shared/src/orvlet-protocol/memoryReview.ts`)

- `memory/review` `{ folderId }` → `{ folderId, today, revision, memories[], replaced[],
  exclusions[], truncated }`. At most 500 memories (newest first) and 100 replaced ones; text at
  most 16,000 characters each (the store's own limit).
- `memory/revise` `{ folderId, action }` with `action` one of `edit { name, description?, body? }`,
  `delete { names (1–200) }`, `exclude { phrase } | { taskId }`, `removeExclusion { exclusionId }`,
  `restore { name }` → `{ message, revision }`. Store refusals are protocol errors with the store's
  English message; an older CLI answers method-not-found and Settings says the review needs the
  current Orvlet CLI.
- Host: `IMemoryService.reviewProjectMemory` / `reviseProjectMemory` relay through
  `IOrvletAgentService` to the management agent. The read-only task-window lease allows
  `reviewProjectMemory` only.

## Failure semantics

- Any failure to read state or exclusions while building a view fails closed for that view: the
  index and pinned memories are not loaded and recall returns nothing, rather than showing hidden
  content. A failure while refreshing a running task keeps its previous context and is retried at
  the next turn.
- A deletion that fails midway reports what was removed; running it again finishes the rest
  (every step is idempotent). The `deleted` exclusion is written before the index and files are
  touched, so a partial deletion is already hidden.
- No network, telemetry or background timer is added; the refresh check is one small file read per
  turn of a task with memory on.

## Verification

- `apps/orvlet-cli/packages/core/test/memory-temporal.test.ts`: strict date parsing, labels for
  ranges, single days and instants, calendar dates across time zones, the synthetic trip moving from
  upcoming to past in the index, recall, pinned and automatic-recall views without rewriting the
  file, decay unchanged, no merge across event dates, frontmatter in `MEMORY.md` kept first.
- `apps/orvlet-cli/packages/core/test/memory-review-corrections.test.ts`: correcting a preference
  with `supersedes` (index, archive, recall, revision, Undo), contradictions marked in the index,
  recall and `MemoryReflect`, a phrase exclusion in every view (index, recall, pinned, automatic
  recall, consolidation, extraction prompt) with refused writes and removal, a task exclusion
  hiding the task's memories and merged text, permanent deletion with every propagation step
  (always asks, no Undo marker, archive copies, index, vectors, usage, log, merged and nested merged
  sections, journals, hashes only, refused and hidden re-creation, idempotent, allow again), another
  project untouched, memory off touching nothing.
- `apps/orvlet-cli/packages/core/test/memory-review-runtime.test.ts`: a running task's refresh
  (unchanged, reloaded on revision and on a new date, skipped with memory off), redaction of
  deleted and changed recalled blocks, a resumed history checked again, an unreadable state file
  failing closed, the Settings review facade (labels, traces, edit keeping the user's pin approval,
  restore, task exclusion, deletion) and its folder-id refusals, no memory root for temporary chats,
  subagents and memory off.
- `apps/orvlet-cli/packages/bootstrap/test/v4-memory-review-corrections.test.ts`: through the real
  agent over stdio, a recalled past trip, `memory/review` and `memory/revise` deleting it, and the
  running task's next request without it; a new task's labelled index, a phrase exclusion hiding a
  memory and refusing the model's write, the extraction request naming the exclusion without the
  hidden file, folder-id refusals; an excluded task no longer extracted.
- `tests/memory-shared-access-row1511.test.ts` (built CLI): a device paired with `orvlet serve` runs a
  task in a project that has memory; the run sees the memory index line but is offered no memory tool
  and the memory's full text is not recalled; after `orvlet serve devices revoke` the device's token is refused for listing
  runs, its earlier run's events and new runs, no model request follows, and the owner's access is
  unchanged.
- `tests/fixtures/memory-source-deletion-electron-row1511.mjs` (Electron): a task saves a memory, the
  user deletes the task from the task list, Settings → Memory lists the memory as hidden by the
  deleted source, and after a relaunch another task's MemoryRecall does not return it.
- `tests/memory-sources-row1511.test.ts`: the real protocol agent over stdio with restarts: deleting a
  source task (`memory/sourcesDeleted`) hides the memories only it supports and lists them for review,
  while a memory the user kept and one of another task survive; a running task drops the recalled
  block; a restart keeps it; Edit shows a hidden memory again; a scheduled run (`automationId`) after
  a correction and a phrase exclusion receives the corrected memory, not the excluded topic, and its
  own instruction unchanged; project instructions and memory are separate context sources; another
  project sees none of it; a calendar-date trip is ongoing on its local date in Pago Pago and past in
  Kiritimati.
- `tests/memory-time-aware-row1511.test.ts`: the real protocol agent over stdio with a full agent
  restart on the same home: a trip saved with instants a few seconds ahead is recalled as upcoming
  and, after it ended and the restart, labelled past in the index, recall and review; a preference
  corrected by the user (edit) and one by the model (supersedes) are recalled in their corrected
  form; a deleted codename cannot be saved again; the review names each memory's source task and
  correction; another project, a temporary chat and memory turned off receive no index and no
  recalled memory; turning memory back on brings back nothing deleted or replaced.
- `packages/services/test/memoryReviewService.test.ts`: the Host relays to the management agent,
  refuses other folder ids and reports the review unavailable without an agent.
- `packages/ui/test/memoryReviewPanel.test.ts`: the panel shows summaries, time labels and source
  traces, edits a summary, deletes only after confirmation, hides a task, adds and removes
  exclusions, restores a replaced memory, explains an older CLI; English strings.
- Not covered by automated tests: a real model following the time labels and the correction
  guidance, and the packaged app's Settings page.
