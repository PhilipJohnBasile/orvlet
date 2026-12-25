# Owned model blob cache and pruning (row 1101)

Orvlet may retain verified SHA-256 download files as hard links in its own private
`stateDirectory/model-blobs` cache. Installed model folders and their license/signature metadata
remain authoritative and unchanged. This cache is not the Hugging Face or Ollama cache; those
remain read-only. Git-only metadata files are not cached. No version-management UI is added.

The existing ModelDownloadManager owns admission and persistence. An index binds each cache entry
to its SHA-256 filename, device/inode, size and modification time, and binds the cache to the exact
model directory identity. Cache admission rechecks the source digest and identity, creates only
hard links (no extra full-weight allocation), and never overwrites existing files. Cache reuse goes
through the existing download checksum verification. Cache failure does not invalidate an already
verified installation. No cache operation changes the bytes of an installed model file.

## Existing duplicates

Startup and post-deletion maintenance also merge identical copies that already exist in the models
directory, for example a model installed before the cache existed or a folder the user copied. Only
files listed in validated `.orvlet-model.json` manifests are considered; the Hugging Face, Ollama,
LM Studio and every other cache are never read for this or written. Candidates are files of at
least 1 MiB with the same size and then the same recorded SHA-256 (a file without one is hashed
with every same-size file). Copies that already share an inode are not candidates, so a merged
library is not re-read. Each candidate is hashed again; a file whose bytes do not match its
recorded digest is never merged. The first verified copy becomes the owned cache entry exactly as
a verified download does (or the existing indexed entry is used). Each other copy is replaced by
an atomic swap with a hard link to that entry. The swapped-out copy is removed only after its
identity and a second digest show it is still the hashed bytes; otherwise the swap is reversed.
Installed bytes never change. One attempt handles at most 16 candidate sets within the same
directory, entry, metadata and 128 GiB digest budgets as pruning. Uncertainty, an unknown folder,
a staged download, lock contention, an exhausted budget or cancellation preserves every file. Work
already completed stays recorded. A library without duplicates never gains a cache directory.

## Maintenance log

Each maintenance attempt that changes something or refuses writes one Engine log line
(`stateDirectory/logs/engine.log`). The events are `model_blobs.deduplicated` (files,
reclaimedBytes), `model_blobs.pruned` (removed), and `model_blobs.deduplicate_refused` or
`model_blobs.prune_refused` with a fixed reason. For example: "a folder in the models directory
has no readable Orvlet manifest", "a download is staged", "another owner holds the cache lock",
"the maintenance budget was exhausted" or "cancelled". No path, folder name or file content is
logged. A models directory that does not exist yet (a fresh install) has nothing to merge or
prune, so it writes no line; it is not reported as a refusal.

The owned cache link for a download is made right after the download is reported completed, so a
second pull of the same weights that starts within those moments downloads them instead of reusing
them. Nothing is lost, and the next maintenance merges the two copies.

## Ownership and timing

The existing EngineHub starts one bounded preparation task and waits for it at shutdown. That task
loads the existing locked download owner and attempts pruning. Pruning also follows a successful
verified installation and an explicit successful model deletion. `ORVLET_NOPRUNE=1` disables these
automatic pruning and deduplication attempts; it does not affect normal download cancellation or explicit deletion.
Main sends `configure` right after every start. A configure with the same models directory leaves
the startup maintenance running; only a different directory cancels it and waits for it. (Before,
every configure cancelled it, so in the desktop app the startup prune was stopped while re-hashing
a blob and never completed.) A prune stopped this way is logged as `model_blobs.prune_refused`
with reason "cancelled", and entries it already removed stay removed from the index.
Changing the model directory does not adopt or rewrite an existing cache bound to a different root.

Pruning requires a valid complete ownership index, the same non-symlink model root, no pending
staging directory entries, and readable validated installed `.orvlet-model.json` manifests. Unknown
directories, malformed/truncated manifests, unexpected paths or hashes, symlinks, cache
replacement, lock contention and I/O failures refuse pruning. Only indexed, unchanged regular cache
entries absent from all installed references and with one remaining hard link may be unlinked.
Unknown cache files are preserved. A referenced or modified blob is preserved, never guessed away.
The cache lock serializes retain/lookup/prune across download owners; file operations use stable
non-following directory descriptors. File work runs off the download actor on a bounded task.

An interrupted cache-index write can leave an unindexed cache link; that link is intentionally
retained. No legacy cache is migrated, adopted or cleaned. A failed prune preserves normal model
and download behavior. Disk reclamation is limited to Orvlet-created cache links; it does not
remove model checkpoints, third-party cache files, unique imported models or user directories.

Focused unit tests use disposable synthetic bytes and metadata only, including cache reuse,
references, explicit fixture model removal, opt-out, corrupted ownership, changed blobs, unknown
files, symlinks, active staging and root replacement. Further tests cover existing-duplicate
merging (one inode, unchanged bytes, external cache untouched, idempotence, mismatching digests,
the size floor, opt-out, cancellation) and the logged refusal reason. `HubClientCustomCATests`
guards the custom Hub certificate authority on metadata requests with a throwaway CA and
`openssl s_server`. Acceptance harnesses are in `tests/fixtures/owned-blob-cache-row1101/`: the
mirror, its setup with a fresh CA, the engine driver and the Electron Model library run. The
Electron run takes `ORVLET_PACKAGED_EXECUTABLE` to drive a packaged app with the Engine from its
own bundle. Besides the Model library steps it sends a task from the composer that the cache-reused
model answers through an Orvlet Engine provider, then turns on Work offline: Model library search
is refused with the offline message, the Hub mirror gets no request, a second task is answered
offline, and the next start (still offline) prunes the orphan. Startup maintenance runs whenever
the Engine starts; in the app that is on demand, usually when the Model library opens
(`specs/orvlet-engine.md`, "Lifecycle"). Row1101 is not Have from helper tests or configuration
alone.

Deletion rechecks the SHA-256 before and after moving a candidate into a unique quarantine name;
a final complete reference recheck precedes unlink. A new reference, mismatch or cancellation restores it without overwriting any newly appeared filename. A
same-size edit with a restored timestamp therefore cannot qualify for deletion. Interrupted or
uncertain quarantine entries are retained. Digest reads use bounded buffers and cancellation.

Each attempt considers at most 16 indexed orphans, with at most 33 complete reference scans, 4096
root children per scan, 32768 total directory/file entries, 32MiB total model metadata and 128GiB
total digest reads. Exceeded budgets preserve the affected cache entries for a later normal
maintenance attempt. Detached file work inherits cancellation explicitly; configure/shutdown cancel
and join startup maintenance, while download shutdown cancels admitted installation maintenance.
