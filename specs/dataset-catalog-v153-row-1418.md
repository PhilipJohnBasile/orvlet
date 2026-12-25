# Dataset catalog and pinned downloads (row 1418)

## Scope and ownership

Settings → Model library → Train can browse public datasets from Hugging Face and ModelScope,
inspect a selected immutable repository revision, choose an advertised configuration and split,
preview its schema and bounded rows, and explicitly download selected files. This is a dataset catalog
and training handoff. It does not add a model catalog, a bundled/vendor catalog, dataset execution,
remote training, or user-account authentication.

The renderer owns only the current form selection. It uses the existing
`IPlatformService.trainAndExport` operation for every request. The validated training request union
admits each catalog command in Main. Main's training supervisor owns catalog requests and the durable
download records under `{dataRoot}/training/dataset-catalog/`. The catalog service is the sole owner
of download metadata, partial bytes, completion, and cancellation. The existing local
`DatasetPreparationService` remains the owner of inspection, mapping, review receipts, prepared data,
and training admission. A selected catalog download is passed to that existing local review flow; a
remote row preview is never treated as a reviewed or prepared training dataset.

## Request order and network boundary

1. Search is sent only after the user submits a provider and query. Repository, revision, configuration,
   split, and file choices are all explicit.
2. Selecting a branch or tag resolves it to the provider's immutable commit/revision identifier. The
   UI displays that identifier and retains it for every preview and download. A moving branch is never
   re-resolved behind the user's back.
   Hugging Face resolves a ref through `/api/datasets/<id>/revision/<ref>` and then lists files, sizes
   and digests from `/api/datasets/<id>/tree/<commit>?recursive=true`, following the provider's
   `Link: rel="next"` pages within the file bound. (The revision summary lists names only.) ModelScope's
   dataset details carry no commit, so Main resolves a ModelScope ref through the dataset commit log
   (`/api/v1/datasets/<id>/commits?Ref=<ref>`, newest first) and lists
   `/api/v1/datasets/<id>/repo/tree?Revision=<commit>`. A tree whose reported latest commit does not
   match the resolved commit is rejected.
3. Configuration and split options are derived from recognized data filenames and directories in the
   provider's file list for the selected revision. Unrecognized layouts are omitted instead of guessed.
   Preview requests name that same immutable revision. If the provider cannot prove the response
   revision, preview fails with an actionable message instead of showing rows from the latest revision.
4. Download begins only after the user selects a file and confirms its repository, commit, split,
   filename, and known size. It downloads only those selected files; it does not clone a repository
   or fetch a dataset's other files implicitly.
5. Before handoff, Main verifies the completed download's current size and SHA-256 against its durable
   record. The verified local path then enters the existing source inspection, mapping, review, and
   preparation flow under the source-hash receipt contract before it can be used for a training job.

All external requests use the app's configured proxy, no-proxy rules, and CA setting. Offline mode
rejects a new search, metadata, preview, or download request before network access. Only HTTPS
requests to the provider's fixed API/content hosts and provider-issued download redirects are allowed;
the user supplies a repository identifier, never an arbitrary URL. Requests are public and
unauthenticated. Private or gated datasets receive an explicit access error; the feature does not
invent a token, read another provider's credentials, or add sign-in.

No renderer request, settings read, component mount, or restart refreshes a catalog. Every network
operation is caused by a visible user action. A failed request is reported to the user and is not
retried in the background.

## Preview and file safety

Preview returns the selected configuration and split, column names/types observed in the bounded rows,
and a small bounded set of rows. Cell values are rendered as inert text. A provider's README, dataset
script, or metadata is never executed. Unsupported formats, missing revision proof, oversized
responses, and unavailable previews fail clearly; they do not silently fall back to latest or to an
unselected split.

This catalog recognizes configuration and split names from supported file path conventions. It does
not run repository code or parse arbitrary dataset scripts, so repositories that do not encode their
configurations or splits in supported paths do not receive selectable catalog file options yet. Users
can still add local files through the existing preparation flow.

Download paths are derived from validated provider, repository, immutable revision, and relative file
path values under the catalog directory. Absolute paths, traversal segments, symlinks, and provider
URLs as local paths are rejected. Downloads write to an owner-only partial file and publish the final
file with an atomic rename only after the response matches the pinned revision and its known size or
digest when the provider supplies one. The locally computed SHA-256 is recorded in all cases.

