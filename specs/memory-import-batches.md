# Large memory import: batches, retries, resume (row 2520)

Extends `specs/memory-import-export.md`. `packages/shared/src/memory-import-batch.ts` is a pure job engine; the
caller supplies the save function (the existing `importMemories` path) and persists the JSON job state to disk.

- States (`memoryImportView`): `empty` (no items), `building` (parsing/preparing), `running` (pending items remain),
  `needs-retry` (some items failed), `done`.
- Items are saved in batches (default 25). Each item is tried up to 3 times; a still-failing item is marked
  `failed` with its error and the job continues with the rest.
- The state is checkpointed after every batch (`onCheckpoint`); after an interruption the persisted state is parsed
  (`parseMemoryImportJob`) and `runMemoryImportJob` resumes with only the pending items; saved items are never re-saved.
- `retryMemoryImportItems(job, id?)` re-queues one failed item, or all of them, for a fresh attempt.

## UI (Settings → Memory → Import)

`settings/MemoryImportExportPanel.tsx` uses the engine when a review finds **20 or more** entries; smaller
imports keep the per-entry accept list.

- **Empty**: a review with no entries says "No entries were found in that text." and starts no job.
- **Building**: the panel says "Building the import…" while the first batch is in flight (it is also the
  engine's `building` state).
- **Running**: "Importing X of Y…" from the checkpointed progress.
- **Needs retry**: the failed items are listed with their error and a **Retry** button each, plus **Retry failed
  entries**; **Clear import** removes the job.
- **Done**: "Imported X of Y entries."
- The JSON job is stored in local storage under `orvlet-memory-import-job-v1:<workspaceId>` after every
  batch and after every failure. Reopening the Memory settings panel (a section switch or an app relaunch)
  reads it back and automatically resumes a job that still has pending items; saved entries are not repeated.
  Entry text is the `{description, content, type}` JSON so a resumed item saves the same entry.

Verification: `node --import tsx --test packages/shared/test/memory-import-batch.test.ts` (8 pass: views,
batches, retries, checkpoint, resume, malformed state) and the real-app run in
`docs/parity-workstreams/receipts/w123-20261102/row2520/` (2026-11-02, build dee5454f): a 60-entry
import shows the empty and building states on screen, checkpoints a 25-entry batch, is interrupted by
a renderer reload with 25 saved and 35 pending, resumes to 60 of 60, then shows needs-retry with a
per-item Retry and finishes 3 of 3 after it.