Provider digests bind a file to the pinned commit. Hugging Face LFS files carry a content SHA-256;
non-LFS files carry their git blob object id, which Main checks as SHA-1 over `blob <size>\0` followed by
the bytes. ModelScope lists a content SHA-256 for each file. The selected-file line shows which digest
applies, or "no provider digest". A whole-file preview is checked against the same size and digest
before any row is shown. File and preview requests ask for `Accept-Encoding: identity`, so lengths,
byte ranges and validators describe the stored bytes rather than a compressed transfer encoding.

## Durable and recoverable download state

Each selected file has a stable identity derived from provider, repository ID, immutable revision,
and repository-relative path. Main persists the source identity, expected byte count and digest when
available, ETag or Last-Modified resume validator, local partial byte count, status, and final path.
Repeated requests for the same identity reuse the same record instead of creating duplicate files.

The user can pause or cancel an active transfer. Completed records survive app restart and can be
handed to local preparation again. An interrupted partial remains recoverable only when its source
identity, validator, and byte range are still valid. Main resumes with a range request and verifies
the returned range before appending. If the server no longer supports the recorded range or validator,
Main marks the transfer stale and requires the user to resolve and start that file again; it never
appends bytes from a different revision. A partial whose record holds a provider digest may resume
without an HTTP validator: Main sends the range without `If-Range`, appends only a matching `206`
range, restarts cleanly from byte 0 on a `200`, and publishes nothing unless the finished bytes
reproduce the pinned digest. (ModelScope sends no ETag or Last-Modified and ignores open-ended ranges,
so its recovery is a digest-verified restart; Hugging Face honours ranges with a strong ETag.) No completed user file is removed automatically.

Only one writer can own a transfer identity at a time. Starting, cancelling, and recording progress
are serialized by that owner. A late response from an obsolete or cancelled transfer cannot advance
the saved byte count or publish a final file. The UI queries Main's current durable state and does not
maintain a second accepted download queue.

A transfer publishes its terminal status (paused, failed, stale or completed) before it finishes
closing its network session. An explicit Retry or Resume that arrives in that window waits for the
earlier owner to finish closing and then starts a new transfer for the same identity (or returns the
valid completed file). It never returns the earlier terminal record as if a transfer had started.
A request that arrives while a transfer is still downloading returns that running record.

Claiming a transfer identity is atomic within Main. A start, restart of a stale transfer, Resume or
Retry registers its claim synchronously, in the same turn that found no running owner, before any
file or index I/O (including discarding a stale partial and persisting the new `downloading` record).
Concurrent requests for the same identity therefore always get the single claimed transfer: they wait
until that claim has persisted its `downloading` record and return it. They never start a second
writer, never fail because the record is not yet saved, and never return the earlier failed, paused or
stale record.

## Limits and training handoff

Requests, metadata, preview rows, and cell sizes are bounded by schemas before crossing IPC. Download
files must fit the existing local preparation source limit; over-limit files are listed with a clear
size error and cannot be handed to preparation. Files are never automatically combined or mapped.
The user can add selected completed files to `TrainDatasetPreparation`, choose their mapping and split
policy, review validation and leakage issues, and explicitly prepare the immutable training snapshot.
The test split remains independent under the existing preparation contract.

## Acceptance

Focused behavior tests cover provider search and dataset repo filtering, immutable revision
resolution, configuration/split listing, revision-pinned row previews, authentication and HTTP errors,
oversized payloads, safe file paths and redirects, explicit-only catalog requests, resume
validator/range checks, pause/restart recovery, duplicate request identity, checksum/length failures,
stale result rejection, and handing a downloaded file into the local preparation component.
Local mocked provider tests do not establish live provider availability. Packaged Electron behavior,
live Hugging Face/ModelScope acceptance, offline-mode acceptance, and a native/model training run are
separate gates.

### Row 1418 qualification (2026-10-11)

Executed: the focused tests `tests/dataset-catalog-v153-row-1418.test.ts`,
`tests/dataset-catalog-digests-v153-row-1418.test.ts` and
`packages/ui/test/trainDatasetCatalogV153Row1418.test.tsx`; a live Node probe of Main's catalog service
against the public providers (`tests/fixtures/dataset-catalog-live-probe.row1418.ts`); and the
source-app Electron acceptance `tests/fixtures/dataset-catalog-real-app.row1418.mjs` (live Hugging Face
and ModelScope through a loopback proxy set as the profile's Orvlet proxy, pause/restart/resume,
dropped-connection recovery, Work offline reopen, and a real mlx-lm fine-tune from the handed-off
file). Exact commands and results are in
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1418/README.md`.
Not run: the packaged/notarized app, private or gated datasets (no account is used), Parquet/Arrow
previews of a downloaded file, and repositories whose configurations are defined only by scripts.
